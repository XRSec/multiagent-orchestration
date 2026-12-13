/**
 * Purpose: Comprehensive unit and integration tests for Track T101-Impl backend PTY engine, REST routes, and WS gateway.
 * Context: Uses DI fake PtySpawnFn (zero real OS shells) to verify shell probing, coalescer/replay, security, I/O, and cleanup.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t101-terminal-backend.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, ws.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  type ConversationRecord,
  type DaemonServiceFacade,
  type DaemonStreamEnvelope,
  type RemoteAccessSettings,
} from '../src/contracts.ts';
import {
  MAX_INPUT_CHUNK_BYTES,
  MAX_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_CONVERSATION,
  TERMINAL_BINARY_FRAME_DATA,
  TERMINAL_BINARY_FRAME_REPLAY,
  TERMINAL_WS_TICKET_TTL_MS,
} from '../src/contracts-terminal.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { TerminalOutputCoalescer, TerminalReplayBuffer } from '../src/terminal/output-coalescer.ts';
import { PtyManager, type PtyInstance, type PtySpawnFn, type PtySpawnOptions } from '../src/terminal/pty-manager.ts';
import { buildSanitizedTerminalEnv, resolveAvailableShells } from '../src/terminal/shell-resolver.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakePtyHandle extends PtyInstance {
  readonly file: string;
  readonly args: string[];
  readonly spawnOptions: PtySpawnOptions;
  readonly written: Buffer[];
  readonly resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  emitData(text: string): void;
  emitExit(exitCode: number, signal?: number): void;
}

function createFakePtyFactory(): { spawn: PtySpawnFn; handles: FakePtyHandle[] } {
  let nextPid = 41000;
  const handles: FakePtyHandle[] = [];
  const spawn: PtySpawnFn = (file, args, spawnOptions) => {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(ev: { exitCode: number; signal?: number }) => void>();
    let cols = spawnOptions.cols;
    let rows = spawnOptions.rows;
    const handle: FakePtyHandle = {
      pid: nextPid++,
      get cols() { return cols; },
      get rows() { return rows; },
      process: path.basename(file),
      file,
      args: [...args],
      spawnOptions,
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
  return { spawn, handles };
}

function createMockFacade(options: {
  stateDir: string;
  conversations?: Map<string, ConversationRecord>;
  remoteAccess?: RemoteAccessSettings;
}) {
  const conversations = options.conversations ?? new Map<string, ConversationRecord>();
  const streamListeners = new Set<(env: DaemonStreamEnvelope) => void>();
  let seq = 1;
  let remoteAccess = options.remoteAccess ?? DEFAULT_REMOTE_ACCESS_SETTINGS;

  const facade = {
    getHealth: () => ({
      ok: true as const,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: seq,
      partnerCount: 0,
      stateDir: options.stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process' as const, pid: null, url: null, activeSessions: 0 },
    }),
    getSettings: () => ({
      defaultHarness: 'claude-code' as const,
      remoteAccess,
    }),
    getConversation: (id: string) => conversations.get(id),
    listConversations: () => [...conversations.values()],
    listPartners: () => [],
    subscribeStream: (listener: (env: DaemonStreamEnvelope) => void) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
  } as unknown as DaemonServiceFacade;

  return {
    facade,
    setRemoteAccess(next: RemoteAccessSettings) { remoteAccess = next; },
    emitStream(payload: DaemonStreamEnvelope['payload']) {
      const env: DaemonStreamEnvelope = { seq: seq++, timestamp: new Date().toISOString(), payload };
      for (const listener of streamListeners) listener(env);
    },
  };
}

function makeConversation(id: string, cwd: string, extraDirs?: string[]): ConversationRecord {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'group',
    replyMode: 'mentioned',
    title: 'Test Conv',
    cwd,
    keepAlive: true,
    dedicatedPartnerId: null,
    members: [],
    archivedAt: null,
    trashedAt: null,
    meta: extraDirs ? { extraDirs } : undefined,
    createdAt: now,
    updatedAt: now,
  };
}

function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function attemptWsExpectRejection(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WebSocket upgrade rejection, but connection opened.'));
    });
    ws.once('error', () => { /* handled via unexpected-response */ });
  });
}

function connectWs(url: string, headers?: Record<string, string>): Promise<{
  ws: WebSocket;
  nextFrame: (timeoutMs?: number) => Promise<{ isBinary: boolean; data: Buffer }>;
}> {
  return new Promise((resolve, reject) => {
    const queue: Array<{ isBinary: boolean; data: Buffer }> = [];
    const waiters: Array<{ resolve: (item: { isBinary: boolean; data: Buffer }) => void; reject: (err: Error) => void }> = [];
    const ws = new WebSocket(url, { headers });
    ws.on('message', (raw, isBinary) => {
      const data = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      const item = { isBinary, data };
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(item);
      else queue.push(item);
    });
    ws.once('close', () => {
      while (waiters.length > 0) waiters.shift()?.reject(new Error('WebSocket closed before next frame arrived'));
    });
    ws.once('open', () => {
      resolve({
        ws,
        nextFrame: (timeoutMs = 5_000) => {
          const existing = queue.shift();
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const entry = {
              resolve: (item: { isBinary: boolean; data: Buffer }) => { clearTimeout(timer); res(item); },
              reject: (err: Error) => { clearTimeout(timer); rej(err); },
            };
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket frame`));
            }, timeoutMs);
            timer.unref();
            waiters.push(entry);
          });
        },
      });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`Unexpected HTTP ${res.statusCode} on WS upgrade`));
    });
    ws.once('error', reject);
  });
}

describe('Track T101-Impl Backend: Shell Resolver & Coalescer/Replay', () => {
  it('resolves cross-platform shells with fish query-term suppression and Git Bash login args', () => {
    const posix = resolveAvailableShells({
      platform: 'darwin',
      env: { SHELL: '/opt/homebrew/bin/fish', PATH: '/usr/bin:/bin' },
      existsSync: (p) => ['/opt/homebrew/bin/fish', '/bin/zsh', '/bin/sh'].includes(p),
    });
    assert.equal(posix.defaultShellId, 'fish');
    assert.deepEqual(posix.shells[0].args, ['-C', 'set -g fish_features no-query-term']);
    assert.equal(posix.shells.some((s) => s.id === 'zsh'), true);

    const win = resolveAvailableShells({
      platform: 'win32',
      env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PATH: '' },
      existsSync: (p) => [
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        'C:\\Windows\\System32\\cmd.exe',
        'C:\\Program Files\\Git\\bin\\bash.exe',
      ].includes(p),
    });
    assert.equal(win.defaultShellId, 'pwsh');
    const gitBash = win.shells.find((s) => s.id === 'git-bash');
    assert.ok(gitBash);
    assert.deepEqual(gitBash.args, ['--login', '-i']);
  });

  it('strips blocked env vars and sets TERM, COLORTERM, and macOS LC_CTYPE=UTF-8', () => {
    const env = buildSanitizedTerminalEnv({
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        TERMINFO: '/bad',
        TERMINFO_DIRS: '/bad2',
        TERM_PROGRAM: 'vscode',
        TERM_PROGRAM_VERSION: '1.0',
        ITERM_SESSION_ID: 'abc',
        ITERM_PROFILE: 'Default',
        VSCODE_IPC_HOOK: '/tmp/vsc',
        ELECTRON_RUN_AS_NODE: '1',
        GIT_ASKPASS: '/usr/bin/askpass',
        TMUX: '/tmp/tmux',
        TMUX_PANE: '%1',
        STY: '123',
        ZELLIJ: '0',
        ZELLIJ_SESSION_NAME: 'main',
        PORT: '3000',
        LC_CTYPE: 'C',
      },
    });
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.COLORTERM, 'truecolor');
    assert.equal(env.LC_CTYPE, 'UTF-8');
    assert.equal(env.PATH, '/usr/bin');
    for (const stripped of ['TERMINFO', 'TERM_PROGRAM', 'VSCODE_IPC_HOOK', 'ELECTRON_RUN_AS_NODE', 'GIT_ASKPASS', 'TMUX', 'ZELLIJ', 'PORT']) {
      assert.equal(env[stripped], undefined);
    }
  });

  it('coalesces output with 5ms leading+trailing edge and truncates replay buffer on UTF-8 boundaries', async () => {
    const flushed: string[] = [];
    const coalescer = new TerminalOutputCoalescer({
      coalesceMs: 10,
      maxPendingBytes: 32,
      onFlush: (chunk) => flushed.push(chunk.toString('utf8')),
    });
    coalescer.push('A');
    assert.deepEqual(flushed, ['A']); // Leading edge flushes synchronously.
    coalescer.push('B');
    coalescer.push('C');
    assert.deepEqual(flushed, ['A']); // Coalesced within window.
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(flushed, ['A', 'BC']);
    coalescer.push('X'.repeat(32)); // Hits maxPendingBytes -> immediate flush.
    assert.equal(flushed.length, 3);
    coalescer.dispose();

    const replay = new TerminalReplayBuffer(8);
    // '你'(3B) '好'(3B) '世'(3B) '界'(3B) = 12 bytes -> trimming to <= 8 bytes must drop '你' + '好' cleanly -> '世界' (6 bytes)
    replay.append('你好世界');
    const snap = replay.snapshot();
    assert.ok(snap.byteLength <= 8);
    assert.equal(snap.toString('utf8'), '世界');
    assert.equal(Buffer.from(snap.toString('utf8'), 'utf8').equals(snap), true);
  });
});

describe('Track T101-Impl Backend: PtyManager Lifecycle, Validation, Caps & T80 Safe-RM', () => {
  it('validates cwd (null byte, non-dir, outside roots, default extraDirs[0]), T80 safe-rm PATH, and ConPTY CSI 22 J', async () => {
    const rootDir = makeTempDir('t101-conv-');
    const primaryDir = path.join(rootDir, 'primary');
    const extraDir = path.join(rootDir, 'extra-repo');
    const outsideDir = makeTempDir('t101-outside-');
    const stateDir = makeTempDir('t101-state-');
    const filePath = path.join(primaryDir, 'not-a-dir.txt');
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(filePath, 'hi');

    const conv = makeConversation('conv-1', primaryDir, [extraDir]);
    const { facade } = createMockFacade({ stateDir, conversations: new Map([[conv.id, conv]]) });
    const fake = createFakePtyFactory();
    const manager = new PtyManager({ facade, stateDir, ptySpawn: fake.spawn, platform: 'win32' });

    await assert.rejects(() => manager.createSession({ conversationId: 'conv-1', cwd: `${primaryDir}\0bad` }), /null byte/i);
    await assert.rejects(() => manager.createSession({ conversationId: 'conv-1', cwd: filePath }), /not a directory/i);
    await assert.rejects(() => manager.createSession({ conversationId: 'conv-1', cwd: outsideDir }), /outside/i);

    const session = await manager.createSession({ conversationId: 'conv-1' });
    assert.equal(session.cwd, fs.realpathSync(extraDir));
    assert.equal(session.useSafeRmShim, true);
    const spawnEnv = fake.handles[0].spawnOptions.env;
    const pathKey = Object.keys(spawnEnv).find((k) => /^path$/i.test(k)) ?? 'PATH';
    assert.ok(spawnEnv[pathKey].startsWith(path.join(path.resolve(stateDir), 'runtime', 'cli-shims')));

    // ConPTY initial CSI 2 J -> CSI 22 J rewrite
    fake.handles[0].emitData('\x1b[2Jhello');
    assert.equal(manager.getReplayBuffer(session.id).toString('utf8'), '\x1b[22Jhello');

    // Opt-out safe-rm shim
    const s2 = await manager.createSession({ conversationId: 'conv-1', cwd: primaryDir, useSafeRmShim: false });
    assert.equal(s2.useSafeRmShim, false);
    manager.disposeAll();
  });

  it('enforces per-conversation (6), global (16), input size (64 KiB) caps and reaps exited sessions', async () => {
    const workDir = makeTempDir('t101-caps-');
    const convs = new Map<string, ConversationRecord>();
    for (let i = 0; i < 4; i += 1) convs.set(`c${i}`, makeConversation(`c${i}`, workDir));
    const { facade } = createMockFacade({ stateDir: workDir, conversations: convs });
    const fake = createFakePtyFactory();
    let nowMs = 10_000;
    const manager = new PtyManager({
      facade,
      ptySpawn: fake.spawn,
      exitedRetentionMs: 1_000,
      now: () => nowMs,
    });

    for (let i = 0; i < MAX_TERMINALS_PER_CONVERSATION; i += 1) {
      await manager.createSession({ conversationId: 'c0' });
    }
    await assert.rejects(() => manager.createSession({ conversationId: 'c0' }), /Per-conversation terminal limit/);

    for (let i = 0; i < 6; i += 1) await manager.createSession({ conversationId: 'c1' });
    for (let i = 0; i < 4; i += 1) await manager.createSession({ conversationId: 'c2' });
    assert.equal(manager.listSessions().length, MAX_TERMINALS_GLOBAL);
    await assert.rejects(() => manager.createSession({ conversationId: 'c3' }), /Global terminal limit/);

    const firstId = manager.listSessions('c0')[0].id;
    assert.throws(() => manager.write(firstId, Buffer.alloc(MAX_INPUT_CHUNK_BYTES + 1, 65)), /exceeds/i);

    fake.handles[0].emitExit(0);
    assert.equal(manager.getSession(firstId)?.status, 'exited');
    nowMs += 2_000;
    assert.equal(manager.reapExpiredExited(), 1);
    assert.equal(manager.getSession(firstId), undefined);
    manager.disposeAll();
  });
});

describe('Track T101-Impl Backend: REST Routes, Authenticated WS Gateway & Conversation Cleanup', () => {
  it('supports REST CRUD, WS upgrade Host/Origin/Auth + single-use wsTicket, binary I/O, backpressure resync, and trash cleanup', async () => {
    const workDir = makeTempDir('t101-http-work-');
    const stateDir = makeTempDir('t101-http-state-');
    const conv1 = makeConversation('conv-ws-1', workDir);
    const conv2 = makeConversation('conv-ws-2', workDir);
    const mock = createMockFacade({
      stateDir,
      conversations: new Map([[conv1.id, conv1], [conv2.id, conv2]]),
      remoteAccess: {
        ...DEFAULT_REMOTE_ACCESS_SETTINGS,
        password: 'secret-terminal-pass',
        allowedDomains: ['remote.example.com'],
      },
    });
    const fake = createFakePtyFactory();
    const server = createDaemonHttpServer(mock.facade, {
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webUiDistDir: false,
      terminalPtySpawn: fake.spawn,
      wsBackpressureBytes: 1024, // Low watermark to exercise server-side TCP backpressure deterministically.
    });
    const addr = await server.start();

    try {
      // 1. REST shells + create + list
      const shellsRes = await httpRequest({ port: addr.port, path: '/api/terminals/shells' });
      assert.equal(shellsRes.status, 200);
      assert.equal(shellsRes.json.ok, true);

      const createRes = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/terminals',
        body: { conversationId: 'conv-ws-1', cols: 100, rows: 30 },
      });
      assert.equal(createRes.status, 201);
      const created = createRes.json.data as { id: string; cols: number; rows: number };
      assert.equal(created.cols, 100);
      fake.handles[0].emitData('initial-replay');

      // 2. Security invariants on WS upgrade
      assert.equal(
        await attemptWsExpectRejection(`ws://127.0.0.1:${addr.port}/api/terminals/${created.id}/ws`, { Host: 'evil.attacker:9999' }),
        403,
      );
      assert.equal(
        await attemptWsExpectRejection(`ws://127.0.0.1:${addr.port}/api/terminals/${created.id}/ws`, { Origin: 'https://evil.attacker' }),
        403,
      );
      assert.equal(
        await attemptWsExpectRejection(`ws://127.0.0.1:${addr.port}/api/terminals/${created.id}/ws`, {
          Host: 'remote.example.com',
          'X-Forwarded-For': '203.0.113.42',
        }),
        401,
      );

      // 3. Mint single-use wsTicket over authenticated remote REST and verify single-use enforcement
      const ticketRes = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/terminals/ws-ticket',
        headers: {
          Host: 'remote.example.com',
          'X-Forwarded-For': '203.0.113.42',
          Authorization: 'Bearer secret-terminal-pass',
        },
      });
      assert.equal(ticketRes.status, 200);
      const ticketData = ticketRes.json.data as { ticket: string; ttlMs: number };
      assert.equal(ticketData.ttlMs, TERMINAL_WS_TICKET_TTL_MS);

      const remoteWsUrl = `ws://127.0.0.1:${addr.port}/api/terminals/${created.id}/ws?wsTicket=${encodeURIComponent(ticketData.ticket)}`;
      const remoteHeaders = {
        Host: 'remote.example.com',
        Origin: 'https://remote.example.com',
        'X-Forwarded-For': '203.0.113.42',
      };
      const conn = await connectWs(remoteWsUrl, remoteHeaders);

      // Single-use: replaying same wsTicket must fail with 401.
      assert.equal(await attemptWsExpectRejection(remoteWsUrl, remoteHeaders), 401);

      // 4. Verify ready + replay + binary I/O + resize + ping + exit
      const readyMsg = JSON.parse((await conn.nextFrame()).data.toString('utf8')) as { type: string; replayBytes: number };
      assert.equal(readyMsg.type, 'ready');
      assert.equal(readyMsg.replayBytes, Buffer.byteLength('initial-replay'));

      const replayFrame = await conn.nextFrame();
      assert.equal(replayFrame.isBinary, true);
      assert.equal(replayFrame.data[0], TERMINAL_BINARY_FRAME_REPLAY);
      assert.equal(replayFrame.data.subarray(1).toString('utf8'), 'initial-replay');

      conn.ws.send(Buffer.concat([Buffer.from([TERMINAL_BINARY_FRAME_DATA]), Buffer.from('ls -la\n', 'utf8')]), { binary: true });
      conn.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
      conn.ws.send(JSON.stringify({ type: 'ping', ts: 12345 }));

      const pongFrame = await conn.nextFrame();
      assert.deepEqual(JSON.parse(pongFrame.data.toString('utf8')), { type: 'pong', ts: 12345 });
      assert.equal(fake.handles[0].written.map((b) => b.toString('utf8')).join(''), 'ls -la\n');
      assert.deepEqual(fake.handles[0].resizes.at(-1), { cols: 120, rows: 40 });

      fake.handles[0].emitData('live-chunk');
      const liveFrame = await conn.nextFrame();
      assert.equal(liveFrame.data[0], TERMINAL_BINARY_FRAME_DATA);
      assert.equal(liveFrame.data.subarray(1).toString('utf8'), 'live-chunk');

      // 5. Backpressure overflow_resync test via real server-side TCP socket saturation
      const clientSocket = (conn.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
      clientSocket.pause();
      for (let i = 0; i < 96; i += 1) {
        fake.handles[0].emitData(`${String.fromCharCode(65 + (i % 26)).repeat(65 * 1024)}`);
      }
      fake.handles[0].emitData('during-backpressure');
      await new Promise((r) => setTimeout(r, 25));
      clientSocket.resume();

      let sawOverflowResync = false;
      let resyncReplayText = '';
      for (let i = 0; i < 120; i += 1) {
        const frame = await conn.nextFrame(5_000);
        if (!frame.isBinary) {
          const ctrl = JSON.parse(frame.data.toString('utf8')) as { type: string };
          if (ctrl.type === 'overflow_resync') sawOverflowResync = true;
        } else if (sawOverflowResync && frame.data[0] === TERMINAL_BINARY_FRAME_REPLAY) {
          resyncReplayText = frame.data.subarray(1).toString('utf8');
          break;
        }
      }
      assert.equal(sawOverflowResync, true);
      assert.ok(resyncReplayText.includes('during-backpressure'));

      // 6. Restart & Delete REST routes
      conn.ws.close();
      const restartRes = await httpRequest({ port: addr.port, method: 'POST', path: `/api/terminals/${created.id}/restart` });
      assert.equal(restartRes.status, 200);
      assert.equal(fake.handles[0].killed, true);
      assert.equal(fake.handles.length, 2);

      // 7. Conversation trash & delete automatic cleanup
      const c2Create = await httpRequest({ port: addr.port, method: 'POST', path: '/api/terminals', body: { conversationId: 'conv-ws-2' } });
      assert.equal(c2Create.status, 201);
      const c2Id = (c2Create.json.data as { id: string }).id;

      mock.emitStream({ type: 'conversation_upserted', conversation: { ...conv1, trashedAt: new Date().toISOString() } });
      assert.equal(fake.handles[1].killed, true);
      assert.deepEqual((await httpRequest({ port: addr.port, path: '/api/terminals?conversationId=conv-ws-1' })).json.data, []);

      mock.emitStream({ type: 'conversation_deleted', conversationId: 'conv-ws-2' });
      assert.equal(fake.handles[2].killed, true);

      const delMissing = await httpRequest({ port: addr.port, method: 'DELETE', path: `/api/terminals/${c2Id}` });
      assert.equal(delMissing.status, 404);
    } finally {
      await server.stop();
    }
  });
});
