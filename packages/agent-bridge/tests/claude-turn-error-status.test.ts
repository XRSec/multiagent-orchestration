/**
 * Purpose: Unit & handle-level tests for Claude turn error status extraction, structured shapes, and secret redaction.
 * Context: Verifies extractTurnError and ClaudeSessionHandle preserve safe HTTP/error status while redacting credentials.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/claude-turn-error-status.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/harness/claude-session-helpers.ts.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ClaudeCodeHarnessAdapter,
  createDefaultBuiltInArtifact,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import { extractTurnError } from '../src/harness/claude-session-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createMockTransport() {
  const handlers = new Set<(frame: Record<string, unknown>) => void>();
  const transport: ClaudeStreamTransport = {
    async send() {},
    onFrame(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };
  return {
    factory: async (_spec: ClaudeSpawnSpec) => transport,
    emit(frame: Record<string, unknown>) {
      for (const h of [...handlers]) h(frame);
    },
  };
}

describe('extractTurnError structured status preservation & redaction', () => {
  it('preserves baseline string result extraction unchanged', () => {
    assert.deepEqual(
      extractTurnError({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'Quota exceeded',
      }),
      { code: 'error_during_execution', message: 'Quota exceeded' },
    );
  });

  it('preserves structured HTTP status & error type from frame and error objects when absent from message text', () => {
    const err400 = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 400,
      error: { type: 'invalid_request_error', message: 'timeout must be <= 60s' },
    });
    assert.equal(err400.code, 'error_during_execution');
    assert.match(err400.message, /\bHTTP 400\b/i);
    assert.match(err400.message, /invalid_request_error/);
    assert.match(err400.message, /timeout must be <= 60s/);

    const err429 = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      statusCode: 429,
      result: 'Upstream request failed',
    });
    assert.equal(err429.code, 'error_during_execution');
    assert.match(err429.message, /\bHTTP 429\b/i);
    assert.match(err429.message, /Upstream request failed/);

    const err503 = extractTurnError({
      type: 'result',
      is_error: true,
      error: { status_code: 503, code: 'service_unavailable', message: 'Backend down' },
    });
    assert.equal(err503.code, 'service_unavailable');
    assert.match(err503.message, /\bHTTP 503\b/i);
    assert.match(err503.message, /Backend down/);
  });

  it('preserves structured status when message only contains an incidental number, and avoids duplicate prefix when already anchored', () => {
    const incidental = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 400,
      result: 'Validation failed at item 400',
    });
    assert.match(incidental.message, /^HTTP 400:/);
    assert.match(incidental.message, /Validation failed at item 400/);

    const alreadyAnchored = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 400,
      result: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"capacity exceeded"}}',
    });
    assert.equal(
      alreadyAnchored.message,
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"capacity exceeded"}}',
    );
  });

  it('handles object items in frame.errors and ignores non-error or out-of-range status numbers', () => {
    const fromErrors = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: [{ status: 503, type: 'overloaded_error', message: 'Overloaded upstream' }],
    });
    assert.equal(fromErrors.message.includes('[object Object]'), false);
    assert.match(fromErrors.message, /\bHTTP 503\b/);
    assert.match(fromErrors.message, /Overloaded upstream/);

    const nonErrorStatus = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 200,
      result: 'Unexpected empty body',
    });
    assert.equal(nonErrorStatus.message, 'Unexpected empty body');
  });

  it('redacts secrets and ignores unsafe request/header/env fields on error frames', () => {
    const extracted = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 401,
      apiKey: 'sk-ant-topsecret-do-not-leak',
      authToken: 'secret-auth-token-999',
      headers: {
        authorization: 'Bearer header-secret-token',
        'x-api-key': 'sk-ant-header-secret',
      },
      result:
        'API Error: 401 Authorization: Bearer live-bearer-12345 x-api-key=sk-ant-api03-abcdef123456 ' +
        'url=https://relay.example.com/v1?api_key=query-secret-99 ya29.oauth-access-token 1//refresh-token-xyz',
    });
    assert.equal(extracted.code, 'error_during_execution');
    assert.match(extracted.message, /API Error: 401/);
    assert.equal(extracted.message.includes('live-bearer-12345'), false);
    assert.equal(extracted.message.includes('sk-ant-api03-abcdef123456'), false);
    assert.equal(extracted.message.includes('query-secret-99'), false);
    assert.equal(extracted.message.includes('ya29.oauth-access-token'), false);
    assert.equal(extracted.message.includes('1//refresh-token-xyz'), false);
    assert.equal(extracted.message.includes('sk-ant-topsecret-do-not-leak'), false);
    assert.equal(extracted.message.includes('header-secret-token'), false);
    assert.match(extracted.message, /Authorization: Bearer \[REDACTED\]/);
    assert.match(extracted.message, /\[REDACTED/);

    const typedWithoutStatus = extractTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: { type: 'invalid_request_error' },
      result: 'timeout value must be positive',
    });
    assert.equal(typedWithoutStatus.code, 'error_during_execution');
    assert.equal(typedWithoutStatus.message, 'invalid_request_error: timeout value must be positive');
  });

  it('emits redacted turn_error with structured status through ClaudeSessionHandle', async () => {
    const mock = createMockTransport();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'auditor', harness: 'claude-code' });
    const handle = await adapter.openSession({
      sessionId: 'cc-err-status-1',
      artifact,
      cwd: process.cwd(),
      permissionPolicy: 'auto-allow',
    });
    cleanups.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    const promptPromise = handle.sendPrompt({ turnId: 'turn-400', text: 'Run check' });
    mock.emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: 'Bad timeout setting with Bearer secret-tok-abc',
      },
    });

    await assert.rejects(() => promptPromise, /HTTP 400/);
    const turnError = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.ok(turnError);
    assert.equal(turnError.code, 'error_during_execution');
    assert.match(turnError.message, /HTTP 400/);
    assert.match(turnError.message, /invalid_request_error/);
    assert.equal(turnError.message.includes('secret-tok-abc'), false);
    assert.match(turnError.message, /Bearer \[REDACTED\]/);
  });
});
