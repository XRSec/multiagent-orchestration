/**
 * Purpose: Unit tests for T173 detectToolOutputFailure and AgyToolEventNormalizer failure status honesty.
 * Context: Verifies MCP isError, codemode timeout, step error detection, and anti-false-positive exit-code-1 guards.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t173-tool-error-status-honesty.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AgyToolEventNormalizer,
  McpToolResultBucket,
  detectToolOutputFailure,
} from '../src/index.ts';

describe('T173 detectToolOutputFailure', () => {
  it('detects ERROR/FAILED step statuses and non-empty rawStep.error payloads', () => {
    assert.equal(detectToolOutputFailure('ok', { status: 'ERROR' }), true);
    assert.equal(detectToolOutputFailure('ok', { status: ' failed ' }), true);
    assert.equal(detectToolOutputFailure(undefined, { status: 'DONE', error: 'Step timed out' }), true);
    assert.equal(detectToolOutputFailure(undefined, { error: { message: 'Upstream 502' } }), true);
    assert.equal(detectToolOutputFailure(undefined, { error: { code: 'ETIMEDOUT' } }), true);
    assert.equal(detectToolOutputFailure(undefined, { error: { text: 'Socket closed' } }), true);
    assert.equal(detectToolOutputFailure(undefined, { error: { detail: 'Bad request' } }), true);
  });

  it('detects MCP isError/is_error payloads as objects and JSON-serialized strings', () => {
    assert.equal(
      detectToolOutputFailure({ isError: true, content: [{ type: 'text', text: 'failed' }] }),
      true,
    );
    assert.equal(detectToolOutputFailure({ is_error: true, content: 'boom' }), true);
    assert.equal(
      detectToolOutputFailure(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'boom' }] })),
      true,
    );
    assert.equal(detectToolOutputFailure(JSON.stringify({ is_error: true })), true);
  });

  it('detects soft step error and codemode timeout prefixes in strings and MCP content blocks', () => {
    assert.equal(
      detectToolOutputFailure('Encountered error in step execution: Error: TypeError: bad call'),
      true,
    );
    assert.equal(
      detectToolOutputFailure('  Error: mbot_codemode execution timed out after 65000ms'),
      true,
    );
    assert.equal(
      detectToolOutputFailure('  Error: codemode execution timed out after 65000ms'),
      true,
    );
    assert.equal(
      detectToolOutputFailure('codemode execution timed out after 65000ms'),
      true,
    );
    assert.equal(
      detectToolOutputFailure({
        isError: false,
        content: [{ type: 'text', text: 'Encountered error in step execution: upstream failure' }],
      }),
      true,
    );
    assert.equal(
      detectToolOutputFailure([{ type: 'text', text: 'Error: codemode execution timed out after 65000ms' }]),
      true,
    );
  });

  it('never false-positives on normal rg/grep exit code 1 or empty errors', () => {
    assert.equal(
      detectToolOutputFailure('Command exited with code 1.', { status: 'DONE' }),
      false,
    );
    assert.equal(
      detectToolOutputFailure('Command exited with code 2.\nrg: no matches found', { status: 'DONE' }),
      false,
    );
    assert.equal(
      detectToolOutputFailure('const sample = "Encountered error in step execution:";', { status: 'DONE' }),
      false,
    );
    assert.equal(
      detectToolOutputFailure(
        { isError: false, content: [{ type: 'text', text: 'Command exited with code 1.' }] },
        { status: 'DONE', error: '' },
      ),
      false,
    );
    assert.equal(detectToolOutputFailure('ok', { status: 'DONE', error: {} }), false);
    assert.equal(detectToolOutputFailure('ok', { status: 'DONE', error: { message: '   ' } }), false);
  });
});

describe('T173 AgyToolEventNormalizer post-bucket error upgrade', () => {
  it('upgrades completed MCP call to failed when McpToolResultBucket returns isError: true', () => {
    const bucket = new McpToolResultBucket();
    bucket.record({
      serverName: 'mbot-runtime',
      toolName: 'mbot_codemode',
      args: { code: 'throw 1' },
      result: {
        content: [{ type: 'text', text: 'Error: mbot_codemode execution timed out after 65000ms' }],
        isError: true,
      },
    });
    const normalizer = new AgyToolEventNormalizer({
      allowedServerNames: ['mbot-runtime'],
      resultBucket: bucket,
    });

    const running = normalizer.normalize({
      toolCallId: 'tc-codemode-1',
      name: 'call_mcp_tool',
      status: 'running',
      rawInput: {
        ServerName: 'mbot-runtime',
        ToolName: 'mbot_codemode',
        Arguments: { code: 'throw 1', toolSummary: 'running mbot_codemode' },
      },
    });
    assert.equal(running.status, 'running');

    const completed = normalizer.normalize({
      toolCallId: 'tc-codemode-1',
      status: 'completed',
    });
    assert.equal(completed.status, 'failed');
    assert.deepEqual(completed.output, {
      content: [{ type: 'text', text: 'Error: mbot_codemode execution timed out after 65000ms' }],
      isError: true,
    });

    const trailing = normalizer.normalize({ toolCallId: 'tc-codemode-1' });
    assert.equal(trailing.status, 'failed');
  });

  it('keeps pending/running/failed intact and keeps exit-code-1 native commands completed', () => {
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: ['mbot-runtime'] });

    const pending = normalizer.normalize({
      toolCallId: 'tc-pending',
      name: 'run_command',
      status: 'pending',
    });
    assert.equal(pending.status, 'pending');

    const grepExitOne = normalizer.normalize({
      toolCallId: 'tc-grep',
      name: 'run_command',
      status: 'completed',
      rawInput: { CommandLine: 'rg needle src/' },
      rawOutput: 'Command exited with code 1.',
    });
    assert.equal(grepExitOne.status, 'completed');

    const explicitFail = normalizer.normalize({
      toolCallId: 'tc-fail',
      name: 'run_command',
      status: 'failed',
      rawOutput: 'ok',
    });
    assert.equal(explicitFail.status, 'failed');
  });
});
