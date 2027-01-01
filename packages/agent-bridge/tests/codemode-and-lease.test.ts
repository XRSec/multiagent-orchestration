/**
 * Purpose: Unit and integration tests for Phase 7 Module A (SessionLease, skillGrants, codemode sandbox, MbotRuntimeMcpServer).
 * Context: Verifies Compute-Lease compilation, vm isolation, path confinement, MCP allowlists, and loopback Meta-MCP.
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
  AgyPartnerCompiler,
  ClaudeCodePartnerCompiler,
  DEFAULT_HOT_LEASE_IDLE_MS,
  DEFAULT_HOT_LEASE_TOKEN_WATERMARK,
  DefaultMcpLifecycleManager,
  GROUP_BLACKBOARD_CONTRACT_LINES,
  InMemoryBlackboardReader,
  MbotRuntimeMcpServer,
  McpToolResultBucket,
  PartnerManifestSchema,
  StdioMcpPool,
  createCodemodeToolsApi,
  evaluateSessionLease,
  executeCodemode,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemode-lease-test-'));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

async function startMockUpstreamMcp(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number | string | null;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }));
    } else if (rpc.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': 'up-1' });
      res.end();
    } else if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'lookup', description: 'Lookup citation entry' },
              { name: 'ping', description: 'Ping index service' },
            ],
          },
        }),
      );
    } else if (rpc.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `called:${rpc.params?.name}:${JSON.stringify(rpc.params?.arguments ?? {})}` }] },
        }),
      );
    } else {
      res.writeHead(404);
      res.end();
    }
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
  cleanupQueue.push(close);
  return { url: `http://127.0.0.1:${addr.port}/mcp`, close };
}

describe('Phase 7 Module A: SessionLease, skillGrants, codemode, and MbotRuntimeMcpServer', () => {
  it('evaluates SessionLeasePolicy with idle, token watermark, and runtime drift superseding', () => {
    assert.equal(DEFAULT_HOT_LEASE_IDLE_MS, 1_200_000);
    assert.equal(DEFAULT_HOT_LEASE_TOKEN_WATERMARK, 80_000);

    const baseState = {
      leaseEpoch: 3,
      lastActivityAtMs: 1_000_000,
      estimatedTokens: 12_000,
      runtimeEpochSha256: 'sha-a',
    };

    assert.deepEqual(
      evaluateSessionLease({ state: baseState, nowMs: 1_500_000, currentRuntimeEpochSha256: 'sha-a' }),
      { action: 'REUSE', leaseEpoch: 3 },
    );

    assert.deepEqual(
      evaluateSessionLease({
        state: baseState,
        nowMs: 1_000_000 + DEFAULT_HOT_LEASE_IDLE_MS,
        currentRuntimeEpochSha256: 'sha-a',
      }),
      { action: 'SUPERSEDE', leaseEpoch: 3, nextLeaseEpoch: 4, reason: 'idle_expired' },
    );

    assert.deepEqual(
      evaluateSessionLease({
        state: { ...baseState, estimatedTokens: DEFAULT_HOT_LEASE_TOKEN_WATERMARK },
        nowMs: 1_100_000,
        currentRuntimeEpochSha256: 'sha-a',
      }),
      { action: 'SUPERSEDE', leaseEpoch: 3, nextLeaseEpoch: 4, reason: 'token_watermark' },
    );

    assert.deepEqual(
      evaluateSessionLease({ state: baseState, nowMs: 1_100_000, currentRuntimeEpochSha256: 'sha-b' }),
      { action: 'SUPERSEDE', leaseEpoch: 3, nextLeaseEpoch: 4, reason: 'runtime_drift' },
    );
  });

  it('compiles skillGrants (pinned vs unpinned sorted index) and 5-line contract identically on AGY & Claude', async () => {
    assert.equal(GROUP_BLACKBOARD_CONTRACT_LINES.length, 5);
    const root = createTempDir();
    const partnerDir = path.join(root, 'alpha-partner');
    const workspaceRoot = path.join(root, 'workspace');
    fs.mkdirSync(path.join(partnerDir, 'skills', 'z-unpinned'), { recursive: true });
    fs.mkdirSync(path.join(partnerDir, 'skills', 'a-unpinned'), { recursive: true });
    fs.mkdirSync(path.join(partnerDir, 'skills', 'p-pinned'), { recursive: true });
    fs.mkdirSync(path.join(partnerDir, 'skills', 'd-disabled'), { recursive: true });

    const manifest = PartnerManifestSchema.parse({
      id: 'alpha-partner',
      name: 'Alpha Partner',
      description: 'Test partner',
      nativeTools: ['read_file'],
      skills: ['z-unpinned', 'a-unpinned', 'd-disabled'],
      skillGrants: {
        'p-pinned': { enabled: true, pinned: true },
        'd-disabled': { enabled: false },
      },
      delegatesTo: ['beta-partner'],
      mcpServers: [],
    });
    assert.deepEqual(manifest.delegatesTo, ['beta-partner']);

    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Alpha\n\nPrimary soul instructions.\n');
    fs.writeFileSync(
      path.join(partnerDir, 'skills', 'z-unpinned', 'SKILL.md'),
      '---\ndescription: Zeta skill\n---\nZeta body.\n',
    );
    fs.writeFileSync(
      path.join(partnerDir, 'skills', 'a-unpinned', 'SKILL.md'),
      '---\ndescription: Alpha skill\n---\nAlpha body.\n',
    );
    fs.writeFileSync(
      path.join(partnerDir, 'skills', 'p-pinned', 'SKILL.md'),
      '---\ndescription: Pinned skill\n---\nPinned full body content.\n',
    );
    fs.writeFileSync(
      path.join(partnerDir, 'skills', 'd-disabled', 'SKILL.md'),
      '---\ndescription: Disabled skill\n---\nShould not appear.\n',
    );

    const agyArtifact = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot });
    const ccArtifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const stripGuidance = (text: string) =>
      text.replace(/\n\n<harness_execution_guidance harness="[^"]+">[\s\S]*?<\/harness_execution_guidance>/g, '');
    assert.equal(agyArtifact.subagentSpec.systemPrompt, stripGuidance(ccArtifact.subagentSpec.systemPrompt));
    assert.match(ccArtifact.subagentSpec.systemPrompt, /<harness_execution_guidance harness="claude-code">/);

    const prompt = agyArtifact.subagentSpec.systemPrompt;
    assert.ok(prompt.includes('Pinned full body content.'));
    assert.doesNotMatch(prompt, /Should not appear|d-disabled/);

    const aIdx = prompt.indexOf('a-unpinned: Alpha skill [sha256:');
    const zIdx = prompt.indexOf('z-unpinned: Zeta skill [sha256:');
    assert.ok(aIdx > 0 && zIdx > aIdx, 'unpinned skills must be sorted deterministically by id');
  });

  it('isolates executeCodemode vm sandbox, blocks dangerous globals/nested codemode, and caps timeout/bytes', async () => {
    const blockedGlobals = await executeCodemode({
      code: 'return { p: typeof process, r: typeof require, f: typeof fs, fe: typeof fetch, b: typeof Buffer, e: typeof eval, fn: typeof Function };',
      tools: {},
    });
    assert.equal(blockedGlobals.ok, true);
    assert.deepEqual(JSON.parse(blockedGlobals.output), {
      p: 'undefined',
      r: 'undefined',
      f: 'undefined',
      fe: 'undefined',
      b: 'undefined',
      e: 'undefined',
      fn: 'undefined',
    });

    const evalAttempt = await executeCodemode({
      code: 'return (0, eval)("1+1");',
      tools: {},
    });
    assert.equal(evalAttempt.ok, false);

    const nestedAttempt = await executeCodemode({
      code: 'return await codemode({ code: "return 1" });',
      tools: {},
    });
    assert.equal(nestedAttempt.ok, false);
    assert.match(nestedAttempt.error ?? '', /Nested codemode/);

    const nestedMbotAttempt = await executeCodemode({
      code: 'return await mbot_codemode({ code: "return 1" });',
      tools: {},
    });
    assert.equal(nestedMbotAttempt.ok, false);
    assert.match(nestedMbotAttempt.error ?? '', /Nested codemode/);

    const timeoutAttempt = await executeCodemode({
      code: 'while (true) {}',
      tools: {},
      timeoutMs: 40,
    });
    assert.equal(timeoutAttempt.ok, false);

    const cappedOutput = await executeCodemode({
      code: 'return "x".repeat(500);',
      tools: {},
      maxOutputBytes: 64,
    });
    assert.equal(cappedOutput.ok, true);
    assert.equal(cappedOutput.truncated, true);
    assert.ok(Buffer.byteLength(cappedOutput.output, 'utf8') <= 64);
  });

  it('runs session-bound tools.* APIs, serves single static mbot_codemode tool, and rejects legacy codemode/codem0de names on MbotRuntimeMcpServer', async () => {
    const root = createTempDir();
    const workspaceRoot = path.join(root, 'workspace');
    const skillDir = path.join(workspaceRoot, '.mbot', 'skills', 'doc-audit');
    fs.mkdirSync(path.join(skillDir, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\ndescription: Doc audit\n---\nAudit body.\n');
    fs.writeFileSync(path.join(skillDir, 'refs', 'guide.txt'), 'Ref guide text');
    fs.writeFileSync(path.join(workspaceRoot, 'secret.txt'), 'OUTSIDE_SECRET');

    const upstream = await startMockUpstreamMcp();
    const bucket = new McpToolResultBucket();
    const lifecycle = new DefaultMcpLifecycleManager({
      onMcpToolResult: (entry) => bucket.record(entry),
    });

    const snapshot = {
      partnerId: 'research-auditor',
      harness: 'claude-code' as const,
      soulSha256: 'soul-sha',
      allowedNativeTools: ['Read'],
      resolvedSkills: [
        {
          name: 'doc-audit',
          source: 'private' as const,
          sourceDir: skillDir,
          relativeMountPath: './skills/research-auditor/doc-audit',
          contentSha256: 'skill-sha',
          pinned: false,
          description: 'Doc audit',
        },
      ],
      resolvedMcpServers: [
        {
          name: 'citation_index',
          source: 'private' as const,
          transport: 'http' as const,
          spec: { type: 'http' as const, url: upstream.url, warmup: true },
          configSha256: 'cfg-sha',
        },
      ],
      runtimeEpochSha256: 'epoch-1',
      createdAt: new Date().toISOString(),
    };

    const preparedMcp = await lifecycle.preparePartnerSession(snapshot);
    cleanupQueue.push(() => preparedMcp.dispose());

    const blackboard = new InMemoryBlackboardReader();
    blackboard.append('conv-1', {
      seq: 1,
      authorId: 'lead',
      kind: 'note',
      summary: 'Initial citation check plan',
      content: 'Full raw details for citation check.',
      createdAt: new Date().toISOString(),
    });

    const tools = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-1',
      workspaceRoot,
      snapshot,
      preparedMcp,
      resultBucket: bucket,
      blackboard,
    });

    await assert.rejects(
      () => tools.load_skill({ id: 'doc-audit', resourcePath: '../../secret.txt' }),
      /escapes \.mbot\/skills\/doc-audit/,
    );
    await assert.rejects(
      () => tools.call_mcp({ server: 'unallowed_srv', tool: 'x' }),
      /not allowlisted/,
    );

    const runtimeServer = new MbotRuntimeMcpServer({ tools });
    const { url } = await runtimeServer.start();
    cleanupQueue.push(() => runtimeServer.close());

    const getRes = await fetch(url, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const initRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const initJson = (await initRes.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } };
    assert.equal(initJson.result.capabilities.tools.listChanged, false);

    const listRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(listJson.result.tools.map((t) => t.name), ['mbot_codemode']);

    const callRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: {
            code: `
              const skills = await tools.list_skills({});
              const guide = await tools.load_skill({ id: 'doc-audit', resourcePath: 'refs/guide.txt' });
              const found = await tools.search_tools({ query: 'lookup' });
              const ns = await tools.describe_namespace({ namespace: 'citation_index' });
              const mcpOut = await tools.call_mcp({ server: 'citation_index', tool: 'lookup', args: { id: 42 } });
              const page = await tools.board_page({});
              const searched = await tools.board_search({ query: 'citation' });
              const raw = await tools.board_raw({ entrySeq: 1 });
              return {
                skillCount: skills.skills.length,
                guide: guide.content,
                foundNames: found.tools.map((t) => t.name),
                nsTools: ns.tools.length,
                mcpOut,
                pageCount: page.entries.length,
                searchCount: searched.entries.length,
                rawContent: raw?.content,
              };
            `,
          },
        },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(callJson.result.isError, false);
    const parsed = JSON.parse(callJson.result.content[0]!.text) as {
      skillCount: number;
      guide: string;
      foundNames: string[];
      nsTools: number;
      mcpOut: { content: Array<{ text: string }> };
      pageCount: number;
      searchCount: number;
      rawContent: string;
    };
    assert.equal(parsed.skillCount, 1);
    assert.equal(parsed.guide, 'Ref guide text');
    assert.deepEqual(parsed.foundNames, ['lookup']);
    assert.equal(parsed.nsTools, 2);
    assert.equal(parsed.mcpOut.content[0]?.text, 'called:lookup:{"id":42}');
    assert.equal(parsed.pageCount, 1);
    assert.equal(parsed.searchCount, 1);
    assert.equal(parsed.rawContent, 'Full raw details for citation check.');
    assert.ok(bucket.size >= 1);

    // Legacy 'codemode' and 'codem0de' tool names are strictly rejected with -32602
    for (const [idx, legacyName] of ['codemode', 'codem0de'].entries()) {
      const legacyRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4 + idx,
          method: 'tools/call',
          params: { name: legacyName, arguments: { code: 'return { aliased: true };' } },
        }),
      });
      const legacyJson = (await legacyRes.json()) as {
        error?: { code: number; message: string };
      };
      assert.equal(legacyJson.error?.code, -32602);
      assert.match(legacyJson.error?.message ?? '', /Only "mbot_codemode" is exposed/);
    }
  });

  it('invokes stdio MCP servers via StdioMcpPool for search_tools, describe_namespace, and call_mcp', async () => {
    const root = createTempDir();
    const serverScript = path.join(root, 'mock-stdio-mcp.mjs');
    fs.writeFileSync(serverScript, [
      'import readline from "node:readline";',
      'let initialized = false;',
      'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const m = JSON.parse(line);',
      '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25" } }) + "\\n");',
      '  else if (m.method === "notifications/initialized") initialized = true;',
      '  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo_pid", description: "Echo PID" }] } }) + "\\n");',
      '  else if (m.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { initialized, pid: process.pid, args: m.params.arguments } }) + "\\n");',
      '});',
    ].join('\n'));
    const stdioPool = new StdioMcpPool({ idleTimeoutMs: 5_000 });
    cleanupQueue.push(() => stdioPool.dispose());
    const spec = { type: 'stdio' as const, command: process.execPath, args: [serverScript] };
    const tools = createCodemodeToolsApi({
      partnerId: 'p-stdio', conversationId: 'c-stdio', workspaceRoot: root, stdioPool,
      snapshot: {
        partnerId: 'p-stdio', harness: 'claude-code', soulSha256: 's', allowedNativeTools: [], resolvedSkills: [],
        resolvedMcpServers: [{ name: 'local_stdio', source: 'private', transport: 'stdio', spec, configSha256: 'c' }],
        runtimeEpochSha256: 'e', createdAt: new Date().toISOString(),
      },
      preparedMcp: { partnerId: 'p-stdio', activeBindings: [{ name: 'local_stdio', transport: 'stdio', effectiveSpec: spec, warmedUp: false, fallbackUsed: false }], blockedServers: [], dispose: async () => {} },
    });
    assert.deepEqual((await tools.search_tools({ query: 'echo' })).tools.map((t) => t.name), ['echo_pid']);
    assert.equal((await tools.describe_namespace({ namespace: 'local_stdio' })).transport, 'stdio');
    const out1 = (await tools.call_mcp({ server: 'local_stdio', tool: 'echo_pid', args: { x: 1 } })) as { initialized: boolean; pid: number; args: { x: number } };
    const out2 = (await tools.call_mcp({ server: 'local_stdio', tool: 'echo_pid', args: { x: 2 } })) as { pid: number };
    assert.equal(out1.initialized, true);
    assert.equal(out1.args.x, 1);
    assert.equal(out1.pid, out2.pid);
  });

  it('parses text/event-stream SSE responses and handshakes mcp-session-id on non-relayed HTTP MCP', async () => {
    const sockets = new Set<net.Socket>();
    let sawNotifSession = '';
    let sawCallSession = '';
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string };
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sse-sess-42' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } })}\n\n`);
      } else if (rpc.method === 'notifications/initialized') {
        sawNotifSession = String(req.headers['mcp-session-id'] ?? '');
        res.writeHead(202); res.end();
      } else if (rpc.method === 'tools/call') {
        sawCallSession = String(req.headers['mcp-session-id'] ?? '');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: {"jsonrpc":"2.0","method":"progress"}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } })}\n\n`);
      }
    });
    srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupQueue.push(() => new Promise<void>((r) => { srv.closeAllConnections?.(); for (const s of sockets) s.destroy(); srv.close(() => r()); }));
    const url = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/mcp`;
    const tools = createCodemodeToolsApi({
      partnerId: 'p-sse', conversationId: 'c-sse', workspaceRoot: createTempDir(),
      snapshot: { partnerId: 'p-sse', harness: 'agy', soulSha256: 's', allowedNativeTools: [], resolvedSkills: [], resolvedMcpServers: [{ name: 'remote_sse', source: 'shared', transport: 'http', spec: { type: 'http', url, warmup: false }, configSha256: 'c' }], runtimeEpochSha256: 'e', createdAt: new Date().toISOString() },
      preparedMcp: { partnerId: 'p-sse', activeBindings: [{ name: 'remote_sse', transport: 'http', effectiveSpec: { type: 'http', url, warmup: false }, warmedUp: false, fallbackUsed: false }], blockedServers: [], dispose: async () => {} },
    });
    assert.deepEqual(await tools.call_mcp({ server: 'remote_sse', tool: 'ping', args: {} }), { ok: true });
    assert.equal(sawNotifSession, 'sse-sess-42');
    assert.equal(sawCallSession, 'sse-sess-42');
  });

  it('routes concurrent multi-session tokens on MbotRuntimeMcpServer and resolves privateSkillsDir', async () => {
    const root = createTempDir();
    const workspaceRoot = path.join(root, 'ws');
    const sharedDir = path.join(workspaceRoot, '.mbot', 'skills', 'shared-sk');
    const privateDir = path.join(root, 'partners', 'alpha', 'skills', 'priv-sk');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, 'SKILL.md'), 'SHARED_CONTENT');
    fs.writeFileSync(path.join(privateDir, 'SKILL.md'), 'PRIVATE_CONTENT');
    const mkApi = (partnerId: string, conversationId: string, privDir: string) => createCodemodeToolsApi({
      partnerId, conversationId, workspaceRoot, privateSkillsDir: privDir,
      snapshot: {
        partnerId, harness: 'claude-code', soulSha256: 's', allowedNativeTools: [], resolvedMcpServers: [],
        resolvedSkills: [
          { name: 'priv-sk', source: 'private', sourceDir: privateDir, relativeMountPath: './skills/priv-sk', contentSha256: '1' },
          { name: 'shared-sk', source: 'shared', sourceDir: sharedDir, relativeMountPath: './.mbot/skills/shared-sk', contentSha256: '2' },
        ],
        runtimeEpochSha256: 'e', createdAt: new Date().toISOString(),
      },
    });
    const apiA = mkApi('alpha', 'conv-a', path.join(root, 'partners', 'alpha', 'skills'));
    const apiB = mkApi('beta', 'conv-b', path.join(root, 'partners', 'beta', 'skills'));
    assert.equal((await apiA.load_skill({ id: 'priv-sk' })).content, 'PRIVATE_CONTENT');
    assert.equal((await apiA.load_skill({ id: 'shared-sk' })).content, 'SHARED_CONTENT');
    const srv = new MbotRuntimeMcpServer();
    const { url } = await srv.start();
    cleanupQueue.push(() => srv.close());
    srv.registerSession('tok-a', apiA);
    srv.registerSession('tok-b', apiB);
    const call = (targetUrl: string, headers: Record<string, string>, code: string) => fetch(targetUrl, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code } } }),
    });
    const [resA, resB] = await Promise.all([
      call(srv.getSessionUrl('tok-a'), {}, 'return (await tools.load_skill({ id: "priv-sk" })).content;'),
      call(url, { 'x-mbot-session-token': 'tok-b' }, 'return (await tools.load_skill({ id: "shared-sk" })).content;'),
    ]);
    assert.equal(((await resA.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text, 'PRIVATE_CONTENT');
    assert.equal(((await resB.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text, 'SHARED_CONTENT');
    srv.unregisterSession('tok-a');
    assert.equal((await call(srv.getSessionUrl('tok-a'), {}, 'return 1;')).status, 404);
  });
});
