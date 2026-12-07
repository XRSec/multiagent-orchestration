/**
 * Purpose: Unit tests for recursive historical Claude Code subagent JSONL loading (Depth 1 -> Depth 2+ & cycle guard).
 * Context: Verifies loadClaudeSubagentTrajectory attaches nested child.subagent trees up to maxDepth = 5 safely.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/subagent-recursive-import.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { loadClaudeSubagentTrajectory } from '../src/imports/claude-subagent.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-rec-subagent-'));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

function makeDelegateEntries(toolCallId: string, toolName: string, childAgentId: string, subagentType: string): unknown[] {
  return [
    {
      type: 'assistant',
      timestamp: '2026-12-04T10:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolCallId, name: toolName, input: { subagent_type: subagentType } }] },
    },
    {
      type: 'user',
      timestamp: '2026-12-04T10:00:02.000Z',
      toolUseResult: { agentId: childAgentId, status: 'completed' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCallId, content: 'done' }] },
    },
  ];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test('loads Depth 1 -> Depth 2 -> Depth 3 nested subagent JSONL trees', () => {
  const root = makeTempDir();
  const sessionPath = path.join(root, 'sess-rec.jsonl');
  const subDir = path.join(root, 'sess-rec', 'subagents');

  writeJsonl(path.join(subDir, 'agent-d1.jsonl'), [
    ...makeDelegateEntries('tc_d1_agent', 'Agent', 'd2', 'lo-worker'),
    { type: 'assistant', timestamp: '2026-12-04T10:00:06.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'D1 summary' }] } },
  ]);
  writeJsonl(path.join(subDir, 'agent-d2.jsonl'), makeDelegateEntries('tc_d2_task', 'Task', 'd3', 'lo-gate'));
  writeJsonl(path.join(subDir, 'agent-d3.jsonl'), [
    { type: 'assistant', timestamp: '2026-12-04T10:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Gate PASS' }] } },
  ]);

  const d1 = loadClaudeSubagentTrajectory(sessionPath, 'd1', { subagentType: 'lo-scout', status: 'completed' });
  assert.equal(d1.depth, 1);
  assert.equal(d1.finalOutput, 'D1 summary');
  const d2 = d1.toolCalls?.[0]?.subagent;
  assert.equal(d2?.agentId, 'd2');
  assert.equal(d2?.depth, 2);
  assert.equal(d2?.parentToolCallId, 'tc_d1_agent');
  const d3 = d2?.toolCalls?.[0]?.subagent;
  assert.equal(d3?.agentId, 'd3');
  assert.equal(d3?.depth, 3);
  assert.equal(d3?.finalOutput, 'Gate PASS');
});

test('guards against cycles and enforces maxDepth = 5', () => {
  const root = makeTempDir();
  const cycleSess = path.join(root, 'sess-cycle.jsonl');
  const cycleSubDir = path.join(root, 'sess-cycle', 'subagents');
  writeJsonl(path.join(cycleSubDir, 'agent-a.jsonl'), makeDelegateEntries('tc_ab', 'Agent', 'b', 'worker-b'));
  writeJsonl(path.join(cycleSubDir, 'agent-b.jsonl'), makeDelegateEntries('tc_ba', 'Agent', 'a', 'worker-a'));

  const res = loadClaudeSubagentTrajectory(cycleSess, 'a', { status: 'completed' });
  assert.equal(res.agentId, 'a');
  assert.equal(res.toolCalls?.[0]?.subagent?.agentId, 'b');
  assert.equal(res.toolCalls?.[0]?.subagent?.toolCalls?.[0]?.subagent, undefined);

  const deepSess = path.join(root, 'sess-deep.jsonl');
  const deepSubDir = path.join(root, 'sess-deep', 'subagents');
  for (let d = 1; d <= 6; d += 1) {
    writeJsonl(path.join(deepSubDir, `agent-n${d}.jsonl`), makeDelegateEntries(`tc_${d}`, 'Agent', `n${d + 1}`, 'worker'));
  }
  const d1 = loadClaudeSubagentTrajectory(deepSess, 'n1', { status: 'completed' });
  const d5 = d1.toolCalls?.[0]?.subagent?.toolCalls?.[0]?.subagent?.toolCalls?.[0]?.subagent?.toolCalls?.[0]?.subagent;
  assert.equal(d5?.agentId, 'n5');
  assert.equal(d5?.depth, 5);
  assert.equal(d5?.toolCalls?.[0]?.subagent, undefined);
});
