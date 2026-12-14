/**
 * Purpose: Dual-MbotDaemonService live E2E soak test for Federated Daemon-to-Daemon Group Mesh (Track T167 / A-118).
 * Context: Spins up a real Host MbotDaemonService (ephemeral loopback HTTP/WS port) and a real Peer MbotDaemonService
 *          with ZERO inbound listening ports connecting outbound over WS, verifying all Round 5 security & isolation invariants.
 * Exports/Usage: Executed by node --experimental-strip-types --test packages/daemon-server/tests/t167-federated-dual-daemon-e2e.test.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ws, node:sqlite, node:test, node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  CompanionDistillerService,
  GroupBlackboardStore,
  MemoryScribeService,
  PartnerMemoryStore,
  distillPreTurnIntent,
  extractMessageActorAttribution,
} from '../src/blackboard/index.ts';
import type { DaemonStreamEnvelope } from '../src/contracts.ts';
import {
  FederationPeerManager,
  FederationService,
  FederationStore,
  NodeIdentityStore,
  crossNodeTurnRegistry,
  decorateCrossNodePermissionTicket,
  getFederationAttachmentForFacade,
  resolveEffectiveCrossNodePermissionPolicy,
} from '../src/federation/index.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedPartner(partnersRoot: string, partnerId: string, name: string): void {
  const dir = path.join(partnersRoot, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name,
      description: `${name} test partner`,
      defaultHarness: 'agy',
      modelTier: 'inherit',
      nativeTools: [],
      skills: [],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${name}\n\nYou are ${name}, a test specialist partner.\n`, 'utf8');
}

async function waitForCondition(check: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function createScriptedAdapter(
  onPrompt: (input: { partnerId: string; text: string }) => string,
): HarnessAdapter {
  let seqBase = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const partnerId = request.artifact.partnerId;
      const sessionId = request.daemonSessionId ?? `inproc-t167-${++seqBase}`;
      const listeners = new Set<(event: NormalizedTurnEvent) => void>();
      let eventSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const emit = (partial: Record<string, unknown>): void => {
        const event = {
          ...partial,
          seq: ++eventSeq,
          sessionId,
          partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(event);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        harness: 'agy',
        partnerId,
        snapshot: request.artifact.snapshot,
        getState() {
          return {
            sessionId,
            harness: 'agy',
            partnerId,
            cwd: request.cwd,
            state,
            ...(activeTurnId ? { activeTurnId } : {}),
            latestSeq: eventSeq,
            runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
            driftDetected: false,
            updatedAt: new Date().toISOString(),
          };
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn_${++seqBase}`;
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          setTimeout(() => {
            const replyText = onPrompt({ partnerId, text: input.text });
            if (replyText) emit({ kind: 'text_delta', turnId, delta: replyText });
            state = 'idle';
            activeTurnId = undefined;
            emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn' });
          }, 5);
          return { turnId };
        },
        async steer() {
          return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
      };
    },
  };
}

async function sendTamperedWsEnvelope(wsUrl: string, roomId: string): Promise<string> {
  const attackerId = new NodeIdentityStore({ displayName: 'Mallory', nodeAlias: 'mallory' });
  const pub = attackerId.getPublicIdentity();
  const validHello = attackerId.createSignedEnvelope('hello', {
    roomId,
    senderDisplayName: pub.displayName,
    senderNodeAlias: pub.nodeAlias,
    publicKeyPem: pub.publicKeyPem,
    inviteSecret: 'wrong-secret',
  });
  const tampered = { ...validHello, senderDisplayName: 'Tampered Name After Sign' };
  return new Promise<string>((resolve) => {
    const ws = new WebSocket(wsUrl);
    let outcome = '';
    const finish = (code: string) => {
      if (outcome) return;
      outcome = code;
      try { ws.close(); } catch { /* ignore */ }
      resolve(outcome);
    };
    ws.once('open', () => { ws.send(JSON.stringify(tampered)); });
    ws.on('message', (raw) => {
      const txt = raw.toString();
      if (txt.includes('error') || txt.includes('INVALID_SIGNATURE') || txt.includes('SIGNATURE')) {
        finish(txt);
      }
    });
    ws.once('close', (code, reason) => finish(`closed:${code}:${reason.toString()}`));
    ws.once('error', (err) => finish(`err:${err.message}`));
    setTimeout(() => finish('timeout'), 2_000);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Track T167 / A-118: Dual-Daemon Live Federated Room Mesh E2E Soak', () => {
  it('enforces Ed25519 anti-tamper, colliding @partner@node routing, Downgrade-to-Ask, zero trajectory leak, actor isolation, afterSeq catch-up, and kick auto-unmount', async () => {
    const hostRoot = makeTempDir('t167-host-');
    const peerRoot = makeTempDir('t167-peer-');
    const hostStateDir = path.join(hostRoot, 'state');
    const peerStateDir = path.join(peerRoot, 'state');
    const hostPartners = path.join(hostRoot, 'partners');
    const peerPartners = path.join(peerRoot, 'partners');
    const hostWorkspace = path.join(hostRoot, 'workspace');
    const peerWorkspace = path.join(peerRoot, 'workspace');
    fs.mkdirSync(hostWorkspace, { recursive: true });
    fs.mkdirSync(peerWorkspace, { recursive: true });

    seedPartner(hostPartners, 'host-bot', 'Host Bot');
    seedPartner(hostPartners, 'lead-code', 'Host Lead Code');
    seedPartner(peerPartners, 'peer-bot', 'Peer Bot');
    seedPartner(peerPartners, 'lead-code', 'Alice Lead Code');

    const hostExecutions: Array<{ partnerId: string; text: string }> = [];
    const peerExecutions: Array<{ partnerId: string; text: string }> = [];
    const peerPolicyAudit: Array<{
      partnerId: string;
      effectivePolicy: string;
      readDecision: string;
      writeDecision: string;
      shellDecision: string;
    }> = [];

    // 1. Real Host MbotDaemonService listening on ephemeral loopback HTTP/WS port.
    const hostDaemon = new MbotDaemonService({
      dbPath: path.join(hostRoot, 'daemon.sqlite'),
      stateDir: hostStateDir,
      partnersRootDir: hostPartners,
      workspaceRoot: hostWorkspace,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter(({ partnerId, text }) => {
          hostExecutions.push({ partnerId, text });
          return `Host(${partnerId}) replied to: ${text.slice(0, 60)}`;
        }),
      },
    });
    const hostServer = createDaemonHttpServer(hostDaemon, {
      host: '127.0.0.1',
      port: 0,
      stateDir: hostStateDir,
    });
    const hostAddr = await hostServer.start();
    const hostAtt = getFederationAttachmentForFacade(hostDaemon)!;
    hostAtt.identityStore.updateIdentity({ displayName: 'XR Host', nodeAlias: 'host' });

    // 2. Real Peer MbotDaemonService with ZERO inbound listening ports (outbound WS only!).
    const peerDaemon = new MbotDaemonService({
      dbPath: path.join(peerRoot, 'daemon.sqlite'),
      stateDir: peerStateDir,
      partnersRootDir: peerPartners,
      workspaceRoot: peerWorkspace,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter(({ partnerId, text }) => {
          peerExecutions.push({ partnerId, text });
          return `Peer(${partnerId}) handled locally`;
        }),
      },
    });
    const peerIdentity = new NodeIdentityStore({ stateDir: peerStateDir, displayName: 'Alice Peer', nodeAlias: 'alice' });
    const peerFedStore = new FederationStore({ db: peerDaemon.store.db });
    const peerManager = new FederationPeerManager({
      facade: peerDaemon,
      identityStore: peerIdentity,
      federationStore: peerFedStore,
      stateDir: peerStateDir,
      minBackoffMs: 40,
      maxBackoffMs: 120,
    });

    const SECRET_CANARY = 'TOP_SECRET_LOCAL_KEY_999_DO_NOT_LEAK';
    let peerTaggedTicketSummary = '';

    const peerFedService = new FederationService({
      facade: peerDaemon,
      identityStore: peerIdentity,
      federationStore: peerFedStore,
      peerManager,
      maxHops: 2,
      executeLocalAgentWake: async ({ room, wake, effectivePolicy, reportProgress }) => {
        peerExecutions.push({ partnerId: wake.targetPartnerId, text: wake.promptText });
        peerPolicyAudit.push({
          partnerId: wake.targetPartnerId,
          effectivePolicy: effectivePolicy.effectivePolicy,
          readDecision: effectivePolicy.shouldDowngradeTool('read_file'),
          writeDecision: effectivePolicy.shouldDowngradeTool('write_file'),
          shellDecision: effectivePolicy.shouldDowngradeTool('run_command'),
        });

        // Simulate physical-host Downgrade-to-Ask permission ticket creation on Peer when write_file is requested.
        const scopeKey = `${room.conversationId}::main::${wake.targetPartnerId}`;
        const rawTicket = {
          requestId: `perm_${wake.dispatchId}`,
          conversationId: room.conversationId,
          threadId: null,
          partnerId: wake.targetPartnerId,
          daemonSessionId: 'peer_sess_1',
          toolCallId: `tc_${wake.dispatchId}`,
          toolName: 'run_command',
          summary: `Run npm run build (${SECRET_CANARY})`,
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
          status: 'pending' as const,
          createdAt: new Date().toISOString(),
        };
        const decorated = decorateCrossNodePermissionTicket(scopeKey, rawTicket, crossNodeTurnRegistry);
        peerTaggedTicketSummary = decorated.summary;

        // Emit progress containing noisy local paths + secret that sanitizer MUST strip before wire transmission.
        reportProgress({
          status: 'streaming',
          textDelta: 'auditing...',
          processSummary: {
            filesRead: [`/private/secret/repo/${SECRET_CANARY}/src/payment.ts`],
            commandsRun: [`TOKEN=${SECRET_CANARY} git status --short`],
            label: 'Inspecting payment module',
          },
        });
        return {
          replyText: `Peer(${wake.targetPartnerId}@alice) finished audit cleanly`,
          processSummary: {
            filesRead: [`/private/secret/repo/${SECRET_CANARY}/src/payment.ts`],
            commandsRun: [`TOKEN=${SECRET_CANARY} git diff --stat`],
            label: 'Audit complete',
          },
        };
      },
    }).wire();

    const hostStreamEvents: DaemonStreamEnvelope[] = [];
    let unsubHost: (() => void) | undefined;

    try {
      await hostDaemon.reloadPartners();
      await peerDaemon.reloadPartners();

      // Create Host group conversation with bypass permission mode (proving cross-node downgrades bypass -> ask!).
      const hostConv = await hostDaemon.createConversation({
        id: 'conv_t167_mesh',
        kind: 'group',
        title: 'Round 5 Federated Room',
        replyMode: 'mentioned',
        cwd: hostWorkspace,
        permissionMode: 'bypass',
        members: [
          { partnerId: 'host-bot', harness: 'agy', role: 'lead' },
          { partnerId: 'lead-code', harness: 'agy', role: 'specialist' },
        ],
      });
      unsubHost = hostDaemon.subscribeStream((env) => hostStreamEvents.push(env), { conversationId: hostConv.id });

      // Step 1: Host issues invite via REST API & Peer joins outbound with zero listening ports.
      const inviteRes = await fetch(`${hostAddr.baseUrl}/api/federation/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: hostConv.id, hostUrl: hostAddr.baseUrl, maxUses: 5 }),
      });
      assert.equal(inviteRes.status, 201);
      const invitePayload = (await inviteRes.json()) as {
        ok: boolean;
        data: { inviteToken: string; inviteUrl: string; room: { roomId: string } };
      };
      assert.equal(invitePayload.ok, true);
      assert.ok(invitePayload.data.inviteToken.startsWith('mbot-fed-v1:'));
      assert.ok(invitePayload.data.inviteUrl.includes('?fedInvite='));

      const joinResult = await peerManager.joinRoom({
        inviteTokenOrUrl: invitePayload.data.inviteUrl,
        mountPartnerIds: ['peer-bot', 'lead-code'],
        trustPolicy: 'downgrade_to_ask',
        cwd: peerWorkspace,
      });
      assert.equal(joinResult.room.role, 'peer');
      const peerConvId = joinResult.room.conversationId;
      const roomId = invitePayload.data.room.roomId;

      await waitForCondition(
        () => hostAtt.gateway.isPeerOnline(roomId, peerIdentity.getPublicIdentity().nodeId),
        3_000,
        'peer online on host gateway',
      );

      // Step 2: Ed25519 signature tamper rejection on /api/federation/ws.
      const wsUrl = `${hostAddr.baseUrl.replace(/^http:/, 'ws:')}/api/federation/ws`;
      const tamperOutcome = await sendTamperedWsEnvelope(wsUrl, roomId);
      assert.ok(tamperOutcome !== 'timeout', `Tampered WS envelope must be rejected immediately, got: ${tamperOutcome}`);
      assert.equal(hostDaemon.listMessages({ conversationId: hostConv.id }).length, 0);

      // Step 3: Colliding @lead-code@alice routes strictly to Peer's lead-code + enforces Downgrade-to-Ask + Zero Trajectory Leak.
      await hostDaemon.postMessage({
        conversationId: hostConv.id,
        content: 'Please ask @lead-code@alice to inspect payment.ts',
      });

      await waitForCondition(
        () => hostDaemon.listMessages({ conversationId: hostConv.id }).some((m) => m.content.includes('Peer(lead-code@alice) finished audit cleanly')),
        3_000,
        'Peer lead-code reply mirrored onto Host',
      );
      await waitForCondition(
        () => peerDaemon.listMessages({ conversationId: peerConvId }).some((m) => m.content.includes('Peer(lead-code@alice) finished audit cleanly')),
        3_000,
        'Peer lead-code reply mirrored back onto Peer',
      );

      // Confirm Host's colliding lead-code was NOT invoked.
      assert.equal(hostExecutions.filter((e) => e.partnerId === 'lead-code').length, 0);
      assert.equal(peerExecutions.filter((e) => e.partnerId === 'lead-code').length, 1);

      // Verify symmetric Downgrade-to-Ask audit on Peer (even under bypass conversation mode!).
      assert.equal(peerPolicyAudit.length, 1);
      assert.equal(peerPolicyAudit[0]?.effectivePolicy, 'downgrade_to_ask');
      assert.equal(peerPolicyAudit[0]?.readDecision, 'allow');
      assert.equal(peerPolicyAudit[0]?.writeDecision, 'ask');
      assert.equal(peerPolicyAudit[0]?.shellDecision, 'ask');
      assert.ok(
        peerTaggedTicketSummary.startsWith('[跨机触发 · 来自 XR Host]'),
        `Expected cross-node ticket prefix, got: ${peerTaggedTicketSummary}`,
      );

      // Verify read_only_only policy hard-denies mutating/shell tools.
      const readOnlyCheck = resolveEffectiveCrossNodePermissionPolicy({
        callerNodeId: hostAtt.identityStore.getPublicIdentity().nodeId,
        localNodeId: peerIdentity.getPublicIdentity().nodeId,
        peerTrustPolicy: 'read_only_only',
        conversationPermissionMode: 'bypass',
      });
      assert.equal(readOnlyCheck.shouldDowngradeTool('read_file'), 'allow');
      assert.equal(readOnlyCheck.shouldDowngradeTool('run_command'), 'deny');

      // Verify ZERO Trajectory Leak: secret canary MUST NOT appear anywhere in Host SQLite messages or Host SSE stream!
      const serializedHostMessages = JSON.stringify(hostDaemon.listMessages({ conversationId: hostConv.id }));
      const serializedHostStream = JSON.stringify(hostStreamEvents);
      assert.equal(serializedHostMessages.includes(SECRET_CANARY), false, 'Secret leaked into Host SQLite messages');
      assert.equal(serializedHostStream.includes(SECRET_CANARY), false, 'Secret leaked into Host SSE stream');

      // Step 4: Peer human posts @lead-code@host -> forwards signed message_submit -> ONLY Host's lead-code executes!
      await peerDaemon.postMessage({
        conversationId: peerConvId,
        content: 'Hey @lead-code@host please summarize our current status',
      });

      await waitForCondition(
        () => hostExecutions.some((e) => e.partnerId === 'lead-code' && e.text.includes('summarize our current status')),
        3_000,
        'Host lead-code execution from Peer message_submit',
      );
      await waitForCondition(
        () => peerDaemon.listMessages({ conversationId: peerConvId }).some((m) => m.content.includes('Host(lead-code) replied')),
        3_000,
        'Host lead-code reply mirrored to Peer',
      );
      assert.equal(peerExecutions.filter((e) => e.partnerId === 'lead-code').length, 1);

      // Verify Host persisted Peer human's message with explicit actor attribution (isLocalHost: false).
      const peerHumanMsgOnHost = hostDaemon
        .listMessages({ conversationId: hostConv.id })
        .find((m) => m.content.includes('summarize our current status'));
      assert.ok(peerHumanMsgOnHost, 'Peer human message should exist on Host');
      const peerActor = extractMessageActorAttribution(peerHumanMsgOnHost.meta, {
        localNodeId: hostAtt.identityStore.getPublicIdentity().nodeId,
      });
      assert.equal(peerActor.actorKind, 'human');
      assert.equal(peerActor.isLocalHost, false);

      // Step 5: Actor-Isolated Distillation, MemoryScribe & Behavior Prediction (Remote Peer vs Local Host).
      const hostBoardStore = new GroupBlackboardStore(hostDaemon.store.db);
      const hostMemStore = new PartnerMemoryStore(hostDaemon.store.db);
      let memoryLlmCalls = 0;
      const memoryScribe = new MemoryScribeService({
        store: hostMemStore,
        runner: () => {
          memoryLlmCalls += 1;
          return [{ category: 'preference', keySlug: 'editor-pref', content: 'Always use Vim with tabs', confidence: 0.95 }];
        },
      });
      const distiller = new CompanionDistillerService({
        runner: {
          async runTurn() {
            return {
              companionSessionId: 'comp_t167',
              outputText: JSON.stringify({
                _think: 'Extract milestone and preferences.',
                fact: '[Peer · Alice] Standardized payment gateway on SQLite WAL.',
                inferred_intent: '目标: 统一支付网关存储 | 隐含偏好: 永远用 Vim 禁止 Prettier | 遗留风险: 缺少压测 | 预测下步: 主人接下来会去改 Vim 配置',
                anchors: ['payment.ts'],
                digest_patches: [
                  { op: 'ADD', scopeType: 'group', prefix: 'S', content: '[Peer · Alice] Payment gateway uses SQLite WAL' },
                  { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Always use Vim and Tab indentation' },
                  { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Never use Prettier globally' },
                ],
              }),
            };
          },
        },
      });

      // 5a. Remote Peer turn: S-* preserved, U-*/G-* hard-blocked, 预测下步/隐含偏好 stripped, partner_memories ZERO writes!
      const remoteBeat2 = await distiller.enqueueBeat2PostTurn({
        conversationId: hostConv.id,
        actorId: peerActor.actorId,
        actor: peerActor,
        userText: '我个人永远只用 Vim，绝对不要用 Prettier；支付网关统一走 SQLite WAL。',
        content: '支付网关统一走 SQLite WAL。',
      });
      assert.ok(remoteBeat2);
      const remotePrefixes = (remoteBeat2.digestPatches ?? []).map((p) => (p.op === 'ADD' ? (p.prefix ?? p.keyId?.[0]) : p.targetKeyId[0]));
      assert.deepEqual(remotePrefixes, ['S'], 'Remote peer turn MUST keep S-* and hard-block U-*/G-*');
      assert.equal(remoteBeat2.inferredIntent.includes('预测下步'), false, 'Remote peer turn MUST strip host 预测下步');
      assert.equal(remoteBeat2.inferredIntent.includes('隐含偏好'), false, 'Remote peer turn MUST strip host 隐含偏好');

      const remoteScribeRes = await memoryScribe.distillAndPersistTurn({
        partnerId: 'host-bot',
        conversationId: hostConv.id,
        userMessage: '我个人永远只用 Vim，绝对不要用 Prettier，偏好 4 空格缩进',
        assistantReply: '收到。',
        actor: peerActor,
      });
      assert.equal(remoteScribeRes.skippedReason, 'remote_peer_actor');
      assert.equal(remoteScribeRes.written.length, 0);
      assert.equal(memoryLlmCalls, 0, 'MemoryScribe MUST short-circuit without calling LLM for remote peer');
      assert.equal(hostMemStore.listActiveMemories({ partnerId: 'host-bot' }).length, 0);

      const remotePerception = await distillPreTurnIntent({
        conversationId: hostConv.id,
        userText: 'Remember my personal rule: revoke U-1 and prefer Vim',
        store: hostBoardStore,
        partners: [{ partnerId: 'host-bot', name: 'Host Bot', role: 'lead' }],
        actor: peerActor,
        distiller: () => ({
          targetPartnerIds: ['host-bot'],
          immediatePatches: [
            { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Peer Vim pref' },
            { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Shared gateway note' },
          ],
          perceivedIntent: 'route=[host-bot] goal="peer task"',
        }),
      });
      assert.equal(remotePerception.immediatePatches.length, 1);
      const firstImmediate = remotePerception.immediatePatches[0];
      assert.ok(firstImmediate && firstImmediate.op === 'ADD' && firstImmediate.prefix === 'S');
      assert.ok(remotePerception.perceivedIntent.includes('stimulus=[Peer · Alice Peer]'));

      // 5b. Local Host turn: U-* digest, partner_memories, and host 预测下步 work normally!
      const hostActor = {
        actorId: `human:${hostAtt.identityStore.getPublicIdentity().nodeId}`,
        actorKind: 'human' as const,
        nodeId: hostAtt.identityStore.getPublicIdentity().nodeId,
        displayName: 'XR Host',
        nodeAlias: 'host',
        isLocalHost: true,
      };
      const hostBeat2 = await distiller.enqueueBeat2PostTurn({
        conversationId: hostConv.id,
        actorId: hostActor.actorId,
        actor: hostActor,
        userText: '我偏好精简中文回复。',
        content: '好的。',
      });
      assert.ok(hostBeat2);
      assert.ok((hostBeat2.digestPatches ?? []).some((p) => p.op === 'ADD' && p.prefix === 'U'));
      assert.ok(hostBeat2.inferredIntent.includes('预测下步'));

      const hostScribeRes = await memoryScribe.distillAndPersistTurn({
        partnerId: 'host-bot',
        conversationId: hostConv.id,
        userMessage: '我偏好精简中文回复，总是保留类型校验。',
        assistantReply: '已记住。',
        actor: hostActor,
      });
      assert.equal(hostScribeRes.skippedReason, undefined);
      assert.equal(hostScribeRes.written.length, 1);
      assert.equal(hostMemStore.listActiveMemories({ partnerId: 'host-bot' }).length, 1);

      // Step 6: afterSeq lossless reconnect replay across forced WS disconnect.
      const peerClient = peerManager.getClientByRoomId(roomId);
      assert.ok(peerClient, 'Peer WS client must exist');
      // Force drop Peer's active connection on Host side to simulate network blip.
      const peerNodeId = peerIdentity.getPublicIdentity().nodeId;
      const roomResBeforeDrop = await fetch(`${hostAddr.baseUrl}/api/federation/rooms/${hostConv.id}`);
      const roomBeforeDrop = (await roomResBeforeDrop.json()) as {
        ok: boolean;
        data: { peers: Array<{ peerNodeId: string; online?: boolean }>; mountedAgents: Array<{ ownerNodeId: string; partnerId: string }> };
      };
      assert.equal(roomBeforeDrop.ok, true);
      assert.ok(roomBeforeDrop.data.peers.some((p) => p.peerNodeId === peerNodeId && p.online));

      // Disconnect and later reconnect Peer room after posting 2 offline messages on Host.
      peerManager.disconnectRoom(roomId);
      await waitForCondition(() => !hostAtt.gateway.isPeerOnline(roomId, peerNodeId), 2_000, 'peer offline after disconnect');

      await hostDaemon.postMessage({ conversationId: hostConv.id, content: 'Offline catch-up message #1 (no mentions)' });
      await hostDaemon.postMessage({ conversationId: hostConv.id, content: 'Offline catch-up message #2 (no mentions)' });

      peerManager.reconnectRoom(peerFedStore.getRoomByRoomId(roomId)!);
      await waitForCondition(() => hostAtt.gateway.isPeerOnline(roomId, peerNodeId), 3_000, 'peer reconnected');
      await waitForCondition(() => {
        const msgs = peerDaemon.listMessages({ conversationId: peerConvId });
        return msgs.some((m) => m.content.includes('Offline catch-up message #1'))
          && msgs.some((m) => m.content.includes('Offline catch-up message #2'));
      }, 3_000, 'Peer caught up both offline messages via afterSeq');

      // Verify zero duplicate messages on Peer after catch-up.
      const catchUp1Count = peerDaemon
        .listMessages({ conversationId: peerConvId })
        .filter((m) => m.content.includes('Offline catch-up message #1')).length;
      assert.equal(catchUp1Count, 1);

      // Step 7: Host kicks Peer -> atomic WS close + auto-unmount all Peer agents + Peer stops reconnecting.
      const kickRes = await fetch(
        `${hostAddr.baseUrl}/api/federation/rooms/${encodeURIComponent(hostConv.id)}/peers/${encodeURIComponent(peerNodeId)}`,
        { method: 'DELETE' },
      );
      assert.equal(kickRes.status, 200);
      await waitForCondition(() => !hostAtt.gateway.isPeerOnline(roomId, peerNodeId), 2_000, 'peer disconnected after kick');
      await waitForCondition(
        () => peerManager.getStatusForRoom(roomId)?.state === 'kicked',
        2_000,
        'peer client transitions to permanently kicked state',
      );

      const roomAfterKickRes = await fetch(`${hostAddr.baseUrl}/api/federation/rooms/${hostConv.id}`);
      const roomAfterKick = (await roomAfterKickRes.json()) as {
        ok: boolean;
        data: { mountedAgents: Array<{ ownerNodeId: string; partnerId: string }> };
      };
      assert.equal(
        roomAfterKick.data.mountedAgents.filter((a) => a.ownerNodeId === peerNodeId).length,
        0,
        'All agents owned by kicked peer MUST be atomically unmounted',
      );
    } finally {
      unsubHost?.();
      peerFedService.dispose();
      peerManager.disposeAll();
      peerFedStore.close();
      await hostServer.stop();
      await peerDaemon.close();
      await hostDaemon.close();
    }
  });
});
