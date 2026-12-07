/**
 * Purpose: Deterministic unit tests for Track T13B Broker split-brain prevention and startup lock guards.
 * Context: Verifies isPidAlive, live-PID retry without clobbering broker.json, BROKER_LIVE_UNREACHABLE error, stale cleanup, and spawn lock serialization.
 * Exports/Usage: Executed via `node --test tests/broker-split-brain-guard.test.ts` or `npm --prefix packages/agent-bridge run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:net, node:child_process) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, it } from 'node:test';
import {
  BROKER_LIVE_UNREACHABLE_CODE,
  BrokerLiveUnreachableError,
  ensureSessionRunnerBroker,
  isPidAlive,
  readBrokerDiscoveryRecord,
  resolveBrokerPaths,
  type BrokerDiscoveryRecord,
  type SessionRunnerBrokerClient,
} from '../src/index.ts';
import { writeNdjsonFrame } from '../src/broker/protocol.ts';
import { safeShutdownBrokerClients, terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (taskExists(fn)) await fn();
  }
});

function taskExists(fn: (() => Promise<void> | void) | undefined): fn is () => Promise<void> | void {
  return typeof fn === 'function';
}

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function startFakeBrokerServer(
  port: number,
  token: string,
  options: { dropFirstConnections?: number; pid?: number } = {},
): Promise<{ close: () => Promise<void>; getAuthCount: () => number }> {
  let remainingDrops = options.dropFirstConnections ?? 0;
  let authCount = 0;
  const pid = options.pid ?? process.pid;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (remainingDrops > 0) {
      remainingDrops -= 1;
      socket.destroy();
      return;
    }
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const req = JSON.parse(trimmed) as { id: string; method: string; params?: { token?: string } };
      if (req.method === 'auth') {
        authCount += 1;
        const ok = req.params?.token === token;
        writeNdjsonFrame(socket, { kind: 'res', id: req.id, ok, ...(ok ? { result: { ok: true } } : { error: 'bad token' }) });
        return;
      }
      if (req.method === 'broker.ping') {
        writeNdjsonFrame(socket, {
          kind: 'res',
          id: req.id,
          ok: true,
          result: { ok: true, pid, startedAt: new Date().toISOString(), sessionCount: 0, version: '1' },
        });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        getAuthCount: () => authCount,
        close: async () => {
          for (const s of sockets) s.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

function writeNeverSpawnCli(dir: string, markerFile: string): string {
  const cliPath = path.join(dir, 'never-spawn-cli.mjs');
  fs.writeFileSync(
    cliPath,
    `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(markerFile)}, 'spawned\\n'); process.exit(1);\n`,
    'utf8',
  );
  return cliPath;
}

function writeCountingStubBrokerCli(dir: string, countFile: string, delayMs = 0): string {
  const cliPath = path.join(dir, 'stub-broker-cli.mjs');
  const script = [
    "import fs from 'node:fs';",
    "import net from 'node:net';",
    "import path from 'node:path';",
    "import { createInterface } from 'node:readline';",
    `const countFile = ${JSON.stringify(countFile)};`,
    `const delayMs = ${delayMs};`,
    "const stateDir = process.argv[process.argv.indexOf('--state-dir') + 1];",
    "fs.mkdirSync(stateDir, { recursive: true });",
    "const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8').trim()) : 0;",
    "fs.writeFileSync(countFile, String(prev + 1), 'utf8');",
    "const token = 'stub-token';",
    'const sockets = new Set();',
    'const server = net.createServer((socket) => {',
    '  sockets.add(socket);',
    "  socket.once('close', () => sockets.delete(socket));",
    '  const rl = createInterface({ input: socket, crlfDelay: Infinity });',
    "  rl.on('line', (line) => {",
    '    const trimmed = line.trim();',
    '    if (!trimmed) return;',
    '    const req = JSON.parse(trimmed);',
    "    if (req.method === 'auth') {",
    "      socket.write(JSON.stringify({ kind: 'res', id: req.id, ok: req.params?.token === token, result: { ok: true } }) + '\\n');",
    "    } else if (req.method === 'broker.ping') {",
    "      socket.write(JSON.stringify({ kind: 'res', id: req.id, ok: true, result: { ok: true, pid: process.pid, startedAt: new Date().toISOString(), sessionCount: 0, version: '1' } }) + '\\n');",
    "    } else if (req.method === 'broker.shutdown') {",
    "      socket.write(JSON.stringify({ kind: 'res', id: req.id, ok: true, result: { ok: true } }) + '\\n');",
    '      for (const s of sockets) s.destroy();',
    '      server.close(() => process.exit(0));',
    '    }',
    '  });',
    '});',
    'setTimeout(() => {',
    "  server.listen(0, '127.0.0.1', () => {",
    '    const addr = server.address();',
    "    const rec = { pid: process.pid, host: '127.0.0.1', port: addr.port, token, startedAt: new Date().toISOString(), version: '1' };",
    "    fs.writeFileSync(path.join(stateDir, 'broker.json'), JSON.stringify(rec), 'utf8');",
    '  });',
    '}, delayMs);',
  ].join('\n');
  fs.writeFileSync(cliPath, script, 'utf8');
  return cliPath;
}

describe('Track T13B Broker split-brain guard and startup lock', () => {
  it('isPidAlive distinguishes live, dead, and invalid PIDs', async () => {
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(0), false);
    assert.equal(isPidAlive(-42), false);
    assert.equal(isPidAlive(Number.NaN), false);
    assert.equal(isPidAlive(12.5), false);
    const deadPid = await getExitedChildPid();
    assert.equal(isPidAlive(deadPid), false);
  });

  it('cleans up stale broker.json with dead PID and spawns replacement cleanly', async () => {
    const dir = createTempDir('t13b-stale-');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const deadPid = await getExitedChildPid();
    const { discoveryFilePath, socketPath } = resolveBrokerPaths(stateDir);
    const staleRecord: BrokerDiscoveryRecord = {
      pid: deadPid,
      host: '127.0.0.1',
      port: await reserveFreeLoopbackPort(),
      token: 'stale-token',
      startedAt: new Date().toISOString(),
      version: '1',
      ...(socketPath ? { socketPath } : {}),
    };
    fs.writeFileSync(discoveryFilePath, JSON.stringify(staleRecord), 'utf8');
    if (socketPath) fs.writeFileSync(socketPath, '', 'utf8');

    await assert.rejects(
      ensureSessionRunnerBroker({ stateDir, spawnDetached: false }),
      /No live SessionRunnerBroker found/,
    );
    assert.equal(fs.existsSync(discoveryFilePath), false);
    if (socketPath) assert.equal(fs.existsSync(socketPath), false);

    // Re-seed dead-PID broker.json and verify detached spawn replaces it with a live broker.
    fs.writeFileSync(discoveryFilePath, JSON.stringify(staleRecord), 'utf8');
    const countFile = path.join(dir, 'spawn-count.txt');
    const stubCli = writeCountingStubBrokerCli(dir, countFile);
    let client: SessionRunnerBrokerClient | undefined;
    try {
      client = await ensureSessionRunnerBroker({ stateDir, brokerCliPath: stubCli, connectTimeoutMs: 3_000 });
      const ping = await client.ping();
      assert.notEqual(ping.pid, deadPid);
      assert.equal(isPidAlive(ping.pid), true);
      assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1');
      const refreshed = readBrokerDiscoveryRecord(stateDir);
      assert.equal(refreshed?.pid, ping.pid);
    } finally {
      await safeShutdownBrokerClients([client]);
      terminateBrokerFromStateDir(stateDir);
    }
  });

  it('retries transiently unavailable live broker socket and reconnects without clobbering broker.json or spawning duplicate', async () => {
    const dir = createTempDir('t13b-retry-');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const port = await reserveFreeLoopbackPort();
    const token = 'live-transient-token';
    const { discoveryFilePath } = resolveBrokerPaths(stateDir);
    const record: BrokerDiscoveryRecord = {
      pid: process.pid,
      host: '127.0.0.1',
      port,
      token,
      startedAt: new Date().toISOString(),
      version: '1',
    };
    fs.writeFileSync(discoveryFilePath, JSON.stringify(record), 'utf8');

    const markerFile = path.join(dir, 'spawn-marker.txt');
    const neverCli = writeNeverSpawnCli(dir, markerFile);
    let fakeBroker: Awaited<ReturnType<typeof startFakeBrokerServer>> | undefined;
    let client: SessionRunnerBrokerClient | undefined;
    try {
      fakeBroker = await startFakeBrokerServer(port, token, { dropFirstConnections: 2, pid: process.pid });
      client = await ensureSessionRunnerBroker({
        stateDir,
        brokerCliPath: neverCli,
        existingBrokerRetryMs: [20, 20, 20, 20],
        maxExistingConnectAttempts: 5,
      });

      const ping = await client.ping();
      assert.equal(ping.pid, process.pid);
      assert.equal(fakeBroker.getAuthCount(), 1);
      assert.equal(fs.existsSync(markerFile), false);
      assert.equal(readBrokerDiscoveryRecord(stateDir)?.token, token);
    } finally {
      await client?.closeClientOnly().catch(() => {});
      await fakeBroker?.close().catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    }
  });

  it('refuses to clobber broker.json or spawn second broker when live PID stays unreachable', async () => {
    const dir = createTempDir('t13b-unreachable-');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const port = await reserveFreeLoopbackPort();
    const token = 'keep-intact-token';
    const { discoveryFilePath, socketPath } = resolveBrokerPaths(stateDir);
    const record: BrokerDiscoveryRecord = {
      pid: process.pid,
      host: '127.0.0.1',
      port,
      token,
      startedAt: new Date().toISOString(),
      version: '1',
      ...(socketPath ? { socketPath } : {}),
    };
    fs.writeFileSync(discoveryFilePath, JSON.stringify(record), 'utf8');
    if (socketPath) fs.writeFileSync(socketPath, 'keep-sock', 'utf8');

    const markerFile = path.join(dir, 'spawn-marker.txt');
    const neverCli = writeNeverSpawnCli(dir, markerFile);

    let caught: unknown;
    try {
      await ensureSessionRunnerBroker({
        stateDir,
        brokerCliPath: neverCli,
        existingBrokerRetryMs: [15, 15],
        maxExistingConnectAttempts: 3,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof BrokerLiveUnreachableError);
    assert.equal((caught as { code?: string }).code, BROKER_LIVE_UNREACHABLE_CODE);
    assert.match((caught as Error).message, /temporarily unreachable; refusing to clobber active sessions/);
    assert.equal(fs.existsSync(discoveryFilePath), true);
    assert.equal(readBrokerDiscoveryRecord(stateDir)?.token, token);
    if (socketPath) assert.equal(fs.existsSync(socketPath), true);
    assert.equal(fs.existsSync(markerFile), false);
  });

  it('serializes concurrent ensureSessionRunnerBroker calls via startup lock and clears stale dead-PID lock', async () => {
    const dir = createTempDir('t13b-lock-');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const deadPid = await getExitedChildPid();
    const lockPath = path.join(stateDir, 'broker.spawn.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, createdAt: Date.now() }), 'utf8');

    const countFile = path.join(dir, 'spawn-count.txt');
    const stubCli = writeCountingStubBrokerCli(dir, countFile, 100);
    const clients: SessionRunnerBrokerClient[] = [];
    try {
      const settled = await Promise.allSettled([
        ensureSessionRunnerBroker({ stateDir, brokerCliPath: stubCli, connectTimeoutMs: 4_000 }),
        ensureSessionRunnerBroker({ stateDir, brokerCliPath: stubCli, connectTimeoutMs: 4_000 }),
        ensureSessionRunnerBroker({ stateDir, brokerCliPath: stubCli, connectTimeoutMs: 4_000 }),
      ]);
      for (const entry of settled) {
        if (entry.status === 'fulfilled') clients.push(entry.value);
      }
      const rejected = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
      if (rejected) throw rejected.reason;

      const pings = await Promise.all(clients.map((c) => c.ping()));
      assert.equal(new Set(pings.map((p) => p.pid)).size, 1);
      assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1');
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await safeShutdownBrokerClients(clients);
      terminateBrokerFromStateDir(stateDir);
    }
  });

  it('clears stale startup lock held by a live PID when older than 15 seconds', async () => {
    const dir = createTempDir('t13b-lock-age-');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, 'broker.spawn.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 20_000 }), 'utf8');

    const countFile = path.join(dir, 'spawn-count.txt');
    const stubCli = writeCountingStubBrokerCli(dir, countFile);
    let client: SessionRunnerBrokerClient | undefined;
    try {
      client = await ensureSessionRunnerBroker({ stateDir, brokerCliPath: stubCli, connectTimeoutMs: 3_000 });
      const ping = await client.ping();
      assert.equal(isPidAlive(ping.pid), true);
      assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1');
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await safeShutdownBrokerClients([client]);
      terminateBrokerFromStateDir(stateDir);
    }
  });
});
