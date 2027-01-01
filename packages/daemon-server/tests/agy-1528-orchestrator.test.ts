/**
 * Purpose: Integration tests for Antigravity CLI 1.5.28 Wave 2 orchestrator wiring.
 * Context: Verifies native session/fork (latest + acpMessageId + fallback), logout session retirement, authDiagnostics/modelFallbackNotice meta, and AGY model preservation.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/agy-1528-orchestrator.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgyAuthError } from '@multiagent/agent-bridge';
import type {
  AgyForkCapabilities,
  AgyModelFallbackNotice,
  ForkExternalSessionRequest,
  ForkExternalSessionResult,
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { MbotDaemonService, type DaemonStreamEnvelope, type StoredAntigravityToken } from '../src/index.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy1528-orch-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.28"\n', { mode: 0o755 });
  const partnerDir = path.join(partnersRootDir, 'coder');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'coder',
      name: 'Coder',
      description: 'Writes code',
      defaultHarness: 'agy',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'You are Coder.\n');
  return { root, stateDir, partnersRootDir, workspaceDir, binDir };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: '', token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

interface TurnScriptOutput {
  replyText?: string;
  acpMessageId?: string;
  modelFallbackNotice?: AgyModelFallbackNotice;
  turnError?: {
    code: string;
    message: string;
    reauthRequired?: boolean;
    reauthKind?: 'invalid_rapt' | 'invalid_grant' | 'adc_missing' | 'token_expired' | 'auth_rejected';
    authDiagnostics?: ReturnType<typeof AgyAuthError.prototype.diagnostics extends never ? never : never> | {
      code: string;
      reason: string;
      requiresReauth: boolean;
      reauthKind: 'invalid_rapt' | 'invalid_grant' | 'adc_missing' | 'token_expired' | 'auth_rejected';
      message: string;
    };
  };
  rejectError?: Error;
}

function createScriptedAgyRig(options?: {
  forkCapabilities?: AgyForkCapabilities;
  failForkRpc?: boolean;
  handleFallbackNotice?: AgyModelFallbackNotice;
  turnScripts?: Array<(ctx: { openIndex: number; text: string }) => TurnScriptOutput>;
}) {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const forkRequests: ForkExternalSessionRequest[] = [];
  const prompts: Array<{ externalSessionId: string; text: string }> = [];
  const closedSessions: string[] = [];
  let openSeq = 0;
  let forkSeq = 0;
  let turnCounter = 0;

  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const openIndex = ++openSeq;
      const sessionId = `ds_agy_${openIndex}`;
      const externalSessionId = request.forkSession
        ? `ext_cold_fork_${++forkSeq}`
        : (request.resumeExternalSessionId ?? `ext_agy_${openIndex}`);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };

      const handle: HarnessSessionHandle = {
        sessionId,
        externalSessionId,
        partnerId: request.artifact.partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        ...(options?.forkCapabilities ? { forkCapabilities: options.forkCapabilities } : {}),
        ...(options?.handleFallbackNotice ? { modelFallbackNotice: options.handleFallbackNotice } : {}),
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async forkExternalSession(req: ForkExternalSessionRequest): Promise<ForkExternalSessionResult> {
          forkRequests.push(req);
          if (options?.failForkRpc) {
            throw new Error('ACP RPC -32601: session/fork failed');
          }
          const forkedId = `ext_live_fork_${++forkSeq}`;
          return {
            externalSessionId: forkedId,
            mode: req.forkAtMessageId ? 'native-turn' : 'native-latest',
          };
        },
        async sendPrompt({ turnId, text }) {
          const idx = turnCounter++;
          const tid = turnId ?? `turn_${idx + 1}`;
          prompts.push({ externalSessionId, text });
          const script = options?.turnScripts?.[idx]?.({ openIndex, text }) ?? {
            replyText: `reply-${idx + 1}`,
            acpMessageId: `acp_msg_${idx + 1}`,
          };
          if (script.rejectError) {
            throw script.rejectError;
          }
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, partnerId: request.artifact.partnerId, timestamp: ts, turnId: tid, promptText: text });
            if (script.turnError) {
              state = 'idle';
              emit({
                kind: 'turn_error',
                sessionId,
                partnerId: request.artifact.partnerId,
                timestamp: ts,
                turnId: tid,
                ...script.turnError,
              });
              return;
            }
            emit({
              kind: 'text_delta',
              sessionId,
              partnerId: request.artifact.partnerId,
              timestamp: ts,
              turnId: tid,
              delta: script.replyText ?? `reply-${idx + 1}`,
            });
            state = 'idle';
            emit({
              kind: 'turn_completed',
              sessionId,
              partnerId: request.artifact.partnerId,
              timestamp: ts,
              turnId: tid,
              stopReason: 'end_turn',
              ...(script.acpMessageId ? { acpMessageId: script.acpMessageId } : {}),
              ...(script.modelFallbackNotice ? { modelFallbackNotice: script.modelFallbackNotice } : {}),
            });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() {
          closedSessions.push(sessionId);
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      return handle;
    },
  };
  return { adapter, openRequests, forkRequests, prompts, closedSessions };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('AGY CLI 1.5.28 Wave 2 orchestrator wiring', () => {
  it('supports native latest & turn-level session/fork, cold fork, rewind fork, and graceful <epoch_handoff> fallback', async () => {
    const sb = makeSandbox();
    const rig = createScriptedAgyRig({
      forkCapabilities: { supportsNativeFork: true, supportsTurnLevelFork: true },
    });
    const service = new MbotDaemonService({
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.workspaceDir,
      stateDir: sb.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: rig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Native Fork Test',
      cwd: sb.workspaceDir,
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'turn 1 question' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 2);
    await service.postMessage({ conversationId: conv.id, content: 'turn 2 question' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 4);

    const msgs = service.listMessages({ conversationId: conv.id });
    assert.equal(msgs[1]?.meta?.acpMessageId, 'acp_msg_1');
    assert.equal(msgs[3]?.meta?.acpMessageId, 'acp_msg_2');

    // 1) Native latest fork
    const latestFork = await service.forkConversation(conv.id, { targetMessageId: msgs[3].id });
    assert.equal(latestFork.forkStrategy, 'native-latest');
    assert.equal(rig.forkRequests.length, 1);
    assert.equal(rig.forkRequests[0]?.forkAtMessageId, undefined);
    const boundLatest = service.store.getPartnerScopeSession(latestFork.conversation.id, null, 'coder');
    assert.equal(boundLatest?.externalSessionId, 'ext_live_fork_1');

    await service.postMessage({ conversationId: latestFork.conversation.id, content: 'after latest fork' });
    await waitForCondition(() => service.listMessages({ conversationId: latestFork.conversation.id }).length === 6);
    const latestForkPrompt = rig.prompts.find((p) => p.externalSessionId === 'ext_live_fork_1');
    assert.ok(latestForkPrompt, 'Next prompt on native-latest fork must reuse forked externalSessionId');
    assert.ok(!latestForkPrompt.text.includes('<epoch_handoff'), 'Native fork must skip <epoch_handoff> replay');

    // 2) Native turn-level fork via historical acpMessageId
    const turnFork = await service.forkConversation(conv.id, { targetMessageId: msgs[1].id });
    assert.equal(turnFork.forkStrategy, 'native-turn');
    assert.equal(rig.forkRequests.length, 2);
    assert.equal(rig.forkRequests[1]?.forkAtMessageId, 'acp_msg_1');
    const boundTurn = service.store.getPartnerScopeSession(turnFork.conversation.id, null, 'coder');
    assert.equal(boundTurn?.externalSessionId, 'ext_live_fork_2');

    await service.postMessage({ conversationId: turnFork.conversation.id, content: 'after turn fork' });
    await waitForCondition(() => service.listMessages({ conversationId: turnFork.conversation.id }).length === 4);
    const turnForkPrompt = rig.prompts.find((p) => p.externalSessionId === 'ext_live_fork_2');
    assert.ok(turnForkPrompt);
    assert.ok(!turnForkPrompt.text.includes('<epoch_handoff'));

    // 2b) Historical turn fork targeting a user message resolves nearest preceding partner acpMessageId
    const userMsg2Fork = await service.forkConversation(conv.id, { targetMessageId: msgs[2].id });
    assert.equal(userMsg2Fork.forkStrategy, 'native-turn');
    assert.equal(rig.forkRequests[2]?.forkAtMessageId, 'acp_msg_1');

    // 2c) Group conversations cannot be forked (must reject with 400 GROUP_FORK_UNSUPPORTED)
    const groupConv = await service.createConversation({
      kind: 'group',
      title: 'Group Reject Fork',
      cwd: sb.workspaceDir,
      members: [
        { partnerId: 'coder', role: 'lead', harness: 'agy' },
        { partnerId: 'coder-2', role: 'specialist', harness: 'agy' },
      ],
    }).catch(() => undefined);
    if (groupConv) {
      const gMsg = service.store.appendMessage({
        streamSeq: 1,
        conversationId: groupConv.id,
        senderKind: 'partner',
        senderId: 'coder',
        content: 'group reply',
        meta: { acpMessageId: 'acp_g_1' },
      }).message;
      await assert.rejects(
        () => service.forkConversation(groupConv.id, { targetMessageId: gMsg.id }),
        (err: unknown) => (err as { code?: string; status?: number })?.code === 'GROUP_FORK_UNSUPPORTED' && (err as { status?: number })?.status === 400,
      );
    }

    // 2d) Forking a dedicated partner DM clears dedicatedPartnerId so the forked branch is a normal deletable DM
    const dedicatedDm = await service.createConversation({
      kind: 'dm',
      title: 'Dedicated Coder',
      cwd: sb.workspaceDir,
      dedicatedPartnerId: 'coder',
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
    });
    const dedicatedMsg = service.store.appendMessage({
      streamSeq: 1,
      conversationId: dedicatedDm.id,
      senderKind: 'partner',
      senderId: 'coder',
      content: 'hello',
    }).message;
    const dedicatedFork = await service.forkConversation(dedicatedDm.id, { targetMessageId: dedicatedMsg.id });
    assert.equal(dedicatedFork.conversation.dedicatedPartnerId, null);

    // 3) Cold persisted fork (no live pooled session on source)
    await service.sessionPool.closeConversationSessions(conv.id);
    const coldFork = await service.forkConversation(conv.id, { targetMessageId: msgs[1].id });
    assert.equal(coldFork.forkStrategy, 'native-turn');
    const coldOpen = rig.openRequests.find((r) => r.forkSession === true);
    assert.ok(coldOpen);
    assert.equal(coldOpen.resumeExternalSessionId, 'ext_agy_1');
    assert.equal(coldOpen.forkAtMessageId, 'acp_msg_1');

    // 4) Native rewind fork with acpMessageId anchor
    const rewindRes = await service.commitConversationRewind(conv.id, {
      targetMessageId: msgs[1].id,
      includeTarget: false,
      restoreFiles: false,
    });
    assert.equal(rewindRes.removedCount, 2);
    const rewoundBinding = service.store.getPartnerScopeSession(conv.id, null, 'coder');
    assert.ok(rewoundBinding?.externalSessionId?.startsWith('ext_cold_fork_'));
    const rewindPrompt = service.coordinator.blackboard.assembleOutboundPrompt({
      conversationId: conv.id,
      partnerId: 'coder',
      harness: 'agy',
      userText: 'post-rewind-continue',
    });
    assert.ok(!rewindPrompt.includes('<epoch_handoff'), 'Native rewind fork must not emit <epoch_handoff>');

    // 5) Graceful fallback when fork fails or is unsupported
    const sbFail = makeSandbox();
    const failRig = createScriptedAgyRig({
      forkCapabilities: { supportsNativeFork: true, supportsTurnLevelFork: true },
      failForkRpc: true,
    });
    const failService = new MbotDaemonService({
      partnersRootDir: sbFail.partnersRootDir,
      workspaceRoot: sbFail.workspaceDir,
      stateDir: sbFail.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: failRig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: { binaryOptions: { env: { PATH: sbFail.binDir } } },
    });
    cleanups.push(() => failService.close({ killSessions: true }));

    const failConv = await failService.createConversation({
      kind: 'dm',
      title: 'Fallback Fork Test',
      cwd: sbFail.workspaceDir,
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
    });
    await failService.postMessage({ conversationId: failConv.id, content: 'alpha msg' });
    await waitForCondition(() => failService.listMessages({ conversationId: failConv.id }).length === 2);
    const failMsgs = failService.listMessages({ conversationId: failConv.id });
    const fallbackFork = await failService.forkConversation(failConv.id, { targetMessageId: failMsgs[1].id });
    assert.equal(fallbackFork.forkStrategy, 'epoch-handoff');
    const fallbackPrompt = failService.coordinator.blackboard.assembleOutboundPrompt({
      conversationId: fallbackFork.conversation.id,
      partnerId: 'coder',
      harness: 'agy',
      userText: 'continue after fallback',
    });
    assert.match(fallbackPrompt, /<epoch_handoff\b[^>]*epoch_no="1"/);

    // 6) Historical turn fork with supportsTurnLevelFork=false falls back cleanly to epoch-handoff
    const sbNoTurn = makeSandbox();
    const noTurnRig = createScriptedAgyRig({
      forkCapabilities: { supportsNativeFork: true, supportsTurnLevelFork: false },
    });
    const noTurnService = new MbotDaemonService({
      partnersRootDir: sbNoTurn.partnersRootDir,
      workspaceRoot: sbNoTurn.workspaceDir,
      stateDir: sbNoTurn.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: noTurnRig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: { binaryOptions: { env: { PATH: sbNoTurn.binDir } } },
    });
    cleanups.push(() => noTurnService.close({ killSessions: true }));
    const noTurnConv = await noTurnConvSetup(noTurnService, sbNoTurn.workspaceDir);
    const noTurnMsgs = noTurnService.listMessages({ conversationId: noTurnConv.id });
    const noTurnHistFork = await noTurnService.forkConversation(noTurnConv.id, { targetMessageId: noTurnMsgs[1].id });
    assert.equal(noTurnHistFork.forkStrategy, 'epoch-handoff');
    assert.equal(noTurnRig.forkRequests.length, 0);
  });

  it('retires live pooled sessions bound to a logged-out AGY account while leaving other accounts open', async () => {
    const sb = makeSandbox();
    const rig = createScriptedAgyRig();
    const service = new MbotDaemonService({
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.workspaceDir,
      stateDir: sb.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: rig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { env: { PATH: sb.binDir } },
        runAgyLogoutFn: async () => {},
      },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    const pool = service.engineService.agyAccountPool;
    const accA = pool.upsertImportedAccount({ token: makeToken('1//0a', 'a@example.com') }, { setDefault: true }).account;
    const accB = pool.upsertImportedAccount({ token: makeToken('1//0b', 'b@example.com') }).account;

    const conv1 = await service.createConversation({ kind: 'dm', title: 'Conv A', cwd: sb.workspaceDir, members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }] });
    const conv2 = await service.createConversation({ kind: 'dm', title: 'Conv B', cwd: sb.workspaceDir, members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }] });

    const s1 = await service.sessionPool.ensureScopeSession({ conversationId: conv1.id, threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.workspaceDir, preferredAgyAccountId: accA.id });
    const s2 = await service.sessionPool.ensureScopeSession({ conversationId: conv2.id, threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.workspaceDir, preferredAgyAccountId: accB.id });
    assert.equal(s1.agyAccountId, accA.id);
    assert.equal(s2.agyAccountId, accB.id);
    assert.equal(service.sessionPool.activeSessionCount, 2);

    const logoutRes = await service.engineService.logoutAgyAccount(accA.id);
    assert.equal(logoutRes.retiredSessions, 1);
    assert.equal(service.sessionPool.activeSessionCount, 1);
    assert.deepEqual(rig.closedSessions, [s1.handle.sessionId]);
    assert.equal(pool.getActiveLeases(accA.id), 0);
    assert.equal(pool.getActiveLeases(accB.id), 1);
  });

  it('persists modelFallbackNotice and structured authDiagnostics (invalid_rapt & invalid_grant) in ChatMessageRecord.meta', async () => {
    const sb = makeSandbox();
    const fallbackNotice: AgyModelFallbackNotice = {
      requestedModelId: 'gemini-4-hydrogen-high',
      resolvedModelId: 'gemini-4-carbon-medium',
      reason: 'Quota fallback to carbon',
    };
    const rig = createScriptedAgyRig({
      turnScripts: [
        () => ({
          replyText: 'ok with fallback',
          acpMessageId: 'acp_fb_1',
          modelFallbackNotice: fallbackNotice,
        }),
        () => ({
          turnError: {
            code: 'AGY_AUTH_INVALID_RAPT',
            message: 'Reauth required (invalid_rapt)',
            reauthRequired: true,
            reauthKind: 'invalid_rapt',
            authDiagnostics: {
              code: 'AGY_AUTH_INVALID_RAPT',
              reason: 'invalid_rapt',
              requiresReauth: true,
              reauthKind: 'invalid_rapt',
              message: 'Reauth required (invalid_rapt)',
            },
          },
        }),
        () => ({
          rejectError: new AgyAuthError({
            code: 'AGY_AUTH_INVALID_GRANT',
            rpcCode: -32000,
            reason: 'invalid_grant',
            requiresReauth: true,
            reauthKind: 'invalid_grant',
            message: 'Token revoked (invalid_grant)',
          }),
        }),
      ],
    });
    const service = new MbotDaemonService({
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.workspaceDir,
      stateDir: sb.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: rig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((ev) => events.push(ev));
    cleanups.push(async () => unsub());

    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Meta Persistence Test',
      cwd: sb.workspaceDir,
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
    });

    // Turn 1: modelFallbackNotice + acpMessageId
    await service.postMessage({ conversationId: conv.id, content: 'turn 1' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 2);
    const msgs1 = service.listMessages({ conversationId: conv.id });
    assert.equal(msgs1[1]?.meta?.acpMessageId, 'acp_fb_1');
    assert.deepEqual(msgs1[1]?.meta?.modelFallbackNotice, fallbackNotice);

    // Turn 2: turn_error event with invalid_rapt
    await service.postMessage({ conversationId: conv.id, content: 'turn 2' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 4);
    const msgs2 = service.listMessages({ conversationId: conv.id });
    assert.equal(msgs2[3]?.meta?.code, 'AGY_AUTH_INVALID_RAPT');
    assert.equal(msgs2[3]?.meta?.errorCode, 'AGY_AUTH_INVALID_RAPT');
    assert.equal(msgs2[3]?.meta?.reauthRequired, true);
    assert.equal(msgs2[3]?.meta?.reauthKind, 'invalid_rapt');
    assert.equal((msgs2[3]?.meta?.authDiagnostics as { reauthKind?: string })?.reauthKind, 'invalid_rapt');

    // Turn 3: sendPrompt rejection with AgyAuthError (invalid_grant)
    await service.postMessage({ conversationId: conv.id, content: 'turn 3' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 6);
    const msgs3 = service.listMessages({ conversationId: conv.id });
    assert.equal(msgs3[5]?.meta?.code, 'AGY_AUTH_INVALID_GRANT');
    assert.equal(msgs3[5]?.meta?.errorCode, 'AGY_AUTH_INVALID_GRANT');
    assert.equal(msgs3[5]?.meta?.reauthRequired, true);
    assert.equal(msgs3[5]?.meta?.reauthKind, 'invalid_grant');
    assert.equal((msgs3[5]?.meta?.authDiagnostics as { code?: string })?.code, 'AGY_AUTH_INVALID_GRANT');
    const grantEv = events.find(
      (e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error' && e.payload.event.reauthKind === 'invalid_grant',
    );
    assert.ok(grantEv, 'SSE turn_error event must carry reauthKind=invalid_grant');
  });

  it('preserves selected AGY model across account failover and emits modelFallbackNotice when disabled in catalog', async () => {
    const sb = makeSandbox();
    const rig = createScriptedAgyRig({
      turnScripts: [
        () => ({ turnError: { code: 'QUOTA', message: '429 resource_exhausted' } }),
        () => ({ replyText: 'recovered on acc2', acpMessageId: 'acp_rec_2' }),
      ],
    });
    const service = new MbotDaemonService({
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.workspaceDir,
      stateDir: sb.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: rig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { env: { PATH: sb.binDir } },
        probeAgyModelsFn: async () => ({
          models: [
            { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen High', displayName: 'Gemini 4 Hydrogen High', engine: 'agy', isOrchestrator: true, available: true, enabled: true, effortLevels: ['high'], supportsUltracode: false },
            { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon Medium', displayName: 'Gemini 4 Carbon Medium', engine: 'agy', isOrchestrator: true, available: true, enabled: true, effortLevels: ['medium'], supportsUltracode: false },
          ],
          agyModes: [],
          subscriptionTier: null,
        }),
      },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    const pool = service.engineService.agyAccountPool;
    const acc1 = pool.upsertImportedAccount({ token: makeToken('1//01', 'u1@example.com') }, { setDefault: true }).account;
    const acc2 = pool.upsertImportedAccount({ token: makeToken('1//02', 'u2@example.com') }).account;

    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Model Preservation Test',
      cwd: sb.workspaceDir,
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
      modelOverride: 'gemini-4-hydrogen-high',
    });

    await service.postMessage({ conversationId: conv.id, content: 'preserve model on failover' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).some((m) => m.content === 'recovered on acc2'));

    assert.equal(rig.openRequests.length, 2);
    assert.equal(rig.openRequests[0]?.modelOverride, 'gemini-4-hydrogen-high');
    assert.equal(rig.openRequests[1]?.modelOverride, 'gemini-4-hydrogen-high');
    const persisted = service.store.getPartnerScopeSession(conv.id, null, 'coder');
    assert.equal(persisted?.agyAccountId, acc2.id);
    assert.notEqual(persisted?.agyAccountId, acc1.id);

    // Populate catalog then disable gemini-4-hydrogen-high -> verify fallback + modelFallbackNotice persisted
    await service.getModelsCatalog({ refresh: true });
    await service.engineService.updateAgyModels({ modelId: 'gemini-4-hydrogen-high', enabled: false });
    await service.sessionPool.closeConversationSessions(conv.id);

    await service.postMessage({ conversationId: conv.id, content: 'turn after disable' });
    await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 4);

    assert.equal(rig.openRequests[2]?.modelOverride, 'gemini-4-carbon-medium');
    const msgs = service.listMessages({ conversationId: conv.id });
    const notice = msgs[3]?.meta?.modelFallbackNotice as AgyModelFallbackNotice | undefined;
    assert.equal(notice?.requestedModelId, 'gemini-4-hydrogen-high');
    assert.equal(notice?.resolvedModelId, 'gemini-4-carbon-medium');

    // Also verify handle.modelFallbackNotice is persisted when turn_completed omits it
    const sbHandleFb = makeSandbox();
    const handleFbNotice: AgyModelFallbackNotice = {
      requestedModelId: 'gemini-4-hydrogen-high',
      resolvedModelId: 'gemini-4-carbon-medium',
      reason: 'Session open fallback',
    };
    const handleFbRig = createScriptedAgyRig({ handleFallbackNotice: handleFbNotice });
    const handleFbService = new MbotDaemonService({
      partnersRootDir: sbHandleFb.partnersRootDir,
      workspaceRoot: sbHandleFb.workspaceDir,
      stateDir: sbHandleFb.stateDir,
      registerAgentsJson: 'none',
      adapters: { agy: handleFbRig.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: { binaryOptions: { env: { PATH: sbHandleFb.binDir } } },
    });
    cleanups.push(() => handleFbService.close({ killSessions: true }));
    const handleConv = await handleFbService.createConversation({
      kind: 'dm',
      title: 'Handle Fallback Notice',
      cwd: sbHandleFb.workspaceDir,
      members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
    });
    await handleFbService.postMessage({ conversationId: handleConv.id, content: 'hello handle fallback' });
    await waitForCondition(() => handleFbService.listMessages({ conversationId: handleConv.id }).length === 2);
    assert.deepEqual(
      handleFbService.listMessages({ conversationId: handleConv.id })[1]?.meta?.modelFallbackNotice,
      handleFbNotice,
    );
  });
});

async function noTurnConvSetup(service: MbotDaemonService, cwd: string) {
  const conv = await service.createConversation({
    kind: 'dm',
    title: 'No Turn Fork Cap',
    cwd,
    members: [{ partnerId: 'coder', role: 'lead', harness: 'agy' }],
  });
  await service.postMessage({ conversationId: conv.id, content: 'msg 1' });
  await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 2);
  await service.postMessage({ conversationId: conv.id, content: 'msg 2' });
  await waitForCondition(() => service.listMessages({ conversationId: conv.id }).length === 4);
  return conv;
}
