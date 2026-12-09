/**
 * Purpose: Verification suite for Track T57 independent keep_daemon_alive and keep_broker_alive switches.
 * Context: Validates desktopBridge IPC exports, useDaemonDesktopToggles state resolution, and DaemonSettingsSection SSR rendering.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t57-daemon-broker-quit-toggles.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_DAEMON_DESKTOP_TOGGLES,
  resolveDesktopTogglesFromStatus,
} from '../src/features/settings/useDaemonDesktopToggles.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import { DEFAULT_IDLE_RELEASE_SETTINGS, type DaemonHealthSnapshot } from '../src/types/index.ts';
import {
  DEFAULT_DESKTOP_DAEMON_URL,
  setKeepBrokerAlive,
  setKeepDaemonAlive,
  type DesktopStatusSnapshot,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

class MockSseSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

async function mountMockDaemonStore(healthPayload: DaemonHealthSnapshot, cleanup: (fn: () => void) => void): Promise<void> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });

  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  globalThis.fetch = async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk(healthPayload);
    if (pathname === '/api/settings') return jsonOk({ idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS });
    if (pathname === '/api/partners' || pathname === '/api/conversations' || pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') {
      return jsonOk([]);
    }
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/claude/providers') return jsonOk({ providers: [], activeProviderId: null });
    return jsonOk({});
  };
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
}

describe('T57 desktopBridge & toggle state resolution', () => {
  it('exports setKeepDaemonAlive and setKeepBrokerAlive and dispatches Tauri IPC commands', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const base: DesktopStatusSnapshot = {
      daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
      daemonStatus: 'running',
      managedByDesktop: true,
      keepDaemonAlive: true,
      keepBrokerAlive: true,
      workspaceRoot: '/workspace/mbot',
      platform: 'macos',
    };
    const mockWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          const enabled = Boolean(args?.enabled);
          if (command === 'set_keep_daemon_alive') return { ...base, keepDaemonAlive: enabled } as T;
          if (command === 'set_keep_broker_alive') return { ...base, keepBrokerAlive: enabled } as T;
          return base as T;
        },
      },
    };

    assert.equal((await setKeepDaemonAlive(false, mockWin))?.keepDaemonAlive, false);
    assert.equal((await setKeepBrokerAlive(false, mockWin))?.keepBrokerAlive, false);
    assert.deepEqual(calls, [
      { command: 'set_keep_daemon_alive', args: { enabled: false } },
      { command: 'set_keep_broker_alive', args: { enabled: false } },
    ]);
  });

  it('defaults both quit-persistence switches to true and resolves partial DesktopStatusSnapshot safely', () => {
    assert.deepEqual(DEFAULT_DAEMON_DESKTOP_TOGGLES, {
      keepDaemonAlive: true,
      keepBrokerAlive: true,
    });
    assert.deepEqual(resolveDesktopTogglesFromStatus(null), DEFAULT_DAEMON_DESKTOP_TOGGLES);
    assert.deepEqual(
      resolveDesktopTogglesFromStatus({
        daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
        daemonStatus: 'running',
        managedByDesktop: true,
        keepDaemonAlive: false,
        workspaceRoot: null,
        platform: 'macos',
      }),
      {
        keepDaemonAlive: false,
        keepBrokerAlive: true,
      },
    );
    assert.deepEqual(
      resolveDesktopTogglesFromStatus({
        daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
        daemonStatus: 'running',
        managedByDesktop: false,
        keepDaemonAlive: false,
        keepBrokerAlive: false,
        workspaceRoot: null,
        platform: 'macos',
      }),
      {
        keepDaemonAlive: false,
        keepBrokerAlive: false,
      },
    );
  });
});

describe('T57 DaemonSettingsSection independent quit-persistence switches', () => {
  it('renders keep_daemon_alive and keep_broker_alive (default true) and omits manage-builtin & restart-on-launch toggles', async (t) => {
    ensureTsxHooks();
    const health: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 8101,
      activeSessions: 1,
      latestSeq: 22,
      partnerCount: 4,
      version: '0.5.0',
      logPath: '~/Library/Application Support/MBot/logs/daemon.log',
      broker: { enabled: true, healthy: true, status: 'running', pid: 8202, activeSessions: 1, url: 'http://127.0.0.1:4311' },
    };
    await mountMockDaemonStore(health, (fn) => t.after(fn));

    const [{ createElement }, { renderToStaticMarkup }, { DaemonSettingsSection }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/DaemonSettingsSection.tsx'),
    ]);

    const html = renderToStaticMarkup(createElement(DaemonSettingsSection));

    assert.ok(html.includes('这里显示当前连接的内置桌面 Daemon 状态'));
    assert.ok(html.includes('退出后保持 Daemon 运行'));
    assert.ok(html.includes('退出 MBot 后 Daemon 会继续运行'));
    assert.ok(html.includes('退出后保持 Harness 守护运行'));
    assert.ok(html.includes('退出 MBot 后 Harness 守护 (Broker) 与活跃 Agent 会话会继续运行'));

    assert.match(html, /aria-checked="true"[^>]*data-testid="toggle-keep-daemon-alive"/);
    assert.match(html, /aria-checked="true"[^>]*data-testid="toggle-keep-broker-alive"/);

    assert.equal(html.includes('管理内置 Daemon'), false, 'DaemonSettingsSection must not render removed manage-builtin toggle');
    assert.equal(html.includes('随 App 启动自动重启 Daemon'), false, 'DaemonSettingsSection must not render removed restart-on-launch toggle');

    const controlsSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/RuntimeProcessControls.tsx'), 'utf8');
    assert.equal(controlsSrc.includes('随 App 启动自动重启 Daemon'), false, 'RuntimeProcessControls must not reference restart-on-launch');
  });
});
