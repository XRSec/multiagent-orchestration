/**
 * Purpose: Automated verification suite for Track T69 backend features (SSE tickets, private IP allowlist, and explicit RuntimeUpdateService).
 * Context: Tests cross-origin SSE ticket auth, RFC1918/Tailscale IP allowlisting when bindHost=0.0.0.0, and non-HMR update routes via injected runners.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t69-remote-servers-and-update.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { DaemonServiceFacade, UpdateWorkbenchSettingsInput } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { isAllowedRequestHost, isAllowedRequestOrigin } from '../src/http/remote-access-guard.ts';
import { RemoteAuthSessionStore, SSE_TICKET_TTL_MS } from '../src/http/remote-auth-store.ts';
import { isPrivateLanOrTailscaleHost } from '../src/http/remote-network-allowlist.ts';
import { RuntimeUpdateService, type RuntimeUpdateCommandRunner } from '../src/orchestrator/runtime-update-service.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

after(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try { json = body ? (JSON.parse(body) as Record<string, unknown>) : {}; } catch { json = {}; }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function probeSseConnect(port: number, reqPath: string, headers: Record<string, string>): Promise<{ status: number; contentType?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: reqPath, headers }, (res) => {
      const status = res.statusCode ?? 0;
      const contentType = res.headers['content-type'];
      res.destroy();
      resolve({ status, contentType });
    });
    req.on('error', reject);
    req.end();
  });
}

function createFakeFacade(settingsStore: WorkbenchSettingsStore, stateDir: string): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: 0,
      partnerCount: 0,
      stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0, startedAt: null },
    }),
    getSettings: () => settingsStore.getSettings(),
    updateSettings: (input: UpdateWorkbenchSettingsInput) => settingsStore.updateSettings(input),
    listPartners: () => [],
    listConversations: () => [],
  } as unknown as DaemonServiceFacade;
}

describe('Track T69: SSE tickets, private LAN/Tailscale allowlist, and RuntimeUpdateService', () => {
  it('issues 30s single-use in-memory SSE tickets and never persists them to disk', () => {
    let nowMs = 1_700_000_000_000;
    const dir = makeTempDir('t69-sse-store-');
    const store = new RemoteAuthSessionStore({ stateDir: dir, now: () => nowMs });
    assert.equal(SSE_TICKET_TTL_MS, 30_000);

    const issued = store.createSseTicket();
    assert.ok(issued.ticket.length >= 20);
    assert.equal(Date.parse(issued.expiresAt) - Date.parse(issued.createdAt), 30_000);
    assert.equal(fs.existsSync(path.join(dir, 'remote-sessions.json')), false);

    assert.equal(store.consumeSseTicket(issued.ticket), true);
    assert.equal(store.consumeSseTicket(issued.ticket), false);

    const expired = store.createSseTicket();
    nowMs += SSE_TICKET_TTL_MS + 1;
    assert.equal(store.consumeSseTicket(expired.ticket), false);
  });

  it('classifies RFC1918, Tailscale CGNAT, link-local, and IPv6 ULA hosts and enforces allowPrivateIps opt-in', () => {
    for (const host of ['10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.42', '100.64.0.1', '100.100.55.9', '100.127.255.254', '169.254.10.20', 'fd00::1', '[fc00::2]', 'fe80::1']) {
      assert.equal(isPrivateLanOrTailscaleHost(host), true, `Expected ${host} to be private LAN/Tailscale`);
    }
    for (const host of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.1.1', '2001:db8::1', 'evil.example.com']) {
      assert.equal(isPrivateLanOrTailscaleHost(host), false, `Expected ${host} to be rejected`);
    }

    const req = { headers: { host: '100.88.12.34:4310' } } as unknown as http.IncomingMessage;
    assert.equal(isAllowedRequestHost(req, []), false);
    assert.equal(isAllowedRequestHost(req, [], { allowPrivateIps: true }), true);
    assert.equal(isAllowedRequestOrigin('http://192.168.1.50:4310', []), false);
    assert.equal(isAllowedRequestOrigin('http://192.168.1.50:4310', [], undefined, { allowPrivateIps: true }), true);
  });

  it('allows private LAN/Tailscale Host + Origin when bindHost=0.0.0.0, issues SSE tickets, and rejects ticket replay or query passwords', async () => {
    const dir = makeTempDir('t69-http-sse-');
    const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    settingsStore.updateSettings({
      remoteAccess: { listenPort: 4310, bindHost: '0.0.0.0', password: 'secret-t69-password', allowedDomains: [] },
    });
    const server = createDaemonHttpServer(createFakeFacade(settingsStore, dir), {
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      keepaliveMs: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();

    const headers = { Host: '100.88.12.34:4310', Origin: 'http://100.88.12.34:4310' };
    const unauthTicket = await rawHttpRequest({ port: addr.port, method: 'POST', path: '/api/auth/sse-ticket', headers });
    assert.equal(unauthTicket.status, 401);
    assert.equal(unauthTicket.headers['access-control-allow-origin'], 'http://100.88.12.34:4310');

    const authTicket = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/auth/sse-ticket',
      headers: { ...headers, Authorization: 'Bearer secret-t69-password' },
    });
    assert.equal(authTicket.status, 200);
    const data = authTicket.json.data as { ticket: string; expiresAt: string };
    assert.ok(typeof data.ticket === 'string' && data.ticket.length > 0);
    assert.ok(typeof data.expiresAt === 'string');

    const firstSse = await probeSseConnect(addr.port, `/api/events?sseTicket=${encodeURIComponent(data.ticket)}`, headers);
    assert.equal(firstSse.status, 200);
    assert.match(String(firstSse.contentType), /^text\/event-stream/);

    const replaySse = await probeSseConnect(addr.port, `/api/events?sseTicket=${encodeURIComponent(data.ticket)}`, headers);
    assert.equal(replaySse.status, 401);

    const queryPwdSse = await probeSseConnect(addr.port, '/api/events?password=secret-t69-password', headers);
    assert.equal(queryPwdSse.status, 401);
  });

  it('exposes GET /api/runtime/update-status and POST /api/runtime/update with dirty/concurrency guards and mocked runner', async () => {
    const dir = makeTempDir('t69-update-');
    const distDir = path.join(dir, 'packages/web-ui/dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>');

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    let dirtyOutput = '';
    let currentCommit = 'aaa1111';
    let releaseSlowBuild: (() => void) | undefined;
    let slowBuildStarted: (() => void) | undefined;
    let holdBuild = false;

    const runner: RuntimeUpdateCommandRunner = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--short') return { exitCode: 0, stdout: `${currentCommit}\n`, stderr: '' };
      if (cmd === 'git' && args[0] === 'status') return { exitCode: 0, stdout: dirtyOutput, stderr: '' };
      if (cmd === 'git' && args[0] === 'pull') {
        currentCommit = 'bbb2222';
        return { exitCode: 0, stdout: 'Updating aaa1111..bbb2222\n', stderr: '' };
      }
      if (cmd === 'npm' && args.includes('build')) {
        if (holdBuild) {
          slowBuildStarted?.();
          await new Promise<void>((resolve) => { releaseSlowBuild = resolve; });
        }
        return { exitCode: 0, stdout: 'dist built\n', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
    };

    const updateService = new RuntimeUpdateService({ repoRoot: dir, webUiDistDir: distDir, runCommand: runner });
    const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    let restartInvoked = 0;
    const server = createDaemonHttpServer(createFakeFacade(settingsStore, dir), {
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      keepaliveMs: 0,
      webUiDistDir: false,
      runtimeUpdateService: updateService,
      onRestartDaemon: () => { restartInvoked += 1; },
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();

    const statusRes = await rawHttpRequest({ port: addr.port, path: '/api/runtime/update-status' });
    assert.equal(statusRes.status, 200);
    const statusData = statusRes.json.data as Record<string, unknown>;
    assert.equal(statusData.gitBranch, 'main');
    assert.equal(statusData.gitCommit, 'aaa1111');
    assert.equal(statusData.gitDirty, false);
    assert.equal(statusData.updating, false);
    assert.ok(typeof statusData.webUiBuiltAt === 'string');

    dirtyOutput = ' M packages/daemon-server/src/cli.ts\n';
    const dirtyRes = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/runtime/update',
      body: { pull: true, buildUi: true, restart: true },
    });
    assert.equal(dirtyRes.status, 409);
    assert.equal((dirtyRes.json.error as { code: string }).code, 'WORKTREE_DIRTY');
    assert.equal(restartInvoked, 0);

    dirtyOutput = '';
    const updateRes = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/runtime/update',
      body: { pull: true, buildUi: true, restart: true },
    });
    assert.equal(updateRes.status, 202);
    const updateData = updateRes.json.data as {
      previousCommit: string;
      nextCommit: string;
      restarted: boolean;
      brokerPreserved: boolean;
      steps: Array<{ step: string; status: string }>;
    };
    assert.equal(updateData.previousCommit, 'aaa1111');
    assert.equal(updateData.nextCommit, 'bbb2222');
    assert.equal(updateData.restarted, true);
    assert.equal(updateData.brokerPreserved, true);
    assert.deepEqual(updateData.steps.map((s) => `${s.step}:${s.status}`), [
      'git_status:ok',
      'git_pull:ok',
      'build_ui:ok',
      'restart_daemon:ok',
    ]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(restartInvoked, 1);

    holdBuild = true;
    const buildReady = new Promise<void>((resolve) => { slowBuildStarted = resolve; });
    const firstUpdatePromise = rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/runtime/update',
      body: { pull: false, buildUi: true, restart: false },
    });
    await buildReady;
    const concurrentRes = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/runtime/update',
      body: { pull: false, buildUi: true, restart: false },
    });
    assert.equal(concurrentRes.status, 409);
    assert.equal((concurrentRes.json.error as { code: string }).code, 'UPDATE_IN_PROGRESS');
    releaseSlowBuild?.();
    const firstDone = await firstUpdatePromise;
    assert.equal(firstDone.status, 200);
    assert.equal((firstDone.json.data as { restarted: boolean }).restarted, false);
    assert.ok(calls.some((c) => c.cmd === 'npm' && c.args.includes('build')));
  });
});
