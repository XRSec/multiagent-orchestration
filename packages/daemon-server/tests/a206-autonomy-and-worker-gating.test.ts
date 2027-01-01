/**
 * Purpose: Comprehensive unit & integration tests for A-206 Layer B.2 autonomyPolicy, universal role charter, UserQuestionPolicy hard-gating, and worker ask_lead binding.
 * Context: Verifies contracts-group-settings, group-autonomy-charter, worker-ask-lead-binding, blackboard-coordinator, session-pool, managed-harness-manager, permission bridges, and bundled lead-orchestrator SOUL.md.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/daemon-server/tests/a206-autonomy-and-worker-gating.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import {
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
  type PartnerRuntimeSnapshot,
  type PermissionResponseInput,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore, PartnerMemoryStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import {
  GroupAutonomyPolicySchema,
  GroupSettingsError,
  GroupSettingsSchema,
  MAX_GROUP_ESCALATION_RED_LINES,
  UpdateGroupSettingsInputSchema,
  type ConversationRecord,
  type DaemonStreamPayload,
} from '../src/contracts.ts';
import { ConversationMemberStore } from '../src/db/conversation-member-store.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createMbotDaemon } from '../src/index.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { buildWaveSettledWakePrompt } from '../src/orchestrator/dispatch-wave-helper.ts';
import { buildWorkerQuestionWakePrompt } from '../src/orchestrator/dispatch-queue-helpers.ts';
import {
  buildGroupRoleCharterBlock,
  resolveGroupAutonomyPolicy,
  resolveSessionUserQuestionPolicy,
} from '../src/orchestrator/group-autonomy-charter.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { bridgeManagedPermissionEvent } from '../src/orchestrator/managed-harness-permission-bridge.ts';
import { RuntimeMcpHost } from '../src/orchestrator/runtime-mcp-host.ts';
import { createScopeTurnEventHandler, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';
import { PartnerSessionPool } from '../src/orchestrator/session-pool.ts';
import {
  WORKER_ASK_LEAD_FORBIDDEN_CODE,
  buildWorkerAskLeadToolsApi,
} from '../src/orchestrator/worker-ask-lead-binding.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  readonly permissionResponses: PermissionResponseInput[];
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text?: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePartnerFixture(partnersRootDir: string, id: string, opts?: { defaultHarness?: HarnessId; delegatesTo?: string[]; mbotControlEnabled?: boolean }): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Partner ${id}`,
      defaultHarness: opts?.defaultHarness ?? 'claude-code',
      modelTier: 'pro',
      nativeTools: ['Read', 'Write'],
      skills: [],
      mcpServers: [],
      ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
      ...(opts?.mbotControlEnabled !== undefined ? { mbotControlEnabled: opts.mbotControlEnabled } : {}),
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`, 'utf8');
}

function createFakeAdapter(
  harness: HarnessId,
  controls: FakeSessionControl[],
  options?: { holdTurn?: boolean },
): HarnessAdapter {
  let sessionCounter = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}-${++sessionCounter}`;
      let seq = 0;
      let turnCounter = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const permissionResponses: PermissionResponseInput[] = [];
      const ctrl: FakeSessionControl = {
        request,
        sentTexts: [],
        permissionResponses,
        emit(partial) {
          seq += 1;
          const ev = {
            ...partial,
            seq,
            sessionId,
            partnerId: request.artifact.partnerId,
            timestamp: new Date().toISOString(),
          } as NormalizedTurnEvent;
          for (const listener of [...listeners]) listener(ev);
        },
        finishTurn(text = 'done') {
          const turnId = activeTurnId ?? `turn-${turnCounter}`;
          if (text) ctrl.emit({ kind: 'text_delta', turnId, delta: text });
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 80 } });
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${++turnCounter}`;
          ctrl.sentTexts.push(input.text);
          state = 'running';
          activeTurnId = turnId;
          ctrl.emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!options?.holdTurn) ctrl.finishTurn('ok');
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission(payload) { permissionResponses.push(payload); },
        async updateSessionConfig() {},
        async abort() { state = 'idle'; activeTurnId = undefined; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

async function callMcpCodemode(url: string, code: string): Promise<{ status: number; isError?: boolean; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code } } }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  return {
    status: res.status,
    isError: body.result?.isError,
    text: body.result?.content?.[0]?.text ?? body.error?.message ?? '',
  };
}

describe('A-206 Layer B.2: Group autonomyPolicy contracts & GroupSettingsService persistence', () => {
  it('validates GroupAutonomyPolicySchema, GroupSettingsSchema, UpdateGroupSettingsInputSchema, and escalationRedLines bounds', () => {
    assert.deepEqual(GroupAutonomyPolicySchema.options, ['autonomous_tactical', 'ask_user']);
    assert.equal(GroupSettingsSchema.safeParse({ autonomyPolicy: 'autonomous_tactical', escalationRedLines: ['  Never push to main  '] }).success, true);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ autonomyPolicy: 'ask_user' }).success, true);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ escalationRedLines: [] }).success, true);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ autonomyPolicy: 'invalid' }).success, false);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ escalationRedLines: ['   '] }).success, false);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ escalationRedLines: ['x'.repeat(201)] }).success, false);
    const overLimit = Array.from({ length: MAX_GROUP_ESCALATION_RED_LINES + 1 }, (_, i) => `rule-${i}`);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ escalationRedLines: overLimit }).success, false);
  });

  it('persists autonomyPolicy and escalationRedLines via GroupSettingsService without resetting active sessions and preserves backward compatibility', async () => {
    const root = mkTempDir('mbot-a206-gs-');
    const partnersRootDir = path.join(root, 'partners');
    writePartnerFixture(partnersRootDir, 'captain', { defaultHarness: 'agy' });
    writePartnerFixture(partnersRootDir, 'builder', { defaultHarness: 'agy' });

    const controls: FakeSessionControl[] = [];
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(root, 'daemon.sqlite'),
      stateDir: path.join(root, '.mbot'),
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      webUiDistDir: false,
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: createFakeAdapter('agy', controls), 'claude-code': createFakeAdapter('claude-code', controls) },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'Policy Group',
      cwd: root,
      members: [
        { partnerId: 'captain', role: 'lead' },
        { partnerId: 'builder', role: 'specialist' },
      ],
    });
    // Legacy omitted policy resolves to autonomous_tactical for groups with a lead
    assert.equal(resolveGroupAutonomyPolicy(conv), 'autonomous_tactical');

    const updated1 = await daemon.service.groupSettings.updateGroupSettings(conv.id, {
      autonomyPolicy: 'ask_user',
      escalationRedLines: ['  Never alter production DB  ', 'Never alter production DB', 'No external spend'],
    });
    assert.equal(updated1.meta?.autonomyPolicy, 'ask_user');
    assert.deepEqual(updated1.meta?.escalationRedLines, ['Never alter production DB', 'No external spend']);
    assert.equal(resolveGroupAutonomyPolicy(updated1), 'ask_user');

    // HTTP PATCH roundtrip also persists and clears empty escalationRedLines cleanly
    const patchRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/group-settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autonomyPolicy: 'autonomous_tactical', escalationRedLines: [] }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { ok: boolean; data: ConversationRecord };
    assert.equal(patchJson.ok, true);
    assert.equal(patchJson.data.meta?.autonomyPolicy, 'autonomous_tactical');
    assert.equal('escalationRedLines' in (patchJson.data.meta ?? {}), false);

    // Invalid escalationRedLines returns 400 VALIDATION_ERROR
    await assert.rejects(
      () => daemon.service.groupSettings.updateGroupSettings(conv.id, { escalationRedLines: ['   '] }),
      (err: unknown) => err instanceof GroupSettingsError && err.status === 400 && err.code === 'VALIDATION_ERROR',
    );
  });
});

describe('A-206 Layer B.2: Universal role charter, UserQuestionPolicy resolution & prompt assembly', () => {
  it('resolves UserQuestionPolicy universally without partnerId hardcoding', () => {
    assert.equal(resolveSessionUserQuestionPolicy({ isManagedWorker: true, conversationKind: 'dm', memberRole: 'lead' }), 'block_to_lead');
    assert.equal(resolveSessionUserQuestionPolicy({ conversationKind: 'group', hasGroupLead: true, memberRole: 'specialist' }), 'block_to_lead');
    assert.equal(resolveSessionUserQuestionPolicy({ conversationKind: 'group', hasGroupLead: true, memberRole: 'lead' }), 'allow');
    assert.equal(resolveSessionUserQuestionPolicy({ conversationKind: 'group', hasGroupLead: false, memberRole: 'specialist' }), 'allow');
    assert.equal(resolveSessionUserQuestionPolicy({ conversationKind: 'dm', memberRole: 'specialist' }), 'allow');
  });

  it('injects <group_role_charter> for ANY group lead partnerId and specialists while skipping DM and flat groups', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const dir = mkTempDir('mbot-a206-bb-');
    const bb = new GroupBlackboardStore(store.db, { mbotDir: dir });
    const memoryStore = new PartnerMemoryStore(store.db);
    const now = '2026-12-31T00:00:00.000Z';

    store.createConversation({
      id: 'grp-custom',
      kind: 'group',
      title: 'Custom Lead Group',
      replyMode: 'lead',
      cwd: dir,
      keepAlive: true,
      meta: { escalationRedLines: ['Never rewrite git history'] },
      members: [
        { conversationId: 'grp-custom', partnerId: 'alpha-captain', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'grp-custom', partnerId: 'beta-analyst', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'grp-flat',
      kind: 'group',
      title: 'Flat Group',
      replyMode: 'all',
      cwd: dir,
      keepAlive: true,
      members: [
        { conversationId: 'grp-flat', partnerId: 'peer-a', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 },
        { conversationId: 'grp-flat', partnerId: 'peer-b', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'dm-1',
      kind: 'dm',
      title: 'DM',
      replyMode: 'all',
      cwd: dir,
      keepAlive: true,
      members: [{ conversationId: 'dm-1', partnerId: 'alpha-captain', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    memoryStore.upsertMemory({
      partnerId: 'alpha-captain',
      scopeKind: 'group_private',
      scopeId: 'grp-custom',
      category: 'workflow',
      keySlug: 'smoke-test',
      content: 'Remember smoke test',
    });

    const coord = new BlackboardCoordinator({
      store,
      blackboardStore: bb,
      partnerMemoryStore: memoryStore,
      orchestration: { getQueueStatus: () => ({ items: [] }), cancelQueuedMessage: () => false } as never,
      appendChatMessage: () => { throw new Error('unused'); },
    });

    // Arbitrary lead partnerId receives lead charter before partner_group_private_memory, preserving Byte-0 userText
    const leadPrompt = coord.assembleOutboundPrompt({ conversationId: 'grp-custom', partnerId: 'alpha-captain', userText: 'Ship phase 2' });
    assert.ok(leadPrompt.startsWith('Ship phase 2'));
    assert.ok(leadPrompt.endsWith('</partner_group_private_memory>'));
    assert.match(leadPrompt, /<group_role_charter role="lead" autonomy="autonomous_tactical">/);
    assert.match(leadPrompt, /\(Recommended\)/);
    assert.match(leadPrompt, /Never rewrite git history/);

    // Specialist receives block_to_lead charter
    const specPrompt = coord.assembleOutboundPrompt({ conversationId: 'grp-custom', partnerId: 'beta-analyst', userText: 'Analyze logs' });
    assert.match(specPrompt, /<group_role_charter role="specialist" user_question_policy="block_to_lead">/);
    assert.match(specPrompt, /tools\.ask_lead/);

    // Group with ask_user updates charter cleanly
    new ConversationMemberStore(store).updateGroupSettings('grp-custom', { autonomyPolicy: 'ask_user' });
    const askUserLeadPrompt = coord.assembleOutboundPrompt({ conversationId: 'grp-custom', partnerId: 'alpha-captain', userText: 'Pick DB' });
    assert.match(askUserLeadPrompt, /<group_role_charter role="lead" autonomy="ask_user">/);

    // Flat group and DM do NOT inject <group_role_charter>
    const flatPrompt = coord.assembleOutboundPrompt({ conversationId: 'grp-flat', partnerId: 'peer-a', userText: 'Hello' });
    assert.doesNotMatch(flatPrompt, /<group_role_charter/);
    const dmPrompt = coord.assembleOutboundPrompt({ conversationId: 'dm-1', partnerId: 'alpha-captain', userText: 'Hi DM' });
    assert.doesNotMatch(dmPrompt, /<group_role_charter/);

    // Direct charter + wake prompt guidance checks
    assert.match(buildGroupRoleCharterBlock({ role: 'lead', autonomyPolicy: 'autonomous_tactical' }), /1-line post-decision transparency/);
    const wavePrompt = buildWaveSettledWakePrompt('w1', [], new Map(), 'autonomous_tactical');
    assert.match(wavePrompt, /Guidance: Autonomous tactical proxy:/);
    const wqPrompt = buildWorkerQuestionWakePrompt({
      id: 'q1', jobId: 'j1', conversationId: 'grp-custom', threadId: null,
      fromPartnerId: 'lead-code', toLeadId: 'alpha-captain', question: 'Use sqlite?',
      context: null, options: ['SQLite (Recommended)', 'JSON'], status: 'pending',
      answer: null, grantedPaths: [], createdAt: now, answeredAt: null,
    }, 'autonomous_tactical');
    assert.match(wqPrompt, /Guidance: Autonomous tactical proxy:/);
    assert.match(wqPrompt, /tools\.answer_worker/);
  });
});

describe('A-206 Layer B.2: Runtime UserQuestionPolicy openSession wiring & defense-in-depth bridges', () => {
  it('wires userQuestionPolicy on Group/DM openSession and blocks specialist/managed ask_question without emitting pending tickets', async () => {
    const root = mkTempDir('mbot-a206-gate-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartnerFixture(partnersRootDir, 'captain', { defaultHarness: 'agy' });
    writePartnerFixture(partnersRootDir, 'worker-bee', { defaultHarness: 'agy' });

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = '2026-12-31T00:00:00.000Z';
    store.createConversation({
      id: 'grp-gate',
      kind: 'group',
      title: 'Gate Group',
      replyMode: 'lead',
      cwd: root,
      keepAlive: true,
      members: [
        { conversationId: 'grp-gate', partnerId: 'captain', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'grp-gate', partnerId: 'worker-bee', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'dm-gate',
      kind: 'dm',
      title: 'DM Gate',
      replyMode: 'all',
      cwd: root,
      keepAlive: true,
      members: [{ conversationId: 'dm-gate', partnerId: 'worker-bee', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });

    const controls: FakeSessionControl[] = [];
    const emitted: DaemonStreamPayload[] = [];
    const emitStreamEvent = (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }) => {
      emitted.push(input.payload);
      return store.appendStreamEvent(input);
    };
    const appendChatMessage = (input: { conversationId: string; threadId?: string | null; senderKind: 'user' | 'partner' | 'system'; senderId: string; content: string; mentions?: string[]; turnId?: string; meta?: Record<string, unknown> }) =>
      store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 });

    const pool = new PartnerSessionPool({
      store,
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      registerAgentsJson: 'none',
      brokerMode: 'in-process',
      adapters: { agy: createFakeAdapter('agy', controls, { holdTurn: true }) },
      emitStreamEvent,
      appendChatMessage,
    });
    cleanups.push(() => pool.closeAll({ killSessions: true }));
    await pool.reloadPartners();

    const leadPooled = await pool.ensureScopeSession({ conversationId: 'grp-gate', threadId: null, partnerId: 'captain', harness: 'agy', cwd: root });
    const specPooled = await pool.ensureScopeSession({ conversationId: 'grp-gate', threadId: null, partnerId: 'worker-bee', harness: 'agy', cwd: root });
    const dmPooled = await pool.ensureScopeSession({ conversationId: 'dm-gate', threadId: null, partnerId: 'worker-bee', harness: 'agy', cwd: root });

    assert.equal(controls[0]?.request.userQuestionPolicy, 'allow');
    assert.equal(controls[1]?.request.userQuestionPolicy, 'block_to_lead');
    assert.equal(controls[2]?.request.userQuestionPolicy, 'allow');

    // Defense-in-depth in scope-turn-handler: specialist interactive question is cancelled immediately with zero pending ticket
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });
    const specTarget: ScopeTurnTarget = {
      scopeKey: specPooled.scopeKey, conversationId: 'grp-gate', threadId: null, partnerId: 'worker-bee',
      harness: 'agy', handle: specPooled.handle, activeTurn: null,
    };
    handler(specTarget, {
      seq: 1, sessionId: specPooled.handle.sessionId, turnId: 't1', partnerId: 'worker-bee', timestamp: now,
      kind: 'permission_requested', requestId: 'req-spec-ask', toolName: 'ask_question', summary: 'Ask user?',
      options: [{ optionId: 'allow', name: 'Allow' }], questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
    });
    assert.equal(store.listPendingPermissionTickets('grp-gate').length, 0);
    assert.equal(emitted.some((p) => p.type === 'permission_ticket' && p.ticket.requestId === 'req-spec-ask'), false);
    assert.deepEqual(controls[1]?.permissionResponses, [{
      requestId: 'req-spec-ask', cancelled: true, customText: BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
    }]);

    // Regular non-question permission on specialist MUST still create a pending ticket
    handler(specTarget, {
      seq: 2, sessionId: specPooled.handle.sessionId, turnId: 't1', partnerId: 'worker-bee', timestamp: now,
      kind: 'permission_requested', requestId: 'req-spec-bash', toolName: 'bash', summary: 'Run ls',
      options: [{ optionId: 'allow', name: 'Allow' }],
    });
    assert.equal(store.listPendingPermissionTickets('grp-gate').some((t) => t.requestId === 'req-spec-bash'), true);

    // Lead ask_question (policy='allow') MUST still create a pending ticket
    const leadTarget: ScopeTurnTarget = {
      scopeKey: leadPooled.scopeKey, conversationId: 'grp-gate', threadId: null, partnerId: 'captain',
      harness: 'agy', handle: leadPooled.handle, activeTurn: null,
    };
    handler(leadTarget, {
      seq: 1, sessionId: leadPooled.handle.sessionId, turnId: 't2', partnerId: 'captain', timestamp: now,
      kind: 'permission_requested', requestId: 'req-lead-ask', toolName: 'AskUserQuestion', summary: 'Red line?',
      options: [{ optionId: 'allow', name: 'Allow' }], questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }] }],
    });
    assert.equal(store.listPendingPermissionTickets('grp-gate').some((t) => t.requestId === 'req-lead-ask'), true);
    assert.ok(dmPooled);

    // Defense-in-depth in managed-harness-permission-bridge: worker AskUserQuestion is cancelled immediately
    const managedStore = new ManagedHarnessStore(store.db);
    const run = managedStore.upsertRun({
      runId: 'run-w1', parentConversationId: 'grp-gate', parentThreadId: null, parentPartnerId: 'captain',
      daemonSessionId: 'ds-w1', externalSessionId: null, harness: 'claude-code', role: 'lead-code',
      title: 'Worker', cwd: root, resolvedModel: 'sonnet', modelSource: 'explicit', effortLevel: 'high',
      permissionMode: 'default', status: 'running', brokerManaged: true, prompt: 'work',
      thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
      contextTokens: 0, startedAt: now, updatedAt: now, completedAt: null, durationMs: null,
    });
    const managedResponses: PermissionResponseInput[] = [];
    const fakeWorkerHandle = {
      sessionId: 'ds-w1',
      partnerId: 'lead-code',
      harness: 'claude-code',
      snapshot: {} as PartnerRuntimeSnapshot,
      respondPermission: async (payload: PermissionResponseInput) => { managedResponses.push(payload); },
    } as unknown as HarnessSessionHandle;

    const beforeCount = store.listPendingPermissionTickets('grp-gate').length;
    bridgeManagedPermissionEvent({ sqliteStore: store, emitStreamEvent }, run, fakeWorkerHandle, {
      seq: 1, sessionId: 'ds-w1', turnId: 'tw1', partnerId: 'lead-code', timestamp: now,
      kind: 'permission_requested', requestId: 'req-mw-ask', toolName: 'AskUserQuestion', summary: 'Pick?',
      options: [{ optionId: 'allow', name: 'Allow' }], questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
    });
    assert.equal(store.listPendingPermissionTickets('grp-gate').length, beforeCount);
    assert.deepEqual(managedResponses, [{
      requestId: 'req-mw-ask', cancelled: true, customText: BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
    }]);

    // Regular tool permission in managed bridge still creates a pending ticket
    bridgeManagedPermissionEvent({ sqliteStore: store, emitStreamEvent }, run, fakeWorkerHandle, {
      seq: 2, sessionId: 'ds-w1', turnId: 'tw1', partnerId: 'lead-code', timestamp: now,
      kind: 'permission_requested', requestId: 'req-mw-bash', toolName: 'bash', summary: 'Run tests',
      options: [{ optionId: 'allow', name: 'Allow' }],
    });
    assert.equal(store.listPendingPermissionTickets('grp-gate').some((t) => t.requestId === 'req-mw-bash'), true);
  });
});

describe('A-206 Layer B.2: Minimal-privilege worker ask_lead / reply_lead MCP binding & bundled SOUL sync', () => {
  it('throws [WORKER_ASK_LEAD_ONLY_FORBIDDEN] on all non-ask_lead/reply_lead methods and wires live DispatchQueueService ask_lead & reply_lead', async () => {
    const root = mkTempDir('mbot-a206-worker-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    stateDirs.push(stateDir);
    fs.mkdirSync(stateDir, { recursive: true });
    writePartnerFixture(partnersRootDir, 'captain', { defaultHarness: 'claude-code', delegatesTo: ['lead-code'], mbotControlEnabled: true });

    // Unit check for buildWorkerAskLeadToolsApi forbidden boundary
    const calls: string[] = [];
    const directApi = buildWorkerAskLeadToolsApi({
      jobId: 'job-unit-1',
      bridge: {
        askLead: async (inp) => { calls.push(`ask:${inp.jobId}:${inp.question}`); return { questionId: 'q-unit' }; },
        replyLead: async (inp) => { calls.push(`reply:${inp.jobId}:${inp.summary}`); return { notified: true }; },
      },
    });
    await directApi.ask_lead({ question: 'Need scope' });
    await directApi.reply_lead({ summary: 'Done', status: 'completed' });
    assert.deepEqual(calls, ['ask:job-unit-1:Need scope', 'reply:job-unit-1:Done']);

    const forbiddenSamples: Array<[string, () => Promise<unknown>]> = [
      ['dispatch_job', () => directApi.dispatch_job({ target: 'lead-code', title: 'x', brief: 'y' })],
      ['manage_job', () => directApi.manage_job({ action: 'list' })],
      ['answer_worker', () => directApi.answer_worker({ questionId: 'q1', answer: 'ok' })],
      ['spawn_harness', () => directApi.spawn_harness({ prompt: 'hi' })],
      ['wait_harness', () => directApi.wait_harness({ runId: 'r1' })],
      ['send_to_peer', () => directApi.send_to_peer({ target: 'x', message: 'hi' })],
      ['dispatch_cross_conversation', () => directApi.dispatch_cross_conversation({ targetPartnerId: 'x', message: 'hi' })],
      ['board_affairs_patch', () => directApi.board_affairs_patch!({ patches: [] })],
      ['board_digest_upsert', () => directApi.board_digest_upsert({ content: 'hi' })],
      ['board_digest_patch', () => directApi.board_digest_patch({ patches: [] })],
      ['mbot_update_settings', () => directApi.mbot_update_settings({ patch: {} })],
      ['run_readonly_cmd', () => directApi.run_readonly_cmd!({ command: 'pwd' })],
      ['call_mcp', () => directApi.call_mcp({ server: 's', tool: 't', arguments: {} })],
    ];
    for (const [name, fn] of forbiddenSamples) {
      await assert.rejects(fn, new RegExp(`\\${WORKER_ASK_LEAD_FORBIDDEN_CODE}.*${name}`));
    }

    // End-to-end Broker + MbotDaemonService dispatch_job -> worker mbot-runtime HTTP MCP -> ask_lead / reply_lead -> unbind on abort
    const controls: FakeSessionControl[] = [];
    const brokerServer = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
        agy: createFakeAdapter('agy', controls, { holdTurn: true }),
      },
    });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const discovery = readBrokerDiscoveryRecord(stateDir);
    assert.ok(discovery);
    const brokerClient = await SessionRunnerBrokerClient.connect(discovery);
    cleanups.push(() => brokerClient.closeClientOnly());

    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'auto',
      brokerClient,
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'Worker Comms Group',
      cwd: root,
      distillMode: 'off',
      members: [{ partnerId: 'captain', harness: 'claude-code', role: 'lead' }],
    });
    const leadBridge = daemon.service.dispatchQueueService.createToolBridge({
      conversationId: conv.id, threadId: null, partnerId: 'captain',
    });
    const dispatched = await leadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['src/app.ts'],
      title: 'Implement app', brief: 'Edit src/app.ts',
    });
    const workerCtrl = controls[0]!;
    assert.equal(workerCtrl.request.userQuestionPolicy, 'block_to_lead');
    const grant = workerCtrl.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
    assert.ok(grant, 'Expected mbot-runtime grant on dispatched lead-code');
    const mcpUrl = (grant.spec as { url?: string }).url!;
    assert.ok(mcpUrl);

    // Worker invokes tools.ask_lead over live HTTP MCP without even repeating jobId
    const askRes = await callMcpCodemode(mcpUrl, 'return await tools.ask_lead({ question: "Expand lease to tests/?", options: ["Yes (Recommended)", "No"] });');
    assert.equal(askRes.status, 200);
    assert.equal(askRes.isError, false);
    assert.match(askRes.text, /questionId/);

    // Lead is woken with <worker_question> + Lead-first autonomous guidance
    const leadCtrl = controls.find((c) => c.request.artifact.partnerId === 'captain');
    assert.ok(leadCtrl && leadCtrl.sentTexts.length >= 1);
    assert.match(leadCtrl.sentTexts[0]!, /<worker_question/);
    assert.match(leadCtrl.sentTexts[0]!, /Guidance: Autonomous tactical proxy:/);
    leadCtrl.finishTurn('Granted');

    // Forbidden methods over live HTTP MCP fail with [WORKER_ASK_LEAD_ONLY_FORBIDDEN]
    for (const code of [
      'return await tools.dispatch_job({ target: "x", title: "t", brief: "b" });',
      'return await tools.mbot_update_settings({ patch: {} });',
      'return await tools.board_affairs_patch({ patches: [] });',
      'return await tools.run_readonly_cmd({ command: "pwd" });',
      'return await tools.send_to_peer({ target: "captain", message: "hi" });',
    ]) {
      const denied = await callMcpCodemode(mcpUrl, code);
      assert.equal(denied.isError, true);
      assert.match(denied.text, /\[WORKER_ASK_LEAD_ONLY_FORBIDDEN\]/);
    }

    // Worker invokes tools.reply_lead
    const replyRes = await callMcpCodemode(mcpUrl, 'return await tools.reply_lead({ summary: "Implemented src/app.ts", status: "completed" });');
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.isError, false);
    assert.match(replyRes.text, /notified/);

    // Aborting run unbinds the worker-scoped mbot-runtime token cleanly (zero leak)
    const runId = String(dispatched.runId);
    await daemon.service.abortManagedHarness(runId);
    const afterAbort = await callMcpCodemode(mcpUrl, 'return await tools.ask_lead({ question: "after abort" });');
    assert.equal(afterAbort.status, 404);
    assert.match(afterAbort.text, /Unknown or expired session token/);
  });

  it('keeps lo-scout read-only binding intact and unbinds worker binding on idle eviction', async () => {
    const root = mkTempDir('mbot-a206-scout-idle-');
    const stateDir = path.join(root, '.mbot');
    const capReg = new CapabilityRegistryService(stateDir);
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const host = new RuntimeMcpHost({ capabilityRegistry: capReg, blackboardStore: bb });
    cleanups.push(() => host.close());

    const controls: FakeSessionControl[] = [];
    const manager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(store.db),
      sqliteStore: store,
      workspaceRoot: root,
      getBrokerClient: async () => ({ openSession: (req: OpenPartnerSessionRequest) => createFakeAdapter('claude-code', controls).openSession(req) } as never),
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost: host,
      idleTtlMs: 25,
      workerAskLeadBridgeFactory: () => ({
        askLead: async () => ({ questionId: 'q1' }),
        replyLead: async () => ({ notified: true }),
      }),
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    // lo-scout keeps read-only binding
    await manager.spawnManagedHarness({
      parentConversationId: 'conv-missing',
      role: 'lo-scout',
      agentName: 'lo-scout',
      harness: 'claude-code',
      prompt: 'Scout files',
      wait: true,
    });
    const scoutUrl = (controls[0]!.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime')!.spec as { url: string }).url;
    const scoutLs = await callMcpCodemode(scoutUrl, 'return await tools.run_readonly_cmd({ command: "ls" });');
    assert.equal(scoutLs.isError, false);
    const scoutAsk = await callMcpCodemode(scoutUrl, 'return await tools.ask_lead({ question: "no" });');
    assert.equal(scoutAsk.isError, true);
    assert.match(scoutAsk.text, /\[SCOUT_READONLY_FORBIDDEN\]/);

    // Non-scout worker gets ask_lead-only binding and unbinds after idle TTL eviction
    const workerRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-missing',
      role: 'lead-code',
      agentName: 'lead-code',
      dispatchJobId: 'job-ttl-1',
      harness: 'claude-code',
      prompt: 'Code task',
      wait: true,
    });
    const workerUrl = (controls[1]!.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime')!.spec as { url: string }).url;
    assert.equal((await callMcpCodemode(workerUrl, 'return await tools.ask_lead({ question: "ping" });')).isError, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(manager.getManagedHarness(workerRun.runId)?.warmIdle, undefined);
    const afterEvict = await callMcpCodemode(workerUrl, 'return await tools.ask_lead({ question: "after evict" });');
    assert.equal(afterEvict.status, 404);
  });

  it('syncs bundled lead-orchestrator/SOUL.md with Lead Autonomous Tactical Proxy Charter (D11/D7 clean)', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const soulPath = path.join(repoRoot, 'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md');
    const soul = fs.readFileSync(soulPath, 'utf8');
    assert.equal(/[\u4e00-\u9fff]/.test(soul), false);
    assert.equal(soul.includes(['', 'Users', ''].join('/')), false);
    assert.match(soul, /Lead Autonomous Tactical Proxy/);
    assert.match(soul, /autonomyPolicy: "autonomous_tactical"/);
    assert.match(soul, /tools\.answer_worker/);
    assert.match(soul, /escalationRedLines/);
  });
});
