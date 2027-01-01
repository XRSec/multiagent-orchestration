/**
 * Purpose: Regression tests for A-215 Slice B HTTP MCP quoted-key unwrap, 64-bit int safety, structured -32003 failover, and dead-catalog runtime termination.
 * Context: Verifies :4310/mcp JSON-RPC unwrapping, bare -32000 non-cooldown, -32003 quota recognition, ACP_MCP_SETUP_FAILED exclusion, and broken AGY disposal.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/a215-mcp-unwrap-and-failover.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyDeadCatalogError,
  diagnoseDeadAgyCatalogError,
  isDeadAgyCatalogError,
} from '../src/engines/agy-dead-catalog-guard.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { probeAgyCatalogViaAcp } from '../src/engines/model-catalog.ts';
import { buildMbotMcpRoutes } from '../src/http/mbot-mcp-routes.ts';
import { executeMbotMcpTool } from '../src/http/mbot-mcp-tools.ts';
import {
  normalizeMcpToolArguments,
  parseJsonWithSafe64BitInts,
  unwrapQuotedArgumentKeys,
} from '../src/http/mcp-json-args.ts';
import {
  classifyAgyAccountError,
  recordPassiveAgyAccountFailure,
  tryExecuteAgyAccountFailover,
} from '../src/orchestrator/agy-account-failover.ts';
import {
  detectManagedAgyRecoverableError,
  handleManagedAgyTurnEventFailover,
} from '../src/orchestrator/managed-harness-failover.ts';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import type { HttpRouteHelpers } from '../src/http/settings-partner-routes.ts';
import type { PooledScopeSession } from '../src/orchestrator/scope-turn-handler.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('A-215 Slice B: HTTP MCP quoted-key unwrap & 64-bit integer safety', () => {
  it('unwraps quoted keys, preserves collisions, prevents prototype pollution, and preserves 64-bit ints', () => {
    const nested = {
      '"a@b"': 1,
      '"deep"': { '"arr"': [{ '"k"': '"keep-string-value"' }] },
      '"__proto__"': { polluted: true },
    };
    const unwrapped = unwrapQuotedArgumentKeys(nested) as Record<string, unknown>;
    assert.equal(unwrapped['a@b'], 1);
    assert.deepEqual(unwrapped.deep, { arr: [{ k: '"keep-string-value"' }] });
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    assert.ok('"a@b"' in nested, 'input must remain unmutated');

    assert.equal(unwrapQuotedArgumentKeys({ key: 'keep', '"key"': 'drop' }).key, 'keep');
    assert.equal(unwrapQuotedArgumentKeys({ '"key"': 'drop', key: 'keep' }).key, 'keep');

    const parsed = parseJsonWithSafe64BitInts('{"\\"id64\\"":9007199254740993,"\\"neg64\\"":-9223372036854775807,"\\"n\\"":7}');
    const norm = normalizeMcpToolArguments(parsed);
    assert.equal(JSON.stringify(norm), '{"id64":9007199254740993,"neg64":-9223372036854775807,"n":7}');
  });

  it('routes POST /mcp tools/call with double-quoted keys and 64-bit JSON-RPC id cleanly', async () => {
    const fakeFacade = {
      listPartners: () => [{ partnerId: 'coder', name: 'Coder', description: 'Code', defaultHarness: 'agy', modelTier: 'high', skills: [] }],
      getHealth: () => ({ ok: true, status: 'ready' }),
      listConversations: () => [],
      listManagedHarnesses: () => [],
    } as unknown as DaemonServiceFacade;

    const helpers: HttpRouteHelpers = {
      route: (method, pathSpec, handler) => ({
        method,
        pattern: new RegExp(`^${pathSpec}$`),
        paramNames: [],
        handler,
      }),
      sendJson: () => {},
      readJsonBody: async () => ({}),
      parseSchema: (s, r) => s.parse(r),
    };
    const routes = buildMbotMcpRoutes(fakeFacade, helpers);
    const postMcp = routes.find((r) => r.method === 'POST' && r.pattern.test('/mcp'))!;

    const server = http.createServer((req, res) => {
      void postMcp.handler({ req, res, url: new URL('http://127.0.0.1/mcp') }, {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const rawBody = '{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/call","params":{"name":"mbot_get_status","arguments":{"\\"limit\\"":5}}}';
    const resp = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.write(rawBody);
      req.end();
    });

    assert.equal(resp.status, 200);
    assert.match(resp.text, /"id":9007199254740993\b/);
    const json = JSON.parse(resp.text) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(json.result?.isError, false);

    // Direct executeMbotMcpTool also unwraps double-quoted keys
    const direct = await executeMbotMcpTool(
      fakeFacade,
      'mbot_get_status',
      { '"limit"': 5 },
      { kind: 'mcp', callerId: 'test' },
    );
    assert.equal(direct.knownTool, true);
    assert.equal(direct.errorMessage, undefined);
  });
});

describe('A-215 Slice B: Structured -32003 / bare -32000 / ACP_MCP_SETUP_FAILED failover classification', () => {
  it('excludes bare -32000 and ACP_MCP_SETUP_FAILED while classifying structured -32003 as quota cooldown', () => {
    assert.equal(classifyAgyAccountError('-32000 Unexpected tool crash'), null);
    assert.equal(classifyAgyAccountError({ rpcCode: -32000, message: 'Internal failure' }), null);
    assert.deepEqual(
      classifyAgyAccountError('ACP error (-32000): Authentication required'),
      { kind: 'cooldown', cooldownMs: 10 * 60_000 },
    );
    assert.deepEqual(
      classifyAgyAccountError({ rpcCode: -32000, message: 'Unauthorized', rpcData: { reason: 'auth_rejected' } }),
      { kind: 'cooldown', cooldownMs: 10 * 60_000 },
    );

    assert.deepEqual(
      classifyAgyAccountError({ rpcCode: -32003, message: 'Capacity reached' }),
      { kind: 'cooldown', cooldownMs: 15 * 60_000 },
    );
    assert.deepEqual(
      classifyAgyAccountError({ code: '-32003', message: 'Denied' }),
      { kind: 'cooldown', cooldownMs: 15 * 60_000 },
    );

    assert.equal(
      classifyAgyAccountError({ code: 'ACP_MCP_SETUP_FAILED', rpcCode: -32603, message: 'MCP server failed' }),
      null,
    );
    assert.equal(
      classifyAgyAccountError({ rpcCode: -32603, rpcData: { details: 'MCP server "foo" timed out' }, message: 'Internal error' }),
      null,
    );
    assert.equal(
      recordPassiveAgyAccountFailure(
        { recordPassiveAccountError: () => { throw new Error('must not be called'); } } as never,
        'acc-1',
        { code: 'ACP_MCP_SETUP_FAILED', rpcCode: -32603, message: 'MCP failed' },
      ),
      false,
    );

    // Managed harness failover structured -32003 vs ACP_MCP_SETUP_FAILED
    assert.equal(
      detectManagedAgyRecoverableError(
        { harness: 'agy', textBuffer: '' },
        { kind: 'turn_error', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', code: '-32003', message: 'Capacity exhausted' },
      ),
      '-32003 Capacity exhausted',
    );
    assert.equal(
      detectManagedAgyRecoverableError(
        { harness: 'agy', textBuffer: '' },
        { kind: 'turn_error', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', code: 'ACP_MCP_SETUP_FAILED', message: 'MCP server failed' },
      ),
      null,
    );
  });
});

describe('A-215 Slice B: Dead model catalog detection & proactive broken local AGY runtime disposal', () => {
  it('rejects with AgyDeadCatalogError and force-disposes broken AGY child process on empty/corrupt catalog', async () => {
    const tmp = makeTempDir('mbot-dead-catalog-');
    const fakeBin = path.join(tmp, 'fake-agy.mjs');
    const pidFile = path.join(tmp, 'child.pid');
    fs.writeFileSync(
      fakeBin,
      [
        '#!/usr/bin/env node',
        `import fs from 'node:fs';`,
        `import readline from 'node:readline';`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `process.on('SIGTERM', () => {});`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');`,
        `  if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1', models: { availableModels: [] } } }) + '\\n');`,
        `});`,
      ].join('\n'),
      { mode: 0o755 },
    );

    await assert.rejects(
      () => probeAgyCatalogViaAcp({ binaryPath: fakeBin, cwd: tmp }),
      (err: unknown) => err instanceof AgyDeadCatalogError && err.reason === 'empty_catalog',
    );

    // Wait briefly for SIGKILL escalation (grace is 300ms) if SIGTERM was ignored
    const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(spawnedPid, 0);
        await new Promise((r) => setTimeout(r, 40));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, 'broken local AGY child runtime must be terminated');
  });

  it('invokes EngineService dead-catalog disposal hook and proactively closes broken AGY failover sessions', async () => {
    const tmp = makeTempDir('mbot-engine-dead-cat-');
    const stateDir = path.join(tmp, '.mbot');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.28"\n', { mode: 0o755 });

    const deadEvents: string[] = [];
    const svc = new EngineService({
      stateDir,
      workspaceRoot: tmp,
      binaryOptions: { env: { PATH: binDir } },
      probeAgyModelsFn: async () => {
        throw new AgyDeadCatalogError('corrupt_catalog', 'AGY model catalog is corrupt');
      },
      probeClaudeModelsFn: async () => [],
      onDeadAgyCatalog: (diag) => {
        deadEvents.push(diag.reason);
      },
    });

    const catalog = await svc.getModelsCatalog({ refresh: true });
    assert.ok(catalog.models.some((m) => m.engine === 'agy'));
    assert.deepEqual(deadEvents, ['corrupt_catalog']);
    assert.equal(isDeadAgyCatalogError('AGY model catalog is corrupt'), true);
    assert.equal(diagnoseDeadAgyCatalogError('session/new returned empty models')?.reason, 'empty_catalog');

    // Proactively close broken scope session on dead catalog error even when no alternate account exists
    const closedScopes: string[] = [];
    const pooled = {
      scopeKey: 'conv-1::coder',
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'coder',
      harness: 'agy',
      cwd: tmp,
      agyAccountId: 'acc-only',
    } as unknown as PooledScopeSession;

    const handled = await tryExecuteAgyAccountFailover(
      {
        store: {} as never,
        engineService: svc,
        closeScopeSession: async (k) => { closedScopes.push(k); },
        ensureScopeSession: async () => pooled,
        startBackgroundTurn: () => {},
      },
      pooled,
      { code: 'AGY_DEAD_MODEL_CATALOG', message: 'AGY model catalog is corrupt' },
    );
    assert.equal(handled, false);
    assert.deepEqual(closedScopes, ['conv-1::coder']);
    assert.deepEqual(deadEvents, ['corrupt_catalog', 'corrupt_catalog']);

    // Managed harness failover also triggers dead catalog disposal & retires broken active handle
    let retired = false;
    const managedHandled = handleManagedAgyTurnEventFailover({
      runId: 'run-1',
      run: { harness: 'agy', runId: 'run-1', status: 'running', textBuffer: '' } as never,
      event: { kind: 'turn_error', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', code: 'AGY_DEAD_MODEL_CATALOG', message: 'AGY model catalog is empty' },
      nowIso: new Date().toISOString(),
      closing: false,
      engineService: svc,
      failoverStates: new Map(),
      activeRuns: new Map([['run-1', { handle: { close: async () => { retired = true; } } as never, unsubscribe: () => {} }]]),
      scoutUnbinds: new Map(),
      getRun: () => undefined,
      isClosing: () => false,
      persistAndEmit: () => {},
      cleanupActiveRun: () => {},
      openAndStartRun: async () => ({} as never),
      handleAsyncPromptFailure: () => {},
    });
    assert.equal(managedHandled, false);
    assert.equal(retired, true);
  });
});
