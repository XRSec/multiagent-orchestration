/**
 * Purpose: Track T46 backend tests for code-safe mentions, group wake coalescing, and interleaved trajectory segments.
 * Context: Covers mention-parser, perception-distiller, GroupWakeService/HTTP routes, DM FIFO preservation, and TurnTrajectoryAccumulator.
 * Exports/Usage: Executed via `node --test tests/t46-group-wake-and-mentions.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedToolCall,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SteerFallbackReason,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { distillPreTurnIntent, shouldBypassL0Perception } from '../src/blackboard/perception-distiller.ts';
import { extractPartnerMentions, resolveEffectivePostMessageMentions } from '../src/orchestrator/mention-parser.ts';
import { TurnTrajectoryAccumulator } from '../src/orchestrator/turn-trajectory.ts';
import {
  MbotDaemonService,
  buildScopeKey,
  createMbotDaemon,
  type DaemonStreamEnvelope,
  type GroupWakeRecord,
  type MbotDaemon,
} from '../src/index.ts';

interface PartnerTurnSlot {
  readonly promptHistory: string[];
  readonly steers: string[];
  finishCurrent(replyText?: string): void;
  hasActiveTurn(): boolean;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!;
    await Promise.resolve(task()).catch(() => {});
  }
});

function createWorkspace(partnerIds: readonly string[]): {
  root: string;
  stateDir: string;
  dbPath: string;
  partnersRootDir: string;
  workspaceDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t46-test-'));
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const id of partnerIds) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ id, name: id, description: `Test partner ${id}`, modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
  }
  return { root, stateDir, dbPath, partnersRootDir, workspaceDir };
}

function openMockHandle(
  harness: HarnessId,
  sessionId: string,
  request: OpenPartnerSessionRequest,
  slot: PartnerTurnSlot,
  opts: { holdAll?: boolean; steerOutcome?: 'injected' | 'fallback_queued'; steerReason?: SteerFallbackReason },
): HarnessSessionHandle {
  const partnerId = request.artifact.partnerId;
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let seq = 0;
  let turnIdx = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  let activeTurnId: string | undefined;
  const emit = (partial: Record<string, unknown>) => {
    const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(ev);
  };
  const finish = (replyText = 'done') => {
    if (!activeTurnId) return;
    const turnId = activeTurnId;
    emit({ kind: 'text_delta', turnId, delta: replyText });
    state = 'idle';
    activeTurnId = undefined;
    emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 32 } });
  };
  slot.finishCurrent = finish;
  slot.hasActiveTurn = () => state === 'running';
  return {
    sessionId, externalSessionId: `ext-${sessionId}`, partnerId, harness, snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId, partnerId, harness, cwd: request.cwd, state, ...(activeTurnId ? { activeTurnId } : {}),
      latestSeq: seq, runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
    }),
    async sendPrompt(input) {
      const turnId = input.turnId ?? `turn-${partnerId}-${++turnIdx}`;
      slot.promptHistory.push(input.text);
      state = 'running';
      activeTurnId = turnId;
      emit({ kind: 'turn_started', turnId, promptText: input.text });
      if (!opts.holdAll) finish(`ACK:${turnIdx}`);
      return { turnId };
    },
    async steer(input) {
      slot.steers.push(input.text);
      if (opts.steerOutcome === 'injected') {
        emit({ kind: 'steer_applied', turnId: activeTurnId ?? 'turn-steer', text: input.text, outcome: 'injected' });
        return { outcome: 'injected' as const };
      }
      return { outcome: 'fallback_queued' as const, reason: opts.steerReason ?? ('STEER_UNSUPPORTED' as const) };
    },
    async updateSessionConfig() {},
    async respondPermission() {},
    async abort() { state = 'idle'; activeTurnId = undefined; },
    async close() { state = 'closed'; activeTurnId = undefined; listeners.clear(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

function createRig(opts: { holdAll?: boolean; steerOutcome?: 'injected' | 'fallback_queued'; steerReason?: SteerFallbackReason } = {}) {
  const slots = new Map<string, PartnerTurnSlot>();
  let sessionSeq = 0;
  const getSlot = (partnerId: string): PartnerTurnSlot => {
    const existing = slots.get(partnerId);
    if (existing) return existing;
    const created: PartnerTurnSlot = { promptHistory: [], steers: [], finishCurrent: () => { throw new Error(`No active turn for ${partnerId}`); }, hasActiveTurn: () => false };
    slots.set(partnerId, created);
    return created;
  };
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest) {
      const sessionId = request.daemonSessionId ?? `inproc-${harness}-${++sessionSeq}`;
      return openMockHandle(harness, sessionId, request, getSlot(request.artifact.partnerId), opts);
    },
  });

  return {
    adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } satisfies Partial<Record<HarnessId, HarnessAdapter>>,
    getSlot,
  };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function startService(partnerIds: readonly string[], rigOpts?: Parameters<typeof createRig>[0]) {
  const ws = createWorkspace(partnerIds);
  const rig = createRig(rigOpts);
  const service = new MbotDaemonService({
    dbPath: ws.dbPath,
    stateDir: ws.stateDir,
    partnersRootDir: ws.partnersRootDir,
    workspaceRoot: ws.workspaceDir,
    adapters: rig.adapters,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    seedOptionalBundled: false,
  });
  cleanups.push(() => service.close({ killSessions: true }));
  await service.reloadPartners();
  return { service, rig, ws };
}

async function startHttpDaemon(partnerIds: readonly string[], rigOpts?: Parameters<typeof createRig>[0]) {
  const ws = createWorkspace(partnerIds);
  const rig = createRig(rigOpts);
  const daemon: MbotDaemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath: ws.dbPath,
    stateDir: ws.stateDir,
    partnersRootDir: ws.partnersRootDir,
    workspaceRoot: ws.workspaceDir,
    adapters: rig.adapters,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    seedOptionalBundled: false,
    webUiDistDir: false,
  });
  cleanups.push(() => daemon.stop({ killSessions: true }));
  const addr = await daemon.start();
  return { daemon, service: daemon.service, rig, ws, baseUrl: addr.baseUrl };
}

function makeToolCall(toolCallId: string, status: NormalizedToolCall['status'], output?: string): NormalizedToolCall {
  return {
    toolCallId,
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: { path: `${toolCallId}.ts` },
    status,
    ...(output !== undefined ? { output } : {}),
  };
}

describe('Track T46 (1): Code-block & inline-backtick safe mention parsing', () => {
  it('extractPartnerMentions ignores fenced code, tilde fences, inline backticks, and emails', () => {
    const sample = [
      'Inspect this snippet:',
      '```ts',
      'const ignored = "@alpha";',
      '```',
      '~~~md',
      '@beta inside tilde fence',
      '~~~',
      'Inline `@gamma` and ``@delta`` plus email ops@alpha.com should be ignored.',
      'Please coordinate @lead-orchestrator and @mocode on this fix.',
    ].join('\n');
    assert.deepEqual(extractPartnerMentions(sample), ['lead-orchestrator', 'mocode']);
  });

  it('resolveEffectivePostMessageMentions honors explicit mentions without merging prose mentions', () => {
    assert.deepEqual(
      resolveEffectivePostMessageMentions('Ask @mocode and `@gamma` to review', ['lead-orchestrator']),
      ['lead-orchestrator'],
    );
    assert.deepEqual(
      resolveEffectivePostMessageMentions('Ask @mocode and ```ts\n@alpha\n```', []),
      ['mocode'],
    );
  });

  it('perception-distiller ignores @partnerId inside code blocks for L0 bypass and routing', async () => {
    assert.equal(shouldBypassL0Perception({ text: '```ts\n@alpha\n```\nok' }).bypass, false);
    const directBypass = shouldBypassL0Perception({ text: '@alpha ok' });
    assert.equal(directBypass.bypass, true);
    assert.equal(directBypass.reason, 'explicit_mention_confirmation');

    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    const bbStore = new GroupBlackboardStore(db);
    const result = await distillPreTurnIntent({
      conversationId: 'conv-t46-l0',
      userText: 'Code ref:\n```ts\n@mocode\n```\nPlease review @lead-orchestrator.',
      store: bbStore,
      partners: [
        { partnerId: 'lead-orchestrator', name: 'Lead Orchestrator', role: 'lead' },
        { partnerId: 'mocode', name: 'MoCode', role: 'specialist' },
      ],
    });
    assert.deepEqual(result.targetPartnerIds, ['lead-orchestrator']);
  });

  it('postMessage with explicit mentions wakes ONLY explicit partner and skips prose/code @mocode', async () => {
    const { service, rig, ws } = await startService(['lead-orchestrator', 'mocode']);
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Explicit Mention Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'lead-orchestrator', harness: 'claude-code', role: 'lead' },
        { partnerId: 'mocode', harness: 'claude-code', role: 'specialist' },
      ],
    });

    const { dispatches } = await service.postMessage({
      conversationId: conv.id,
      content: 'Ask @mocode later and check:\n```ts\n@mocode\n```',
      mentions: ['lead-orchestrator'],
    });
    await waitForCondition(() => rig.getSlot('lead-orchestrator').promptHistory.length === 1, 'lead turn 1');

    const leadDispatch = dispatches.find((d) => d.partnerId === 'lead-orchestrator');
    const mocodeDispatch = dispatches.find((d) => d.partnerId === 'mocode');
    assert.equal(leadDispatch?.action, 'woken');
    assert.equal(mocodeDispatch?.action, 'skipped');
    assert.equal(mocodeDispatch?.reason, 'not_mentioned');
    assert.equal(rig.getSlot('mocode').promptHistory.length, 0);
  });
});

describe('Track T46 (2): Group coalesced wake vs DM FIFO queue', () => {
  it('coalesces 3 busy-time group mentions into 1 wake with 0 pending_queue_items and 1 delta catch-up turn', async () => {
    const { service, rig, ws } = await startService(['partner-a', 'partner-b'], { holdAll: true });
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Coalesced Wake Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    const wakeEvents: GroupWakeRecord[][] = [];
    const unsubscribe = service.subscribeStream(
      (env: DaemonStreamEnvelope) => {
        if (env.payload.type === 'group_wake_updated') wakeEvents.push(env.payload.wakes);
      },
      { conversationId: conv.id },
    );
    cleanups.push(unsubscribe);

    await service.postMessage({ conversationId: conv.id, content: '@partner-a start initial task', mentions: ['partner-a'] });
    const slotA = rig.getSlot('partner-a');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'partner-a busy turn 1');

    for (const i of [1, 2, 3]) {
      await service.postMessage({ conversationId: conv.id, content: `@partner-a follow-up ${i}`, mentions: ['partner-a'] });
    }

    assert.equal(service.pendingQueueStore.listAll().length, 0);
    assert.deepEqual(service.listConversationQueue(conv.id), []);
    const wakes = service.listGroupWakes(conv.id);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.partnerId, 'partner-a');
    assert.equal(wakes[0]?.count, 3);
    assert.ok(wakeEvents.some((snapshot) => snapshot.length === 1 && snapshot[0]?.count === 3));

    slotA.finishCurrent('Initial done');
    await waitForCondition(() => slotA.promptHistory.length === 2, 'single coalesced catch-up turn');
    slotA.finishCurrent('Catch-up done');
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(slotA.promptHistory.length, 2);
    assert.deepEqual(service.listGroupWakes(conv.id), []);
    assert.match(slotA.promptHistory[1] ?? '', /3 new group message\(s\)/);
    assert.match(slotA.promptHistory[1] ?? '', /<group_blackboard mode="delta"/);
  });

  it('cancels coalesced group wake via HTTP DELETE and service.cancelGroupWake without running catch-up', async () => {
    const { service, rig, ws, baseUrl } = await startHttpDaemon(['partner-a', 'partner-b'], { holdAll: true });
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Cancel Wake Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await service.postMessage({ conversationId: conv.id, content: '@partner-a initial', mentions: ['partner-a'] });
    const slotA = rig.getSlot('partner-a');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'partner-a turn 1');

    await service.postMessage({ conversationId: conv.id, content: '@partner-a missed msg', mentions: ['partner-a'] });
    const getRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/group-wake`);
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { ok: boolean; data: { wakes: GroupWakeRecord[] } };
    assert.equal(getJson.data.wakes.length, 1);

    const delRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/group-wake/partner-a`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; data: { cancelled: boolean; wakes: GroupWakeRecord[] } };
    assert.equal(delJson.data.cancelled, true);
    assert.deepEqual(delJson.data.wakes, []);
    assert.equal(service.cancelGroupWake(conv.id, 'partner-a').cancelled, false);

    slotA.finishCurrent('Done without catch-up');
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(slotA.promptHistory.length, 1);
  });

  it('promotes coalesced group wake to immediate steer delivery via HTTP POST .../steer and clears wake', async () => {
    const { service, rig, ws, baseUrl } = await startHttpDaemon(['partner-a', 'partner-b'], {
      holdAll: true,
      steerOutcome: 'injected',
    });
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Steer Wake Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await service.postMessage({ conversationId: conv.id, content: '@partner-a initial', mentions: ['partner-a'] });
    const slotA = rig.getSlot('partner-a');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'partner-a turn 1');

    await service.postMessage({ conversationId: conv.id, content: '@partner-a urgent update', mentions: ['partner-a'] });
    assert.equal(service.listGroupWakes(conv.id).length, 1);

    const steerRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/group-wake/partner-a/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(steerRes.status, 200);
    const steerJson = (await steerRes.json()) as { ok: boolean; data: { promoted: boolean; wakes: GroupWakeRecord[] } };
    assert.equal(steerJson.data.promoted, true);
    assert.deepEqual(steerJson.data.wakes, []);
    assert.deepEqual(service.listGroupWakes(conv.id), []);
    assert.equal(slotA.steers.length, 1);
    assert.match(slotA.steers[0] ?? '', /<group_blackboard mode="delta"/);
    assert.equal((await service.steerGroupWake(conv.id, 'partner-a')).promoted, false);

    slotA.finishCurrent('Steered completion');
    await waitForCondition(() => !slotA.hasActiveTurn(), 'partner-a settled');
    assert.equal(slotA.promptHistory.length, 1);
  });

  it('preserves FIFO pending_queue_items in DM conversations while partner is busy', async () => {
    const { service, rig, ws } = await startService(['partner-a'], { holdAll: true });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'DM FIFO Preservation',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'partner-a', harness: 'claude-code', role: 'lead' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'DM first' });
    const slotA = rig.getSlot('partner-a');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'dm turn 1');

    const secondPost = await service.postMessage({ conversationId: conv.id, content: 'DM second' });
    const thirdPost = await service.postMessage({ conversationId: conv.id, content: 'DM third' });

    assert.deepEqual(service.listGroupWakes(conv.id), []);
    const scopeKey = buildScopeKey(conv.id, null, 'partner-a');
    const sqliteItems = service.pendingQueueStore.listScope(scopeKey);
    const queueItems = service.listConversationQueue(conv.id);
    assert.equal(sqliteItems.length, 2);
    assert.equal(queueItems.length, 2);
    assert.equal(sqliteItems[0]?.messageId, secondPost.userMessage.id);
    assert.equal(sqliteItems[1]?.messageId, thirdPost.userMessage.id);
    assert.equal(queueItems[0]?.messageId, secondPost.userMessage.id);
    assert.equal(queueItems[1]?.messageId, thirdPost.userMessage.id);
    assert.match(sqliteItems[0]?.text ?? '', /DM second/);
    assert.match(sqliteItems[1]?.text ?? '', /DM third/);

    slotA.finishCurrent('ACK 1');
    await waitForCondition(() => slotA.promptHistory.length === 2, 'dm turn 2');
    slotA.finishCurrent('ACK 2');
    await waitForCondition(() => slotA.promptHistory.length === 3, 'dm turn 3');
    slotA.finishCurrent('ACK 3');
    await waitForCondition(() => service.pendingQueueStore.listScope(scopeKey).length === 0, 'dm queue drained');
  });
});

describe('Track T46 (3): Interleaved timestamped TurnTrajectoryAccumulator segments', () => {
  it('preserves chronological thinking, text, tools([call-1, call-2]), text, tools([call-3]), text segments', () => {
    const acc = new TurnTrajectoryAccumulator();
    const base = { seq: 1, sessionId: 'sess-1', turnId: 'turn-1', partnerId: 'lead' };
    const ts = Array.from({ length: 10 }, (_, i) => `2026-12-08T06:00:0${i}.000Z`);

    const events: NormalizedTurnEvent[] = [
      { ...base, seq: 1, timestamp: ts[0], kind: 'turn_started', promptText: 'go' },
      { ...base, seq: 2, timestamp: ts[1], kind: 'thinking_delta', delta: 'plan' },
      { ...base, seq: 3, timestamp: ts[2], kind: 'text_delta', delta: 'step1 ' },
      { ...base, seq: 4, timestamp: ts[3], kind: 'tool_call', call: makeToolCall('call-1', 'running') },
      { ...base, seq: 5, timestamp: ts[4], kind: 'tool_call_update', call: makeToolCall('call-1', 'completed', 'ok1') },
      { ...base, seq: 6, timestamp: ts[5], kind: 'tool_call', call: makeToolCall('call-2', 'completed', 'ok2') },
      { ...base, seq: 7, timestamp: ts[6], kind: 'text_delta', delta: 'mid ' },
      { ...base, seq: 8, timestamp: ts[7], kind: 'tool_call', call: makeToolCall('call-3', 'completed', 'ok3') },
      { ...base, seq: 9, timestamp: ts[8], kind: 'text_delta', delta: 'done' },
    ];
    for (const ev of events) acc.applyEvent(ev);

    const expected = [
      { kind: 'thinking', text: 'plan', startedAt: ts[1], updatedAt: ts[1] },
      { kind: 'text', text: 'step1 ', startedAt: ts[2], updatedAt: ts[2] },
      { kind: 'tools', callIds: ['call-1', 'call-2'], startedAt: ts[3], updatedAt: ts[5] },
      { kind: 'text', text: 'mid ', startedAt: ts[6], updatedAt: ts[6] },
      { kind: 'tools', callIds: ['call-3'], startedAt: ts[7], updatedAt: ts[7] },
      { kind: 'text', text: 'done', startedAt: ts[8], updatedAt: ts[8] },
    ];
    assert.deepEqual(acc.snapshot().segments, expected);
    assert.deepEqual(acc.buildMeta(ts[9]).trajectory.segments, expected);
  });
});
