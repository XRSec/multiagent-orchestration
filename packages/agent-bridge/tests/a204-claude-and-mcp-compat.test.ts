/**
 * Purpose: Unit and integration tests for A-204 Claude Code and Codemode MCP compatibility updates.
 * Context: Verifies 10m MCP timeout + progress renewal, SSE relay streaming, stdout-close rejection, refusal/model-access classification, and cross-dir fork migration.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a204-claude-and-mcp-compat.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ClaudeCodeHarnessAdapter,
  DefaultMcpLifecycleManager,
  MbotRuntimeMcpServer,
  StdioMcpPool,
  createCodemodeToolsApi,
  createDefaultBuiltInArtifact,
  createStdioClaudeTransport,
  extractClaudeTurnFailure,
  extractTurnError,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import { DEFAULT_MCP_CALL_TIMEOUT_MS } from '../src/codemode/skill-mcp-tools.ts';
import { migrateLegacyClaudeSessionIfNeeded } from '../src/harness/claude-session-migration.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockClaudeFactory() {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<() => void>();
  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    return {
      pid: 45454,
      async send() {},
      onFrame(handler) {
        frameListeners.add(handler);
        return () => frameListeners.delete(handler);
      },
      onClose() {
        return () => {};
      },
      async close() {
        for (const h of [...closeListeners]) h();
      },
    } satisfies ClaudeStreamTransport;
  };
  return {
    spawnSpecs,
    factory,
    emit: (frame: Record<string, unknown>) => {
      for (const h of [...frameListeners]) h(frame);
    },
  };
}

function startSseProgressMcpServer(options: {
  progressIntervalMs: number;
  progressCount: number;
  hangWithoutResponse?: boolean;
}) {
  const sockets = new Set<net.Socket>();
  const seenTokens: Array<string | number | undefined> = [];
  let sessionCounter = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number | string;
      method?: string;
      params?: { _meta?: { progressToken?: string | number } };
    };
    if (rpc.method === 'initialize') {
      sessionCounter += 1;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `sse-sess-${sessionCounter}` });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'long_job' }] } }));
      return;
    }
    if (rpc.method === 'tools/call') {
      const token = rpc.params?._meta?.progressToken;
      seenTokens.push(token);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders?.();
      if (options.hangWithoutResponse) return;
      for (let i = 1; i <= options.progressCount; i += 1) {
        await new Promise((r) => setTimeout(r, options.progressIntervalMs));
        if (res.writableEnded || res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress: i, total: options.progressCount },
          })}\n\n`,
        );
      }
      await new Promise((r) => setTimeout(r, options.progressIntervalMs));
      if (!res.writableEnded && !res.destroyed) {
        res.end(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { ok: true, steps: options.progressCount },
          })}\n\n`,
        );
      }
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return {
    seenTokens,
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }));
      return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/mcp`;
    },
  };
}

describe('A-204 Item 1: 10m MCP timeout, notifications/progress renewal, relay SSE streaming, and codemode deadline', () => {
  it('sets DEFAULT_MCP_CALL_TIMEOUT_MS to 600_000ms and supports explicit per-call timeoutMs overrides', async () => {
    assert.equal(DEFAULT_MCP_CALL_TIMEOUT_MS, 600_000);
    const root = createTempDir('a204-mcp-override-');
    const srv = startSseProgressMcpServer({ progressIntervalMs: 40, progressCount: 0, hangWithoutResponse: true });
    const url = await srv.start();
    const spec = { type: 'http' as const, url, warmup: false };
    const tools = createCodemodeToolsApi({
      partnerId: 'p-override', conversationId: 'c-override', workspaceRoot: root,
      snapshot: {
        partnerId: 'p-override', harness: 'claude-code', soulSha256: 's', allowedNativeTools: [], resolvedSkills: [],
        resolvedMcpServers: [{ name: 'slow_http', source: 'shared', transport: 'http', spec, configSha256: 'c' }],
        runtimeEpochSha256: 'e', createdAt: new Date().toISOString(),
      },
      preparedMcp: {
        partnerId: 'p-override',
        activeBindings: [{ name: 'slow_http', transport: 'http', effectiveSpec: spec, warmedUp: false, fallbackUsed: false }],
        blockedServers: [], dispose: async () => {},
      },
    });
    await assert.rejects(() => tools.call_mcp({ server: 'slow_http', tool: 'long_job', timeoutMs: -5 }), /positive finite number/);
    await assert.rejects(() => tools.call_mcp({ server: 'slow_http', tool: 'long_job', timeoutMs: 80 }), /aborted|timeout/i);
  });

  it('renews stdio MCP call timeout on notifications/progress frames and skips idle kill while call is pending', async () => {
    const root = createTempDir('a204-stdio-progress-');
    const script = path.join(root, 'progress-stdio-mcp.mjs');
    fs.writeFileSync(
      script,
      [
        'import readline from "node:readline";',
        'readline.createInterface({ input: process.stdin }).on("line", async (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25" } }) + "\\n");',
        '  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "run" }] } }) + "\\n");',
        '  else if (m.method === "tools/call") {',
        '    const token = m.params?._meta?.progressToken;',
        '    for (let i = 1; i <= 5; i += 1) { await new Promise((r) => setTimeout(r, 110)); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: i, total: 5 } }) + "\\n"); }',
        '    await new Promise((r) => setTimeout(r, 110));',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { done: true, tokenSeen: Boolean(token) } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
    );
    const stdioPool = new StdioMcpPool({ idleTimeoutMs: 250 });
    cleanups.push(() => stdioPool.dispose());
    const spec = { type: 'stdio' as const, command: process.execPath, args: [script] };
    const tools = createCodemodeToolsApi({
      partnerId: 'p-stdio', conversationId: 'c-stdio', workspaceRoot: root, stdioPool, mcpCallTimeoutMs: 3_000,
      snapshot: {
        partnerId: 'p-stdio', harness: 'claude-code', soulSha256: 's', allowedNativeTools: [], resolvedSkills: [],
        resolvedMcpServers: [{ name: 'stdio_prog', source: 'private', transport: 'stdio', spec, configSha256: 'c' }],
        runtimeEpochSha256: 'e', createdAt: new Date().toISOString(),
      },
      preparedMcp: {
        partnerId: 'p-stdio',
        activeBindings: [{ name: 'stdio_prog', transport: 'stdio', effectiveSpec: spec, warmedUp: false, fallbackUsed: false }],
        blockedServers: [], dispose: async () => {},
      },
    });
    // Pre-warm initialize with generous 3s timeout, then verify ~660ms call succeeds past 350ms call timeout & 250ms idle timeout.
    await tools.describe_namespace({ namespace: 'stdio_prog' });
    const result = (await tools.call_mcp({ server: 'stdio_prog', tool: 'run', timeoutMs: 350 })) as { done: boolean; tokenSeen: boolean };
    assert.deepEqual(result, { done: true, tokenSeen: true });
  });

  it('streams SSE progress frames through gateway warmup relay and renews HTTP MCP + runtime codemode deadlines', async () => {
    const root = createTempDir('a204-http-relay-');
    const upstream = startSseProgressMcpServer({ progressIntervalMs: 110, progressCount: 4 });
    const url = await upstream.start();
    const captured: Array<{ serverName: string; toolName: string; result: unknown }> = [];
    const lifecycle = new DefaultMcpLifecycleManager({
      onMcpToolResult: (entry) => captured.push({ serverName: entry.serverName, toolName: entry.toolName, result: entry.result }),
    });
    const snapshot = {
      partnerId: 'p-relay',
      harness: 'claude-code' as const,
      soulSha256: 's',
      allowedNativeTools: [],
      resolvedSkills: [],
      resolvedMcpServers: [
        { name: 'sse_relay', source: 'shared' as const, transport: 'http' as const, spec: { type: 'http' as const, url, warmup: true }, configSha256: 'c' },
      ],
      runtimeEpochSha256: 'e',
      createdAt: new Date().toISOString(),
    };
    const prepared = await lifecycle.preparePartnerSession(snapshot, { warmupTimeoutMs: 5_000 });
    cleanups.push(() => prepared.dispose());
    assert.equal(prepared.activeBindings[0]?.warmedUp, true);

    const tools = createCodemodeToolsApi({
      partnerId: 'p-relay',
      conversationId: 'c-relay',
      workspaceRoot: root,
      mcpCallTimeoutMs: 320,
      snapshot,
      preparedMcp: prepared,
      customMcpLister: undefined,
    });
    const toolsWithDelay = Object.assign(tools, {
      sleep_ms: (ms: number) => new Promise<string>((resolve) => setTimeout(() => resolve('slept'), ms)),
    });

    const server = new MbotRuntimeMcpServer({
      tools: toolsWithDelay,
      timeoutMs: 340,
      maxMcpTimeoutMs: 3_000,
    });
    const { url: runtimeUrl } = await server.start();
    cleanups.push(() => server.close());

    const invokeRuntime = (code: string) =>
      fetch(runtimeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code } } }),
      }).then((r) => r.json() as Promise<{ result: { isError: boolean; content: Array<{ text: string }> } }>);

    // 1. Normal non-MCP script must still time out at ~340ms
    const nonMcpRes = await invokeRuntime('return await tools.sleep_ms(600);');
    assert.equal(nonMcpRes.result.isError, true);
    assert.match(nonMcpRes.result.content[0]?.text ?? '', /timed out/i);

    // 2. Active call_mcp over SSE relay (~550ms > 320ms MCP timeout and > 340ms runtime timeout) succeeds via streamed progress
    const mcpRes = await invokeRuntime('return await tools.call_mcp({ server: "sse_relay", tool: "long_job", args: {} });');
    assert.equal(mcpRes.result.isError, false);
    assert.deepEqual(JSON.parse(mcpRes.result.content[0]?.text ?? '{}'), { ok: true, steps: 4 });
    assert.ok(upstream.seenTokens[0]);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]?.result, { ok: true, steps: 4 });

    // 3. Post-MCP normal sleep still enforces the 340ms non-MCP deadline
    const postMcpRes = await invokeRuntime('await tools.call_mcp({ server: "sse_relay", tool: "long_job", args: {} }); return await tools.sleep_ms(600);');
    assert.equal(postMcpRes.result.isError, true);
    assert.match(postMcpRes.result.content[0]?.text ?? '', /timed out/i);
  });
});

describe('A-204 Item 2: Reject writes & finalize cleanly when Claude stdout closes before process exit', () => {
  it('marks transport unusable on stdout end/close before exit, rejects subsequent sends, and fails active turn once', async () => {
    const dir = createTempDir('a204-stdout-close-');
    const script = path.join(dir, 'claude-close-stdout.mjs');
    fs.writeFileSync(
      script,
      [
        '#!/usr/bin/env node',
        'const rl = require("readline").createInterface({ input: process.stdin });',
        'rl.on("line", () => {',
        '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-stdout" }) + "\\n");',
        '  setTimeout(() => { process.stdout.end(); }, 25);',
        '});',
        '// Deliberately stay alive briefly after closing stdout until SIGTERM',
        'const keepAlive = setInterval(() => {}, 1000);',
        'process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });',
      ].join('\n'),
      { mode: 0o755 },
    );

    const transport = await createStdioClaudeTransport({ command: script, args: [], cwd: dir });
    cleanups.push(() => transport.close());

    let closeEvents = 0;
    const closedPromise = new Promise<void>((resolve) => {
      transport.onClose(() => {
        closeEvents += 1;
        resolve();
      });
    });

    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: async () => transport });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'stdout-close', harness: 'claude-code' });
    const handle = await adapter.openSession({ sessionId: 'cc-stdout-1', artifact, cwd: dir, permissionPolicy: 'auto-allow' });
    cleanups.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    await assert.rejects(() => handle.sendPrompt({ turnId: 'turn-stdout-1', text: 'hello' }), /exited|closed/i);
    await closedPromise;

    // Subsequent send must reject deterministically even before child process exits
    await assert.rejects(() => transport.send({ type: 'user' }), /Claude Code stdio transport is closed/);
    const turnErr = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(turnErr?.code, 'PROCESS_EXITED');

    await transport.close();
    assert.equal(closeEvents, 1, 'onClose must fire idempotently once');
  });
});

describe('A-204 Item 3: stop_reason === "refusal" and HTTP 400 MODEL_ACCESS_DENIED classification', () => {
  it('maps stop_reason==="refusal" (is_error true or false) strictly to code "refusal" without reauthRequired', async () => {
    const fFalse = extractClaudeTurnFailure(
      { type: 'result', subtype: 'success', is_error: false, stop_reason: 'refusal', result: 'Cannot fulfill safety policy.' },
      { sawAssistantEnvelope: true },
    );
    assert.deepEqual(fFalse, { code: 'refusal', message: 'Cannot fulfill safety policy.' });

    const fTrueEmpty = extractClaudeTurnFailure(
      { type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'refusal' },
      { sawAssistantEnvelope: false },
    );
    assert.equal(fTrueEmpty.code, 'refusal');
    assert.equal(fTrueEmpty.reauthRequired, undefined);

    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'refusal-p', harness: 'claude-code' });
    const handle = await adapter.openSession({ sessionId: 'cc-refusal-1', artifact, cwd: process.cwd() });
    cleanups.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));
    const turnPromise = handle.sendPrompt({ turnId: 't-refusal', text: 'test' });
    mock.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'refusal', result: 'Policy refusal' });

    await assert.rejects(() => turnPromise, (err: Error & { code?: string }) => err.code === 'refusal');
    const errEv = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(errEv?.code, 'refusal');
    assert.equal(errEv?.reauthRequired, undefined);
  });

  it('classifies HTTP 400 invalid_request_error account model-access denials as MODEL_ACCESS_DENIED while preserving SESSION_LOGIN_REFUSAL', () => {
    const cases: Array<Record<string, unknown>> = [
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        status: 400,
        error: { type: 'invalid_request_error', message: 'Your organization does not have access to claude-opus-4-6' },
      },
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Account is not authorized to use model claude-opus-4-6"}}',
      },
      {
        type: 'result',
        is_error: true,
        statusCode: 400,
        error_type: 'invalid_request_error',
        message: 'This model is not enabled for your account.',
      },
    ];

    for (const frame of cases) {
      const turnErr = extractTurnError(frame);
      assert.equal(turnErr.code, 'MODEL_ACCESS_DENIED');
      const failure = extractClaudeTurnFailure(frame, { sawAssistantEnvelope: false });
      assert.equal(failure.code, 'MODEL_ACCESS_DENIED');
      assert.equal(failure.reauthRequired, undefined);
    }

    const loginRefusal = extractClaudeTurnFailure(
      { type: 'result', is_error: true, result: 'Account does not have access to Claude. Please run /login' },
      { sawAssistantEnvelope: false },
    );
    assert.equal(loginRefusal.code, 'SESSION_LOGIN_REFUSAL');
    assert.equal(loginRefusal.reauthRequired, true);
  });
});

describe('A-204 Item 4: Cross-dir Claude session fork fallback inside claudeConfigDir sibling project dirs', () => {
  it('migrates transcript and subagent dir from sibling project dir inside claudeConfigDir when cwd changes', async () => {
    const root = createTempDir('a204-cross-dir-');
    const claudeConfigDir = path.join(root, 'isolated-claude');
    const oldCwd = path.join(root, 'repo-old');
    const newCwd = path.join(root, 'repo-new-worktree');
    const oldEncoded = oldCwd.replace(/[^a-zA-Z0-9]/g, '-');
    const newEncoded = newCwd.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionId = 'sess-fork-cross-1';

    const oldSubagents = path.join(claudeConfigDir, 'projects', oldEncoded, sessionId, 'subagents');
    fs.mkdirSync(oldSubagents, { recursive: true });
    fs.writeFileSync(path.join(claudeConfigDir, 'projects', oldEncoded, `${sessionId}.jsonl`), '{"type":"user","text":"origin"}\n');
    fs.writeFileSync(path.join(oldSubagents, 'agent-1.jsonl'), '{"type":"assistant","text":"sub"}\n');

    // Works even when claudeConfigDir === hostClaudeDir
    const directRes = migrateLegacyClaudeSessionIfNeeded({
      claudeConfigDir,
      cwd: newCwd,
      sessionId,
      hostClaudeDir: claudeConfigDir,
      forkSession: true,
    });
    const expectedTarget = path.join(claudeConfigDir, 'projects', newEncoded, `${sessionId}.jsonl`);
    assert.equal(directRes.migrated, true);
    assert.equal(directRes.targetPath, expectedTarget);
    assert.equal(fs.readFileSync(expectedTarget, 'utf8'), '{"type":"user","text":"origin"}\n');
    assert.equal(
      fs.readFileSync(path.join(claudeConfigDir, 'projects', newEncoded, sessionId, 'subagents', 'agent-1.jsonl'), 'utf8'),
      '{"type":"assistant","text":"sub"}\n',
    );

    // Also works end-to-end via ClaudeCodeHarnessAdapter before spawning --resume --fork-session
    const thirdCwd = path.join(root, 'repo-third-worktree');
    const thirdEncoded = thirdCwd.replace(/[^a-zA-Z0-9]/g, '-');
    const thirdTarget = path.join(claudeConfigDir, 'projects', thirdEncoded, `${sessionId}.jsonl`);
    const mock = createMockClaudeFactory();
    let existedBeforeSpawn = false;
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: async (spec) => {
        existedBeforeSpawn = fs.existsSync(thirdTarget);
        return mock.factory(spec);
      },
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'fork-cc', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({
      sessionId: 'mbot-fork-1',
      artifact,
      cwd: thirdCwd,
      useDefaultAgent: true,
      resumeExternalSessionId: sessionId,
      forkSession: true,
      forkExternalSessionId: 'fork-new-id',
      extraEnv: { CLAUDE_CONFIG_DIR: claudeConfigDir },
    });
    cleanups.push(() => handle.close());

    assert.equal(existedBeforeSpawn, true);
    assert.equal(fs.readFileSync(thirdTarget, 'utf8'), '{"type":"user","text":"origin"}\n');
    assert.ok(mock.spawnSpecs[0]?.args.includes('--fork-session'));
  });
});
