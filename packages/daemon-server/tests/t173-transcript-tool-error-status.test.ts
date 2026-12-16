/**
 * Purpose: Unit tests for T173 honest tool failure status in offline Antigravity transcript sync.
 * Context: Verifies failed MCP/codemode/step-error GENERIC steps map to 'failed' while exit-code-1 rg/grep stays 'completed'.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t173-transcript-tool-error-status.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/imports/antigravity-transcript.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseAntigravityTranscript } from '../src/imports/antigravity-transcript.ts';

const tempDirs: string[] = [];

function writeSyntheticTranscript(steps: unknown[]): { rootDir: string; transcriptPath: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t173-transcript-'));
  tempDirs.push(rootDir);
  const logsDir = path.join(rootDir, 'brain', 'sess-t173', '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
  fs.writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return { rootDir, transcriptPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T173 parseAntigravityTranscript tool failure status honesty', () => {
  it('marks failed MCP, codemode timeout, and ERROR steps as failed while keeping rg exit code 1 completed', () => {
    const { rootDir, transcriptPath } = writeSyntheticTranscript([
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-15T10:00:00.000Z',
        content: 'Run diagnostics and search repo',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-15T10:00:01.000Z',
        model: 'gemini-2.5-pro',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: { serverName: 'mbot-runtime', toolName: 'codemode', arguments: { code: 'await slow()' } },
          },
          {
            name: 'call_mcp_tool',
            args: { serverName: 'castor', toolName: 'click', arguments: { selector: '#btn' } },
          },
          {
            name: 'run_command',
            args: { CommandLine: 'rg missing_symbol src/' },
          },
          {
            name: 'read_file',
            args: { Path: 'missing.ts' },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-15T10:01:06.000Z',
        content:
          'Created At: 2026-12-15T10:00:01.000Z\nCompleted At: 2026-12-15T10:01:06.000Z\nEncountered error in step execution: Error: codemode execution timed out after 65000ms',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-15T10:01:07.000Z',
        content:
          'Created At: 2026-12-15T10:01:06.500Z\nCompleted At: 2026-12-15T10:01:07.000Z\n{"isError":true,"content":[{"type":"text","text":"Chrome extension is not connected"}]}',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-15T10:01:08.000Z',
        content:
          'Created At: 2026-12-15T10:01:07.500Z\nCompleted At: 2026-12-15T10:01:08.000Z\nCommand exited with code 1.',
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'ERROR',
        error: { message: 'ENOENT: no such file or directory' },
        created_at: '2026-12-15T10:01:09.000Z',
        content: 'Created At: 2026-12-15T10:01:08.500Z\nCompleted At: 2026-12-15T10:01:09.000Z\n',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-15T10:01:10.000Z',
        model: 'gemini-2.5-pro',
        content: 'Finished checks.',
      },
    ]);

    const parsed = parseAntigravityTranscript({
      transcriptPath,
      rootDir,
      source: 'antigravity',
      externalId: 'sess-t173',
      partnerId: 'lead-code',
      agentName: 'lead-code',
    });

    const partnerMsg = parsed.messages.find((m) => m.senderKind === 'partner');
    assert.ok(partnerMsg);
    const toolCalls = partnerMsg.meta?.trajectory?.toolCalls ?? [];
    assert.equal(toolCalls.length, 4);

    assert.equal(toolCalls[0]?.status, 'failed');
    assert.equal(toolCalls[1]?.status, 'failed');
    assert.equal(toolCalls[2]?.status, 'completed');
    assert.equal(toolCalls[3]?.status, 'failed');
  });
});
