/**
 * Purpose: Unit & integration tests for Track T125 detached terminal-worker broker daemon.
 * Context: Verifies RPC lifecycle, OSC 7/9;4 streaming, simulated daemon-server restart PTY survival, auth/0600/stale-PID guards, and clean CLI teardown.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t125-terminal-worker-broker.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, ws, ../src/terminal/index.ts.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  type ConversationRecord,
  type DaemonServiceFacade,
} from '../src/contracts.ts';
import {
  TERMINAL_BINARY_FRAME_DATA,
  TERMINAL_BINARY_FRAME_REPLAY,
  type TerminalSessionInfo,
} from '../src/contracts-terminal.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  TERMINAL_BROKER_LIVE_UNREACHABLE_CODE,
  TerminalBrokerClient,
  TerminalBrokerLiveUnreachableError,
  TerminalBrokerServer,
  createBrokerBackedPtyManager,
  ensureTerminalWorkerBroker,
  isTerminalBrokerPidAlive,
  readTerminalBrokerDescriptor,
  resolveTerminalBrokerPaths,
  tryConnectExistingTerminalBrokerWithRetry,
  verifyBrokerToken,
  type PtyInstance,
  type PtySpawnFn,
  type PtySpawnOptions,
  type TerminalSessionEvent,
} from '../src/terminal/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    const descriptor = readTerminalBrokerDescriptor(dir);
    if (descriptor && isTerminalBrokerPidAlive(descriptor.pid) && descriptor.pid !== process.pid) {
      try {
        const client = await TerminalBrokerClient.connect(descriptor);
        await client.shutdownBroker({ killSessions: true });
      } catch {
        try { process.kill(descriptor.pid, 'SIGTERM'); } catch { /* ignore */ }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  assert.ok(predicate(), 'Timed out waiting for condition');
}

interface FakePtyHandle extends PtyInstance {
  readonly written: Buffer[];
  readonly resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  emitData(text: string): void;
  emitExit(exitCode: number, signal?: number): void;
}

function createFakePtyFactory(): { spawn: PtySpawnFn; handles: FakePtyHandle[] } {
  let nextPid = 51000;
  const handles: FakePtyHandle[] = [];
  const spawnFn: PtySpawnFn = (file, _args, spawnOptions: PtySpawnOptions) => {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(ev: { exitCode: number; signal?: number }) => void>();
    let cols = spawnOptions.cols;
    let rows = spawnOptions.rows;
    const handle: FakePtyHandle = {
      pid: nextPid++,
      get cols() { return cols; },
      get rows() { return rows; },
      process: path.basename(file),
      written: [],
      resizes: [],
      killed: false,
      onData(cb) { dataListeners.add(cb); return { dispose: () => dataListeners.delete(cb) }; },
      onExit(cb) { exitListeners.add(cb); return { dispose: () => exitListeners.delete(cb) }; },
      write(data) { handle.written.push(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)); },
      resize(c, r) { cols = c; rows = r; handle.resizes.push({ cols: c, rows: r }); },
      kill() { handle.killed = true; },
      emitData(text) { for (const cb of dataListeners) cb(text); },
      emitExit(exitCode, signal) { for (const cb of exitListeners) cb({ exitCode, signal }); },
    };
    handles.push(handle);
    return handle;
  };
  return { spawn: spawnFn, handles };
}

function createMockFacade(stateDir: string, conv: ConversationRecord): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true as const,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: 1,
      partnerCount: 0,
      stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process' as const, pid: null, url: null, activeSessions: 0 },
    }),
    getSettings: () => ({ defaultHarness: 'claude-code' as const, remoteAccess: DEFAULT_REMOTE_ACCESS_SETTINGS }),
    getConversation: (id: string) => (id === conv.id ? conv : undefined),
    listConversations: () => [conv],
    listPartners: () => [],
    subscribeStream: () => () => {},
  } as unknown as DaemonServiceFacade;
}

async function httpJson<T>(baseUrl: string, method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : undefined,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, data: JSON.parse(text) as T });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getExitedChildPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  assert.ok(pid && pid > 0);
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return pid;
}

async function reserveFreeLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('Track T125: Detached terminal-worker Broker Daemon', () => {
  it('supports full broker RPC lifecycle: spawn, write, coalesced output, OSC 7/9;4, resize, restart, kill', async () => {
    const stateDir = createTempDir('mbot-t125-life-');
    const workDir = createTempDir('mbot-t125-cwd-');
    const fake = createFakePtyFactory();
    const server = new TerminalBrokerServer({ stateDir, ptySpawn: fake.spawn });
    cleanups.push(() => server.shutdown({ killSessions: true }));

    const descriptor = await server.start();
    const client = await TerminalBrokerClient.connect(descriptor);
    cleanups.push(() => client.closeClientOnly());

    const ping = await client.ping();
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, process.pid);
    assert.equal(ping.sessionCount, 0);

    const session = await client.spawnSession({ conversationId: 'conv-1', cwd: workDir, cols: 100, rows: 30 });
    assert.equal(fake.handles.length, 1);
    const handle = fake.handles[0];

    const events: TerminalSessionEvent[] = [];
    const attached = await client.attachSession(session.id, (ev) => events.push(ev));
    assert.equal(attached.session.id, session.id);

    await client.write(session.id, 'pwd\n');
    await waitFor(() => Buffer.concat(handle.written).toString('utf8') === 'pwd\n');

    handle.emitData(`\x1b]7;file://localhost${encodeURI(workDir)}\x07`);
    handle.emitData('\x1b]9;4;1;65\x07');
    handle.emitData('hello-');
    handle.emitData('coalesced\n');

    await waitFor(() => events.some((e) => e.type === 'cwd') && events.some((e) => e.type === 'progress'));
    await waitFor(() => Buffer.concat(events.filter((e) => e.type === 'data').map((e) => e.chunk)).toString('utf8').includes('hello-coalesced\n'));

    const updated = await client.getSession(session.id);
    assert.equal(updated?.liveCwd, workDir);
    assert.deepEqual(updated?.progress, { state: 'normal', progress: 65 });

    const resized = await client.resize(session.id, 132, 42);
    assert.equal(resized.cols, 132);
    assert.equal(resized.rows, 42);
    assert.deepEqual(handle.resizes, [{ cols: 132, rows: 42 }]);

    const restarted = await client.restartSession(session.id);
    assert.equal(restarted.status, 'running');
    assert.equal(fake.handles.length, 2);

    assert.equal(await client.killSession(session.id), true);
    assert.equal(fake.handles[1].killed, true);
    assert.equal((await client.listSessions()).length, 0);
  });

  it('survives simulated daemon-server disconnect and adopts live PTY with replay + I/O on reconnect', async () => {
    const stateDir = createTempDir('mbot-t125-survive-');
    const workDir = createTempDir('mbot-t125-work-');
    const fake = createFakePtyFactory();
    const server = new TerminalBrokerServer({ stateDir, ptySpawn: fake.spawn });
    cleanups.push(() => server.shutdown({ killSessions: true }));
    const descriptor = await server.start();

    // Daemon A connects, spawns PTY, and sees initial output.
    const clientA = await TerminalBrokerClient.connect(descriptor);
    const session = await clientA.spawnSession({ conversationId: 'conv-survive', cwd: workDir });
    const handle = fake.handles[0];
    handle.emitData('prompt-before-restart$ ');
    await sleep(15);

    // Daemon A disconnects (simulating daemon-server hot restart).
    await clientA.closeClientOnly();
    assert.equal(handle.killed, false);

    // Output emitted while no daemon client is connected is still captured in broker replay buffer.
    handle.emitData('output-while-detached\n');
    await sleep(15);

    // Daemon B reconnects using persisted terminal-broker.json descriptor.
    const diskDescriptor = readTerminalBrokerDescriptor(stateDir);
    assert.ok(diskDescriptor);
    const clientB = await TerminalBrokerClient.connect(diskDescriptor);
    cleanups.push(() => clientB.closeClientOnly());

    const listed = await clientB.listSessions();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, session.id);
    assert.equal(listed[0].status, 'running');

    const liveEvents: TerminalSessionEvent[] = [];
    const attachedB = await clientB.attachSession(session.id, (ev) => liveEvents.push(ev));
    assert.equal(attachedB.replay.toString('utf8'), 'prompt-before-restart$ output-while-detached\n');

    handle.emitData('live-after-adopt\n');
    await waitFor(() => liveEvents.some((e) => e.type === 'data' && e.chunk.toString('utf8').includes('live-after-adopt\n')));

    await clientB.write(session.id, 'echo ok\n');
    await waitFor(() => Buffer.concat(handle.written).toString('utf8') === 'echo ok\n');
  });

  it('transparently adopts surviving PTYs across DaemonHttpServer REST + WebSocket restart via createBrokerBackedPtyManager', async () => {
    const stateDir = createTempDir('mbot-t125-http-');
    const workDir = createTempDir('mbot-t125-hwork-');
    const conv: ConversationRecord = {
      id: 'conv-http-1',
      kind: 'group',
      title: 'Broker HTTP Test',
      replyMode: 'all',
      cwd: workDir,
      keepAlive: true,
      members: [],
      archivedAt: null,
      trashedAt: null,
      meta: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const facade = createMockFacade(stateDir, conv);
    const fake = createFakePtyFactory();
    const server = new TerminalBrokerServer({ stateDir, ptySpawn: fake.spawn });
    cleanups.push(() => server.shutdown({ killSessions: true }));
    const descriptor = await server.start();

    // Daemon HTTP Server A
    const clientA = await TerminalBrokerClient.connect(descriptor);
    const managerA = await createBrokerBackedPtyManager({ stateDir, facade, client: clientA });
    const httpA = createDaemonHttpServer(facade, { stateDir, terminalManager: managerA, webUiDistDir: false });
    const addrA = await httpA.start();

    const created = await httpJson<{ ok: boolean; data: TerminalSessionInfo }>(
      addrA.baseUrl,
      'POST',
      '/api/terminals',
      { conversationId: conv.id },
    );
    assert.equal(created.status, 201);
    const termId = created.data.data.id;
    const handle = fake.handles[0];
    handle.emitData('banner-from-server-A\n');
    await sleep(15);

    // Stop HTTP Server A (calls terminalAttachment.dispose() -> managerA.disposeAll() without killing broker PTY).
    await httpA.stop();
    assert.equal(handle.killed, false);

    // Daemon HTTP Server B starts and adopts the surviving PTY automatically.
    const clientB = await TerminalBrokerClient.connect(descriptor);
    const managerB = await createBrokerBackedPtyManager({ stateDir, facade, client: clientB });
    const httpB = createDaemonHttpServer(facade, { stateDir, terminalManager: managerB, webUiDistDir: false });
    cleanups.push(() => httpB.stop());
    const addrB = await httpB.start();

    const listRes = await httpJson<{ ok: boolean; data: TerminalSessionInfo[] }>(addrB.baseUrl, 'GET', '/api/terminals');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.data.length, 1);
    assert.equal(listRes.data.data[0].id, termId);

    // Connect WebSocket to Server B and verify replay + live output + binary write.
    const wsUrl = `${addrB.baseUrl.replace('http://', 'ws://')}/api/terminals/${termId}/ws`;
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => { if (ws.readyState === WebSocket.OPEN) ws.close(); });

    const wsControl: string[] = [];
    const wsBinary: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) wsBinary.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        else wsControl.push(raw.toString('utf8'));
        if (wsBinary.length > 0 && wsControl.some((m) => m.includes('"type":"ready"'))) resolve();
      });
    });

    const replayFrame = wsBinary.find((b) => b[0] === TERMINAL_BINARY_FRAME_REPLAY);
    assert.ok(replayFrame);
    assert.equal(replayFrame.subarray(1).toString('utf8'), 'banner-from-server-A\n');

    handle.emitData('stream-on-server-B\n');
    await waitFor(() => wsBinary.some((b) => b[0] === TERMINAL_BINARY_FRAME_DATA && b.subarray(1).toString('utf8').includes('stream-on-server-B\n')));

    const inputFrame = Buffer.concat([Buffer.from([TERMINAL_BINARY_FRAME_DATA]), Buffer.from('uname\n', 'utf8')]);
    ws.send(inputFrame, { binary: true });
    await waitFor(() => Buffer.concat(handle.written).toString('utf8').includes('uname\n'));
  });

  it('enforces constant-time token auth, 0600 permissions, stale-PID eviction, and split-brain guard', async () => {
    const stateDir = createTempDir('mbot-t125-sec-');
    const fake = createFakePtyFactory();
    const server = new TerminalBrokerServer({ stateDir, ptySpawn: fake.spawn });
    cleanups.push(() => server.shutdown({ killSessions: true }));
    const descriptor = await server.start();

    assert.equal(verifyBrokerToken(descriptor.token, descriptor.token), true);
    assert.equal(verifyBrokerToken(descriptor.token, 'bad-token'), false);
    assert.equal(verifyBrokerToken(descriptor.token, ''), false);

    if (process.platform !== 'win32') {
      const paths = resolveTerminalBrokerPaths(stateDir);
      const descMode = fs.statSync(paths.descriptorFilePath).mode & 0o777;
      assert.equal(descMode, 0o600);
      if (paths.socketPath) {
        const sockMode = fs.statSync(paths.socketPath).mode & 0o777;
        assert.equal(sockMode, 0o600);
      }
    }

    await assert.rejects(
      () => TerminalBrokerClient.connect({ ...descriptor, token: 'wrong-token' }),
      /Invalid terminal broker auth token/,
    );
    await server.shutdown({ killSessions: true });

    // Stale dead-PID descriptor auto-evicted by ensureTerminalWorkerBroker({ spawnDetached: false }).
    const deadPid = await getExitedChildPid();
    const deadPort = await reserveFreeLoopbackPort();
    const { descriptorFilePath } = resolveTerminalBrokerPaths(stateDir);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      descriptorFilePath,
      JSON.stringify({ version: '1', pid: deadPid, host: '127.0.0.1', port: deadPort, token: 'dead', startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );

    const staleProbe = await tryConnectExistingTerminalBrokerWithRetry(stateDir, { maxExistingConnectAttempts: 1 });
    assert.equal(staleProbe.status, 'stale');

    await assert.rejects(
      () => ensureTerminalWorkerBroker({ stateDir, spawnDetached: false, maxExistingConnectAttempts: 1 }),
      /No live terminal-worker broker found/,
    );
    assert.equal(fs.existsSync(descriptorFilePath), false);

    // Live-PID unreachable broker refuses to clobber descriptor (split-brain guard).
    fs.writeFileSync(
      descriptorFilePath,
      JSON.stringify({ version: '1', pid: process.pid, host: '127.0.0.1', port: deadPort, token: 'live', startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => ensureTerminalWorkerBroker({
        stateDir,
        maxExistingConnectAttempts: 2,
        existingBrokerRetryMs: [10],
      }),
      (err: unknown) => err instanceof TerminalBrokerLiveUnreachableError && err.code === TERMINAL_BROKER_LIVE_UNREACHABLE_CODE,
    );
  });

  it('spawns detached terminal-broker-cli via ensureTerminalWorkerBroker, re-adopts it, and shuts down with zero leaked processes', async () => {
    const stateDir = createTempDir('t125-cli-');
    const client1 = await ensureTerminalWorkerBroker({ stateDir, connectTimeoutMs: 5_000 });
    cleanups.push(() => client1.closeClientOnly());

    const descriptor = readTerminalBrokerDescriptor(stateDir);
    assert.ok(descriptor);
    assert.notEqual(descriptor.pid, process.pid);
    assert.equal(isTerminalBrokerPidAlive(descriptor.pid), true);

    if (process.platform !== 'win32') {
      const paths = resolveTerminalBrokerPaths(stateDir);
      assert.equal(fs.statSync(paths.descriptorFilePath).mode & 0o777, 0o600);
    }

    // Second ensure adopts the exact same running broker PID.
    const client2 = await ensureTerminalWorkerBroker({ stateDir, connectTimeoutMs: 5_000 });
    cleanups.push(() => client2.closeClientOnly());
    const ping2 = await client2.ping();
    assert.equal(ping2.pid, descriptor.pid);

    await client1.closeClientOnly();
    await client2.shutdownBroker({ killSessions: true });

    await waitFor(() => !isTerminalBrokerPidAlive(descriptor.pid), 3_000);
    assert.equal(readTerminalBrokerDescriptor(stateDir), undefined);
  });
});
