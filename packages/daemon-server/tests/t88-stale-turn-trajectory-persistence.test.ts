/**
 * Purpose: Unit and integration tests for T88 stale-turn trajectory persistence and broker reconciler wiring.
 * Context: Verifies daemon crash/restart reconciliation never drops completed/running tool calls, thinking, or trajectoryRef.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t88-stale-turn-trajectory-persistence.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, ../src/db/*.ts, and ../src/orchestrator/*.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamPayload } from '../src/contracts.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import type { MessageProcessSummary, MessageTrajectoryRef } from '../src/imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../src/imports/types.ts';
import { reconcileBrokerSessions } from '../src/orchestrator/broker-reconciler.ts';
import {
  DEFAULT_STALE_TURN_AGE_MS,
  STALE_TURN_ERROR_CODE,
  reconcileStaleStreamTurns,
} from '../src/orchestrator/stale-turn-reconciler.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) fn();
  }
});

function createFixture(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DaemonSqliteStore(path.join(root, 'daemon.sqlite'));
  cleanups.push(() => store.close());
  const importStore = new DaemonImportStore(store);
  store.createConversation({
    id: 'conv_t88',
    kind: 'group',
    title: 'T88 Stale Reconcile',
    replyMode: 'lead',
    cwd: root,
    keepAlive: true,
    members: [
      { conversationId: 'conv_t88', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv_t88', partnerId: 'partner-b', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  });
  const appendChatMessage = (input: {
    conversationId: string;
    threadId?: string | null;
    senderKind: 'user' | 'partner' | 'system';
    senderId: string;
    content: string;
    mentions?: string[];
    turnId?: string;
    meta?: Record<string, unknown>;
  }) => {
    const streamSeq = store.getLatestStreamSeq() + 1;
    return store.appendMessage({ ...input, streamSeq });
  };
  const emitted: Array<{ conversationId?: string; threadId?: string | null; payload: DaemonStreamPayload }> = [];
  const emitStreamEvent = (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => {
    emitted.push({ conversationId: input.conversationId, threadId: input.threadId, payload: input.payload });
    return store.appendStreamEvent(input);
  };
  const pushTurnEvent = (daemonSessionId: string, event: NormalizedTurnEvent, threadId: string | null = null) => {
    store.appendStreamEvent({
      conversationId: 'conv_t88',
      threadId,
      timestamp: event.timestamp,
      payload: { type: 'turn_event', daemonSessionId, event },
    });
  };
  return { root, store, importStore, emitted, appendChatMessage, emitStreamEvent, pushTurnEvent };
}

describe('T88 stale-turn trajectory persistence', () => {
  it('persists full completed+running tool calls, thinking, partial text, and trajectoryRef idempotently', () => {
    const { root, store, importStore, emitted, appendChatMessage, emitStreamEvent, pushTurnEvent } =
      createFixture('mbot-t88-full-');
    store.upsertPartnerScopeSession({
      conversationId: 'conv_t88',
      threadId: null,
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      daemonSessionId: 'ds_crashed_1',
      externalSessionId: 'ext_agy_session_88',
      agyAccountId: 'agy-acc-primary',
      runtimeEpochSha256: 'ep_88',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });

    const t0 = Date.parse('2026-12-10T01:00:00.000Z');
    const ts = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    pushTurnEvent('ds_crashed_1', {
      seq: 1, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(0), kind: 'turn_started', promptText: 'Fix bug',
    });
    pushTurnEvent('ds_crashed_1', {
      seq: 2, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(1000), kind: 'thinking_delta', delta: 'Inspecting reconciler... ',
    });
    pushTurnEvent('ds_crashed_1', {
      seq: 3, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(2000), kind: 'tool_call',
      call: {
        toolCallId: 'tc_read_1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file',
        arguments: { Path: 'stale-turn-reconciler.ts' }, status: 'running',
      },
    });
    pushTurnEvent('ds_crashed_1', {
      seq: 4, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(3000), kind: 'tool_call_update',
      call: {
        toolCallId: 'tc_read_1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file',
        arguments: { Path: 'stale-turn-reconciler.ts' }, status: 'completed', output: 'ok',
      },
    });
    pushTurnEvent('ds_crashed_1', {
      seq: 5, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(4000), kind: 'text_delta', delta: 'Found the root cause.',
    });
    pushTurnEvent('ds_crashed_1', {
      seq: 6, sessionId: 'ds_crashed_1', turnId: 'turn_crash_1', partnerId: 'lead-orchestrator',
      timestamp: ts(5000), kind: 'tool_call',
      call: {
        toolCallId: 'tc_sub_2', canonicalName: 'invoke_subagent', kind: 'native', toolName: 'invoke_subagent',
        arguments: { Role: 'Worker' }, status: 'running',
        subagent: { subagentType: 'lead-code', harness: 'agy', depth: 1, status: 'running' },
      },
    });

    const nowMs = t0 + DEFAULT_STALE_TURN_AGE_MS + 30_000;
    const first = reconcileStaleStreamTurns({
      store,
      importStore,
      stateDir: path.join(root, '.mbot'),
      appendChatMessage,
      emitStreamEvent,
      liveDaemonSessionIds: new Set(),
      nowMs,
    });

    assert.deepEqual(first.settledTurnIds, ['turn_crash_1']);
    assert.deepEqual(first.settledToolCallIds, ['tc_sub_2']);

    const messages = store.listMessages({ conversationId: 'conv_t88', threadId: null });
    assert.equal(messages.length, 1);
    const msg = messages[0]!;
    assert.equal(msg.senderKind, 'partner');
    assert.equal(msg.senderId, 'lead-orchestrator');
    assert.equal(msg.turnId, 'turn_crash_1');
    assert.equal(msg.content, 'Found the root cause.\n\n> [任务已中断：服务端重启前未完成]');
    assert.equal(msg.meta?.interrupted, true);
    assert.equal(msg.meta?.interruptReason, 'daemon_restart');
    assert.equal(msg.meta?.errorCode, STALE_TURN_ERROR_CODE);

    const traj = msg.meta?.trajectory as MessageTrajectoryMeta | undefined;
    assert.ok(traj);
    assert.equal(traj.thinking, 'Inspecting reconciler... ');
    assert.equal(traj.interrupted, true);
    assert.equal(traj.interruptReason, 'daemon_restart');
    assert.equal(traj.toolCalls.length, 2);
    assert.equal(traj.toolCalls[0]?.toolCallId, 'tc_read_1');
    assert.equal(traj.toolCalls[0]?.status, 'completed');
    assert.equal(traj.toolCalls[1]?.toolCallId, 'tc_sub_2');
    assert.equal(traj.toolCalls[1]?.status, 'failed');
    assert.equal(traj.toolCalls[1]?.subagent?.status, 'failed');

    const summary = msg.meta?.processSummary as MessageProcessSummary | undefined;
    assert.ok(summary);
    assert.equal(summary.toolCount, 2);
    assert.equal(summary.filesRead, 1);
    assert.equal(summary.failedTools, 1);

    const ref = msg.meta?.trajectoryRef as MessageTrajectoryRef | undefined;
    assert.ok(ref);
    assert.equal(ref.harness, 'agy');
    assert.equal(ref.externalSessionId, 'ext_agy_session_88');
    assert.equal(ref.turnId, 'turn_crash_1');
    assert.equal(ref.agyAccountId, 'agy-acc-primary');

    // Second reconciliation must be strictly idempotent (zero duplicate messages or events).
    const emittedCountBefore = emitted.length;
    const second = reconcileStaleStreamTurns({
      store,
      importStore,
      stateDir: path.join(root, '.mbot'),
      appendChatMessage,
      emitStreamEvent,
      liveDaemonSessionIds: new Set(),
      nowMs: nowMs + 10_000,
    });
    assert.deepEqual(second.settledTurnIds, []);
    assert.deepEqual(second.settledToolCallIds, []);
    assert.equal(emitted.length, emittedCountBefore);
    assert.equal(store.listMessages({ conversationId: 'conv_t88', threadId: null }).length, 1);
  });

  it('uses fallback scope lookup, formats tool-only summary, and skips already-persisted partner turns', () => {
    const { store, importStore, appendChatMessage, emitStreamEvent, pushTurnEvent } =
      createFixture('mbot-t88-fallback-');
    // Scope session now points to a newer daemonSessionId, so lookup must fall back to (conv, thread, partner).
    store.upsertPartnerScopeSession({
      conversationId: 'conv_t88',
      threadId: null,
      partnerId: 'partner-b',
      harness: 'claude-code',
      daemonSessionId: 'ds_newer_b',
      externalSessionId: 'ext_claude_fallback_99',
      runtimeEpochSha256: 'ep_b',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });

    const t0 = Date.parse('2026-12-10T02:00:00.000Z');
    const ts = (ms: number) => new Date(t0 + ms).toISOString();

    // Turn 1: only tool call, no text -> should persist tool-only banner + fallback trajectoryRef.
    pushTurnEvent('ds_old_b', {
      seq: 1, sessionId: 'ds_old_b', turnId: 'turn_tools_only', partnerId: 'partner-b',
      timestamp: ts(0), kind: 'turn_started', promptText: 'run tests',
    });
    pushTurnEvent('ds_old_b', {
      seq: 2, sessionId: 'ds_old_b', turnId: 'turn_tools_only', partnerId: 'partner-b',
      timestamp: ts(1000), kind: 'tool_call',
      call: {
        toolCallId: 'tc_cmd_1', canonicalName: 'run_command', kind: 'native', toolName: 'run_command',
        arguments: { CommandLine: 'npm test' }, status: 'completed', output: 'pass',
      },
    });

    // Turn 2: partner message already persisted before crash -> must NOT duplicate on reconcile.
    appendChatMessage({
      conversationId: 'conv_t88',
      senderKind: 'partner',
      senderId: 'lead-orchestrator',
      content: 'Already saved reply',
      turnId: 'turn_already_saved',
    });
    pushTurnEvent('ds_old_lead', {
      seq: 1, sessionId: 'ds_old_lead', turnId: 'turn_already_saved', partnerId: 'lead-orchestrator',
      timestamp: ts(0), kind: 'turn_started', promptText: 'dup check',
    });
    pushTurnEvent('ds_old_lead', {
      seq: 2, sessionId: 'ds_old_lead', turnId: 'turn_already_saved', partnerId: 'lead-orchestrator',
      timestamp: ts(500), kind: 'text_delta', delta: 'Already saved reply',
    });

    const res = reconcileStaleStreamTurns({
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
      liveDaemonSessionIds: new Set(),
      nowMs: t0 + DEFAULT_STALE_TURN_AGE_MS + 10_000,
    });

    assert.deepEqual([...res.settledTurnIds].sort(), ['turn_already_saved', 'turn_tools_only']);
    const partnerMsgs = store
      .listMessages({ conversationId: 'conv_t88', threadId: null })
      .filter((m) => m.senderKind === 'partner');
    assert.equal(partnerMsgs.length, 2);

    const toolsOnlyMsg = partnerMsgs.find((m) => m.turnId === 'turn_tools_only');
    assert.ok(toolsOnlyMsg);
    assert.equal(toolsOnlyMsg.content, '> [任务已中断：服务端重启前未完成，已保留 1 条工具调用轨迹]');
    const ref = toolsOnlyMsg.meta?.trajectoryRef as MessageTrajectoryRef | undefined;
    assert.equal(ref?.harness, 'claude-code');
    assert.equal(ref?.externalSessionId, 'ext_claude_fallback_99');

    const dupMatches = partnerMsgs.filter((m) => m.turnId === 'turn_already_saved');
    assert.equal(dupMatches.length, 1);
    assert.equal(dupMatches[0]?.content, 'Already saved reply');
  });

  it('clears superseded ghost turns on newer turn_completed and wires appendChatMessage via reconcileBrokerSessions', async () => {
    const { root, store, importStore, appendChatMessage, emitStreamEvent, pushTurnEvent } =
      createFixture('mbot-t88-broker-');
    store.upsertPartnerScopeSession({
      conversationId: 'conv_t88',
      threadId: null,
      partnerId: 'partner-b',
      harness: 'claude-code',
      daemonSessionId: 'ds_orphan_b',
      externalSessionId: 'ext_broker_wire_1',
      runtimeEpochSha256: 'ep_wire',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });

    const oldMs = Date.now() - DEFAULT_STALE_TURN_AGE_MS - 60_000;
    const oldTs = (offsetMs: number) => new Date(oldMs + offsetMs).toISOString();

    // Ghost turn for lead-orchestrator superseded by a later turn_completed -> must NOT be persisted.
    pushTurnEvent('ds_ghost_lead', {
      seq: 1, sessionId: 'ds_ghost_lead', turnId: 'turn_ghost', partnerId: 'lead-orchestrator',
      timestamp: oldTs(0), kind: 'turn_started', promptText: 'old',
    });
    pushTurnEvent('ds_ghost_lead', {
      seq: 2, sessionId: 'ds_ghost_lead', turnId: 'turn_ghost', partnerId: 'lead-orchestrator',
      timestamp: oldTs(1000), kind: 'tool_call',
      call: { toolCallId: 'tc_ghost', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: {}, status: 'completed' },
    });
    pushTurnEvent('ds_new_lead', {
      seq: 1, sessionId: 'ds_new_lead', turnId: 'turn_settled', partnerId: 'lead-orchestrator',
      timestamp: oldTs(2000), kind: 'turn_started', promptText: 'new',
    });
    pushTurnEvent('ds_new_lead', {
      seq: 2, sessionId: 'ds_new_lead', turnId: 'turn_settled', partnerId: 'lead-orchestrator',
      timestamp: oldTs(3000), kind: 'turn_completed', stopReason: 'end_turn',
    });

    // Orphan turn for partner-b -> reconcileBrokerSessions must pass appendChatMessage + importStore + stateDir.
    pushTurnEvent('ds_orphan_b', {
      seq: 1, sessionId: 'ds_orphan_b', turnId: 'turn_orphan_wire', partnerId: 'partner-b',
      timestamp: oldTs(0), kind: 'turn_started', promptText: 'orphan',
    });
    pushTurnEvent('ds_orphan_b', {
      seq: 2, sessionId: 'ds_orphan_b', turnId: 'turn_orphan_wire', partnerId: 'partner-b',
      timestamp: oldTs(500), kind: 'tool_call',
      call: { toolCallId: 'tc_wire_1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: 'x.ts' }, status: 'running' },
    });

    const fakeBroker = { listSessions: async () => [] } as unknown as SessionRunnerBrokerClient;
    const reattached = await reconcileBrokerSessions({
      brokerClient: fakeBroker,
      store,
      importStore,
      stateDir: path.join(root, '.mbot'),
      hasActiveScope: () => false,
      registerSession: () => {},
      appendChatMessage,
      emitStreamEvent,
    });
    assert.equal(reattached, 0);

    const msgs = store.listMessages({ conversationId: 'conv_t88', threadId: null });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.turnId, 'turn_orphan_wire');
    const traj = msgs[0]?.meta?.trajectory as MessageTrajectoryMeta | undefined;
    assert.equal(traj?.toolCalls.length, 1);
    assert.equal(traj?.toolCalls[0]?.status, 'failed');
    const ref = msgs[0]?.meta?.trajectoryRef as MessageTrajectoryRef | undefined;
    assert.equal(ref?.externalSessionId, 'ext_broker_wire_1');
  });
});
