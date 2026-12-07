/**
 * Purpose: Deterministic unit tests for Broker-managed child harness state reducers, SSE envelope handling, and UI tree/task selectors.
 * Context: Verifies Lane 3 (job-t7-ui-managed-harness-visibility) under Node >= 22.18 type stripping without DOM globals.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/*, ../src/features/*.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import { buildManagedHarnessPaneEntry } from '../src/store/daemonStoreManagedHarness.ts';
import {
  applyManagedHarnessesSnapshot,
  upsertManagedHarnessRun,
} from '../src/store/managedHarnessState.ts';
import { collectConversationSubagentTree, isSubagentNodeActive } from '../src/features/sidebar/sidebarSubagentTree.ts';
import {
  collectConversationBackgroundTasks,
  filterBackgroundTasks,
} from '../src/features/workspace-hub/backgroundTasksModel.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  DaemonStreamEnvelope,
  ManagedHarnessRunRecord,
  NormalizedToolCall,
} from '../src/types/index.ts';

function makeRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'mh-run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'partner-lead',
    daemonSessionId: 'ds-1',
    externalSessionId: 'ext-1',
    harness: 'claude-code',
    role: 'reviewer',
    title: '审查鉴权中间件',
    cwd: '/repo',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'partner-passive',
    effortLevel: 'medium',
    permissionMode: 'bypass',
    status: 'running',
    brokerManaged: true,
    prompt: '请审查 auth.ts 的边界条件',
    thinkingBuffer: '正在分析 auth.ts',
    textBuffer: '初步检查完成',
    toolCalls: [
      {
        toolCallId: 'tc-read-1',
        toolName: 'read_file',
        canonicalName: 'read_file',
        kind: 'native',
        arguments: { path: 'src/auth.ts' },
        status: 'completed',
      },
    ],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 2450,
    startedAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:05.000Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

function makeSpawnHarnessCall(toolCallId: string, runId: string): NormalizedToolCall {
  return {
    toolCallId,
    toolName: 'spawn_harness',
    canonicalName: 'spawn_harness',
    kind: 'mcp',
    arguments: { harness: 'claude-code', role: 'reviewer', prompt: '审查' },
    status: 'completed',
    output: {
      runId,
      daemonSessionId: 'ds-1',
      harness: 'claude-code',
      role: 'reviewer',
      title: '审查鉴权中间件',
      resolvedModel: 'claude-sonnet-4-6',
      modelSource: 'partner-passive',
      status: 'running',
      brokerManaged: true,
    },
  };
}

test('managedHarnessState snapshot and upsert sort running runs ahead of completed runs', () => {
  const initial = createInitialDaemonState();
  const completedOld = makeRun({
    runId: 'mh-done',
    status: 'completed',
    startedAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:05:00.000Z',
    completedAt: '2026-12-04T10:05:00.000Z',
    durationMs: 5000,
  });
  const runningNew = makeRun({
    runId: 'mh-live',
    status: 'running',
    startedAt: '2026-12-04T10:01:00.000Z',
    updatedAt: '2026-12-04T10:01:00.000Z',
  });
  const snapState = applyManagedHarnessesSnapshot(initial, [completedOld, runningNew]);
  const list = snapState.managedHarnessesByConv['conv-1'] ?? [];
  assert.deepEqual(list.map((r) => r.runId), ['mh-live', 'mh-done']);

  const updatedLive = makeRun({
    runId: 'mh-live',
    status: 'completed',
    startedAt: '2026-12-04T10:01:00.000Z',
    updatedAt: '2026-12-04T10:06:00.000Z',
    completedAt: '2026-12-04T10:06:00.000Z',
    finalOutput: 'OK',
  });
  const next = upsertManagedHarnessRun(snapState, updatedLive);
  assert.equal(next.managedHarnessesByConv['conv-1']?.length, 2);
  assert.equal(next.managedHarnessesByConv['conv-1']?.[0]?.runId, 'mh-live');
  assert.equal(next.managedHarnessesByConv['conv-1']?.[0]?.finalOutput, 'OK');
});

test('applyStreamEnvelope routes managed_harness_updated into managedHarnessesByConv', () => {
  const initial = createInitialDaemonState();
  const run = makeRun({ runId: 'mh-sse-1', harness: 'agy', resolvedModel: 'gemini-2.5-pro' });
  const env: DaemonStreamEnvelope = {
    seq: 42,
    conversationId: 'conv-1',
    timestamp: '2026-12-04T10:02:00.000Z',
    payload: { type: 'managed_harness_updated', run },
  };
  const next = applyStreamEnvelope(initial, env);
  assert.equal(next.latestSeq, 42);
  assert.equal(next.managedHarnessesByConv['conv-1']?.[0]?.runId, 'mh-sse-1');
  assert.equal(next.managedHarnessesByConv['conv-1']?.[0]?.harness, 'agy');
});

test('sidebar tree merges managed runs and deduplicates matching spawn_harness tool calls', () => {
  const managedRun = makeRun({ runId: 'mh-dedup-1', role: 'architect' });
  const activeTurn: ActivePartnerTurn = {
    turnId: 'turn-1',
    daemonSessionId: 'ds-1',
    conversationId: 'conv-1',
    threadId: null,
    partnerId: 'partner-lead',
    status: 'running',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: {
      'tc-spawn': makeSpawnHarnessCall('tc-spawn', 'mh-dedup-1'),
      'tc-sub': {
        toolCallId: 'tc-sub',
        toolName: 'agent',
        canonicalName: 'agent',
        kind: 'native',
        arguments: { description: '常规子代理' },
        status: 'running',
      },
    },
    toolCallOrder: ['tc-spawn', 'tc-sub'],
    startedAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:05.000Z',
  };

  const nodes = collectConversationSubagentTree({
    conversationId: 'conv-1',
    activeTurns: { 'turn-1': activeTurn },
    managedRuns: [managedRun],
  });

  assert.equal(nodes.length, 2);
  assert.equal(nodes[0]?.managedRunId, 'mh-dedup-1');
  assert.equal(nodes[0]?.brokerManaged, true);
  assert.equal(nodes[0]?.harness, 'claude-code');
  assert.equal(nodes[1]?.paneEntry.rootToolCallId, 'tc-sub');

  const pane = buildManagedHarnessPaneEntry(managedRun);
  assert.equal(pane.managedRunId, 'mh-dedup-1');
  assert.equal(isSubagentNodeActive(nodes[0]!, [pane]), true);
});

test('background tasks model collects managed runs with metadata and deduplicates persisted spawn_harness', () => {
  const managedRun = makeRun({
    runId: 'mh-bg-1',
    harness: 'agy',
    resolvedModel: 'gemini-3-flash',
    modelSource: 'workbench-default',
    status: 'aborted',
    completedAt: '2026-12-04T10:01:00.000Z',
    durationMs: 60000,
    errorMessage: '用户手动停止',
  });
  const persistedMsg: ChatMessageRecord = {
    rowId: 1,
    id: 'msg-1',
    streamSeq: 1,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'partner-lead',
    content: '',
    mentions: [],
    createdAt: '2026-12-04T10:01:00.000Z',
    meta: {
      trajectory: {
        toolCalls: [makeSpawnHarnessCall('tc-spawn-persisted', 'mh-bg-1')],
      },
    },
  };

  const summary = collectConversationBackgroundTasks({
    conversationId: 'conv-1',
    messages: [persistedMsg],
    managedRuns: [managedRun],
  });

  assert.equal(summary.totalCount, 1);
  assert.equal(summary.finished.length, 1);
  const item = summary.finished[0]!;
  assert.equal(item.brokerManaged, true);
  assert.equal(item.harness, 'agy');
  assert.equal(item.resolvedModel, 'gemini-3-flash');
  assert.equal(item.modelSource, 'workbench-default');
  assert.equal(item.rawStatus, 'aborted');
  assert.equal(item.status, 'failed');
  assert.equal(item.contextTokens, 2450);
  assert.equal(item.subagentPaneEntry?.managedRunId, 'mh-bg-1');

  const filtered = filterBackgroundTasks(summary, 'broker gemini-3-flash');
  assert.equal(filtered.totalCount, 1);
});
