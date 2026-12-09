/**
 * Purpose: Verification suite for Track T53 SSOT running-tasks convergence, global AGY poller collection, and turn segment deduplication.
 * Context: Exercises turnSegments, SettledExecutionSummary, runningTasksSelector, sidebar tree/group selectors, and static wiring without sockets.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t53-ssot-running-tasks.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { summarizeCollapsedGroupAttention } from '../src/features/sidebar/sidebarGroupChats.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from '../src/features/sidebar/sidebarSubagentTree.ts';
import {
  createDefaultSidebarViewOptions,
  filterSortAndGroupConversations,
} from '../src/features/sidebar/sidebarViewOptions.ts';
import {
  collectUnresolvedAgyBatchItems,
  isSubagentPaneResolvedTerminal,
  reconcileSubagentRouteOptions,
  resolveLeafToolCallId,
  selectConversationRunningCount,
  selectLiveRunningTasks,
  selectReconciledConversationTasks,
} from '../src/store/runningTasksSelector.ts';
import type { ResolvedSubagentStatusEntry } from '../src/store/subagentResolvedStatusStore.ts';
import { collectConversationSubagentOptions } from '../src/store/subagentRouteModel.ts';
import { appendEventToSegments } from '../src/store/turnSegments.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type NormalizedToolCall,
  type SubagentChildToolCall,
  type TurnTrajectorySegment,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

function makeAgySubagentCall(
  toolCallId: string,
  opts: {
    status?: NormalizedToolCall['status'];
    role?: string;
    model?: string;
    harness?: string;
    children?: SubagentChildToolCall[];
    output?: unknown;
    startedAt?: string;
  } = {},
): NormalizedToolCall {
  const status = opts.status ?? 'running';
  return {
    toolCallId,
    canonicalName: 'invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: {
      role: opts.role ?? 'lo-scout',
      description: `Task ${toolCallId}`,
      ...(opts.model ? { model: opts.model } : {}),
    },
    status,
    ...(opts.output !== undefined ? { output: opts.output } : {}),
    subagent: {
      subagentType: opts.role ?? 'lo-scout',
      description: `Task ${toolCallId}`,
      status,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.harness ? { harness: opts.harness } : {}),
      startedAt: opts.startedAt ?? '2026-12-08T08:00:00Z',
      ...(opts.children ? { toolCalls: opts.children } : {}),
    },
  };
}

function makeChildSubagentCall(
  toolCallId: string,
  opts: { status?: SubagentChildToolCall['status']; role?: string; model?: string } = {},
): SubagentChildToolCall {
  const status = opts.status ?? 'running';
  return {
    toolCallId,
    canonicalName: 'invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: { role: opts.role ?? 'lo-verifier', description: `Child ${toolCallId}` },
    status,
    subagent: {
      subagentType: opts.role ?? 'lo-verifier',
      description: `Child ${toolCallId}`,
      status,
      ...(opts.model ? { model: opts.model } : {}),
      startedAt: '2026-12-08T08:01:00Z',
    },
  };
}

function makeTurn(
  conversationId: string,
  turnId: string,
  calls: readonly NormalizedToolCall[],
  status: ActivePartnerTurn['status'] = 'completed',
): ActivePartnerTurn {
  const toolCalls: Record<string, NormalizedToolCall> = {};
  const toolCallOrder: string[] = [];
  for (const call of calls) {
    toolCalls[call.toolCallId] = call;
    toolCallOrder.push(call.toolCallId);
  }
  return {
    daemonSessionId: `sess-${conversationId}`,
    turnId,
    partnerId: 'lead-orchestrator',
    conversationId,
    threadId: null,
    status,
    textBuffer: 'Done',
    thinkingBuffer: '',
    toolCalls,
    toolCallOrder,
    startedAt: '2026-12-08T08:00:00Z',
    updatedAt: '2026-12-08T08:02:00Z',
  };
}

function makeConv(id: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: 'T53 架构验收群',
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'qa-auditor', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T07:00:00Z',
    updatedAt: '2026-12-08T08:00:00Z',
  };
}

function makeMessageWithCalls(conversationId: string, id: string, toolCalls: NormalizedToolCall[]): ChatMessageRecord {
  return {
    rowId: 1,
    id,
    streamSeq: 1,
    conversationId,
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content: 'Running delegated checks.',
    mentions: [],
    createdAt: '2026-12-08T08:05:00Z',
    meta: { trajectory: { thinking: '', toolCalls, startedAt: '2026-12-08T08:05:00Z' } },
  };
}

// ---------------------------------------------------------------------------
// Suite 1 — Turn Segment Deduplication & Legacy Tail Stripping
// ---------------------------------------------------------------------------

test('Suite 1.1: appendEventToSegments updates existing tools segment in-place on late tool_call_update', () => {
  let segments: TurnTrajectorySegment[] = [];
  segments = appendEventToSegments(segments, { type: 'text_delta', delta: '已并行派出侦察任务', timestamp: '2026-12-08T08:00:00Z' });
  segments = appendEventToSegments(segments, { type: 'tool_call', callId: 'tc-1', timestamp: '2026-12-08T08:00:01Z' });
  segments = appendEventToSegments(segments, { type: 'tool_call', callId: 'tc-2', timestamp: '2026-12-08T08:00:02Z' });
  segments = appendEventToSegments(segments, { type: 'text_delta', delta: '所有子任务已收尾完毕。', timestamp: '2026-12-08T08:00:05Z' });

  // Late tool_call_update arriving after final prose must update the earlier tools segment in-place.
  segments = appendEventToSegments(segments, { type: 'tool_call_update', callId: 'tc-1', timestamp: '2026-12-08T08:00:09Z' });

  assert.equal(segments.length, 3);
  assert.deepEqual(segments.map((s) => s.kind), ['text', 'tools', 'text']);
  const toolsSeg = segments[1];
  assert.equal(toolsSeg.kind, 'tools');
  assert.deepEqual(toolsSeg.callIds, ['tc-1', 'tc-2']);
  assert.equal(toolsSeg.startedAt, '2026-12-08T08:00:01Z');
  assert.equal(toolsSeg.updatedAt, '2026-12-08T08:00:09Z');
  assert.equal(segments[2].kind === 'text' ? segments[2].text : '', '所有子任务已收尾完毕。');

  // Brand-new callId not seen earlier still appends a new trailing tools segment.
  const withNewCall = appendEventToSegments(segments, { type: 'tool_call', callId: 'tc-3', timestamp: '2026-12-08T08:00:10Z' });
  assert.equal(withNewCall.length, 4);
  assert.equal(withNewCall[3].kind, 'tools');
});

test('Suite 1.2: partitionSettledSegments strips redundant trailing tools tail from legacy messages', async () => {
  ensureTsxHooks();
  const { partitionSettledSegments } = await import('../src/features/chat/SettledExecutionSummary.tsx');

  const legacySegments: TurnTrajectorySegment[] = [
    { kind: 'text', text: '已并行派出...', startedAt: '2026-12-08T08:00:00Z', updatedAt: '2026-12-08T08:00:01Z' },
    { kind: 'tools', callIds: ['t1'], startedAt: '2026-12-08T08:00:02Z', updatedAt: '2026-12-08T08:00:03Z' },
    { kind: 'text', text: 'Track T46 已完成验收...', startedAt: '2026-12-08T08:00:04Z', updatedAt: '2026-12-08T08:00:05Z' },
    { kind: 'tools', callIds: ['t1'], startedAt: '2026-12-08T08:00:06Z', updatedAt: '2026-12-08T08:00:07Z' },
  ];

  const partitioned = partitionSettledSegments(legacySegments, 'fallback');
  assert.equal(partitioned.processSegments.length, 2);
  assert.deepEqual(partitioned.processSegments.map((s) => s.kind), ['text', 'tools']);
  assert.equal(partitioned.processSegments[0].kind === 'text' ? partitioned.processSegments[0].text : '', '已并行派出...');
  assert.equal(partitioned.finalProse, 'Track T46 已完成验收...');

  // Non-redundant trailing tools containing an unseen callId must NOT be stripped.
  const nonRedundant: TurnTrajectorySegment[] = [
    ...legacySegments.slice(0, 3),
    { kind: 'tools', callIds: ['t2'], startedAt: '2026-12-08T08:00:06Z', updatedAt: '2026-12-08T08:00:07Z' },
  ];
  const kept = partitionSettledSegments(nonRedundant, 'fallback');
  assert.equal(kept.processSegments.length, 4);
  assert.equal(kept.finalProse, 'fallback');
});

// ---------------------------------------------------------------------------
// Suite 2 — 5-Location UI SSOT Running-Status Convergence
// ---------------------------------------------------------------------------

test('Suite 2.1: 5 UI running-status consumers converge 100% before and after AGY leaf resolution', () => {
  const convId = 'conv-t53-ssot';
  const scopeKey = toScopeKey(convId, null);
  const conv = makeConv(convId);

  const directCall = makeAgySubagentCall('tc-agy-direct', { role: 'lo-scout', model: 'flash' });
  const nestedLeaf = makeChildSubagentCall('tc-agy-leaf', { status: 'running', role: 'lo-verifier', model: 'flash' });
  const parentRoot = makeAgySubagentCall('tc-agy-root', {
    status: 'completed',
    role: 'lo-implementer',
    model: 'flash',
    children: [nestedLeaf],
  });

  const turn = makeTurn(convId, 'turn-ssot-1', [directCall, parentRoot], 'completed');
  const activeTurns = { [turn.turnId]: turn };
  const activeTurnsByScope = { [scopeKey]: activeTurns };
  const emptyResolved = new Map<string, ResolvedSubagentStatusEntry>();
  const baseGroupInput = {
    activeConversationId: null,
    activeTurnsByScope,
    permissionsByConv: {},
    messagesByScope: { [scopeKey]: [] },
    lastReadSeqByConv: {},
  };

  // --- Before resolution: all 5 surfaces agree 2 running subagents (direct + nested leaf) ---
  const sidebarBefore = selectReconciledConversationTasks({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: emptyResolved,
  });
  const headerBefore = selectConversationRunningCount({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: emptyResolved,
  });
  const orbBefore = selectLiveRunningTasks({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: emptyResolved,
  });
  const rawOptions = collectConversationSubagentOptions({ conversationId: convId, threadId: null, activeTurns });
  const optionsBefore = reconcileSubagentRouteOptions(rawOptions, emptyResolved);
  const treeBefore = collectConversationSubagentTree({
    conversationId: convId, activeTurns, resolvedStatuses: emptyResolved,
  });
  const groupAttnBefore = summarizeCollapsedGroupAttention([conv], { ...baseGroupInput, resolvedStatuses: emptyResolved });
  const statusGroupsBefore = filterSortAndGroupConversations({
    conversations: [conv],
    options: { ...createDefaultSidebarViewOptions(), groupBy: 'status' },
    partners: [],
    messagesByScope: { [scopeKey]: [] },
    activeTurnsByScope,
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeConversationId: null,
    resolvedStatuses: emptyResolved,
  });

  assert.equal(sidebarBefore.runningCount, 2);
  assert.equal(headerBefore, 2);
  assert.deepEqual(orbBefore.map((t) => t.id).sort(), ['tc-agy-direct', 'tc-agy-leaf']);
  const leafOrb = orbBefore.find((t) => t.id === 'tc-agy-leaf');
  assert.ok(leafOrb?.subagentPaneEntry);
  assert.equal(leafOrb.subagentPaneEntry.rootToolCallId, 'tc-agy-root');
  assert.equal(resolveLeafToolCallId(leafOrb.subagentPaneEntry), 'tc-agy-leaf');
  assert.equal(optionsBefore.filter((o) => o.status === 'running').length, 2);
  assert.equal(hasRunningSubagentNode(treeBefore), true);
  assert.equal(groupAttnBefore.runningCount, 1);
  assert.deepEqual(statusGroupsBefore.map((g) => g.groupKey), ['status:running']);

  // --- Populate resolvedStatuses keyed by leaf toolCallIds (completed + failed) ---
  const resolved = new Map<string, ResolvedSubagentStatusEntry>([
    ['tc-agy-direct', { toolCallId: 'tc-agy-direct', status: 'completed', isLikelyRunning: false, durationMs: 3200 }],
    ['tc-agy-leaf', { toolCallId: 'tc-agy-leaf', status: 'failed', isLikelyRunning: false, durationMs: 1800 }],
  ]);

  const sidebarAfter = selectReconciledConversationTasks({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: resolved,
  });
  const headerAfter = selectConversationRunningCount({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: resolved,
  });
  const orbAfter = selectLiveRunningTasks({
    conversationId: convId, threadId: null, activeTurns, resolvedStatuses: resolved,
  });
  const optionsAfter = reconcileSubagentRouteOptions(rawOptions, resolved);
  const leafOption = optionsAfter.find((o) => resolveLeafToolCallId(o.paneEntry) === 'tc-agy-leaf');
  const directOption = optionsAfter.find((o) => resolveLeafToolCallId(o.paneEntry) === 'tc-agy-direct');
  const treeAfter = collectConversationSubagentTree({
    conversationId: convId, activeTurns, resolvedStatuses: resolved,
  });
  const groupAttnAfter = summarizeCollapsedGroupAttention([conv], { ...baseGroupInput, resolvedStatuses: resolved });
  const statusGroupsAfter = filterSortAndGroupConversations({
    conversations: [conv],
    options: { ...createDefaultSidebarViewOptions(), groupBy: 'status' },
    partners: [],
    messagesByScope: { [scopeKey]: [] },
    activeTurnsByScope,
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeConversationId: null,
    resolvedStatuses: resolved,
  });

  // 1) Right sidebar
  assert.equal(sidebarAfter.runningCount, 0);
  assert.equal(sidebarAfter.running.length, 0);
  assert.equal(sidebarAfter.finished.length, 3);
  // 2) Header orange dot
  assert.equal(headerAfter, 0);
  // 3) Bottom orb (proves nested leaf toolCallId bug is eliminated)
  assert.equal(orbAfter.length, 0);
  // 4) Breadcrumb options & running dot
  assert.equal(optionsAfter.filter((o) => o.status === 'running' || o.status === 'pending').length, 0);
  assert.equal(directOption?.status, 'completed');
  assert.equal(leafOption?.status, 'failed');
  assert.ok(directOption && isSubagentPaneResolvedTerminal(directOption.paneEntry, resolved));
  assert.ok(leafOption && isSubagentPaneResolvedTerminal(leafOption.paneEntry, resolved));
  // 5) Sidebar tree & group attention
  assert.equal(hasRunningSubagentNode(treeAfter), false);
  const rootTreeNode = treeAfter.find((n) => n.paneEntry.rootToolCallId === 'tc-agy-root');
  assert.equal(rootTreeNode?.children[0]?.status, 'failed');
  assert.equal(groupAttnAfter.runningCount, 0);
  assert.deepEqual(statusGroupsAfter.map((g) => g.groupKey), ['status:idle']);
});

// ---------------------------------------------------------------------------
// Suite 3 — Global Poller Batch Collection (collectUnresolvedAgyBatchItems)
// ---------------------------------------------------------------------------

test('Suite 3.1: collectUnresolvedAgyBatchItems collects across scopes, excludes non-AGY/broker/resolved, and returns [] when idle', () => {
  const scopeA = toScopeKey('conv-a', null);
  const scopeB = toScopeKey('conv-b', 'thread-1');
  const scopeC = toScopeKey('conv-c', null);

  const agyTurnA = makeAgySubagentCall('tc-agy-a', { role: 'lo-scout', model: 'flash' });
  const agyChildB = makeChildSubagentCall('tc-agy-b-child', { status: 'running', role: 'lo-verifier', model: 'pro' });
  const agyParentB = makeAgySubagentCall('tc-agy-b-parent', { status: 'completed', children: [agyChildB] });
  const claudeHarnessCall = makeAgySubagentCall('tc-claude-harness', { harness: 'claude-code', model: 'sonnet-4' });
  const claudeModelCall = makeAgySubagentCall('tc-claude-model', { model: 'claude-3-7-sonnet' });
  const cliCommandCall: NormalizedToolCall = {
    toolCallId: 'tc-cli-cmd',
    canonicalName: 'run_command',
    kind: 'native',
    toolName: 'run_command',
    arguments: { CommandLine: 'claude -p "audit"' },
    status: 'running',
  };
  const brokerCall = makeAgySubagentCall('tc-broker-1', { output: { runId: 'managed-run-1' } });
  const alreadyResolvedCall = makeAgySubagentCall('tc-already-done', { role: 'lo-scout' });
  const persistedAgyC = makeAgySubagentCall('tc-agy-c-msg', { role: 'lo-implementer', model: 'flash' });

  const activeTurnsByScope: Record<string, Record<string, ActivePartnerTurn>> = {
    [scopeA]: { t1: makeTurn('conv-a', 't1', [agyTurnA, claudeHarnessCall, cliCommandCall, brokerCall], 'running') },
    [scopeB]: { t2: makeTurn('conv-b', 't2', [agyParentB, claudeModelCall, alreadyResolvedCall], 'running') },
  };
  const messagesByScope: Record<string, ChatMessageRecord[]> = {
    [scopeC]: [makeMessageWithCalls('conv-c', 'msg-c1', [persistedAgyC])],
  };
  const resolved = new Map<string, ResolvedSubagentStatusEntry>([
    ['tc-already-done', { toolCallId: 'tc-already-done', status: 'completed', isLikelyRunning: false }],
  ]);

  const batch = collectUnresolvedAgyBatchItems(activeTurnsByScope, resolved, messagesByScope);
  assert.deepEqual(
    batch.map((item) => item.toolCallId).sort(),
    ['tc-agy-a', 'tc-agy-b-child', 'tc-agy-c-msg'],
  );
  assert.equal(batch.find((i) => i.toolCallId === 'tc-agy-a')?.conversationId, 'conv-a');
  assert.equal(batch.find((i) => i.toolCallId === 'tc-agy-c-msg')?.messageId, 'msg-c1');

  // Once all remaining AGY calls resolve, poller collects [] (zero idle polling).
  const allResolved = new Map<string, ResolvedSubagentStatusEntry>([
    ...resolved,
    ['tc-agy-a', { toolCallId: 'tc-agy-a', status: 'completed', isLikelyRunning: false }],
    ['tc-agy-b-child', { toolCallId: 'tc-agy-b-child', status: 'failed', isLikelyRunning: false }],
    ['tc-agy-c-msg', { toolCallId: 'tc-agy-c-msg', status: 'completed', isLikelyRunning: false }],
  ]);
  assert.deepEqual(collectUnresolvedAgyBatchItems(activeTurnsByScope, allResolved, messagesByScope), []);
  assert.deepEqual(collectUnresolvedAgyBatchItems({}, new Map(), {}), []);
});

test('Suite 3.2: collectUnresolvedAgyBatchItems deduplicates by toolCallId and enforces 24-item cap', () => {
  const scope = toScopeKey('conv-cap', null);
  const calls = Array.from({ length: 30 }, (_, idx) => makeAgySubagentCall(`tc-cap-${idx + 1}`, { model: 'flash' }));
  const dupMsg = makeMessageWithCalls('conv-cap', 'msg-dup', [makeAgySubagentCall('tc-cap-1', { model: 'flash' })]);

  const batch = collectUnresolvedAgyBatchItems(
    { [scope]: { t1: makeTurn('conv-cap', 't1', calls, 'running') } },
    new Map(),
    { [scope]: [dupMsg] },
  );

  assert.equal(batch.length, 24);
  const uniqueIds = new Set(batch.map((i) => i.toolCallId));
  assert.equal(uniqueIds.size, 24);
});

// ---------------------------------------------------------------------------
// Suite 4 — Wiring & Anti-Regression Static Checks
// ---------------------------------------------------------------------------

test('Suite 4.1: Wiring & anti-regression static checks across BackgroundTasksSection, App, and 4 SSOT consumers', () => {
  const bgTasksSrc = readSrc('features/workspace-hub/BackgroundTasksSection.tsx');
  assert.equal(bgTasksSrc.includes('fetchAgySubagentStatusBatch'), false);
  assert.equal(bgTasksSrc.includes('AGY_BATCH_POLL_MS'), false);
  assert.equal(bgTasksSrc.includes('useAgyBatchStatusPolling'), false);

  const appSrc = readSrc('App.tsx');
  assert.match(appSrc, /useGlobalRunningTasksSync\(\)/);

  const hubSrc = readSrc('features/workspace-hub/WorkspaceHubPane.tsx');
  assert.match(hubSrc, /runningTasksSelector/);
  assert.match(hubSrc, /selectReconciledConversationTasks/);

  const orbSrc = readSrc('features/chat/LiveRunningTasksIndicator.tsx');
  assert.match(orbSrc, /runningTasksSelector/);
  assert.match(orbSrc, /selectLiveRunningTasks/);

  const headerSrc = readSrc('features/chat/ConversationHeaderBar.tsx');
  assert.match(headerSrc, /runningTasksSelector/);
  assert.match(headerSrc, /selectConversationRunningCount/);

  const crumbsSrc = readSrc('features/chat/ConversationRouteBreadcrumbs.tsx');
  assert.match(crumbsSrc, /runningTasksSelector/);
  assert.match(crumbsSrc, /reconcileSubagentRouteOptions/);
  assert.match(crumbsSrc, /isSubagentPaneResolvedTerminal/);
});
