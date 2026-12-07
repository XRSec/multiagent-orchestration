/**
 * Purpose: Unit and HTTP integration tests for live Claude CLI subagent session resolution and JSONL parsing.
 * Context: Tests sessionId/--resume lookup, redirect JSON + --no-session-persistence fallback, task_brief correlation, and POST /api/subagents/claude-session.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/claude-cli-subagent-resolver.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  encodeClaudeProjectDirName,
  extractRedirectJsonPath,
  extractResumeSessionId,
  resolveClaudeCliSubagentSession,
} from '../src/imports/claude-cli-subagent-resolver.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-claude-live-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[], trailingIncomplete = ''): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n' + trailingIncomplete;
  fs.writeFileSync(filePath, body, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Claude CLI subagent session resolver', () => {
  it('encodes project dirs and extracts --resume and redirect JSON paths safely', () => {
    assert.equal(
      encodeClaudeProjectDirName('/Users/xr/IDEA.localized/multiagent-orchestration'),
      '-Users-xr-IDEA-localized-multiagent-orchestration',
    );
    const uuid = 'ff1194c5-c9b3-4dbd-a2c4-c6a5740ed4b6';
    assert.equal(extractResumeSessionId(`claude -p --resume ${uuid} "continue"`), uuid);
    assert.equal(
      extractRedirectJsonPath('claude -p "hi" 2> /tmp/err.json > out/result.json', '/tmp/work'),
      path.resolve('/tmp/work', 'out/result.json'),
    );
    assert.equal(extractRedirectJsonPath('claude -p "hi" 2> /tmp/only-err.json', '/tmp/work'), undefined);
  });

  it('resolves explicit sessionId / --resume live in-flight JSONL with thinking, running tool, nested subagent, and partial EOF', () => {
    const root = makeTempDir();
    const claudeProjectsDir = path.join(root, 'projects');
    const cwd = '/Users/xr/IDEA.localized/sample-app';
    const sessionId = '11111111-2222-3333-4444-555555555555';
    const projectDir = path.join(claudeProjectsDir, encodeClaudeProjectDirName(cwd));
    const sessionPath = path.join(projectDir, `${sessionId}.jsonl`);
    const subagentPath = path.join(projectDir, sessionId, 'subagents', 'agent-sub_nested_1.jsonl');

    writeJsonl(subagentPath, [
      { type: 'user', timestamp: '2026-12-04T10:00:02.000Z', message: { role: 'user', content: 'Inspect files' } },
      {
        type: 'assistant',
        timestamp: '2026-12-04T10:00:04.000Z',
        message: {
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [
            { type: 'thinking', thinking: 'Nested subagent checking package.json' },
            { type: 'text', text: 'Nested scan complete' },
          ],
        },
      },
    ]);

    writeJsonl(
      sessionPath,
      [
        { type: 'agent-setting', agentSetting: 'lo-worker', sessionId },
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '2026-12-04T10:00:00.000Z',
          sessionId,
          content: '<task_brief>\n- JOB_ID: [job-live-test] Run live test\n</task_brief>',
        },
        {
          type: 'assistant',
          timestamp: '2026-12-04T10:00:01.000Z',
          message: {
            id: 'msg_1',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: [
              { type: 'thinking', thinking: 'First I will launch a nested Agent and then run Read.' },
              {
                type: 'tool_use',
                id: 'tu_agent_1',
                name: 'Agent',
                input: { subagent_type: 'Explore', description: 'Check package.json' },
              },
            ],
          },
        },
        {
          type: 'user',
          timestamp: '2026-12-04T10:00:05.000Z',
          toolUseResult: { agentId: 'sub_nested_1', status: 'completed' },
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_agent_1', content: '{"agentId":"sub_nested_1"}' }],
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-04T10:00:06.000Z',
          message: {
            id: 'msg_2',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: [
              { type: 'thinking', thinking: 'Now reading source file live.' },
              { type: 'tool_use', id: 'tu_read_live', name: 'Read', input: { file_path: '/tmp/foo.ts' } },
            ],
          },
        },
      ],
      '{"type":"assistant","partial_unclosed":true',
    );

    const snapshot = resolveClaudeCliSubagentSession(
      { cwd, command: `claude -p --resume ${sessionId} "continue"` },
      { claudeProjectsDir, nowMs: fs.statSync(sessionPath).mtimeMs + 1_000 },
    );

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.source, 'jsonl');
    assert.equal(snapshot.sessionId, sessionId);
    assert.equal(snapshot.agentType, 'lo-worker');
    assert.equal(snapshot.model, 'claude-sonnet-4-6');
    assert.equal(snapshot.isLikelyRunning, true);
    assert.equal(snapshot.status, 'running');
    assert.equal(snapshot.turnCount, 2);
    assert.match(snapshot.thinking ?? '', /launch a nested Agent/);
    assert.match(snapshot.thinking ?? '', /Now reading source file live/);
    assert.equal(snapshot.toolCalls.length, 2);
    assert.equal(snapshot.toolCalls[0].status, 'completed');
    assert.equal(snapshot.toolCalls[0].subagent?.agentId, 'sub_nested_1');
    assert.equal(snapshot.toolCalls[0].subagent?.finalOutput, 'Nested scan complete');
    assert.equal(snapshot.toolCalls[1].toolName, 'Read');
    assert.equal(snapshot.toolCalls[1].status, 'running');
  });

  it('correlates session by JOB_ID bracket tag, agentSetting, and startedAt across multiple candidates', () => {
    const root = makeTempDir();
    const claudeProjectsDir = path.join(root, 'projects');
    const cwd = '/Users/xr/workspace/demo';
    const projectDir = path.join(claudeProjectsDir, encodeClaudeProjectDirName(cwd));
    const decoyPath = path.join(projectDir, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl');
    const targetPath = path.join(projectDir, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl');

    writeJsonl(decoyPath, [
      { type: 'agent-setting', agentSetting: 'lo-scout', sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-12-04T11:00:00.000Z',
        content: '<task_brief>\n- JOB_ID: [job-other-task] Unrelated\n</task_brief>',
      },
      {
        type: 'assistant',
        timestamp: '2026-12-04T11:00:05.000Z',
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Wrong session' }] },
      },
    ]);

    writeJsonl(targetPath, [
      { type: 'agent-setting', agentSetting: 'lo-worker', sessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-12-04T11:05:10.000Z',
        content: '<task_brief>\n- JOB_ID: [job-t6-sample] Implement feature X cleanly\n</task_brief>',
      },
      {
        type: 'assistant',
        timestamp: '2026-12-04T11:05:25.000Z',
        message: {
          id: 'msg_done',
          role: 'assistant',
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Feature X implemented and verified.' }],
        },
      },
    ]);

    const snapshot = resolveClaudeCliSubagentSession(
      {
        cwd,
        agentType: 'lo-worker',
        promptSnippet: '<task_brief>\n- JOB_ID: [job-t6-sample] Implement feature X cleanly',
        startedAt: '2026-12-04T11:05:08.000Z',
      },
      { claudeProjectsDir, nowMs: fs.statSync(targetPath).mtimeMs + 1_000 },
    );

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.source, 'jsonl');
    assert.equal(snapshot.sessionId, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    assert.equal(snapshot.isLikelyRunning, false);
    assert.equal(snapshot.status, 'completed');
    assert.equal(snapshot.finalOutput, 'Feature X implemented and verified.');
    assert.equal(snapshot.durationMs, 15_000);
  });

  it('falls back to redirect JSON for --no-session-persistence and returns pending when nothing exists yet', () => {
    const root = makeTempDir();
    const claudeProjectsDir = path.join(root, 'projects');
    const redirectPath = path.join(root, 'subagent-out.json');
    fs.writeFileSync(
      redirectPath,
      JSON.stringify({
        session_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        result: 'Completed ephemeral --no-session-persistence run.',
        is_error: false,
        duration_ms: 4200,
      }),
      'utf8',
    );

    const snapshot = resolveClaudeCliSubagentSession(
      {
        cwd: root,
        agentType: 'lo-worker',
        command: `claude -p --no-session-persistence --output-format json "do work" > ${redirectPath}`,
      },
      { claudeProjectsDir },
    );

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.source, 'redirect_json');
    assert.equal(snapshot.sessionId, 'cccccccc-cccc-cccc-cccc-cccccccccccc');
    assert.equal(snapshot.isLikelyRunning, false);
    assert.equal(snapshot.status, 'completed');
    assert.equal(snapshot.finalOutput, 'Completed ephemeral --no-session-persistence run.');
    assert.equal(snapshot.durationMs, 4200);
    assert.equal(snapshot.turnCount, 1);

    const missing = resolveClaudeCliSubagentSession({ cwd: root, sessionId: 'missing-id' }, { claudeProjectsDir });
    assert.equal(missing.available, false);
    assert.equal(missing.status, 'pending');
    assert.equal(missing.isLikelyRunning, false);
  });

  it('serves POST /api/subagents/claude-session via createDaemonHttpServer and validates body schema', async () => {
    const root = makeTempDir();
    const claudeProjectsDir = path.join(root, 'projects');
    const cwd = '/tmp/http-subagent-cwd';
    const sessionId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const sessionPath = path.join(claudeProjectsDir, encodeClaudeProjectDirName(cwd), `${sessionId}.jsonl`);

    writeJsonl(sessionPath, [
      { type: 'agent-setting', agentSetting: 'lo-worker', sessionId },
      { type: 'user', timestamp: '2026-12-04T12:00:00.000Z', message: { role: 'user', content: 'Hello HTTP' } },
      {
        type: 'assistant',
        timestamp: '2026-12-04T12:00:02.000Z',
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'HTTP reply ok' }] },
      },
    ]);

    const mockFacade = {
      getSettings: () => ({ defaultCwd: cwd }),
    } as unknown as DaemonServiceFacade;
    const server = createDaemonHttpServer(mockFacade, {
      port: 0,
      webUiDistDir: false,
      importSourceRoots: { claudeProjectsDir },
    });
    const addr = await server.start();
    try {
      const okRes = await fetch(`${addr.baseUrl}/api/subagents/claude-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ok: boolean; data: { available: boolean; finalOutput?: string; status: string } };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.data.available, true);
      assert.equal(okBody.data.status, 'completed');
      assert.equal(okBody.data.finalOutput, 'HTTP reply ok');

      const badRes = await fetch(`${addr.baseUrl}/api/subagents/claude-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 12345 }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await server.stop();
    }
  });
});
