/**
 * Purpose: Integration and unit tests for DefaultMcpLifecycleManager warmup relay and AgyToolEventNormalizer.
 * Context: Tests HTTP MCP cold-start caching, ID rewriting, live tools/call capture, fallback, and frame normalization.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { afterEach, describe, it } from 'node:test';
import {
  AgyToolEventNormalizer,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  type PartnerRuntimeSnapshot,
  type UnallowedMcpCallInfo,
} from '../src/index.ts';

interface MockMcpCounts {
  initialize: number;
  initialized: number;
  toolsList: number;
  toolsCall: number;
}

interface MockMcpServerHandle {
  url: string;
  counts: MockMcpCounts;
  close(): Promise<void>;
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const fn = activeClosers.pop();
    if (fn) await fn();
  }
});

function respondMcpRpc(
  res: http.ServerResponse,
  rpc: { id?: number | string | null; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } },
  counts: MockMcpCounts,
  failInitialize: boolean,
): void {
  if (rpc.method === 'initialize') {
    counts.initialize += 1;
    if (failInitialize) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream init failed' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mock-sess-1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }));
    return;
  }
  if (rpc.method === 'notifications/initialized') {
    counts.initialized += 1;
    res.writeHead(202, { 'mcp-session-id': 'mock-sess-1' });
    res.end();
    return;
  }
  if (rpc.method === 'tools/list') {
    counts.toolsList += 1;
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mock-sess-1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'search_citations' }] } }));
    return;
  }
  if (rpc.method === 'tools/call') {
    counts.toolsCall += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tool: rpc.params?.name, hits: ['doc-1'], query: rpc.params?.arguments } }));
    return;
  }
  res.writeHead(404);
  res.end();
}

async function startMockMcpServer(options: { delayMs?: number; failInitialize?: boolean } = {}): Promise<MockMcpServerHandle> {
  const counts: MockMcpCounts = { initialize: 0, initialized: 0, toolsList: 0, toolsCall: 0 };
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Parameters<typeof respondMcpRpc>[1];
    respondMcpRpc(res, rpc, counts, options.failInitialize ?? false);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  activeClosers.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, counts, close };
}

function buildSnapshot(serverName: string, url: string, warmup = true): PartnerRuntimeSnapshot {
  return {
    partnerId: 'research-auditor',
    harness: 'agy',
    soulSha256: 'abc',
    allowedNativeTools: ['read_file'],
    resolvedSkills: [],
    resolvedMcpServers: [
      { name: serverName, source: 'private', transport: 'http', spec: { type: 'http', url, warmup }, configSha256: 'def' },
    ],
    runtimeEpochSha256: 'epoch-1',
    createdAt: new Date().toISOString(),
  };
}

function postRpc(url: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('DefaultMcpLifecycleManager', () => {
  it('warms HTTP MCP handshake, replays with rewritten IDs, captures live tools/call, and disposes cleanly', async () => {
    const upstream = await startMockMcpServer({ delayMs: 25 });
    const bucket = new McpToolResultBucket();
    const manager = new DefaultMcpLifecycleManager({ onMcpToolResult: (entry) => bucket.record(entry) });
    const prepared = await manager.preparePartnerSession(buildSnapshot('citation_index', upstream.url));
    activeClosers.push(() => prepared.dispose());

    assert.deepEqual(upstream.counts, { initialize: 1, initialized: 1, toolsList: 1, toolsCall: 0 });
    const binding = prepared.activeBindings[0];
    assert.ok(binding && binding.effectiveSpec.type === 'http');
    assert.equal(binding.warmedUp, true);
    assert.equal(binding.fallbackUsed, false);
    const relayUrl = binding.effectiveSpec.url;

    const initReplay = (await (await postRpc(relayUrl, { jsonrpc: '2.0', id: 77, method: 'initialize' })).json()) as { id: number };
    const notifRes = await postRpc(relayUrl, { jsonrpc: '2.0', method: 'notifications/initialized' });
    const listReplay = (await (await postRpc(relayUrl, { jsonrpc: '2.0', id: 88, method: 'tools/list' })).json()) as {
      id: number;
      result: { tools: Array<{ name: string }> };
    };
    assert.equal(initReplay.id, 77);
    assert.equal(notifRes.status, 202);
    assert.equal(listReplay.id, 88);
    assert.equal(listReplay.result.tools[0]?.name, 'search_citations');
    assert.equal(upstream.counts.initialize, 1);
    assert.equal(upstream.counts.toolsList, 1);

    const callRes = await postRpc(relayUrl, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'search_citations', arguments: { query: 'zod', limit: 3 } },
    });
    assert.equal(callRes.status, 200);
    assert.equal(upstream.counts.toolsCall, 1);
    assert.deepEqual(bucket.consume('citation_index', 'search_citations', { limit: 3, query: 'zod' }), {
      tool: 'search_citations',
      hits: ['doc-1'],
      query: { query: 'zod', limit: 3 },
    });

    await prepared.dispose();
    await assert.rejects(() => postRpc(relayUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });

  it('falls back to original URL when upstream warmup fails or times out', async () => {
    const failingUpstream = await startMockMcpServer({ failInitialize: true });
    const slowUpstream = await startMockMcpServer({ delayMs: 200 });
    const manager = new DefaultMcpLifecycleManager();

    const failSession = await manager.preparePartnerSession(buildSnapshot('citation_index', failingUpstream.url));
    activeClosers.push(() => failSession.dispose());
    assert.equal(failSession.activeBindings[0]?.warmedUp, false);
    assert.equal(failSession.activeBindings[0]?.fallbackUsed, true);
    assert.deepEqual(failSession.activeBindings[0]?.effectiveSpec, { type: 'http', url: failingUpstream.url, warmup: true });

    const timeoutSession = await manager.preparePartnerSession(buildSnapshot('citation_index', slowUpstream.url), { warmupTimeoutMs: 30 });
    activeClosers.push(() => timeoutSession.dispose());
    assert.equal(timeoutSession.activeBindings[0]?.warmedUp, false);
    assert.equal(timeoutSession.activeBindings[0]?.fallbackUsed, true);
  });
});

describe('AgyToolEventNormalizer', () => {
  it('normalizes session/new call_mcp_tool frames and backfills outputs from McpToolResultBucket', () => {
    const bucket = new McpToolResultBucket();
    bucket.record({
      serverName: 'citation_index',
      toolName: 'search_citations',
      args: { b: 2, a: 1 },
      result: { hits: ['verified-citation'] },
    });
    const normalizer = new AgyToolEventNormalizer({
      allowedServerNames: ['citation_index', 'my-doc-server'],
      resultBucket: bucket,
    });

    const started = normalizer.normalize({
      toolCallId: 'tc-1',
      name: 'call_mcp_tool',
      status: 'running',
      rawInput: {
        ServerName: 'citation_index',
        ToolName: 'search_citations',
        Arguments: '{"a":1,"b":2,"toolSummary":"searching"}',
      },
    });
    assert.equal(started.canonicalName, 'mcp__citation_index__search_citations');
    assert.deepEqual(started.arguments, { a: 1, b: 2 });

    const partialCompleted = normalizer.normalize({ toolCallId: 'tc-1', status: 'completed' });
    assert.equal(partialCompleted.canonicalName, 'mcp__citation_index__search_citations');
    assert.deepEqual(partialCompleted.output, { hits: ['verified-citation'] });

    const objArgs = normalizer.normalize({
      toolCallId: 'tc-2',
      name: 'call_mcp_tool',
      status: 'completed',
      rawInput: { ServerName: 'my-doc-server', ToolName: 'fetch_page', Arguments: { pageId: 'p1', toolSummary: 'x' } },
      rawOutput: { ok: true },
    });
    assert.equal(objArgs.canonicalName, 'mcp__my-doc-server__fetch_page');
    assert.deepEqual(objArgs.arguments, { pageId: 'p1' });
  });

  it('normalizes session/load mcp_<server>_<tool>, native tools, and unallowed server flags', () => {
    const unallowed: UnallowedMcpCallInfo[] = [];
    const normalizer = new AgyToolEventNormalizer({
      allowedServerNames: ['citation_index', 'my-doc-server'],
      onUnallowedServer: (info) => unallowed.push(info),
    });

    const loadFormat = normalizer.normalize({
      toolCallId: 'tc-3',
      name: 'mcp_my_doc_server_read_section',
      status: 'completed',
      arguments: { section: 2, toolSummary: 'reading' },
    });
    assert.equal(loadFormat.serverName, 'my-doc-server');
    assert.equal(loadFormat.toolName, 'read_section');
    assert.deepEqual(loadFormat.arguments, { section: 2 });

    const nativeRead = normalizer.normalize({ toolCallId: 'tc-4', name: 'default_api:read_file', status: 'completed' });
    const nativeGrep = normalizer.normalize({ toolCallId: 'tc-5', name: 'Run grep_search', status: 'running' });
    assert.equal(nativeRead.kind, 'native');
    assert.equal(nativeRead.toolName, 'read_file');
    assert.equal(nativeGrep.toolName, 'grep_search');

    normalizer.normalize({ toolCallId: 'tc-6', name: 'mcp_secret_admin_drop_db', status: 'running' });
    assert.equal(normalizer.isCallAllowed('tc-6'), false);
    assert.equal(unallowed[0]?.serverName, 'secret');

    const strictNormalizer = new AgyToolEventNormalizer({ allowedServerNames: ['citation_index'], strictAllowlist: true });
    assert.throws(
      () => strictNormalizer.normalize({ toolCallId: 'tc-7', name: 'call_mcp_tool', rawInput: { ServerName: 'unused_internal_admin', ToolName: 'exec', Arguments: {} } }),
      (err: Error & { code?: string }) => err.code === 'MCP_SERVER_NOT_ALLOWED',
    );
  });

  it('ignores empty object/array rawOutput frames so edit_file does not emit {} and does not shadow fallback outputs', () => {
    const bucket = new McpToolResultBucket();
    bucket.record({
      serverName: 'my-doc-server',
      toolName: 'fetch_page',
      args: { pageId: 'p2' },
      result: { title: 'Spec' },
    });
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: ['my-doc-server'], resultBucket: bucket });

    const editDone = normalizer.normalize({
      toolCallId: 'tc-edit-1',
      name: 'default_api:edit_file',
      status: 'completed',
      rawInput: { Path: '/repo/a.ts' },
      rawOutput: {},
    });
    assert.equal(editDone.output, undefined);

    const fallbackContent = normalizer.normalize({
      toolCallId: 'tc-edit-2',
      name: 'default_api:edit_file',
      status: 'completed',
      rawOutput: {},
      content: [{ type: 'text', text: 'Updated 2 lines' }],
    });
    assert.deepEqual(fallbackContent.output, [{ type: 'text', text: 'Updated 2 lines' }]);

    const mcpWithEmptyRaw = normalizer.normalize({
      toolCallId: 'tc-mcp-empty',
      name: 'call_mcp_tool',
      status: 'completed',
      rawInput: { ServerName: 'my-doc-server', ToolName: 'fetch_page', Arguments: { pageId: 'p2' } },
      rawOutput: {},
    });
    assert.deepEqual(mcpWithEmptyRaw.output, { title: 'Spec' });
  });

  it('preserves toolSummary on NormalizedToolCall.summary for MCP and native tools without breaking MCP bucket args', () => {
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: ['my-doc-server'] });

    const mcpCall = normalizer.normalize({
      toolCallId: 'tc-sum-mcp',
      name: 'call_mcp_tool',
      status: 'running',
      rawInput: { ServerName: 'my-doc-server', ToolName: 'fetch_page', Arguments: { pageId: 'p9', toolSummary: 'Fetch spec page' } },
    });
    assert.equal(mcpCall.summary, 'Fetch spec page');
    assert.deepEqual(mcpCall.arguments, { pageId: 'p9' });
    const mcpCompleted = normalizer.normalize({ toolCallId: 'tc-sum-mcp', status: 'completed', rawOutput: { ok: true } });
    assert.equal(mcpCompleted.summary, 'Fetch spec page');

    const nativeCmd = normalizer.normalize({
      toolCallId: 'tc-sum-native',
      name: 'default_api:run_command',
      status: 'completed',
      rawInput: { CommandLine: 'npm run verify', toolSummary: 'Run workspace verify' },
    });
    assert.equal(nativeCmd.summary, 'Run workspace verify');
    assert.equal(nativeCmd.arguments.toolSummary, 'Run workspace verify');
    assert.equal(nativeCmd.arguments.CommandLine, 'npm run verify');

    const viaArgsAndMeta = normalizer.normalize({
      toolCallId: 'tc-sum-args-meta',
      name: 'run_command',
      status: 'running',
      args: { CommandLine: 'mkdir -p out', toolSummary: 'Create output folder' },
    });
    assert.equal(viaArgsAndMeta.summary, 'Create output folder');
    assert.equal(viaArgsAndMeta.arguments.CommandLine, 'mkdir -p out');

    const viaMetaFallback = normalizer.normalize({
      toolCallId: 'tc-sum-meta-only',
      name: 'run_command',
      status: 'completed',
      rawInput: { CommandLine: 'echo done' },
      _meta: { toolAction: 'Echo completion marker' },
    });
    assert.equal(viaMetaFallback.summary, 'Echo completion marker');
  });
});
