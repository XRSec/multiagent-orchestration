/**
 * Purpose: Track T38 Pillar 2 unit & E2E subprocess tests for dedicated MBot gateway CLI launchers (`mbot-agy`/`mbot_agy`, `mbot-claude`/`mbot_claude`).
 * Context: Verifies arg parsing parity, bare-shim cleanup & zero-shadowing, mergePrimaryCliTakeoverEnv, and real subprocess spawn + restart-resilient wait against a mock Daemon.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t38-cli-takeover-shim.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http, node:child_process).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parsePresetCliTakeoverArgs } from '../src/orchestrator/cli-takeover-parser.ts';
import {
  materializeCliTakeoverShims,
  mergePrimaryCliTakeoverEnv,
  resolveCliTakeoverShimDir,
} from '../src/orchestrator/cli-takeover-shim.ts';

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
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (opts.stdinText !== undefined) child.stdin.end(opts.stdinText);
    else child.stdin.end();
  });
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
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
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('T38 gateway CLI parser parity and edge cases', () => {
  it('parses all gateway flags, short aliases, colon-containing providerIds, and positional/stdin forms', () => {
    const parsed = parsePresetCliTakeoverArgs('agy', [
      '--route=route-prod',
      '--provider',
      'agy-api:alpha-11111111',
      '--account',
      'acc-ultra-1',
      '-m',
      'agy-api:alpha-11111111:gemini-2.5-pro',
      '--effort',
      'XHIGH',
      '--agent',
      'lo-worker',
      '--system-prompt',
      'Inline rules',
      '--system-prompt-file=/tmp/sys.md',
      '-n',
      'alpha-run',
      '--role',
      'lo-worker',
      '--affair-key',
      'affair-t38',
      '--permission-mode',
      'bypassPermissions',
      '--output-format',
      'stream-json',
      '-p',
      'Verify colon provider',
    ]);
    assert.deepEqual(parsed, {
      harness: 'agy',
      routeId: 'route-prod',
      providerId: 'agy-api:alpha-11111111',
      accountId: 'acc-ultra-1',
      model: 'agy-api:alpha-11111111:gemini-2.5-pro',
      effort: 'xhigh',
      agentName: 'lo-worker',
      systemPrompt: 'Inline rules',
      systemPromptFile: '/tmp/sys.md',
      sessionName: 'alpha-run',
      role: 'lo-worker',
      affairKey: 'affair-t38',
      permissionMode: 'bypass',
      outputFormat: 'stream-json',
      promptArg: 'Verify colon provider',
    });

    const claudeParsed = parsePresetCliTakeoverArgs('claude-code', [
      '--affair',
      'aff-1',
      '--name',
      'c-run',
      '--dangerously-skip-permissions',
      '--output-format=json',
      '--print',
      '--effort',
      'invalid-ignored',
      '--',
      '-literal-prompt',
    ]);
    assert.deepEqual(claudeParsed, {
      harness: 'claude-code',
      affairKey: 'aff-1',
      sessionName: 'c-run',
      permissionMode: 'bypass',
      outputFormat: 'json',
      promptArg: '-literal-prompt',
    });

    assert.equal(parsePresetCliTakeoverArgs('agy', ['--help']), null);
    assert.equal(parsePresetCliTakeoverArgs('claude-code', ['-v']), null);
    assert.deepEqual(parsePresetCliTakeoverArgs('agy', ['--model']), { harness: 'agy' });
  });
});

describe('T38 shim materialization, bare cleanup, and env merging', () => {
  it('materializes ONLY mbot-agy/mbot_agy/mbot-claude/mbot_claude (+ .cmd), removes stale bare shims, and dedupes PATH', () => {
    const stateDir = makeTempDir('t38-shim-state-');
    const shimDir = resolveCliTakeoverShimDir(stateDir);
    fs.mkdirSync(shimDir, { recursive: true });
    for (const stale of ['agy', 'claude', 'agy.cmd', 'claude.cmd']) {
      fs.writeFileSync(path.join(shimDir, stale), 'stale-bare-shim', 'utf8');
    }

    const result = materializeCliTakeoverShims(stateDir);
    assert.equal(result.shimDir, shimDir);

    const expectedEntries = [
      'package.json',
      'mbot-agy',
      'mbot_agy',
      'mbot-claude',
      'mbot_claude',
      'mbot-agy.cmd',
      'mbot_agy.cmd',
      'mbot-claude.cmd',
      'mbot_claude.cmd',
      'rm',
      'rm.cmd',
      'rmdir',
      'rmdir.cmd',
    ].sort();
    assert.deepEqual(fs.readdirSync(shimDir).sort(), expectedEntries);
    assert.equal(fs.existsSync(path.join(shimDir, 'agy')), false);
    assert.equal(fs.existsSync(path.join(shimDir, 'claude')), false);
    assert.equal(fs.existsSync(path.join(shimDir, 'agy.cmd')), false);
    assert.equal(fs.existsSync(path.join(shimDir, 'claude.cmd')), false);

    if (process.platform !== 'win32') {
      for (const bin of [
        result.mbotAgyPath,
        result.mbotAgyUnderscorePath,
        result.mbotClaudePath,
        result.mbotClaudeUnderscorePath,
      ]) {
        assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
      }
    }

    const merged = mergePrimaryCliTakeoverEnv({
      stateDir,
      daemonPort: 4821,
      conversationId: 'conv-parent-1',
      threadId: 'thread-parent-2',
      partnerId: 'lead-orchestrator',
      extraEnv: {
        PATH: `${shimDir}${path.delimiter}/usr/local/bin${path.delimiter}${shimDir}`,
        KEEP_ME: 'yes',
      },
    });
    assert.ok(merged);
    assert.equal(merged.PATH, `${shimDir}${path.delimiter}/usr/local/bin`);
    assert.equal(merged.MBOT_DAEMON_PORT, '4821');
    assert.equal(merged.MBOT_PARENT_CONVERSATION_ID, 'conv-parent-1');
    assert.equal(merged.MBOT_PARENT_THREAD_ID, 'thread-parent-2');
    assert.equal(merged.MBOT_PARENT_PARTNER_ID, 'lead-orchestrator');
    assert.equal(merged.KEEP_ME, 'yes');
  });
});

describe('T38 real child-process gateway execution against mock Daemon', () => {
  it('mbot-agy and mbot-claude post exact spawn payloads and survive mid-wait Daemon restart', async () => {
    const stateDir = makeTempDir('t38-e2e-state-');
    const workDir = makeTempDir('t38-e2e-work-');
    const sysFile = path.join(workDir, 'system.md');
    fs.writeFileSync(sysFile, 'Follow hard invariants.', 'utf8');

    const spawns: Array<Record<string, unknown>> = [];
    const waitRequests: Array<Record<string, unknown>> = [];
    let waitAttempt = 0;
    let port = 0;
    let restartPromise: Promise<void> | null = null;
    const triggerMidWaitRestart = (): void => {
      if (restartPromise) return;
      restartPromise = (async () => {
        await closeServer(server);
        server = createMockDaemon();
        await listenServer(server, port);
      })();
    };

    const createMockDaemon = () =>
      http.createServer(async (req, res) => {
        if (req.method === 'POST' && req.url === '/api/managed-harnesses') {
          const payload = await readJsonBody(req);
          spawns.push(payload);
          const runId = payload.harness === 'agy' ? 'run-agy-t38' : 'run-claude-t38';
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { run: { runId } } }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/managed-harnesses/wait') {
          const body = await readJsonBody(req);
          waitRequests.push(body);
          const runId = String((body.runIds as string[])[0] ?? '');
          if (runId === 'run-claude-t38') {
            waitAttempt += 1;
            if (waitAttempt === 1) {
              req.socket.destroy();
              triggerMidWaitRestart();
              return;
            }
            if (waitAttempt === 2) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: { message: 'restarting' } }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              data: {
                runs: [{
                  runId,
                  status: 'completed',
                  resolvedModel: 'claude-sonnet-4-6',
                  providerId: 'claude:relay-b-22222222',
                  finalOutput: 'claude-ok-after-restart',
                }],
              },
            }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            data: {
              runs: [{
                runId,
                status: 'completed',
                resolvedModel: 'gemini-2.5-pro',
                providerId: 'antigravity-oauth',
                agyAccountId: 'acc-ultra-1',
                geminiDir: path.join(stateDir, 'accounts', 'acc-ultra-1', '.gemini'),
                finalOutput: 'agy-ok',
              }],
            },
          }));
        }
      });

    let server = createMockDaemon();
    port = await listenServer(server, 0);
    cleanups.push(async () => {
      await restartPromise?.catch(() => undefined);
      await closeServer(server);
    });

    const env = mergePrimaryCliTakeoverEnv({
      stateDir,
      daemonPort: port,
      conversationId: 'conv-e2e',
      threadId: 'thread-e2e',
      partnerId: 'global-agent',
    })!;

    const claudeRes = await runProcess('mbot-claude', [
      '--route', 'route-fast',
      '--provider', 'claude:relay-b-22222222',
      '--account', 'acc-unused',
      '--model', 'claude-sonnet-4-6',
      '--effort', 'high',
      '--agent', 'lo-implementer',
      '--system-prompt-file', sysFile,
      '--name', 'impl-run',
      '--role', 'lo-implementer',
      '--affair', 't38-pillar-2',
      '--permission-mode', 'acceptEdits',
      '--output-format', 'json',
      '-p', 'Implement Pillar 2',
    ], {
      cwd: workDir,
      env: { ...process.env, ...env, MBOT_CLI_SHIM_RETRY_MS: '25' },
    });

    assert.equal(claudeRes.code, 0, `stderr: ${claudeRes.stderr}`);
    assert.deepEqual(spawns[0], {
      harness: 'claude-code',
      prompt: 'Implement Pillar 2',
      cwd: fs.realpathSync(workDir),
      parentConversationId: 'conv-e2e',
      parentThreadId: 'thread-e2e',
      parentPartnerId: 'global-agent',
      routeId: 'route-fast',
      providerId: 'claude:relay-b-22222222',
      accountId: 'acc-unused',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permissionMode: 'accept-edits',
      agentName: 'lo-implementer',
      systemPrompt: 'Follow hard invariants.',
      title: 'impl-run',
      role: 'lo-implementer',
      affairKey: 't38-pillar-2',
      wait: false,
    });
    assert.ok(restartPromise !== null, 'Expected mid-wait mock Daemon restart to have been triggered');
    await restartPromise;
    assert.ok(waitRequests.length >= 3);
    assert.deepEqual(JSON.parse(claudeRes.stdout.trim()), {
      ok: true,
      runId: 'run-claude-t38',
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'claude:relay-b-22222222',
      result: 'claude-ok-after-restart',
    });

    const agyRes = await runProcess('mbot-agy', [
      '--account', 'acc-ultra-1',
      '-m', 'gemini-2.5-pro',
      '--dangerously-skip-permissions',
      '--output-format', 'json',
      'Inspect AGY provenance',
    ], {
      cwd: workDir,
      env: { ...process.env, ...env },
    });
    assert.equal(agyRes.code, 0, `stderr: ${agyRes.stderr}`);
    assert.equal(spawns[1]?.harness, 'agy');
    assert.equal(spawns[1]?.accountId, 'acc-ultra-1');
    assert.equal(spawns[1]?.permissionMode, 'bypass');
    assert.equal(spawns[1]?.wait, false);
    assert.deepEqual(JSON.parse(agyRes.stdout.trim()), {
      ok: true,
      runId: 'run-agy-t38',
      harness: 'agy',
      model: 'gemini-2.5-pro',
      providerId: 'antigravity-oauth',
      agyAccountId: 'acc-ultra-1',
      geminiDir: path.join(stateDir, 'accounts', 'acc-ultra-1', '.gemini'),
      result: 'agy-ok',
    });
  });

  it('fails cleanly with exit code 1 and clear stderr when Daemon is unreachable on spawn', async () => {
    const stateDir = makeTempDir('t38-dead-state-');
    const workDir = makeTempDir('t38-dead-work-');
    const probe = http.createServer();
    const deadPort = await listenServer(probe, 0);
    await closeServer(probe);

    const env = mergePrimaryCliTakeoverEnv({
      stateDir,
      daemonPort: deadPort,
      conversationId: 'conv-dead',
      threadId: null,
      partnerId: 'default',
    })!;

    const agyDead = await runProcess('mbot-agy', ['-p', 'hello'], {
      cwd: workDir,
      env: { ...process.env, ...env },
    });
    assert.equal(agyDead.code, 1);
    assert.match(agyDead.stderr, /MBot Daemon is unreachable/i);
    assert.match(agyDead.stderr, /Refusing to bypass MBot gateway/i);

    const claudeDead = await runProcess('mbot_claude', ['-p', 'hello'], {
      cwd: workDir,
      env: { ...process.env, ...env },
    });
    assert.equal(claudeDead.code, 1);
    assert.match(claudeDead.stderr, /MBot Daemon is unreachable/i);
  });
});
