/**
 * Purpose: End-to-end subprocess & materialization tests for dedicated MBot gateway CLI launchers (`mbot-agy`/`mbot_agy`, `mbot-claude`/`mbot_claude`).
 * Context: Verifies bare shim cleanup, launcher materialization, re-entrant wait across daemon restarts, fail-closed behavior, and AGY child isolation.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/cli-takeover-shim.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http, node:child_process).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildCliTakeoverEnv,
  materializeCliTakeoverShims,
  mergePrimaryCliTakeoverEnv,
} from '../src/orchestrator/cli-takeover-shim.ts';
import {
  buildManagedChildArtifact,
  buildManagedOpenSessionRequest,
  resolveManagedHarnessModelAndEnv,
} from '../src/orchestrator/managed-harness-helpers.ts';
import type { ManagedHarnessRunRecord } from '../src/contracts.ts';
import type { EngineService } from '../src/engines/engine-service.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runProcess(
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string; stdinText?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (opts.stdinText !== undefined) child.stdin.end(opts.stdinText);
    else child.stdin.end();
  });
}

function readRequestJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>); }
      catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function listenServer(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeIdleConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('cli-takeover-shim materialization, bare cleanup, and env', () => {
  it('materializes mbot-agy/mbot_agy/mbot-claude/mbot_claude with 0o755 and removes stale bare agy/claude shims', () => {
    const stateDir = makeTempDir('mbot-shim-state-');
    const shimDir = path.join(stateDir, 'runtime', 'cli-shims');
    fs.mkdirSync(shimDir, { recursive: true });
    for (const stale of ['agy', 'claude', 'agy.cmd', 'claude.cmd']) {
      fs.writeFileSync(path.join(shimDir, stale), 'stale', 'utf8');
    }

    const first = materializeCliTakeoverShims(stateDir);
    assert.equal(first.shimDir, shimDir);
    for (const stale of ['agy', 'claude', 'agy.cmd', 'claude.cmd']) {
      assert.equal(fs.existsSync(path.join(shimDir, stale)), false, `Expected bare shim ${stale} to be removed`);
    }

    for (const binPath of [
      first.mbotAgyPath,
      first.mbotAgyUnderscorePath,
      first.mbotClaudePath,
      first.mbotClaudeUnderscorePath,
    ]) {
      assert.ok(fs.existsSync(binPath));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(binPath).mode & 0o777, 0o755);
      }
    }
    for (const cmdFile of ['mbot-agy.cmd', 'mbot_agy.cmd', 'mbot-claude.cmd', 'mbot_claude.cmd']) {
      assert.ok(fs.existsSync(path.join(shimDir, cmdFile)));
    }
    assert.equal(
      fs.readFileSync(path.join(shimDir, 'mbot-agy.cmd'), 'utf8'),
      '@echo off\r\nnode "%~dp0mbot-agy" %*\r\n',
    );
    assert.equal(
      fs.readFileSync(path.join(shimDir, 'mbot_claude.cmd'), 'utf8'),
      '@echo off\r\nnode "%~dp0mbot_claude" %*\r\n',
    );

    const mtimeBefore = fs.statSync(first.mbotClaudePath).mtimeMs;
    const second = materializeCliTakeoverShims(stateDir);
    assert.equal(second.shimDir, first.shimDir);
    assert.equal(fs.statSync(second.mbotClaudePath).mtimeMs, mtimeBefore);
  });

  it('builds deduplicated PATH and MBOT_* env overrides without MBOT_REAL_*_BIN', () => {
    const stateDir = makeTempDir('mbot-shim-env-');
    const shimDir = path.join(stateDir, 'runtime', 'cli-shims');
    const env = buildCliTakeoverEnv({
      stateDir,
      daemonPort: 4319,
      conversationId: 'conv-1',
      threadId: 'thread-2',
      partnerId: 'partner-a',
      basePath: `${shimDir}${path.delimiter}/usr/bin`,
    });
    assert.equal(env.PATH, `${shimDir}${path.delimiter}/usr/bin`);
    assert.equal(env.MBOT_DAEMON_PORT, '4319');
    assert.equal(env.MBOT_PARENT_CONVERSATION_ID, 'conv-1');
    assert.equal(env.MBOT_PARENT_THREAD_ID, 'thread-2');
    assert.equal(env.MBOT_PARENT_PARTNER_ID, 'partner-a');
    assert.equal('MBOT_REAL_AGY_BIN' in env, false);
    assert.equal('MBOT_REAL_CLAUDE_BIN' in env, false);
  });
});

describe('cli-takeover-shim gateway execution and re-entrant wait', () => {
  it('executes mbot-claude with route/provider/account/affair/systemPromptFile and survives daemon restart', async () => {
    const stateDir = makeTempDir('mbot-gateway-');
    const workDir = makeTempDir('mbot-work-');
    const sysPromptFile = path.join(workDir, 'sys.md');
    fs.writeFileSync(sysPromptFile, 'Be concise and verify facts.', 'utf8');

    const spawnPayloads: Array<Record<string, unknown>> = [];
    const waitRunIds: string[] = [];
    let waitAttempt = 0;
    let activePort = 0;

    const createMockServer = () =>
      http.createServer(async (req, res) => {
        if (req.method === 'POST' && req.url === '/api/managed-harnesses') {
          spawnPayloads.push(await readRequestJson(req));
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { run: { runId: 'run-t38-1', resolvedModel: 'claude-sonnet-4-6' } } }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/managed-harnesses/wait') {
          const body = await readRequestJson(req);
          const ids = Array.isArray(body.runIds) ? body.runIds : [];
          waitRunIds.push(String(ids[0] ?? ''));
          waitAttempt += 1;
          if (waitAttempt === 1) {
            req.socket.destroy();
            return;
          }
          if (waitAttempt === 2) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            data: {
              runs: [{
                runId: 'run-t38-1',
                status: 'completed',
                resolvedModel: 'claude-sonnet-4-6',
                providerId: 'prov-anthropic-1',
                finalOutput: 'Gateway run completed cleanly.',
              }],
            },
          }));
        }
      });

    let server = createMockServer();
    activePort = await listenServer(server, 0);
    cleanups.push(() => closeServer(server));

    setTimeout(() => {
      void (async () => {
        await closeServer(server);
        server = createMockServer();
        await listenServer(server, activePort);
      })();
    }, 60);

    const envOverrides = buildCliTakeoverEnv({
      stateDir,
      daemonPort: activePort,
      conversationId: 'conv-t38',
      threadId: 'thread-9',
      partnerId: 'coder',
    });
    const res = await runProcess('mbot-claude', [
      '-p',
      'Inspect auth flow',
      '--route',
      'route-claude-main',
      '--provider',
      'prov-anthropic-1',
      '--account',
      'acc-01',
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'medium',
      '--agent',
      'lo-scout',
      '--system-prompt-file',
      sysPromptFile,
      '--name',
      'auth-audit',
      '--role',
      'lo-scout',
      '--affair',
      't38-auth',
      '--permission-mode',
      'acceptEdits',
      '--output-format',
      'json',
    ], {
      cwd: workDir,
      env: { ...process.env, ...envOverrides, MBOT_CLI_SHIM_RETRY_MS: '25' },
    });

    assert.equal(res.code, 0, `stderr was: ${res.stderr}`);
    assert.equal(spawnPayloads.length, 1);
    assert.deepEqual(spawnPayloads[0], {
      harness: 'claude-code',
      prompt: 'Inspect auth flow',
      cwd: fs.realpathSync(workDir),
      parentConversationId: 'conv-t38',
      parentThreadId: 'thread-9',
      parentPartnerId: 'coder',
      routeId: 'route-claude-main',
      providerId: 'prov-anthropic-1',
      accountId: 'acc-01',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'accept-edits',
      agentName: 'lo-scout',
      systemPrompt: 'Be concise and verify facts.',
      title: 'auth-audit',
      role: 'lo-scout',
      affairKey: 't38-auth',
      wait: false,
    });
    assert.ok(waitRunIds.length >= 3);
    assert.ok(waitRunIds.every((id) => id === 'run-t38-1'));
    const parsedOut = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    assert.deepEqual(parsedOut, {
      ok: true,
      runId: 'run-t38-1',
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'prov-anthropic-1',
      result: 'Gateway run completed cleanly.',
    });
  });

  it('executes mbot-agy and mbot_agy with standalone fallback, AGY json metadata, and piped stdin failure exit 1', async () => {
    const stateDir = makeTempDir('mbot-agy-');
    const workDir = makeTempDir('mbot-agy-work-');
    const payloads: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const server = http.createServer(async (req, res) => {
      if (req.url === '/api/managed-harnesses') {
        const body = await readRequestJson(req);
        payloads.push(body);
        callIdx += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { run: { runId: `run-agy-${callIdx}` } } }));
        return;
      }
      if (req.url === '/api/managed-harnesses/wait') {
        const body = await readRequestJson(req);
        const runId = String((body.runIds as string[])[0]);
        const isFirst = runId === 'run-agy-1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            runs: [{
              runId,
              status: isFirst ? 'completed' : 'failed',
              resolvedModel: 'gemini-4-hydrogen',
              agyAccountId: 'acc-pixel-pro',
              geminiDir: '/tmp/isolated/.gemini',
              finalOutput: isFirst ? 'AGY ok' : 'Partial failure output',
            }],
          },
        }));
      }
    });
    const port = await listenServer(server, 0);
    cleanups.push(() => closeServer(server));

    const { shimDir } = materializeCliTakeoverShims(stateDir);
    const standaloneEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
      MBOT_DAEMON_PORT: String(port),
    };
    delete standaloneEnv.MBOT_PARENT_CONVERSATION_ID;

    const agyRes = await runProcess('mbot-agy', [
      '--provider',
      'prov-gemini-api',
      '--model',
      'prov-gemini-api:gemini-4-hydrogen',
      '--account',
      'acc-pixel-pro',
      '--affair',
      't38-agy',
      '--output-format',
      'json',
      'Positional prompt without -p',
    ], { cwd: workDir, env: standaloneEnv });

    assert.equal(agyRes.code, 0, `stderr: ${agyRes.stderr}`);
    assert.equal(payloads[0]?.harness, 'agy');
    assert.equal(payloads[0]?.parentConversationId, 'standalone');
    assert.equal(payloads[0]?.model, 'prov-gemini-api:gemini-4-hydrogen');
    assert.equal(payloads[0]?.providerId, 'prov-gemini-api');
    assert.equal(payloads[0]?.accountId, 'acc-pixel-pro');
    assert.equal(payloads[0]?.affairKey, 't38-agy');
    assert.equal(payloads[0]?.prompt, 'Positional prompt without -p');
    assert.deepEqual(JSON.parse(agyRes.stdout.trim()), {
      ok: true,
      runId: 'run-agy-1',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      agyAccountId: 'acc-pixel-pro',
      geminiDir: '/tmp/isolated/.gemini',
      result: 'AGY ok',
    });

    const stdinRes = await runProcess('mbot_agy', ['--print'], {
      cwd: workDir,
      env: standaloneEnv,
      stdinText: 'Prompt from stdin pipe',
    });
    assert.equal(payloads[1]?.prompt, 'Prompt from stdin pipe');
    assert.equal(stdinRes.stdout, 'Partial failure output');
    assert.equal(stdinRes.code, 1);
  });

  it('runs mbot_claude alias cleanly with positional prompt', async () => {
    const stateDir = makeTempDir('mbot-underscore-claude-');
    const workDir = makeTempDir('mbot-underscore-work-');
    let captured: Record<string, unknown> = {};
    const server = http.createServer(async (req, res) => {
      if (req.url === '/api/managed-harnesses') {
        captured = await readRequestJson(req);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { run: { runId: 'run-uc-1' } } }));
        return;
      }
      if (req.url === '/api/managed-harnesses/wait') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          data: { runs: [{ runId: 'run-uc-1', status: 'completed', finalOutput: 'done' }] },
        }));
      }
    });
    const port = await listenServer(server, 0);
    cleanups.push(() => closeServer(server));

    const envOverrides = buildCliTakeoverEnv({
      stateDir,
      daemonPort: port,
      conversationId: 'conv-uc',
    });
    const res = await runProcess('mbot_claude', ['--route', 'r-uc', 'hello world'], {
      cwd: workDir,
      env: { ...process.env, ...envOverrides },
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, 'done');
    assert.equal(captured.harness, 'claude-code');
    assert.equal(captured.routeId, 'r-uc');
    assert.equal(captured.prompt, 'hello world');
  });
});

describe('cli-takeover-shim fail-closed gateway guard, --help, and AGY child isolation', () => {
  it('prints usage help on --help and exits 0', async () => {
    const stateDir = makeTempDir('mbot-help-');
    const workDir = makeTempDir('mbot-help-work-');
    const { shimDir } = materializeCliTakeoverShims(stateDir);
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` };

    const agyHelp = await runProcess('mbot-agy', ['--help'], { cwd: workDir, env });
    assert.equal(agyHelp.code, 0);
    for (const flag of ['--route', '--provider', '--account', '--model', '--effort', '--agent', '--name', '--role', '--affair', '--output-format', '-p']) {
      assert.ok(agyHelp.stdout.includes(flag), `Expected mbot-agy --help to include ${flag}`);
    }

    const claudeHelp = await runProcess('mbot-claude', ['-h'], { cwd: workDir, env });
    assert.equal(claudeHelp.code, 0);
    assert.ok(claudeHelp.stdout.includes('mbot-claude'));
  });

  it('fails cleanly with exit 1 and zero fallback when Daemon is unreachable or MBOT_DAEMON_PORT is missing', async () => {
    const stateDir = makeTempDir('mbot-fail-closed-');
    const workDir = makeTempDir('mbot-fail-closed-work-');
    const unusedServer = http.createServer();
    const deadPort = await listenServer(unusedServer, 0);
    await closeServer(unusedServer);

    const envDead = buildCliTakeoverEnv({
      stateDir,
      daemonPort: deadPort,
      conversationId: 'conv-dead',
    });
    const refusedAgy = await runProcess('mbot-agy', ['-p', 'should not fallback'], {
      cwd: workDir,
      env: { ...process.env, ...envDead },
    });
    assert.equal(refusedAgy.code, 1);
    assert.match(refusedAgy.stderr, /MBot Daemon is unreachable/i);
    assert.match(refusedAgy.stderr, /Refusing to bypass MBot gateway/i);

    const { shimDir } = materializeCliTakeoverShims(stateDir);
    const missingPortEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    delete missingPortEnv.MBOT_DAEMON_PORT;
    const missingPortRes = await runProcess('mbot-claude', ['-p', 'no port'], {
      cwd: workDir,
      env: missingPortEnv,
    });
    assert.equal(missingPortRes.code, 1);
    assert.match(missingPortRes.stderr, /Refusing to bypass MBot gateway/i);
  });

  it('injects launcher env via mergePrimaryCliTakeoverEnv and keeps AGY managed child isolated without shim PATH', () => {
    const stateDir = makeTempDir('mbot-iso-');
    const primaryEnv = mergePrimaryCliTakeoverEnv({
      stateDir,
      conversationId: 'conv-primary',
      threadId: null,
      partnerId: 'global-agent',
      daemonPort: 4310,
      extraEnv: { CUSTOM_FLAG: '1' },
    });
    assert.ok(primaryEnv?.PATH?.startsWith(path.join(stateDir, 'runtime', 'cli-shims')));
    assert.equal(primaryEnv?.CUSTOM_FLAG, '1');
    assert.equal(primaryEnv?.MBOT_DAEMON_PORT, '4310');

    const mockEngineService = {
      resolveAgyLaunchIsolation: () => ({
        accountId: 'acc-1',
        accountDir: path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1'),
        geminiDir: path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini'),
        appDataDir: 'antigravity-cli',
        extraEnv: { GEMINI_CLI_HOME: '/tmp/acc-1' },
      }),
      getBinaryPathOverride: () => undefined,
      configStore: { getConfig: () => ({ activeClaudeProviderId: null, claudeProviders: [] }) },
    } as unknown as EngineService;

    const modelInfo = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      model: 'gemini-2.5-pro',
      smartRoutes: [],
      engineService: mockEngineService,
    });
    assert.equal(modelInfo.geminiDir, path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini'));
    assert.equal(modelInfo.appDataDir, 'antigravity-cli');
    assert.equal(modelInfo.extraEnv?.GEMINI_CLI_HOME, '/tmp/acc-1');
    assert.equal(modelInfo.extraEnv?.PATH, undefined);

    const artifact = buildManagedChildArtifact({
      role: 'worker',
      harness: 'claude-code',
      resolvedModel: 'claude-sonnet-4-6',
      cwd: stateDir,
      workspaceRoot: stateDir,
    }).artifact;
    const runRecord: ManagedHarnessRunRecord = {
      runId: 'r-1', parentConversationId: 'c-1', parentThreadId: null, parentPartnerId: 'default',
      daemonSessionId: 'ds-1', externalSessionId: null, harness: 'agy', role: 'worker',
      title: 'auth-audit-title', cwd: stateDir, resolvedModel: 'gemini-2.5-pro', modelSource: 'explicit',
      effortLevel: 'high', permissionMode: 'bypass', status: 'running', brokerManaged: true,
      prompt: 'hi', thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
      contextTokens: 0, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      completedAt: null, durationMs: null,
    };
    const openReq = buildManagedOpenSessionRequest({
      initial: runRecord,
      input: { parentConversationId: 'c-1', prompt: 'hi' },
      artifact,
      sessionMode: 'main-agent',
      useDefaultAgent: true,
      modelInfo,
    });
    assert.equal(openReq.sessionName, 'auth-audit-title');
    assert.equal(openReq.geminiDir, modelInfo.geminiDir);
    assert.equal(openReq.appDataDir, 'antigravity-cli');
    assert.equal(openReq.extraEnv?.PATH, undefined);
  });
});
