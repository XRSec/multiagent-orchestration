/**
 * Purpose: Integration and unit tests for T55 enriched /api/health, /api/runtime/restart-broker, and /api/runtime/restart-daemon.
 * Context: Verifies real daemonPid, detached SessionRunnerBroker metadata, 409/200 broker restart semantics, and broker-preserving daemon reload.
 * Exports/Usage: Executed via `node --test tests/t55-runtime-control-routes.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts, ../src/cli.ts, and ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { isPidAlive, readBrokerDiscoveryRecord } from '@multiagent/agent-bridge';
import { buildDaemonRespawnSpec, createCliDaemonReloadHandler } from '../src/cli.ts';
import {
  buildDaemonHealthWithRuntime,
  createDaemonHttpServer,
  createMbotDaemon,
  type DaemonHealthSnapshot,
  type DaemonServiceFacade,
  type MbotDaemon,
  type RestartBrokerResult,
  type RestartDaemonResult,
} from '../src/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const brokerStateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, brokerStateDirs);
  brokerStateDirs.length = 0;
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakePartner(partnersRootDir: string, partnerId = 'worker-alpha'): void {
  const partnerDir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: 'Worker Alpha',
      description: 'T55 runtime control test partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Respond concisely.\n');
}

function createFakeAgyScript(dir: string): string {
  const scriptPath = path.join(dir, 'fake-agy-runtime.mjs');
  const lines = [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    'const sendUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ext-t55", update } });',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-t55' } }); return; }",
    "  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'T55 ok.' } });",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
    '  }',
    '});',
  ];
  fs.writeFileSync(scriptPath, lines.join('\n'), { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

function setupBrokerDaemon(options?: { onRestartDaemon?: () => Promise<void> | void }) {
  const root = createTempDir('mbot-t55-');
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  writeFakePartner(partnersRootDir);
  const fakeAgyPath = createFakeAgyScript(root);
  brokerStateDirs.push(stateDir);

  const daemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    stateDir,
    workspaceRoot: root,
    partnersRootDir,
    brokerMode: 'auto',
    brokerEnv: { MBOT_AGY_COMMAND: fakeAgyPath },
    autoStartScheduler: false,
    sseKeepaliveMs: 0,
    webUiDistDir: false,
    onRestartDaemon: options?.onRestartDaemon,
  });
  cleanups.push(async () => {
    await daemon.stop({ killSessions: true });
  });
  return { root, stateDir, daemon };
}

describe('T55 daemon & broker runtime control routes', () => {
  it('enriches GET /api/health with real daemonPid and broker metadata (in-process & detached broker)', async () => {
    const inProcRoot = createTempDir('mbot-t55-inproc-');
    const inProcStateDir = path.join(inProcRoot, '.mbot');
    const inProcPartners = path.join(inProcRoot, 'partners');
    writeFakePartner(inProcPartners);
    const inProcDaemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      stateDir: inProcStateDir,
      workspaceRoot: inProcRoot,
      partnersRootDir: inProcPartners,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => inProcDaemon.stop({ killSessions: true }));
    const inProcAddr = await inProcDaemon.start();
    const inProcRes = await fetch(`${inProcAddr.baseUrl}/api/health`);
    assert.equal(inProcRes.status, 200);
    const inProcBody = (await inProcRes.json()) as { ok: boolean; data: DaemonHealthSnapshot };
    assert.equal(inProcBody.ok, true);
    assert.equal(inProcBody.data.daemonPid, process.pid);
    assert.deepEqual(inProcBody.data.broker, {
      enabled: false,
      healthy: true,
      status: 'in-process',
      pid: null,
      url: null,
      activeSessions: 0,
      startedAt: null,
    });

    const { daemon, stateDir } = setupBrokerDaemon();
    const addr = await daemon.start();
    const res = await fetch(`${addr.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; data: DaemonHealthSnapshot };
    const discovery = readBrokerDiscoveryRecord(stateDir);
    assert.ok(discovery && discovery.pid > 0);
    assert.equal(body.ok, true);
    assert.equal(body.data.daemonPid, process.pid);
    assert.equal(body.data.broker.enabled, true);
    assert.equal(body.data.broker.healthy, true);
    assert.equal(body.data.broker.status, 'running');
    assert.equal(body.data.broker.pid, discovery.pid);
    assert.equal(isPidAlive(body.data.broker.pid!), true);
    assert.ok(typeof body.data.broker.url === 'string' && body.data.broker.url.length > 0);
    assert.equal(body.data.broker.activeSessions, 0);
    assert.equal(body.data.broker.startedAt, discovery.startedAt);
  });

  it('guards POST /api/runtime/restart-broker with 409 when sessions exist and restarts cleanly on force or idle', async () => {
    const { root, stateDir, daemon } = setupBrokerDaemon();
    const addr = await daemon.start();

    const healthBefore = (await (await fetch(`${addr.baseUrl}/api/health`)).json()) as { data: DaemonHealthSnapshot };
    const initialPid = healthBefore.data.broker.pid!;
    assert.ok(initialPid > 0 && isPidAlive(initialPid));

    // Idle restart succeeds with 200 and replaces the broker PID.
    const idleRestartRes = await fetch(`${addr.baseUrl}/api/runtime/restart-broker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(idleRestartRes.status, 200);
    const idleRestartBody = (await idleRestartRes.json()) as { ok: boolean; data: RestartBrokerResult };
    assert.equal(idleRestartBody.ok, true);
    assert.equal(idleRestartBody.data.restarted, true);
    assert.equal(idleRestartBody.data.previousPid, initialPid);
    assert.ok(typeof idleRestartBody.data.brokerPid === 'number' && idleRestartBody.data.brokerPid > 0);
    assert.notEqual(idleRestartBody.data.brokerPid, initialPid);
    assert.equal(idleRestartBody.data.activeSessions, 0);
    assert.equal(isPidAlive(initialPid), false);
    assert.equal(isPidAlive(idleRestartBody.data.brokerPid!), true);

    const midPid = idleRestartBody.data.brokerPid!;

    // Open an active session via conversation + message.
    const convRes = await fetch(`${addr.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'conv_t55_restart',
        kind: 'dm',
        title: 'T55 Restart',
        cwd: root,
        members: [{ partnerId: 'worker-alpha', role: 'lead' }],
      }),
    });
    assert.equal(convRes.status, 201);
    const msgRes = await fetch(`${addr.baseUrl}/api/conversations/conv_t55_restart/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Ping T55 broker session' }),
    });
    assert.equal(msgRes.status, 200);
    await waitForCondition(() => daemon.service.sessionPool.activeSessionCount >= 1);

    const healthWithSession = (await (await fetch(`${addr.baseUrl}/api/health`)).json()) as { data: DaemonHealthSnapshot };
    assert.ok(healthWithSession.data.activeSessions >= 1);
    assert.ok(healthWithSession.data.broker.activeSessions >= 1);

    // Without force, restart-broker must reject with 409 ACTIVE_SESSIONS_EXIST.
    const blockedRes = await fetch(`${addr.baseUrl}/api/runtime/restart-broker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: false }),
    });
    assert.equal(blockedRes.status, 409);
    const blockedBody = (await blockedRes.json()) as {
      ok: boolean;
      error: { code: string; message: string; activeSessions: number };
    };
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.error.code, 'ACTIVE_SESSIONS_EXIST');
    assert.ok(blockedBody.error.activeSessions >= 1);
    assert.equal(isPidAlive(midPid), true);

    // With force: true, kills old broker & sessions and spawns a fresh detached broker.
    const forceRes = await fetch(`${addr.baseUrl}/api/runtime/restart-broker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(forceRes.status, 200);
    const forceBody = (await forceRes.json()) as { ok: boolean; data: RestartBrokerResult };
    assert.equal(forceBody.ok, true);
    assert.equal(forceBody.data.restarted, true);
    assert.equal(forceBody.data.previousPid, midPid);
    assert.ok(typeof forceBody.data.brokerPid === 'number' && forceBody.data.brokerPid > 0);
    assert.notEqual(forceBody.data.brokerPid, midPid);
    assert.equal(forceBody.data.activeSessions, 0);
    assert.equal(isPidAlive(midPid), false);
    assert.equal(isPidAlive(forceBody.data.brokerPid!), true);
    assert.equal(readBrokerDiscoveryRecord(stateDir)?.pid, forceBody.data.brokerPid);
    assert.equal(daemon.service.sessionPool.activeSessionCount, 0);
    assert.equal(daemon.service.sessionPool.runtimeMcpHost.isExternalMode, true);

    // Confirm runtimeMcpHost + fresh broker still handle new sessions cleanly after restart.
    const followUpRes = await fetch(`${addr.baseUrl}/api/conversations/conv_t55_restart/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Post-restart session check' }),
    });
    assert.equal(followUpRes.status, 200);
    await waitForCondition(() => daemon.service.sessionPool.activeSessionCount >= 1);
  });

  it('POST /api/runtime/restart-daemon returns 202, invokes reload hook safely, and preserves live broker', async () => {
    let hookCalls = 0;
    const { stateDir, daemon } = setupBrokerDaemon({
      onRestartDaemon: () => {
        hookCalls += 1;
      },
    });
    const addr = await daemon.start();
    const brokerBefore = readBrokerDiscoveryRecord(stateDir);
    assert.ok(brokerBefore && isPidAlive(brokerBefore.pid));

    const res = await fetch(`${addr.baseUrl}/api/runtime/restart-daemon`, { method: 'POST' });
    assert.equal(res.status, 202);
    const body = (await res.json()) as { ok: boolean; data: RestartDaemonResult };
    assert.deepEqual(body, {
      ok: true,
      data: { restarting: true, previousPid: process.pid, brokerPreserved: true },
    });

    await waitForCondition(() => hookCalls === 1);
    assert.equal(hookCalls, 1);
    assert.equal(isPidAlive(brokerBefore.pid), true);
    assert.equal(readBrokerDiscoveryRecord(stateDir)?.pid, brokerBefore.pid);

    const healthAfter = (await (await fetch(`${addr.baseUrl}/api/health`)).json()) as { data: DaemonHealthSnapshot };
    assert.equal(healthAfter.data.broker.pid, brokerBefore.pid);
    assert.equal(healthAfter.data.broker.healthy, true);
  });

  it('builds CLI respawn spec and reload handler preserving broker (killSessions: false)', async () => {
    const rawArgv = ['--host', '127.0.0.1', '--port', '4310', '--state-dir', '/tmp/mbot-state'];
    const spec = buildDaemonRespawnSpec(rawArgv, {
      execPath: '/usr/local/bin/node',
      execArgv: ['--experimental-strip-types'],
      scriptPath: '/app/packages/daemon-server/src/cli.ts',
      cwd: '/app',
    });
    assert.deepEqual(spec, {
      command: '/usr/local/bin/node',
      args: ['--experimental-strip-types', '/app/packages/daemon-server/src/cli.ts', ...rawArgv],
      cwd: '/app',
    });

    const events: string[] = [];
    let spawnCall: { command: string; args: readonly string[]; options: Record<string, unknown> } | undefined;
    let exitCode: number | undefined;
    const fakeDaemon = {
      stop: async (opts?: { killSessions?: boolean }) => {
        events.push(`stop:${String(opts?.killSessions)}`);
      },
    } as unknown as MbotDaemon;

    const handler = createCliDaemonReloadHandler(fakeDaemon, rawArgv, {
      cwd: '/app',
      spawnFn: ((command: string, args: readonly string[], options: Record<string, unknown>) => {
        events.push('spawn');
        spawnCall = { command, args, options };
        return {
          unref: () => {
            events.push('unref');
          },
        };
      }) as unknown as typeof import('node:child_process').spawn,
      exitFn: (code) => {
        events.push(`exit:${code}`);
        exitCode = code;
      },
    });

    await handler();
    await handler(); // Idempotent second call must be a no-op.
    assert.deepEqual(events, ['stop:false', 'spawn', 'unref', 'exit:0']);
    assert.equal(exitCode, 0);
    assert.equal(spawnCall?.command, process.execPath);
    assert.deepEqual(spawnCall?.args.slice(-rawArgv.length), rawArgv);
    assert.equal(spawnCall?.options.detached, true);
    assert.equal(spawnCall?.options.stdio, 'ignore');
  });

  it('uses listRunningManagedHarnesses once in health checks, scopes global SSE snapshot to running runs, and bounds reload/HTTP shutdown', async () => {
    let fullCalls = 0;
    let runningCalls = 0;
    const runningRun = { runId: 'r-run', parentConversationId: 'c1', daemonSessionId: 'ds-run', status: 'running' } as never;
    const completedRun = { runId: 'r-done', parentConversationId: 'c1', daemonSessionId: 'ds-done', status: 'completed' } as never;

    const health = buildDaemonHealthWithRuntime(
      { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 5, partnerCount: 1 },
      {
        sessionPool: { isBrokerBacked: false, stateDir: '', activeSessionCount: 0, listLiveDaemonSessionIds: () => [] },
        managedHarnessManager: {
          listManagedHarnesses: () => { fullCalls += 1; return [runningRun, completedRun]; },
          listRunningManagedHarnesses: () => { runningCalls += 1; return [runningRun]; },
        },
      },
    );
    assert.equal(fullCalls, 0, 'health check must not scan full managed_harness_runs table when listRunningManagedHarnesses exists');
    assert.equal(runningCalls, 1, 'health check must query running managed harnesses only once');
    assert.equal(health.activeManagedRuns, 1);
    assert.equal(health.activeSessions, 1);

    // Global SSE snapshot must send only running managed harnesses, while conversation-scoped SSE preserves full list.
    let sseFullCalls = 0;
    let sseRunningCalls = 0;
    const stubFacade = {
      listPendingPermissions: () => [],
      listActiveTurns: () => [],
      listManagedHarnesses: () => { sseFullCalls += 1; return [runningRun, completedRun]; },
      listRunningManagedHarnesses: () => { sseRunningCalls += 1; return [runningRun]; },
      subscribeStream: () => () => {},
      getHealth: () => health,
    } as unknown as DaemonServiceFacade;
    const srv = createDaemonHttpServer(stubFacade, { port: 0, webUiDistDir: false });
    const addr = await srv.start();
    cleanups.push(() => srv.stop());

    const readFirstManagedEvent = (query: string) => new Promise<Array<{ runId: string }>>((resolve, reject) => {
      const req = http.get(`${addr.baseUrl}/api/events${query}`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const m = buf.match(/event: managed_harnesses\ndata: ([^\n]+)\n/);
          if (m) {
            req.destroy();
            resolve((JSON.parse(m[1]!) as { runs: Array<{ runId: string }> }).runs);
          }
        });
      });
      req.on('error', (err) => { if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err); });
    });

    const globalRuns = await readFirstManagedEvent('');
    assert.deepEqual(globalRuns.map((r) => r.runId), ['r-run']);
    assert.equal(sseRunningCalls, 1);
    assert.equal(sseFullCalls, 0);

    const convRuns = await readFirstManagedEvent('?conversationId=c1');
    assert.deepEqual(convRuns.map((r) => r.runId), ['r-run', 'r-done']);
    assert.equal(sseFullCalls, 1);

    // HTTP server stop must complete quickly (< 1s) even if an HTTP keep-alive socket stays open.
    const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: addr.port, path: '/api/health', agent: keepAliveAgent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });
    const stopStart = Date.now();
    await srv.stop();
    keepAliveAgent.destroy();
    assert.ok(Date.now() - stopStart < 1_000, `httpServer.stop() stalled on keep-alive socket (${Date.now() - stopStart}ms)`);

    // CLI reload handler must bound hung daemon.stop() and still respawn & exit.
    const events: string[] = [];
    const hungDaemon = { stop: () => new Promise<void>(() => {}) } as unknown as MbotDaemon;
    const boundedHandler = createCliDaemonReloadHandler(hungDaemon, [], {
      stopTimeoutMs: 40,
      spawnFn: (() => { events.push('spawn'); return { unref: () => { events.push('unref'); } }; }) as unknown as typeof import('node:child_process').spawn,
      exitFn: (code) => { events.push(`exit:${code}`); },
    });
    const reloadStart = Date.now();
    await boundedHandler();
    assert.ok(Date.now() - reloadStart < 1_000);
    assert.deepEqual(events, ['spawn', 'unref', 'exit:0']);
  });
});
