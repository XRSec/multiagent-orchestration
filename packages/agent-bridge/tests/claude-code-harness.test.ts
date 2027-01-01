/**
 * Purpose: Unit, cross-harness switching, and stdio smoke tests for ClaudeCodeHarnessAdapter and ClaudeStreamTransport.
 * Context: Verifies shared HarnessSessionHandle contracts, spawn redlines, stream-json translation, and real child stdio.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { resolveClaudeResultUsage } from '../src/harness/claude-result-usage.ts';
import { TurnUsageMetricsSchema } from '../src/contracts-lease.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ClaudeCodeHarnessAdapter,
  ImageAttachmentSchema,
  buildClaudeCodeSpawnArgs,
  buildUserPromptEnvelope,
  createPartnerBridgeRuntime,
  createPartnerCompiler,
  createStdioClaudeTransport,
  sanitizeClaudeSessionName,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
  type ImageAttachment,
  type NormalizedTurnEvent,
} from '../src/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..', '..', '..');
const REAL_PARTNER_DIR = path.join(REPO_ROOT, 'partners', 'research-auditor');
const cleanupQueue: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createTempPartnerSandbox(mcpUrl: string, harnessModels?: { agy?: string; 'claude-code'?: string }): { partnerDir: string; workspaceRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bridge-test-'));
  cleanupQueue.push(async () => fs.rmSync(root, { recursive: true, force: true }));
  const partnerDir = path.join(root, 'research-auditor');
  const workspaceRoot = path.join(root, 'workspace');
  fs.cpSync(REAL_PARTNER_DIR, partnerDir, { recursive: true });
  const mcpPath = path.join(partnerDir, 'mcp.json');
  const mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as { servers: Record<string, { type: string; url?: string; warmup?: boolean }> };
  mcpConfig.servers.citation_index = { type: 'http', url: mcpUrl, warmup: true };
  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
  if (harnessModels) {
    const manifestPath = path.join(partnerDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.harnessModels = harnessModels;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  }
  return { partnerDir, workspaceRoot };
}

function handleMcpRpc(res: http.ServerResponse, rpc: { id?: number | string | null; method?: string }): void {
  if (rpc.method === 'initialize') {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'claude-mcp-1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }));
  } else if (rpc.method === 'notifications/initialized') {
    res.writeHead(202, { 'mcp-session-id': 'claude-mcp-1' });
    res.end();
  } else if (rpc.method === 'tools/list') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'lookup' }] } }));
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
    handleMcpRpc(res, JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number | string | null; method?: string });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections?.(); for (const s of sockets) s.destroy(); server.close(() => resolve()); });
  cleanupQueue.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, close };
}

interface MockClaudeControls {
  spawnSpecs: ClaudeSpawnSpec[];
  sentFrames: Array<Record<string, unknown>>;
  closedCount: () => number;
  factory: ClaudeStreamTransportFactory;
  emitFrame(frame: Record<string, unknown>): void;
  emitClose(info: ClaudeTransportCloseInfo): void;
}

function createMockClaudeTransportFactory(): MockClaudeControls {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(info: ClaudeTransportCloseInfo) => void>();
  let closes = 0;

  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    const transport: ClaudeStreamTransport = {
      async send(frame) { sentFrames.push(frame); },
      onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
      onClose(handler) { closeListeners.add(handler); return () => closeListeners.delete(handler); },
      async close() { closes += 1; },
    };
    return transport;
  };
  return {
    spawnSpecs, sentFrames, closedCount: () => closes, factory,
    emitFrame: (frame) => { for (const h of [...frameListeners]) h(frame); },
    emitClose: (info) => { for (const h of [...closeListeners]) h(info); },
  };
}

function createMockAgyFactory(): { spawnSpecs: AcpSpawnSpec[]; factory: AcpTransportFactory; emitNotification(m: string, p: unknown): void } {
  const spawnSpecs: AcpSpawnSpec[] = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  const factory: AcpTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    const transport: AcpTransport = {
      async request<T>(method: string): Promise<T> {
        if (method === 'initialize') return { protocolVersion: 1 } as T;
        if (method === 'session/new') return { sessionId: 'agy-ext-1' } as T;
        if (method === 'session/prompt') return { stopReason: 'end_turn' } as T;
        return {} as T;
      },
      async notify() {},
      onNotification: (h) => { listeners.add(h); return () => listeners.delete(h); },
      onServerRequest() {},
      async close() {},
    };
    return transport;
  };
  return { spawnSpecs, factory, emitNotification: (m, p) => { for (const h of [...listeners]) h(m, p); } };
}

function readArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

describe('ClaudeCodeHarnessAdapter & ClaudeStreamTransport', () => {
  it('builds isolated spawn args with --system-prompt, --strict-mcp-config, --setting-sources "" and --plugin-dir before --mcp-config', () => {
    const args = buildClaudeCodeSpawnArgs({
      systemPrompt: 'PURE SOUL PROMPT',
      allowedTools: ['Read', 'Grep', 'Skill'],
      pluginDirs: ['/tmp/plugin-a', '/tmp/plugin-a', '  ', '/tmp/plugin-b'],
      model: 'claude-sonnet-4-5',
      resumeSessionId: 'cc-prev-1',
      mcpBindings: [
        { name: 'mbot-runtime', transport: 'http', warmedUp: true, fallbackUsed: false, effectiveSpec: { type: 'http', url: 'http://127.0.0.1:4200/mcp' } },
        { name: 'citation_index', transport: 'http', warmedUp: true, fallbackUsed: false, effectiveSpec: { type: 'http', url: 'http://127.0.0.1:4100/mcp', headers: { Authorization: 'Bearer tok' } } },
        { name: 'local_tool', transport: 'stdio', warmedUp: false, fallbackUsed: false, effectiveSpec: { type: 'stdio', command: 'node', args: ['srv.js'], env: { MODE: '1' } } },
      ],
      extraArgs: ['--max-turns', '5'],
    });
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(readArgValue(args, '--setting-sources'), '');
    assert.ok(args.includes('--disable-slash-commands'));
    assert.ok(args.includes('--permission-prompt-tool=stdio'));
    assert.equal(readArgValue(args, '--disallowedTools'), 'Workflow');
    assert.equal(readArgValue(args, '--system-prompt'), 'PURE SOUL PROMPT');
    assert.equal(readArgValue(args, '--model'), 'claude-sonnet-4-5');
    assert.equal(readArgValue(args, '--resume'), 'cc-prev-1');
    assert.equal(args.includes('--fork-session'), false);
    assert.equal(readArgValue(args, '--tools'), 'Read,Grep,Skill');
    const pluginIndices = args.flatMap((v, idx) => (v === '--plugin-dir' ? [idx] : []));
    assert.equal(pluginIndices.length, 2);
    assert.equal(args[pluginIndices[0]! + 1], '/tmp/plugin-a');
    assert.equal(args[pluginIndices[1]! + 1], '/tmp/plugin-b');
    assert.ok(pluginIndices[1]! < args.indexOf('--mcp-config'));
    assert.deepEqual(JSON.parse(readArgValue(args, '--mcp-config') ?? '{}'), {
      mcpServers: {
        'mbot-runtime': { type: 'http', url: 'http://127.0.0.1:4200/mcp' },
      },
    });
    assert.throws(() => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--append-system-prompt', 'bad'] }), /Forbidden Claude Code flag/);
    assert.throws(() => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--append-system-prompt=bad'] }), /Forbidden Claude Code flag/);
    assert.throws(() => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--plugin-dir', '/tmp/bad'] }), /Forbidden Claude Code flag/);
    assert.throws(() => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--system-prompt-file', '/tmp/bad.md'] }), /Forbidden Claude Code flag/);
    assert.throws(() => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--agents=/tmp/bad.json'] }), /Forbidden Claude Code flag/);

    const fileArgs = buildClaudeCodeSpawnArgs({
      systemPromptFile: '/tmp/runtime/prompts/research-auditor.md',
      systemPrompt: 'IGNORED INLINE PROMPT',
      agentsFile: '/tmp/runtime/rosters/research-auditor.json',
      allowedTools: ['Read', 'Edit', 'Bash'],
    });
    assert.equal(readArgValue(fileArgs, '--system-prompt-file'), '/tmp/runtime/prompts/research-auditor.md');
    assert.equal(fileArgs.includes('--system-prompt'), false);
    assert.equal(readArgValue(fileArgs, '--agents'), '/tmp/runtime/rosters/research-auditor.json');
    assert.throws(() => buildClaudeCodeSpawnArgs({ allowedTools: ['Read'] }), /systemPrompt or systemPromptFile/);
  });

  it('switches the exact same partners/research-auditor asset seamlessly between agy and claude-code', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url, { agy: 'gemini-4-carbon-high', 'claude-code': 'sonnet' });
    const agyMock = createMockAgyFactory();
    const claudeMock = createMockClaudeTransportFactory();
    const runtime = createPartnerBridgeRuntime({ transportFactory: agyMock.factory, claudeTransportFactory: claudeMock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());

    const agyArtifact = await createPartnerCompiler('agy').compile({ partnerDir, workspaceRoot });
    const claudeArtifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    assert.equal(agyArtifact.snapshot.soulSha256, claudeArtifact.snapshot.soulSha256);
    assert.deepEqual(agyArtifact.snapshot.allowedNativeTools, ['read_file', 'grep_search', 'find_by_name']);
    assert.deepEqual(claudeArtifact.snapshot.allowedNativeTools, ['Read', 'Grep', 'Glob', 'Skill']);
    const stripGuidance = (text: string) =>
      text.replace(/\n\n<harness_execution_guidance harness="[^"]+">[\s\S]*?<\/harness_execution_guidance>/g, '');
    assert.equal(agyArtifact.subagentSpec.systemPrompt, stripGuidance(claudeArtifact.subagentSpec.systemPrompt));
    assert.match(claudeArtifact.subagentSpec.systemPrompt, /<harness_execution_guidance harness="claude-code">/);
    assert.equal(
      claudeArtifact.compiledPluginDir,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'claude-plugins', 'research-auditor'),
    );

    const agyHandle = await runtime.daemon.openManagedSession(runtime.agyAdapter, { sessionId: 'switch-agy', artifact: agyArtifact, cwd: workspaceRoot });
    const claudeHandle = await runtime.daemon.openManagedSession(runtime.claudeCodeAdapter, { sessionId: 'switch-cc', artifact: claudeArtifact, cwd: workspaceRoot });
    const spawnArgs = claudeMock.spawnSpecs[0]?.args ?? [];
    assert.equal(readArgValue(spawnArgs, '--tools'), 'Read,Grep,Glob,Skill');
    assert.equal(readArgValue(spawnArgs, '--plugin-dir'), claudeArtifact.compiledPluginDir);
    assert.ok(spawnArgs.includes('--disable-slash-commands'));

    const agyTurn = agyHandle.sendPrompt({ turnId: 't-agy', text: 'Audit' });
    agyMock.emitNotification('session/update', { sessionId: 'agy-ext-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'AGY ok' } } });
    await agyTurn;

    const ccTurn = claudeHandle.sendPrompt({ turnId: 't-cc', text: 'Audit' });
    claudeMock.emitFrame({ type: 'system', subtype: 'init', session_id: 'cc-sess-1' });
    claudeMock.emitFrame({ type: 'assistant', message: { model: 'main', usage: { input_tokens: 8, cache_read_input_tokens: 50 }, content: [{ type: 'text', text: 'CC ok' }] } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 999 },
      modelUsage: { child: { contextWindow: 1_000_000 }, main: { contextWindow: 272_000 } } });
    await ccTurn;

    const agyEvents: NormalizedTurnEvent[] = [];
    const ccEvents: NormalizedTurnEvent[] = [];
    agyHandle.subscribe((e) => agyEvents.push(e))();
    claudeHandle.subscribe((e) => ccEvents.push(e))();
    assert.deepEqual(agyEvents.map((e) => e.kind), ['turn_started', 'text_delta', 'turn_completed']);
    assert.deepEqual(ccEvents.map((e) => e.kind), ['turn_started', 'text_delta', 'turn_completed']);
    assert.equal(claudeHandle.externalSessionId, 'cc-sess-1');
    const completed = ccEvents.at(-1);
    assert.ok(completed?.kind === 'turn_completed');
    assert.deepEqual(TurnUsageMetricsSchema.parse(completed.usage), { inputTokens: 8, cacheReadInputTokens: 50, totalContextTokens: 58, contextWindow: 272_000 });
  });

  it('matches canonical names then falls back to the largest valid model window', () => {
    const frame = { modelUsage: { alias: { canonicalModel: 'main', contextWindow: 200000 }, other: { contextWindow: 500000 },
      bad: { contextWindow: 900000.5 }, invalid: { contextWindow: '1000000' } } };
    assert.deepEqual(resolveClaudeResultUsage(frame, undefined, 'main'), { contextWindow: 200000 });
    assert.deepEqual(resolveClaudeResultUsage(frame), { contextWindow: 500000 });
    assert.equal(resolveClaudeResultUsage({ modelUsage: { a: { contextWindow: 0 } } }), undefined);
    assert.equal(TurnUsageMetricsSchema.safeParse({ contextWindow: -1 }).success, false);
  });

  it('translates stream_event without duplicate assistant text, normalizes MCP tool_use/tool_result, steers, and aborts', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url, { 'claude-code': 'claude-opus-4-1' });
    const mock = createMockClaudeTransportFactory();
    const runtime = createPartnerBridgeRuntime({ claudeTransportFactory: mock.factory });
    cleanupQueue.push(() => runtime.daemon.shutdownAll());

    const artifact = await runtime.compilerRegistry['claude-code'].compile({ partnerDir, workspaceRoot });
    const handle = await runtime.daemon.openManagedSession(runtime.claudeCodeAdapter, { sessionId: 'cc-full-1', artifact, cwd: workspaceRoot });

    const spawnArgs = mock.spawnSpecs[0]?.args ?? [];
    assert.equal(readArgValue(spawnArgs, '--system-prompt-file'), artifact.systemPromptFile);
    assert.equal(spawnArgs.includes('--system-prompt'), false);
    assert.equal(fs.readFileSync(artifact.systemPromptFile!, 'utf8'), artifact.subagentSpec.systemPrompt);
    assert.ok(spawnArgs.includes('--disable-slash-commands'));
    const mcpArg = JSON.parse(readArgValue(spawnArgs, '--mcp-config') ?? '{}') as { mcpServers: Record<string, { url: string }> };
    assert.deepEqual(Object.keys(mcpArg.mcpServers), []);

    assert.deepEqual(await handle.steer({ text: 'Too early' }), { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });

    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((e) => events.push(e));
    let turnDone = false;
    const turnPromise = handle.sendPrompt({ turnId: 'turn-1', text: 'Check citations' }).then((r) => { turnDone = true; return r; });

    mock.emitFrame({ type: 'system', subtype: 'init', session_id: 'cc-ext-99' });
    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking...' } } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } });
    mock.emitFrame({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'Checking...' },
          { type: 'text', text: 'Hello' },
          { type: 'tool_use', id: 'tu-1', name: 'mcp__citation_index__lookup', input: { query: 'contracts' } },
          { type: 'tool_use', id: 'tu-2', name: 'Read', input: { file_path: 'README.md' } },
        ],
      },
    });
    mock.emitFrame({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: [{ type: 'text', text: 'ok' }], is_error: false },
          { type: 'tool_result', tool_use_id: 'tu-2', content: 'ENOENT', is_error: true },
        ],
      },
    });

    assert.deepEqual(await handle.steer({ text: 'Also check SOUL.md' }), { outcome: 'injected' });
    await handle.abort();
    assert.deepEqual(mock.sentFrames.at(-1), { type: 'control_request', request_id: 'ctrl-1', request: { subtype: 'interrupt' } });

    // T192: steer merges into the active turn, so the single result settles the turn and any extra stale result is ignored.
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(turnDone, true);
    assert.equal(handle.getState().state, 'idle');

    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await Promise.resolve();
    unsub();

    assert.equal(handle.externalSessionId, 'cc-ext-99');
    assert.deepEqual(events.filter((e) => e.kind === 'text_delta').map((e) => (e.kind === 'text_delta' ? e.delta : '')), ['Hel', 'lo']);
    assert.deepEqual(events.filter((e) => e.kind === 'thinking_delta').map((e) => (e.kind === 'thinking_delta' ? e.delta : '')), ['Checking...']);
    const toolCalls = events.filter((e) => e.kind === 'tool_call');
    assert.equal(toolCalls.length, 2);
    if (toolCalls[0]?.kind === 'tool_call') {
      assert.equal(toolCalls[0].call.kind, 'mcp');
      assert.equal(toolCalls[0].call.serverName, 'citation_index');
      assert.equal(toolCalls[0].call.toolName, 'lookup');
      assert.equal(toolCalls[0].call.canonicalName, 'mcp__citation_index__lookup');
    }
    const updates = events.filter((e) => e.kind === 'tool_call_update');
    assert.equal(updates.length, 2);
    if (updates[0]?.kind === 'tool_call_update' && updates[1]?.kind === 'tool_call_update') {
      assert.equal(updates[0].call.status, 'completed');
      assert.equal(updates[1].call.status, 'failed');
      assert.equal(updates[1].call.output, 'ENOENT');
    }
    assert.equal(events.at(-1)?.kind, 'turn_completed');
  });

  it('handles can_use_tool permissions in ask (with afterSeq replay & close cancel), auto-allow, and turn errors', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });

    const askHandle = await adapter.openSession({ sessionId: 'cc-perm-ask', artifact, cwd: workspaceRoot, permissionPolicy: 'ask' });
    cleanupQueue.push(() => askHandle.close());
    mock.emitFrame({
      type: 'control_request', request_id: 'cli-req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu-1' },
    });
    const replayed: NormalizedTurnEvent[] = [];
    askHandle.subscribe((e) => replayed.push(e), { afterSeq: 0 })();
    assert.deepEqual(replayed.map(e => e.kind), ['turn_started', 'permission_requested']);
    assert.match(replayed[0].turnId, /^bg-/);
    assert.equal(replayed[1].turnId, replayed[0].turnId);
    const permission = replayed[1];
    assert.ok(permission.kind === 'permission_requested');
    assert.deepEqual(permission.options.map(o => o.optionId), ['allow', 'deny']);
    await askHandle.respondPermission({ requestId: permission.requestId, optionId: 'allow' });
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-req-1', response: { behavior: 'allow', updatedInput: { command: 'ls' }, toolUseID: 'toolu-1' } },
    });

    mock.emitFrame({
      type: 'control_request', request_id: 'cli-req-2',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { path: 'a.txt' }, tool_use_id: 'toolu-2' },
    });
    await askHandle.close();
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-req-2', response: { behavior: 'deny', message: 'Permission denied by operator', toolUseID: 'toolu-2' } },
    });

    const autoHandle = await adapter.openSession({ sessionId: 'cc-perm-auto', artifact, cwd: workspaceRoot, permissionPolicy: 'auto-allow' });
    cleanupQueue.push(() => autoHandle.close());
    mock.emitFrame({
      type: 'control_request', request_id: 'cli-req-3',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file: 'x.ts' }, tool_use_id: 'toolu-3' },
    });
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-req-3', response: { behavior: 'allow', updatedInput: { file: 'x.ts' }, toolUseID: 'toolu-3' } },
    });

    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false });
    assert.equal(autoHandle.getState().state, 'idle');
    const errPrompt = autoHandle.sendPrompt({ turnId: 't-err', text: 'Fail me' });
    mock.emitFrame({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Quota exceeded' });
    await assert.rejects(() => errPrompt, /Quota exceeded/);
    assert.equal(autoHandle.getState().state, 'errored');
  });

  it('runs a real createStdioClaudeTransport child-process NDJSON smoke check and cleanly tears down on SIGTERM', async () => {
    const script = [
      'const rl = require("readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.type === "user") {',
      '    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "node-smoke-1" }));',
      '    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "smoke-ok" }] } }));',
      '    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" }));',
      '  }',
      '});',
      'process.on("SIGTERM", () => process.exit(0));',
    ].join(' ');

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const adapter = new ClaudeCodeHarnessAdapter({
      claudeCommand: process.execPath,
      transportFactory: (spec) => createStdioClaudeTransport({ command: process.execPath, args: ['-e', script], cwd: spec.cwd }),
    });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    const handle = await adapter.openSession({ sessionId: 'stdio-smoke-1', artifact, cwd: workspaceRoot });
    cleanupQueue.push(() => handle.close());

    await handle.sendPrompt({ turnId: 'smoke-turn', text: 'ping' });
    assert.equal(handle.externalSessionId, 'node-smoke-1');
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e))();
    assert.deepEqual(events.map((e) => e.kind), ['turn_started', 'text_delta', 'turn_completed']);
    await handle.close();
    assert.equal(handle.getState().state, 'closed');
  });

  it('validates compiled partner plugin and CLI flags against host claude binary when installed (zero billing)', async (t) => {
    const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const home = os.homedir();
    const candidates = [
      ...pathEntries.map((dir) => path.join(dir, 'claude')),
      path.join(home, '.local', 'bin', 'claude'),
      path.join(home, 'Library', 'pnpm', 'bin', 'claude'),
    ];
    const claudeBin = candidates.find((candidate) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    if (!claudeBin) {
      t.skip('claude CLI binary not installed on host');
      return;
    }

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    assert.equal(
      artifact.compiledPluginDir,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'claude-plugins', 'research-auditor'),
    );

    const spawnArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: artifact.subagentSpec.systemPrompt,
      allowedTools: artifact.snapshot.allowedNativeTools,
    });
    assert.ok(spawnArgs.includes('--disable-slash-commands'));
    const helpOut = execFileSync(claudeBin, [...spawnArgs, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /Usage:\s+claude/);
  });

  it('emits --fork-session only on forked resume, keeps externalSessionId undefined pre-init, and syncs init/result session_id', async () => {
    const forkedArgs = buildClaudeCodeSpawnArgs({ useDefaultAgent: true, resumeSessionId: 'cc-orig-1', forkSession: true });
    assert.equal(readArgValue(forkedArgs, '--disallowedTools'), 'Workflow');
    assert.equal(readArgValue(forkedArgs, '--resume'), 'cc-orig-1');
    assert.equal(forkedArgs.includes('--fork-session'), true);
    assert.equal(buildClaudeCodeSpawnArgs({ useDefaultAgent: true, forkSession: true }).includes('--fork-session'), false);

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });

    const directHandle = await adapter.openSession({
      sessionId: 'cc-direct-resume', artifact, cwd: workspaceRoot, resumeExternalSessionId: 'cc-orig-1',
    });
    cleanupQueue.push(() => directHandle.close());
    assert.equal(mock.spawnSpecs[0]?.args.includes('--fork-session'), false);
    assert.equal(directHandle.externalSessionId, 'cc-orig-1');

    const forkHandle = await adapter.openSession({
      sessionId: 'cc-fork-resume', artifact, cwd: workspaceRoot, resumeExternalSessionId: 'cc-orig-1', forkSession: true,
    });
    cleanupQueue.push(() => forkHandle.close());
    assert.equal(readArgValue(mock.spawnSpecs[1]?.args ?? [], '--resume'), 'cc-orig-1');
    assert.equal(mock.spawnSpecs[1]?.args.includes('--fork-session'), true);
    assert.equal(forkHandle.externalSessionId, undefined);

    const okTurn = forkHandle.sendPrompt({ turnId: 'fork-t1', text: 'Continue safely' });
    mock.emitFrame({ type: 'system', subtype: 'init', session_id: 'cc-forked-init-1' });
    assert.equal(forkHandle.externalSessionId, 'cc-forked-init-1');
    mock.emitFrame({ type: 'assistant', message: { content: [{ type: 'text', text: 'Forked ok' }] } });
    mock.emitFrame({ type: 'result', subtype: 'success', session_id: 'cc-forked-res-2', is_error: false, stop_reason: 'end_turn' });
    await okTurn;
    assert.equal(forkHandle.externalSessionId, 'cc-forked-res-2');

    const errTurn = forkHandle.sendPrompt({ turnId: 'fork-t2', text: 'Fail after session_id' });
    mock.emitFrame({ type: 'result', subtype: 'error_during_execution', session_id: 'cc-forked-err-3', is_error: true, result: 'Boom' });
    await assert.rejects(() => errTurn, /Boom/);
    assert.equal(forkHandle.externalSessionId, 'cc-forked-err-3');
  });

  it('sends multimodal ImageAttachment blocks via ClaudeSessionHandle.sendPrompt and buildUserPromptEnvelope', async () => {
    const attachment: ImageAttachment = ImageAttachmentSchema.parse({
      id: 'img-1',
      name: 'chart.png',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    });
    assert.deepEqual(buildUserPromptEnvelope('Describe this', [attachment]), {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: attachment.dataBase64 } },
        ],
      },
      parent_tool_use_id: null,
    });
    assert.deepEqual(buildUserPromptEnvelope('', [attachment]), {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: attachment.dataBase64 } },
        ],
      },
      parent_tool_use_id: null,
    });

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    const handle = await adapter.openSession({ sessionId: 'cc-mm-1', artifact, cwd: workspaceRoot });
    cleanupQueue.push(() => handle.close());

    const turnPromise = handle.sendPrompt({ turnId: 'mm-t1', text: 'Inspect screenshot', attachments: [attachment] });
    assert.deepEqual(mock.sentFrames[0], {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect screenshot' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: attachment.dataBase64 } },
        ],
      },
      parent_tool_use_id: null,
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
  });

  it('treats empty SOUL.md as useDefaultAgent in ClaudeCodeHarnessAdapter and blocks newly forbidden extraArgs', async () => {
    for (const flag of [
      '--tools=Bash',
      '--allowedTools=Read',
      '--allowed-tools',
      '--disallowedTools=Bash',
      '--disallowed-tools',
      '--permission-mode=bypassPermissions',
      '--dangerously-skip-permissions',
      '--settings={}',
    ]) {
      assert.throws(() => buildClaudeCodeSpawnArgs({ useDefaultAgent: true, extraArgs: [flag] }), /Forbidden Claude Code flag/);
    }

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const compiled = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    const emptyPromptArtifact = {
      ...compiled,
      systemPromptFile: undefined,
      subagentSpec: { ...compiled.subagentSpec, systemPrompt: '   ' },
    };

    const handle = await adapter.openSession({ sessionId: 'cc-empty-soul', artifact: emptyPromptArtifact, cwd: workspaceRoot });
    cleanupQueue.push(() => handle.close());
    const spawnedArgs = mock.spawnSpecs[0]?.args ?? [];
    assert.equal(spawnedArgs.includes('--system-prompt'), false);
    assert.equal(spawnedArgs.includes('--system-prompt-file'), false);
  });

  it('forwards ImageAttachment[] in ClaudeSessionHandle.steer and injects workspace CLAUDE.md/AGENTS.md on first turn only', async () => {
    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, 'CLAUDE.md'), '# Workspace Claude Rules\nAlways run verify.', 'utf8');
    fs.writeFileSync(path.join(workspaceRoot, 'AGENTS.md'), '# Agents Charter\nKeep files under 500 lines.', 'utf8');

    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });
    const handle = await adapter.openSession({ sessionId: 'cc-charter-1', artifact, cwd: workspaceRoot });
    cleanupQueue.push(() => handle.close());

    const attachment: ImageAttachment = ImageAttachmentSchema.parse({
      id: 'img-steer-1',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    });

    const firstTurn = handle.sendPrompt({ turnId: 'charter-t1', text: 'First prompt' });
    const firstFrame = mock.sentFrames[0] as { message: { content: string } };
    assert.match(firstFrame.message.content, /^<workspace_charter>\n## CLAUDE\.md\n# Workspace Claude Rules/);
    assert.match(firstFrame.message.content, /## AGENTS\.md\n# Agents Charter/);
    assert.match(firstFrame.message.content, /<\/workspace_charter>\n\nFirst prompt$/);

    const steerRes = await handle.steer({ text: 'Steer with image', attachments: [attachment] });
    assert.deepEqual(steerRes, { outcome: 'injected' });
    assert.deepEqual(mock.sentFrames[1], {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Steer with image' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: attachment.dataBase64 } },
        ],
      },
      parent_tool_use_id: null,
    });

    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'tool_use' });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await firstTurn;

    const secondTurn = handle.sendPrompt({ turnId: 'charter-t2', text: 'Second prompt' });
    assert.deepEqual(mock.sentFrames[2], {
      type: 'user',
      message: { role: 'user', content: 'Second prompt' },
      parent_tool_use_id: null,
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await secondTurn;

    const resumedHandle = await adapter.openSession({
      sessionId: 'cc-charter-resumed',
      artifact,
      cwd: workspaceRoot,
      resumeExternalSessionId: 'cc-existing-1',
    });
    cleanupQueue.push(() => resumedHandle.close());
    const resumedTurn = resumedHandle.sendPrompt({ turnId: 'resumed-t1', text: 'Resumed prompt' });
    assert.deepEqual(mock.sentFrames[3], {
      type: 'user',
      message: { role: 'user', content: 'Resumed prompt' },
      parent_tool_use_id: null,
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await resumedTurn;
  });

  it('sanitizes sessionName and emits --name only on fresh or forked Claude spawns while blocking --name in extraArgs', async () => {
    assert.equal(sanitizeClaudeSessionName(undefined), undefined);
    assert.equal(sanitizeClaudeSessionName('   \r\n\t\x00\x1f\x7f  '), undefined);
    assert.equal(sanitizeClaudeSessionName('  [Distiller]\n\tRun\x07   Title  '), '[Distiller] Run Title');
    const longInput = `${'a'.repeat(118)}   ${'b'.repeat(20)}`;
    const sanitizedLong = sanitizeClaudeSessionName(longInput);
    assert.ok(sanitizedLong !== undefined && sanitizedLong.length <= 120);
    assert.equal(sanitizedLong, `${'a'.repeat(118)} b`);

    const freshArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: 'PURE SOUL',
      allowedTools: ['Read'],
      sessionName: '  Main\nSession\tTitle  ',
    });
    assert.equal(readArgValue(freshArgs, '--name'), 'Main Session Title');

    const forkArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: 'PURE SOUL',
      allowedTools: ['Read'],
      resumeSessionId: 'cc-prev-1',
      forkSession: true,
      sessionName: 'Forked Title',
    });
    assert.equal(readArgValue(forkArgs, '--name'), 'Forked Title');
    assert.ok(forkArgs.includes('--fork-session'));

    const resumeArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: 'PURE SOUL',
      allowedTools: ['Read'],
      resumeSessionId: 'cc-prev-1',
      sessionName: 'Should Not Emit',
    });
    assert.equal(resumeArgs.includes('--name'), false);

    assert.throws(
      () => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--name', 'spoof'] }),
      /Forbidden Claude Code flag/,
    );
    assert.throws(
      () => buildClaudeCodeSpawnArgs({ systemPrompt: 'ok', allowedTools: [], extraArgs: ['--name=spoof'] }),
      /Forbidden Claude Code flag/,
    );

    const mcpServer = await startEphemeralMcpServer();
    const { partnerDir, workspaceRoot } = createTempPartnerSandbox(mcpServer.url);
    const mock = createMockClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = await createPartnerCompiler('claude-code').compile({ partnerDir, workspaceRoot });

    const freshHandle = await adapter.openSession({
      sessionId: 'cc-named-fresh',
      artifact,
      cwd: workspaceRoot,
      sessionName: 'Adapter\nFresh\tName',
    });
    cleanupQueue.push(() => freshHandle.close());
    assert.equal(readArgValue(mock.spawnSpecs[0]?.args ?? [], '--name'), 'Adapter Fresh Name');

    const resumedHandle = await adapter.openSession({
      sessionId: 'cc-named-resumed',
      artifact,
      cwd: workspaceRoot,
      resumeExternalSessionId: 'cc-ext-99',
      sessionName: 'Ignored On Resume',
    });
    cleanupQueue.push(() => resumedHandle.close());
    assert.equal((mock.spawnSpecs[1]?.args ?? []).includes('--name'), false);
  });
});
