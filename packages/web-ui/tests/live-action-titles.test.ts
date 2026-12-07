/**
 * Purpose: Unit tests for Track T11 Pillar A Claude Code-style live dynamic action titles and running-to-settled transitions.
 * Context: Verifies resolveLiveActionTitle, summarizeExecutionChain, collectConversationBackgroundTasks, and collectLiveRunningTasks.
 * Exports/Usage: Executed via `node --test tests/live-action-titles.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/chat/*, ../src/features/workspace-hub/*.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveLiveActionTitle,
  summarizeExecutionChain,
} from '../src/features/chat/trajectoryModel.ts';
import { collectLiveRunningTasks } from '../src/features/chat/liveRunningTasksModel.ts';
import { collectConversationBackgroundTasks } from '../src/features/workspace-hub/backgroundTasksModel.ts';
import type {
  ActivePartnerTurn,
  HistoricalToolCall,
  ManagedHarnessRunRecord,
  NormalizedToolCall,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function makeCall(overrides: Partial<HistoricalToolCall>): HistoricalToolCall {
  return {
    toolCallId: 'tc-1',
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: {},
    status: 'running',
    ...overrides,
  };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'mh-live-1',
    parentConversationId: 'conv-t11',
    parentThreadId: null,
    parentPartnerId: 'lead',
    daemonSessionId: 'ds-1',
    externalSessionId: 'ext-1',
    harness: 'claude-code',
    role: 'lo-worker',
    title: 'Implement T11 Pillar A',
    cwd: '/repo',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'partner-passive',
    effortLevel: 'medium',
    permissionMode: 'bypass',
    status: 'running',
    brokerManaged: true,
    prompt: 'Implement live action titles',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 1200,
    startedAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:10.000Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

test('resolveLiveActionTitle formats every tool category and falls back cleanly', () => {
  assert.equal(resolveLiveActionTitle([]), null);
  assert.equal(resolveLiveActionTitle([makeCall({ status: 'completed' }), makeCall({ toolCallId: '2', status: 'failed' })]), null);

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'read_file', arguments: { Path: '/src/SubagentColumnPane.tsx' } })]),
    'Reading SubagentColumnPane.tsx…',
  );
  assert.equal(resolveLiveActionTitle([makeCall({ toolName: 'view_file', arguments: {} })]), 'Reading file…');

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'replace_file_content', arguments: { TargetFile: 'packages/daemon-server/src/daemonState.ts' } })]),
    'Editing daemonState.ts…',
  );
  assert.equal(resolveLiveActionTitle([makeCall({ toolName: 'edit_file', arguments: {} })]), 'Editing file…');

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'run_command', arguments: { CommandLine: 'npm test' } })]),
    'Running npm test…',
  );
  const longCmd = resolveLiveActionTitle([
    makeCall({
      toolName: 'bash',
      arguments: { CommandLine: 'npm --prefix packages/web-ui run typecheck && node --test packages/web-ui/tests/live-action-titles.test.ts' },
    }),
  ]);
  assert.ok(longCmd && longCmd.startsWith('Running npm --prefix') && longCmd.endsWith('…') && !longCmd.endsWith('……'));
  assert.equal(resolveLiveActionTitle([makeCall({ toolName: 'run_command', arguments: {} })]), 'Running command…');

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'grep_search', arguments: { Query: 'partner-queue' } })]),
    'Searching partner-queue…',
  );
  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'list_dir', arguments: { Directory: '/repo/packages/web-ui' } })]),
    'Searching web-ui…',
  );
  assert.equal(resolveLiveActionTitle([makeCall({ toolName: 'grep_search', arguments: {} })]), 'Searching workspace…');

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'update_steps', arguments: { steps: [{ id: 1 }] } })]),
    'Updating steps…',
  );

  assert.equal(
    resolveLiveActionTitle([makeCall({ kind: 'mcp', serverName: 'mbot-runtime', toolName: 'codemode', canonicalName: 'mcp__mbot-runtime__codemode' })]),
    'Calling mbot-runtime · codemode…',
  );
  assert.equal(
    resolveLiveActionTitle([makeCall({ kind: 'mcp', toolName: 'search_docs', canonicalName: 'mcp__docs__search_docs' })]),
    'Calling docs · search_docs…',
  );

  assert.equal(
    resolveLiveActionTitle([makeCall({ toolName: 'custom_analyzer', canonicalName: 'custom_analyzer', status: 'pending' })]),
    'Running custom_analyzer…',
  );
});

test('resolveLiveActionTitle handles subagent nesting, CLI subagents, and latest-active precedence', () => {
  const nestedSubagent = makeCall({
    toolCallId: 'sub-1',
    toolName: 'invoke_subagent',
    canonicalName: 'invoke_subagent',
    arguments: { Role: 'lo-worker' },
    status: 'running',
    subagent: {
      subagentType: 'lo-worker',
      status: 'running',
      toolCalls: [
        {
          toolCallId: 'child-1',
          canonicalName: 'read_file',
          kind: 'native',
          toolName: 'read_file',
          arguments: { path: 'src/App.tsx' },
          status: 'completed',
        },
        {
          toolCallId: 'child-2',
          canonicalName: 'edit_file',
          kind: 'native',
          toolName: 'edit_file',
          arguments: { file_path: 'src/features/fileViewerModel.ts' },
          status: 'running',
        },
      ],
    },
  });
  assert.equal(resolveLiveActionTitle([nestedSubagent]), 'lo-worker · Editing fileViewerModel.ts…');

  const idleSubagent = makeCall({
    toolCallId: 'sub-2',
    toolName: 'agent',
    canonicalName: 'agent',
    arguments: { subagent_type: 'lo-scout' },
    status: 'running',
  });
  assert.equal(resolveLiveActionTitle([idleSubagent]), 'Working with lo-scout…');

  const cliSubagent = makeCall({
    toolCallId: 'sub-cli',
    toolName: 'run_command',
    canonicalName: 'run_command',
    arguments: { CommandLine: 'claude --agent lo-verifier -p "check"' },
    status: 'running',
  });
  assert.equal(resolveLiveActionTitle([cliSubagent]), 'Working with lo-verifier…');

  const latestActive = resolveLiveActionTitle([
    makeCall({ toolCallId: 'a', toolName: 'read_file', arguments: { Path: '/a.ts' }, status: 'running' }),
    makeCall({ toolCallId: 'b', toolName: 'update_steps', status: 'pending' }),
    makeCall({ toolCallId: 'c', toolName: 'run_command', arguments: { CommandLine: 'ls' }, status: 'completed' }),
  ]);
  assert.equal(latestActive, 'Updating steps…');
});

test('summarizeExecutionChain transitions seamlessly from liveLabel while active to aggregate label once settled', () => {
  const activeCalls: NormalizedToolCall[] = [
    makeCall({ toolCallId: '1', toolName: 'run_command', canonicalName: 'run_command', arguments: { CommandLine: 'npm test' }, status: 'completed' }),
    makeCall({ toolCallId: '2', toolName: 'read_file', canonicalName: 'read_file', arguments: { Path: '/a/trajectoryFold.tsx' }, status: 'running' }),
  ];

  const activeSummary = summarizeExecutionChain(activeCalls);
  assert.equal(activeSummary.hasActive, true);
  assert.equal(activeSummary.liveLabel, 'Reading trajectoryFold.tsx…');
  assert.equal(activeSummary.label, 'Ran 1 command, read 1 file');

  const settledCalls: NormalizedToolCall[] = activeCalls.map((c) => ({ ...c, status: 'completed' }));
  const settledSummary = summarizeExecutionChain(settledCalls);
  assert.equal(settledSummary.hasActive, false);
  assert.equal(settledSummary.liveLabel, null);
  assert.equal(settledSummary.label, 'Ran 1 command, read 1 file');
});

test('managed harness and subagent tasks expose liveAction while running and settle once completed', () => {
  const runningManaged = makeManagedRun({
    runId: 'mh-run-active',
    status: 'running',
    toolCalls: [
      makeCall({ toolCallId: 'm1', toolName: 'read_file', arguments: { path: 'src/a.ts' }, status: 'completed' }),
      makeCall({ toolCallId: 'm2', toolName: 'edit_file', arguments: { path: 'src/fileViewerModel.ts' }, status: 'running' }),
    ],
  });

  const activeTurn: ActivePartnerTurn = {
    turnId: 'turn-t11',
    daemonSessionId: 'ds-1',
    conversationId: 'conv-t11',
    threadId: null,
    partnerId: 'lead',
    status: 'running',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: {
      'tc-direct': makeCall({
        toolCallId: 'tc-direct',
        toolName: 'search_web',
        canonicalName: 'search_web',
        arguments: { query: 'live-action-titles' },
        status: 'running',
      }),
    },
    toolCallOrder: ['tc-direct'],
    startedAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:10.000Z',
  };

  const bgRunning = collectConversationBackgroundTasks({
    conversationId: 'conv-t11',
    managedRuns: [runningManaged],
    activeTurns: { lead: activeTurn },
  });
  assert.equal(bgRunning.running.length, 1);
  assert.equal(bgRunning.running[0]?.liveAction, 'Editing fileViewerModel.ts…');

  const liveRunning = collectLiveRunningTasks({
    conversationId: 'conv-t11',
    managedRuns: [runningManaged],
    activeTurns: { lead: activeTurn },
  });
  assert.equal(liveRunning.length, 2);
  assert.equal(liveRunning[0]?.kind, 'managed');
  assert.equal(liveRunning[0]?.liveAction, 'Editing fileViewerModel.ts…');
  assert.equal(liveRunning[1]?.kind, 'tool');
  assert.equal(liveRunning[1]?.liveAction, 'Searching live-action-titles…');

  const completedManaged = makeManagedRun({
    runId: 'mh-run-active',
    status: 'completed',
    completedAt: '2026-12-05T10:01:00.000Z',
    durationMs: 60_000,
    finalOutput: 'Done implementing T11',
    toolCalls: runningManaged.toolCalls.map((c) => ({ ...c, status: 'completed' })),
  });
  const bgSettled = collectConversationBackgroundTasks({
    conversationId: 'conv-t11',
    managedRuns: [completedManaged],
  });
  assert.equal(bgSettled.running.length, 0);
  assert.equal(bgSettled.finished.length, 1);
  assert.equal(bgSettled.finished[0]?.liveAction, undefined);
  assert.equal(bgSettled.finished[0]?.title, 'Implement T11 Pillar A');
  assert.equal(bgSettled.finished[0]?.outputText, 'Done implementing T11');
});

test('trajectoryFold and trajectory.css wire mbot-live-title-shift with reduced-motion fallback and <= 500L budgets', () => {
  const foldSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/trajectoryFold.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/trajectory.css'), 'utf8');
  assert.match(foldSrc, /summary\.hasActive && summary\.liveLabel/);
  assert.match(foldSrc, /className="mbot-live-title-shift"/);
  assert.match(cssSrc, /\.mbot-live-title-shift/);
  assert.match(cssSrc, /@keyframes mbot-live-title-shift/);
  assert.match(cssSrc, /prefers-reduced-motion:\s*reduce/);

  const ownedSources = [
    'src/features/chat/liveActionTitle.ts',
    'src/features/chat/trajectoryModel.ts',
    'src/features/chat/trajectoryFold.tsx',
    'src/features/chat/trajectory.css',
    'src/features/chat/liveRunningTasksModel.ts',
    'src/features/chat/LiveRunningTasksIndicator.tsx',
    'src/features/workspace-hub/backgroundTasksModel.ts',
    'src/features/workspace-hub/BackgroundTasksSection.tsx',
  ];
  for (const rel of ownedSources) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
});
