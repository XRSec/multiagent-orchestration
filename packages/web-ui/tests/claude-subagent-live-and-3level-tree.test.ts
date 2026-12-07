/**
 * Purpose: Deterministic Node >= 22.18 unit tests for Claude CLI subagent live snapshot hydration and Sidebar Level 3/4 subagent tree.
 * Context: Verifies subagentSessionClient.ts and sidebarSubagentTree.ts without requiring DOM or network calls.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/claude-subagent-live-and-3level-tree.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/api/subagentSessionClient.ts, ../src/features/sidebar/sidebarSubagentTree.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheHydratedSubagentLineage,
  isClaudeCliSubagentCandidate,
  mergeClaudeLiveSnapshot,
  resolveHydratedNestedSubagent,
  type ClaudeCliSubagentSessionSnapshot,
} from '../src/api/subagentSessionClient.ts';
import {
  collectConversationSubagentTree,
  countSubagentNodes,
  hasRunningSubagentNode,
  isSubagentNodeActive,
} from '../src/features/sidebar/sidebarSubagentTree.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  NormalizedToolCall,
  SubagentChildToolCall,
  SubagentPaneEntry,
  SubagentTrajectory,
} from '../src/types/index.ts';

test('isClaudeCliSubagentCandidate detects harness, claude commands, and sparse UUID subagents', () => {
  assert.equal(isClaudeCliSubagentCandidate(null, { harness: 'claude-code' }), true);
  assert.equal(
    isClaudeCliSubagentCandidate(
      {
        toolCallId: 'tc-cmd-1',
        canonicalName: 'run_command',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'claude -p "inspect repo" --output-format stream-json' },
        status: 'running',
      },
      null,
    ),
    true,
  );
  assert.equal(
    isClaudeCliSubagentCandidate(null, {
      agentId: '550e8400-e29b-41d4-a716-446655440000',
      status: 'running',
    }),
    true,
  );
  assert.equal(
    isClaudeCliSubagentCandidate(null, {
      agentId: '550e8400-e29b-41d4-a716-446655440000',
      toolCalls: [
        {
          toolCallId: 'c1',
          canonicalName: 'read_file',
          kind: 'native',
          toolName: 'read_file',
          arguments: { path: 'a.ts' },
          status: 'completed',
        },
      ],
    }),
    false,
  );
  assert.equal(
    isClaudeCliSubagentCandidate(
      {
        toolCallId: 'tc-agy',
        canonicalName: 'invoke_subagent',
        kind: 'native',
        toolName: 'invoke_subagent',
        arguments: { Role: 'scout' },
        status: 'completed',
      },
      { harness: 'agy', agentId: 'scout-1', toolCalls: [] },
    ),
    false,
  );
});

test('mergeClaudeLiveSnapshot hydrates sparse subagent with live thinking, nested tools, and finalOutput', () => {
  const base: SubagentTrajectory = {
    agentId: '550e8400-e29b-41d4-a716-446655440001',
    subagentType: 'lo-worker',
    status: 'completed',
    finalOutput: 'completed',
    toolCalls: [],
  };
  const nestedAgent: SubagentChildToolCall = {
    toolCallId: 'tc-nested-agent',
    canonicalName: 'Agent',
    kind: 'native',
    toolName: 'Agent',
    arguments: { subagent_type: 'Explore', prompt: 'Check routes' },
    status: 'running',
    subagent: {
      agentId: '770e8400-e29b-41d4-a716-446655440002',
      subagentType: 'Explore',
      description: 'Check routes',
      status: 'running',
      harness: 'claude-code',
      toolCalls: [],
    },
  };
  const liveSnapshot: ClaudeCliSubagentSessionSnapshot = {
    available: true,
    source: 'jsonl',
    sessionId: '550e8400-e29b-41d4-a716-446655440001',
    isLikelyRunning: true,
    status: 'running',
    model: 'claude-sonnet-4-5',
    thinking: 'Inspecting daemon routes and disk JSONL parser...',
    toolCalls: [
      {
        toolCallId: 'tc-read-1',
        canonicalName: 'Read',
        kind: 'native',
        toolName: 'Read',
        arguments: { file_path: 'src/routes.ts' },
        status: 'completed',
        output: 'ok',
      },
      nestedAgent,
    ],
    finalOutput: 'Running deeper exploration on routes.',
    durationMs: 4200,
    turnCount: 2,
  };

  assert.equal(mergeClaudeLiveSnapshot(base, null), base);
  assert.equal(mergeClaudeLiveSnapshot(base, { ...liveSnapshot, available: false }), base);

  const merged = mergeClaudeLiveSnapshot(base, liveSnapshot);
  assert.ok(merged);
  assert.equal(merged.status, 'running');
  assert.equal(merged.model, 'claude-sonnet-4-5');
  assert.equal(merged.durationMs, 4200);
  assert.equal(merged.thinking, liveSnapshot.thinking);
  assert.equal(merged.finalOutput, liveSnapshot.finalOutput);
  assert.equal(merged.toolCalls?.length, 2);

  const rootEntry: SubagentPaneEntry = {
    paneId: 'conv-1:msg-1:root-tc',
    conversationId: 'conv-1',
    threadId: null,
    messageId: 'msg-1',
    rootToolCallId: 'root-tc',
    pathToolCallIds: ['root-tc'],
    depth: 1,
    roleLabel: 'lo-worker',
  };
  cacheHydratedSubagentLineage(rootEntry, merged);
  const nestedResolved = resolveHydratedNestedSubagent({
    ...rootEntry,
    paneId: `${rootEntry.paneId}:tc-nested-agent`,
    pathToolCallIds: ['root-tc', 'tc-nested-agent'],
    depth: 2,
    roleLabel: 'Explore',
  });
  assert.ok(nestedResolved);
  assert.equal(nestedResolved.call.toolCallId, 'tc-nested-agent');
  assert.equal(nestedResolved.subagent?.agentId, '770e8400-e29b-41d4-a716-446655440002');
});

test('collectConversationSubagentTree builds Level 3/4 tree, deduplicates live over persisted, and checks active/running state', () => {
  const nestedL4: SubagentChildToolCall = {
    toolCallId: 'tc-l4-explore',
    canonicalName: 'Agent',
    kind: 'native',
    toolName: 'Agent',
    arguments: { subagent_type: 'Explore', description: 'Scan sidebar files' },
    status: 'running',
    subagent: {
      subagentType: 'Explore',
      description: 'Scan sidebar files',
      status: 'running',
      model: 'claude-haiku-4-5',
      toolCalls: [],
    },
  };
  const persistedCall: NormalizedToolCall = {
    toolCallId: 'tc-l3-worker',
    canonicalName: 'invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: { Role: 'worker', Prompt: 'Build feature' },
    status: 'completed',
    subagent: {
      subagentType: 'worker',
      description: 'Build feature',
      status: 'completed',
      toolCalls: [],
    },
  };
  const defineCall: NormalizedToolCall = {
    toolCallId: 'tc-define',
    canonicalName: 'define_subagent',
    kind: 'native',
    toolName: 'define_subagent',
    arguments: { Name: 'worker' },
    status: 'completed',
  };

  const messages: ChatMessageRecord[] = [
    {
      rowId: 1,
      id: 'msg-1',
      streamSeq: 10,
      conversationId: 'conv-1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'alpha',
      content: 'Done',
      mentions: [],
      createdAt: '2026-12-04T10:00:00Z',
      meta: {
        trajectory: {
          toolCalls: [defineCall, persistedCall],
        },
      },
    },
  ];

  const liveUpdatedCall: NormalizedToolCall = {
    ...persistedCall,
    status: 'running',
    subagent: {
      subagentType: 'worker',
      description: 'Build feature live',
      status: 'running',
      model: 'claude-sonnet-4-5',
      toolCalls: [nestedL4],
    },
  };
  const liveSecondRoot: NormalizedToolCall = {
    toolCallId: 'tc-l3-gate',
    canonicalName: 'Task',
    kind: 'native',
    toolName: 'Task',
    arguments: { subagent_type: 'verifier', description: 'Verify typecheck' },
    status: 'completed',
    subagent: {
      subagentType: 'verifier',
      description: 'Verify typecheck',
      status: 'completed',
      toolCalls: [],
    },
  };

  const activeTurns: Record<string, ActivePartnerTurn> = {
    alpha: {
      daemonSessionId: 'ds-1',
      turnId: 'turn-live-1',
      partnerId: 'alpha',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      textBuffer: '',
      thinkingBuffer: '',
      toolCalls: {
        [liveUpdatedCall.toolCallId]: liveUpdatedCall,
        [liveSecondRoot.toolCallId]: liveSecondRoot,
      },
      toolCallOrder: [liveUpdatedCall.toolCallId, liveSecondRoot.toolCallId],
      startedAt: '2026-12-04T10:01:00Z',
      updatedAt: '2026-12-04T10:01:05Z',
    },
  };

  const tree = collectConversationSubagentTree({
    conversationId: 'conv-1',
    activeTurns,
    messages,
  });

  assert.equal(tree.length, 2);
  assert.equal(countSubagentNodes(tree), 3);
  assert.equal(tree[0].roleLabel, 'worker');
  assert.equal(tree[0].title, 'Build feature live');
  assert.equal(tree[0].status, 'running');
  assert.equal(tree[0].depth, 1);
  assert.equal(tree[0].paneEntry.turnId, 'turn-live-1');
  assert.deepEqual(tree[0].paneEntry.pathToolCallIds, ['tc-l3-worker']);

  assert.equal(tree[0].children.length, 1);
  const childL4 = tree[0].children[0];
  assert.equal(childL4.depth, 2);
  assert.equal(childL4.roleLabel, 'Explore');
  assert.equal(childL4.status, 'running');
  assert.equal(childL4.paneEntry.rootToolCallId, 'tc-l3-worker');
  assert.deepEqual(childL4.paneEntry.pathToolCallIds, ['tc-l3-worker', 'tc-l4-explore']);

  assert.equal(tree[1].roleLabel, 'verifier');
  assert.equal(tree[1].status, 'completed');

  assert.equal(hasRunningSubagentNode(tree), true);
  assert.equal(hasRunningSubagentNode([tree[1]]), false);

  assert.equal(isSubagentNodeActive(childL4, [childL4.paneEntry]), true);
  assert.equal(isSubagentNodeActive(tree[1], [childL4.paneEntry]), false);
});
