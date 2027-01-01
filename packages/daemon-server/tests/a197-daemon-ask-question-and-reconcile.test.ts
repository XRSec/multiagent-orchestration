/**
 * Purpose: Unit and integration tests for A-197 daemon-server ask_question, reconcile, dispose, HTTP error mapping, and blackboard sync.
 * Context: Verifies broker question preservation, stale ticket cancellation, listener-safe disposal, 404/409 mapping, settled meta, and group blackboard sync.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a197-daemon-ask-question-and-reconcile.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DaemonSessionSupervisor,
  SessionEventReplayLog,
  type BrokerSessionDescriptor,
  type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type { HarnessSessionHandle, NormalizedTurnEvent, PartnerRuntimeSnapshot } from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import type { DaemonServiceFacade, DaemonStreamPayload } from '../src/contracts.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { reconcileBrokerSessions } from '../src/orchestrator/broker-reconciler.ts';
import { respondScopePermissionTicket } from '../src/orchestrator/conversation-runtime-helpers.ts';
import { RuntimeMcpHost } from '../src/orchestrator/runtime-mcp-host.ts';
import { disposeAllPooledSessions, disposePooledSession } from '../src/orchestrator/scope-session-lifecycle.ts';
import { createScopeTurnEventHandler, type PooledScopeSession, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';
import { DEFAULT_STALE_TURN_AGE_MS, reconcileStaleStreamTurns } from '../src/orchestrator/stale-turn-reconciler.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function createFixture(kind: 'dm' | 'group' = 'group') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a197-daemon-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DaemonSqliteStore(path.join(root, 'daemon.sqlite'));
  cleanups.push(() => store.close());
  const importStore = new DaemonImportStore(store);
  const blackboard = new GroupBlackboardStore(store.db, { mbotDir: path.join(root, '.mbot') });
  store.createConversation({
    id: 'conv_a197',
    kind,
    title: 'A-197 Test Conv',
    replyMode: 'lead',
    cwd: root,
    keepAlive: true,
    members: [
      { conversationId: 'conv_a197', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      ...(kind === 'group'
        ? [{ conversationId: 'conv_a197', partnerId: 'partner-b', harness: 'claude-code' as const, role: 'specialist' as const, position: 1, lastSeenSeq: 0 }]
        : []),
    ],
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
  });
  store.upsertPartnerScopeSession({
    conversationId: 'conv_a197',
    threadId: null,
    partnerId: 'lead-orchestrator',
    harness: 'agy',
    daemonSessionId: 'ds_a197_1',
    runtimeEpochSha256: 'ep_a197',
    updatedAt: '2026-12-26T00:00:00.000Z',
  });
  const emitted: Array<{ conversationId?: string; threadId?: string | null; payload: DaemonStreamPayload }> = [];
  const emitStreamEvent = (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }) => {
    emitted.push({ conversationId: input.conversationId, threadId: input.threadId, payload: input.payload });
    return store.appendStreamEvent(input);
  };
  const appendChatMessage = (input: {
    conversationId: string; threadId?: string | null; senderKind: 'user' | 'partner' | 'system';
    senderId: string; content: string; mentions?: string[]; turnId?: string; meta?: Record<string, unknown>;
  }) => store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 });

  return { root, store, importStore, blackboard, emitted, emitStreamEvent, appendChatMessage };
}

function makeSnapshot(partnerId = 'lead-orchestrator'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'agy',
    soulSha256: 'soul',
    allowedNativeTools: ['ask_question'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'ep_a197',
    createdAt: '2026-12-26T00:00:00.000Z',
  };
}

describe('A-197 Daemon: Reconcile, Disposal, HTTP Mapping, Settled Meta, and Blackboard Sync', () => {
  it('broker-reconciler preserves questions when synthesizing missing PermissionTicketRecord', async () => {
    const { store, importStore, emitted, emitStreamEvent, appendChatMessage } = createFixture('dm');
    const questions = [{ question: 'Target DB?', header: 'DB', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] }];
    const descriptor: BrokerSessionDescriptor = {
      daemonSessionId: 'ds_a197_1',
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      cwd: '/tmp/ws',
      state: 'running',
      snapshot: makeSnapshot(),
      lastSeq: 2,
      activeTurnId: 'turn_1',
      pendingPermissions: [
        {
          seq: 2,
          sessionId: 'ds_a197_1',
          turnId: 'turn_1',
          partnerId: 'lead-orchestrator',
          timestamp: '2026-12-26T00:00:02.000Z',
          kind: 'permission_requested',
          requestId: 'req_reconcile_q',
          toolName: 'ask_question',
          summary: 'Target DB?',
          options: [{ optionId: 'allow', name: 'Submit', kind: 'allow_once' }],
          questions,
        },
      ],
    };
    const mockHandle: HarnessSessionHandle = {
      sessionId: 'ds_a197_1',
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      snapshot: descriptor.snapshot,
      getState: () => ({
        sessionId: 'ds_a197_1', partnerId: 'lead-orchestrator', harness: 'agy', cwd: '/tmp/ws',
        state: 'running', latestSeq: 2, runtimeEpochSha256: 'ep_a197', driftDetected: false, updatedAt: '2026-12-26T00:00:02.000Z',
      }),
      sendPrompt: async () => ({ turnId: 'turn_1' }),
      steer: async () => ({ outcome: 'injected' }),
      respondPermission: async () => {},
      updateSessionConfig: async () => {},
      abort: async () => {},
      close: async () => {},
      subscribe: () => () => {},
    };
    const brokerClient = {
      listSessions: async () => [descriptor],
      attachSession: async () => ({ handle: mockHandle, descriptor, currentTurnEvents: [] }),
    } as unknown as SessionRunnerBrokerClient;

    await reconcileBrokerSessions({
      brokerClient, store, importStore, hasActiveScope: () => false,
      registerSession: () => {}, appendChatMessage, emitStreamEvent,
    });

    const ticket = store.getPermissionTicket('req_reconcile_q');
    assert.ok(ticket);
    assert.deepEqual(ticket.questions, questions);
    const ev = emitted.find((e) => e.payload.type === 'permission_ticket');
    assert.ok(ev && ev.payload.type === 'permission_ticket');
    assert.deepEqual(ev.payload.ticket.questions, questions);
  });

  it('stale-turn-reconciler cancels orphaned pending permission_tickets for dead/stale turns while preserving live ones', () => {
    const { store, importStore, emitted, emitStreamEvent, appendChatMessage } = createFixture('group');
    const t0 = Date.parse('2026-12-26T01:00:00.000Z');
    const ts = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    store.appendStreamEvent({
      conversationId: 'conv_a197',
      threadId: null,
      timestamp: ts(0),
      payload: {
        type: 'turn_event',
        daemonSessionId: 'ds_dead_1',
        event: { seq: 1, sessionId: 'ds_dead_1', turnId: 'turn_dead_1', partnerId: 'lead-orchestrator', timestamp: ts(0), kind: 'turn_started', promptText: 'hi' },
      },
    });
    store.upsertPermissionTicket({
      requestId: 'req_dead_turn',
      daemonSessionId: 'ds_dead_1',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'ask_question',
      summary: 'Dead turn question',
      options: [{ optionId: 'allow', name: 'Submit' }],
      status: 'pending',
      createdAt: ts(100),
    });
    store.upsertPermissionTicket({
      requestId: 'req_live_turn',
      daemonSessionId: 'ds_live_1',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'ask_question',
      summary: 'Live turn question',
      options: [{ optionId: 'allow', name: 'Submit' }],
      status: 'pending',
      createdAt: ts(100),
    });

    const result = reconcileStaleStreamTurns({
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
      liveDaemonSessionIds: new Set(['ds_live_1']),
      nowMs: t0 + DEFAULT_STALE_TURN_AGE_MS + 10_000,
    });

    assert.deepEqual(result.settledTurnIds, ['turn_dead_1']);
    assert.deepEqual(result.cancelledPermissionRequestIds, ['req_dead_turn']);
    assert.equal(store.getPermissionTicket('req_dead_turn')?.status, 'cancelled');
    assert.equal(store.getPermissionTicket('req_live_turn')?.status, 'pending');
    assert.ok(emitted.some((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.requestId === 'req_dead_turn' && e.payload.ticket.status === 'cancelled'));
  });

  it('disposePooledSession and disposeAllPooledSessions keep listeners until close completes so pending tickets cancel cleanly', async () => {
    const { store, emitted, emitStreamEvent, appendChatMessage } = createFixture('dm');
    const replayLog = new SessionEventReplayLog();
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });

    const fakeHandle: HarnessSessionHandle = {
      sessionId: 'ds_dispose_1',
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      snapshot: makeSnapshot(),
      getState: () => ({
        sessionId: 'ds_dispose_1', partnerId: 'lead-orchestrator', harness: 'agy', cwd: '/tmp',
        state: 'idle', latestSeq: replayLog.latestSeq, runtimeEpochSha256: 'ep_a197', driftDetected: false, updatedAt: '2026-12-26T00:00:00.000Z',
      }),
      sendPrompt: async () => ({ turnId: 't1' }),
      steer: async () => ({ outcome: 'injected' }),
      respondPermission: async () => {},
      updateSessionConfig: async () => {},
      abort: async () => {},
      close: async () => {
        replayLog.append({
          sessionId: 'ds_dispose_1',
          turnId: 't1',
          partnerId: 'lead-orchestrator',
          timestamp: '2026-12-26T00:00:05.000Z',
          kind: 'permission_resolved',
          requestId: 'req_disp_1',
          outcome: 'cancelled',
        });
      },
      subscribe: (listener, opts) => replayLog.subscribe(listener, opts),
    };

    const sessions = new Map<string, PooledScopeSession>();
    const idleMeta = new Map();
    const daemonIdToScopeKey = new Map<string, string>();
    const scopeKey = 'conv_a197::main::lead-orchestrator';
    const pooled: PooledScopeSession = {
      scopeKey,
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      cwd: '/tmp',
      handle: fakeHandle,
      activeTurn: createActiveTurnTracker({ turnId: 't1' }),
      draining: false,
      unsubscribe: () => {},
    };
    pooled.unsubscribe = fakeHandle.subscribe((ev) => handler(pooled, ev));
    sessions.set(scopeKey, pooled);
    daemonIdToScopeKey.set('ds_dispose_1', scopeKey);

    replayLog.append({
      sessionId: 'ds_dispose_1',
      turnId: 't1',
      partnerId: 'lead-orchestrator',
      timestamp: '2026-12-26T00:00:01.000Z',
      kind: 'permission_requested',
      requestId: 'req_disp_1',
      toolName: 'ask_question',
      summary: 'Wait on close',
      options: [{ optionId: 'allow', name: 'Submit' }],
    });
    assert.equal(store.getPermissionTicket('req_disp_1')?.status, 'pending');

    const runtimeMcpHost = { unbindSession: async () => {}, close: async () => {} } as unknown as RuntimeMcpHost;
    await disposePooledSession({
      scopeKey,
      sessions,
      idleMeta,
      daemonIdToScopeKey,
      runtimeMcpHost,
      isBrokerBacked: true,
      daemon: new DaemonSessionSupervisor(),
    });
    assert.equal(store.getPermissionTicket('req_disp_1')?.status, 'cancelled');
    assert.ok(emitted.some((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.requestId === 'req_disp_1' && e.payload.ticket.status === 'cancelled'));

    // Also test disposeAllPooledSessions fallback when broker killSessions = true
    store.upsertPermissionTicket({
      requestId: 'req_disp_all',
      daemonSessionId: 'ds_dispose_all',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'ask_question',
      summary: 'Kill all',
      options: [],
      status: 'pending',
      createdAt: '2026-12-26T00:00:01.000Z',
    });
    const sessions2 = new Map<string, PooledScopeSession>([
      [scopeKey, { ...pooled, handle: { ...fakeHandle, sessionId: 'ds_dispose_all' }, unsubscribe: () => {} }],
    ]);
    await disposeAllPooledSessions({
      sessions: sessions2,
      idleMeta: new Map(),
      daemonIdToScopeKey: new Map([['ds_dispose_all', scopeKey]]),
      runtimeMcpHost,
      brokerClient: { shutdownBroker: async () => {}, closeClientOnly: async () => {} } as unknown as SessionRunnerBrokerClient,
      daemon: new DaemonSessionSupervisor(),
      options: { killSessions: true },
      store,
      emitStreamEvent,
    });
    assert.equal(store.getPermissionTicket('req_disp_all')?.status, 'cancelled');
  });

  it('daemon-http-server maps already-resolved permission and unknown daemon session errors to 409 and 404', async () => {
    let nextError: Error | undefined;
    const facade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
      respondPermission: async () => {
        throw nextError ?? new Error('Unexpected');
      },
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(facade, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    nextError = new Error('Unknown or already resolved permission request "req_1"');
    const r409 = await fetch(`${addr.baseUrl}/api/permissions/req_1/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow' }),
    });
    assert.equal(r409.status, 409);
    const body409 = (await r409.json()) as { ok: boolean; error: { code: string } };
    assert.equal(body409.ok, false);
    assert.equal(body409.error.code, 'CONFLICT');

    nextError = new Error('Unknown daemon session "ds_missing"');
    const r404 = await fetch(`${addr.baseUrl}/api/permissions/req_2/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow' }),
    });
    assert.equal(r404.status, 404);
    const body404 = (await r404.json()) as { ok: boolean; error: { code: string } };
    assert.equal(body404.ok, false);
    assert.equal(body404.error.code, 'NOT_FOUND');
  });

  it('scope-turn-handler persists resolvedAskRequestIds and askQuestionResolved: true on settled partner message meta', () => {
    const { store, emitStreamEvent, appendChatMessage } = createFixture('dm');
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });
    const target: ScopeTurnTarget = {
      scopeKey: 'conv_a197::main::lead-orchestrator',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      handle: {
        sessionId: 'ds_a197_1',
        partnerId: 'lead-orchestrator',
        harness: 'agy',
        snapshot: makeSnapshot(),
        getState: () => ({
          sessionId: 'ds_a197_1', partnerId: 'lead-orchestrator', harness: 'agy', cwd: '/tmp',
          state: 'running', latestSeq: 4, runtimeEpochSha256: 'ep_a197', driftDetected: false, updatedAt: '2026-12-26T00:00:00.000Z',
        }),
      } as unknown as HarnessSessionHandle,
      activeTurn: null,
    };

    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_a197_1', turnId: 'turn_ask_1', partnerId: 'lead-orchestrator', timestamp: '2026-12-26T00:00:01.000Z', kind: 'turn_started', promptText: 'Choose' },
      {
        seq: 2, sessionId: 'ds_a197_1', turnId: 'turn_ask_1', partnerId: 'lead-orchestrator', timestamp: '2026-12-26T00:00:02.000Z',
        kind: 'permission_requested', requestId: 'req_ask_1', toolName: 'ask_question', summary: 'DB?',
        options: [{ optionId: 'allow', name: 'Submit' }], questions: [{ question: 'DB?', options: [{ label: 'PG' }] }],
      },
      { seq: 3, sessionId: 'ds_a197_1', turnId: 'turn_ask_1', partnerId: 'lead-orchestrator', timestamp: '2026-12-26T00:00:03.000Z', kind: 'permission_resolved', requestId: 'req_ask_1', outcome: 'selected', optionId: 'allow' },
      { seq: 4, sessionId: 'ds_a197_1', turnId: 'turn_ask_1', partnerId: 'lead-orchestrator', timestamp: '2026-12-26T00:00:04.000Z', kind: 'text_delta', delta: 'Using PG.' },
      { seq: 5, sessionId: 'ds_a197_1', turnId: 'turn_ask_1', partnerId: 'lead-orchestrator', timestamp: '2026-12-26T00:00:05.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    for (const ev of events) handler(target, ev);

    const msgs = store.listMessages({ conversationId: 'conv_a197', threadId: null });
    assert.equal(msgs.length, 1);
    assert.deepEqual(msgs[0]?.meta?.resolvedAskRequestIds, ['req_ask_1']);
    assert.equal(msgs[0]?.meta?.askQuestionResolved, true);
  });

  it('conversation-runtime-helpers syncs answered ask_question into Group Blackboard for group conversations and isolates failures', async () => {
    const { store, blackboard, emitStreamEvent } = createFixture('group');
    store.upsertPermissionTicket({
      requestId: 'req_bb_1',
      daemonSessionId: 'ds_a197_1',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'AskUserQuestion',
      summary: 'Select migration strategy',
      options: [{ optionId: 'allow', name: 'Submit' }],
      questions: [{ question: 'Select migration strategy', options: [{ label: 'Blue-Green' }] }],
      status: 'pending',
      createdAt: '2026-12-26T00:00:01.000Z',
    });

    const resolved = await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({
        handle: { respondPermission: async () => {} },
      } as unknown as PooledScopeSession),
      blackboardStore: blackboard,
      emitStreamEvent,
      requestId: 'req_bb_1',
      input: { optionId: 'allow', answers: { 'Select migration strategy': 'Blue-Green' } },
    });
    assert.equal(resolved.status, 'selected');
    const entries = blackboard.listEntries('conv_a197');
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.actorId, 'user');
    assert.equal(entries[0]?.topic, 'ask_question');
    assert.match(entries[0]?.fact ?? '', /@lead-orchestrator/);
    assert.match(entries[0]?.fact ?? '', /Select migration strategy/);
    assert.match(entries[0]?.fact ?? '', /Blue-Green/);

    // Throwing blackboardStore must never block permission resolution
    store.upsertPermissionTicket({
      requestId: 'req_bb_err',
      daemonSessionId: 'ds_a197_1',
      conversationId: 'conv_a197',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'ask_question',
      summary: 'Fallback test',
      options: [{ optionId: 'allow', name: 'Submit' }],
      status: 'pending',
      createdAt: '2026-12-26T00:00:02.000Z',
    });
    const brokenBb = { appendEntry: () => { throw new Error('disk full'); } } as unknown as GroupBlackboardStore;
    const okTicket = await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({ handle: { respondPermission: async () => {} } } as unknown as PooledScopeSession),
      blackboardStore: brokenBb,
      emitStreamEvent,
      requestId: 'req_bb_err',
      input: { optionId: 'allow', customText: 'Custom' },
    });
    assert.equal(okTicket.status, 'selected');
  });
});
