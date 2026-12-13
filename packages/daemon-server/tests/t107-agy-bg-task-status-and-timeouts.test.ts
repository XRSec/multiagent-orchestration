/**
 * Purpose: Track T107 backend unit tests for AGY background-task status tracking and global --test-timeout guardrails.
 * Context: Reproduces the T103 false-completed incident across both transcript parsers and validates timeout config contracts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t107-agy-bg-task-status-and-timeouts.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAgySubagentTranscriptJsonl as parseFromResolver } from '../src/imports/agy-subagent-resolver.ts';
import { parseAgySubagentTranscriptJsonl as parseFromParser } from '../src/imports/agy-subagent-transcript-parser.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function buildT103RunningTrace(): string {
  const steps = [
    {
      type: 'USER_INPUT',
      created_at: '2026-12-11T18:10:00.000Z',
      content: 'Implement T103 mobile client and run targeted tests.',
    },
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T18:11:00.000Z',
      model: 'gemini-4-hydrogen',
      tool_calls: [{ id: 'tc-bg-117', name: 'run_command', args: { CommandLine: 'node --test tests/t103.test.ts' } }],
    },
    {
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-11T18:11:06.000Z',
      content: 'Command still running. Tool is running as a background task with task id: conv-sub-85077055/task-117',
    },
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T18:11:08.000Z',
      content: 'Running targeted verification; waiting for the background task to complete.',
    },
  ];
  return steps.map((s) => JSON.stringify(s)).join('\n');
}

describe('T107 AGY subagent background-task status tracking', () => {
  it('keeps both parsers in running state when a background task has not finished, even after 30 minutes', () => {
    const raw = buildT103RunningTrace();
    const mtimeMs = Date.parse('2026-12-11T18:11:08.000Z');
    const nowMs = mtimeMs + 30 * 60 * 1000;

    for (const [label, parser] of [
      ['agy-subagent-resolver', parseFromResolver],
      ['agy-subagent-transcript-parser', parseFromParser],
    ] as const) {
      const parsed = parser(raw, { mtimeMs, nowMs });
      assert.equal(parsed.status, 'running', `${label}: status must stay running while task-117 is active`);
      assert.equal(parsed.isLikelyRunning, true, `${label}: isLikelyRunning must be true`);
      assert.equal(parsed.toolCalls.length, 1, `${label}: should preserve tool call`);
      assert.equal(parsed.toolCalls[0]?.status, 'running', `${label}: task-117 toolCall must stay running`);
    }
  });

  it('transitions to completed once SYSTEM_MESSAGE reports task completion and final PLANNER_RESPONSE lands', () => {
    const completionSteps = [
      {
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-11T18:12:00.000Z',
        content: 'Task id "conv-sub-85077055/task-117" finished with result:\nCommand exited with code 0.\n# pass 12\n# fail 0',
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T18:12:04.000Z',
        content: '<worker_handoff><status>DONE</status></worker_handoff>',
      },
    ];
    const raw = `${buildT103RunningTrace()}\n${completionSteps.map((s) => JSON.stringify(s)).join('\n')}`;
    const mtimeMs = Date.parse('2026-12-11T18:12:04.000Z');
    const nowMs = mtimeMs + 60_000;

    for (const [label, parser] of [
      ['agy-subagent-resolver', parseFromResolver],
      ['agy-subagent-transcript-parser', parseFromParser],
    ] as const) {
      const parsed = parser(raw, { mtimeMs, nowMs });
      assert.equal(parsed.status, 'completed', `${label}: status should transition to completed`);
      assert.equal(parsed.isLikelyRunning, false, `${label}: isLikelyRunning should be false`);
      assert.equal(parsed.toolCalls[0]?.status, 'completed', `${label}: toolCall should transition to completed`);
      assert.match(parsed.toolCalls[0]?.output ?? '', /finished with result/i);
    }
  });

  it('marks background task toolCall as failed when completion SYSTEM_MESSAGE reports non-zero exit', () => {
    const failStep = {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-11T18:12:10.000Z',
      content: 'Task id "conv-sub-85077055/task-117" finished with result:\nCommand exited with code 1.',
    };
    const raw = `${buildT103RunningTrace()}\n${JSON.stringify(failStep)}`;
    const mtimeMs = Date.parse('2026-12-11T18:12:10.000Z');
    const nowMs = mtimeMs + 60_000;

    for (const [label, parser] of [
      ['agy-subagent-resolver', parseFromResolver],
      ['agy-subagent-transcript-parser', parseFromParser],
    ] as const) {
      const parsed = parser(raw, { mtimeMs, nowMs });
      assert.equal(parsed.status, 'failed', `${label}: non-zero exit should surface failed`);
      assert.equal(parsed.isLikelyRunning, false, `${label}: no active bg tasks remain`);
      assert.equal(parsed.toolCalls[0]?.status, 'failed', `${label}: toolCall status should be failed`);
    }
  });

  it('preserves FIFO matching when subsequent synchronous tool calls run while a background task is active', () => {
    const extraSteps = [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T18:11:20.000Z',
        tool_calls: [{ id: 'tc-sync-2', name: 'read_file', args: { Path: 'README.md' } }],
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-11T18:11:21.000Z',
        content: 'README content ok',
      },
    ];
    const raw = `${buildT103RunningTrace()}\n${extraSteps.map((s) => JSON.stringify(s)).join('\n')}`;
    const mtimeMs = Date.parse('2026-12-11T18:11:21.000Z');
    const nowMs = mtimeMs + 60_000;

    const parsed = parseFromResolver(raw, { mtimeMs, nowMs });
    assert.equal(parsed.status, 'running');
    assert.equal(parsed.toolCalls.length, 2);
    assert.equal(parsed.toolCalls[0]?.status, 'running');
    assert.equal(parsed.toolCalls[1]?.status, 'completed');
  });
});

describe('T107 global node --test timeout and SOUL guardrails', () => {
  it('enforces --test-timeout=60000 in all three package test scripts and verify-all.mjs', async () => {
    for (const pkg of ['agent-bridge', 'daemon-server', 'web-ui']) {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', pkg, 'package.json'), 'utf8'));
      assert.match(pkgJson.scripts.test, /--test-timeout=\d+/, `${pkg} test script must set --test-timeout`);
    }
    const verifyMod = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'verify-all.mjs')).href)) as {
      buildVerifyPlan(opts?: { repoRoot?: string; listTests?: (d: string) => string[] }): {
        stage2: Array<{ id: string; args: string[] }>;
      };
    };
    const plan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, listTests: () => ['tests/sample.test.ts'] });
    for (const step of plan.stage2) {
      assert.ok(
        step.args.some((arg) => /^--test-timeout=\d+$/.test(arg)),
        `${step.id} must pass --test-timeout`,
      );
    }
  });

  it('documents test-timeout and disconnectSse hygiene in bundled lead-code SOUL.md', () => {
    const soul = fs.readFileSync(
      path.join(REPO_ROOT, 'packages', 'daemon-server', 'bundled-partners', 'lead-code', 'SOUL.md'),
      'utf8',
    );
    assert.match(soul, /--test-timeout=60000/);
    assert.match(soul, /disconnectSse\(\)/);
  });
});
