/**
 * Purpose: Verification suite for Track T103 Pillar 2 (Web-first pure-client gating & host UX) and Pillar 3 (swipe gestures, layered back-stack & safe-area CSS).
 * Context: Validates clientCapabilities, RemoteServersPanel/SettingsEnvSwitcher/RemoteAccessSettingsSection/SettingsView/DaemonHostBanner SSR, swipe/back-stack pure logic, and CSS/AST budgets.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t103-mobile-pure-client-and-gestures.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  canHostLocalDaemon,
  hasConnectedRemoteHost,
  isLoopbackHost,
  isPureRemoteClient,
  parsePairLinkInput,
} from '../src/utils/clientCapabilities.ts';
import { connectWithPairLink } from '../src/features/settings/remote/remoteServersModel.ts';
import { attachMobileSwipeListeners, evaluateSwipeGesture, isMobileSwipeBlockedByUi, shouldIgnoreSwipeTarget } from '../src/features/sidebar/useMobileSwipeGestures.ts';
import { resolveTopMobileLayer } from '../src/features/sidebar/useMobileBackStack.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  LOCAL_SERVER_ID,
  addServerProfile,
  serverProfilesStore,
  setActiveServerId,
} from '../src/store/serverProfilesStore.ts';
import type { DesktopWindowLike } from '../src/utils/desktopBridge.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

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

function makeWin(overrides: Partial<DesktopWindowLike>): DesktopWindowLike {
  return { ...overrides };
}

function countCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      n !== fnNode &&
      (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n))
    ) {
      return;
    }
    if (
      ts.isIfStatement(n) ||
      ts.isConditionalExpression(n) ||
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isCaseClause(n) ||
      ts.isCatchClause(n)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      cc += 1;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T103 Pillar 2: clientCapabilities & pair-link connect', () => {
  it('distinguishes desktop/loopback vs Android/iOS/remote browser capabilities', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('192.168.1.50'), false);

    const macTauri = makeWin({ __TAURI_INTERNALS__: {}, navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' } });
    const androidTauri = makeWin({ __TAURI_INTERNALS__: {}, navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' } });
    const localWeb = makeWin({ location: { protocol: 'http:', hostname: '127.0.0.1' } });
    const remoteWeb = makeWin({ location: { protocol: 'https:', hostname: 'mbot.example.com' } });

    assert.equal(canHostLocalDaemon(macTauri), true);
    assert.equal(isPureRemoteClient(macTauri), false);
    assert.equal(canHostLocalDaemon(androidTauri), false);
    assert.equal(isPureRemoteClient(androidTauri), true);
    assert.equal(canHostLocalDaemon(macTauri, { platform: 'android' }), false);
    assert.equal(canHostLocalDaemon(null, { platform: 'ios' }), false);
    assert.equal(canHostLocalDaemon(localWeb), true);
    assert.equal(canHostLocalDaemon(remoteWeb), false);
    assert.equal(isPureRemoteClient(remoteWeb), true);
    assert.equal(canHostLocalDaemon(null), true);

    assert.equal(hasConnectedRemoteHost({ daemonBaseUrl: '', connectionStatus: 'connected' }), false);
    assert.equal(hasConnectedRemoteHost({ daemonBaseUrl: 'http://127.0.0.1:4310', connectionStatus: 'connected' }), false);
    assert.equal(hasConnectedRemoteHost({ daemonBaseUrl: 'http://100.64.0.12:7026', connectionStatus: 'offline', health: null }), false);
    assert.equal(hasConnectedRemoteHost({ daemonBaseUrl: 'http://100.64.0.12:7026', connectionStatus: 'connected', health: null }), true);
    assert.equal(hasConnectedRemoteHost({ daemonBaseUrl: 'https://mbot.example.com', connectionStatus: 'reconnecting', health: { ok: true } }), true);

    assert.deepEqual(parsePairLinkInput('  http://100.64.0.12:7026/?pair=code_123  '), {
      baseUrl: 'http://100.64.0.12:7026',
      pairCode: 'code_123',
    });
    assert.deepEqual(parsePairLinkInput('https://mbot.example.com/sub/?pair=xyz999&foo=1'), {
      baseUrl: 'https://mbot.example.com/sub',
      pairCode: 'xyz999',
    });
    assert.equal(parsePairLinkInput('http://100.64.0.12:7026/'), null);
    assert.equal(parsePairLinkInput('not-a-url'), null);
  });

  it('redeems pasted 5-minute pair link, saves profile, and switches daemonBaseUrl', async (t) => {
    serverProfilesStore.reset();
    t.after(() => serverProfilesStore.reset());

    const calls: string[] = [];
    const profile = await connectWithPairLink('http://100.64.0.99:7026/?pair=pair_abc', {
      isDesktop: false,
      redeemPairCode: async (baseUrl, code) => {
        calls.push(`redeem:${baseUrl}:${code}`);
        return { authenticated: true };
      },
      setDaemonBaseUrl: async (url) => { calls.push(`base:${url}`); },
      bootstrap: async () => { calls.push('bootstrap'); },
    });

    assert.equal(profile.url, 'http://100.64.0.99:7026');
    assert.equal(serverProfilesStore.getState().activeServerId, profile.id);
    assert.deepEqual(calls, ['redeem:http://100.64.0.99:7026:pair_abc', 'base:http://100.64.0.99:7026', 'bootstrap']);
    await assert.rejects(() => connectWithPairLink('http://100.64.0.99:7026/'));
  });
});

import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  createDefaultWorkbenchSettings,
} from '../src/types/index.ts';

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

async function mountRemoteDaemon(url: string, cleanup: (fn: () => void) => void): Promise<void> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, listenPort: 7026 });
    if (pathname === '/api/settings') return jsonOk(createDefaultWorkbenchSettings());
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/claude/providers') return jsonOk({ providers: [], activeProviderId: null });
    return jsonOk([]);
  };
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl(url);
}

describe('T103 Pillar 2: Pure-client UI gating & remote host labeling', () => {
  it('gates RemoteServersPanel, SettingsEnvSwitcher, RemoteAccessSettingsSection, SettingsView, and DaemonHostBanner', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    const prevTab = daemonStore.getState().activeSettingsTab;
    t.after(() => {
      serverProfilesStore.reset();
      daemonStore.setActiveSettingsTab(prevTab);
      daemonStore.disconnectSse();
    });

    const [
      { createElement },
      { renderToStaticMarkup },
      { RemoteServersPanel },
      { SettingsEnvSwitcher },
      { RemoteAccessSettingsSection },
      { SettingsView },
      { DaemonHostBanner },
      { DaemonSettingsSection },
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/remote/RemoteServersPanel.tsx'),
      import('../src/features/settings/SettingsEnvSwitcher.tsx'),
      import('../src/features/settings/remote/RemoteAccessSettingsSection.tsx'),
      import('../src/features/settings/SettingsView.tsx'),
      import('../src/features/settings/DaemonHostBanner.tsx'),
      import('../src/features/settings/DaemonSettingsSection.tsx'),
    ]);

    // 1. Unconnected pure client: hides local server, shows pair-link & 连接主机, hides daemon tab & exposure panels
    const panelUnconnectedHtml = renderToStaticMarkup(createElement(RemoteServersPanel, { pureClient: true }));
    assert.doesNotMatch(panelUnconnectedHtml, /data-testid="server-row-local"/);
    assert.doesNotMatch(panelUnconnectedHtml, /切换回本机内置 Server/);
    assert.match(panelUnconnectedHtml, /已连接\/已保存主机（客户端）/);
    assert.match(panelUnconnectedHtml, /连接主机/);
    assert.match(panelUnconnectedHtml, /data-testid="remote-pair-link-input"/);
    assert.match(panelUnconnectedHtml, /data-testid="remote-pair-connect-btn"/);

    const envEmptyHtml = renderToStaticMarkup(createElement(SettingsEnvSwitcher, { pureClient: true }));
    assert.match(envEmptyHtml, /data-testid="env-switcher-add-host-btn"/);
    assert.match(envEmptyHtml, /添加主机/);

    const remoteUnconnectedHtml = renderToStaticMarkup(createElement(RemoteAccessSettingsSection, { pureClient: true }));
    assert.match(remoteUnconnectedHtml, /data-testid="remote-servers-panel"/);
    assert.doesNotMatch(remoteUnconnectedHtml, /data-testid="remote-listen-port-input"/);
    assert.doesNotMatch(remoteUnconnectedHtml, /data-testid="remote-password-input"/);

    daemonStore.setActiveSettingsTab('daemon');
    const settingsUnconnectedHtml = renderToStaticMarkup(createElement(SettingsView, { pureClient: true }));
    assert.doesNotMatch(settingsUnconnectedHtml, />守护进程</);
    assert.match(settingsUnconnectedHtml, /服务器连接/);
    assert.match(settingsUnconnectedHtml, /data-testid="remote-access-settings-section"/);
    assert.doesNotMatch(settingsUnconnectedHtml, /data-testid="daemon-settings-section"/);

    // 2. Saved profile & active remote host: switcher hides local server; RemoteAccess shows remote host heading; DaemonHostBanner shows host + quick link
    const profile = addServerProfile({ name: 'Mac Studio', url: 'http://100.64.0.55:7026', password: 'pw' });
    setActiveServerId(profile.id);
    const envWithProfileHtml = renderToStaticMarkup(createElement(SettingsEnvSwitcher, { pureClient: true }));
    assert.doesNotMatch(envWithProfileHtml, /本机内置 Server/);
    assert.match(envWithProfileHtml, /Mac Studio/);

    // Connected remote host via health/url state
    await mountRemoteDaemon('http://100.64.0.55:7026', (fn) => t.after(fn));

    const remoteConnectedHtml = renderToStaticMarkup(createElement(RemoteAccessSettingsSection, { pureClient: true }));
    assert.match(remoteConnectedHtml, /data-testid="remote-host-config-heading"/);
    assert.match(remoteConnectedHtml, /当前远端主机监听与访问授权（Mac Studio）/);
    assert.match(remoteConnectedHtml, /data-testid="remote-listen-port-input"/);

    const bannerHtml = renderToStaticMarkup(createElement(DaemonHostBanner, { isRemote: true, daemonBaseUrl: profile.url, pureClient: true }));
    assert.match(bannerHtml, /data-testid="daemon-host-banner"/);
    assert.match(bannerHtml, /Mac Studio/);
    assert.match(bannerHtml, /http:\/\/100\.64\.0\.55:7026/);
    assert.match(bannerHtml, /切换 \/ 添加其他主机 ↗/);

    const daemonHtml = renderToStaticMarkup(createElement(DaemonSettingsSection));
    assert.match(daemonHtml, /data-testid="daemon-host-banner"/);
    assert.match(daemonHtml, /data-testid="daemon-switch-host-btn"/);
    assert.doesNotMatch(daemonHtml, /data-testid="toggle-keep-daemon-alive"/);
    daemonStore.setActiveSettingsTab('daemon');
    const settingsConnectedHtml = renderToStaticMarkup(createElement(SettingsView, { pureClient: true }));
    assert.match(settingsConnectedHtml, />守护进程</);
    assert.match(settingsConnectedHtml, /data-testid="daemon-settings-section"/);
    assert.notEqual(LOCAL_SERVER_ID, profile.id);
  });
});

describe('T103 Pillar 3: Swipe gesture classifiers & layered back-stack priority', () => {
  it('enforces 20px edge guard, open/close thresholds, vertical scroll rejection, and scrollable target exclusion', () => {
    assert.equal(
      evaluateSwipeGesture({ startX: 10, dx: 70, dy: 0, mobileSidebarOpen: false, rightDrawerOpen: false, ignoredTarget: false }),
      null,
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 25, dx: 70, dy: 10, mobileSidebarOpen: false, rightDrawerOpen: false, ignoredTarget: false }),
      'open-left',
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 25, dx: 45, dy: 0, mobileSidebarOpen: false, rightDrawerOpen: false, ignoredTarget: false }),
      null,
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 120, dx: -52, dy: 5, mobileSidebarOpen: true, rightDrawerOpen: false, ignoredTarget: false }),
      'close-left',
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 80, dx: 60, dy: 5, mobileSidebarOpen: false, rightDrawerOpen: true, ignoredTarget: false }),
      'close-right',
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 40, dx: 60, dy: 55, mobileSidebarOpen: false, rightDrawerOpen: false, ignoredTarget: false }),
      null,
    );
    assert.equal(
      evaluateSwipeGesture({ startX: 40, dx: 80, dy: 0, mobileSidebarOpen: false, rightDrawerOpen: false, ignoredTarget: true }),
      null,
    );

    assert.equal(shouldIgnoreSwipeTarget(null), false);
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'INPUT' } as unknown as EventTarget), true);
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget), true);
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'DIV', className: 'mbot-md__code-pre' } as unknown as EventTarget), true);
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'DIV', className: 'mbot-md__table-wrap' } as unknown as EventTarget), true);
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'DIV', className: 'mbot-diff-file' } as unknown as EventTarget), true);
    assert.equal(
      shouldIgnoreSwipeTarget({ tagName: 'SPAN', parentElement: { tagName: 'DIV', dataset: { swipeIgnore: 'true' } } } as unknown as EventTarget),
      true,
    );
    assert.equal(
      shouldIgnoreSwipeTarget({
        tagName: 'CODE',
        parentElement: { tagName: 'DIV', scrollWidth: 600, clientWidth: 320, style: { overflowX: 'auto' } },
      } as unknown as EventTarget),
      true,
    );
    assert.equal(shouldIgnoreSwipeTarget({ tagName: 'P', className: 'mbot-msg-text' } as unknown as EventTarget), false);
  });

  it('blocks selection and Haptic ancestors even without DOM closest support', () => {
    for (const className of ['mbot-msg-bubble--selecting', 'mbot-haptic-layer']) {
      const parentElement = { className };
      assert.equal(shouldIgnoreSwipeTarget({ parentElement } as unknown as EventTarget), true);
      const closest = (selector: string) => selector.includes(`.${className}`) ? parentElement : null;
      assert.equal(shouldIgnoreSwipeTarget({ closest } as unknown as EventTarget), true);
    }
  });

  it('blocks both drawers on native selection and resets any drag already in progress', (t) => {
    let selected = '  ', activeClass = '';
    const win = Object.assign(new EventTarget(), { getSelection: () => ({ toString: () => selected }) });
    const vars = new Map<string, string>();
    const style = { setProperty: (key: string, v: string) => vars.set(key, v), removeProperty: (key: string) => vars.delete(key) };
    const doc = {
      querySelector: (selector: string) => activeClass && selector.includes(activeClass) ? {} : null,
      documentElement: { style, setAttribute: style.setProperty, removeAttribute: style.removeProperty },
    };
    for (const [name, value] of Object.entries({ window: win, document: doc })) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { value, configurable: true });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, name, previous);
        else Reflect.deleteProperty(globalThis, name);
      });
    }
    const actions: string[] = [];
    const current = { isMobile: true, isSettingsOpen: false, mobileSidebarOpen: false, rightDrawerOpen: false,
      onOpenLeftSidebar: () => actions.push('open'), onCloseLeftSidebar: () => actions.push('left'), onCloseRightDrawer: () => actions.push('right') };
    const detach = attachMobileSwipeListeners({ current });
    const touch = (type: string, clientX = 40) => win.dispatchEvent(Object.assign(new Event(type), { touches: [{ clientX, clientY: 20 }] }));
    try {
      assert.equal(isMobileSwipeBlockedByUi(), false);
      for (const cls of ['.mbot-msg-bubble--selecting', '.mbot-haptic-layer']) {
        activeClass = cls;
        assert.equal(isMobileSwipeBlockedByUi(), true);
        touch('touchstart'); activeClass = ''; touch('touchmove', 125); touch('touchend');
        touch('touchstart'); touch('touchmove', 125);
        assert.equal(vars.get('--mbot-mobile-drawer-drag-x'), '85px');
        activeClass = cls; touch('touchmove', 130);
        assert.equal(vars.size, 0);
        activeClass = ''; touch('touchend');
      }
      current.rightDrawerOpen = true;
      selected = ' native selection ';
      assert.equal(isMobileSwipeBlockedByUi(), true);
      touch('touchstart'); selected = ''; touch('touchmove', 130); touch('touchend');
      touch('touchstart'); touch('touchmove', 130); selected = 'handle'; touch('touchend');
      assert.deepEqual(actions, []);
      selected = ''; touch('touchstart'); touch('touchmove', 130); touch('touchend');
      assert.deepEqual(actions, ['right']);
    } finally { detach(); }
  });

  it('resolves layered mobile back-stack priority in exact order: file-viewer -> right-drawer -> left-drawer -> settings', () => {
    assert.equal(
      resolveTopMobileLayer({ fileViewerOpen: true, rightDrawerOpen: true, mobileSidebarOpen: true, isSettingsOpen: true }),
      'file-viewer',
    );
    assert.equal(
      resolveTopMobileLayer({ fileViewerOpen: false, rightDrawerOpen: true, mobileSidebarOpen: true, isSettingsOpen: true }),
      'right-drawer',
    );
    assert.equal(
      resolveTopMobileLayer({ fileViewerOpen: false, rightDrawerOpen: false, mobileSidebarOpen: true, isSettingsOpen: true }),
      'left-drawer',
    );
    assert.equal(
      resolveTopMobileLayer({ fileViewerOpen: false, rightDrawerOpen: false, mobileSidebarOpen: false, isSettingsOpen: true }),
      'settings',
    );
    assert.equal(
      resolveTopMobileLayer({ fileViewerOpen: false, rightDrawerOpen: false, mobileSidebarOpen: false, isSettingsOpen: false }),
      null,
    );
  });
});

describe('T103 Static Contracts: viewport-fit=cover, mobileShell.css tokens & line/complexity budgets', () => {
  it('validates index.html, main.tsx, mobileShell.css, and hotspot line limits', () => {
    const indexHtml = fs.readFileSync(path.join(WEB_UI_ROOT, 'index.html'), 'utf8');
    assert.match(indexHtml, /viewport-fit=cover/);

    const mainTsx = fs.readFileSync(path.join(WEB_UI_SRC, 'main.tsx'), 'utf8');
    assert.match(mainTsx, /mobileShell\.css/);

    const mobileCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/mobileShell.css'), 'utf8');
    assert.doesNotMatch(mobileCss, /backdrop-filter\s*:\s*blur/i);
    assert.match(mobileCss, /env\(safe-area-inset-top,\s*0px\)/);
    assert.match(mobileCss, /\.mbot-mobile-topbar[\s\S]*?\.mbot-conv-header/);
    assert.match(mobileCss, /min-width:\s*40px/);
    assert.match(mobileCss, /min-height:\s*40px/);
    assert.match(mobileCss, /touch-action:\s*manipulation/);
    assert.match(mobileCss, /\.mbot-shell--mobile\s+\.mbot-sidebar-header\s*\{[\s\S]*?height:\s*40px/);
    assert.match(mobileCss, /\.mbot-shell--mobile\s+\.mbot-sidebar-header\s+\.mbot-drag-spacer\s*\{[\s\S]*?display:\s*none/);

    const convHeaderCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/conversationHeader.css'), 'utf8');
    const convMobileMatch = convHeaderCss.match(/@media\s*\(\s*max-width:\s*640px\s*\)\s*\{([\s\S]*)$/);
    assert.ok(convMobileMatch, 'conversationHeader.css must include @media (max-width: 640px)');
    assert.doesNotMatch(convMobileMatch[1], /\.mbot-conv-header\s*\{[^}]*height:\s*44px/);
    assert.match(convMobileMatch[1], /\.mbot-conv-header\s*\{[\s\S]*?min-height:\s*calc\(var\(--content-header-h\)\s*\+\s*env\(safe-area-inset-top,\s*0px\)\)/);
    assert.match(convMobileMatch[1], /\.mbot-conv-header\s*\{[\s\S]*?padding:\s*env\(safe-area-inset-top,\s*0px\)\s+10px\s+0\s+12px/);
    assert.match(convMobileMatch[1], /\.mbot-header-mobile-menu-btn\s*\{\s*width:\s*40px;\s*height:\s*40px;\s*\}/);

    const sidebarMobileCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarMobile.css'), 'utf8');
    assert.match(sidebarMobileCss, /\.mbot-sidebar-header\s*\{[\s\S]*?height:\s*40px/);
    assert.match(sidebarMobileCss, /\.mbot-sidebar-header\s+\.mbot-drag-spacer\s*\{[\s\S]*?display:\s*none/);

    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const match of mobileCss.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
      const varName = match[1];
      if (varName === '--mbot-mobile-drawer-drag-x') continue;
      assert.ok(definedVars.has(varName), `Undefined CSS token ${varName} in mobileShell.css`);
    }

    const hotspotFiles = ['src/App.tsx', 'src/features/settings/DaemonSettingsSection.tsx', 'src/styles/global.css'];
    for (const rel of hotspotFiles) {
      const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
      assert.ok(lines <= 500, `Hotspot ${rel} exceeded 500L (${lines})`);
    }
  });

  it('enforces <= 500L, <= 50L per function, CC <= 10, erasableSyntaxOnly, and D7 across all T103 owned TS/TSX files', () => {
    const ownedFiles = [
      'src/App.tsx',
      'src/main.tsx',
      'src/utils/clientCapabilities.ts',
      'src/features/settings/SettingsView.tsx',
      'src/features/settings/SettingsEnvSwitcher.tsx',
      'src/features/settings/DaemonSettingsSection.tsx',
      'src/features/settings/DaemonHostBanner.tsx',
      'src/features/settings/remote/RemoteAccessSettingsSection.tsx',
      'src/features/settings/remote/RemoteServersPanel.tsx',
      'src/features/settings/remote/RemoteServerForm.tsx',
      'src/features/settings/remote/remoteServersModel.ts',
      'src/features/sidebar/useMobileSwipeGestures.ts',
      'src/features/sidebar/useMobileBackStack.ts',
      'src/features/sidebar/useMobileTouchShell.ts',
    ];
    for (const rel of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeded 500L (${lines})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden constructor parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = endLine - startLine + 1;
          assert.ok(fnLines <= 50, `Function in ${rel}:${startLine + 1} is ${fnLines}L (> 50L)`);
          const cc = countCyclomaticComplexity(node);
          assert.ok(cc <= 10, `Function in ${rel}:${startLine + 1} has CC=${cc} (> 10)`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
