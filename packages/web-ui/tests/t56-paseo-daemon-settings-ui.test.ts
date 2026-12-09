/**
 * Purpose: Comprehensive verification suite for Track T56 Paseo-style dedicated Daemon Settings tab.
 * Context: Validates pure model helpers, SettingsView/SidebarFooterBar/GeneralSettingsSection routing & cleanup, SSR UI, dialogs, CSS tokens, and AST limits.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t56-paseo-daemon-settings-ui.test.ts` or `npm --prefix packages/web-ui run verify`.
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
  DEFAULT_DAEMON_LOG_PATH,
  DEFAULT_DAEMON_VERSION,
  DISABLED_IDLE_RELEASE_SETTINGS,
  buildDaemonStatusSnapshotData,
  buildToggledIdleReleasePolicy,
  formatDaemonEndpoint,
  formatDaemonVersion,
  formatIdleReleaseSummary,
  isIdleReleaseEnabled,
  resolveBrokerRuntimeState,
  resolveDaemonConnectionPill,
  resolveDaemonLogPath,
  resolveDaemonRuntimeState,
} from '../src/features/settings/daemonSettingsModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  type DaemonHealthSnapshot,
  type SettingsTabId,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

async function mountMockDaemonStore(
  healthPayload: DaemonHealthSnapshot,
  cleanup: (fn: () => void) => void,
): Promise<void> {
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
    if (pathname === '/api/partners') return jsonOk([]);
    if (pathname === '/api/conversations') return jsonOk([]);
    if (pathname === '/api/settings') return jsonOk({ idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS });
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/claude/providers') return jsonOk({ providers: [], activeProviderId: null });
    return jsonOk({});
  };
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
}

describe('T56 daemonSettingsModel pure helpers', () => {
  it('formats endpoints, versions, log paths, and connection pills', () => {
    assert.equal(formatDaemonEndpoint(''), 'localhost:4310');
    assert.equal(formatDaemonEndpoint('http://127.0.0.1:4310/'), '127.0.0.1:4310');
    assert.equal(formatDaemonEndpoint('https://mbot.local:8443/api'), 'mbot.local:8443');

    assert.equal(formatDaemonVersion(null), DEFAULT_DAEMON_VERSION);
    assert.equal(formatDaemonVersion({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, version: '0.2.4' }), 'v0.2.4');
    assert.equal(formatDaemonVersion({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, version: 'v1.5.0' }), 'v1.5.0');

    assert.equal(resolveDaemonLogPath(null), DEFAULT_DAEMON_LOG_PATH);
    assert.equal(
      resolveDaemonLogPath({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, stateDir: '/var/lib/mbot/' }),
      '/var/lib/mbot/logs/daemon.log',
    );
    assert.equal(
      resolveDaemonLogPath({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, logPath: '/custom/daemon.log', stateDir: '/var/lib/mbot' }),
      '/custom/daemon.log',
    );

    assert.deepEqual(resolveDaemonConnectionPill('connected'), { label: '在线', tone: 'ok', pulse: false });
    assert.deepEqual(resolveDaemonConnectionPill('offline'), { label: '离线', tone: 'danger', pulse: false });
    assert.deepEqual(resolveDaemonConnectionPill('connecting'), { label: '连接中', tone: 'warn', pulse: true });
    assert.deepEqual(resolveDaemonConnectionPill('reconnecting'), { label: '连接中', tone: 'warn', pulse: true });
  });

  it('resolves runtime state, idle release summary/toggle policy, and status snapshot JSON', () => {
    const health: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 43100,
      activeSessions: 2,
      latestSeq: 88,
      partnerCount: 5,
      version: '0.3.0',
      stateDir: '/tmp/mbot-state',
      logPath: '/tmp/mbot-state/logs/daemon.log',
      broker: { enabled: true, healthy: true, status: 'running', pid: 43111, activeSessions: 2, url: 'http://127.0.0.1:4311' },
    };

    assert.deepEqual(resolveDaemonRuntimeState('connected', health), { isRunning: true, stateText: 'running', pidText: '43100' });
    assert.deepEqual(resolveDaemonRuntimeState('offline', null), { isRunning: false, stateText: 'offline', pidText: '—' });

    const broker = resolveBrokerRuntimeState(health);
    assert.equal(broker.stateText, 'running');
    assert.equal(broker.pidText, '43111');
    assert.equal(broker.activeSessions, 2);
    assert.equal(broker.sessionsText, '2 活跃会话');

    assert.equal(isIdleReleaseEnabled(DEFAULT_IDLE_RELEASE_SETTINGS), true);
    assert.equal(isIdleReleaseEnabled(DISABLED_IDLE_RELEASE_SETTINGS), false);
    assert.equal(formatIdleReleaseSummary(DEFAULT_IDLE_RELEASE_SETTINGS), '人工 15 分钟 / 自动 3 分钟后释放内存，上限 8 个');
    assert.equal(formatIdleReleaseSummary(DISABLED_IDLE_RELEASE_SETTINGS), '已关闭自动释放');

    const offPolicy = buildToggledIdleReleasePolicy(DEFAULT_IDLE_RELEASE_SETTINGS, null, false);
    assert.deepEqual(offPolicy, DISABLED_IDLE_RELEASE_SETTINGS);

    const customPrev = { primaryMinutes: 30, automatedMinutes: 5, companionMinutes: 10, maxIdleResident: 12 };
    assert.deepEqual(buildToggledIdleReleasePolicy(DISABLED_IDLE_RELEASE_SETTINGS, customPrev, true), customPrev);
    assert.deepEqual(buildToggledIdleReleasePolicy(DISABLED_IDLE_RELEASE_SETTINGS, DISABLED_IDLE_RELEASE_SETTINGS, true), DEFAULT_IDLE_RELEASE_SETTINGS);

    const snapshot = buildDaemonStatusSnapshotData({
      connectionStatus: 'connected',
      daemonBaseUrl: 'http://127.0.0.1:4310',
      health,
      latestSeq: 88,
      partnerCount: 5,
      idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS,
    });
    assert.ok(snapshot.daemonMetrics.some((m) => m.label === 'Daemon PID' && m.value === '43100'));
    assert.ok(snapshot.brokerMetrics.some((m) => m.label === 'Broker PID' && m.value === '43111'));
    const parsed = JSON.parse(snapshot.jsonText) as Record<string, unknown>;
    assert.equal(parsed.endpoint, '127.0.0.1:4310');
    assert.equal(parsed.version, 'v0.3.0');
    assert.equal(parsed.logPath, '/tmp/mbot-state/logs/daemon.log');
  });
});

describe('T56 Navigation, General cleanup, and Paseo DaemonSettingsSection UI', () => {
  it('mounts dedicated daemon tab in SettingsView, routes footer pill to daemon, and keeps GeneralSettingsSection lightweight', async (t) => {
    ensureTsxHooks();
    const health: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 7101,
      activeSessions: 3,
      latestSeq: 120,
      partnerCount: 4,
      version: '0.4.0',
      logPath: '~/Library/Application Support/MBot/logs/daemon.log',
      broker: { enabled: true, healthy: true, status: 'running', pid: 7202, activeSessions: 3, url: 'http://127.0.0.1:4311' },
    };
    await mountMockDaemonStore(health, (fn) => t.after(fn));

    const daemonTab: SettingsTabId = 'daemon';
    daemonStore.openSettings(daemonTab);
    assert.equal(daemonStore.getState().activeSettingsTab, 'daemon');

    const [{ createElement }, { renderToStaticMarkup }, { SettingsView }, { GeneralSettingsSection }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/SettingsView.tsx'),
      import('../src/features/settings/GeneralSettingsSection.tsx'),
    ]);

    const settingsHtml = renderToStaticMarkup(createElement(SettingsView));
    assert.ok(settingsHtml.includes('data-testid="daemon-settings-section"'));
    assert.ok(settingsHtml.includes('>守护进程<'));
    assert.ok(settingsHtml.includes('data-testid="daemon-status-pill"'));
    assert.ok(settingsHtml.includes('127.0.0.1:4310'));
    assert.ok(settingsHtml.includes('v0.4.0'));
    assert.ok(settingsHtml.includes('PID 7101'));
    assert.ok(settingsHtml.includes('PID 7202 · 3 活跃会话'));
    assert.ok(settingsHtml.includes('~/Library/Application Support/MBot/logs/daemon.log'));
    assert.ok(settingsHtml.includes('data-testid="copy-log-path-btn"'));
    assert.ok(settingsHtml.includes('data-testid="open-log-btn"'));
    assert.ok(settingsHtml.includes('data-testid="view-full-status-btn"'));
    assert.ok(settingsHtml.includes('data-testid="daemon-advanced-toggle"'));
    assert.ok(settingsHtml.includes('data-testid="edit-idle-release-btn"'));
    assert.ok(settingsHtml.includes('data-testid="restart-daemon-btn"'));
    assert.ok(settingsHtml.includes('data-testid="restart-broker-btn"'));
    assert.ok(settingsHtml.includes('重启并关闭会话'));
    assert.equal(settingsHtml.includes('mbot-settings-card'), false, 'Daemon tab must not use nested .mbot-settings-card boxes');

    for (const groupLabel of ['Daemon', '代理运行时', '危险区域']) {
      assert.ok(settingsHtml.includes(`aria-label="${groupLabel}"`), `Missing group ${groupLabel}`);
    }

    const generalHtml = renderToStaticMarkup(createElement(GeneralSettingsSection));
    assert.equal(generalHtml.includes('空闲会话回收'), false);
    assert.equal(generalHtml.includes('Daemon &amp; Broker'), false);

    const footerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarFooterBar.tsx'), 'utf8');
    const sidebarPaneSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarPane.tsx'), 'utf8');
    assert.match(footerSrc, /openSettings\('daemon'\)/);
    assert.match(sidebarPaneSrc, /openSettings\('daemon'\)/);
  });

  it('renders DaemonFullStatusDialog, embedded IdleReleaseEditDialog, and DaemonBrokerRestartDialog cleanly', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, dialogs] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/DaemonSettingsDialogs.tsx'),
    ]);

    const health: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: 9101,
      activeSessions: 2,
      latestSeq: 55,
      partnerCount: 3,
      version: '0.5.0',
      stateDir: '/tmp/mbot',
      logPath: '/tmp/mbot/logs/daemon.log',
      broker: { enabled: true, healthy: true, status: 'running', pid: 9202, activeSessions: 2, url: 'http://127.0.0.1:4311' },
    };

    const statusDialogHtml = renderToStaticMarkup(
      createElement(dialogs.DaemonFullStatusDialog, {
        open: true,
        onClose: () => undefined,
        connectionStatus: 'connected',
        daemonBaseUrl: 'http://127.0.0.1:4310',
        health,
        latestSeq: 55,
        partnerCount: 3,
        idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS,
      }),
    );
    assert.ok(statusDialogHtml.includes('Daemon 完整状态'));
    assert.ok(statusDialogHtml.includes('data-testid="daemon-status-json"'));
    assert.ok(statusDialogHtml.includes('9101'));
    assert.ok(statusDialogHtml.includes('9202'));

    const idleDialogHtml = renderToStaticMarkup(
      createElement(dialogs.IdleReleaseEditDialog, {
        open: true,
        onClose: () => undefined,
        idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS,
        onUpdate: () => undefined,
      }),
    );
    assert.ok(idleDialogHtml.includes('释放空闲 Agent'));
    assert.ok(idleDialogHtml.includes('人工对话空闲释放'));
    assert.equal(idleDialogHtml.includes('mbot-settings-card'), false, 'Embedded IdleReleaseSettingsCard must omit outer card box');

    const confirmHtml = renderToStaticMarkup(
      createElement(dialogs.DaemonBrokerRestartDialog, {
        open: true,
        activeSessions: 4,
        busy: false,
        onCancel: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    assert.ok(confirmHtml.includes('4 个活跃会话'));
    assert.ok(confirmHtml.includes('data-testid="confirm-restart-broker-btn"'));
  });

  it('validates CSS token references in daemonSettings.css and enforces <= 500L/<= 50L limits on all T56 files', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedTokens = new Set([...tokensCss.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((m) => `--${m[1]}`));
    const daemonCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/daemonSettings.css'), 'utf8');
    for (const match of daemonCss.matchAll(/var\((--[a-z0-9-]+)/gi)) {
      assert.ok(definedTokens.has(match[1]), `Undefined CSS token ${match[1]} in daemonSettings.css`);
    }

    const t56Files = [
      'src/types/settings.ts',
      'src/types/index.ts',
      'src/features/settings/SettingsView.tsx',
      'src/features/settings/GeneralSettingsSection.tsx',
      'src/features/settings/IdleReleaseSettingsCard.tsx',
      'src/features/settings/daemonSettingsModel.ts',
      'src/features/settings/DaemonSettingsDialogs.tsx',
      'src/features/settings/DaemonSettingsSection.tsx',
      'src/features/sidebar/SidebarFooterBar.tsx',
      'src/features/sidebar/SidebarPane.tsx',
    ];

    for (const rel of t56Files) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeds 500 lines: ${lines}`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          assert.ok(fnLines <= 50, `${rel} function at line ${start + 1} has ${fnLines} lines (> 50)`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
