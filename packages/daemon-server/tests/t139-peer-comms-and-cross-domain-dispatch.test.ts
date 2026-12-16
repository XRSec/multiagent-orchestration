/**
 * Purpose: Unit & live integration tests for Track T139 (PeerCommsService, dispatch-bridge-factory wiring, and SOUL.md Git/Peer policy).
 * Context: Covers (a) list_peers discovery, (b) direct intra-group Partner<->Partner messaging + anti-loop hops + busy coalescing,
 *          (c) DM -> Group cross-domain dispatch (including waitForReply & timeout), (d) Group -> External Partner DM auto-creation + depth/child guards,
 *          and (e) generic lead-orchestrator SOUL.md User-Authorized Git Policy & peer-comms hygiene.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t139-peer-comms-and-cross-domain-dispatch.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:test, @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCodemode } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { createDispatchSubsystem } from '../src/orchestrator/dispatch-bridge-factory.ts';
import type { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import {
  MAX_CROSS_DOMAIN_DEPTH,
  MAX_PEER_DIRECT_HOPS,
  PeerCommsService,
} from '../src/orchestrator/peer-comms-service.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

interface RecordedTurn {
  readonly partnerId: string;
  readonly sessionId: string;
  readonly prompt: string;
}

interface ControlledSession {
  readonly partnerId: string;
  readonly sessionId: string;
  finishTurn(replyText: string): void;
}

function writePartner(
  partnersRootDir: string,
  id: string,
  name: string,
  opts?: { guideOnly?: boolean },
): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name,
      description: `${name} description`,
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      ...(opts?.guideOnly ? { guideOnly: true } : {}),
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${name}\nCollaborate cleanly.\n`, 'utf8');
}

function createScriptedAdapter(opts?: {
  holdPartners?: ReadonlySet<string>;
  onPrompt?: (partnerId: string, prompt: string, callIndex: number) => string;
}) {
  const recorded: RecordedTurn[] = [];
  const controlled: ControlledSession[] = [];
  const callCounts = new Map<string, number>();
  let sessionSeq = 0;

  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const partnerId = request.artifact.partnerId;
      const sessionId = request.daemonSessionId ?? `inproc-t139-${++sessionSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;

      const emit = (partial: Record<string, unknown>): void => {
        const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      const finishTurn = (replyText: string): void => {
        const turnId = activeTurnId ?? `turn-${seq}`;
        emit({ kind: 'text_delta', turnId, delta: replyText });
        state = 'idle';
        activeTurnId = undefined;
        emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 24 } });
      };

      controlled.push({ partnerId, sessionId, finishTurn });

      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input) {
          const idx = (callCounts.get(partnerId) ?? 0) + 1;
          callCounts.set(partnerId, idx);
          const turnId = input.turnId ?? `turn-${partnerId}-${idx}`;
          recorded.push({ partnerId, sessionId, prompt: input.text });
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!opts?.holdPartners?.has(partnerId)) {
            const reply = opts?.onPrompt ? opts.onPrompt(partnerId, input.text, idx) : `ACK:${partnerId}#${idx}`;
            queueMicrotask(() => finishTurn(reply));
          }
          return { turnId };
        },
        async steer() {
          return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          activeTurnId = undefined;
          listeners.clear();
        },
      };
    },
  };

  return { adapter, recorded, controlled };
}

function setupFixture(opts?: {
  holdPartners?: ReadonlySet<string>;
  onPrompt?: (partnerId: string, prompt: string, callIndex: number) => string;
  maxDirectHops?: number;
  maxCrossDomainDepth?: number;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t139-'));
  const partnersRootDir = path.join(tmpDir, 'partners');
  writePartner(partnersRootDir, 'lead-alpha', 'Lead Alpha');
  writePartner(partnersRootDir, 'peer-beta', 'Peer Beta');
  writePartner(partnersRootDir, 'peer-gamma', 'Peer Gamma');
  writePartner(partnersRootDir, 'ext-auditor', 'External Auditor');
  writePartner(partnersRootDir, 'guide-helper', 'Guide Helper', { guideOnly: true });

  const store = new DaemonSqliteStore(path.join(tmpDir, 'daemon.sqlite'));
  const { adapter, recorded, controlled } = createScriptedAdapter(opts);
  const coordinator = new ConversationCoordinator({
    store,
    workspaceRoot: tmpDir,
    poolConfig: {
      partnersRootDir,
      stateDir: path.join(tmpDir, 'state'),
      workspaceRoot: tmpDir,
      brokerMode: 'in-process',
      registerAgentsJson: 'none',
      adapters: { agy: adapter },
    },
  });

  const stubManagedHarness = {} as unknown as ManagedHarnessManager;
  const subsystem = createDispatchSubsystem({
    store,
    sessionPool: coordinator.sessionPool,
    managedHarnessManager: stubManagedHarness,
    coordinator,
  });

  const peerComms =
    opts?.maxDirectHops !== undefined || opts?.maxCrossDomainDepth !== undefined
      ? new PeerCommsService({
          store,
          sessionPool: coordinator.sessionPool,
          coordinator,
          maxDirectHops: opts.maxDirectHops,
          maxCrossDomainDepth: opts.maxCrossDomainDepth,
        })
      : subsystem.peerCommsService;

  cleanups.push(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { tmpDir, store, coordinator, subsystem, peerComms, recorded, controlled };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  assert.ok(predicate(), 'Timed out waiting for async condition');
}

describe('T139-1: list_peers discovery & workspace/archive/guideOnly filtering', () => {
  it('discovers group members, non-guideOnly workspace partners, and non-trashed conversations across scopes', async () => {
    const { tmpDir, coordinator, peerComms } = setupFixture();
    await coordinator.reloadPartners();

    const groupConv = await coordinator.createConversation({
      kind: 'group',
      title: 'Alpha Project Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });
    const activeDm = await coordinator.createConversation({
      kind: 'dm',
      title: 'Auditor DM',
      cwd: tmpDir,
      members: [{ partnerId: 'ext-auditor', harness: 'agy', role: 'lead' }],
    });
    const archivedDm = await coordinator.createConversation({
      kind: 'dm',
      title: 'Old Archived DM',
      cwd: tmpDir,
      members: [{ partnerId: 'peer-gamma', harness: 'agy', role: 'lead' }],
    });
    await coordinator.updateConversation(archivedDm.id, { archived: true });
    const trashedDm = await coordinator.createConversation({
      kind: 'dm',
      title: 'Trashed DM',
      cwd: tmpDir,
      members: [{ partnerId: 'peer-gamma', harness: 'agy', role: 'lead' }],
    });
    await coordinator.deleteConversation(trashedDm.id);

    const ctx = { conversationId: groupConv.id, threadId: null, partnerId: 'lead-alpha' };
    const allRes = peerComms.listPeers(ctx, { scope: 'all' });
    assert.deepEqual(allRes.caller, { partnerId: 'lead-alpha', conversationId: groupConv.id });

    const groupMembers = allRes.groupMembers as Array<{ partnerId: string; isSelf: boolean }>;
    assert.deepEqual(groupMembers.map((m) => m.partnerId), ['lead-alpha', 'peer-beta']);
    assert.equal(groupMembers.find((m) => m.partnerId === 'lead-alpha')?.isSelf, true);

    const allPartners = allRes.allPartners as Array<{ partnerId: string }>;
    assert.equal(allPartners.some((p) => p.partnerId === 'ext-auditor'), true);
    assert.equal(allPartners.some((p) => p.partnerId === 'guide-helper'), false, 'guideOnly partners must be excluded');

    const convsDefault = allRes.conversations as Array<{ conversationId: string }>;
    assert.equal(convsDefault.some((c) => c.conversationId === groupConv.id), true);
    assert.equal(convsDefault.some((c) => c.conversationId === activeDm.id), true);
    assert.equal(convsDefault.some((c) => c.conversationId === archivedDm.id), false);
    assert.equal(convsDefault.some((c) => c.conversationId === trashedDm.id), false);

    const convsWithArchived = peerComms.listPeers(ctx, { scope: 'conversations', includeArchived: true });
    assert.equal('groupMembers' in convsWithArchived, false);
    assert.equal('allPartners' in convsWithArchived, false);
    const archivedList = convsWithArchived.conversations as Array<{ conversationId: string; archived: boolean }>;
    assert.equal(archivedList.some((c) => c.conversationId === archivedDm.id && c.archived === true), true);
    assert.equal(archivedList.some((c) => c.conversationId === trashedDm.id), false);

    const groupOnly = peerComms.listPeers(ctx, { scope: 'group' });
    assert.equal('groupMembers' in groupOnly, true);
    assert.equal('allPartners' in groupOnly, false);
    assert.equal('conversations' in groupOnly, false);
  });
});

describe('T139-2: Direct intra-group Partner <-> Partner messaging & guards', () => {
  it('supports specialist-to-specialist and lead-to-specialist messaging by ID and display name, plus dispatch-bridge-factory wiring', async () => {
    const { tmpDir, coordinator, subsystem, recorded } = setupFixture();
    await coordinator.reloadPartners();

    const groupConv = await coordinator.createConversation({
      kind: 'group',
      title: 'Direct Peer Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
        { partnerId: 'peer-gamma', harness: 'agy', role: 'specialist' },
      ],
    });

    // Lead -> specialist by ID
    const r1 = await subsystem.peerCommsService.sendToPeer(
      { conversationId: groupConv.id, threadId: null, partnerId: 'lead-alpha' },
      { target: 'peer-beta', message: 'Check backend route', replyExpected: true },
    );
    assert.equal(r1.dispatched, true);
    assert.equal(r1.mode, 'direct_peer');
    assert.equal(r1.hop, 1);
    assert.equal(r1.maxDirectHops, MAX_PEER_DIRECT_HOPS);

    // Specialist -> Specialist by case-insensitive display name!
    const r2 = await subsystem.peerCommsService.sendToPeer(
      { conversationId: groupConv.id, threadId: null, partnerId: 'peer-beta' },
      { target: 'peer gamma', message: 'Share schema fixture', replyExpected: false },
    );
    assert.equal(r2.dispatched, true);
    assert.equal(r2.targetPartnerId, 'peer-gamma');
    assert.equal(r2.hop, 2);

    await waitFor(() => recorded.filter((r) => r.partnerId === 'peer-gamma').length === 1);
    const betaPrompt = recorded.find((r) => r.partnerId === 'peer-beta')!.prompt;
    const gammaPrompt = recorded.find((r) => r.partnerId === 'peer-gamma')!.prompt;
    assert.match(betaPrompt, /<peer_message from="@lead-alpha" hop="1\/3" reply_expected="true">/);
    assert.match(gammaPrompt, /<peer_message from="@peer-beta" hop="2\/3" reply_expected="false">/);

    // Verify dispatch-bridge-factory.ts wired peerComms onto RuntimeMcpHost sessions!
    const bound = await coordinator.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'lead-alpha',
      conversationId: groupConv.id,
      workspaceRoot: tmpDir,
      snapshot: coordinator.sessionPool.registry.getPartnerManifest('lead-alpha')
        ? (await coordinator.sessionPool.compilePartner('lead-alpha', 'agy', tmpDir)).snapshot
        : (await coordinator.sessionPool.compilePartner('lead-alpha', 'agy', tmpDir)).snapshot,
    });
    const codeRes = await executeCodemode({
      tools: bound.tools as unknown as Record<string, unknown>,
      code: `
        const listed = await tools.list_peers({ scope: 'group' });
        const sent = await tools.send_to_peer({ target: 'peer-gamma', message: 'Via runtimeMcpHost bridge' });
        return { listed, sent };
      `,
    });
    assert.equal(codeRes.ok, true, codeRes.error);
    const parsed = codeRes.result as { listed: { groupMembers: unknown[] }; sent: { dispatched: boolean; targetPartnerId: string } };
    assert.equal(parsed.listed.groupMembers.length, 3);
    assert.equal(parsed.sent.dispatched, true);
    assert.equal(parsed.sent.targetPartnerId, 'peer-gamma');
  });

  it('blocks self-messaging, guideOnly, unknown peers/convs, archived/trashed targets, and enforces maxDirectHops with resetDepth', async () => {
    const { tmpDir, coordinator, subsystem, peerComms } = setupFixture({ maxDirectHops: 2 });
    await coordinator.reloadPartners();

    const groupConv = await coordinator.createConversation({
      kind: 'group',
      title: 'Guard Checks Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });
    const archivedGroup = await coordinator.createConversation({
      kind: 'group',
      title: 'Archived Group',
      cwd: tmpDir,
      members: [{ partnerId: 'peer-gamma', harness: 'agy', role: 'lead' }],
    });
    await coordinator.updateConversation(archivedGroup.id, { archived: true });
    const trashedGroup = await coordinator.createConversation({
      kind: 'group',
      title: 'Trashed Group',
      cwd: tmpDir,
      members: [{ partnerId: 'peer-gamma', harness: 'agy', role: 'lead' }],
    });
    await coordinator.deleteConversation(trashedGroup.id);

    const alphaCtx = { conversationId: groupConv.id, threadId: null, partnerId: 'lead-alpha' };
    const betaCtx = { conversationId: groupConv.id, threadId: null, partnerId: 'peer-beta' };

    await assert.rejects(
      () => peerComms.sendToPeer(alphaCtx, { target: 'lead-alpha', message: 'self' }),
      /\[PEER_SELF_MESSAGE_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => peerComms.sendToPeer(alphaCtx, { target: 'guide-helper', message: 'guide' }),
      /\[PEER_GUIDE_ONLY_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => peerComms.sendToPeer(alphaCtx, { target: 'missing-partner', message: 'nope' }),
      /\[PEER_NOT_FOUND\]/,
    );
    await assert.rejects(
      () => peerComms.dispatchCrossConversation(alphaCtx, { targetConversationId: 'conv-nonexistent', message: 'nope' }),
      /\[CONVERSATION_NOT_FOUND\]/,
    );
    await assert.rejects(
      () => peerComms.dispatchCrossConversation(alphaCtx, { targetConversationId: archivedGroup.id, message: 'archived' }),
      /\[CONVERSATION_NOT_WRITABLE\]/,
    );
    await assert.rejects(
      () => peerComms.dispatchCrossConversation(alphaCtx, { targetConversationId: trashedGroup.id, message: 'trashed' }),
      /\[CONVERSATION_NOT_WRITABLE\]/,
    );

    // Hop 1: alpha -> beta
    await peerComms.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'hop 1' });
    // Hop 2: beta -> alpha
    await peerComms.sendToPeer(betaCtx, { target: 'lead-alpha', message: 'hop 2' });
    // Hop 3: alpha -> beta exceeds maxDirectHops=2
    await assert.rejects(
      () => peerComms.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'hop 3' }),
      /\[PEER_MAX_HOPS_EXCEEDED\]/,
    );

    // resetDepth restores hop budget
    peerComms.resetDepth(groupConv.id, null);
    const afterReset = await peerComms.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'fresh hop' });
    assert.equal(afterReset.hop, 1);

    // User message on stream resets subsystem.peerCommsService depth automatically
    await subsystem.peerCommsService.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'sub 1' });
    await subsystem.peerCommsService.sendToPeer(betaCtx, { target: 'lead-alpha', message: 'sub 2' });
    await subsystem.peerCommsService.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'sub 3' });
    await assert.rejects(
      () => subsystem.peerCommsService.sendToPeer(betaCtx, { target: 'lead-alpha', message: 'sub 4' }),
      /\[PEER_MAX_HOPS_EXCEEDED\]/,
    );
    await coordinator.postMessage({ conversationId: groupConv.id, content: 'New human directive resets peer hops' });
    const afterUserReset = await subsystem.peerCommsService.sendToPeer(betaCtx, { target: 'lead-alpha', message: 'post-user hop 1' });
    assert.equal(afterUserReset.hop, 1);
  });

  it('coalesces busy target wakes when target partner is mid-turn in a multi-member group', async () => {
    const { tmpDir, coordinator, peerComms, controlled } = setupFixture({
      holdPartners: new Set(['peer-beta']),
    });
    await coordinator.reloadPartners();

    const groupConv = await coordinator.createConversation({
      kind: 'group',
      title: 'Busy Coalesce Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    const alphaCtx = { conversationId: groupConv.id, threadId: null, partnerId: 'lead-alpha' };
    const first = await peerComms.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'First task' });
    assert.equal(first.coalesced, false);

    // peer-beta is currently running (held), so second send coalesces
    const second = await peerComms.sendToPeer(alphaCtx, { target: 'peer-beta', message: 'Second coalesced update' });
    assert.equal(second.coalesced, true);
    assert.equal(second.wakeKind, 'queued');

    controlled.find((c) => c.partnerId === 'peer-beta')?.finishTurn('Finished first');
    await waitFor(() => controlled.filter((c) => c.partnerId === 'peer-beta').length >= 1);
  });
});

describe('T139-3: DM <-> Group cross-domain dispatch, waitForReply, auto-DM creation & depth/child guards', () => {
  it('dispatches from 1:1 DM to a group lead or specific member and returns replyText when waitForReply is true', async () => {
    const { tmpDir, coordinator, peerComms, recorded } = setupFixture({
      onPrompt: (partnerId, prompt) => {
        if (partnerId === 'lead-alpha') return 'GROUP_LEAD_STATUS: green';
        if (partnerId === 'peer-beta') return `BETA_GOT:${prompt.includes('from_partner="ext-auditor"')}`;
        return 'OK';
      },
    });
    await coordinator.reloadPartners();

    const dmConv = await coordinator.createConversation({
      kind: 'dm',
      title: 'Auditor 1:1 DM',
      cwd: tmpDir,
      members: [{ partnerId: 'ext-auditor', harness: 'agy', role: 'lead' }],
    });
    const projectGroup = await coordinator.createConversation({
      kind: 'group',
      title: 'Backend Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    const dmCtx = { conversationId: dmConv.id, threadId: null, partnerId: 'ext-auditor' };

    // DM -> Group lead (targetPartnerId omitted -> defaults to lead) with waitForReply: true
    const leadRes = await peerComms.dispatchCrossConversation(dmCtx, {
      targetConversationId: projectGroup.id,
      message: 'Please report current release readiness.',
      waitForReply: true,
      timeoutMs: 5_000,
    });
    assert.equal(leadRes.dispatched, true);
    assert.equal(leadRes.mode, 'cross_domain');
    assert.equal(leadRes.targetConversationId, projectGroup.id);
    assert.equal(leadRes.targetPartnerId, 'lead-alpha');
    assert.equal(leadRes.depth, 1);
    assert.equal(leadRes.timedOut, false);
    assert.equal(leadRes.replyText, 'GROUP_LEAD_STATUS: green');

    // DM -> Specific group specialist via sendToPeer({ conversationId, target })
    const specRes = await peerComms.sendToPeer(dmCtx, {
      conversationId: projectGroup.id,
      target: 'Peer Beta',
      message: 'Verify database migrations.',
    });
    assert.equal(specRes.dispatched, true);
    assert.equal(specRes.mode, 'cross_domain');
    assert.equal(specRes.targetConversationId, projectGroup.id);
    assert.equal(specRes.targetPartnerId, 'peer-beta');

    await waitFor(() => recorded.some((r) => r.partnerId === 'peer-beta'));
    const msgs = coordinator.listMessages({ conversationId: projectGroup.id });
    assert.equal(
      msgs.some((m) => m.senderKind === 'system' && m.senderId === 'ext-auditor' && m.content.includes('<cross_domain_dispatch')),
      true,
    );
  });

  it('returns timedOut: true when waitForReply exceeds timeoutMs', async () => {
    const { tmpDir, coordinator, peerComms, controlled } = setupFixture({
      holdPartners: new Set(['lead-alpha']),
    });
    await coordinator.reloadPartners();

    const dmConv = await coordinator.createConversation({
      kind: 'dm',
      title: 'Auditor DM',
      cwd: tmpDir,
      members: [{ partnerId: 'ext-auditor', harness: 'agy', role: 'lead' }],
    });
    const projectGroup = await coordinator.createConversation({
      kind: 'group',
      title: 'Slow Group',
      cwd: tmpDir,
      members: [{ partnerId: 'lead-alpha', harness: 'agy', role: 'lead' }],
    });

    const res = await peerComms.dispatchCrossConversation(
      { conversationId: dmConv.id, threadId: null, partnerId: 'ext-auditor' },
      { targetConversationId: projectGroup.id, message: 'Slow query', waitForReply: true, timeoutMs: 40 },
    );
    assert.equal(res.dispatched, true);
    assert.equal(res.timedOut, true);
    assert.equal(res.wakeKind, 'queued');
    controlled.find((c) => c.partnerId === 'lead-alpha')?.finishTurn('Late reply');
  });

  it('auto-creates/reuses a 1:1 DM for an external specialist, enforces maxCrossDomainDepth, and blocks managed children', async () => {
    const { tmpDir, coordinator, peerComms, recorded } = setupFixture();
    await coordinator.reloadPartners();

    const projectGroup = await coordinator.createConversation({
      kind: 'group',
      title: 'Main Engineering Group',
      cwd: tmpDir,
      members: [
        { partnerId: 'lead-alpha', harness: 'agy', role: 'lead' },
        { partnerId: 'peer-beta', harness: 'agy', role: 'specialist' },
      ],
    });

    const groupLeadCtx = { conversationId: projectGroup.id, threadId: null, partnerId: 'lead-alpha' };

    // External specialist not in projectGroup -> auto-creates a 1:1 DM!
    const first = await peerComms.sendToPeer(groupLeadCtx, {
      target: 'ext-auditor',
      message: 'Audit our auth flow.',
    });
    assert.equal(first.dispatched, true);
    assert.equal(first.mode, 'cross_domain');
    assert.equal(first.targetPartnerId, 'ext-auditor');
    assert.equal(first.depth, 1);

    const createdDmId = first.targetConversationId as string;
    const createdDm = coordinator.getConversation(createdDmId);
    assert.ok(createdDm);
    assert.equal(createdDm.kind, 'dm');
    assert.equal(createdDm.members[0]?.partnerId, 'ext-auditor');

    // Second dispatch to ext-auditor reuses existing active DM
    const second = await peerComms.dispatchCrossConversation(groupLeadCtx, {
      targetPartnerId: 'ext-auditor',
      message: 'Follow-up question.',
    });
    assert.equal(second.targetConversationId, createdDmId);

    await waitFor(() => recorded.filter((r) => r.partnerId === 'ext-auditor').length === 2);
    assert.match(recorded.find((r) => r.partnerId === 'ext-auditor')!.prompt, /<cross_domain_dispatch from_conversation=/);

    // Chain depth guard: group (0) -> ext-auditor DM (1) -> peer-gamma DM (2) -> blocked at depth 3 > MAX_CROSS_DOMAIN_DEPTH(2)
    assert.equal(MAX_CROSS_DOMAIN_DEPTH, 2);
    const auditorCtx = { conversationId: createdDmId, threadId: null, partnerId: 'ext-auditor' };
    const hop2 = await peerComms.dispatchCrossConversation(auditorCtx, {
      targetPartnerId: 'peer-gamma',
      message: 'Depth 2 hop',
    });
    assert.equal(hop2.depth, 2);

    const gammaCtx = { conversationId: hop2.targetConversationId as string, threadId: null, partnerId: 'peer-gamma' };
    await assert.rejects(
      () => peerComms.dispatchCrossConversation(gammaCtx, { targetConversationId: projectGroup.id, message: 'Depth 3 blocked' }),
      /\[CROSS_DOMAIN_MAX_DEPTH\]/,
    );

    // Managed child workers are strictly blocked from both sendToPeer and dispatchCrossConversation
    const childCtx = { conversationId: projectGroup.id, threadId: null, partnerId: 'lead-code', isManagedChild: true };
    await assert.rejects(
      () => peerComms.sendToPeer(childCtx, { target: 'peer-beta', message: 'blocked' }),
      /\[CROSS_DOMAIN_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => peerComms.dispatchCrossConversation(childCtx, { targetPartnerId: 'ext-auditor', message: 'blocked' }),
      /\[CROSS_DOMAIN_FORBIDDEN\]/,
    );
  });
});

describe('T139-4: Generic lead-orchestrator SOUL.md User-Authorized Git Policy & Peer Comms hygiene', () => {
  it('validates User-Authorized Git Policy, peer comms tool docs, D11 pure en-US, D7 clean, and zero hardcoded peer names', () => {
    const bundledPath = path.join(REPO_ROOT, 'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md');
    const workspacePath = path.join(REPO_ROOT, '.mbot/partners/lead-orchestrator/SOUL.md');
    const bundled = fs.readFileSync(bundledPath, 'utf8');
    if (fs.existsSync(workspacePath)) {
      assert.equal(bundled, fs.readFileSync(workspacePath, 'utf8'), 'Bundled and .mbot lead-orchestrator SOUL.md must stay identical');
    }
    assert.equal(/[\u4e00-\u9fff]/.test(bundled), false, 'SOUL.md must remain D11 pure en-US');
    assert.equal(bundled.includes('/Users/'), false, 'SOUL.md must remain D7 clean');
    assert.equal(/tunnelflow/i.test(bundled), false, 'SOUL.md must never hardcode specific peer names');

    // User-Authorized Git Policy assertions
    assert.match(bundled, /User-Authorized Git Policy/i);
    assert.match(bundled, /When the user explicitly instructs/i);
    assert.match(bundled, /fully authorized to execute those requested git operations/i);
    assert.match(bundled, /Permanently refuse destructive history rewrites/i);
    assert.doesNotMatch(bundled, /Never run `git commit`/i);

    // Peer comms & cross-domain tool docs
    assert.match(bundled, /tools\.list_peers/);
    assert.match(bundled, /tools\.send_to_peer/);
    assert.match(bundled, /tools\.dispatch_cross_conversation/);
  });
});
