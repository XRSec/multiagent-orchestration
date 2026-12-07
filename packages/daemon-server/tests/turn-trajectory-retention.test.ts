/**
 * Purpose: Unit tests for TurnTrajectoryAccumulator subagent preservation and buildCompletedTurnMeta retention.
 * Context: Verifies nested subagent trees survive tool_call_update merges and dedicated partner turn completion.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/turn-trajectory-retention.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import { buildCompletedTurnMeta } from '../src/imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../src/imports/types.ts';
import { TurnTrajectoryAccumulator } from '../src/orchestrator/turn-trajectory.ts';

function buildNestedTurnEvents(): NormalizedTurnEvent[] {
  const base = { sessionId: 's1', turnId: 't1', partnerId: 'p1' };
  const nestedCall = {
    toolCallId: 'tc_d2',
    canonicalName: 'Agent',
    kind: 'native' as const,
    toolName: 'Agent',
    arguments: { subagent_type: 'lo-worker' },
    status: 'running' as const,
    subagent: { subagentType: 'lo-worker', depth: 2, parentToolCallId: 'tc_root', status: 'running' as const, startedAt: '2026-12-04T10:00:02.000Z' },
  };
  return [
    { ...base, seq: 1, timestamp: '2026-12-04T10:00:00.000Z', kind: 'turn_started', promptText: 'go' },
    {
      ...base, seq: 2, timestamp: '2026-12-04T10:00:01.000Z', kind: 'tool_call',
      call: {
        toolCallId: 'tc_root', canonicalName: 'Agent', kind: 'native', toolName: 'Agent', arguments: { subagent_type: 'lo-scout' }, status: 'running',
        subagent: { subagentType: 'lo-scout', harness: 'claude-code', depth: 1, prompt: 'Inspect code', status: 'running', startedAt: '2026-12-04T10:00:01.000Z' },
      },
    },
    {
      ...base, seq: 3, timestamp: '2026-12-04T10:00:02.000Z', kind: 'tool_call_update',
      call: { toolCallId: 'tc_root', canonicalName: 'Agent', kind: 'native', toolName: 'Agent', arguments: {}, status: 'running', subagent: { thinking: 'D1 thinking', textBuffer: 'D1 prose', toolCalls: [nestedCall] } },
    },
    {
      ...base, seq: 4, timestamp: '2026-12-04T10:00:04.000Z', kind: 'tool_call_update',
      call: {
        toolCallId: 'tc_root', canonicalName: 'Agent', kind: 'native', toolName: 'Agent', arguments: {}, status: 'completed', output: 'All done',
        subagent: {
          agentId: 'agent_1', status: 'completed', completedAt: '2026-12-04T10:00:04.000Z', durationMs: 3000, finalOutput: 'D1 final',
          toolCalls: [{ ...nestedCall, arguments: {}, status: 'completed', output: 'D2 output', subagent: { agentId: 'agent_2', status: 'completed', finalOutput: 'D2 final' } }],
        },
      },
    },
  ];
}

function buildMixedTrajectory(): MessageTrajectoryMeta {
  return {
    thinking: 'Main thinking',
    durationMs: 1200,
    toolCalls: [
      { toolCallId: 'tc_read', canonicalName: 'Bash', kind: 'native', toolName: 'Bash', arguments: { command: 'cat big.log' }, status: 'completed', output: 'x'.repeat(6000) },
      {
        toolCallId: 'tc_agent', canonicalName: 'Agent', kind: 'native', toolName: 'Agent', arguments: { subagent_type: 'lo-worker' }, status: 'completed',
        subagent: {
          agentId: 'sub_1', subagentType: 'lo-worker', depth: 1, status: 'completed', finalOutput: 'Worker completed',
          toolCalls: [{ toolCallId: 'tc_nested', canonicalName: 'Agent', kind: 'native', toolName: 'Agent', arguments: {}, status: 'completed', subagent: { agentId: 'sub_2', depth: 2, status: 'completed', finalOutput: 'Nested ok' } }],
        },
      },
    ],
  };
}

test('TurnTrajectoryAccumulator preserves and recursively merges nested subagent trees across tool_call_update', () => {
  const acc = new TurnTrajectoryAccumulator();
  for (const ev of buildNestedTurnEvents()) acc.applyEvent(ev);
  const { trajectory } = acc.buildMeta('2026-12-04T10:00:05.000Z');
  const rootCall = trajectory.toolCalls[0];
  assert.equal(rootCall?.subagent?.subagentType, 'lo-scout');
  assert.equal(rootCall?.subagent?.harness, 'claude-code');
  assert.equal(rootCall?.subagent?.prompt, 'Inspect code');
  assert.equal(rootCall?.subagent?.thinking, 'D1 thinking');
  assert.equal(rootCall?.subagent?.textBuffer, 'D1 prose');
  assert.equal(rootCall?.subagent?.finalOutput, 'D1 final');
  assert.equal(rootCall?.subagent?.durationMs, 3000);
  const childD2 = rootCall?.subagent?.toolCalls?.[0];
  assert.equal(childD2?.subagent?.depth, 2);
  assert.equal(childD2?.subagent?.parentToolCallId, 'tc_root');
  assert.equal(childD2?.subagent?.agentId, 'agent_2');
  assert.equal(childD2?.subagent?.finalOutput, 'D2 final');
});

test('buildCompletedTurnMeta retains subagent trajectories for dedicated partner chats and truncates >4KB non-subagent output', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-meta-keep-'));
  try {
    const rawFile = path.join(tmpRoot, 'proj', 'ext-1.jsonl');
    fs.mkdirSync(path.dirname(rawFile), { recursive: true });
    fs.writeFileSync(rawFile, '{"type":"user"}\n', 'utf8');

    const meta = buildCompletedTurnMeta({
      store: { getConversation: () => ({ cwd: '/repo', dedicatedPartnerId: 'cindy' }) },
      conversationId: 'conv_ded',
      partnerId: 'cindy',
      harness: 'claude-code',
      externalSessionId: 'ext-1',
      turnId: 'turn-sub-1',
      trajectory: buildMixedTrajectory(),
      roots: { claudeProjectsDir: tmpRoot },
    });

    const retained = meta.trajectory as MessageTrajectoryMeta | undefined;
    assert.ok(retained);
    assert.equal(retained.thinking, 'Main thinking');
    assert.equal(retained.toolCalls.length, 2);
    const truncatedOut = String(retained.toolCalls[0]?.output ?? '');
    assert.ok(truncatedOut.length < 4200 && truncatedOut.endsWith('...[truncated]'));
    assert.equal(retained.toolCalls[1]?.subagent?.finalOutput, 'Worker completed');
    assert.equal(retained.toolCalls[1]?.subagent?.toolCalls?.[0]?.subagent?.finalOutput, 'Nested ok');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
