/**
 * Purpose: Unit and structural verification tests for T55 Daemon & Broker supervisor controls.
 * Context: Validates desktopBridge IPC extensions, runtimeControlClient HTTP helpers, pure model helpers, and TSX wiring under Node >= 22.18.
 * Exports/Usage: Executed via `node --test tests/t55-runtime-controls-ui.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, node:fs, node:path.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BrokerRestartConflictError,
  requestRestartBroker,
  requestRestartDaemon,
  waitForDaemonHealthRecovery,
} from '../src/api/runtimeControlClient.ts';
import {
  RUNTIME_SUPERVISOR_COPY,
  formatRuntimePid,
  resolveBrokerPidDisplay,
  shouldConfirmBrokerRestart,
} from '../src/features/sidebar/runtimeProcessControlModel.ts';
import type { DaemonHealthSnapshot } from '../src/types/index.ts';
import {
  DEFAULT_DESKTOP_DAEMON_URL,
  getDesktopStatus,
  restartDesktopBroker,
  setKeepBrokerAlive,
  setKeepDaemonAlive,
  type DesktopBrokerRestartResult,
  type DesktopStatusSnapshot,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('T55 desktopBridge runtime supervisor IPC', () => {
  it('invokes Paseo lifecycle toggles and restart_broker via Tauri IPC', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const baseSnapshot: DesktopStatusSnapshot = {
      daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
      daemonStatus: 'running',
      managedByDesktop: true,
      keepDaemonAlive: true,
      keepBrokerAlive: true,
      workspaceRoot: '/workspace/mbot',
      platform: 'macos',
    };
    const brokerResult: DesktopBrokerRestartResult = {
      restarted: true,
      conflict: false,
      code: null,
      activeSessions: 0,
      previousPid: 4001,
      brokerPid: 4002,
      message: null,
    };

    const mockWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          if (command === 'restart_broker') return brokerResult as T;
          if (command === 'set_keep_daemon_alive') {
            return { ...baseSnapshot, keepDaemonAlive: Boolean(args?.enabled) } as T;
          }
          if (command === 'set_keep_broker_alive') {
            return { ...baseSnapshot, keepBrokerAlive: Boolean(args?.enabled) } as T;
          }
          return baseSnapshot as T;
        },
      },
    };

    const status = await getDesktopStatus(mockWin);
    assert.equal(status?.keepDaemonAlive, true);
    assert.equal(status?.keepBrokerAlive, true);

    assert.equal((await setKeepDaemonAlive(false, mockWin))?.keepDaemonAlive, false);
    assert.equal((await setKeepBrokerAlive(false, mockWin))?.keepBrokerAlive, false);

    const restartedBroker = await restartDesktopBroker(true, mockWin);
    assert.deepEqual(restartedBroker, brokerResult);

    assert.deepEqual(calls, [
      { command: 'get_desktop_status', args: undefined },
      { command: 'set_keep_daemon_alive', args: { enabled: false } },
      { command: 'set_keep_broker_alive', args: { enabled: false } },
      { command: 'restart_broker', args: { force: true } },
    ]);
  });
});

describe('T55 runtimeControlClient HTTP helpers', () => {
  it('requests daemon restart and parses 202 response envelope', async () => {
    const seen: Array<{ url: string; method?: string; body?: string; headers?: HeadersInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        headers: init?.headers,
      });
      return makeJsonResponse(202, {
        ok: true,
        data: { restarting: true, previousPid: 1122, brokerPreserved: true },
      });
    };

    const res = await requestRestartDaemon('http://127.0.0.1:4310/', mockFetch);
    assert.deepEqual(res, { restarting: true, previousPid: 1122, brokerPreserved: true });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:4310/api/runtime/restart-daemon');
    assert.equal(seen[0]?.method, 'POST');
    assert.equal(seen[0]?.body, '{}');
  });

  it('handles broker restart 200 success and 409 ACTIVE_SESSIONS_EXIST conflict', async () => {
    const mockSuccessFetch: typeof fetch = async (_input, init) => {
      assert.equal(init?.body, JSON.stringify({ force: true }));
      return makeJsonResponse(200, {
        ok: true,
        data: { restarted: true, previousPid: 2001, brokerPid: 2002, activeSessions: 0 },
      });
    };
    const okRes = await requestRestartBroker('', { force: true }, mockSuccessFetch);
    assert.deepEqual(okRes, { restarted: true, previousPid: 2001, brokerPid: 2002, activeSessions: 0 });

    const mockConflictFetch: typeof fetch = async (_input, init) => {
      assert.equal(init?.body, JSON.stringify({ force: false }));
      return makeJsonResponse(409, {
        ok: false,
        error: {
          code: 'ACTIVE_SESSIONS_EXIST',
          message: 'Active sessions prevent safe broker restart',
          activeSessions: 3,
        },
      });
    };

    await assert.rejects(
      () => requestRestartBroker('http://127.0.0.1:4310', { force: false }, mockConflictFetch),
      (err: unknown) => {
        assert.ok(err instanceof BrokerRestartConflictError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'ACTIVE_SESSIONS_EXIST');
        assert.equal(err.activeSessions, 3);
        return true;
      },
    );
  });

  it('polls waitForDaemonHealthRecovery until a new daemonPid responds', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return makeJsonResponse(200, {
          ok: true,
          data: { ok: true, keepDaemonAlive: true, daemonPid: 5001, activeSessions: 0, latestSeq: 10, partnerCount: 2 },
        });
      }
      if (calls === 2) {
        throw new Error('ECONNREFUSED');
      }
      return makeJsonResponse(200, {
        ok: true,
        data: {
          ok: true,
          keepDaemonAlive: true,
          daemonPid: 5099,
          activeSessions: 0,
          latestSeq: 12,
          partnerCount: 2,
          broker: { enabled: true, healthy: true, status: 'running', pid: 6001, url: null, activeSessions: 0 },
        },
      });
    };

    const recovered = await waitForDaemonHealthRecovery('http://127.0.0.1:4310', {
      previousPid: 5001,
      maxAttempts: 5,
      intervalMs: 0,
      fetchImpl: mockFetch,
    });
    assert.equal(calls, 3);
    assert.equal(recovered?.daemonPid, 5099);
    assert.equal(recovered?.broker?.pid, 6001);
  });

  it('aborts hung health probes via probeTimeoutMs and still recovers on the next attempt', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
      }
      return makeJsonResponse(200, {
        ok: true,
        data: { ok: true, keepDaemonAlive: true, daemonPid: 6100, activeSessions: 0, latestSeq: 15, partnerCount: 2 },
      });
    };

    const start = Date.now();
    const recovered = await waitForDaemonHealthRecovery('http://127.0.0.1:4310', {
      previousPid: 6000,
      maxAttempts: 3,
      intervalMs: 0,
      initialDelayMs: 0,
      probeTimeoutMs: 30,
      fetchImpl: mockFetch,
    });
    assert.equal(calls, 2);
    assert.equal(recovered?.daemonPid, 6100);
    assert.ok(Date.now() - start < 1_000);
  });
});

describe('T55 runtimeProcessControlModel & structural UI assertions', () => {
  it('evaluates confirmation guard, PID formatting, and copy constants', () => {
    assert.equal(shouldConfirmBrokerRestart(undefined), false);
    assert.equal(shouldConfirmBrokerRestart(null), false);
    assert.equal(shouldConfirmBrokerRestart(0), false);
    assert.equal(shouldConfirmBrokerRestart(-1), false);
    assert.equal(shouldConfirmBrokerRestart(2), true);

    assert.equal(formatRuntimePid(undefined), '—');
    assert.equal(formatRuntimePid(null), '—');
    assert.equal(formatRuntimePid(0), '—');
    assert.equal(formatRuntimePid(43101), '43101');

    const runningHealth: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 8100,
      activeSessions: 1,
      latestSeq: 99,
      partnerCount: 4,
      broker: { enabled: true, healthy: true, status: 'running', pid: 8200, url: 'http://127.0.0.1:4311', activeSessions: 1 },
    };
    const inProcessHealth: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 8100,
      activeSessions: 0,
      latestSeq: 99,
      partnerCount: 4,
      broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 },
    };

    assert.equal(resolveBrokerPidDisplay(null), '—');
    assert.equal(resolveBrokerPidDisplay(runningHealth), '8200');
    assert.equal(resolveBrokerPidDisplay(inProcessHealth), 'In-process');

    assert.ok(RUNTIME_SUPERVISOR_COPY.alwaysAliveBanner.includes('⌘Q'));
    assert.equal(RUNTIME_SUPERVISOR_COPY.restartDaemonBtn, '重启 Daemon 网关（无感）');
    assert.equal(RUNTIME_SUPERVISOR_COPY.restartBrokerBtn, '重启 Harness 守护 (Broker)');
    assert.match(RUNTIME_SUPERVISOR_COPY.formatConfirmDialogDesc(3), /3 个活跃会话/);
  });

  it('verifies RuntimeProcessControls.tsx and DaemonBrokerDiagnosticsPanel.tsx source wiring', () => {
    const controlsPath = path.join(WEB_UI_ROOT, 'src/features/sidebar/RuntimeProcessControls.tsx');
    const panelPath = path.join(WEB_UI_ROOT, 'src/features/sidebar/DaemonBrokerDiagnosticsPanel.tsx');
    const controlsSrc = fs.readFileSync(controlsPath, 'utf8');
    const panelSrc = fs.readFileSync(panelPath, 'utf8');

    assert.match(controlsSrc, /<Dialog\b/);
    assert.match(controlsSrc, /data-testid="restart-daemon-btn"/);
    assert.match(controlsSrc, /data-testid="restart-broker-btn"/);
    assert.match(controlsSrc, /RUNTIME_SUPERVISOR_COPY\.alwaysAliveBanner/);
    assert.equal(controlsSrc.includes('随 App 启动自动重启 Daemon'), false);
    assert.match(controlsSrc, /requestRestartDaemon/);
    assert.match(controlsSrc, /requestRestartBroker/);
    assert.match(controlsSrc, /BrokerRestartConflictError/);

    assert.match(panelSrc, /<RuntimeProcessControls\b/);
    assert.match(panelSrc, /Daemon PID/);
    assert.match(panelSrc, /Broker PID/);
    assert.match(panelSrc, /formatRuntimePid/);
    assert.match(panelSrc, /resolveBrokerPidDisplay/);
  });
});
