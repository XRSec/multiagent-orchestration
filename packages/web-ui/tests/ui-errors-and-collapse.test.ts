/**
 * Purpose: Unit tests for durable turn_error reconciliation in daemonState and default-collapsed tool call rows.
 * Context: Verifies (1) turn_error survives turn_completed and reconciles cleanly with durable message_created, and (2) StepCallRow/SubagentCallRow default to collapsed.
 * Exports/Usage: Executed via `node --test tests/ui-errors-and-collapse.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, ../src/store/daemonState.ts, ../src/types/index.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import { toScopeKey, type ChatMessageRecord, type DaemonStreamEnvelope, type NormalizedToolCall } from '../src/types/index.ts';
import { collectLiveRunningTasks, formatLiveElapsed } from '../src/features/chat/liveRunningTasksModel.ts';
import { buildPendingTicketsSignature, summarizeExecutionChain } from '../src/features/chat/trajectoryModel.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function makeTurnEnvelope(
  seq: number,
  event: Extract<DaemonStreamEnvelope['payload'], { type: 'turn_event' }>['event'],
): DaemonStreamEnvelope {
  return {
    seq,
    conversationId: 'conv-1',
    threadId: null,
    timestamp: `2026-12-04T00:00:0${seq}.000Z`,
    payload: { type: 'turn_event', daemonSessionId: 'sess-1', event },
  };
}

function makeErrorMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 10,
    id: 'msg-err-1',
    streamSeq: 10,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'coder',
    content: '502 Bad Gateway',
    mentions: [],
    turnId: 'turn-1',
    meta: { kind: 'turn_error', code: 'GATEWAY_502' },
    createdAt: '2026-12-04T00:00:05.000Z',
    ...overrides,
  };
}

test('daemonState preserves turn_error when turn_completed follows with empty buffer', () => {
  const scopeKey = toScopeKey('conv-1', null);
  let state = createInitialDaemonState();

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(1, {
      seq: 1,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:01.000Z',
      kind: 'turn_started',
      promptText: 'hello',
    }),
  );

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(2, {
      seq: 2,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:02.000Z',
      kind: 'turn_error',
      code: 'GATEWAY_502',
      message: '502 Bad Gateway',
    }),
  );

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(3, {
      seq: 3,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:03.000Z',
      kind: 'turn_completed',
      stopReason: 'error',
    }),
  );

  const activeTurn = state.activeTurnsByScope[scopeKey]?.coder;
  assert.ok(activeTurn, 'error turn must remain visible after turn_completed');
  assert.equal(activeTurn.status, 'error');
  assert.equal(activeTurn.errorMessage, '502 Bad Gateway');
});

test('daemonState reconciles durable turn_error message without double-render and survives next turn_started', () => {
  const scopeKey = toScopeKey('conv-1', null);
  let state = createInitialDaemonState();

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(1, {
      seq: 1,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:01.000Z',
      kind: 'turn_error',
      code: 'GATEWAY_502',
      message: '502 Bad Gateway',
    }),
  );

  assert.equal(state.activeTurnsByScope[scopeKey]?.coder?.status, 'error');

  state = applyStreamEnvelope(state, {
    seq: 2,
    conversationId: 'conv-1',
    threadId: null,
    timestamp: '2026-12-04T00:00:02.000Z',
    payload: { type: 'message_created', message: makeErrorMessage({ turnId: 'turn-other' }) },
  });

  assert.equal(state.activeTurnsByScope[scopeKey]?.coder, undefined, 'active error turn should clear once durable message arrives');
  assert.equal(state.messagesByScope[scopeKey]?.length, 1);
  assert.equal(state.messagesByScope[scopeKey]?.[0]?.meta?.kind, 'turn_error');

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(3, {
      seq: 3,
      sessionId: 'sess-1',
      turnId: 'turn-2',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:03.000Z',
      kind: 'turn_started',
      promptText: 'retry',
    }),
  );

  assert.equal(state.messagesByScope[scopeKey]?.length, 1, 'durable turn_error message must survive subsequent turn_started');
  assert.equal(state.activeTurnsByScope[scopeKey]?.coder?.turnId, 'turn-2');
});

test('daemonState does not duplicate active error turn when durable turn_error message already arrived', () => {
  const scopeKey = toScopeKey('conv-1', null);
  let state = createInitialDaemonState();

  state = applyStreamEnvelope(state, {
    seq: 1,
    conversationId: 'conv-1',
    threadId: null,
    timestamp: '2026-12-04T00:00:01.000Z',
    payload: { type: 'message_created', message: makeErrorMessage() },
  });

  state = applyStreamEnvelope(
    state,
    makeTurnEnvelope(2, {
      seq: 2,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'coder',
      timestamp: '2026-12-04T00:00:02.000Z',
      kind: 'turn_error',
      code: 'GATEWAY_502',
      message: '502 Bad Gateway',
    }),
  );

  assert.equal(state.activeTurnsByScope[scopeKey]?.coder, undefined);
  assert.equal(state.messagesByScope[scopeKey]?.length, 1);
});

test('TrajectoryTree StepCallRow and SubagentCallRow default to collapsed and MessageBubble renders turn_error cards', () => {
  const treeSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/TrajectoryTree.tsx'), 'utf8');
  const bubbleSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/MessageBubble.tsx'), 'utf8');

  assert.match(treeSrc, /const \[rowOpen, setRowOpen\] = useState\(false\);/);
  assert.match(treeSrc, /const isOpen = rowOpen \|\| tickets\.length > 0;/);
  assert.match(treeSrc, /\{isOpen && hasDetails \? <StepCallDetailsPanel detail=\{detail\} \/> : null\}/);
  const cmdDetailsSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/StepCommandDetails.tsx'), 'utf8');
  assert.match(cmdDetailsSrc, /mbot-step-row__details/);
  assert.match(cmdDetailsSrc, /mbot-t3-cmd/);
  assert.match(treeSrc, /const \[detailsOpen, setDetailsOpen\] = useState\(false\);/);
  assert.match(treeSrc, /const isOpen = detailsOpen \|\| tickets\.length > 0;/);

  assert.match(bubbleSrc, /function isTurnErrorMessage\(message: ChatMessageRecord\): boolean/);
  assert.match(bubbleSrc, /if \(!isTurnError && isSuppressedPartnerMessage\(message\)\) return null;/);
  assert.match(bubbleSrc, /data-testid="turn-error-card"/);
});

test('modified src files adhere strictly to <= 500 line budget', () => {
  const files = [
    'src/store/daemonState.ts',
    'src/features/chat/MessageBubble.tsx',
    'src/features/chat/chat.css',
    'src/features/chat/TrajectoryTree.tsx',
    'src/features/chat/trajectory.css',
    'src/features/composer/useComposerState.ts',
  ];
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lines <= 500, `${rel} has ${lines} lines, exceeding 500`);
  }
});


test('collectLiveRunningTasks returns strictly running/pending items across managed harnesses, CLI subagents, and tools', () => {
  const running = collectLiveRunningTasks({
    conversationId: 'conv-1',
    threadId: null,
    activeTurns: {
      mtcode: {
        daemonSessionId: 'ds-1',
        turnId: 't-1',
        partnerId: 'mtcode',
        conversationId: 'conv-1',
        threadId: null,
        status: 'running',
        textBuffer: 'streaming prose already visible at bottom',
        thinkingBuffer: '',
        startedAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:00:30.000Z',
        toolCallOrder: ['c-done', 'c-cli-run', 'c-tool-run'],
        toolCalls: {
          'c-done': {
            toolCallId: 'c-done',
            canonicalName: 'run_command',
            kind: 'native',
            toolName: 'run_command',
            arguments: { CommandLine: 'git status -sb' },
            status: 'completed',
          },
          'c-cli-run': {
            toolCallId: 'c-cli-run',
            canonicalName: 'run_command',
            kind: 'native',
            toolName: 'run_command',
            arguments: { CommandLine: 'HOME=/Users/xr claude --resume "689720ac-c011-4cde-816b-5115a0785e17" -p' },
            status: 'running',
          },
          'c-tool-run': {
            toolCallId: 'c-tool-run',
            canonicalName: 'search_web',
            kind: 'native',
            toolName: 'search_web',
            arguments: { query: 'mbot' },
            status: 'running',
          },
        },
      },
    },
  });

  assert.equal(running.length, 2);
  assert.equal(running.some((item) => item.id === 'c-done'), false);
  assert.equal(running[0]!.id, 'c-cli-run');
  assert.equal(running[0]!.kind, 'subagent');
  assert.ok(running[0]!.subagentPaneEntry);
  assert.equal(running[1]!.id, 'c-tool-run');
  assert.equal(running[1]!.kind, 'tool');
  assert.equal(formatLiveElapsed(1_000, 76_000), '1m 15s');
});

function makeToolCall(overrides: Partial<NormalizedToolCall>): NormalizedToolCall {
  return {
    toolCallId: 'tc-1',
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: {},
    status: 'completed',
    ...overrides,
  };
}

test('summarizeExecutionChain produces unified descriptive summary including subagent clause and fallback', () => {
  const stepOnly = [
    makeToolCall({ toolCallId: '1', canonicalName: 'run_command', toolName: 'run_command', arguments: { CommandLine: 'npm test' } }),
    makeToolCall({ toolCallId: '2', canonicalName: 'run_command', toolName: 'run_command', arguments: { CommandLine: 'git status' } }),
    makeToolCall({ toolCallId: '3', canonicalName: 'read_file', toolName: 'read_file', arguments: { Path: '/a/1.ts' } }),
    makeToolCall({ toolCallId: '4', canonicalName: 'read_file', toolName: 'read_file', arguments: { Path: '/a/2.ts' } }),
    makeToolCall({ toolCallId: '5', canonicalName: 'read_file', toolName: 'read_file', arguments: { Path: '/a/3.ts' } }),
    makeToolCall({ toolCallId: '6', canonicalName: 'update_steps', toolName: 'update_steps', arguments: { steps: [1, 2, 3, 4, 5] } }),
    makeToolCall({ toolCallId: '7', canonicalName: 'mcp__docs__a', toolName: 'a', kind: 'mcp', serverName: 'docs' }),
    makeToolCall({ toolCallId: '8', canonicalName: 'mcp__docs__b', toolName: 'b', kind: 'mcp', serverName: 'docs' }),
    makeToolCall({ toolCallId: '9', canonicalName: 'mcp__docs__c', toolName: 'c', kind: 'mcp', serverName: 'docs' }),
  ];
  assert.equal(
    summarizeExecutionChain(stepOnly).label,
    'Ran 2 commands, read 3 files, updated 5 steps, 3 MCP calls',
  );

  const mixed = [
    ...stepOnly.slice(0, 3),
    makeToolCall({ toolCallId: 's1', canonicalName: 'invoke_subagent', toolName: 'invoke_subagent', status: 'running' }),
    makeToolCall({ toolCallId: 's2', canonicalName: 'invoke_subagent', toolName: 'invoke_subagent', status: 'completed' }),
  ];
  const mixedSummary = summarizeExecutionChain(mixed);
  assert.equal(mixedSummary.label, 'Ran 2 commands, read 1 file · 2 subagents');
  assert.equal(mixedSummary.hasActive, true);
  assert.equal(mixedSummary.stepCount, 3);
  assert.equal(mixedSummary.subagentCount, 2);

  const subOnly = [
    makeToolCall({ toolCallId: 's1', canonicalName: 'invoke_subagent', toolName: 'invoke_subagent', status: 'completed' }),
  ];
  assert.equal(summarizeExecutionChain(subOnly).label, 'Started 1 subagent');

  const empty = summarizeExecutionChain([], { fallbackLabel: 'Worked for 4.2s' });
  assert.equal(empty.label, 'Worked for 4.2s');

  const sig = buildPendingTicketsSignature({
    c2: [{ requestId: 'req-b', daemonSessionId: 'd1', conversationId: 'conv-1', threadId: null, partnerId: 'p1', toolName: 'run_command', summary: '', options: [], status: 'pending', createdAt: '' }],
    c1: [{ requestId: 'req-a', daemonSessionId: 'd1', conversationId: 'conv-1', threadId: null, partnerId: 'p1', toolName: 'read_file', summary: '', options: [], status: 'pending', createdAt: '' }],
  });
  assert.equal(sig, 'req-a,req-b');
});

test('single-layer trajectory folds eliminate redundant wrappers, nest ThinkingFold cleanly, and header removes LiveRunningTasksHeaderTrigger', () => {
  const activeSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ActiveTurnTrajectory.tsx'), 'utf8');
  const msgTrajSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/MessageTrajectory.tsx'), 'utf8');
  const foldSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/trajectoryFold.tsx'), 'utf8');
  const headerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ConversationHeaderBar.tsx'), 'utf8');
  const indicatorSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/LiveRunningTasksIndicator.tsx'), 'utf8');

  assert.equal(activeSrc.includes('执行过程 ·'), false, 'ActiveTurnTrajectory must not render outer 执行过程 wrapper');
  assert.equal(activeSrc.includes('CollapsedStepGroup'), false, 'ActiveTurnTrajectory must not double-nest CollapsedStepGroup');
  assert.equal(msgTrajSrc.includes('WorkedForCollapsible'), false, 'MessageTrajectory must not render outer WorkedForCollapsible wrapper');
  assert.equal(msgTrajSrc.includes('CollapsedStepGroup'), false, 'MessageTrajectory must not double-nest CollapsedStepGroup');

  assert.match(activeSrc, /if \(orderedCalls\.length === 0\)[\s\S]*?<ThinkingFold/);
  assert.match(activeSrc, /<ExecutionChainFold[\s\S]*?<ThinkingFold[\s\S]*?<FlatTrajectoryGroups/);
  assert.match(msgTrajSrc, /if \(allCalls\.length === 0 && hasThinking[\s\S]*?<StandaloneThinkingBlock/);
  assert.match(msgTrajSrc, /<ExecutionChainFold[\s\S]*?<HistoricalFoldBody/);
  assert.match(foldSrc, /const isOpen = expandedOverride \?\? hasPendingPerm;/);

  assert.equal(headerSrc.includes('LiveRunningTasksHeaderTrigger'), false, 'ConversationHeaderBar must omit LiveRunningTasksHeaderTrigger');
  assert.match(headerSrc, /<ConversationRouteBreadcrumbs conversation=\{conversation\} \/>/);
  assert.match(indicatorSrc, /export function LiveRunningTasksBottomOrb/);

  for (const rel of [
    'src/features/chat/ActiveTurnTrajectory.tsx',
    'src/features/chat/MessageTrajectory.tsx',
    'src/features/chat/trajectoryFold.tsx',
    'src/features/chat/trajectoryModel.ts',
    'src/features/chat/ConversationHeaderBar.tsx',
  ]) {
    const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lines <= 500, `${rel} has ${lines} lines, exceeding 500`);
  }
});
