/**
 * Purpose: Deterministic unit tests for Track T9 Lane 2: L3 route retention, visibility, and ranked L2 quick switcher.
 * Context: Tests pure subagentRouteModel ranking/visibility and daemonStoreSubagent + subagentRouteStore integration.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/subagent-route-switcher.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/subagentRouteModel.ts, ../src/store/subagentRouteStore.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import {
  collectConversationSubagentOptions,
  formatRelativeUpdateTime,
  isSubagentOptionSelected,
  isSubagentRouteVisible,
  resolveConversationBreadcrumbRoute,
} from '../src/store/subagentRouteModel.ts';
import { subagentRouteStore } from '../src/store/subagentRouteStore.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConversationRecord,
  ManagedHarnessRunRecord,
  SubagentPaneEntry,
} from '../src/types/index.ts';

function makeConv(id: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'mentioned',
    cwd: '/repo/app',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-05T09:00:00Z',
    updatedAt: '2026-12-05T10:00:00Z',
  };
}

function createStubClient(convs: ConversationRecord[] = []): DaemonApiClient {
  const unimpl = async () => {
    throw new Error('not implemented');
  };
  return {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: () => 'http://127.0.0.1:4310/api/events',
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    listPartners: async () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => convs,
    createConversation: async () => convs[0] ?? makeConv('c1'),
    getConversation: async (id) => ({
      ...(convs.find((c) => c.id === id) ?? makeConv(id)),
      threads: [],
      handoffs: [],
      pendingPermissions: [],
    }),
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: async () => ({ outcome: 'injected' }),
    abortSession: async () => ({ aborted: true }),
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: async () => ({ deleted: true }),
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
  };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord> & { runId: string }): ManagedHarnessRunRecord {
  return {
    parentConversationId: 'c1',
    parentThreadId: null,
    parentPartnerId: 'alpha',
    daemonSessionId: `ds-${overrides.runId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lo-worker',
    title: `Task ${overrides.runId}`,
    cwd: '/repo/app',
    resolvedModel: 'claude-sonnet-4-5',
    modelSource: 'explicit',
    effortLevel: 'medium',
    permissionMode: 'default',
    status: 'completed',
    brokerManaged: true,
    prompt: 'Do work',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-05T10:00:00Z',
    updatedAt: '2026-12-05T10:01:00Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

function makePane(depth: number, id: string, convId = 'c1'): SubagentPaneEntry {
  return {
    paneId: `${convId}:msg-1:${id}`,
    conversationId: convId,
    threadId: null,
    messageId: 'msg-1',
    rootToolCallId: 'root-1',
    pathToolCallIds: depth === 1 ? [id] : ['root-1', id],
    depth,
    roleLabel: `role-${id}`,
  };
}

test('collectConversationSubagentOptions ranks running/pending > failed/aborted > completed and breaks ties by updatedAt desc', () => {
  const managedRuns: ManagedHarnessRunRecord[] = [
    makeManagedRun({
      runId: 'run-completed-newer',
      role: 'completed-new',
      status: 'completed',
      startedAt: '2026-12-05T10:00:00Z',
      completedAt: '2026-12-05T10:09:00Z',
      updatedAt: '2026-12-05T10:09:00Z',
    }),
    makeManagedRun({
      runId: 'run-aborted-mid',
      role: 'aborted-mid',
      status: 'aborted',
      startedAt: '2026-12-05T10:01:00Z',
      updatedAt: '2026-12-05T10:04:00Z',
    }),
    makeManagedRun({
      runId: 'run-running-older',
      role: 'running-old',
      status: 'running',
      startedAt: '2026-12-05T10:02:00Z',
      updatedAt: '2026-12-05T10:03:00Z',
    }),
    makeManagedRun({
      runId: 'run-running-newer',
      role: 'running-new',
      status: 'running',
      startedAt: '2026-12-05T10:02:00Z',
      updatedAt: '2026-12-05T10:08:00Z',
    }),
  ];

  const messages: ChatMessageRecord[] = [
    {
      rowId: 1,
      id: 'msg-1',
      streamSeq: 1,
      conversationId: 'c1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'alpha',
      content: 'Done',
      mentions: [],
      createdAt: '2026-12-05T10:10:00Z',
      meta: {
        trajectory: {
          toolCalls: [
            // Deduplicated against managedRunId 'run-completed-newer'
            {
              toolCallId: 'tc-dup-managed',
              canonicalName: 'spawn_harness',
              kind: 'native',
              toolName: 'spawn_harness',
              arguments: { role: 'completed-new' },
              status: 'completed',
              output: { runId: 'run-completed-newer' },
            },
            // Failed toolCall newer than aborted managed run
            {
              toolCallId: 'tc-failed-newer',
              canonicalName: 'invoke_subagent',
              kind: 'native',
              toolName: 'invoke_subagent',
              arguments: { Role: 'failed-new' },
              status: 'failed',
              subagent: {
                subagentType: 'failed-new',
                status: 'failed',
                startedAt: '2026-12-05T10:05:00Z',
                completedAt: '2026-12-05T10:07:00Z',
              },
            },
            // Completed toolCall older than run-completed-newer (falls back to startedAt + durationMs)
            {
              toolCallId: 'tc-completed-older',
              canonicalName: 'invoke_subagent',
              kind: 'native',
              toolName: 'invoke_subagent',
              arguments: { Role: 'completed-old' },
              status: 'completed',
              subagent: {
                subagentType: 'completed-old',
                status: 'completed',
                startedAt: '2026-12-05T10:00:00Z',
                durationMs: 60000,
              },
            },
          ],
        },
      },
    },
  ];

  const activeTurns: Record<string, ActivePartnerTurn> = {
    alpha: {
      daemonSessionId: 'ds-alpha',
      turnId: 'turn-1',
      partnerId: 'alpha',
      conversationId: 'c1',
      threadId: null,
      status: 'running',
      textBuffer: '',
      thinkingBuffer: '',
      startedAt: '2026-12-05T10:04:00Z',
      updatedAt: '2026-12-05T10:05:00Z',
      toolCallOrder: ['tc-pending'],
      toolCalls: {
        'tc-pending': {
          toolCallId: 'tc-pending',
          canonicalName: 'invoke_subagent',
          kind: 'native',
          toolName: 'invoke_subagent',
          arguments: { Role: 'pending-mid' },
          status: 'pending',
          subagent: {
            subagentType: 'pending-mid',
            status: 'pending',
            startedAt: '2026-12-05T10:04:00Z',
          },
        },
      },
    },
  };

  const options = collectConversationSubagentOptions({
    conversationId: 'c1',
    threadId: null,
    activeTurns,
    messages,
    managedRuns,
  });

  assert.deepEqual(
    options.map((o) => o.roleLabel),
    ['running-new', 'pending-mid', 'running-old', 'failed-new', 'aborted-mid', 'completed-new', 'completed-old'],
  );
  assert.equal(options[0]?.brokerManaged, true);
  assert.equal(options.some((o) => o.paneEntry.rootToolCallId === 'tc-dup-managed'), false);
});

test('resolveConversationBreadcrumbRoute selects top-ranked default shortcut without hijacking main chat', () => {
  const managedRuns = [
    makeManagedRun({ runId: 'r1', role: 'lo-scout', status: 'completed', updatedAt: '2026-12-05T10:01:00Z' }),
    makeManagedRun({ runId: 'r2', role: 'lo-worker', status: 'running', updatedAt: '2026-12-05T10:02:00Z' }),
  ];
  const rankedOptions = collectConversationSubagentOptions({ conversationId: 'c1', managedRuns });

  const resolved = resolveConversationBreadcrumbRoute({
    conversationId: 'c1',
    openSubagentPanes: [],
    routeState: { visibleByConv: {}, rememberedPanesByConv: {} },
    rankedOptions,
  });

  assert.equal(resolved.isL3Active, false);
  assert.equal(resolved.activePanes.length, 0);
  assert.equal(resolved.isAutoDefaultRemembered, true);
  assert.equal(resolved.rememberedPanes[0]?.roleLabel, 'lo-worker');
  assert.equal(resolved.rememberedPanes[0]?.managedRunId, 'r2');
});

test('daemonStoreSubagent + subagentRouteStore retain L3 stack on L2 return and across conversation switches', async () => {
  subagentRouteStore.reset();
  const store = createDaemonStore({
    createClient: () => createStubClient([makeConv('c1'), makeConv('c2')]),
  });

  await store.selectConversation('c1');
  const pane1 = makePane(1, 'root-1', 'c1');
  const pane2 = makePane(2, 'child-1', 'c1');
  store.openSubagentPane(pane1);
  store.openSubagentPane(pane2);

  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), true);
  assert.equal(subagentRouteStore.getState().rememberedPanesByConv.c1?.length, 2);

  // Step back from depth 2 -> depth 1 stays in L3
  store.closeSubagentPaneFromDepth(2);
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), true);
  assert.equal(store.getState().openSubagentPanes.length, 1);

  // Re-open depth 2, then click Level-2 (clearSubagentPanes) -> returns to L2 main chat while retaining [pane1, pane2]
  store.openSubagentPane(pane2);
  store.clearSubagentPanes();
  assert.equal(store.getState().openSubagentPanes.length, 0);
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), false);

  const parkedRoute = resolveConversationBreadcrumbRoute({
    conversationId: 'c1',
    openSubagentPanes: store.getState().openSubagentPanes,
    routeState: subagentRouteStore.getState(),
    rankedOptions: [],
  });
  assert.equal(parkedRoute.isL3Active, false);
  assert.equal(parkedRoute.isAutoDefaultRemembered, false);
  assert.deepEqual(parkedRoute.rememberedPanes.map((p) => p.paneId), [pane1.paneId, pane2.paneId]);

  // Clicking back at depth 1 also parks without wiping remembered stack
  store.openSubagentPane(pane1);
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), true);
  store.closeSubagentPaneFromDepth(1);
  assert.equal(store.getState().openSubagentPanes.length, 0);
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), false);
  assert.equal(subagentRouteStore.getState().rememberedPanesByConv.c1?.[0]?.paneId, pane1.paneId);

  // Switching to c2 and back to c1 restores c1's remembered trail without hijacking main chat
  store.openSubagentPane(pane1);
  await store.selectConversation('c2');
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c2'), false);
  await store.selectConversation('c1');
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), false);
  const restoredOnSwitch = resolveConversationBreadcrumbRoute({
    conversationId: 'c1',
    openSubagentPanes: store.getState().openSubagentPanes,
    routeState: subagentRouteStore.getState(),
    rankedOptions: [],
  });
  assert.equal(restoredOnSwitch.isL3Active, false);
  assert.equal(restoredOnSwitch.rememberedPanes[0]?.paneId, pane1.paneId);

  // One-click re-entry reactivates L3
  for (const p of restoredOnSwitch.rememberedPanes) store.openSubagentPane(p);
  assert.equal(isSubagentRouteVisible(store.getState().openSubagentPanes, subagentRouteStore.getState(), 'c1'), true);
  subagentRouteStore.reset();
});

test('isSubagentOptionSelected and formatRelativeUpdateTime behave deterministically', () => {
  const managed = makeManagedRun({ runId: 'run-x' });
  const [opt] = collectConversationSubagentOptions({ conversationId: 'c1', managedRuns: [managed] });
  assert.ok(opt);
  assert.equal(isSubagentOptionSelected(opt, opt.paneEntry), true);
  assert.equal(isSubagentOptionSelected(opt, makePane(1, 'other', 'c1')), false);

  const now = Date.parse('2026-12-05T10:10:00Z');
  assert.equal(formatRelativeUpdateTime(now - 5_000, now), '刚刚');
  assert.equal(formatRelativeUpdateTime(now - 35_000, now), '35秒前');
  assert.equal(formatRelativeUpdateTime(now - 5 * 60_000, now), '5分钟前');
  assert.equal(formatRelativeUpdateTime(now - 2 * 3600_000, now), '2小时前');
  assert.equal(formatRelativeUpdateTime(now - 2 * 86400_000, now), '2天前');
});
