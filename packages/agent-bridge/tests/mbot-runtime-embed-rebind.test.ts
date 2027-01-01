/**
 * Purpose: Unit tests for MbotRuntimeMcpServer external HTTP embedding, lazy session rebind, ping, and Streamable HTTP methods.
 * Context: Verifies externalBaseUrl, handleHttpRequest with tokenOverride, resolveMissingSession, GET/DELETE/ping, and standalone start().
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
  InMemoryBlackboardReader,
  MbotRuntimeMcpServer,
  createCodemodeToolsApi,
  executeCodemode,
  type CodemodeToolsApi,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-runtime-embed-test-'));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createToolsApi(workspaceRoot: string, conversationId: string, summary: string): CodemodeToolsApi {
  const blackboard = new InMemoryBlackboardReader();
  blackboard.append(conversationId, {
    seq: 1,
    authorId: 'lead',
    kind: 'note',
    summary,
    content: `raw:${summary}`,
    createdAt: new Date().toISOString(),
  });
  return createCodemodeToolsApi({
    partnerId: 'embed-partner',
    conversationId,
    workspaceRoot,
    blackboard,
    snapshot: {
      partnerId: 'embed-partner',
      harness: 'claude-code',
      soulSha256: 'soul-sha',
      allowedNativeTools: [],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'epoch-1',
      createdAt: new Date().toISOString(),
    },
  });
}

async function startExternalHost(
  runtimeServer: MbotRuntimeMcpServer,
): Promise<{ origin: string; port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const hostServer = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    const prefix = '/mcp/runtime/';
    const tokenOverride = pathname.startsWith(prefix)
      ? decodeURIComponent(pathname.slice(prefix.length).split('/')[0] ?? '')
      : undefined;
    void runtimeServer.handleHttpRequest(req, res, { tokenOverride });
  });
  hostServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', () => resolve()));
  const address = hostServer.address() as net.AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      hostServer.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      hostServer.close(() => resolve());
    });
  cleanupQueue.push(close);
  return { origin: `http://127.0.0.1:${address.port}`, port: address.port, close };
}

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

describe('MbotRuntimeMcpServer external embedding and lazy session rebind', () => {
  it('supports external mount via setExternalBaseUrl + handleHttpRequest(tokenOverride) without binding extra port', async () => {
    const root = createTempDir();
    const runtimeServer = new MbotRuntimeMcpServer();
    assert.equal(runtimeServer.isExternalMode(), false);

    const host = await startExternalHost(runtimeServer);
    runtimeServer.setExternalBaseUrl(`${host.origin}/mcp/runtime///`);
    assert.equal(runtimeServer.isExternalMode(), true);
    assert.equal(runtimeServer.getUrl(), `${host.origin}/mcp/runtime`);

    const started = await runtimeServer.start();
    assert.equal(started.url, `${host.origin}/mcp/runtime`);
    assert.equal(started.port, host.port);

    const token = 'rt_embed_1';
    runtimeServer.registerSession(token, createToolsApi(root, 'conv-embed-1', 'embed-ok'));
    const sessionUrl = runtimeServer.getSessionUrl(token);
    assert.equal(sessionUrl, `${host.origin}/mcp/runtime/rt_embed_1`);

    const callRes = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return (await tools.board_page({})).entries[0].summary;' },
        },
      }),
    });
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(callJson.result.isError, false);
    assert.equal(callJson.result.content[0]?.text, 'embed-ok');

    await runtimeServer.close();
  });

  it('lazily rebinds missing session via resolveMissingSession on direct tools/call without initialize', async () => {
    const root = createTempDir();
    let resolverCalls = 0;
    const runtimeServer = new MbotRuntimeMcpServer({
      resolveMissingSession: async (token) => {
        resolverCalls += 1;
        if (token === 'rt_rebind_9') {
          return createToolsApi(root, 'conv-rebind-9', 'lazy-rebound-entry');
        }
        return undefined;
      },
    });
    const host = await startExternalHost(runtimeServer);
    runtimeServer.setExternalBaseUrl(`${host.origin}/mcp/runtime`);

    const sessionUrl = runtimeServer.getSessionUrl('rt_rebind_9');
    const firstRes = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return (await tools.board_raw({ entrySeq: 1 })).content;' },
        },
      }),
    });
    assert.equal(firstRes.status, 200);
    const firstJson = (await firstRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(firstJson.result.isError, false);
    assert.equal(firstJson.result.content[0]?.text, 'raw:lazy-rebound-entry');
    assert.equal(resolverCalls, 1);

    // Second request uses cached session without calling resolver again
    const secondRes = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return (await tools.board_page({})).entries.length;' },
        },
      }),
    });
    assert.equal(secondRes.status, 200);
    const secondJson = (await secondRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(secondJson.result.content[0]?.text, '1');
    assert.equal(resolverCalls, 1);
  });

  it('returns HTTP 404 with JSON-RPC error -32001 when resolveMissingSession returns undefined', async () => {
    const runtimeServer = new MbotRuntimeMcpServer();
    runtimeServer.setMissingSessionResolver(async () => undefined);
    const host = await startExternalHost(runtimeServer);
    runtimeServer.setExternalBaseUrl(`${host.origin}/mcp/runtime`);

    const res = await fetch(runtimeServer.getSessionUrl('rt_missing_404'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: number; message: string } };
    assert.equal(body.error.code, -32001);
    assert.match(body.error.message, /rt_missing_404/);
  });

  it('handles ping JSON-RPC and Streamable HTTP GET(405) / DELETE(204)', async () => {
    const root = createTempDir();
    const runtimeServer = new MbotRuntimeMcpServer();
    const host = await startExternalHost(runtimeServer);
    runtimeServer.setExternalBaseUrl(`${host.origin}/mcp/runtime`);
    runtimeServer.registerSession('rt_ping', createToolsApi(root, 'conv-ping', 'ping-entry'));
    const sessionUrl = runtimeServer.getSessionUrl('rt_ping');

    const getRes = await fetch(sessionUrl, { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST, DELETE');

    const putRes = await fetch(sessionUrl, { method: 'PUT' });
    assert.equal(putRes.status, 405);
    assert.equal(putRes.headers.get('allow'), 'POST, DELETE');

    const deleteRes = await fetch(sessionUrl, { method: 'DELETE' });
    assert.equal(deleteRes.status, 204);

    const pingRes = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'ping-1', method: 'ping', params: {} }),
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(await pingRes.json(), { jsonrpc: '2.0', id: 'ping-1', result: {} });
  });

  it('preserves standalone start() backward compatibility when externalBaseUrl is unset', async () => {
    const root = createTempDir();
    const runtimeServer = new MbotRuntimeMcpServer();
    assert.equal(runtimeServer.isExternalMode(), false);

    const started = await runtimeServer.start();
    cleanupQueue.push(() => runtimeServer.close());
    assert.ok(started.port > 0);
    assert.equal(started.url, `http://127.0.0.1:${started.port}/mcp`);

    runtimeServer.registerSession('rt_standalone', createToolsApi(root, 'conv-standalone', 'standalone-ok'));
    const sessionUrl = runtimeServer.getSessionUrl('rt_standalone');
    assert.equal(sessionUrl, `${started.url}/rt_standalone`);

    const res = await fetch(sessionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return (await tools.board_page({})).entries[0].summary;' },
        },
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(json.result.isError, false);
    assert.equal(json.result.content[0]?.text, 'standalone-ok');
  });

  it('defaults MbotRuntimeMcpServer codemode timeout to 65_000ms while preserving 10_000ms standalone executeCodemode default', async (t) => {
    assert.equal(DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS, 65_000);

    const root = createTempDir();
    const delayTools = {
      ...createToolsApi(root, 'conv-timeout', 'timeout-entry'),
      slowEcho: async ({ ms, value }: { ms: number; value: string }) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return value;
      },
    } as unknown as CodemodeToolsApi;

    // 1) Custom timeoutMs override triggers timeout cleanly
    const shortServer = new MbotRuntimeMcpServer({ timeoutMs: 60 });
    const shortHost = await startExternalHost(shortServer);
    shortServer.setExternalBaseUrl(`${shortHost.origin}/mcp/runtime`);
    shortServer.registerSession('rt_short', delayTools);
    const shortRes = await fetch(shortServer.getSessionUrl('rt_short'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.slowEcho({ ms: 180, value: "never" });' },
        },
      }),
    });
    assert.equal(shortRes.status, 200);
    const shortJson = (await shortRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(shortJson.result.isError, true);
    assert.match(shortJson.result.content[0]?.text ?? '', /timed out after 60ms/);

    // 2) Default MbotRuntimeMcpServer allows > 100ms calls without premature timeout
    const defaultServer = new MbotRuntimeMcpServer();
    const defaultHost = await startExternalHost(defaultServer);
    defaultServer.setExternalBaseUrl(`${defaultHost.origin}/mcp/runtime`);
    defaultServer.registerSession('rt_default', delayTools);
    const defaultRes = await fetch(defaultServer.getSessionUrl('rt_default'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.slowEcho({ ms: 120, value: "ok-default" });' },
        },
      }),
    });
    assert.equal(defaultRes.status, 200);
    const defaultJson = (await defaultRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(defaultJson.result.isError, false);
    assert.equal(defaultJson.result.content[0]?.text, 'ok-default');

    // 3) Standalone executeCodemode still defaults to 10_000ms
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = executeCodemode({
        code: 'return await tools.neverResolve();',
        tools: { neverResolve: () => new Promise(() => {}) },
      });
      await Promise.resolve();
      t.mock.timers.tick(10_000);
      const result = await pending;
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /timed out after 10000ms/);
    } finally {
      t.mock.timers.reset();
    }
  });
});
