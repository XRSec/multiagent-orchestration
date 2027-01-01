/**
 * Purpose: Regression tests for ask_question grants, ManagedHarness permission bridging, slim/aged Epoch Handoff, and group bound routine isolation.
 * Context: Verifies Blocks 1 & 2 end-to-end across bundled partners, ManagedHarnessManager, handoff-packet, epoch-rollover-helper, and RoutineScheduler.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a180-ask-question-handoff-and-routine-guard.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PermissionResponseInput,
} from '@multiagent/agent-bridge/contracts';
import {
  EPOCH_HANDOFF_MAX_L1_STAGE_PINS,
  EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS,
  EPOCH_HANDOFF_MAX_L15_AFFAIRS,
  EPOCH_HANDOFF_MAX_MANAGED_RUNS,
  GroupBlackboardStore,
  buildEpochHandoffPacket,
  buildL15HandoffLines,
  formatEpochHandoffPrompt,
  type BlackboardAffairRecord,
  type BlackboardDigestRecord,
  type GroupAffairsSnapshot,
} from '../src/blackboard/index.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import {
  MbotDaemonService,
  type DaemonStreamEnvelope,
  type ManagedHarnessRunRecord,
} from '../src/index.ts';
import { buildCoordinatorHandoffPacket } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { preparePreTurnEpochAndHandoff } from '../src/orchestrator/epoch-rollover-helper.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function createTempDir(prefix = 'mbot-a180-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDigest(keyId: string, content: string, updatedAt: string, scopeType: 'global' | 'workspace' | 'group' = 'group'): BlackboardDigestRecord {
  return {
    id: `dig-${keyId}`,
    scopeType,
    conversationId: scopeType === 'group' ? 'conv-1' : null,
    keyId,
    content,
    status: 'active',
    supersededBy: null,
    updatedAt,
  };
}

function makeAffair(affairKey: string, status: BlackboardAffairRecord['status'], updatedAt: string): BlackboardAffairRecord {
  return {
    id: `aff-${affairKey}`,
    conversationId: 'conv-1',
    affairKey,
    status,
    title: `Affair ${affairKey}`,
    outcome: null,
    owner: 'lead',
    assignee: 'lead-code',
    workflowRunId: null,
    stage: 'implement',
    dependsOn: [],
    fromEntries: [],
    files: [],
    revision: 1,
    verdict: 'pending',
    deliverables: [],
    evidence: [],
    createdAt: updatedAt,
    updatedAt,
  };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord> & { runId: string; status: ManagedHarnessRunRecord['status']; updatedAt: string }): ManagedHarnessRunRecord {
  return {
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'lead-orchestrator',
    daemonSessionId: `sess-${overrides.runId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lo-worker',
    title: `Task ${overrides.runId}`,
    cwd: '/tmp/work',
    requestedModel: 'claude-sonnet-4-6',
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'explicit',
    effortLevel: 'high',
    permissionMode: 'bypass',
    brokerManaged: true,
    prompt: 'do work',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: overrides.updatedAt,
    completedAt: overrides.status === 'running' ? null : overrides.updatedAt,
    durationMs: overrides.status === 'running' ? null : 1000,
    notifyOnComplete: false,
    completionNotifiedAt: null,
    affairKey: null,
    providerId: null,
    agyAccountId: null,
    geminiDir: null,
    routeId: null,
    routeSourceKey: null,
    ...overrides,
  };
}

function createInteractiveBrokerStub(responses: PermissionResponseInput[]) {
  const listenersBySession = new Map<string, Set<(ev: NormalizedTurnEvent) => void>>();
  let seq = 0;
  const broker = {
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `brk-${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      listenersBySession.set(sessionId, listeners);
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: request.artifact.harness,
          cwd: request.cwd,
          state: 'running',
          latestSeq: 1,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) {
          const tid = turnId ?? 'turn-1';
          queueMicrotask(() => {
            const now = new Date().toISOString();
            for (const fn of [...listeners]) {
              fn({
                kind: 'permission_requested',
                seq: 1,
                sessionId,
                partnerId: request.artifact.partnerId,
                turnId: tid,
                timestamp: now,
                requestId: `req-${sessionId}`,
                toolName: 'AskUserQuestion',
                summary: 'Pick rollout strategy',
                options: [
                  { optionId: 'opt-a', name: 'Canary', kind: 'allow_once' },
                  { optionId: 'opt-b', name: 'Full', kind: 'allow_once' },
                ],
                questions: [
                  {
                    question: 'Which rollout strategy?',
                    options: [{ label: 'Canary' }, { label: 'Full' }],
                  },
                ],
                autoResolved: false,
              });
            }
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
        async respondPermission(payload: PermissionResponseInput) {
          responses.push(payload);
          const now = new Date().toISOString();
          for (const fn of [...listeners]) {
            fn({
              kind: 'permission_resolved',
              seq: 2,
              sessionId,
              partnerId: request.artifact.partnerId,
              turnId: 'turn-1',
              timestamp: now,
              requestId: payload.requestId,
              outcome: payload.cancelled ? 'cancelled' : 'selected',
              optionId: payload.optionId,
            });
            fn({
              kind: 'turn_completed',
              seq: 3,
              sessionId,
              partnerId: request.artifact.partnerId,
              turnId: 'turn-1',
              timestamp: now,
              stopReason: 'end_turn',
            });
          }
        },
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(fn) {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      };
    },
    async attachSession() { throw new Error('unused'); },
    async listSessions() { return []; },
    async closeClientOnly() {},
    async shutdownBroker() {},
  } as unknown as SessionRunnerBrokerClient;
  return { broker };
}

function seedPartnerDir(partnersRootDir: string, partnerId: string, defaultHarness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: 'test partner',
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file', 'ask_question'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

function createRecordingAdapter(harness: HarnessId, openRequests: OpenPartnerSessionRequest[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `rec_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? 'turn-1';
          queueMicrotask(() => {
            const now = new Date().toISOString();
            for (const fn of [...listeners]) {
              fn({ kind: 'turn_started', seq: 1, sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
              fn({ kind: 'text_delta', seq: 2, sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, delta: 'OK' });
              fn({ kind: 'turn_completed', seq: 3, sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, stopReason: 'end_turn' });
            }
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      };
    },
  };
}

describe('A-180 Block 1: ask_question partner defaults and ManagedHarness permission bridge', () => {
  it('grants ask_question to user-facing bundled partners while excluding memory-curator and research-auditor', () => {
    const bundledRoot = fileURLToPath(new URL('../bundled-partners', import.meta.url));
    for (const id of ['default', 'ops-steward', 'cem', 'lead-orchestrator', 'aura', 'x-intel']) {
      const m = JSON.parse(fs.readFileSync(path.join(bundledRoot, id, 'manifest.json'), 'utf8')) as { nativeTools: string[] };
      assert.ok(m.nativeTools.includes('ask_question'), `Expected ask_question in bundled-partners/${id}`);
    }
    for (const excluded of ['memory-curator', 'research-auditor', 'lead-code']) {
      const m = JSON.parse(fs.readFileSync(path.join(bundledRoot, excluded, 'manifest.json'), 'utf8')) as { nativeTools: string[] };
      assert.equal(m.nativeTools.includes('ask_question'), false, `Did not expect ask_question in bundled-partners/${excluded}`);
    }
    const defaultSoul = fs.readFileSync(path.join(bundledRoot, 'default', 'SOUL.md'), 'utf8');
    const leadSoul = fs.readFileSync(path.join(bundledRoot, 'lead-orchestrator', 'SOUL.md'), 'utf8');
    assert.match(defaultSoul, /AskUserQuestion/);
    assert.match(leadSoul, /ToolSearch\("select:AskUserQuestion"\)/);
  });

  it('bridges managed child permission_requested to parent conversation tickets, routes respondPermission with answers, and fails fast on standalone', async () => {
    const root = createTempDir('mbot-a180-perm-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    seedPartnerDir(partnersRootDir, 'alpha');

    const responses: PermissionResponseInput[] = [];
    const { broker } = createInteractiveBrokerStub(responses);
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'auto',
      brokerClient: broker,
      autoStartScheduler: false,
      enforceClaudeAvailability: false,
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const conv = await service.createConversation({
      id: 'conv-perm-parent',
      kind: 'dm',
      title: 'Parent DM',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
    });
    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => events.push(env), { conversationId: conv.id });

    const run = await service.spawnManagedHarness({
      parentConversationId: conv.id,
      parentPartnerId: 'alpha',
      harness: 'claude-code',
      role: 'lo-worker',
      permissionMode: 'accept-edits',
      prompt: 'Run rollout',
      wait: false,
    });

    await new Promise((r) => setTimeout(r, 30));
    const pending = service.listPendingPermissions(conv.id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.daemonSessionId, run.daemonSessionId);
    assert.match(pending[0]?.summary ?? '', /^\[subagent:lo-worker\] Pick rollout strategy$/);
    assert.equal(pending[0]?.questions?.[0]?.question, 'Which rollout strategy?');
    assert.ok(events.some((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'));

    const resolved = await service.respondPermission(pending[0]!.requestId, {
      optionId: 'opt-a',
      answers: { 'Which rollout strategy?': 'Canary' },
    });
    assert.equal(resolved.status, 'selected');
    assert.equal(responses.length, 1);
    assert.deepEqual(responses[0]?.answers, { 'Which rollout strategy?': 'Canary' });
    assert.equal(service.listPendingPermissions(conv.id).length, 0);
    unsub();

    // Headless standalone run with no parent conversation must fail-fast cancel instead of hanging or crashing on FK
    const standaloneRun = await service.spawnManagedHarness({
      parentConversationId: 'standalone',
      harness: 'claude-code',
      role: 'headless-worker',
      permissionMode: 'default',
      prompt: 'Headless run',
      wait: true,
      timeoutMs: 2_000,
    });
    assert.equal(standaloneRun.status, 'completed');
    assert.equal(responses.length, 2);
    assert.equal(responses[1]?.cancelled, true);
  });
});

describe('A-180 Block 2: Handoff slimming, 48h affair aging, runtime snapshot, and group routine guard', () => {
  it('tiers L1 pins (permanent first, <=8 recent S-* within 6500 chars), ages >48h affairs, and renders header meta & managed workers', () => {
    const nowMs = Date.parse('2026-12-21T12:00:00.000Z');
    const digests: BlackboardDigestRecord[] = [
      makeDigest('G-1', 'Strict ESM erasableSyntaxOnly', '2026-12-01T00:00:00.000Z', 'global'),
      makeDigest('U-1', 'Concise zh-CN replies', '2026-12-01T00:00:00.000Z', 'group'),
    ];
    for (let i = 1; i <= 14; i += 1) {
      const day = String(i).padStart(2, '0');
      digests.push(makeDigest(`S-${i}`, `Stage ${i} ${'x'.repeat(600)}`, `2026-12-${day}T00:00:00.000Z`, 'group'));
    }

    const affairs: GroupAffairsSnapshot = {
      inProgress: [
        makeAffair('A-NEW-1', 'in_progress', '2026-12-21T10:00:00.000Z'),
        makeAffair('A-OLD-1', 'in_progress', '2026-12-10T00:00:00.000Z'),
      ],
      awaitingVerify: [makeAffair('A-NEW-2', 'awaiting_verify', '2026-12-20T12:00:00.000Z')],
      todo: [
        ...Array.from({ length: 8 }, (_, idx) => makeAffair(`A-TODO-NEW-${idx + 1}`, 'todo', `2026-12-21T0${idx}:00:00.000Z`)),
        makeAffair('A-OLD-2', 'todo', '2026-12-15T00:00:00.000Z'),
      ],
      done: [],
    };

    const l15 = buildL15HandoffLines(affairs, null, { nowMs });
    // 8 kept + 1 folded summary line = 9 lines; both >48h affairs and overflow todos are folded
    assert.equal(l15.l15ActiveAffairs.length, EPOCH_HANDOFF_MAX_L15_AFFAIRS + 1);
    assert.ok(l15.l15ActiveAffairs[0]?.includes('A-NEW-1'));
    assert.ok(l15.l15ActiveAffairs[1]?.includes('A-NEW-2'));
    assert.equal(l15.l15ActiveAffairs.some((l) => l.includes('A-OLD-1') || l.includes('A-OLD-2')), false);
    assert.match(l15.l15ActiveAffairs.at(-1) ?? '', /\[folded\] 4 older\/overflow active affairs/);

    const packet = buildEpochHandoffPacket({
      epochNo: 5,
      nowMs,
      handoffMeta: { reason: 'harness_switch', fromHarness: 'claude-code', toHarness: 'agy' },
      digests,
      affairs,
      activeManagedRuns: Array.from({ length: 7 }, (_, i) => `[running] worker-${i + 1} (agy/gemini-4-hydrogen) runId=r-${i + 1}: Task ${i + 1}`),
      l2Milestones: ['E-1 [lead] done'],
      recentTurns: [],
    });

    const stagePins = packet.l1VerbatimPins.filter((p) => p.startsWith('S-'));
    assert.ok(stagePins.length <= EPOCH_HANDOFF_MAX_L1_STAGE_PINS);
    assert.ok(packet.l1VerbatimPins.reduce((s, p) => s + p.length, 0) <= EPOCH_HANDOFF_MAX_L1_TOTAL_CHARS);
    assert.ok(packet.l1VerbatimPins[0]?.startsWith('G-1:'));
    assert.ok(packet.l1VerbatimPins[1]?.startsWith('U-1:'));
    assert.ok(stagePins.some((p) => p.startsWith('S-14:')), 'Most recent stage digest must be retained');
    assert.ok((packet.l1OmittedCount ?? 0) > 0);
    assert.equal(packet.activeManagedRuns?.length, EPOCH_HANDOFF_MAX_MANAGED_RUNS);

    const formatted = formatEpochHandoffPrompt(packet);
    assert.match(formatted, /reason="harness_switch" from_harness="claude-code" to_harness="agy"/);
    assert.match(formatted, /older S-\* digests omitted; query via tools\.board_search/);
    assert.match(formatted, /## Active\/Recent Managed Workers/);
  });

  it('includes running & recent (<=30m) managed workers in buildCoordinatorHandoffPacket and preserves <epoch_handoff> on 0-token cross-engine return', () => {
    const dir = createTempDir('mbot-a180-switch-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(dir, '.mbot') });
    const epochStore = new EpochStore(store.db);
    cleanups.push(() => store.close());

    const nowMs = Date.parse('2026-12-21T12:00:00.000Z');
    const nowIso = new Date(nowMs).toISOString();
    store.createConversation({
      id: 'conv-sw',
      kind: 'group',
      title: 'Switch Group',
      replyMode: 'lead',
      cwd: dir,
      keepAlive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
      members: [{ conversationId: 'conv-sw', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });

    const coordPacket = buildCoordinatorHandoffPacket({
      blackboard: bb,
      conversationId: 'conv-sw',
      epochNo: 2,
      nowMs,
      handoffMeta: { reason: 'harness_switch', fromHarness: 'claude-code', toHarness: 'agy' },
      managedRuns: [
        makeManagedRun({ runId: 'r-old', parentConversationId: 'conv-sw', status: 'completed', updatedAt: '2026-12-21T10:00:00.000Z' }),
        makeManagedRun({ runId: 'r-recent', parentConversationId: 'conv-sw', status: 'completed', updatedAt: '2026-12-21T11:50:00.000Z' }),
        makeManagedRun({ runId: 'r-live', parentConversationId: 'conv-sw', status: 'running', updatedAt: '2026-12-21T11:59:00.000Z' }),
      ],
    });
    assert.equal(coordPacket.activeManagedRuns?.length, 2);
    assert.match(coordPacket.activeManagedRuns?.[0] ?? '', /\[running\].*r-live/);
    assert.match(coordPacket.activeManagedRuns?.[1] ?? '', /\[completed\].*r-recent/);

    // Simulate ep#98 (agy) -> ep#99 (claude-code, 0 tokens yet) -> immediate switch back to agy
    epochStore.ensureActiveEpoch('conv-sw', 'lead', 0, 'agy');
    epochStore.rotateEpoch({
      conversationId: 'conv-sw',
      partnerId: 'lead',
      endEntrySeq: 1,
      handoffPacketJson: JSON.stringify(coordPacket),
      nextHarness: 'claude-code',
    });
    const prep = preparePreTurnEpochAndHandoff(
      {
        store,
        blackboard: bb,
        epochStore,
        hydratedEpochIds: new Set<string>(),
        pendingHandoffPrompts: new Map<string, string>(),
        claimedHandoffTokens: new Map<string, string>(),
        notifiedRolloverKeys: new Set<string>(),
        rolloverTokens: 160_000,
        appendChatMessage: () => ({ message: {} as never, deduplicated: false }),
        buildHandoffPacket: (epochNo, meta) =>
          buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: 'conv-sw', epochNo, nowMs, handoffMeta: meta }),
        getLatestEntrySeq: () => 1,
      },
      { conversationId: 'conv-sw', partnerId: 'lead', harness: 'agy', userText: 'Back to AGY', nowMs },
    );
    assert.equal(prep.forceFresh, true);
    assert.ok(prep.handoffPrompt?.includes('reason="harness_switch" from_harness="claude-code" to_harness="agy"'));
  });

  it('prevents heterogeneous bound group routines from hijacking an active group lead harness', async () => {
    const root = createTempDir('mbot-a180-routine-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    seedPartnerDir(partnersRootDir, 'lead-orchestrator', 'agy');

    const agyOpens: OpenPartnerSessionRequest[] = [];
    const ccOpens: OpenPartnerSessionRequest[] = [];
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'mixed-route',
      name: 'Mixed Route',
      sources: [
        { engine: 'claude-code', providerId: 'relay-1', modelId: 'codex/gpt-6.2-sol' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'cc-only-route',
      name: 'CC Only',
      sources: [{ engine: 'claude-code', providerId: 'relay-1', modelId: 'claude-sonnet-4-6' }],
    });

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      adapters: {
        agy: createRecordingAdapter('agy', agyOpens),
        'claude-code': createRecordingAdapter('claude-code', ccOpens),
      },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    const now = new Date().toISOString();
    service.engineService.configStore.upsertAgyAccount(
      {
        id: 'agy-acc-1', label: 'Acc', email: 'a@example.com', fingerprint: 'fp-1', subscriptionTier: 'pro',
        paused: false, weight: 1, concurrencyLimit: null, verificationRequired: false, verificationUrl: null,
        quotaGroups: [], quotaUpdatedAt: now, cooldownUntil: null, lastError: null, createdAt: now, updatedAt: now,
      },
      { setDefault: true },
    );
    service.engineService.configStore.upsertClaudeProvider(
      {
        id: 'relay-1', name: 'Relay', providerKind: 'custom', source: 'snippet',
        baseUrl: 'https://example.invalid', authToken: 'tok', updatedAt: now,
      },
      { activate: true },
    );
    await service.reloadPartners();

    const group = await service.createConversation({
      id: 'conv-core-group',
      kind: 'group',
      title: 'Core Group',
      cwd: root,
      members: [{ partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead' }],
      modelOverride: 'gemini-4-neon',
    });

    // Establish an active AGY epoch & scope session on lead-orchestrator
    const epoch = service.coordinator.blackboard.epochStore.ensureActiveEpoch(group.id, 'lead-orchestrator', 0, 'agy');
    service.coordinator.blackboard.epochStore.updateEpochTokens(epoch.id, 28_000, 'ext-agy-active');

    const mixedRoutine = service.createRoutine({
      id: 'rtn_mixed_guard',
      name: 'Mixed Route Patrol',
      partnerId: 'lead-orchestrator',
      conversationId: group.id,
      modelOverride: 'route:mixed-route',
      prompt: 'Run patrol',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: false,
    });
    await service.triggerRoutineNow(mixedRoutine.id);
    assert.equal(ccOpens.length, 0, 'Mixed smart-route bound routine must stay on active AGY harness');
    assert.equal(agyOpens.length, 1);
    assert.equal(agyOpens[0]?.modelOverride, 'gemini-4-hydrogen');

    const ccOnlyRoutine = service.createRoutine({
      id: 'rtn_cc_only_guard',
      name: 'CC Only Patrol',
      partnerId: 'lead-orchestrator',
      conversationId: group.id,
      modelOverride: 'route:cc-only-route',
      prompt: 'Run second patrol',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: false,
    });
    await service.triggerRoutineNow(ccOnlyRoutine.id);
    assert.equal(ccOpens.length, 0, 'CC-only bound routine must not hijack active AGY group lead');
    assert.equal(service.store.getConversationRuntimeConfig(group.id)?.harness, 'agy');
    assert.equal(service.store.getConversationRuntimeConfig(group.id)?.modelOverride, 'gemini-4-neon');
  });
});
