/**
 * Purpose: Deterministic Node >= 22.18 unit tests for Workspace Hub backgroundTasksModel, workspaceHubStore, fileViewerModel, and fileViewerStore.
 * Context: Verifies live/persisted task aggregation, recursive subagent pane entries, search filtering, store invariants, and file viewer models.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/workspace-hub-and-file-viewer.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/workspace-hub/{backgroundTasksModel,workspaceHubStore}.ts, ../src/features/file-viewer/{fileViewerModel,fileViewerStore}.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectConversationBackgroundTasks,
  countRunningBackgroundTasks,
  filterBackgroundTasks,
} from '../src/features/workspace-hub/backgroundTasksModel.ts';
import {
  WORKSPACE_HUB_WIDTH_DEFAULT,
  WORKSPACE_HUB_WIDTH_MAX,
  WORKSPACE_HUB_WIDTH_MIN,
  closeRightSidebarTab,
  closeWorkspaceHub,
  getWorkspaceHubState,
  openRightSidebarTab,
  openWorkspaceHub,
  resetWorkspaceHubState,
  setActiveRightSidebarTab,
  setRightSidebarMaximized,
  setWorkspaceHubSearchQuery,
  setWorkspaceHubWidth,
  toggleRightSidebarMaximized,
  toggleRightSidebarPanel,
  toggleWorkspaceHub,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import {
  extractEditedPathsFromTurn,
  extractToolCallFileTarget,
  findLineMatches,
  formatFileSize,
  parseCsvRows,
  parseFileReference,
} from '../src/features/file-viewer/fileViewerModel.ts';
import {
  closeFileViewer,
  getFileViewerState,
  markFileChangedIfOpen,
  openFileViewer,
  refreshFileViewer,
  resetFileViewerState,
} from '../src/features/file-viewer/fileViewerStore.ts';
import type { ActivePartnerTurn, ChatMessageRecord, TaskHandoffRecord } from '../src/types/index.ts';

function createLiveTurn(): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds-1',
    turnId: 'turn-live-1',
    partnerId: 'alpha',
    conversationId: 'conv-1',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCallOrder: ['cmd-run-1', 'sub-root-1', 'cmd-manage-1'],
    toolCalls: {
      'cmd-run-1': {
        toolCallId: 'cmd-run-1',
        canonicalName: 'run_command',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'npm test', Description: 'Run unit tests' },
        status: 'running',
      },
      'sub-root-1': {
        toolCallId: 'sub-root-1',
        canonicalName: 'invoke_subagent',
        kind: 'native',
        toolName: 'invoke_subagent',
        arguments: { Role: 'researcher', Model: 'flash', Prompt: 'Inspect workspace architecture' },
        status: 'running',
        subagent: {
          subagentType: 'researcher',
          model: 'flash',
          status: 'running',
          startedAt: '2026-12-04T10:02:00.000Z',
          toolCalls: [
            {
              toolCallId: 'sub-child-2',
              canonicalName: 'invoke_subagent',
              kind: 'native',
              toolName: 'invoke_subagent',
              arguments: { Role: 'verifier', Prompt: 'Check nested schema' },
              status: 'running',
              subagent: {
                subagentType: 'verifier',
                model: 'pro',
                status: 'running',
                startedAt: '2026-12-04T10:03:00.000Z',
                toolCalls: [
                  {
                    toolCallId: 'cmd-nested-3',
                    canonicalName: 'bash',
                    kind: 'native',
                    toolName: 'bash',
                    arguments: { command: 'node --version' },
                    status: 'completed',
                    output: 'v22.18.0',
                  },
                ],
              },
            },
          ],
        },
      },
      'cmd-manage-1': {
        toolCallId: 'cmd-manage-1',
        canonicalName: 'manage_task',
        kind: 'native',
        toolName: 'manage_task',
        arguments: { TaskName: 'background-lint' },
        status: 'completed',
        output: 'ok',
      },
    },
    startedAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:03:05.000Z',
  };
}

function createPersistedMessages(): ChatMessageRecord[] {
  return [
    {
      rowId: 10,
      id: 'msg-hist-1',
      streamSeq: 10,
      conversationId: 'conv-1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'alpha',
      content: 'Done',
      mentions: [],
      createdAt: '2026-12-04T09:50:00.000Z',
      meta: {
        trajectory: {
          startedAt: '2026-12-04T09:49:00.000Z',
          completedAt: '2026-12-04T09:50:00.000Z',
          toolCalls: [
            {
              toolCallId: 'cmd-run-1',
              canonicalName: 'run_command',
              kind: 'native',
              toolName: 'run_command',
              arguments: { CommandLine: 'stale duplicate' },
              status: 'completed',
            },
            {
              toolCallId: 'sub-hist-1',
              canonicalName: 'invoke_subagent',
              kind: 'native',
              toolName: 'invoke_subagent',
              arguments: { Role: 'implementer', Prompt: 'Old persisted subagent' },
              status: 'completed',
              subagent: {
                subagentType: 'implementer',
                status: 'completed',
                startedAt: '2026-12-04T09:49:00.000Z',
                completedAt: '2026-12-04T09:49:40.000Z',
              },
            },
            {
              toolCallId: 'cmd-hist-fail',
              canonicalName: 'bash',
              kind: 'native',
              toolName: 'bash',
              arguments: { command: 'exit 1' },
              status: 'failed',
              output: 'Command failed with exit code 1',
            },
          ],
        },
      },
    },
  ];
}

function createHandoffs(): TaskHandoffRecord[] {
  return [
    {
      handoffId: 'ho-queued',
      conversationId: 'conv-1',
      threadId: null,
      fromPartnerId: 'alpha',
      toPartnerId: 'beta',
      objective: 'Review deployment manifest',
      deliveryMode: 'queue',
      status: 'queued',
      createdAt: '2026-12-04T10:04:00.000Z',
      updatedAt: '2026-12-04T10:04:00.000Z',
    },
    {
      handoffId: 'ho-done',
      conversationId: 'conv-1',
      threadId: null,
      fromPartnerId: 'alpha',
      toPartnerId: 'gamma',
      objective: 'Audit security flags',
      deliveryMode: 'steer',
      status: 'completed',
      resultSummary: 'All flags verified',
      createdAt: '2026-12-04T09:55:00.000Z',
      updatedAt: '2026-12-04T09:56:00.000Z',
    },
  ];
}

test('collectConversationBackgroundTasks extracts live/persisted/handoff tasks, deduplicates by toolCallId, and sorts correctly', () => {
  const summary = collectConversationBackgroundTasks({
    conversationId: 'conv-1',
    threadId: null,
    activeTurns: { 'turn-live-1': createLiveTurn() },
    messages: createPersistedMessages(),
    handoffs: createHandoffs(),
  });

  // Running: sub-child-2 (10:03) -> sub-root-1 (10:02) -> cmd-run-1 (10:00) -> ho-queued (10:04)
  assert.equal(summary.runningCount, 4);
  assert.equal(countRunningBackgroundTasks(summary), 4);
  assert.deepEqual(
    summary.running.map((t) => t.id),
    ['sub-child-2', 'sub-root-1', 'cmd-run-1', 'handoff:ho-queued'],
  );

  // Nested subagent builds full lineage SubagentPaneEntry for Col 3/4 launch
  const nestedSub = summary.running[0];
  assert.equal(nestedSub.depth, 2);
  assert.equal(nestedSub.subagentPaneEntry?.rootToolCallId, 'sub-root-1');
  assert.deepEqual(nestedSub.subagentPaneEntry?.pathToolCallIds, ['sub-root-1', 'sub-child-2']);
  assert.equal(nestedSub.subagentPaneEntry?.depth, 2);

  // Deduplication: cmd-run-1 appears only once (from live turn, not persisted duplicate)
  const allIds = [...summary.running, ...summary.finished].map((t) => t.id);
  assert.equal(allIds.filter((id) => id === 'cmd-run-1').length, 1);

  // Finished: most recent first (cmd-manage-1 & cmd-nested-3 at 10:03:05, ho-done at 09:56, msg-hist-1 at 09:50/09:49:40)
  assert.equal(summary.finished.length, 5);
  assert.equal(summary.totalCount, 9);
  assert.equal(summary.finished[summary.finished.length - 1]?.id, 'sub-hist-1');
});

test('filterBackgroundTasks performs multi-term case-insensitive filtering across fields', () => {
  const summary = collectConversationBackgroundTasks({
    conversationId: 'conv-1',
    threadId: null,
    activeTurns: { 'turn-live-1': createLiveTurn() },
    messages: createPersistedMessages(),
    handoffs: createHandoffs(),
  });

  const filtered = filterBackgroundTasks(summary, 'VERIFIER pro');
  assert.equal(filtered.running.length, 1);
  assert.equal(filtered.running[0]?.id, 'sub-child-2');
  assert.equal(filtered.finished.length, 0);

  const failedOnly = filterBackgroundTasks(summary, 'failed exit');
  assert.equal(failedOnly.finished.length, 1);
  assert.equal(failedOnly.finished[0]?.id, 'cmd-hist-fail');
});

test('workspaceHubStore handles unified right-sidebar tabs, maximize, toggle, searchQuery, and width clamping (360..680)', () => {
  resetWorkspaceHubState();
  assert.deepEqual(getWorkspaceHubState(), {
    open: false,
    width: WORKSPACE_HUB_WIDTH_DEFAULT,
    focusMode: 'all',
    searchQuery: '',
    openTabs: [],
    activeTab: null,
    maximized: false,
  });
  assert.equal(WORKSPACE_HUB_WIDTH_DEFAULT, 440);
  assert.equal(WORKSPACE_HUB_WIDTH_MAX, 680);

  // Toggle bare PanelRight opens 0-tab empty state
  toggleRightSidebarPanel();
  assert.equal(getWorkspaceHubState().open, true);
  assert.deepEqual(getWorkspaceHubState().openTabs, []);
  assert.equal(getWorkspaceHubState().activeTab, null);

  // Open & switch tabs
  openRightSidebarTab('files');
  openRightSidebarTab('blackboard');
  openRightSidebarTab('thread');
  assert.deepEqual(getWorkspaceHubState().openTabs, ['files', 'blackboard', 'thread']);
  assert.equal(getWorkspaceHubState().activeTab, 'thread');

  setActiveRightSidebarTab('files');
  assert.equal(getWorkspaceHubState().activeTab, 'files');

  // Closing active tab selects adjacent tab; closing all returns to 0-tab empty state while keeping panel open
  closeRightSidebarTab('files');
  assert.deepEqual(getWorkspaceHubState().openTabs, ['blackboard', 'thread']);
  assert.equal(getWorkspaceHubState().activeTab, 'blackboard');

  closeRightSidebarTab('blackboard');
  closeRightSidebarTab('thread');
  assert.equal(getWorkspaceHubState().open, true);
  assert.deepEqual(getWorkspaceHubState().openTabs, []);
  assert.equal(getWorkspaceHubState().activeTab, null);

  // Maximize & close resets maximize
  setRightSidebarMaximized(true);
  assert.equal(getWorkspaceHubState().maximized, true);
  toggleRightSidebarMaximized();
  assert.equal(getWorkspaceHubState().maximized, false);
  setRightSidebarMaximized(true);
  closeWorkspaceHub();
  assert.equal(getWorkspaceHubState().open, false);
  assert.equal(getWorkspaceHubState().maximized, false);

  // Backward-compatible focusMode helpers
  openWorkspaceHub('files');
  assert.equal(getWorkspaceHubState().open, true);
  assert.equal(getWorkspaceHubState().focusMode, 'files');
  assert.equal(getWorkspaceHubState().activeTab, 'files');

  toggleWorkspaceHub('all');
  assert.equal(getWorkspaceHubState().open, true);
  assert.equal(getWorkspaceHubState().focusMode, 'all');

  toggleWorkspaceHub('all');
  assert.equal(getWorkspaceHubState().open, false);

  setWorkspaceHubWidth(200);
  assert.equal(getWorkspaceHubState().width, WORKSPACE_HUB_WIDTH_MIN);
  setWorkspaceHubWidth(900);
  assert.equal(getWorkspaceHubState().width, WORKSPACE_HUB_WIDTH_MAX);
  setWorkspaceHubWidth(Number.NaN);
  assert.equal(getWorkspaceHubState().width, WORKSPACE_HUB_WIDTH_DEFAULT);

  setWorkspaceHubSearchQuery('App.tsx');
  assert.equal(getWorkspaceHubState().searchQuery, 'App.tsx');

  resetWorkspaceHubState();
});

test('fileViewerModel parses local references, extracts tool targets/edits, parses CSV, finds matches, and formats sizes', () => {
  assert.deepEqual(parseFileReference('file:///repo/src/App.tsx#L42'), { filePath: '/repo/src/App.tsx', line: 42 });
  assert.deepEqual(parseFileReference('src/index.ts:18:4'), { filePath: 'src/index.ts', line: 18 });
  assert.deepEqual(parseFileReference('~/notes/todo.md'), { filePath: '~/notes/todo.md' });
  assert.equal(parseFileReference('https://example.com/file.ts'), null);

  assert.deepEqual(
    extractToolCallFileTarget({
      toolCallId: 'tc-read-1',
      canonicalName: 'read_file',
      kind: 'native',
      toolName: 'read_file',
      arguments: { TargetFile: 'packages/web-ui/src/App.tsx', StartLine: 12 },
      status: 'completed',
    }),
    { filePath: 'packages/web-ui/src/App.tsx', line: 12 },
  );

  const edited = extractEditedPathsFromTurn({
    daemonSessionId: 'ds-2',
    turnId: 't-2',
    partnerId: 'alpha',
    conversationId: 'c-2',
    threadId: null,
    status: 'completed',
    textBuffer: '',
    thinkingBuffer: '',
    toolCallOrder: ['e1', 'r1', 'e2'],
    toolCalls: {
      e1: {
        toolCallId: 'e1',
        canonicalName: 'edit_file',
        kind: 'native',
        toolName: 'edit_file',
        arguments: { file_path: 'src/a.ts' },
        status: 'completed',
      },
      r1: {
        toolCallId: 'r1',
        canonicalName: 'read_file',
        kind: 'native',
        toolName: 'read_file',
        arguments: { path: 'src/b.ts' },
        status: 'completed',
      },
      e2: {
        toolCallId: 'e2',
        canonicalName: 'write_file',
        kind: 'native',
        toolName: 'write_file',
        arguments: { path: 'src/c.ts' },
        status: 'running',
      },
    },
    startedAt: '2026-12-04T10:00:00Z',
    updatedAt: '2026-12-04T10:01:00Z',
  });
  assert.deepEqual(edited, ['src/a.ts']);

  assert.deepEqual(parseCsvRows('name,note\n"Alice, A","Say ""hi"""\nBob,ok'), [
    ['name', 'note'],
    ['Alice, A', 'Say "hi"'],
    ['Bob', 'ok'],
  ]);
  assert.deepEqual(findLineMatches(['alpha', 'Beta line', 'gamma beta'], 'BETA'), [2, 3]);
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
});

test('fileViewerStore manages open, relative/absolute path change notifications, refresh, and close', () => {
  resetFileViewerState();
  assert.equal(getFileViewerState().open, false);

  openFileViewer({ filePath: 'src/App.tsx', cwd: '/repo/app', initialLine: 25, conversationId: 'conv-1' });
  const opened = getFileViewerState();
  assert.equal(opened.open, true);
  assert.equal(opened.filePath, 'src/App.tsx');
  assert.equal(opened.initialLine, 25);
  assert.equal(opened.fileChangedNotice, false);

  markFileChangedIfOpen(['/repo/app/src/Other.tsx'], '/repo/app');
  assert.equal(getFileViewerState().fileChangedNotice, false);

  markFileChangedIfOpen(['/repo/app/src/App.tsx'], '/repo/app');
  assert.equal(getFileViewerState().fileChangedNotice, true);

  const prevNonce = getFileViewerState().refreshNonce;
  refreshFileViewer();
  assert.equal(getFileViewerState().refreshNonce, prevNonce + 1);
  assert.equal(getFileViewerState().fileChangedNotice, false);

  closeFileViewer();
  assert.equal(getFileViewerState().open, false);
  resetFileViewerState();
});
