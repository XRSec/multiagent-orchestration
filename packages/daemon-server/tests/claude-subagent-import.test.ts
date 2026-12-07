/**
 * Purpose: Unit tests for Claude Code subagent transcript resolution, <task-notification> parsing, and AGY subagent parity.
 * Context: Verifies subagents/agent-<id>.jsonl, subagents/workflows/<workflowId>/agent-<id>.jsonl, isSidechain preservation, and async handoffs.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/claude-subagent-import.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseAntigravityTranscript } from '../src/imports/antigravity-transcript.ts';
import { parseClaudeSession, scanClaudeCandidates } from '../src/imports/claude-source.ts';
import { parseTaskNotificationBlocks } from '../src/imports/claude-subagent.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-claude-subagent-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Claude subagent transcript & task-notification import', () => {
  it('resolves direct subagents/agent-<id>.jsonl with isSidechain:true and workflow subagents/workflows/wf_1/agent-<id>.jsonl', () => {
    const root = makeTempDir();
    const projectDir = path.join(root, 'proj-1');
    const sessionId = 'sess-main-1';
    const sessionPath = path.join(projectDir, `${sessionId}.jsonl`);

    writeJsonl(sessionPath, [
      {
        type: 'user',
        timestamp: '2026-12-03T10:00:00.000Z',
        message: { role: 'user', content: 'Inspect the codebase using two subagents.' },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-03T10:00:01.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [
            {
              type: 'tool_use',
              id: 'tu_agent_direct',
              name: 'Agent',
              input: { subagent_type: 'Explore', description: 'Scan direct files' },
            },
            {
              type: 'tool_use',
              id: 'tu_agent_wf',
              name: 'Task',
              input: { subagent_type: 'Plan', description: 'Scan workflow files' },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-03T10:00:05.000Z',
        toolUseResult: {
          agentId: 'sub_direct_1',
          resolvedModel: 'claude-haiku-4-5',
          status: 'completed',
          description: 'Direct explore result',
        },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_agent_direct', content: 'Direct subagent finished.' }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-03T10:00:09.000Z',
        toolUseResult: {
          agentId: 'sub_wf_2',
          status: 'completed',
        },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_agent_wf', content: 'Workflow subagent finished.' }],
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-03T10:00:10.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Both subagents completed.' }] },
      },
    ]);

    writeJsonl(path.join(projectDir, sessionId, 'subagents', 'agent-sub_direct_1.jsonl'), [
      { type: 'progress', timestamp: '2026-12-03T10:00:01.500Z', data: { step: 1 } },
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-03T10:00:02.000Z',
        message: {
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [
            { type: 'thinking', thinking: 'Checking package.json first.' },
            { type: 'tool_use', id: 'sub_tc_1', name: 'Read', input: { file_path: '/tmp/a.ts' } },
          ],
        },
      },
      {
        type: 'user',
        isSidechain: true,
        timestamp: '2026-12-03T10:00:03.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'sub_tc_1', content: 'export const x = 1;' }],
        },
      },
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-03T10:00:04.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found export const x = 1 in a.ts.' }],
        },
      },
    ]);

    writeJsonl(path.join(projectDir, sessionId, 'subagents', 'workflows', 'wf_1', 'agent-sub_wf_2.jsonl'), [
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-03T10:00:06.000Z',
        requestedModel: 'claude-opus-4-6',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Workflow plan ready.' }],
        },
      },
    ]);

    const candidates = scanClaudeCandidates(root);
    assert.equal(candidates.length, 1);
    const bundle = parseClaudeSession(candidates[0]);
    assert.equal(bundle.messages.length, 2);
    const partnerMsg = bundle.messages[1];
    assert.equal(partnerMsg.senderKind, 'partner');
    const calls = partnerMsg.meta?.trajectory?.toolCalls ?? [];
    assert.equal(calls.length, 2);

    const directCall = calls[0];
    assert.equal(directCall.subagent?.agentId, 'sub_direct_1');
    assert.equal(directCall.subagent?.subagentType, 'Explore');
    assert.equal(directCall.subagent?.description, 'Direct explore result');
    assert.equal(directCall.subagent?.model, 'claude-haiku-4-5');
    assert.equal(directCall.subagent?.status, 'completed');
    assert.equal(directCall.subagent?.durationMs, 2000);
    assert.equal(directCall.subagent?.thinking, 'Checking package.json first.');
    assert.equal(directCall.subagent?.finalOutput, 'Found export const x = 1 in a.ts.');
    assert.equal(directCall.subagent?.toolCalls?.length, 1);
    assert.equal(directCall.subagent?.toolCalls?.[0].toolName, 'Read');
    assert.equal(directCall.subagent?.toolCalls?.[0].output, 'export const x = 1;');

    const wfCall = calls[1];
    assert.equal(wfCall.subagent?.agentId, 'sub_wf_2');
    assert.equal(wfCall.subagent?.subagentType, 'Plan');
    assert.equal(wfCall.subagent?.model, 'claude-opus-4-6');
    assert.equal(wfCall.subagent?.status, 'completed');
    assert.equal(wfCall.subagent?.finalOutput, 'Workflow plan ready.');
  });

  it('updates async subagent status/output from <task-notification> and omits fake user message', () => {
    const root = makeTempDir();
    const projectDir = path.join(root, 'proj-async');
    const sessionPath = path.join(projectDir, 'sess-async.jsonl');

    writeJsonl(sessionPath, [
      {
        type: 'user',
        timestamp: '2026-12-03T11:00:00.000Z',
        message: { role: 'user', content: 'Run background audit.' },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-03T11:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu_async_1',
              name: 'Agent',
              input: { subagent_type: 'research-auditor', description: 'Background audit' },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-03T11:00:02.000Z',
        toolUseResult: {
          agentId: 'async_agent_99',
          status: 'async_launched',
        },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_async_1', content: 'Async agent launched.' }],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-03T11:00:12.000Z',
        message: {
          role: 'user',
          content:
            '<task-notification>\n<task-id>async_agent_99</task-id>\n<status>completed</status>\n<summary>Audit done</summary>\n<result>All 5 checks passed.</result>\n</task-notification>',
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-03T11:00:13.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Audit complete: all 5 checks passed.' }] },
      },
    ]);

    const candidates = scanClaudeCandidates(root);
    assert.equal(candidates.length, 1);
    const bundle = parseClaudeSession(candidates[0]);
    // Only 1 user message + 1 partner message; <task-notification> must NOT emit a user message.
    assert.equal(bundle.messages.length, 2);
    assert.equal(bundle.messages[0].senderKind, 'user');
    assert.equal(bundle.messages[1].senderKind, 'partner');

    const call = bundle.messages[1].meta?.trajectory?.toolCalls[0];
    assert.ok(call);
    assert.equal(call.status, 'completed');
    assert.equal(call.subagent?.agentId, 'async_agent_99');
    assert.equal(call.subagent?.status, 'completed');
    assert.equal(call.subagent?.finalOutput, 'All 5 checks passed.');
    assert.equal(call.subagent?.completedAt, '2026-12-03T11:00:12.000Z');
  });

  it('extracts multiple <task-notification> blocks and preserves remaining user text', () => {
    const parsed = parseTaskNotificationBlocks(
      '<task-notification><task-id>a1</task-id><status>failed</status><summary>Timed out</summary></task-notification>\nPlease summarize.',
    );
    assert.equal(parsed.notifications.length, 1);
    assert.deepEqual(parsed.notifications[0], {
      taskId: 'a1',
      status: 'failed',
      summary: 'Timed out',
    });
    assert.equal(parsed.remainingText, 'Please summarize.');
  });

  it('populates unified call.subagent in Antigravity transcript subagent handoffs', () => {
    const root = makeTempDir();
    const extId = 'agy-conv-1';
    const subagentsDir = path.join(root, 'brain', extId, '.system_generated', 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentsDir, 'sub-1.json'),
      JSON.stringify({ conversationId: 'conv_sub_1', subagentDescriptor: { typeName: 'explorer' } }),
      'utf8',
    );
    const transcriptPath = path.join(root, 'brain', extId, '.system_generated', 'logs', 'transcript_full.jsonl');
    writeJsonl(transcriptPath, [
      { type: 'USER_INPUT', created_at: '2026-12-03T12:00:00.000Z', content: 'Delegate task' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T12:00:01.000Z',
        tool_calls: [{ name: 'spawn_agent', args: { description: 'Explore repo' } }],
      },
      {
        type: 'GENERIC',
        created_at: '2026-12-03T12:00:02.000Z',
        content: '{"conversationId":"conv_sub_1"}',
      },
      {
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-03T12:00:05.000Z',
        content: '[Message] sender=conv_sub_1 content=Found 3 matching files.</SYSTEM_MESSAGE>',
      },
    ]);

    const result = parseAntigravityTranscript({
      transcriptPath,
      rootDir: root,
      source: 'antigravity',
      externalId: extId,
      partnerId: 'default-agy',
      agentName: null,
    });
    const call = result.messages[1]?.meta?.trajectory?.toolCalls[0];
    assert.ok(call?.subagent);
    assert.equal(call.subagent.agentId, 'conv_sub_1');
    assert.equal(call.subagent.subagentType, 'explorer');
    assert.equal(call.subagent.status, 'completed');
    assert.equal(call.subagent.finalOutput, 'Found 3 matching files.');
  });
});
