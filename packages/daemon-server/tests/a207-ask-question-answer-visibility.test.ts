/**
 * Purpose: Unit & integration tests for A-207 daemon-server ask_question answer persistence & SSE resolution metadata.
 * Context: Verifies race-free pre-recording in respondScopePermissionTicket, completed/error meta.resolvedAskAnswers, and SSE ticket fields.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/a207-ask-question-answer-visibility.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DaemonSessionSupervisor } from '@multiagent/agent-bridge';
import type { HarnessSessionHandle, NormalizedTurnEvent, PartnerRuntimeSnapshot, PermissionResponseInput } from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamPayload, PermissionTicketRecord } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  clearRecordedAskAnswers,
  getRecordedAskAnswer,
  type ResolvedAskAnswerRecord,
} from '../src/orchestrator/ask-answer-meta.ts';
import { respondScopePermissionTicket } from '../src/orchestrator/conversation-runtime-helpers.ts';
import { createScopeTurnEventHandler, type PooledScopeSession, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearRecordedAskAnswers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a207-daemon-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DaemonSqliteStore(path.join(root, 'daemon.sqlite'));
  cleanups.push(() => store.close());
  store.createConversation({
    id: 'conv_a207',
    kind: 'dm',
    title: 'A-207 Test',
    replyMode: 'lead',
    cwd: root,
    keepAlive: true,
    members: [{ conversationId: 'conv_a207', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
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
  return { root, store, emitted, emitStreamEvent, appendChatMessage };
}

function makeSnapshot(harness: 'agy' | 'claude-code' = 'agy'): PartnerRuntimeSnapshot {
  return {
    partnerId: 'alpha',
    harness,
    soulSha256: 'soul',
    allowedNativeTools: ['ask_question'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'ep_a207',
    createdAt: '2026-12-31T00:00:00.000Z',
  };
}

function makeTarget(harness: 'agy' | 'claude-code'): ScopeTurnTarget {
  return {
    scopeKey: 'conv_a207::main::alpha',
    conversationId: 'conv_a207',
    threadId: null,
    partnerId: 'alpha',
    harness,
    handle: {
      sessionId: 'ds_a207_1',
      partnerId: 'alpha',
      harness,
      snapshot: makeSnapshot(harness),
      getState: () => ({
        sessionId: 'ds_a207_1', partnerId: 'alpha', harness, cwd: '/tmp',
        state: 'running', latestSeq: 5, runtimeEpochSha256: 'ep_a207', driftDetected: false, updatedAt: '2026-12-31T00:00:00.000Z',
      }),
    } as unknown as HarnessSessionHandle,
    activeTurn: null,
  };
}

describe('A-207 Daemon: Ask Answer Persistence & SSE Metadata', () => {
  it('records answers/customText BEFORE respondPermission (race-free with synchronous permission_resolved + turn_completed)', async () => {
    const { store, emitted, emitStreamEvent, appendChatMessage } = createFixture();
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });
    const target = makeTarget('agy');

    const questions = [
      { question: 'Which database?', header: 'DB', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
      { question: 'Cache layer?', header: 'Cache', options: [{ label: 'Redis' }] },
    ];
    handler(target, { seq: 1, sessionId: 'ds_a207_1', turnId: 'turn_race', partnerId: 'alpha', timestamp: '2026-12-31T00:00:01.000Z', kind: 'turn_started', promptText: 'Setup' });
    handler(target, {
      seq: 2, sessionId: 'ds_a207_1', turnId: 'turn_race', partnerId: 'alpha', timestamp: '2026-12-31T00:00:02.000Z',
      kind: 'permission_requested', requestId: 'req_race_1', toolName: 'ask_question', summary: 'Which database?',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }], questions,
    });

    let seenPreRecorded = false;
    const finalTicket = await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({
        handle: {
          respondPermission: async (payload: PermissionResponseInput) => {
            // Verify pre-recorded synchronously inside respondPermission before events fire
            const pre = getRecordedAskAnswer('req_race_1');
            seenPreRecorded = Boolean(pre?.answers?.['Which database?'] === 'PostgreSQL' && pre?.customText === 'With TLS');
            // Simulate AGY ACP synchronous permission_resolved (even with outcome='cancelled' on unmatched option) + turn_completed
            const events: NormalizedTurnEvent[] = [
              { seq: 3, sessionId: 'ds_a207_1', turnId: 'turn_race', partnerId: 'alpha', timestamp: '2026-12-31T00:00:03.000Z', kind: 'permission_resolved', requestId: payload.requestId, outcome: 'cancelled' },
              { seq: 4, sessionId: 'ds_a207_1', turnId: 'turn_race', partnerId: 'alpha', timestamp: '2026-12-31T00:00:04.000Z', kind: 'text_delta', delta: 'Configured PostgreSQL with TLS.' },
              { seq: 5, sessionId: 'ds_a207_1', turnId: 'turn_race', partnerId: 'alpha', timestamp: '2026-12-31T00:00:05.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
            ];
            for (const ev of events) handler(target, ev);
          },
        },
      } as unknown as PooledScopeSession),
      emitStreamEvent,
      requestId: 'req_race_1',
      input: {
        optionId: 'allow',
        answers: { 'Which database?': 'PostgreSQL', 'Cache layer?': 'With TLS' },
        customText: 'With TLS',
      },
    });

    assert.equal(seenPreRecorded, true);
    const enriched = finalTicket as PermissionTicketRecord & { answers?: Record<string, string>; customText?: string };
    assert.deepEqual(enriched.answers, { 'Which database?': 'PostgreSQL', 'Cache layer?': 'With TLS' });
    assert.equal(enriched.customText, 'With TLS');

    const sseResolved = emitted.find(
      (e) => e.payload.type === 'permission_ticket' && e.payload.ticket.requestId === 'req_race_1' && e.payload.ticket.status !== 'pending',
    );
    assert.ok(sseResolved && sseResolved.payload.type === 'permission_ticket');
    const sseTicket = sseResolved.payload.ticket as PermissionTicketRecord & { answers?: Record<string, string>; customText?: string };
    assert.deepEqual(sseTicket.answers, { 'Which database?': 'PostgreSQL', 'Cache layer?': 'With TLS' });
    assert.equal(sseTicket.customText, 'With TLS');

    const msgs = store.listMessages({ conversationId: 'conv_a207', threadId: null });
    assert.equal(msgs.length, 1);
    assert.deepEqual(msgs[0]?.meta?.resolvedAskRequestIds, ['req_race_1']);
    assert.equal(msgs[0]?.meta?.askQuestionResolved, true);
    const resolvedAnswers = msgs[0]?.meta?.resolvedAskAnswers as ResolvedAskAnswerRecord[] | undefined;
    assert.equal(resolvedAnswers?.length, 1);
    assert.equal(resolvedAnswers?.[0]?.status, 'selected');
    assert.equal(resolvedAnswers?.[0]?.questions?.length, 2);
    assert.deepEqual(resolvedAnswers?.[0]?.answers, { 'Which database?': 'PostgreSQL', 'Cache layer?': 'With TLS' });
    assert.equal(resolvedAnswers?.[0]?.customText, 'With TLS');
  });

  it('persists resolvedAskAnswers on turn_error partner messages and handles cancelled/skipped Claude AskUserQuestion tickets', async () => {
    const { store, emitted, emitStreamEvent, appendChatMessage } = createFixture();
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });
    const target = makeTarget('claude-code');

    handler(target, { seq: 1, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:01.000Z', kind: 'turn_started', promptText: 'Deploy' });
    handler(target, {
      seq: 2, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:02.000Z',
      kind: 'permission_requested', requestId: 'req_cc_1', toolName: 'AskUserQuestion', summary: 'Target env?',
      options: [{ optionId: 'allow', name: 'Submit' }], questions: [{ question: 'Target env?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
    });
    await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({
        handle: {
          respondPermission: async (p: PermissionResponseInput) => {
            handler(target, { seq: 3, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:03.000Z', kind: 'permission_resolved', requestId: p.requestId, outcome: 'selected', optionId: 'allow' });
          },
        },
      } as unknown as PooledScopeSession),
      emitStreamEvent,
      requestId: 'req_cc_1',
      input: { optionId: 'allow', answers: { 'Target env?': 'Staging' } },
    });

    handler(target, {
      seq: 4, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:04.000Z',
      kind: 'permission_requested', requestId: 'req_cc_skip', toolName: 'AskUserQuestion', summary: 'Optional tag?',
      options: [{ optionId: 'allow', name: 'Submit' }], questions: [{ question: 'Optional tag?', options: [{ label: 'v1' }] }],
    });
    await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({
        handle: {
          respondPermission: async (p: PermissionResponseInput) => {
            handler(target, { seq: 5, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:05.000Z', kind: 'permission_resolved', requestId: p.requestId, outcome: 'cancelled' });
          },
        },
      } as unknown as PooledScopeSession),
      emitStreamEvent,
      requestId: 'req_cc_skip',
      input: { cancelled: true },
    });

    handler(target, { seq: 6, sessionId: 'ds_a207_1', turnId: 'turn_err_1', partnerId: 'alpha', timestamp: '2026-12-31T00:01:06.000Z', kind: 'turn_error', code: 'EXEC_FAILED', message: 'Deploy failed' });

    const msgs = store.listMessages({ conversationId: 'conv_a207', threadId: null });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.meta?.kind, 'turn_error');
    assert.deepEqual(msgs[0]?.meta?.resolvedAskRequestIds, ['req_cc_1', 'req_cc_skip']);
    const list = msgs[0]?.meta?.resolvedAskAnswers as ResolvedAskAnswerRecord[];
    assert.equal(list.length, 2);
    assert.equal(list[0]?.status, 'selected');
    assert.deepEqual(list[0]?.answers, { 'Target env?': 'Staging' });
    assert.equal(list[1]?.status, 'cancelled');
    assert.equal(list[1]?.summary, 'Optional tag?');
    assert.ok(emitted.some((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.requestId === 'req_cc_1'));
  });

  it('emits answers/customText in respondScopePermissionTicket fallback SSE and falls back to SQLite when registry misses', async () => {
    const { store, emitted, emitStreamEvent, appendChatMessage } = createFixture();
    const handler = createScopeTurnEventHandler({ store, emitStreamEvent, appendChatMessage, onTurnSettled: () => {} });
    const target = makeTarget('agy');

    store.upsertPermissionTicket({
      requestId: 'req_fb_1', daemonSessionId: 'ds_a207_1', conversationId: 'conv_a207', threadId: null,
      partnerId: 'alpha', toolName: 'ask_question', summary: 'Mode?', options: [{ optionId: 'allow', name: 'Submit' }],
      questions: [{ question: 'Mode?', options: [{ label: 'Fast' }] }], status: 'pending', createdAt: '2026-12-31T00:02:00.000Z',
    });

    await respondScopePermissionTicket({
      store,
      daemon: new DaemonSessionSupervisor(),
      getPooledByDaemonId: () => ({ handle: { respondPermission: async () => {} } } as unknown as PooledScopeSession),
      emitStreamEvent,
      requestId: 'req_fb_1',
      input: { optionId: 'allow', answers: { 'Mode?': 'Fast' }, customText: 'Fast please' },
    });
    const fbSse = emitted.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.requestId === 'req_fb_1');
    assert.ok(fbSse && fbSse.payload.type === 'permission_ticket');
    const fbTicket = fbSse.payload.ticket as PermissionTicketRecord & { answers?: Record<string, string>; customText?: string };
    assert.deepEqual(fbTicket.answers, { 'Mode?': 'Fast' });
    assert.equal(fbTicket.customText, 'Fast please');

    // Simulate in-memory cache miss before turn settles: SQLite fallback still constructs ResolvedAskAnswerRecord
    handler(target, { seq: 1, sessionId: 'ds_a207_1', turnId: 'turn_fb', partnerId: 'alpha', timestamp: '2026-12-31T00:02:01.000Z', kind: 'turn_started', promptText: 'Go' });
    handler(target, { seq: 2, sessionId: 'ds_a207_1', turnId: 'turn_fb', partnerId: 'alpha', timestamp: '2026-12-31T00:02:02.000Z', kind: 'permission_requested', requestId: 'req_db_only', toolName: 'ask_question', summary: 'Confirm?', options: [{ optionId: 'allow', name: 'Allow' }], questions: [{ question: 'Confirm?', options: [{ label: 'Yes' }] }] });
    handler(target, { seq: 3, sessionId: 'ds_a207_1', turnId: 'turn_fb', partnerId: 'alpha', timestamp: '2026-12-31T00:02:03.000Z', kind: 'permission_resolved', requestId: 'req_db_only', outcome: 'selected', optionId: 'allow' });
    clearRecordedAskAnswers();
    handler(target, { seq: 4, sessionId: 'ds_a207_1', turnId: 'turn_fb', partnerId: 'alpha', timestamp: '2026-12-31T00:02:04.000Z', kind: 'text_delta', delta: 'Confirmed.' });
    handler(target, { seq: 5, sessionId: 'ds_a207_1', turnId: 'turn_fb', partnerId: 'alpha', timestamp: '2026-12-31T00:02:05.000Z', kind: 'turn_completed', stopReason: 'end_turn' });

    const msgs = store.listMessages({ conversationId: 'conv_a207', threadId: null });
    const list = msgs[0]?.meta?.resolvedAskAnswers as ResolvedAskAnswerRecord[];
    assert.equal(list?.length, 1);
    assert.equal(list?.[0]?.requestId, 'req_db_only');
    assert.equal(list?.[0]?.status, 'selected');
    assert.equal(list?.[0]?.questions?.[0]?.question, 'Confirm?');
  });
});
