/**
 * Purpose: Unit tests for AgySubagentTracker async dispatch acks, send_message edge cases, duration math, and session isolation.
 * Context: Verifies AGY subagent lifecycle without false completions, idle-gap duration inflation, or cross-session routing.
 * Exports/Usage: Run via `node --test packages/agent-bridge/tests/agy-subagent-tracker.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgySubagentTracker } from '../src/harness/agy-subagent-tracker.ts';
import { defaultNormalizeToolFrame } from '../src/harness/agy-session-helpers.ts';
import type { NormalizedToolCall } from '../src/contracts.ts';

const ROOT_SESSION = 'agy-root-sess';

function emitUpdate(
  tracker: AgySubagentTracker,
  sessionId: string,
  update: Record<string, unknown>,
  now: string,
) {
  return tracker.processNotification({
    raw: { sessionId },
    update,
    externalSessionId: ROOT_SESSION,
    allowedServerNames: [],
    normalizeToolFrame: defaultNormalizeToolFrame,
    now,
  });
}

function startSubagent(
  tracker: AgySubagentTracker,
  toolCallId: string,
  now: string,
  rawInput: Record<string, unknown> = { Role: 'worker', Prompt: 'Do task' },
): NormalizedToolCall {
  const payload = emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call', toolCallId, name: 'invoke_subagent', status: 'running', rawInput },
    now,
  );
  assert.equal(payload?.kind, 'tool_call');
  return payload.call;
}

function startAndAckSubagent(
  tracker: AgySubagentTracker,
  toolCallId: string,
  childSessionId: string,
  startAt: string,
  ackAt: string,
): void {
  startSubagent(tracker, toolCallId, startAt);
  emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      rawOutput: { conversationId: childSessionId, status: 'dispatched' },
    },
    ackAt,
  );
}

test('keeps invoke_subagent running across plain-text and JSON dispatch acks', () => {
  const tracker = new AgySubagentTracker();
  const t0 = '2026-12-07T00:00:00.000Z';

  startSubagent(tracker, 'sub_plain_1', t0);
  const plainAck = emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sub_plain_1',
      status: 'completed',
      rawOutput: 'Created the following subagent: worker (conversationId: child-plain-1). The subagent will send you a message when it has completed.',
    },
    '2026-12-07T00:00:01.000Z',
  );
  assert.equal(plainAck?.kind, 'tool_call_update');
  assert.equal(plainAck.call.status, 'running');
  assert.equal(plainAck.call.subagent?.status, 'running');
  assert.equal(plainAck.call.subagent?.agentId, 'child-plain-1');
  assert.equal(plainAck.call.subagent?.finalOutput, undefined);

  startSubagent(tracker, 'sub_json_1', t0);
  const jsonAck = emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sub_json_1',
      status: 'completed',
      rawOutput: { agentId: 'child-json-1', status: 'started', message: 'Subagent started in background' },
    },
    '2026-12-07T00:00:01.000Z',
  );
  assert.equal(jsonAck?.kind, 'tool_call_update');
  assert.equal(jsonAck.call.status, 'running');
  assert.equal(jsonAck.call.subagent?.status, 'running');
  assert.equal(jsonAck.call.subagent?.agentId, 'child-json-1');

  startSubagent(tracker, 'sub_short_1', t0);
  const shortAck = emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'sub_short_1', status: 'completed', rawOutput: 'dispatched' },
    '2026-12-07T00:00:01.000Z',
  );
  assert.equal(shortAck?.kind, 'tool_call_update');
  assert.equal(shortAck.call.status, 'running');
  assert.equal(shortAck.call.subagent?.status, 'running');
});

test('parent send_message to running subagent does not falsely complete or duplicate it', () => {
  const tracker = new AgySubagentTracker();
  startSubagent(tracker, 'sub_run_1', '2026-12-07T00:00:00.000Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sub_run_1',
      status: 'completed',
      rawOutput: [{ type: 'text', text: '{"conversationId":"child-run-1","status":"accepted"}' }],
    },
    '2026-12-07T00:00:01.000Z',
  );

  const smStart = emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'root_sm_1',
      name: 'send_message',
      status: 'running',
      rawInput: { Recipient: 'child-run-1', Message: 'Also check edge cases' },
    },
    '2026-12-07T00:00:02.000Z',
  );
  assert.equal(smStart?.kind, 'tool_call');
  assert.equal(smStart.call.subagent, undefined);

  const smDone = emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'root_sm_1', status: 'completed', rawOutput: 'sent' },
    '2026-12-07T00:00:02.500Z',
  );
  assert.equal(smDone?.kind, 'tool_call_update');
  assert.equal(smDone.call.subagent, undefined);

  const childThought = emitUpdate(
    tracker,
    'child-run-1',
    { sessionUpdate: 'agent_thought_chunk', text: 'Checking edge cases' },
    '2026-12-07T00:00:04.000Z',
  );
  assert.equal(childThought?.kind, 'tool_call_update');
  assert.equal(childThought.call.status, 'running');
  assert.equal(childThought.call.subagent?.status, 'running');
  assert.equal(childThought.call.subagent?.thinking, 'Checking edge cases');
});

test('child send_message back to parent completes at report time with accurate duration', () => {
  const tracker = new AgySubagentTracker();
  startSubagent(tracker, 'sub_rep_1', '2026-12-07T00:00:00.000Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sub_rep_1',
      status: 'completed',
      rawOutput: { conversationId: 'child-rep-1', status: 'dispatched' },
    },
    '2026-12-07T00:00:00.500Z',
  );

  const smInProgress = emitUpdate(
    tracker,
    'child-rep-1',
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'child_sm_1',
      name: 'send_message',
      status: 'in_progress',
      rawInput: { Recipient: 'parent', Message: 'Final verified summary' },
    },
    '2026-12-07T00:00:04.000Z',
  );
  assert.equal(smInProgress?.kind, 'tool_call_update');
  assert.equal(smInProgress.call.subagent?.status, 'running');

  const smComplete = emitUpdate(
    tracker,
    'child-rep-1',
    { sessionUpdate: 'tool_call_update', toolCallId: 'child_sm_1', status: 'completed', rawOutput: 'delivered' },
    '2026-12-07T00:00:05.000Z',
  );
  assert.equal(smComplete?.kind, 'tool_call_update');
  assert.equal(smComplete.call.status, 'completed');
  assert.equal(smComplete.call.subagent?.status, 'completed');
  assert.equal(smComplete.call.subagent?.finalOutput, 'Final verified summary');
  assert.equal(smComplete.call.subagent?.completedAt, '2026-12-07T00:00:05.000Z');
  assert.equal(smComplete.call.subagent?.durationMs, 5000);

  const lateFinalize = tracker.finalizeActiveSubagents('2026-12-07T00:10:00.000Z', 'completed');
  assert.equal(lateFinalize.length, 0);
});

test('child send_message to peer subagent does not prematurely complete sender', () => {
  const tracker = new AgySubagentTracker();
  startSubagent(tracker, 'sub_a', '2026-12-07T00:00:00.000Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'sub_a', status: 'completed', rawOutput: { conversationId: 'peer-a', status: 'dispatched' } },
    '2026-12-07T00:00:00.100Z',
  );
  startSubagent(tracker, 'sub_b', '2026-12-07T00:00:00.200Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'sub_b', status: 'completed', rawOutput: { conversationId: 'peer-b', status: 'dispatched' } },
    '2026-12-07T00:00:00.300Z',
  );

  const peerMsg = emitUpdate(
    tracker,
    'peer-a',
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'peer_sm_1',
      name: 'send_message',
      status: 'completed',
      rawInput: { Recipient: 'peer-b', Message: 'Sharing context' },
      rawOutput: 'ok',
    },
    '2026-12-07T00:00:02.000Z',
  );
  assert.equal(peerMsg?.kind, 'tool_call_update');
  assert.equal(peerMsg.call.status, 'running');
  assert.equal(peerMsg.call.subagent?.status, 'running');
});

test('parent send_message reactivates completed subagent and excludes idle gap from durationMs', () => {
  const tracker = new AgySubagentTracker();
  startAndAckSubagent(tracker, 'sub_re_1', 'child-re-1', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.500Z');
  const round1Done = emitUpdate(
    tracker,
    'child-re-1',
    {
      sessionUpdate: 'tool_call',
      toolCallId: 're_sm_1',
      name: 'send_message',
      status: 'completed',
      rawInput: { Recipient: ROOT_SESSION, Message: 'Round 1 complete' },
    },
    '2026-12-07T00:00:04.000Z',
  );
  assert.equal(round1Done?.kind, 'tool_call_update');
  assert.equal(round1Done.call.subagent?.durationMs, 4000);

  emitUpdate(
    tracker,
    ROOT_SESSION,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'root_reengage',
      name: 'send_message',
      status: 'running',
      rawInput: { Recipient: 'child-re-1', Message: 'Run round 2' },
    },
    '2026-12-07T00:01:00.000Z',
  );
  const round2Mid = emitUpdate(tracker, 'child-re-1', { sessionUpdate: 'agent_message_chunk', text: 'Working round 2' }, '2026-12-07T00:01:03.000Z');
  assert.equal(round2Mid?.kind, 'tool_call_update');
  assert.equal(round2Mid.call.status, 'running');
  assert.equal(round2Mid.call.subagent?.status, 'running');
  assert.equal(round2Mid.call.subagent?.completedAt, undefined);

  const round2Done = emitUpdate(
    tracker,
    'child-re-1',
    { sessionUpdate: 'tool_call', toolCallId: 're_sm_2', name: 'send_message', status: 'completed', rawInput: { Recipient: 'parent', Message: 'Round 2 complete' } },
    '2026-12-07T00:01:06.000Z',
  );
  assert.equal(round2Done?.kind, 'tool_call_update');
  assert.equal(round2Done.call.subagent?.status, 'completed');
  assert.equal(round2Done.call.subagent?.finalOutput, 'Round 2 complete');
  assert.equal(round2Done.call.subagent?.durationMs, 10_000);
});

test('finalizeActiveSubagents bounds duration to lastChildActivityAt across long outer turns', () => {
  const tracker = new AgySubagentTracker();
  startSubagent(tracker, 'sub_bound_1', '2026-12-07T00:00:00.000Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'sub_bound_1', status: 'completed', rawOutput: { conversationId: 'child-bound-1', status: 'dispatched' } },
    '2026-12-07T00:00:00.500Z',
  );
  emitUpdate(
    tracker,
    'child-bound-1',
    { sessionUpdate: 'agent_message_chunk', text: 'Finished child stream early' },
    '2026-12-07T00:00:07.000Z',
  );

  const settled = tracker.finalizeActiveSubagents('2026-12-07T00:05:00.000Z', 'completed');
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.subagent?.status, 'completed');
  assert.equal(settled[0]?.subagent?.completedAt, '2026-12-07T00:00:07.000Z');
  assert.equal(settled[0]?.subagent?.durationMs, 7000);
  assert.equal(settled[0]?.subagent?.finalOutput, 'Finished child stream early');
});

test('isolates childSessionId routing and never misroutes unknown sessions onto bound nodes', () => {
  const tracker = new AgySubagentTracker();
  startAndAckSubagent(tracker, 'sub_iso_1', 'iso-sess-1', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.200Z');
  assert.equal(
    emitUpdate(tracker, 'stray-unrelated-sess', { sessionUpdate: 'agent_message_chunk', text: 'Should not leak' }, '2026-12-07T00:00:01.000Z'),
    undefined,
  );

  startSubagent(tracker, 'sub_iso_2', '2026-12-07T00:00:02.000Z');
  emitUpdate(
    tracker,
    ROOT_SESSION,
    { sessionUpdate: 'tool_call_update', toolCallId: 'sub_iso_2', status: 'completed', rawOutput: 'The subagent will send you a message when it has completed.' },
    '2026-12-07T00:00:02.100Z',
  );

  const adoptSecond = emitUpdate(tracker, 'iso-sess-2', { sessionUpdate: 'agent_message_chunk', text: 'Second worker output' }, '2026-12-07T00:00:03.000Z');
  assert.equal(adoptSecond?.kind, 'tool_call_update');
  assert.equal(adoptSecond.call.toolCallId, 'sub_iso_2');
  assert.equal(adoptSecond.call.subagent?.agentId, 'iso-sess-2');
  assert.equal(adoptSecond.call.subagent?.finalOutput, 'Second worker output');

  const routeFirst = emitUpdate(tracker, 'iso-sess-1', { sessionUpdate: 'agent_message_chunk', text: 'First worker output' }, '2026-12-07T00:00:04.000Z');
  assert.equal(routeFirst?.kind, 'tool_call_update');
  assert.equal(routeFirst.call.toolCallId, 'sub_iso_1');
  assert.equal(routeFirst.call.subagent?.finalOutput, 'First worker output');

  assert.equal(
    emitUpdate(tracker, 'iso-sess-3', { sessionUpdate: 'agent_message_chunk', text: 'Unowned third session' }, '2026-12-07T00:00:05.000Z'),
    undefined,
  );
});
