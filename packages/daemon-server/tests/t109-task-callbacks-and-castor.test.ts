/**
 * Purpose: Comprehensive backend integration & unit tests for Track T109 dedicated Castor & extensible task callbacks.
 * Context: Verifies zero partner tool pollution, final-completion-only settlement, Castor MCP handshake/SSE, webhook/MCP channels, retries, HTTP routes, and human origin gating.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t109-task-callbacks-and-castor.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http), @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { SessionRunnerBrokerClient, SessionRunnerBrokerServer } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import type { CallbackDeliveryRecord, CastorProbeResult } from '../src/contracts.ts';
import { CallbackDispatcher } from '../src/callbacks/callback-dispatcher.ts';
import { isTransientMcpToolError } from '../src/callbacks/callback-mcp-client.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface ScriptedSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  emit(ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePartner(
  partnersRootDir: string,
  id: string,
  opts?: { delegatesTo?: string[]; mbotControlEnabled?: boolean; defaultHarness?: HarnessId },
): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id, name: id, description: `Partner ${id}`, defaultHarness: opts?.defaultHarness ?? 'agy', modelTier: 'flash',
    nativeTools: ['read_file', 'write_file'], skills: [], mcpServers: [],
    ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
    ...(opts?.mbotControlEnabled !== undefined ? { mbotControlEnabled: opts.mbotControlEnabled } : {}),
  }));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createHoldableAdapter(harness: HarnessId, controls: ScriptedSessionControl[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `sess_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId = '';
      const sentTexts: string[] = [];
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        const stamped = {
          ...ev, seq: ++evSeq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      const ctrl: ScriptedSessionControl = {
        request,
        sentTexts,
        emit,
        finishTurn(text: string) {
          const tid = activeTurnId || `turn_${turnSeq}`;
          emit({ kind: 'text_delta', turnId: tid, delta: text });
          state = 'idle';
          emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn' });
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness,
          cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          sentTexts.push(text);
          state = 'running';
          emit({ kind: 'turn_started', turnId: tid, promptText: text });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function httpJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts?: { headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(opts?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts?.headers ?? {}),
    },
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function startMockMcpServer(options?: {
  sseMode?: boolean;
  chatsCount?: number;
  onToolCall?: (toolName: string, callIndex: number) => Record<string, unknown> | undefined;
}) {
  const calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string | null; headers: http.IncomingHttpHeaders }> = [];
  let toolCallIndex = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string; params?: Record<string, unknown> };
    calls.push({ method: body.method ?? '', params: body.params, sessionId: req.headers['mcp-session-id'] as string | undefined, headers: req.headers });

    if (body.method === 'notifications/initialized') {
      res.statusCode = 202;
      res.end();
      return;
    }
    let result: Record<string, unknown> = {};
    if (body.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'mock-mcp-sess-1');
      result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-castor', version: '1.0' } };
    } else if (body.method === 'tools/list') {
      result = { tools: [{ name: 'castor_chat' }, { name: 'castor_find_chats' }] };
    } else if (body.method === 'tools/call') {
      const toolName = String(body.params?.name ?? '');
      const currentIndex = ++toolCallIndex;
      const customResult = options?.onToolCall?.(toolName, currentIndex);
      if (customResult !== undefined) {
        result = customResult;
      } else if (toolName === 'castor_find_chats') {
        const count = options?.chatsCount ?? 2;
        result = { content: [{ type: 'text', text: JSON.stringify({ chats: Array.from({ length: count }, (_, i) => ({ id: `chat_${i}` })) }) }] };
      } else {
        result = { content: [{ type: 'text', text: JSON.stringify({ queued: true, tool: toolName }) }] };
      }
    }
    const rpc = { jsonrpc: '2.0', id: body.id ?? null, result };
    if (options?.sseMode && body.method === 'tools/call') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(rpc));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${addr.port}/mcp`, calls };
}

async function startRig(controls: ScriptedSessionControl[]) {
  const workspaceRoot = mkTempDir('mbot-t109-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  stateDirs.push(stateDir);
  writePartner(partnersRootDir, 'mtcode', { delegatesTo: ['subagent1'], mbotControlEnabled: true });
  writePartner(partnersRootDir, 'worker1');

  const adapter = createHoldableAdapter('agy', controls);
  const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters: { agy: adapter, 'claude-code': adapter } });
  await brokerServer.start();
  cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
  const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);

  const service = new MbotDaemonService({
    partnersRootDir,
    workspaceRoot,
    stateDir,
    brokerClient,
    enforceClaudeAvailability: false,
    callbackRetryDelaysMs: [15, 30, 45],
    callbackSettleDebounceMs: 25,
  });
  await service.reloadPartners();
  const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false });
  const addr = await httpServer.start();
  cleanups.push(async () => {
    await httpServer.stop();
    await service.close({ killSessions: true });
  });
  return { workspaceRoot, stateDir, service, addr };
}

async function mcpInit(baseUrl: string): Promise<string> {
  const res = await httpJson(baseUrl, 'POST', '/mcp', {
    body: {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 't109-test', version: '1.0' } },
    },
  });
  assert.equal(res.status, 200);
  return 't109-mcp-sess';
}

describe('Track T109: Dedicated Castor & Extensible Task Callbacks', () => {
  it('never leaks Castor or callback-only MCP channels into partner mcp.json or CapabilityRegistry', async () => {
    const controls: ScriptedSessionControl[] = [];
    const { workspaceRoot, service, addr } = await startRig(controls);

    const updateRes = await httpJson<{ ok: boolean; data: { callbacks: { enabled: boolean; castor: { enabled: boolean } } } }>(
      addr.baseUrl, 'PUT', '/api/settings',
      {
        body: {
          callbacks: {
            enabled: true,
            defaultScope: 'api_mcp_only',
            castor: { enabled: true, mcpUrl: 'http://127.0.0.1:18961/mcp', defaultChatId: 'chat_1', autoFallbackOnApiMcp: true },
            channels: [
              { id: 'wh_1', name: 'Ops Hook', kind: 'webhook', enabled: true, url: 'http://127.0.0.1:19999/hook' },
              { id: 'mcp_iso', name: 'Isolated MCP', kind: 'mcp', enabled: true, transport: 'http', url: 'http://127.0.0.1:19998/mcp', toolName: 'notify' },
            ],
          },
        },
      },
    );
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.json.data.callbacks.enabled, true);
    assert.equal(service.capabilityRegistry.listMcpServers().length, 0);

    const compiled = await service.sessionPool.compilePartner('mtcode', 'agy', workspaceRoot);
    const mcpIds = compiled.snapshot.resolvedMcpServers.map((m) => m.name);
    assert.equal(mcpIds.includes('castor'), false);
    assert.equal(mcpIds.includes('mcp_iso'), false);
    assert.equal(fs.readFileSync(compiled.compiledFilePath, 'utf8').includes('18961'), false);
  });

  it('enforces final-completion-only settlement across background dispatch_jobs and Lead Turn 2 without double-firing', async () => {
    const controls: ScriptedSessionControl[] = [];
    const castorMock = await startMockMcpServer({ sseMode: true });
    const { workspaceRoot, service, addr } = await startRig(controls);

    service.updateSettings({
      callbacks: {
        enabled: true,
        castor: { enabled: true, mcpUrl: castorMock.url, defaultChatId: 'chat_default', autoFallbackOnApiMcp: false },
      },
    });

    const conv = await service.createConversation({
      kind: 'group',
      title: 'T109 Wave Callback Group',
      cwd: workspaceRoot,
      members: [{ partnerId: 'mtcode', role: 'lead' }, { partnerId: 'worker1', role: 'specialist' }],
      origin: 'mcp',
    });

    const mcpRes = await httpJson<{ result: { content: Array<{ text: string }> } }>(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'X-MBot-Caller-Id': 't109-caller' },
      body: {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'mbot_dispatch_conversation',
          arguments: {
            conversationId: conv.id,
            content: '@mtcode Coordinate worker1 and finish',
            callback: { channel: 'castor', chatId: 'chat_wave', label: 'Wave Task' },
          },
        },
      },
    });
    assert.equal(mcpRes.status, 200);
    const dispatchOut = JSON.parse(mcpRes.json.result.content[0].text) as { callbackRegistered: boolean; callbackId: string };
    assert.equal(dispatchOut.callbackRegistered, true);
    assert.ok(dispatchOut.callbackId.startsWith('cb_'));

    await waitFor(() => controls.some((c) => c.request.artifact.partnerId === 'mtcode'), 4000, 'lead session opened');
    const leadCtrl = controls.find((c) => c.request.artifact.partnerId === 'mtcode')!;

    // Lead dispatches a background subagent job during Turn 1
    const dispatchRes = await service.dispatchQueueService.dispatchJob(
      { conversationId: conv.id, threadId: null, partnerId: 'mtcode' },
      { target: 'subagent1', mode: 'read_only', title: 'Subagent Scan', brief: 'Scan workspace' },
    );
    assert.equal(dispatchRes.ok, true);

    // Lead finishes Turn 1 while background job is still running -> callback MUST NOT fire!
    leadCtrl.finishTurn('Turn 1: dispatched worker scan.');
    await sleep(100);
    const chatCallsAfterTurn1 = castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat');
    assert.equal(chatCallsAfterTurn1.length, 0);

    // Subagent completes -> wakes Lead for Turn 2
    await waitFor(() => controls.length >= 2, 4000, 'child harness session opened');
    const childCtrl = controls[1];
    childCtrl.finishTurn('Worker scan complete: 0 issues.');

    // Wait for Lead Turn 2 prompt wake
    await waitFor(() => leadCtrl.sentTexts.length >= 2, 4000, 'lead turn 2 wake');
    // Even before Turn 2 finishes, callback MUST NOT fire yet
    await sleep(80);
    assert.equal(castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length, 0);

    // Lead finishes final Turn 2 -> callback MUST fire exactly once!
    leadCtrl.finishTurn('Final Report: All checks passed cleanly.');
    await waitFor(
      () => castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length === 1,
      4000,
      'Castor callback fired after final completion',
    );
    await sleep(80);
    const finalCalls = castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat');
    assert.equal(finalCalls.length, 1);
    const args = finalCalls[0].params?.arguments as Record<string, unknown>;
    assert.equal(args.wait_for_completion, false);
    assert.equal(args.chat_id, 'chat_wave');
    assert.ok(String(args.prompt).includes('[MBot Callback]'));
    assert.ok(String(args.prompt).includes('Label: Wave Task'));
    assert.ok(String(args.prompt).includes('Final Report: All checks passed cleanly.'));
  });

  it('delivers mbot_spawn_harness callback to Castor with wait_for_completion=false, 70/30 truncation, and safe disabled warnings', async () => {
    const controls: ScriptedSessionControl[] = [];
    const castorMock = await startMockMcpServer();
    const { workspaceRoot, service, addr } = await startRig(controls);

    // Disabled callback returns clean callbackWarning without crashing primary spawn
    const warnRes = await httpJson<{ result: { content: Array<{ text: string }> } }>(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: {
          name: 'mbot_spawn_harness',
          arguments: { prompt: 'Run quick check', cwd: workspaceRoot, callback: { channel: 'castor', chatId: 'chat_123' } },
        },
      },
    });
    const warnOut = JSON.parse(warnRes.json.result.content[0].text) as { run: { runId: string }; callbackRegistered: boolean; callbackWarning?: string };
    assert.equal(warnOut.callbackRegistered, false);
    assert.ok(warnOut.callbackWarning?.includes('disabled'));
    await waitFor(() => controls.length >= 1, 4000, 'first harness opened');
    controls[0].finishTurn('ok');

    // Now enable Castor and test full harness callback with 70/30 truncation
    service.updateSettings({
      callbacks: { enabled: true, castor: { enabled: true, mcpUrl: castorMock.url, defaultChatId: null, autoFallbackOnApiMcp: false } },
    });
    const spawnRes = await httpJson<{ result: { content: Array<{ text: string }> } }>(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: {
          name: 'mbot_spawn_harness',
          arguments: {
            prompt: 'Refactor module',
            cwd: workspaceRoot,
            callback: { channel: 'castor', chatId: 'chat_123', accountIndex: 2, label: 'Harness Build', maxChars: 200 },
          },
        },
      },
    });
    const spawnOut = JSON.parse(spawnRes.json.result.content[0].text) as { run: { runId: string }; callbackRegistered: boolean; callbackId: string };
    assert.equal(spawnOut.callbackRegistered, true);
    assert.ok(spawnOut.callbackId.startsWith('cb_'));

    await waitFor(() => controls.length >= 2, 4000, 'second harness opened');
    const hCtrl = controls[1];
    hCtrl.emit({
      kind: 'tool_call', turnId: 't_h',
      call: {
        toolCallId: 'tc_1', canonicalName: 'Write', kind: 'native', toolName: 'Write', status: 'completed',
        arguments: { file_path: path.join(workspaceRoot, 'src/demo.ts') },
      },
    });
    hCtrl.finishTurn(`${'HEAD_START '.repeat(20)}MIDDLE_NOISE ${'TAIL_END '.repeat(20)}`);

    await waitFor(
      () => castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length === 1,
      4000,
      'harness Castor callback',
    );
    const call = castorMock.calls.find((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat')!;
    const callArgs = call.params?.arguments as Record<string, unknown>;
    assert.equal(callArgs.chat_id, 'chat_123');
    assert.equal(callArgs.account_index, 2);
    assert.equal(callArgs.wait_for_completion, false);
    assert.ok(String(callArgs.prompt).includes('Touched files: 1'));
    assert.ok(String(callArgs.prompt).includes('omitted'));
  });

  it('supports webhook retries, HTTP & Stdio callback-only MCP channels, probe, test, and manual retry routes', async () => {
    const controls: ScriptedSessionControl[] = [];
    const castorMock = await startMockMcpServer({ chatsCount: 3 });
    const customMcpMock = await startMockMcpServer();
    const { workspaceRoot, service, addr } = await startRig(controls);

    let webhookFailCount = 2;
    const webhookBodies: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const webhookServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      webhookBodies.push({ headers: req.headers, body });
      if (webhookFailCount > 0) {
        webhookFailCount -= 1;
        res.statusCode = 500;
        res.end('transient error');
        return;
      }
      res.statusCode = 200;
      res.end('webhook-ok');
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
    const webhookPort = (webhookServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => webhookServer.close(() => resolve())));
    const webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;

    const stdioOutFile = path.join(workspaceRoot, 'stdio-mcp-capture.json');
    const stdioScript = path.join(workspaceRoot, 'mock-stdio-mcp.mjs');
    fs.writeFileSync(stdioScript, [
      `import fs from 'node:fs';`,
      `import readline from 'node:readline';`,
      `const rl = readline.createInterface({ input: process.stdin });`,
      `rl.on('line', (line) => {`,
      `  const msg = JSON.parse(line);`,
      `  if (msg.method === 'initialize') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) + '\\n'); }`,
      `  else if (msg.method === 'tools/call') {`,
      `    fs.writeFileSync(${JSON.stringify(stdioOutFile)}, JSON.stringify(msg.params));`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'stdio-ok' }] } }) + '\\n');`,
      `  }`,
      `});`,
    ].join('\n'));

    service.updateSettings({
      callbacks: {
        enabled: true,
        castor: { enabled: true, mcpUrl: castorMock.url },
        channels: [
          { id: 'wh_retry', name: 'Webhook Retry', kind: 'webhook', enabled: true, url: webhookUrl, headers: { 'X-Webhook-Secret': 'sec-42' } },
          {
            id: 'mcp_http', name: 'HTTP MCP', kind: 'mcp', enabled: true, transport: 'http',
            url: customMcpMock.url, toolName: 'deliver_report',
            argsTemplate: { title: '{{label}}', body: '{{summary}}', meta: { id: '{{callbackId}}', runId: '{{runId}}' } },
          },
          {
            id: 'mcp_stdio', name: 'Stdio MCP', kind: 'mcp', enabled: true, transport: 'stdio',
            command: process.execPath, args: [stdioScript], toolName: 'stdio_notify',
            argsTemplate: { msg: '{{status}}:{{label}}' },
          },
        ],
      },
    });

    // 1) Webhook with 2 transient 500s -> succeeds on 3rd attempt
    const runWh = await service.spawnManagedHarness({
      parentConversationId: 'standalone',
      prompt: 'Run webhook task',
      cwd: workspaceRoot,
      callback: { channel: 'wh_retry', label: 'WH Label' },
    });
    await waitFor(() => controls.length >= 1, 4000, 'webhook harness');
    controls[0].finishTurn('Webhook summary');
    await waitFor(() => service.listCallbackDeliveries(10).some((d) => d.channelId === 'wh_retry' && d.status === 'delivered'), 4000, 'webhook retry delivered');
    assert.equal(webhookBodies.length, 3);
    assert.equal(webhookBodies[2].headers['x-webhook-secret'], 'sec-42');
    assert.equal(webhookBodies[2].body.hop, 1);
    assert.equal(webhookBodies[2].body.label, 'WH Label');

    // 2) Isolated HTTP MCP channel with recursive template substitution
    const runHttpMcp = await service.spawnManagedHarness({
      parentConversationId: 'standalone',
      prompt: 'Run HTTP MCP task',
      cwd: workspaceRoot,
      callback: { channel: 'mcp_http', label: 'HTTP MCP Label' },
    });
    await waitFor(() => controls.length >= 2, 4000, 'http mcp harness');
    controls[1].finishTurn('HTTP MCP body');
    await waitFor(() => customMcpMock.calls.some((c) => c.method === 'tools/call'), 4000, 'custom http mcp called');
    const mcpCall = customMcpMock.calls.find((c) => c.method === 'tools/call')!;
    assert.equal(mcpCall.params?.name, 'deliver_report');
    const tplArgs = mcpCall.params?.arguments as { title: string; body: string; meta: { id: string; runId: string } };
    assert.equal(tplArgs.title, 'HTTP MCP Label');
    assert.ok(tplArgs.body.includes('HTTP MCP body'));
    assert.equal(tplArgs.meta.runId, runHttpMcp.runId);

    // 3) Isolated Stdio MCP channel via POST /api/callbacks/test
    const testStdio = await httpJson<{ ok: boolean; data: { delivery: CallbackDeliveryRecord } }>(
      addr.baseUrl, 'POST', '/api/callbacks/test', { body: { channel: 'mcp_stdio', message: 'Stdio ping' } },
    );
    assert.equal(testStdio.status, 200);
    assert.equal(testStdio.json.data.delivery.status, 'delivered');
    const capturedStdio = JSON.parse(fs.readFileSync(stdioOutFile, 'utf8')) as { name: string; arguments: { msg: string } };
    assert.equal(capturedStdio.name, 'stdio_notify');
    assert.equal(capturedStdio.arguments.msg, 'completed:Test Callback');

    // 4) Castor probe: reachable vs unreachable (never 500)
    const probeOk = await httpJson<{ ok: boolean; data: CastorProbeResult }>(addr.baseUrl, 'POST', '/api/callbacks/castor/probe', { body: {} });
    assert.equal(probeOk.status, 200);
    assert.equal(probeOk.json.data.reachable, true);
    assert.equal(probeOk.json.data.extensionConnected, true);
    assert.equal(probeOk.json.data.chatsCount, 3);

    const probeDown = await httpJson<{ ok: boolean; data: CastorProbeResult }>(
      addr.baseUrl, 'POST', '/api/callbacks/castor/probe', { body: { mcpUrl: 'http://127.0.0.1:1/mcp' } },
    );
    assert.equal(probeDown.status, 200);
    assert.equal(probeDown.json.data.reachable, false);
    assert.ok(probeDown.json.data.error);

    // 5) Manual test failure + POST /api/callbacks/deliveries/:id/retry
    webhookFailCount = 1;
    const failTest = await httpJson<{ ok: boolean; data: { delivery: CallbackDeliveryRecord } }>(
      addr.baseUrl, 'POST', '/api/callbacks/test', { body: { channel: 'wh_retry', message: 'fail once' } },
    );
    assert.equal(failTest.json.data.delivery.status, 'failed');
    const retryRes = await httpJson<{ ok: boolean; data: { delivery: CallbackDeliveryRecord } }>(
      addr.baseUrl, 'POST', `/api/callbacks/deliveries/${failTest.json.data.delivery.id}/retry`,
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.data.delivery.status, 'delivered');
    assert.equal(retryRes.json.data.delivery.attempts, 2);

    const deliveriesRes = await httpJson<{ ok: boolean; data: { deliveries: CallbackDeliveryRecord[] } }>(
      addr.baseUrl, 'GET', '/api/callbacks/deliveries?limit=10',
    );
    assert.equal(deliveriesRes.status, 200);
    assert.ok(deliveriesRes.json.data.deliveries.length >= 3);
    void runWh;
  });

  it('never fires api_mcp_only callbacks for origin=human manual chats, auto-attaches for api, and blocks hop>1 loops', async () => {
    const controls: ScriptedSessionControl[] = [];
    const castorMock = await startMockMcpServer();
    const { workspaceRoot, service, addr } = await startRig(controls);
    await mcpInit(addr.baseUrl);

    service.updateSettings({
      callbacks: {
        enabled: true,
        defaultScope: 'api_mcp_only',
        castor: { enabled: true, mcpUrl: castorMock.url, defaultChatId: 'chat_auto', autoFallbackOnApiMcp: true },
      },
    });

    const conv = await service.createConversation({
      kind: 'dm', title: 'Origin Gating Chat', cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }], origin: 'human',
    });

    // 1) Human origin message -> MUST NOT trigger Castor callback even with autoFallbackOnApiMcp=true
    const humanPost = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human' },
      body: { content: 'Human chat message' },
    });
    assert.equal(humanPost.status, 200);
    await waitFor(() => controls.length >= 1, 4000, 'human session opened');
    controls[0].finishTurn('Human reply');
    await sleep(80);
    assert.equal(castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length, 0);

    // 2) Anti-loop guard: message containing [MBot Callback] on api/mcp origin -> MUST NOT trigger callback
    const loopPost = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'mcp' },
      body: { content: '[MBot Callback] Echoed notification should not loop' },
    });
    assert.equal(loopPost.status, 200);
    await waitFor(() => controls[0].sentTexts.length >= 2, 4000, 'loop message sent');
    controls[0].finishTurn('Ignored loop');
    await sleep(80);
    assert.equal(castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length, 0);

    // 3) Unlabeled API origin message -> auto-attaches Castor defaultChatId='chat_auto' and fires once
    const apiPost = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
      body: { content: 'Run API automated task' },
    });
    assert.equal(apiPost.status, 200);
    await waitFor(() => controls[0].sentTexts.length >= 3, 4000, 'api message sent');
    controls[0].finishTurn('API task finished');
    await waitFor(
      () => castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length === 1,
      4000,
      'auto-fallback Castor callback',
    );
    const callArgs = castorMock.calls.find((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat')!.params?.arguments as Record<string, unknown>;
    assert.equal(callArgs.chat_id, 'chat_auto');
    assert.ok(String(callArgs.prompt).includes('API task finished'));
  });

  it('picks the newest >200th partner reply in callbacks and mbot_get_status without stale 200-row truncation', async () => {
    const controls: ScriptedSessionControl[] = [];
    const castorMock = await startMockMcpServer();
    const { workspaceRoot, service, addr } = await startRig(controls);
    await mcpInit(addr.baseUrl);
    service.updateSettings({
      callbacks: { enabled: true, castor: { enabled: true, mcpUrl: castorMock.url } },
    });

    const conv = await service.createConversation({
      kind: 'dm', title: 'Long History Chat', cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }],
    });
    for (let i = 1; i <= 215; i += 1) {
      service.store.appendMessage({
        streamSeq: service.store.getLatestStreamSeq() + 1,
        conversationId: conv.id,
        senderKind: i % 2 === 1 ? 'user' : 'partner',
        senderId: i % 2 === 1 ? 'user' : 'mtcode',
        content: `Historical message #${i}`,
      });
    }

    const mcpDispatch = await httpJson<{ result: { content: Array<{ text: string }> } }>(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 20, method: 'tools/call',
        params: {
          name: 'mbot_dispatch_conversation',
          arguments: {
            conversationId: conv.id,
            content: 'Execute task after 215 messages',
            callback: { channel: 'castor', chatId: 'chat_long', label: 'Long Chat Task' },
          },
        },
      },
    });
    assert.equal(mcpDispatch.status, 200);
    await waitFor(() => controls.length >= 1, 4000, 'long-history session opened');
    controls[0].finishTurn('FRESH_REPLY_AFTER_215_MESSAGES');

    await waitFor(
      () => castorMock.calls.filter((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat').length === 1,
      4000,
      'Castor callback after >200 messages',
    );
    const callArgs = castorMock.calls.find((c) => c.method === 'tools/call' && c.params?.name === 'castor_chat')!.params?.arguments as Record<string, unknown>;
    assert.ok(String(callArgs.prompt).includes('FRESH_REPLY_AFTER_215_MESSAGES'));
    assert.ok(!String(callArgs.prompt).includes('Historical message #200'));

    const statusRes = await httpJson<{ result: { content: Array<{ text: string }> } }>(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 21, method: 'tools/call',
        params: { name: 'mbot_get_status', arguments: { conversationId: conv.id, messageLimit: 3 } },
      },
    });
    const statusJson = JSON.parse(statusRes.json.result.content[0].text) as { messages: Array<{ content: string }> };
    assert.equal(statusJson.messages.length, 3);
    assert.equal(statusJson.messages[statusJson.messages.length - 1].content, 'FRESH_REPLY_AFTER_215_MESSAGES');
  });

  it('retries transient MCP isError failures (e.g. Castor extension disconnect) and does not retry deterministic tool errors', async () => {
    for (const sample of [
      'Chrome extension is not connected to Castor daemon',
      'Request timed out after 15000ms',
      'Upstream gateway timeout',
      'connect ECONNREFUSED 127.0.0.1:18961',
      'read ECONNRESET',
      'TypeError: fetch failed',
      'Castor bridge disconnected',
      'HTTP 502 Bad Gateway',
      '503 Service Unavailable',
      '504 Gateway Timeout',
      'Service temporarily unavailable',
    ]) {
      assert.equal(isTransientMcpToolError(sample), true, `expected transient: ${sample}`);
    }
    for (const sample of [
      'invalid chat_id: chat_missing',
      'invalid chat_id: 15023',
      'Permission denied for castor_chat',
      'Missing required argument: prompt',
      'MCP tool returned isError=true.',
    ]) {
      assert.equal(isTransientMcpToolError(sample), false, `expected non-transient: ${sample}`);
    }

    const basePayload = {
      source: 'mbot' as const,
      callbackId: 'cb_t176',
      label: 'T176 Retry Test',
      status: 'completed' as const,
      summary: '[MBot Callback] T176 retry verification',
      conversationId: 'conv_t176',
      runId: null,
      hop: 1 as const,
      timestamp: new Date().toISOString(),
    };

    const transientMock = await startMockMcpServer({
      onToolCall: (_toolName, callIndex) => {
        if (callIndex <= 2) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Chrome extension is not connected to Castor daemon' }],
          };
        }
        return undefined;
      },
    });
    const deterministicMock = await startMockMcpServer({
      onToolCall: () => ({
        isError: true,
        content: [{ type: 'text', text: 'invalid chat_id: chat_nonexistent' }],
      }),
    });

    const dispatcher = new CallbackDispatcher({ retryDelaysMs: [10, 20, 30] });
    cleanups.push(() => dispatcher.close());

    const retryEvents: Array<{ attempt: number; errMsg: string }> = [];
    const recovered = await dispatcher.deliverWithRetry(
      { kind: 'castor', channelId: 'castor', mcpUrl: transientMock.url, chatId: 'chat_t176' },
      basePayload,
      (attempt, errMsg) => retryEvents.push({ attempt, errMsg }),
    );
    assert.equal(recovered.ok, true);
    assert.equal(recovered.attempts, 3);
    assert.equal(retryEvents.length, 2);
    assert.match(retryEvents[0].errMsg, /Chrome extension is not connected to Castor daemon/);
    assert.equal(transientMock.calls.filter((c) => c.method === 'tools/call').length, 3);

    const deterministicRetries: number[] = [];
    const failed = await dispatcher.deliverWithRetry(
      { kind: 'castor', channelId: 'castor', mcpUrl: deterministicMock.url, chatId: 'chat_nonexistent' },
      basePayload,
      (attempt) => deterministicRetries.push(attempt),
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.attempts, 1);
    assert.equal(deterministicRetries.length, 0);
    assert.match(failed.errorMessage ?? '', /invalid chat_id: chat_nonexistent/);
    assert.equal(deterministicMock.calls.filter((c) => c.method === 'tools/call').length, 1);
  });
});
