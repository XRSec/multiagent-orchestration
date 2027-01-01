/**
 * Purpose: E2E tests for createPartnerBridgeRuntime, DaemonSessionSupervisor, AgyHarnessAdapter, and real agy handshake.
 * Context: Tests root --model placement, session/resume->load fallback, permission gate, replay, and real agy stdio init.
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
import { fileURLToPath } from 'node:url';
import {
  AcpRpcError,
  AgyHarnessAdapter,
  ImageAttachmentSchema,
  buildAgyAcpSpawnArgs,
  createPartnerBridgeRuntime,
  createStdioAcpTransport,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
  type ImageAttachment,
  type NormalizedTurnEvent,
} from '../src/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..', '..', '..');
const REAL_PARTNER_DIR = path.join(REPO_ROOT, 'partners', 'research-auditor');

interface RecordedRequest { method: string; params: unknown }
interface MockTransportControls {
  spawnSpecs: AcpSpawnSpec[];
  requests: RecordedRequest[];
  factory: AcpTransportFactory;
  emitNotification(method: string, params: unknown): void;
  invokeServerRequest(method: string, params: unknown): Promise<unknown>;
  setRequestOverride(fn: (method: string, params: unknown) => Promise<unknown> | undefined): void;
}

const cleanupQueue: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createTempPartnerSandbox(mcpUrl: string, harnessModel?: string): { partnerDir: string; workspaceRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-'));
  cleanupQueue.push(async () => fs.rmSync(root, { recursive: true, force: true }));
  const partnerDir = path.join(root, 'research-auditor');
  const workspaceRoot = path.join(root, 'workspace');
  fs.cpSync(REAL_PARTNER_DIR, partnerDir, { recursive: true });
  const mcpPath = path.join(partnerDir, 'mcp.json');
  const mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as { servers: Record<string, { type: string; url?: string; warmup?: boolean }> };
  mcpConfig.servers.citation_index = { type: 'http', url: mcpUrl, warmup: true };
  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
  const manifestPath = path.join(partnerDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.mcpMode = 'allowlist';
  manifest.mcpServers = ['citation_index'];
  if (harnessModel) {
    manifest.harnessModels = { agy: harnessModel };
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { partnerDir, workspaceRoot };
}

function handleEphemeralMcpRpc(res: http.ServerResponse, rpc: { id?: number | string | null; method?: string }): void {
  if (rpc.method === 'initialize') {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'e2e-mcp-1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }));
  } else if (rpc.method === 'notifications/initialized') {
    res.writeHead(202, { 'mcp-session-id': 'e2e-mcp-1' });
    res.end();
  } else if (rpc.method === 'tools/list') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'search_citations' }] } }));
  } else if (rpc.method === 'tools/call') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { verified: true, count: 2 } }));
  } else {
    res.writeHead(404);
    res.end();
  }
}

async function startEphemeralMcpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    handleEphemeralMcpRpc(res, JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number | string | null; method?: string });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections?.(); for (const s of sockets) s.destroy(); server.close(() => resolve()); });
  cleanupQueue.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, close };
}

function createMockTransportFactory(): MockTransportControls {
  const spawnSpecs: AcpSpawnSpec[] = [];
  const requests: RecordedRequest[] = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  let serverReqHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  let requestOverride: ((method: string, params: unknown) => Promise<unknown> | undefined) | undefined;

  const factory: AcpTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    const transport: AcpTransport = {
      async request<T>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        const custom = requestOverride?.(method, params);
        if (custom !== undefined) return (await custom) as T;
        if (method === 'initialize') return { protocolVersion: 1 } as T;
        if (method === 'session/new') return { sessionId: 'ext-new-1' } as T;
        if (method === 'session/resume' || method === 'session/load') return { sessionId: 'ext-resumed-1' } as T;
        if (method === 'session/prompt') return { stopReason: 'end_turn' } as T;
        return {} as T;
      },
      async notify(): Promise<void> {},
      onNotification: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
      onServerRequest: (handler) => { serverReqHandler = handler; },
      async close(): Promise<void> {},
    };
    return transport;
  };

  return {
    spawnSpecs, requests, factory,
    emitNotification: (method, params) => { for (const listener of [...listeners]) listener(method, params); },
    invokeServerRequest: async (method, params) => {
      if (!serverReqHandler) throw new Error('No serverRequestHandler registered');
      return serverReqHandler(method, params);
    },
    setRequestOverride: (fn) => { requestOverride = fn; },
  };
}

function emitUpdate(mock: MockTransportControls, sessionId: string, update: Record<string, unknown>): void {
  mock.emitNotification('session/update', { sessionId, update });
}

function findAgyBinary(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'agy');
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* continue */ }
  }
  const homeBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  try { fs.accessSync(homeBin, fs.constants.X_OK); return homeBin; } catch { return undefined; }
}

describe('createPartnerBridgeRuntime end-to-end daemon & AGY harness', () => {
  it('places root --settings and --model before acp, rejects extraArgs --model, backfills MCP, and replays afterSeq', async () => {
    assert.deepEqual(buildAgyAcpSpawnArgs('research-auditor', { model: 'gemini-4-carbon-high' }), [
      '--settings', '{"useG1Credits":false}', '--model', 'gemini-4-carbon-high', 'acp', '--disable-telemetry', '--agent', 'research-auditor',
    ]);
    assert.deepEqual(
      buildAgyAcpSpawnArgs('research-auditor', {
        addDirs: ['/tmp/agy-rt', '/tmp/agy-rt', '  ', '/tmp/agy-extra'],
      }),
      [
        '--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry',
        '--add-dir', '/tmp/agy-rt', '--add-dir', '/tmp/agy-extra', '--agent', 'research-auditor',
      ],
    );
    assert.throws(() => buildAgyAcpSpawnArgs('research-auditor', { extraArgs: ['--model', 'bad'] }), /root agy flag/);
    assert.throws(() => buildAgyAcpSpawnArgs('research-auditor', { extraArgs: ['-m=bad'] }), /root agy flag/);

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url, 'gemini-4-carbon-high');
    const mock = createMockTransportFactory();
    const runtime = createPartnerBridgeRuntime({ agyCommand: 'agy', transportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());

    let releasePrompt!: () => void;
    const promptBarrier = new Promise<void>((resolve) => { releasePrompt = resolve; });
    mock.setRequestOverride((method) => (method === 'session/prompt' ? promptBarrier.then(() => ({ stopReason: 'end_turn' })) : undefined));

    const runtimeAgyDir = path.join(workspaceRoot, '.mbot', 'runtime', 'agy');
    const artifact = await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot, runtimeAgyDir });
    const handle = await runtime.daemon.openManagedSession(runtime.agyAdapter, { sessionId: 'daemon-sess-1', artifact, cwd: workspaceRoot });
    assert.deepEqual(mock.spawnSpecs[0]?.args, [
      '--settings', '{"useG1Credits":false}', '--model', 'gemini-4-carbon-high', 'acp', '--disable-telemetry',
      '--add-dir', path.resolve(runtimeAgyDir, 'partners', 'research-auditor'), '--agent', 'research-auditor',
    ]);
    assert.deepEqual(mock.requests.find((r) => r.method === 'session/set_config_option')?.params, {
      sessionId: 'ext-new-1', configId: 'model', value: 'gemini-4-carbon-high',
    });

    const newParams = mock.requests.find((r) => r.method === 'session/new')?.params as { mcpServers: Array<{ name: string; url: string }> };
    assert.equal(newParams.mcpServers.length, 1);
    assert.notEqual(newParams.mcpServers[0]?.url, mcpServer.url);

    const uiFirstEvents: NormalizedTurnEvent[] = [];
    const unsubscribeUi = runtime.daemon.subscribeSession('daemon-sess-1', (ev) => uiFirstEvents.push(ev));
    const promptPromise = handle.sendPrompt({ turnId: 'turn-1', text: 'Audit citation_index' });
    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'agent_thought_chunk', content: { text: 'Planning check' } });
    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Querying index...' } });
    assert.deepEqual(uiFirstEvents.map((e) => e.seq), [1, 2, 3]);
    unsubscribeUi();

    await fetch(newParams.mcpServers[0]!.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'search_citations', arguments: { query: 'contracts' } } }),
    });
    emitUpdate(mock, 'ext-new-1', {
      sessionUpdate: 'tool_call', toolCallId: 'mcp-call-1', name: 'call_mcp_tool', status: 'pending',
      rawInput: { ServerName: 'citation_index', ToolName: 'search_citations', Arguments: '{"query":"contracts"}' },
    });
    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-call-1', status: 'completed' });
    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Verified.' } });

    const reconnected: NormalizedTurnEvent[] = [];
    const unsubReconnect = runtime.daemon.subscribeSession('daemon-sess-1', (ev) => reconnected.push(ev), { afterSeq: 3 });
    assert.deepEqual(reconnected.map((e) => e.seq), [4, 5, 6]);
    if (reconnected[1]?.kind === 'tool_call_update') assert.deepEqual(reconnected[1].call.output, { verified: true, count: 2 });

    releasePrompt();
    await promptPromise;
    unsubReconnect();
    assert.equal(reconnected.at(-1)?.seq, 7);
    assert.equal(reconnected.at(-1)?.kind, 'turn_completed');
  });

  it('normalizes call_mcp_tool and single-underscore mcp_citation_index_lookup on standalone AgyHarnessAdapter', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockTransportFactory();
    const artifact = await createPartnerBridgeRuntime({ transportFactory: mock.factory }).compilerRegistry.agy.compile({ partnerDir, workspaceRoot });
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 'standalone-1', artifact, cwd: workspaceRoot });
    cleanupQueue.push(() => handle.close());

    emitUpdate(mock, 'ext-new-1', {
      sessionUpdate: 'tool_call', toolCallId: 'sa-1', name: 'call_mcp_tool', status: 'completed',
      rawInput: { ServerName: 'citation_index', ToolName: 'lookup', Arguments: '{"id":42,"toolSummary":"skip"}' },
    });
    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'tool_call', toolCallId: 'sa-2', name: 'mcp_citation_index_lookup', status: 'completed', rawInput: { id: 99, toolSummary: 'strip' } });

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev))();
    assert.equal(events.length, 2);
    if (events[0]?.kind === 'tool_call' && events[1]?.kind === 'tool_call') {
      assert.equal(events[0].call.canonicalName, 'mcp__citation_index__lookup');
      assert.deepEqual(events[0].call.arguments, { id: 42 });
      assert.equal(events[1].call.serverName, 'citation_index');
      assert.deepEqual(events[1].call.arguments, { id: 99 });
    }
  });

  it('steers via concurrent session/prompt (never _session/steering) and holds turn_completed until latest settles', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockTransportFactory();
    const runtime = createPartnerBridgeRuntime({ transportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());

    const resolvers: Array<(res: { stopReason?: string }) => void> = [];
    mock.setRequestOverride((method) => (method === 'session/prompt' ? new Promise((resolve) => { resolvers.push(resolve); }) : undefined));

    const artifact = await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot });
    const handle = await runtime.daemon.openManagedSession(runtime.agyAdapter, { sessionId: 'steer-sess-1', artifact, cwd: workspaceRoot });
    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((ev) => events.push(ev));

    let outerDone = false;
    const outerPromise = handle.sendPrompt({ turnId: 'turn-steer', text: 'Initial task' }).then((res) => { outerDone = true; return res; });
    assert.deepEqual(await handle.steer({ text: 'Pivot to contracts.ts' }), { outcome: 'injected' });
    assert.equal(mock.requests.some((r) => r.method === '_session/steering'), false);
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    resolvers[0]!({ stopReason: 'superseded' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(outerDone, false);
    assert.equal(handle.getState().state, 'running');

    emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Pivoted to contracts.ts.' } });
    resolvers[1]!({ stopReason: 'end_turn' });
    await outerPromise;
    unsub();
    const completed = events.filter((e) => e.kind === 'turn_completed');
    assert.equal(completed.length, 1);
    if (completed[0]?.kind === 'turn_completed') assert.equal(completed[0].stopReason, 'end_turn');
  });

  it('prefers session/resume, falls back to session/load on -32601 with isReplay, and tolerates session/set_model failure', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url, 'gemini-4-carbon-high');
    const mock = createMockTransportFactory();
    const runtime = createPartnerBridgeRuntime({ transportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());

    mock.setRequestOverride(async (method) => {
      if (method === 'session/resume') throw new AcpRpcError(-32601, 'Method not found');
      if (method === 'session/load') {
        emitUpdate(mock, 'ext-resumed-1', {
          sessionUpdate: 'tool_call', toolCallId: 'hist-1', name: 'mcp_citation_index_search_citations',
          status: 'completed', rawInput: { query: 'historical', toolSummary: 'old' }, rawOutput: { count: 1 },
        });
        return { sessionId: 'ext-resumed-1' };
      }
      if (method === 'session/set_model') throw new AcpRpcError(-32601, 'set_model unsupported');
      return undefined;
    });

    const artifact = await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot });
    const handle = await runtime.daemon.openManagedSession(runtime.agyAdapter, {
      sessionId: 'daemon-resumed-1', resumeExternalSessionId: 'ext-resumed-1', artifact, cwd: workspaceRoot,
    });
    emitUpdate(mock, 'ext-resumed-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Live delta' } });

    assert.equal(mock.requests.some((r) => r.method === 'session/resume'), true);
    assert.equal(mock.requests.some((r) => r.method === 'session/load'), true);
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev))();
    assert.equal(events[0]?.isReplay, true);
    assert.equal(events[1]?.isReplay, undefined);
  });

  it('handles session/request_permission in ask (with afterSeq replay & close cancel) and auto-allow modes', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockTransportFactory();
    const runtime = createPartnerBridgeRuntime({ transportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());
    const artifact = await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot });

    const askHandle = await runtime.daemon.openManagedSession(runtime.agyAdapter, {
      sessionId: 'perm-ask', artifact, cwd: workspaceRoot, permissionPolicy: 'ask',
    });
    await assert.rejects(() => mock.invokeServerRequest('unknown/rpc', {}), (err: Error & { code?: number }) => err.code === -32601);

    const pendingRpc1 = mock.invokeServerRequest('session/request_permission', {
      toolCall: { title: 'run_command' }, options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
    });
    const replayedAsk: NormalizedTurnEvent[] = [];
    const unsubAsk = runtime.daemon.subscribeSession('perm-ask', (ev) => replayedAsk.push(ev), { afterSeq: 0 });
    assert.equal(replayedAsk[0]?.kind, 'permission_requested');
    if (replayedAsk[0]?.kind === 'permission_requested') {
      await runtime.daemon.respondPermission('perm-ask', { requestId: replayedAsk[0].requestId, optionId: 'allow_once' });
    }
    assert.deepEqual(await pendingRpc1, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal(replayedAsk[1]?.kind, 'permission_resolved');
    unsubAsk();

    const pendingRpc2 = mock.invokeServerRequest('session/request_permission', { toolCall: { title: 'write_file' }, options: [{ optionId: 'allow_once', name: 'Allow' }] });
    await runtime.daemon.closeSession('perm-ask');
    assert.deepEqual(await pendingRpc2, { outcome: { outcome: 'cancelled' } });

    const autoHandle = await runtime.daemon.openManagedSession(runtime.agyAdapter, {
      sessionId: 'perm-auto', artifact, cwd: workspaceRoot, permissionPolicy: 'auto-allow',
    });
    const autoOutcome = await mock.invokeServerRequest('session/request_permission', {
      toolCall: { title: 'edit_file' }, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject' }, { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' }],
    });
    assert.deepEqual(autoOutcome, { outcome: { outcome: 'selected', optionId: 'allow_always' } });
    const autoEvents: NormalizedTurnEvent[] = [];
    autoHandle.subscribe((ev) => autoEvents.push(ev))();
    assert.deepEqual(autoEvents.map((e) => e.kind), ['permission_requested', 'permission_resolved']);
  });

  it('performs real agy binary stdio ACP initialize handshake with root --model placement', async (t) => {
    const agyBin = findAgyBinary();
    if (!agyBin) { t.skip('agy binary not installed on host'); return; }

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const runtime = createPartnerBridgeRuntime();
    await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot });

    const args = buildAgyAcpSpawnArgs('research-auditor', { model: 'gemini-4-hydrogen-high' });
    const transport = await createStdioAcpTransport({ command: agyBin, args, cwd: workspaceRoot });
    cleanupQueue.push(() => transport.close());

    const initResult = await transport.request<{ protocolVersion?: unknown }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    assert.ok(initResult && typeof initResult === 'object');
    assert.equal(typeof initResult.protocolVersion, 'number');
    await transport.close();
  });

  it('sends multimodal ImageAttachment blocks in ACP session/prompt and blocks --add-dir, --agent, --settings in extraArgs', async () => {
    for (const flag of ['--add-dir=/tmp', '--agent=other', '--settings={}']) {
      assert.throws(() => buildAgyAcpSpawnArgs('research-auditor', [flag]), /Forbidden AGY ACP flag/);
    }

    const attachment: ImageAttachment = ImageAttachmentSchema.parse({
      id: 'img-agy-1',
      name: 'diagram.webp',
      mimeType: 'image/webp',
      dataBase64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
    });
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockTransportFactory();
    const runtime = createPartnerBridgeRuntime({ transportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());
    const artifact = await runtime.compilerRegistry.agy.compile({ partnerDir, workspaceRoot });

    mock.setRequestOverride((method) => {
      if (method === 'session/prompt') {
        emitUpdate(mock, 'ext-new-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Diagram analyzed.' } });
        return Promise.resolve({ stopReason: 'end_turn' });
      }
      return undefined;
    });
    const handle = await runtime.daemon.openManagedSession(runtime.agyAdapter, {
      sessionId: 'agy-mm-1', artifact, cwd: workspaceRoot,
    });
    await handle.sendPrompt({ turnId: 'agy-mm-t1', text: 'Analyze diagram', attachments: [attachment] });
    const promptReq = mock.requests.find((r) => r.method === 'session/prompt');
    assert.deepEqual(promptReq?.params, {
      sessionId: 'ext-new-1',
      prompt: [
        { type: 'text', text: 'Analyze diagram' },
        { type: 'image', data: attachment.dataBase64, mimeType: 'image/webp' },
      ],
    });
  });
});
