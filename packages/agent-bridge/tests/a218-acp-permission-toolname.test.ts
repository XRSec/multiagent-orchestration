/**
 * Purpose: Regression tests for A-218 ACP permission toolName sanitization, ask_question detection, and spawn_harness permissionMode docs/contracts.
 * Context: Prevents multi-line/oversized rawToolCall.title strings from polluting toolName while preserving full summary and question detection.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a218-acp-permission-toolname.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  CODEMODE_TOOL_SCHEMAS,
  createCodemodeHarnessTools,
  type ManagedHarnessListItem,
  type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessToolBridge,
} from '../src/index.ts';
import { AcpPermissionGate, type PermissionTurnEventPayload } from '../src/harness/acp-permission-gate.ts';
import { parsePermissionRequestMeta, sanitizePermissionToolName } from '../src/harness/acp-permission-helpers.ts';

const HEREDOC_LINES = [
  "python3 - <<'EOF'",
  ...Array.from({ length: 59 }, (_, i) => `print("line_${i}_${'x'.repeat(35)}")`),
  'EOF',
];
const HEREDOC_TITLE = HEREDOC_LINES.join('\n');

describe('A-218: ACP permission toolName sanitization & question detection', () => {
  it('prefers canonical short identifiers (name/toolName/kind) over rawToolCall.title while keeping full title in summary', async () => {
    assert.ok(HEREDOC_TITLE.length > 2_000);
    assert.equal(HEREDOC_TITLE.split('\n').length, 61);

    const byCallName = parsePermissionRequestMeta({
      toolCall: { name: 'run_command', kind: 'execute', title: HEREDOC_TITLE },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.equal(byCallName.toolName, 'run_command');
    assert.equal(byCallName.summary, HEREDOC_TITLE);

    const byTopToolName = parsePermissionRequestMeta({
      toolName: 'bash',
      toolCall: { kind: 'execute', title: HEREDOC_TITLE },
    });
    assert.equal(byTopToolName.toolName, 'bash');
    assert.equal(byTopToolName.summary, HEREDOC_TITLE);

    const byKind = parsePermissionRequestMeta({
      toolCall: { kind: 'execute', title: HEREDOC_TITLE },
    });
    assert.equal(byKind.toolName, 'execute');
    assert.equal(byKind.summary, HEREDOC_TITLE);

    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'ask', emitEvent: (ev) => events.push(ev) });
    const pending = gate.handleServerRequest('session/request_permission', {
      toolCall: { kind: 'execute', title: HEREDOC_TITLE },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    const reqEv = events.at(-1);
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    assert.equal(reqEv.toolName, 'execute');
    assert.equal(reqEv.summary, HEREDOC_TITLE);
    await gate.respondPermission({ requestId: reqEv.requestId, optionId: 'allow_once' });
    assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  });

  it('bounds fallback rawToolCall.title to a single-line <= 64-char identifier when no canonical name/kind exists', () => {
    const fallbackHeredoc = parsePermissionRequestMeta({ toolCall: { title: HEREDOC_TITLE } });
    assert.equal(fallbackHeredoc.toolName, "python3 - <<'EOF'");
    assert.ok(!/[\r\n]/.test(fallbackHeredoc.toolName));
    assert.ok(fallbackHeredoc.toolName.length <= 64);
    assert.equal(fallbackHeredoc.summary, HEREDOC_TITLE);

    const longSingleLine = `bash -c "${'a'.repeat(120)}"`;
    const fallbackLong = parsePermissionRequestMeta({ toolCall: { title: longSingleLine } });
    assert.equal(fallbackLong.toolName.length, 64);
    assert.ok(fallbackLong.toolName.endsWith('...'));
    assert.equal(fallbackLong.summary, longSingleLine);

    assert.equal(sanitizePermissionToolName('  \n\t '), 'unknown_tool');
    assert.equal(sanitizePermissionToolName('read_file'), 'read_file');
  });

  it('preserves ask_question and interactive question detection across rawToolCall.name, toolName, kind, and title', async () => {
    const titleOnlyAsk = parsePermissionRequestMeta({
      toolCall: { kind: 'other', title: 'ask_question' },
      options: [{ optionId: 'opt_a', name: 'Option A', kind: 'allow_once' }],
    });
    assert.equal(titleOnlyAsk.toolName, 'other');
    assert.equal(titleOnlyAsk.isUserQuestion, true);

    const mcpTitleAsk = parsePermissionRequestMeta({
      toolCall: { kind: 'other', title: 'mcp__mbot_runtime__ask_question' },
    });
    assert.equal(mcpTitleAsk.isUserQuestion, true);

    const mcpPrefixedShortTitle = parsePermissionRequestMeta({
      toolCall: { name: 'mcp__mbot_runtime__ask_question', title: 'ask_question' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.equal(mcpPrefixedShortTitle.toolName, 'ask_question');
    assert.equal(mcpPrefixedShortTitle.summary, 'ask_question');
    assert.equal(mcpPrefixedShortTitle.isUserQuestion, true);

    const mcpTopToolNameShortTitle = parsePermissionRequestMeta({
      toolName: 'mcp__mbot_runtime__ask_question',
      toolCall: { title: 'ask_question' },
    });
    assert.equal(mcpTopToolNameShortTitle.toolName, 'ask_question');
    assert.equal(mcpTopToolNameShortTitle.isUserQuestion, true);

    const mcpPrefixedHeredoc = parsePermissionRequestMeta({
      toolCall: { name: 'mcp__mbot_runtime__run_command', kind: 'execute', title: HEREDOC_TITLE },
    });
    assert.equal(mcpPrefixedHeredoc.toolName, 'mcp__mbot_runtime__run_command');
    assert.equal(mcpPrefixedHeredoc.summary, HEREDOC_TITLE);

    const mcpPrefixedProseTitle = parsePermissionRequestMeta({
      toolCall: { name: 'mcp__mbot_runtime__ask_question', title: 'Ask user a question' },
    });
    assert.equal(mcpPrefixedProseTitle.toolName, 'mcp__mbot_runtime__ask_question');
    assert.equal(mcpPrefixedProseTitle.isUserQuestion, true);

    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({
      policy: 'auto-allow',
      userQuestionPolicy: 'block_to_lead',
      emitEvent: (ev) => events.push(ev),
    });
    const res = await gate.handleServerRequest('session/request_permission', {
      toolCall: { kind: 'other', title: 'ask_question' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    const resolved = events.at(-1);
    assert.ok(resolved && resolved.kind === 'permission_resolved');
    assert.equal(resolved.reason, 'user_question_blocked_to_lead');
  });

  it('documents spawn_harness permissionMode inheritance and exposes permissionMode in codemode harness types', async () => {
    assert.match(CODEMODE_TOOL_SCHEMAS.spawn_harness.description, /Omitting permissionMode inherits/i);
    assert.match(CODEMODE_TOOL_SCHEMAS.spawn_harness.description, /accept-edits.*default/i);
    assert.match(CODEMODE_TOOL_SCHEMAS.spawn_harness.returns ?? '', /permissionMode/);
    assert.match(CODEMODE_TOOL_SCHEMAS.read_harness.returns ?? '', /permissionMode/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /omitting permissionMode inherits/i);

    const bridge: ManagedHarnessToolBridge = {
      async spawnHarness(): Promise<ManagedHarnessSpawnResult> {
        return {
          runId: 'r1', daemonSessionId: 'ds1', harness: 'agy', role: 'worker', title: 't',
          resolvedModel: 'flash', modelSource: 'explicit', permissionMode: 'bypass', status: 'running', brokerManaged: true,
        };
      },
      async waitHarnesses() { return []; },
      async listHarnesses(): Promise<ManagedHarnessListItem[]> {
        return [{
          runId: 'r1', daemonSessionId: 'ds1', harness: 'agy', role: 'worker', title: 't',
          resolvedModel: 'flash', permissionMode: 'bypass', status: 'running', brokerManaged: true,
          contextTokens: 0, durationMs: null, startedAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
        }];
      },
      async readHarness(): Promise<ManagedHarnessReadResult> {
        return {
          runId: 'r1', daemonSessionId: 'ds1', harness: 'agy', role: 'worker', title: 't',
          resolvedModel: 'flash', modelSource: 'explicit', permissionMode: 'accept-edits', status: 'running',
          brokerManaged: true, contextTokens: 0, durationMs: null, toolCallCount: 0, recentToolCalls: [],
          thinkingTail: '', textTail: '', finalOutput: null, errorMessage: null,
        };
      },
      async steerHarness({ runId }) { return { runId, ok: true, outcome: 'injected' }; },
      async abortHarness({ runId }) { return { runId, ok: true, status: 'aborted' }; },
    };

    const tools = createCodemodeHarnessTools(bridge);
    assert.equal((await tools.spawn_harness({ prompt: 'work' })).permissionMode, 'bypass');
    assert.equal((await tools.list_harnesses())[0]?.permissionMode, 'bypass');
    assert.equal((await tools.read_harness({ runId: 'r1' })).permissionMode, 'accept-edits');
  });
});
