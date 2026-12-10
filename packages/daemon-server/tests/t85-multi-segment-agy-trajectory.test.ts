/**
 * Purpose: Unit and reader integration tests for Track T85 Part A.2 multi-segment AGY trajectory matching.
 * Context: Verifies priority-ranked turn selection, contiguous multi-segment merge, intermediate tool-only turn inclusion, and boilerplate safety.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t85-multi-segment-agy-trajectory.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/imports/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { ChatMessageRecord } from '../src/contracts.ts';
import { TrajectoryCacheReader, type SessionTrajectoryTurn } from '../src/imports/trajectory-cache-reader.ts';
import { selectMatchedTurn } from '../src/imports/trajectory-turn-matcher.ts';
import type { TurnTrajectorySegment } from '../src/orchestrator/turn-segments.ts';

function makeToolCall(id: string, toolName = 'run_command'): NormalizedToolCall {
  return {
    toolCallId: id,
    canonicalName: toolName,
    kind: 'native',
    toolName,
    arguments: { CommandLine: `echo ${id}` },
    status: 'completed',
    output: `out_${id}`,
  };
}

function makeTurn(input: {
  turnId: string;
  content: string;
  thinking?: string;
  toolIds?: string[];
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  segments?: TurnTrajectorySegment[];
}): SessionTrajectoryTurn {
  return {
    turnId: input.turnId,
    createdAt: input.completedAt ?? input.startedAt ?? '2026-12-10T00:00:00.000Z',
    content: input.content,
    trajectory: {
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.startedAt ? { startedAt: input.startedAt } : {}),
      ...(input.completedAt ? { completedAt: input.completedAt } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      toolCalls: (input.toolIds ?? []).map((id) => makeToolCall(id)),
      ...(input.segments ? { segments: input.segments } : {}),
    },
  };
}

test('selectMatchedTurn prioritizes exact turnId, then exact trimmed content, then contiguous multi-segment merge', () => {
  const turns = [
    makeTurn({ turnId: 'agy_turn_0', content: 'Checking workspace files.', toolIds: ['tc_0'], durationMs: 100 }),
    makeTurn({ turnId: 'agy_turn_1', content: 'Found root cause.', toolIds: ['tc_1'], durationMs: 200 }),
  ];

  // Priority 1: exact turnId match wins even if messageContent differs
  const byId = selectMatchedTurn(turns, 'agy_turn_0', 'Different text');
  assert.equal(byId?.turnId, 'agy_turn_0');
  assert.deepEqual(byId?.trajectory?.toolCalls.map((c) => c.toolCallId), ['tc_0']);

  // Priority 2: exact content.trim() match
  const byExactContent = selectMatchedTurn(turns, 'uuid-nonexistent', '  Found root cause.  ');
  assert.equal(byExactContent?.turnId, 'agy_turn_1');
  assert.deepEqual(byExactContent?.trajectory?.toolCalls.map((c) => c.toolCallId), ['tc_1']);
});

test('selectMatchedTurn merges multi-segment AGY turns and intermediate tool-only turns without losing tool calls', () => {
  const seg0: TurnTrajectorySegment = {
    kind: 'text',
    text: 'Step 1: inspect files.',
    startedAt: '2026-12-10T01:00:01.000Z',
    updatedAt: '2026-12-10T01:00:02.000Z',
  };
  const seg2: TurnTrajectorySegment = {
    kind: 'text',
    text: 'Step 2: patch applied.',
    startedAt: '2026-12-10T01:00:05.000Z',
    updatedAt: '2026-12-10T01:00:06.000Z',
  };
  const turns = [
    makeTurn({ turnId: 'agy_turn_old', content: 'Unrelated earlier turn', toolIds: ['tc_old'], durationMs: 50 }),
    makeTurn({
      turnId: 'agy_turn_0',
      content: 'Step 1: inspect files.',
      thinking: 'Inspecting workspace',
      toolIds: ['tc_1', 'tc_2'],
      startedAt: '2026-12-10T01:00:00.000Z',
      completedAt: '2026-12-10T01:00:02.000Z',
      durationMs: 2000,
      segments: [seg0],
    }),
    // Intermediate empty tool-only turn
    makeTurn({
      turnId: 'agy_turn_1',
      content: '',
      thinking: 'Running intermediate verification',
      toolIds: ['tc_3'],
      startedAt: '2026-12-10T01:00:03.000Z',
      completedAt: '2026-12-10T01:00:04.000Z',
      durationMs: 1000,
    }),
    // Intermediate synthetic placeholder tool-only turn
    makeTurn({
      turnId: 'agy_turn_2',
      content: '[Executed 1 tool steps]',
      toolIds: ['tc_4'],
      startedAt: '2026-12-10T01:00:04.100Z',
      completedAt: '2026-12-10T01:00:04.600Z',
      durationMs: 500,
    }),
    makeTurn({
      turnId: 'agy_turn_3',
      content: 'Step 2: patch applied.',
      thinking: 'Confirming final edit',
      toolIds: ['tc_5'],
      startedAt: '2026-12-10T01:00:05.000Z',
      completedAt: '2026-12-10T01:00:07.000Z',
      durationMs: 2000,
      segments: [seg2],
    }),
  ];

  const merged = selectMatchedTurn(turns, 'mbot-uuid-turn', 'Step 1: inspect files.\n\nStep 2: patch applied.');
  assert.ok(merged?.trajectory);
  assert.deepEqual(
    merged.trajectory.toolCalls.map((c) => c.toolCallId),
    ['tc_1', 'tc_2', 'tc_3', 'tc_4', 'tc_5'],
  );
  assert.equal(
    merged.trajectory.thinking,
    'Inspecting workspace\n\nRunning intermediate verification\n\nConfirming final edit',
  );
  assert.equal(merged.trajectory.startedAt, '2026-12-10T01:00:00.000Z');
  assert.equal(merged.trajectory.completedAt, '2026-12-10T01:00:07.000Z');
  assert.equal(merged.trajectory.durationMs, 5500);
  assert.equal(merged.trajectory.segments?.length, 2);
});

test('selectMatchedTurn avoids 1-char boilerplate false matches, preserves order, and falls back to last turn when unmatched', () => {
  const turns = [
    makeTurn({ turnId: 'agy_turn_0', content: '.', toolIds: ['tc_dot'], durationMs: 10 }),
    makeTurn({ turnId: 'agy_turn_1', content: 'Part Alpha', toolIds: ['tc_a1'], durationMs: 20 }),
    makeTurn({ turnId: 'agy_turn_2', content: 'Interrupting unrelated turn', toolIds: ['tc_mid'], durationMs: 30 }),
    makeTurn({ turnId: 'agy_turn_3', content: 'Part Alpha', toolIds: ['tc_a2'], durationMs: 40 }),
    makeTurn({ turnId: 'agy_turn_4', content: 'Part Beta', toolIds: ['tc_b2'], durationMs: 50 }),
  ];

  // Tight contiguous slice [agy_turn_3, agy_turn_4] should win over spanning through unrelated agy_turn_2
  const matched = selectMatchedTurn(turns, 'uuid-1', 'Part Alpha\n\nPart Beta');
  assert.deepEqual(matched?.trajectory?.toolCalls.map((c) => c.toolCallId), ['tc_a2', 'tc_b2']);
  assert.equal(matched?.trajectory?.durationMs, 90);

  // 1-char '.' must not match 'Hello. World'; distinct substring 'Distinct body' matches cleanly
  const subTurns = [
    makeTurn({ turnId: 'agy_0', content: '.', toolIds: ['tc_dot'] }),
    makeTurn({ turnId: 'agy_1', content: 'Distinct body', toolIds: ['tc_dist'] }),
  ];
  const subMatched = selectMatchedTurn(subTurns, 'uuid-2', 'Header. Distinct body\nFooter');
  assert.deepEqual(subMatched?.trajectory?.toolCalls.map((c) => c.toolCallId), ['tc_dist']);

  // Priority 4: unmatched content falls back to turns[turns.length - 1]
  const fallback = selectMatchedTurn(subTurns, 'uuid-3', 'Completely unrelated message');
  assert.equal(fallback?.turnId, 'agy_1');
});

test('TrajectoryCacheReader aggregates multi-segment Antigravity transcript_full.jsonl turns end-to-end', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t85-agy-multi-'));
  const stateDir = path.join(tmpRoot, 'state');
  const emptyDir = path.join(tmpRoot, 'empty-gemini');
  fs.mkdirSync(emptyDir, { recursive: true });

  const sessionId = 'agy-multi-seg-1';
  const transcriptPath = path.join(
    stateDir,
    'engines',
    'antigravity',
    'accounts',
    'agy-acc1',
    '.gemini',
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

  const lines: Record<string, unknown>[] = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T02:00:00.000Z', content: 'Fix and verify' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T02:00:01.000Z',
      thinking: 'First inspect file',
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: 'a.ts' } }],
      content: 'Checking source files first.',
    },
    { step_index: 2, type: 'GENERIC', created_at: '2026-12-10T02:00:02.000Z', content: 'ok' },
    { step_index: 3, type: 'CHECKPOINT', created_at: '2026-12-10T02:00:02.500Z' },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T02:00:03.000Z',
      thinking: 'Now run tests',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'npm test' } },
        { name: 'run_command', args: { CommandLine: 'git status' } },
      ],
      content: 'Applied patch and verified.',
    },
    { step_index: 5, type: 'GENERIC', created_at: '2026-12-10T02:00:04.000Z', content: 'pass' },
    { step_index: 6, type: 'GENERIC', created_at: '2026-12-10T02:00:05.000Z', content: 'clean' },
  ];
  fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

  try {
    const reader = new TrajectoryCacheReader({ roots: { stateDir, geminiRootDir: emptyDir } });
    const message: ChatMessageRecord = {
      rowId: 1,
      id: 'msg_multi_1',
      conversationId: 'conv_multi',
      threadId: null,
      senderKind: 'partner',
      senderId: 'cindy',
      content: 'Checking source files first.\n\nApplied patch and verified.',
      mentions: [],
      turnId: 'mbot-turn-uuid-99',
      streamSeq: 1,
      createdAt: '2026-12-10T02:00:05.000Z',
      meta: {
        trajectoryRef: {
          harness: 'agy',
          externalSessionId: sessionId,
          turnId: 'mbot-turn-uuid-99',
          agyAccountId: 'agy-acc1',
        },
      },
    };

    const result = reader.readMessageTrajectory(message);
    assert.equal(result.available, true);
    assert.equal(result.turns.length, 2);
    assert.equal(result.trajectory?.toolCalls.length, 3);
    assert.equal(result.trajectory?.thinking, 'First inspect file\n\nNow run tests');
    assert.equal(result.processSummary?.toolCount, 3);
    assert.equal(result.processSummary?.filesRead, 1);
    assert.equal(result.processSummary?.commandsRun, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
