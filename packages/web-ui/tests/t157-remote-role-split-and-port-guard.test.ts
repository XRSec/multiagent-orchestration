/**
 * Purpose: Unit, SSR, port-mutation guard, CSS, and AST budget tests for Track T157 (A-108).
 * Context: Verifies Remote Access Client/Server UI split, RemoteRoleOverviewHeader, SettingsEnvSwitcher role badges, and remote port guard.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t157-remote-role-split-and-port-guard.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  isConnectedToRemoteHost,
  resolveCurrentDeviceRole,
  resolveDefaultRemoteTab,
  shouldMutateLocalDesktopDaemon,
} from '../src/features/settings/remote/remoteAccessModel.ts';
import { describeActiveHostRole } from '../src/features/settings/remote/remoteServersModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import { addServerProfile, LOCAL_SERVER_ID, serverProfilesStore, setActiveServerId } from '../src/store/serverProfilesStore.ts';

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

function countLines(text: string): number {
  return text.split('\n').length;
}

function isFunctionLikeNode(node: ts.Node): node is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let complexity = 1;
  const walk = (node: ts.Node): void => {
    if (node !== fnNode && isFunctionLikeNode(node)) return;
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isCaseClause(node)
    ) {
      complexity += 1;
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        complexity += 1;
      }
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(fnNode, walk);
  return complexity;
}

describe('T157.1 Pure device role resolution, remote host detection, and local desktop mutation guard', () => {
  it('detects remote hosts accurately across LAN, Tailscale, public VPS, and activeServerId', () => {
    assert.equal(isConnectedToRemoteHost('http://127.0.0.1:4310', LOCAL_SERVER_ID), false);
    assert.equal(isConnectedToRemoteHost('http://localhost:4310'), false);
    assert.equal(isConnectedToRemoteHost('http://[::1]:4310', LOCAL_SERVER_ID), false);
    assert.equal(isConnectedToRemoteHost('', LOCAL_SERVER_ID), false);

    assert.equal(isConnectedToRemoteHost('http://192.168.1.55:4310', LOCAL_SERVER_ID), true);
    assert.equal(isConnectedToRemoteHost('http://100.64.0.9:4310'), true);
    assert.equal(isConnectedToRemoteHost('https://mac-mini.tail123.ts.net'), true);
    assert.equal(isConnectedToRemoteHost('https://mbot.example.com'), true);
    assert.equal(isConnectedToRemoteHost('http://127.0.0.1:4310', 'srv_vps_1'), true);
  });

  it('guards local desktop daemon mutations strictly behind local-only desktop runtime check', () => {
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'http://127.0.0.1:4310', activeServerId: LOCAL_SERVER_ID }), true);
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'http://localhost:4310' }), true);

    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: false, daemonBaseUrl: 'http://127.0.0.1:4310', activeServerId: LOCAL_SERVER_ID }), false);
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'http://192.168.1.55:4310', activeServerId: LOCAL_SERVER_ID }), false);
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'http://100.64.0.9:4310', activeServerId: 'srv_ts' }), false);
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'https://vps.example.com', activeServerId: 'srv_vps' }), false);
    assert.equal(shouldMutateLocalDesktopDaemon({ isDesktopRuntime: true, daemonBaseUrl: 'http://127.0.0.1:4310', activeServerId: 'srv_vps' }), false);
  });

  it('resolves device role, badge, title, and default tab cleanly for Host, Client, and Pure Client', () => {
    const localRole = resolveCurrentDeviceRole({
      canHostLocal: true,
      activeServerId: LOCAL_SERVER_ID,
      daemonBaseUrl: 'http://127.0.0.1:4310',
    });
    assert.equal(localRole.role, 'local_host');
    assert.equal(localRole.badgeLabel, 'Host');
    assert.equal(localRole.isRemoteTarget, false);
    assert.match(localRole.title, /本机内置守护进程 \[Host\]/);
    assert.equal(resolveDefaultRemoteTab(localRole.role), 'server');

    const desktopRemoteRole = resolveCurrentDeviceRole({
      canHostLocal: true,
      activeServerId: 'srv_ts',
      daemonBaseUrl: 'http://100.64.0.9:4310',
      activeServerName: 'Studio Mac Mini',
    });
    assert.equal(desktopRemoteRole.role, 'remote_client');
    assert.equal(desktopRemoteRole.badgeLabel, 'Client');
    assert.equal(desktopRemoteRole.isRemoteTarget, true);
    assert.equal(desktopRemoteRole.targetLabel, 'Studio Mac Mini');
    assert.match(desktopRemoteRole.title, /已连接远端主机 Studio Mac Mini \[Client\]/);
    assert.equal(resolveDefaultRemoteTab(desktopRemoteRole.role), 'client');

    const pureDisconnected = resolveCurrentDeviceRole({
      canHostLocal: false,
      activeServerId: LOCAL_SERVER_ID,
      daemonBaseUrl: '',
    });
    assert.equal(pureDisconnected.role, 'pure_client_disconnected');
    assert.equal(pureDisconnected.badgeLabel, 'Pure Client');
    assert.equal(pureDisconnected.isRemoteTarget, false);
    assert.match(pureDisconnected.title, /纯移动\/Web 客户端 \[Pure Client\]/);
    assert.equal(resolveDefaultRemoteTab(pureDisconnected.role), 'client');

    const pureConnected = resolveCurrentDeviceRole({
      canHostLocal: false,
      activeServerId: 'srv_vps',
      daemonBaseUrl: 'https://mbot.example.com',
      activeServerName: 'Cloud VPS',
    });
    assert.equal(pureConnected.role, 'pure_client_connected');
    assert.equal(pureConnected.badgeLabel, 'Pure Client');
    assert.equal(pureConnected.isRemoteTarget, true);
    assert.match(pureConnected.title, /纯移动\/Web 客户端.*Cloud VPS.*\[Pure Client\]/);
    assert.equal(resolveDefaultRemoteTab(pureConnected.role), 'client');

    const summary = describeActiveHostRole({
      pureClient: false,
      activeServerId: 'srv_ts',
      activeProfileName: 'Studio Mac Mini',
      effectiveBaseUrl: 'http://100.64.0.9:4310',
      connectedRemote: true,
    });
    assert.equal(summary.roleBadge, 'Client');
    assert.equal(summary.isRemote, true);
  });
});

describe('T157.2 Critical port-guard fix: never mutate or restart local desktop daemon on remote host', () => {
  it('never invokes setLocalDaemonPort or restartLocalDaemon when saving/restarting a remote host', async () => {
    ensureTsxHooks();
    const { persistNetworkSettings, resolveNextBaseUrl, syncDesktopAndRestartDaemon } = await import(
      '../src/features/settings/remote/RemoteAccessSettingsSection.tsx'
    );

    let setPortCalls = 0;
    let restartLocalCalls = 0;
    const savedPatches: unknown[] = [];
    const restartRemoteUrls: string[] = [];
    const baseUrlSwitches: string[] = [];

    const remoteDeps = {
      isDesktopRuntime: true,
      setLocalDaemonPort: async () => { setPortCalls += 1; return { daemonUrl: 'http://127.0.0.1:7026' }; },
      restartLocalDaemon: async () => { restartLocalCalls += 1; return { restarted: true }; },
      requestRestartRemoteDaemon: async (url: string) => { restartRemoteUrls.push(url); },
      waitForRecovery: async () => ({ daemonPid: 8888 }),
      saveSettings: async (patch: unknown) => { savedPatches.push(patch); },
      setDaemonBaseUrl: async (url: string) => { baseUrlSwitches.push(url); },
      bootstrap: async () => undefined,
    };

    const nextUrl = await resolveNextBaseUrl('http://100.64.0.9:4310', 7026, true, {
      activeServerId: 'srv_ts',
      isDesktopRuntime: true,
      setLocalDaemonPort: remoteDeps.setLocalDaemonPort,
    });
    assert.equal(nextUrl, 'http://100.64.0.9:4310');
    assert.equal(setPortCalls, 0);

    const saveOnlyMsg = await persistNetworkSettings(
      {
        patch: { listenPort: 7026, bindHost: '0.0.0.0', allowedDomains: ['mbot.example.com'], publicBaseUrl: 'https://mbot.example.com' },
        previousPort: 4310,
        daemonBaseUrl: 'http://100.64.0.9:4310',
        daemonPid: 42,
        shouldRestart: false,
        activeServerId: 'srv_ts',
      },
      remoteDeps,
    );
    assert.match(saveOnlyMsg, /监听设置已保存/);
    assert.equal(savedPatches.length, 1);
    assert.equal(setPortCalls, 0);
    assert.equal(restartLocalCalls, 0);
    assert.deepEqual(restartRemoteUrls, []);

    const saveAndRestartMsg = await persistNetworkSettings(
      {
        patch: { listenPort: 7026, bindHost: '0.0.0.0', allowedDomains: [], publicBaseUrl: '' },
        previousPort: 4310,
        daemonBaseUrl: 'http://100.64.0.9:4310',
        daemonPid: 42,
        shouldRestart: true,
        activeServerId: 'srv_ts',
      },
      remoteDeps,
    );
    assert.match(saveAndRestartMsg, /已保存并重启远端 Daemon/);
    assert.equal(setPortCalls, 0);
    assert.equal(restartLocalCalls, 0);
    assert.deepEqual(restartRemoteUrls, ['http://100.64.0.9:4310']);
    assert.deepEqual(baseUrlSwitches, []);

    // Even if remote restart throws, NEVER fall back to restarting local desktop daemon!
    await assert.rejects(
      () =>
        syncDesktopAndRestartDaemon(
          { oldBaseUrl: 'https://vps.example.com', newPort: 7026, portChanged: true, previousPid: 42, activeServerId: 'srv_vps' },
          { ...remoteDeps, requestRestartRemoteDaemon: async () => { throw new Error('remote timeout'); } },
        ),
      /remote timeout/,
    );
    assert.equal(setPortCalls, 0);
    assert.equal(restartLocalCalls, 0);
  });

  it('continues to sync local Tauri port and restart fallback when editing local desktop host', async () => {
    ensureTsxHooks();
    const { persistNetworkSettings } = await import('../src/features/settings/remote/RemoteAccessSettingsSection.tsx');

    const localPortCalls: number[] = [];
    let restartLocalCalls = 0;
    const baseUrlSwitches: string[] = [];

    const localDeps = {
      isDesktopRuntime: true,
      setLocalDaemonPort: async (port: number) => { localPortCalls.push(port); return { daemonUrl: `http://127.0.0.1:${port}` }; },
      restartLocalDaemon: async () => { restartLocalCalls += 1; return { restarted: true }; },
      requestRestartRemoteDaemon: async () => { throw new Error('http restart unavailable'); },
      waitForRecovery: async () => ({ daemonPid: 1234 }),
      saveSettings: async () => undefined,
      setDaemonBaseUrl: async (url: string) => { baseUrlSwitches.push(url); },
      bootstrap: async () => undefined,
    };

    await persistNetworkSettings(
      {
        patch: { listenPort: 4555, bindHost: '127.0.0.1', allowedDomains: [], publicBaseUrl: '' },
        previousPort: 4310,
        daemonBaseUrl: 'http://127.0.0.1:4310',
        daemonPid: 100,
        shouldRestart: false,
        activeServerId: LOCAL_SERVER_ID,
      },
      localDeps,
    );
    assert.deepEqual(localPortCalls, [4555]);
    assert.equal(restartLocalCalls, 0);

    const msg = await persistNetworkSettings(
      {
        patch: { listenPort: 4666, bindHost: '127.0.0.1', allowedDomains: [], publicBaseUrl: '' },
        previousPort: 4310,
        daemonBaseUrl: 'http://127.0.0.1:4310',
        daemonPid: 100,
        shouldRestart: true,
        activeServerId: LOCAL_SERVER_ID,
      },
      localDeps,
    );
    assert.deepEqual(localPortCalls, [4555, 4666]);
    assert.equal(restartLocalCalls, 1);
    assert.deepEqual(baseUrlSwitches, ['http://127.0.0.1:4666']);
    assert.match(msg, /已保存并重启Daemon（端口 4666/);
  });
});

describe('T157.3 Role overview header, 2-tab RemoteAccessSettingsSection, and SettingsEnvSwitcher SSR', () => {
  it('renders role overview banner, segmented client/server tabs, target badges, and env switcher badges', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    const prevBaseUrl = daemonStore.getState().daemonBaseUrl;
    t.after(async () => {
      serverProfilesStore.reset();
      await daemonStore.setDaemonBaseUrl(prevBaseUrl);
    });

    const [
      { RemoteRoleOverviewHeader },
      { RemoteAccessSettingsSection },
      { SettingsEnvSwitcher },
    ] = await Promise.all([
      import('../src/features/settings/remote/RemoteRoleOverviewHeader.tsx'),
      import('../src/features/settings/remote/RemoteAccessSettingsSection.tsx'),
      import('../src/features/settings/SettingsEnvSwitcher.tsx'),
    ]);

    // 1. Local host view
    const localHtml = renderToStaticMarkup(createElement(RemoteAccessSettingsSection));
    assert.match(localHtml, /data-testid="remote-role-overview-header"/);
    assert.match(localHtml, /本机内置守护进程 \[Host\]/);
    assert.match(localHtml, /data-testid="remote-role-tabs"/);
    assert.match(localHtml, /客户端：连接远端主机/);
    assert.match(localHtml, /服务端：对外提供远程访问/);
    assert.match(localHtml, /data-testid="remote-server-config-target-badge"/);
    assert.match(localHtml, /正在配置：本机守护进程/);
    assert.match(localHtml, /data-testid="remote-tab-panel-client" hidden=""/);
    assert.doesNotMatch(localHtml, /data-testid="remote-tab-panel-server" hidden=""/);

    // 2. Desktop connected to remote host -> defaults to client tab + shows switch-back + remote server badge
    const profile = addServerProfile({ name: 'Tokyo VPS', url: 'http://100.64.0.77:4310', password: 'pw' });
    setActiveServerId(profile.id);
    const remoteHtml = renderToStaticMarkup(createElement(RemoteAccessSettingsSection));
    assert.match(remoteHtml, /已连接远端主机 Tokyo VPS \[Client\]/);
    assert.match(remoteHtml, /data-testid="role-header-switch-local-btn"/);
    assert.match(remoteHtml, /切换回本机守护进程/);
    assert.match(remoteHtml, /正在配置：远端主机 Tokyo VPS/);
    assert.doesNotMatch(remoteHtml, /data-testid="remote-tab-panel-client" hidden=""/);
    assert.match(remoteHtml, /data-testid="remote-tab-panel-server" hidden=""/);

    const envHtml = renderToStaticMarkup(createElement(SettingsEnvSwitcher));
    assert.match(envHtml, /data-testid="settings-env-role-badge"/);
    assert.match(envHtml, /Client · 远端/);
    assert.match(envHtml, /data-testid="settings-env-active-host"[^>]*>Tokyo VPS/);

    // 3. Pure mobile/web client disconnected with server tab selected -> shows connect-first empty state
    serverProfilesStore.reset();
    const pureEmptyServerHtml = renderToStaticMarkup(
      createElement(RemoteAccessSettingsSection, { pureClient: true, initialTab: 'server' }),
    );
    assert.match(pureEmptyServerHtml, /纯移动\/Web 客户端 \[Pure Client\]/);
    assert.match(pureEmptyServerHtml, /data-testid="remote-server-disconnected-empty"/);
    assert.match(pureEmptyServerHtml, /data-testid="goto-remote-client-tab-btn"/);
    assert.doesNotMatch(pureEmptyServerHtml, /data-testid="remote-listen-port-input"/);

    // 4. Direct RemoteRoleOverviewHeader check
    const headerHtml = renderToStaticMarkup(
      createElement(RemoteRoleOverviewHeader, {
        roleInfo: resolveCurrentDeviceRole({
          canHostLocal: true,
          activeServerId: profile.id,
          daemonBaseUrl: profile.url,
          activeServerName: profile.name,
        }),
        effectiveBaseUrl: profile.url,
        canHostLocal: true,
        onSwitchToLocal: () => undefined,
      }),
    );
    assert.match(headerHtml, /data-testid="remote-role-badge"[^>]*>Client</);
    assert.match(headerHtml, /data-testid="remote-role-endpoint"[^>]*>http:\/\/100\.64\.0\.77:4310/);
  });
});

describe('T157.4 CSS hygiene, <=500L/<=50L, CC<=10, erasableSyntaxOnly, and D7 budgets', () => {
  it('enforces zero backdrop-filter, valid tokens.css vars, and file/function/complexity budgets on all owned files', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const remoteCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/remote/remoteAccess.css'), 'utf8');
    assert.doesNotMatch(remoteCss, /backdrop-filter/i, 'remoteAccess.css must not use backdrop-filter');
    for (const match of remoteCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
      assert.ok(definedVars.has(match[1]), `Undefined CSS variable ${match[1]} in remoteAccess.css`);
    }

    const ownedFiles = [
      { rel: 'src/features/settings/remote/remoteAccessModel.ts', maxLines: 260 },
      { rel: 'src/features/settings/remote/RemoteRoleOverviewHeader.tsx', maxLines: 160 },
      { rel: 'src/features/settings/remote/RemoteAccessSettingsSection.tsx', maxLines: 440 },
      { rel: 'src/features/settings/remote/RemoteServersPanel.tsx', maxLines: 500 },
      { rel: 'src/features/settings/remote/remoteServersModel.ts', maxLines: 500 },
      { rel: 'src/features/settings/SettingsEnvSwitcher.tsx', maxLines: 500 },
    ];
    for (const { rel, maxLines } of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lines = countLines(content);
      assert.ok(lines <= maxLines, `${rel} exceeds ${maxLines} lines (${lines})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TS enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden parameter property in ${rel}`);
        }
        if (isFunctionLikeNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeds 50L (${end - start + 1})`);
          const cc = computeCyclomaticComplexity(node);
          assert.ok(cc <= 10, `${rel}:${start + 1} function exceeds CC 10 (${cc})`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
