/**
 * Purpose: Regression tests for A-215 Slice B MCP -32603/-32602 diagnostics, bare -32000 auth fix, and MbotRuntimeMcpServer JSON args safety.
 * Context: Verifies ACP_MCP_SETUP_FAILED, ACP_MCP_SERVERS_REFUSAL, non-retry/non-auth exclusions, and 64-bit/quoted-key safety.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a215-mcp-and-auth-errors.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/harness/*, ../src/codemode/*.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyAuthError,
  extractAgyAuthDiagnostics,
  isTransientAgyAuthRaceError,
  toAgyAuthError,
} from '../src/index.ts';
import {
  ACP_MCP_SERVERS_REFUSAL_CODE,
  ACP_MCP_SETUP_FAILED_CODE,
  diagnoseAgyMcpError,
  isAgyMcpError,
  isAgyMcpServersRefusalError,
  isAgyMcpSetupFailedError,
  isAgyQuotaOrRateLimitError,
  isNonAuthAgyAcpError,
  isTerminalAgyNotFoundError,
  isTransientAgyTransportOrStatusError,
} from '../src/harness/agy-acp-errors.ts';
import {
  buildAgyTurnErrorPayload,
  isTransientAgyPromptRetryError,
  normalizeAgyPromptError,
} from '../src/harness/agy-auth-errors.ts';
import {
  isTerminalAgyNotFoundError as capIsTerminalNotFound,
  isTransientAgyPromptRetryError as capIsTransientRetry,
  normalizeAgyPromptError as capNormalizePromptError,
} from '../src/harness/agy-acp-capabilities.ts';
import {
  MbotRuntimeMcpServer,
} from '../src/codemode/mbot-runtime-server.ts';
import {
  parseJsonWithSafe64BitInts,
  unwrapQuotedArgumentKeys,
} from '../src/codemode/mcp-json-args.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function postRawJson(url: string, rawBody: string): Promise<{ status: number; rawText: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(rawBody),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, rawText: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

describe('A-215 Slice B: JSON-RPC -32603 MCP setup diagnostics & -32602/-32603 mcpServers refusal', () => {
  it('classifies -32603 MCP startup errors with error.data.details as ACP_MCP_SETUP_FAILED and excludes retries/404/auth', () => {
    const mcpTimeout = new AcpRpcError(-32603, 'Internal error', {
      details: 'MCP server "mbot-runtime" failed to initialize: ECONNREFUSED 127.0.0.1:4310 (timed out)',
      serverName: 'mbot-runtime',
    });
    const mcpNotFound = new AcpRpcError(-32603, 'Internal error', {
      nested: { detail: 'Failed to start MCP server "linear": spawn npx ENOENT (executable not found)' },
    });

    for (const err of [mcpTimeout, mcpNotFound]) {
      const diag = diagnoseAgyMcpError(err);
      assert.equal(diag?.code, ACP_MCP_SETUP_FAILED_CODE);
      assert.equal(diag?.rpcCode, -32603);
      assert.ok((diag?.details.length ?? 0) > 0);
      assert.equal(isAgyMcpSetupFailedError(err), true);
      assert.equal(isAgyMcpServersRefusalError(err), false);
      assert.equal(isAgyMcpError(err), true);

      assert.equal(isTransientAgyTransportOrStatusError(err), false, 'MCP setup must NOT trigger transient retries');
      assert.equal(isTransientAgyPromptRetryError(err), false);
      assert.equal(capIsTransientRetry(err), false);
      assert.equal(isTerminalAgyNotFoundError(err), false, 'MCP ENOENT/not-found must NOT trigger 404 session-loss');
      assert.equal(capIsTerminalNotFound(err), false);
      assert.equal(isNonAuthAgyAcpError(err), true);
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
      assert.equal(isTransientAgyAuthRaceError(err), false);

      const authMapped = toAgyAuthError(err) as Error & { code?: string; retryable?: boolean };
      assert.equal(authMapped instanceof AgyAuthError, false);
      assert.equal(authMapped.code, ACP_MCP_SETUP_FAILED_CODE);
      assert.equal(authMapped.retryable, false);

      const norm1 = normalizeAgyPromptError(err) as Error & { code?: string; retryable?: boolean };
      const norm2 = capNormalizePromptError(err) as Error & { code?: string; retryable?: boolean };
      assert.equal(norm1.code, ACP_MCP_SETUP_FAILED_CODE);
      assert.equal(norm2.code, ACP_MCP_SETUP_FAILED_CODE);
      assert.equal(norm1.retryable, false);

      const payload = buildAgyTurnErrorPayload('t-mcp', err);
      assert.equal(payload.code, ACP_MCP_SETUP_FAILED_CODE);
      assert.equal(payload.reauthRequired, undefined);
    }

    assert.match(diagnoseAgyMcpError(mcpTimeout)?.message ?? '', /mbot-runtime/);
    assert.deepEqual(diagnoseAgyMcpError(mcpTimeout)?.serverNames, ['mbot-runtime']);
    assert.deepEqual(diagnoseAgyMcpError(mcpNotFound)?.serverNames, ['linear']);
  });

  it('detects -32602 and -32603 mcpServers payload refusals as ACP_MCP_SERVERS_REFUSAL', () => {
    const rpc32602 = new AcpRpcError(-32602, 'Invalid params', {
      details: 'mcpServers[0].type "sse" is unsupported by this runtime',
    });
    const rpc32603 = new AcpRpcError(-32603, 'Internal error', {
      detail: 'Rejected mcpServers payload: invalid schema',
    });

    for (const err of [rpc32602, rpc32603]) {
      const diag = diagnoseAgyMcpError(err);
      assert.equal(diag?.code, ACP_MCP_SERVERS_REFUSAL_CODE);
      assert.equal(isAgyMcpServersRefusalError(err), true);
      assert.equal(isAgyMcpSetupFailedError(err), false);
      assert.equal(isTransientAgyPromptRetryError(err), false);
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
      assert.match(diag?.message ?? '', /mcpServers/i);
      const norm = normalizeAgyPromptError(err) as Error & { code?: string; retryable?: boolean };
      assert.equal(norm.code, ACP_MCP_SERVERS_REFUSAL_CODE);
      assert.equal(norm.retryable, false);
    }
  });
});

describe('A-215 Slice B: Bare -32000 auth misattribution fix & -32003 quota recognition', () => {
  it('stops blindly mapping unmatched -32000 errors to auth_rejected while preserving genuine auth & -32003 quota', () => {
    const bareInternal = new AcpRpcError(-32000, 'Internal worker crash in tool execution');
    const bareEmpty = new AcpRpcError(-32000, 'Something went wrong');

    for (const err of [bareInternal, bareEmpty]) {
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
      assert.equal(isTransientAgyAuthRaceError(err), false);
      const mapped = toAgyAuthError(err);
      assert.equal(mapped instanceof AgyAuthError, false);
      const payload = buildAgyTurnErrorPayload('t-bare', err);
      assert.equal(payload.code, '-32000');
      assert.equal(payload.reauthRequired, undefined);
    }

    // Genuine auth signals remain reliably detected
    const race = new AcpRpcError(-32000, 'Authentication required');
    assert.equal(extractAgyAuthDiagnostics(race)?.reauthKind, 'auth_rejected');
    assert.equal(isTransientAgyAuthRaceError(race), true);

    const http401 = new AcpRpcError(-32000, 'HTTP 401 Unauthorized');
    assert.equal(extractAgyAuthDiagnostics(http401)?.reauthKind, 'auth_rejected');
    assert.equal(isTransientAgyAuthRaceError(http401), false);

    const credsMissing = new AcpRpcError(-32000, 'Missing credentials; login required');
    assert.equal(extractAgyAuthDiagnostics(credsMissing)?.reauthKind, 'auth_rejected');
    assert.equal(isTransientAgyAuthRaceError(credsMissing), false);

    const structuredAuth = new AcpRpcError(-32000, 'Session rejected', { code: 'AUTH_REQUIRED' });
    assert.equal(extractAgyAuthDiagnostics(structuredAuth)?.reauthKind, 'auth_rejected');

    // -32003 quota error
    const quota32003 = new AcpRpcError(-32003, 'Capacity temporarily unavailable');
    assert.equal(isAgyQuotaOrRateLimitError(quota32003), true);
    assert.equal(extractAgyAuthDiagnostics(quota32003), undefined);
  });
});

describe('A-215 Slice B: MbotRuntimeMcpServer quoted-key unwrap & 64-bit integer safety', () => {
  it('unwraps quoted keys safely without mutating inputs, colliding unquoted keys, or losing 64-bit integers', async () => {
    const original = { '"a@b"': 1, '"nested"': { '"x"': 2, '"arr"': [{ '"k"': '"keep-val"' }] } };
    const unwrapped = unwrapQuotedArgumentKeys(original);
    assert.deepEqual(unwrapped, { 'a@b': 1, nested: { x: 2, arr: [{ k: '"keep-val"' }] } });
    assert.ok('"a@b"' in original, 'must not mutate input object');

    // Collision safety in both key orders
    const col1 = unwrapQuotedArgumentKeys({ a: 'real', '"a"': 'shadow' });
    assert.equal(col1.a, 'real');
    const col2 = unwrapQuotedArgumentKeys({ '"a"': 'shadow', a: 'real' });
    assert.equal(col2.a, 'real');

    // 64-bit int parsing + unwrap roundtrip
    const parsed = parseJsonWithSafe64BitInts('{"\\"bigId\\"":9007199254740993,"\\"safe\\"":42,"\\"flt\\"":1.25}');
    const cleaned = unwrapQuotedArgumentKeys(parsed);
    assert.equal(JSON.stringify(cleaned), '{"bigId":9007199254740993,"safe":42,"flt":1.25}');

    // MbotRuntimeMcpServer end-to-end HTTP POST with quoted "code" key & 64-bit id
    const server = new MbotRuntimeMcpServer({
      tools: {
        list_skills: async () => ({ skills: [] }),
      } as never,
    });
    const info = await server.start();
    cleanups.push(() => server.close());

    const rawReq = '{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/call","params":{"name":"mbot_codemode","arguments":{"\\"code\\"":"return 6 * 7;"}}}';
    const res = await postRawJson(info.url, rawReq);
    assert.equal(res.status, 200);
    assert.match(res.rawText, /"id":9007199254740993\b/);
    const body = JSON.parse(res.rawText) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(body.result?.isError, false);
    assert.equal(body.result?.content?.[0]?.text, '42');
  });
});
