/**
 * Purpose: Deterministic Node >= 22.18 unit tests for T2 cascading subagent columns, store stack semantics, and Col 1 project grouping.
 * Context: Tests store actions, resolveLiveOrPersistedSubagent (live & persisted Depth 1/Depth 2+), and groupConversationsByProject.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui run test`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/daemonStore.ts, ../src/features/sidebar/sidebarProjectGroups.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDaemonStore, resolveLiveOrPersistedSubagent } from '../src/store/daemonStore.ts';
import { countNestedSubagents, childToolCallToNormalized } from '../src/store/subagentPaneSelectors.ts';
import { extractProjectBasename, groupConversationsByProject } from '../src/features/sidebar/sidebarProjectGroups.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type HistoricalToolCall,
  type SubagentChildToolCall,
  type SubagentPaneEntry,
} from '../src/types/index.ts';

function makeConv(id: string, cwd: string, updatedAt: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'mentioned',
    cwd,
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-04T09:00:00Z',
    updatedAt,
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
    createConversation: async () => convs[0] ?? makeConv('c1', '/repo', '2026-12-04T10:00:00Z'),
    getConversation: async (id) => ({
      ...(convs.find((c) => c.id === id) ?? makeConv(id, '/repo', '2026-12-04T10:00:00Z')),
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
    modelLabel: 'claude-sonnet-4-5',
  };
}

test('openSubagentPane truncates deeper panes, closeSubagentPaneFromDepth trims tail, and width clamps cleanly', async () => {
  const store = createDaemonStore({
    createClient: () => createStubClient([
      makeConv('c1', '/repo/app', '2026-12-04T10:00:00Z'),
      makeConv('c2', '/repo/app', '2026-12-04T10:05:00Z'),
    ]),
  });

  store.openSubagentPane(makePane(1, 'root-1'));
  store.openSubagentPane(makePane(2, 'child-1'));
  store.openSubagentPane({ ...makePane(3, 'grand-1'), pathToolCallIds: ['root-1', 'child-1', 'grand-1'] });
  assert.equal(store.getState().openSubagentPanes.length, 3);

  // Opening a sibling at Depth 2 replaces Depth 2 and drops Depth 3
  store.openSubagentPane(makePane(2, 'child-2'));
  assert.deepEqual(
    store.getState().openSubagentPanes.map((p) => [p.depth, p.pathToolCallIds.at(-1)]),
    [[1, 'root-1'], [2, 'child-2']],
  );

  // Opening a sibling at Depth 1 replaces the whole chain
  store.openSubagentPane(makePane(1, 'root-2'));
  assert.deepEqual(
    store.getState().openSubagentPanes.map((p) => p.paneId),
    ['c1:msg-1:root-2'],
  );

  store.openSubagentPane(makePane(2, 'child-3'));
  store.closeSubagentPaneFromDepth(2);
  assert.equal(store.getState().openSubagentPanes.length, 1);

  store.setSubagentPaneWidth(200);
  assert.equal(store.getState().subagentPaneWidth, 340);
  store.setSubagentPaneWidth(999);
  assert.equal(store.getState().subagentPaneWidth, 600);

  // Switching conversation auto-clears open panes
  await store.selectConversation('c2');
  assert.equal(store.getState().openSubagentPanes.length, 0);

  // Pre-scoped new collaboration home sets defaultCwd in-memory and clears panes
  store.openSubagentPane(makePane(1, 'root-x', 'c2'));
  store.openNewCollaborationHome('/workspace/project-z');
  assert.equal(store.getState().openSubagentPanes.length, 0);
  assert.equal(store.getState().settings.defaultCwd, '/workspace/project-z');
});

test('resolveLiveOrPersistedSubagent resolves live and persisted nested Depth 1 & Depth 2+ subagents', () => {
  const store = createDaemonStore({ createClient: () => createStubClient() });
  const nestedL2: SubagentChildToolCall = {
    toolCallId: 'tc-l2',
    canonicalName: 'invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: { Role: 'verifier' },
    status: 'completed',
    subagent: {
      subagentType: 'verifier',
      description: 'Verify build',
      model: 'gemini-3-flash',
      status: 'completed',
      thinking: 'All checks look solid',
      finalOutput: 'PASS',
      toolCalls: [
        {
          toolCallId: 'tc-l3-cmd',
          canonicalName: 'run_command',
          kind: 'native',
          toolName: 'run_command',
          arguments: { CommandLine: 'npm test' },
          status: 'completed',
          output: 'ok',
        },
      ],
    },
  };

  const rootCall: HistoricalToolCall = {
    toolCallId: 'tc-l1',
    canonicalName: 'invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: { Role: 'implementer' },
    status: 'running',
    subagent: {
      subagentType: 'implementer',
      description: 'Implement feature',
      model: 'claude-sonnet-4-5',
      status: 'running',
      thinking: 'Editing files',
      toolCalls: [nestedL2],
    },
  };

  const scopeKey = toScopeKey('c1', null);
  const liveTurn: ActivePartnerTurn = {
    conversationId: 'c1',
    threadId: null,
    partnerId: 'alpha',
    daemonSessionId: 'ds-1',
    turnId: 'turn-1',
    status: 'running',
    startedAt: '2026-12-04T10:00:00Z',
    updatedAt: '2026-12-04T10:01:00Z',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: { 'tc-l1': rootCall },
    toolCallOrder: ['tc-l1'],
  };

  const persistedMsg: ChatMessageRecord = {
    rowId: 1,
    id: 'msg-hist',
    streamSeq: 1,
    conversationId: 'c1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'Done.',
    mentions: [],
    createdAt: '2026-12-04T10:02:00Z',
    meta: {
      trajectory: {
        thinking: 'Done thinking',
        toolCalls: [{ ...rootCall, status: 'completed', subagent: { ...rootCall.subagent!, status: 'completed' } }],
      },
    },
  };

  const baseState = store.getState();
  const stateWithLiveAndHist = {
    ...baseState,
    activeTurnsByScope: { [scopeKey]: { alpha: liveTurn } },
    messagesByScope: { [scopeKey]: [persistedMsg] },
  };

  // Live Depth 1
  const resL1Live = resolveLiveOrPersistedSubagent(stateWithLiveAndHist, {
    paneId: 'p1',
    conversationId: 'c1',
    threadId: null,
    turnId: 'turn-1',
    rootToolCallId: 'tc-l1',
    pathToolCallIds: ['tc-l1'],
    depth: 1,
    roleLabel: 'implementer',
  });
  assert.equal(resL1Live.isLive, true);
  assert.equal(resL1Live.subagent?.subagentType, 'implementer');
  assert.equal(countNestedSubagents(resL1Live.subagent), 1);

  // Live Depth 2
  const resL2Live = resolveLiveOrPersistedSubagent(stateWithLiveAndHist, {
    paneId: 'p2',
    conversationId: 'c1',
    threadId: null,
    turnId: 'turn-1',
    rootToolCallId: 'tc-l1',
    pathToolCallIds: ['tc-l1', 'tc-l2'],
    depth: 2,
    roleLabel: 'verifier',
  });
  assert.equal(resL2Live.isLive, true);
  assert.equal(resL2Live.subagent?.finalOutput, 'PASS');
  const firstChild = resL2Live.subagent?.toolCalls?.[0];
  assert.ok(firstChild);
  assert.equal(childToolCallToNormalized(firstChild).toolName, 'run_command');

  // Persisted Depth 2
  const resL2Hist = resolveLiveOrPersistedSubagent(stateWithLiveAndHist, {
    paneId: 'p2-hist',
    conversationId: 'c1',
    threadId: null,
    messageId: 'msg-hist',
    rootToolCallId: 'tc-l1',
    pathToolCallIds: ['tc-l1', 'tc-l2'],
    depth: 2,
    roleLabel: 'verifier',
  });
  assert.equal(resL2Hist.isLive, false);
  assert.equal(resL2Hist.subagent?.model, 'gemini-3-flash');
});

test('groupConversationsByProject normalizes cwd, extracts basenames, and sorts by latest activity', () => {
  assert.equal(extractProjectBasename('/Users/dev/multiagent-orchestration/'), 'multiagent-orchestration');
  assert.equal(extractProjectBasename(''), '默认工作区');
  assert.equal(extractProjectBasename('.'), '默认工作区');

  const convs: ConversationRecord[] = [
    makeConv('c1', '/repo/alpha/', '2026-12-04T09:00:00Z'),
    makeConv('c2', '/repo/beta', '2026-12-04T11:00:00Z'),
    makeConv('c3', '/repo/alpha', '2026-12-04T12:00:00Z'),
    makeConv('c4', '', '2026-12-04T08:00:00Z'),
  ];

  const groups = groupConversationsByProject(convs);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].projectLabel, 'alpha');
  assert.deepEqual(groups[0].conversations.map((c) => c.id), ['c3', 'c1']);
  assert.equal(groups[1].projectLabel, 'beta');
  assert.equal(groups[2].projectLabel, '默认工作区');
});
