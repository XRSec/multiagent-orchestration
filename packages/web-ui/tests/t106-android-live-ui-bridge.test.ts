/**
 * Purpose: Verification suite for Track T106 Part B Web UI Android live-shell bridge, remote handoff fallback, and SSR/CSS/AST budgets.
 * Context: Tests androidShellBridge.ts, remoteServersModel.ts handoff helpers, RemoteServersPanel/SettingsView Android controls, and token/complexity compliance.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t106-android-live-ui-bridge.test.ts`.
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
  getAndroidShellMode,
  getSavedAndroidRemoteUrl,
  isAndroidShell,
  openAndroidHostSwitcher,
  openAndroidRemoteHost,
  readAndroidSwitcherOfflineUrl,
  reloadAndroidLiveUi,
  type AndroidShellWindowLike,
} from '../src/utils/androidShellBridge.ts';
import {
  canServeRemoteLiveUi,
  handoffAndroidLiveUiIfSupported,
  switchToRemoteServer,
} from '../src/features/settings/remote/remoteServersModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import { addServerProfile, serverProfilesStore, setActiveServerId } from '../src/store/serverProfilesStore.ts';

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

function countCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isForStatement(n) ||
      ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n)
    ) cc += 1;
    else if (ts.isBinaryExpression(n) && (
      n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )) cc += 1;
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

describe('T106 Part B: androidShellBridge & live remote UI handoff', () => {
  it('behaves as a strict no-op outside Android shell and wraps all Android bridge calls safely', () => {
    assert.equal(isAndroidShell(null), false);
    assert.equal(isAndroidShell({}), false);
    assert.equal(getAndroidShellMode({}), null);
    assert.equal(getSavedAndroidRemoteUrl({}), '');
    assert.equal(openAndroidRemoteHost('https://mbot.example.com', {}), false);
    assert.equal(openAndroidHostSwitcher({}), false);
    assert.equal(reloadAndroidLiveUi({}), false);
    assert.equal(readAndroidSwitcherOfflineUrl({}), null);

    const calls: string[] = [];
    const mockWin: AndroidShellWindowLike = {
      location: { origin: 'http://tauri.localhost', search: '?shell=switcher&offline=http%3A%2F%2F192.168.1.50%3A7026' },
      __MBOT_ANDROID_SHELL__: {
        isAndroidShell: () => true,
        getShellMode: () => 'bundled',
        getSavedRemoteUrl: () => '  http://192.168.1.50:7026  ',
        openRemoteHost: (url) => { calls.push(`open:${url}`); return true; },
        openBundledHostSwitcher: () => { calls.push('switcher'); },
        reloadLiveUi: () => { calls.push('reload'); },
      },
    };

    assert.equal(isAndroidShell(mockWin), true);
    assert.equal(getAndroidShellMode(mockWin), 'bundled');
    assert.equal(getSavedAndroidRemoteUrl(mockWin), 'http://192.168.1.50:7026');
    assert.equal(readAndroidSwitcherOfflineUrl(mockWin), 'http://192.168.1.50:7026');

    assert.equal(openAndroidRemoteHost('http://tauri.localhost', mockWin), false);
    assert.equal(openAndroidRemoteHost('javascript:alert(1)', mockWin), false);
    assert.equal(openAndroidRemoteHost('https://mbot.example.com:7026/', mockWin), true);
    assert.equal(openAndroidHostSwitcher(mockWin), true);
    assert.equal(reloadAndroidLiveUi(mockWin), true);
    assert.deepEqual(calls, ['open:https://mbot.example.com:7026', 'switcher', 'reload']);
  });

  it('probes GET / text/html before handing off and falls back cleanly when host serves non-HTML or errors', async () => {
    const htmlFetch = (async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as unknown as typeof fetch;
    const jsonFetch = (async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const failFetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;

    assert.equal(await canServeRemoteLiveUi('http://192.168.1.10:7026', htmlFetch), true);
    assert.equal(await canServeRemoteLiveUi('http://192.168.1.10:7026', jsonFetch), false);
    assert.equal(await canServeRemoteLiveUi('http://192.168.1.10:7026', failFetch), false);

    assert.equal(await handoffAndroidLiveUiIfSupported('http://192.168.1.10:7026', { isAndroid: () => false }), 'not_android');
    assert.equal(
      await handoffAndroidLiveUiIfSupported('http://192.168.1.10:7026', {
        isAndroid: () => true,
        getShellMode: () => 'live-remote',
        currentOrigin: 'http://192.168.1.10:7026',
      }),
      'already_live',
    );

    const openedUrls: string[] = [];
    assert.equal(
      await handoffAndroidLiveUiIfSupported('http://192.168.1.10:7026', {
        isAndroid: () => true,
        getShellMode: () => 'bundled',
        fetchImpl: htmlFetch,
        openRemoteHost: (u) => { openedUrls.push(u); return true; },
      }),
      'handed_off',
    );
    assert.deepEqual(openedUrls, ['http://192.168.1.10:7026']);

    assert.equal(
      await handoffAndroidLiveUiIfSupported('http://192.168.1.10:7026', {
        isAndroid: () => true,
        getShellMode: () => 'bundled',
        fetchImpl: jsonFetch,
        openRemoteHost: () => true,
      }),
      'fallback_bundled',
    );

    await switchToRemoteServer(
      { id: 'srv-1', name: 'VPS', url: 'http://192.168.1.10:7026', password: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
      {
        isDesktop: false,
        fetchImpl: jsonFetch,
        setActiveServer: (id) => id,
        setDaemonBaseUrl: async () => undefined,
        bootstrap: async () => undefined,
        openAndroidRemoteHost: () => { throw new Error('Should not open non-HTML host'); },
      },
    );
  });
});

describe('T106 Part B: Android shell SSR controls & CSS/AST budgets', () => {
  it('renders live-refresh, direct live UI handoff, host-switcher, and offline notice only in Android shell mode', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevTab = daemonStore.getState().activeSettingsTab;
    t.after(() => {
      (globalThis as { window?: unknown }).window = prevWindow;
      serverProfilesStore.reset();
      daemonStore.setActiveSettingsTab(prevTab);
      daemonStore.disconnectSse();
    });

    const [{ createElement }, { renderToStaticMarkup }, { RemoteServersPanel }, { SettingsView }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/remote/RemoteServersPanel.tsx'),
      import('../src/features/settings/SettingsView.tsx'),
    ]);

    const nonAndroidHtml = renderToStaticMarkup(createElement(RemoteServersPanel, { pureClient: true }));
    assert.doesNotMatch(nonAndroidHtml, /data-testid="android-live-ui-controls"/);

    const profile = addServerProfile({ name: 'Mac Studio', url: 'http://100.64.0.55:7026', password: '' });
    setActiveServerId(profile.id);
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://tauri.localhost', search: '?shell=switcher&offline=http%3A%2F%2F100.64.0.55%3A7026' },
      __MBOT_ANDROID_SHELL__: {
        isAndroidShell: () => true,
        getShellMode: () => 'bundled',
        getSavedRemoteUrl: () => profile.url,
      },
    };

    const androidPanelHtml = renderToStaticMarkup(createElement(RemoteServersPanel, { pureClient: true }));
    assert.match(androidPanelHtml, /data-testid="android-live-ui-controls"/);
    assert.match(androidPanelHtml, /data-testid="android-reload-live-ui-btn"/);
    assert.match(androidPanelHtml, /刷新界面（拉取主机最新 UI）/);
    assert.match(androidPanelHtml, /data-testid="android-open-live-ui-btn"/);
    assert.match(androidPanelHtml, /直连主机实时 UI/);
    assert.match(androidPanelHtml, /data-testid="android-switch-host-btn"/);
    assert.match(androidPanelHtml, /切换其他主机/);
    assert.match(androidPanelHtml, /data-testid="android-offline-notice"/);

    const settingsHtml = renderToStaticMarkup(createElement(SettingsView, { pureClient: true }));
    assert.match(settingsHtml, /data-testid="settings-android-topbar-actions"/);
    assert.match(settingsHtml, /data-testid="settings-android-refresh-btn"/);
    assert.match(settingsHtml, /data-testid="settings-android-switcher-btn"/);
  });

  it('enforces CSS tokens, zero backdrop-filter blur, line budgets, CC <= 10, erasableSyntaxOnly, and D7', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const cssRel of ['src/features/settings/settings.css', 'src/features/settings/remote/remoteAccess.css']) {
      const css = fs.readFileSync(path.join(WEB_UI_ROOT, cssRel), 'utf8');
      assert.doesNotMatch(css, /backdrop-filter\s*:\s*blur/i, `Forbidden blur in ${cssRel}`);
      for (const match of css.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
        assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in ${cssRel}`);
      }
    }

    const d7Needle = ['', 'Users', ''].join('/');
    const files: Array<{ rel: string; maxLines: number }> = [
      { rel: 'src/utils/androidShellBridge.ts', maxLines: 90 },
      { rel: 'src/features/settings/remote/remoteServersModel.ts', maxLines: 500 },
      { rel: 'src/features/settings/remote/RemoteServersPanel.tsx', maxLines: 500 },
      { rel: 'src/features/settings/SettingsView.tsx', maxLines: 500 },
    ];
    for (const { rel, maxLines } of files) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.equal(content.includes(d7Needle), false, `D7 violation in ${rel}`);
      const lineCount = content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lineCount <= maxLines, `${rel} exceeded ${maxLines}L (${lineCount})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden constructor parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(endLine - startLine + 1 <= 50, `Function in ${rel}:${startLine + 1} exceeds 50L`);
          assert.ok(countCyclomaticComplexity(node) <= 10, `Function in ${rel}:${startLine + 1} exceeds CC 10`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
