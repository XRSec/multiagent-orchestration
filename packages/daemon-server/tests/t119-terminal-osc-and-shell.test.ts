/**
 * Purpose: Unit & integration tests for Track T119 backend OSC 7/9;4 streaming parser, PtyManager/WS forwarding, and Windows pwsh detection.
 * Context: Uses DI FakePty & in-process daemon HTTP/WS server; zero OS shells spawned and D7-clean paths only.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t119-terminal-osc-and-shell.test.ts`.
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
} from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  MAX_OSC_BUFFER_BYTES,
  OscStreamParser,
  decodeOsc7CwdUri,
  parseOsc94Progress,
} from '../src/terminal/osc-parser.ts';
import { PtyManager, type PtyInstance, type PtySpawnFn, type PtySpawnOptions } from '../src/terminal/pty-manager.ts';
import { resolveAvailableShells } from '../src/terminal/shell-resolver.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface FakePtyHandle extends PtyInstance {
  emitData(text: string): void;
  emitExit(exitCode: number, signal?: number): void;
}

function createFakePtyFactory(): { spawn: PtySpawnFn; handles: FakePtyHandle[] } {
  let nextPid = 51000;
  const handles: FakePtyHandle[] = [];
  const spawn: PtySpawnFn = (file, _args, spawnOptions: PtySpawnOptions) => {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(ev: { exitCode: number; signal?: number }) => void>();
    let cols = spawnOptions.cols;
    let rows = spawnOptions.rows;
    const handle: FakePtyHandle = {
      pid: nextPid++,
      get cols() { return cols; },
      get rows() { return rows; },
      process: path.basename(file),
      onData(cb) { dataListeners.add(cb); return { dispose: () => dataListeners.delete(cb) }; },
      onExit(cb) { exitListeners.add(cb); return { dispose: () => exitListeners.delete(cb) }; },
      write() {},
      resize(c, r) { cols = c; rows = r; },
      kill() {},
      emitData(text) { for (const cb of dataListeners) cb(text); },
      emitExit(exitCode, signal) { for (const cb of exitListeners) cb({ exitCode, signal }); },
    };
    handles.push(handle);
    return handle;
  };
  return { spawn, handles };
}

function createMockFacade(stateDir: string, conv: ConversationRecord): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true as const, keepDaemonAlive: true, daemonPid: process.pid, activeSessions: 0,
      latestSeq: 1, partnerCount: 0, stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process' as const, pid: null, url: null, activeSessions: 0 },
    }),
    getSettings: () => ({ defaultHarness: 'claude-code' as const, remoteAccess: DEFAULT_REMOTE_ACCESS_SETTINGS }),
    getConversation: (id: string) => (id === conv.id ? conv : undefined),
    listConversations: () => [conv],
    listPartners: () => [],
    subscribeStream: () => () => {},
  } as unknown as DaemonServiceFacade;
}

function httpPostJson(port: number, reqPath: string, body: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: reqPath,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function connectWsControlCollector(url: string): Promise<{
  ws: WebSocket;
  controls: Array<Record<string, unknown>>;
  waitForControl: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const controls: Array<Record<string, unknown>> = [];
    const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void }> = [];
    const ws = new WebSocket(url);
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse((Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)).toString('utf8')) as Record<string, unknown>;
      controls.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) {
          const [w] = waiters.splice(i, 1);
          w.res(msg);
        }
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        controls,
        waitForControl: (pred, timeoutMs = 4_000) => {
          const hit = controls.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const entry = { pred, res: (m: Record<string, unknown>) => { clearTimeout(t); res(m); } };
            const t = setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`Timed out waiting for control frame after ${timeoutMs}ms`));
            }, timeoutMs);
            t.unref();
            waiters.push(entry);
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

describe('Track T119 Backend: OSC 7 / OSC 9;4 Parser', () => {
  it('decodes OSC 7 POSIX, Windows, percent-encoded, and rejects malformed URIs', () => {
    assert.equal(decodeOsc7CwdUri('file://localhost/tmp/my%20repo/src'), '/tmp/my repo/src');
    assert.equal(decodeOsc7CwdUri('file:///var/log/app'), '/var/log/app');
    assert.equal(decodeOsc7CwdUri('file://WINHOST/C:/Projects/my%20app'), 'C:/Projects/my app');
    assert.equal(decodeOsc7CwdUri('file:///C%3A/work'), 'C:/work');
    assert.equal(decodeOsc7CwdUri('file:///C:'), 'C:/');
    assert.equal(decodeOsc7CwdUri('http://example.com/tmp'), null);
    assert.equal(decodeOsc7CwdUri('file:///bad%ZZpath'), null);
    assert.equal(decodeOsc7CwdUri('file:///bad%00null'), null);
  });

  it('parses OSC 9;4 all 5 states and clamps/rejects malformed bounds', () => {
    assert.deepEqual(parseOsc94Progress('0'), { state: 'hidden', progress: null });
    assert.deepEqual(parseOsc94Progress('1;42'), { state: 'normal', progress: 42 });
    assert.deepEqual(parseOsc94Progress('1;150'), { state: 'normal', progress: 100 });
    assert.deepEqual(parseOsc94Progress('1;-12'), { state: 'normal', progress: 0 });
    assert.deepEqual(parseOsc94Progress('2;75'), { state: 'error', progress: 75 });
    assert.deepEqual(parseOsc94Progress('2'), { state: 'error', progress: null });
    assert.deepEqual(parseOsc94Progress('3'), { state: 'indeterminate', progress: null });
    assert.deepEqual(parseOsc94Progress('4;60'), { state: 'paused', progress: 60 });
    assert.equal(parseOsc94Progress('5;50'), null);
    assert.equal(parseOsc94Progress('1;abc'), null);
    assert.equal(parseOsc94Progress(''), null);
  });

  it('handles cross-chunk splits (including ESC+backslash ST) and bounded 4096-byte overflow guard', () => {
    const parser = new OscStreamParser();
    assert.deepEqual(parser.feed('\x1b]7;file://host/repo/'), []);
    assert.deepEqual(parser.feed('sub%20dir\x1b'), []);
    assert.deepEqual(parser.feed('\\normal output\x1b]9;4;1;'), [{ type: 'cwd', cwd: '/repo/sub dir' }]);
    assert.deepEqual(parser.feed('85\x07'), [{ type: 'progress', progress: { state: 'normal', progress: 85 } }]);

    // Malformed OSC exceeding MAX_OSC_BUFFER_BYTES must be dropped without leaking memory, and recovery works.
    const huge = `\x1b]7;file:///tmp/${'a'.repeat(MAX_OSC_BUFFER_BYTES + 200)}\x07\x1b]2;Recovered Title\x07`;
    assert.deepEqual(parser.feed(huge), [{ type: 'title', title: 'Recovered Title' }]);
  });
});

describe('Track T119 Backend: Windows pwsh Detection Polish (Orca #65438)', () => {
  it('ranks PowerShell 7 (pwsh) with exact label ahead of legacy Windows PowerShell 5.1', () => {
    const win = resolveAvailableShells({
      platform: 'win32',
      env: {
        ProgramFiles: 'D:\\Programs',
        PATH: '"D:\\Tools\\bin";C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      },
      existsSync: (p) => [
        'D:\\Programs\\PowerShell\\7\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'C:\\Windows\\System32\\cmd.exe',
      ].includes(p),
    });

    assert.equal(win.defaultShellId, 'pwsh');
    assert.equal(win.shells[0].id, 'pwsh');
    assert.equal(win.shells[0].name, 'PowerShell 7 (pwsh)');
    assert.equal(win.shells[0].command, 'D:\\Programs\\PowerShell\\7\\pwsh.exe');
    assert.equal(win.shells[0].isDefault, true);
    assert.equal(win.shells[1].id, 'powershell');
    assert.equal(win.shells[1].name, 'Windows PowerShell');
    assert.equal(win.shells[1].isDefault, false);

    // Falls back to Windows PowerShell when pwsh is absent.
    const legacyOnly = resolveAvailableShells({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
      existsSync: (p) => [
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'C:\\Windows\\System32\\cmd.exe',
      ].includes(p),
    });
    assert.equal(legacyOnly.defaultShellId, 'powershell');
  });
});

describe('Track T119 Backend: PtyManager & WS Gateway OSC Forwarding', () => {
  it('updates liveCwd/progress on session metadata, forwards WS control frames, and includes state in ready', async () => {
    const workDir = makeTempDir('t119-work-');
    const stateDir = makeTempDir('t119-state-');
    const conv: ConversationRecord = {
      id: 'conv-t119', kind: 'group', replyMode: 'mentioned', title: 'T119',
      cwd: workDir, keepAlive: true, dedicatedPartnerId: null, members: [],
      archivedAt: null, trashedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const fake = createFakePtyFactory();
    const manager = new PtyManager({ facade: createMockFacade(stateDir, conv), stateDir, ptySpawn: fake.spawn });
    const server = createDaemonHttpServer(createMockFacade(stateDir, conv), {
      host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false, terminalManager: manager,
    });
    const addr = await server.start();

    try {
      const created = await httpPostJson(addr.port, '/api/terminals', { conversationId: 'conv-t119' });
      const termId = (created.data as { id: string }).id;
      const client1 = await connectWsControlCollector(`ws://127.0.0.1:${addr.port}/api/terminals/${termId}/ws`);
      await client1.waitForControl((m) => m.type === 'ready');

      // Split OSC 7 and OSC 9;4 across chunks
      fake.handles[0].emitData('\x1b]7;file://localhost/tmp/live-');
      fake.handles[0].emitData('cwd\x07\x1b]9;4;1;65\x1b\\');

      const cwdFrame = await client1.waitForControl((m) => m.type === 'cwd');
      assert.equal(cwdFrame.cwd, '/tmp/live-cwd');
      const progFrame = await client1.waitForControl((m) => m.type === 'progress');
      assert.deepEqual(progFrame.progress, { state: 'normal', progress: 65 });

      const info = manager.getSession(termId);
      assert.equal(info?.liveCwd, '/tmp/live-cwd');
      assert.deepEqual(info?.progress, { state: 'normal', progress: 65 });

      // Reconnecting client receives latest liveCwd and progress inside ready message
      const client2 = await connectWsControlCollector(`ws://127.0.0.1:${addr.port}/api/terminals/${termId}/ws`);
      const ready2 = await client2.waitForControl((m) => m.type === 'ready');
      assert.equal(ready2.liveCwd, '/tmp/live-cwd');
      assert.deepEqual(ready2.progress, { state: 'normal', progress: 65 });

      client1.ws.close();
      client2.ws.close();
    } finally {
      await server.stop();
    }
  });
});
