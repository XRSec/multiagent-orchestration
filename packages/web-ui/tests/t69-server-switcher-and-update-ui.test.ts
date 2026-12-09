/**
 * Purpose: Automated unit, SSR, transport, CSS token, and AST budget verification for Track T69 Part C.
 * Context: Tests serverProfilesStore, Bearer + SSE-ticket transport, desktopPortSync, RemoteServersPanel, ServerUpdateSection, DaemonSettingsSection remote mode, and SidebarFooterBar.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t69-server-switcher-and-update-ui.test.ts`.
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
import { createDaemonClient, DaemonApiError } from '../src/api/daemonClient.ts';
import {
  appendSseTicketParam,
  applyActiveServerAuthHeader,
  openAuthenticatedEventSource,
  requestSseTicket,
  shouldUseSseTicket,
} from '../src/api/remoteServerTransport.ts';
import { fetchRuntimeUpdateStatus, triggerRuntimeUpdate } from '../src/api/runtimeUpdateClient.ts';
import {
  switchToLocalServer,
  switchToRemoteServer,
  testRemoteServerConnection,
} from '../src/features/settings/remote/remoteServersModel.ts';
import { createInitialDaemonState } from '../src/store/daemonState.ts';
import { createSseController, type EventSourceLike } from '../src/store/daemonSse.ts';
import {
  addServerProfile,
  createServerProfilesStore,
  getActiveServerAuthHeader,
  LOCAL_SERVER_ID,
  normalizeServerUrl,
  removeServerProfile,
  SERVER_PROFILES_STORAGE_KEY,
  serverProfilesStore,
  setActiveServerId,
  validateServerUrl,
} from '../src/store/serverProfilesStore.ts';
import { setConnectionMode, type DesktopWindowLike } from '../src/utils/desktopBridge.ts';
import { bootstrapWithDesktopPortSync, resolveDesktopSyncedDaemonUrl } from '../src/utils/desktopPortSync.ts';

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

function createFakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

class MockEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

describe('T69 serverProfilesStore CRUD, persistence, and scoped Bearer auth', () => {
  it('validates and normalizes http(s) server URLs safely', () => {
    assert.equal(normalizeServerUrl('http://192.168.1.50:4310///'), 'http://192.168.1.50:4310');
    assert.deepEqual(validateServerUrl('https://mbot.example.com/'), { valid: true, url: 'https://mbot.example.com' });
    assert.equal(validateServerUrl('').valid, false);
    assert.equal(validateServerUrl('ftp://192.168.1.50:4310').valid, false);
    assert.equal(validateServerUrl('http://user:pass@192.168.1.50:4310').valid, false);
  });

  it('persists profiles in localStorage and scopes Bearer headers strictly to active host', () => {
    const storage = createFakeStorage();
    const store = createServerProfilesStore(storage);
    assert.equal(store.getState().activeServerId, LOCAL_SERVER_ID);
    assert.equal(store.isRemoteActive(), false);
    assert.equal(store.getAuthHeader('http://100.64.0.9:4310'), null);

    const added = store.addProfile({
      name: 'Linux VPS',
      url: 'http://100.64.0.9:4310/',
      password: 'secret-remote-password',
    });
    assert.equal(added.url, 'http://100.64.0.9:4310');
    assert.equal(store.setActiveServerId(added.id), added.id);
    assert.equal(store.isRemoteActive(), true);
    assert.equal(store.getAuthHeader('http://100.64.0.9:4310'), 'Bearer secret-remote-password');
    assert.equal(store.getAuthHeader('http://100.64.0.99:4310'), null);
    assert.equal(store.getAuthHeader(''), null);

    const persistedRaw = storage.getItem(SERVER_PROFILES_STORAGE_KEY);
    assert.ok(persistedRaw);
    const rehydrated = createServerProfilesStore(storage);
    assert.equal(rehydrated.getState().activeServerId, added.id);
    assert.equal(rehydrated.getActiveProfile()?.name, 'Linux VPS');

    rehydrated.updateProfile(added.id, { name: 'Mac Studio' });
    assert.equal(rehydrated.getActiveProfile()?.name, 'Mac Studio');

    assert.equal(rehydrated.removeProfile(added.id), true);
    assert.equal(rehydrated.getState().activeServerId, LOCAL_SERVER_ID);
    assert.equal(rehydrated.isRemoteActive(), false);
  });
});

describe('T69 Cross-origin Bearer transport, SSE ticket flow, and Desktop sync', () => {
  it('injects Bearer header only for matching active remote URL and exchanges SSE tickets', async (t) => {
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const profile = addServerProfile({
      name: 'Tailscale Host',
      url: 'http://100.64.0.12:4310',
      password: 'pw-tailscale',
    });
    setActiveServerId(profile.id);

    const remoteHeaders = applyActiveServerAuthHeader(new Headers(), 'http://100.64.0.12:4310');
    assert.equal(remoteHeaders.get('Authorization'), 'Bearer pw-tailscale');
    const otherHeaders = applyActiveServerAuthHeader(new Headers(), 'http://127.0.0.1:4310');
    assert.equal(otherHeaders.get('Authorization'), null);

    assert.equal(shouldUseSseTicket('http://100.64.0.12:4310', getActiveServerAuthHeader('http://100.64.0.12:4310')), true);
    assert.equal(shouldUseSseTicket('http://100.64.0.12:4310', null), false);
    assert.equal(
      appendSseTicketParam('http://100.64.0.12:4310/api/events?afterSeq=5', 'tkt_abc'),
      'http://100.64.0.12:4310/api/events?afterSeq=5&sseTicket=tkt_abc',
    );

    const seen: Array<{ url: string; auth: string | null }> = [];
    const ticket = await requestSseTicket('http://100.64.0.12:4310', 'Bearer pw-tailscale', async (input, init) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('Authorization') });
      return new Response(JSON.stringify({ ok: true, data: { ticket: 'tkt_1', expiresAt: '2026-12-09T03:00:00Z' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    assert.equal(ticket.ticket, 'tkt_1');
    assert.deepEqual(seen, [{ url: 'http://100.64.0.12:4310/api/auth/sse-ticket', auth: 'Bearer pw-tailscale' }]);

    const openedUrls: string[] = [];
    await new Promise<void>((resolve, reject) => {
      openAuthenticatedEventSource({
        eventsUrl: 'http://100.64.0.12:4310/api/events?afterSeq=9',
        baseUrl: 'http://100.64.0.12:4310',
        makeEventSource: (url) => { openedUrls.push(url); return new MockEventSource(url); },
        onOpened: () => resolve(),
        onTicketError: reject,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: { ticket: 'tkt_2', expiresAt: '2026-12-09T03:00:00Z' } })),
      });
    });
    assert.deepEqual(openedUrls, ['http://100.64.0.12:4310/api/events?afterSeq=9&sseTicket=tkt_2']);

    let controllerEsCount = 0;
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, data: { ticket: `tkt_${++controllerEsCount}`, expiresAt: '2026-12-09T03:00:00Z' } }));

    const ctrlUrls: string[] = [];
    let state = createInitialDaemonState({ daemonBaseUrl: 'http://100.64.0.12:4310' });
    const client = createDaemonClient('http://100.64.0.12:4310');
    const sseCtrl = createSseController(
      () => client,
      () => state,
      (updater) => { state = updater(state); },
      (url) => { ctrlUrls.push(url); return new MockEventSource(url); },
      { scheduleTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>, clearTimeoutFn: () => undefined },
    );
    sseCtrl.connectSse(12);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ctrlUrls, ['http://100.64.0.12:4310/api/events?afterSeq=12&sseTicket=tkt_1']);
    sseCtrl.disconnectSse();
  });

  it('invokes set_connection_mode IPC and preserves remoteServerUrl during desktopPortSync', async (t) => {
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const ipcCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const mockWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
          ipcCalls.push({ cmd, args });
          return {
            daemonUrl: String(args?.remoteUrl || 'http://127.0.0.1:4310'),
            daemonStatus: 'running',
            managedByDesktop: args?.mode !== 'remote',
            keepDaemonAlive: true,
            workspaceRoot: null,
            platform: 'macos',
            connectionMode: args?.mode as 'local' | 'remote',
            remoteServerUrl: (args?.remoteUrl as string | null) ?? null,
            remoteServerName: (args?.remoteName as string | null) ?? null,
          } as T;
        },
      },
    };
    const res = await setConnectionMode('remote', 'http://100.64.0.20:4310', 'Ubuntu Box', mockWin);
    assert.equal(res?.connectionMode, 'remote');
    assert.deepEqual(ipcCalls, [
      { cmd: 'set_connection_mode', args: { mode: 'remote', remoteUrl: 'http://100.64.0.20:4310', remoteName: 'Ubuntu Box' } },
    ]);

    assert.equal(
      resolveDesktopSyncedDaemonUrl('http://127.0.0.1:4310', {
        daemonUrl: 'http://127.0.0.1:4310',
        connectionMode: 'remote',
        remoteServerUrl: 'http://100.64.0.20:4310/',
      }),
      'http://100.64.0.20:4310',
    );

    const syncedUrls: string[] = [];
    const didSync = await bootstrapWithDesktopPortSync({
      win: mockWin,
      fetchDesktopStatus: async () => ({
        daemonUrl: 'http://100.64.0.20:4310',
        daemonStatus: 'running',
        managedByDesktop: false,
        keepDaemonAlive: true,
        workspaceRoot: null,
        platform: 'macos',
        connectionMode: 'remote',
        remoteServerUrl: 'http://100.64.0.20:4310',
        remoteServerName: 'Ubuntu Box',
      }),
      getCurrentBaseUrl: () => 'http://127.0.0.1:4310',
      setDaemonBaseUrl: async (url) => { syncedUrls.push(url); },
      bootstrap: async () => undefined,
    });
    assert.equal(didSync, true);
    assert.deepEqual(syncedUrls, ['http://100.64.0.20:4310']);
    assert.equal(serverProfilesStore.getActiveProfile()?.name, 'Ubuntu Box');
  });
});

describe('T69 RemoteServersPanel, ServerUpdateSection, DaemonSettingsSection, and SidebarFooterBar UI', () => {
  it('tests remote connections, executes switchToRemoteServer/switchToLocalServer, and handles 409 update errors', async (t) => {
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const okProbe = await testRemoteServerConnection(
      { url: 'http://100.64.0.30:4310', password: 'good' },
      {
        fetchImpl: async (input) => {
          const pathName = new URL(String(input)).pathname;
          if (pathName === '/api/health') return new Response(JSON.stringify({ ok: true, data: { version: '0.9.1' } }), { status: 200 });
          return new Response(JSON.stringify({ ok: true, data: { authenticated: true, isLocal: false, passwordConfigured: true } }), { status: 200 });
        },
        now: (() => { let n = 100; return () => { n += 12; return n; }; })(),
      },
    );
    assert.equal(okProbe.ok, true);
    assert.equal(okProbe.status, 'authenticated');
    assert.match(okProbe.message, /已认证/);

    const badPwdProbe = await testRemoteServerConnection(
      { url: 'http://100.64.0.30:4310', password: 'wrong' },
      {
        fetchImpl: async (input) => {
          const pathName = new URL(String(input)).pathname;
          if (pathName === '/api/health') return new Response(JSON.stringify({ ok: false }), { status: 401 });
          return new Response(JSON.stringify({ ok: true, data: { authenticated: false, isLocal: false, passwordConfigured: true } }), { status: 200 });
        },
      },
    );
    assert.equal(badPwdProbe.ok, false);
    assert.equal(badPwdProbe.status, 'invalid_password');

    const profile = addServerProfile({ name: 'VPS', url: 'http://100.64.0.30:4310', password: 'good' });
    const actions: string[] = [];
    await switchToRemoteServer(profile, {
      isDesktop: true,
      loginRemote: async (u) => { actions.push(`login:${u}`); },
      setDesktopMode: async (m, u) => { actions.push(`mode:${m}:${u}`); return null; },
      setDaemonBaseUrl: async (u) => { actions.push(`base:${u}`); },
      bootstrap: async () => { actions.push('bootstrap'); },
    });
    assert.equal(serverProfilesStore.getState().activeServerId, profile.id);
    assert.deepEqual(actions, [
      'login:http://100.64.0.30:4310',
      'mode:remote:http://100.64.0.30:4310',
      'base:http://100.64.0.30:4310',
      'bootstrap',
    ]);

    const localTarget = await switchToLocalServer({
      isDesktop: true,
      setDesktopMode: async (m) => ({
        daemonUrl: 'http://127.0.0.1:4555',
        daemonStatus: 'running',
        managedByDesktop: true,
        keepDaemonAlive: true,
        workspaceRoot: null,
        platform: 'macos',
        connectionMode: m,
      }),
      setDaemonBaseUrl: async (u) => { actions.push(`local-base:${u}`); },
      bootstrap: async () => { actions.push('local-boot'); },
    });
    assert.equal(localTarget, 'http://127.0.0.1:4555');
    assert.equal(serverProfilesStore.getState().activeServerId, LOCAL_SERVER_ID);

    const status = await fetchRuntimeUpdateStatus('http://127.0.0.1:4555', async () =>
      new Response(JSON.stringify({
        ok: true,
        data: {
          version: '0.1.0', hostname: 'linux-vps', platform: 'linux', nodeVersion: 'v22.18.0',
          gitBranch: 'main', gitCommit: 'abc1234', gitDirty: false, webUiBuiltAt: '2026-12-09T00:00:00Z', updating: false, lastUpdate: null,
        },
      })),
    );
    assert.equal(status.hostname, 'linux-vps');

    await assert.rejects(
      () => triggerRuntimeUpdate('http://127.0.0.1:4555', { pull: true }, async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'WORKTREE_DIRTY', message: 'Dirty tree' } }), { status: 409 }),
      ),
      (err: unknown) => err instanceof DaemonApiError && err.code === 'WORKTREE_DIRTY' && err.status === 409,
    );
  });

  it('SSR renders RemoteServersPanel, DaemonSettingsSection remote awareness, ServerUpdateSection, and SidebarFooterBar', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    t.after(() => { serverProfilesStore.reset(); });

    const [
      { RemoteAccessSettingsSection },
      { RemoteServersPanel },
      { DaemonSettingsSection },
      { ServerUpdateSection },
      { SidebarFooterBar },
    ] = await Promise.all([
      import('../src/features/settings/remote/RemoteAccessSettingsSection.tsx'),
      import('../src/features/settings/remote/RemoteServersPanel.tsx'),
      import('../src/features/settings/DaemonSettingsSection.tsx'),
      import('../src/features/settings/ServerUpdateSection.tsx'),
      import('../src/features/sidebar/SidebarFooterBar.tsx'),
    ]);

    const profile = addServerProfile({ name: 'Prod Linux', url: 'http://100.64.0.88:4310', password: 'pw' });
    const panelHtml = renderToStaticMarkup(createElement(RemoteServersPanel));
    assert.match(panelHtml, /data-testid="remote-servers-panel"/);
    assert.match(panelHtml, /data-testid="server-row-local"/);
    assert.match(panelHtml, new RegExp(`data-testid="server-row-${profile.id}"`));
    assert.match(panelHtml, /data-testid="remote-server-form"/);
    assert.match(panelHtml, /测试连接/);
    assert.match(panelHtml, /切换连接/);

    const remoteTabHtml = renderToStaticMarkup(createElement(RemoteAccessSettingsSection));
    assert.match(remoteTabHtml, /data-testid="remote-servers-panel"/);
    assert.match(remoteTabHtml, /data-testid="future-shell-group-guest-invite"/);
    assert.doesNotMatch(remoteTabHtml, /data-testid="future-shell-remote-server"/);

    // Local mode DaemonSettingsSection keeps quit-persistence toggles and renders ServerUpdateSection
    const localDaemonHtml = renderToStaticMarkup(createElement(DaemonSettingsSection));
    assert.match(localDaemonHtml, /data-testid="toggle-keep-daemon-alive"/);
    assert.match(localDaemonHtml, /data-testid="toggle-keep-broker-alive"/);
    assert.match(localDaemonHtml, /data-testid="open-log-btn"/);
    assert.match(localDaemonHtml, /data-testid="server-update-section"/);

    // Remote mode hides local quit-persistence toggles & Finder open-log-btn, shows notice, updates footer pill
    setActiveServerId(profile.id);
    const remoteDaemonHtml = renderToStaticMarkup(createElement(DaemonSettingsSection));
    assert.doesNotMatch(remoteDaemonHtml, /data-testid="toggle-keep-daemon-alive"/);
    assert.doesNotMatch(remoteDaemonHtml, /data-testid="toggle-keep-broker-alive"/);
    assert.doesNotMatch(remoteDaemonHtml, /data-testid="open-log-btn"/);
    assert.match(remoteDaemonHtml, /data-testid="copy-log-path-btn"/);
    assert.match(remoteDaemonHtml, /data-testid="remote-daemon-lifecycle-notice"/);
    assert.match(remoteDaemonHtml, /关闭本机 App 不会停止远端服务/);
    assert.match(remoteDaemonHtml, /data-testid="server-update-section"/);

    const footerHtml = renderToStaticMarkup(
      createElement(SidebarFooterBar, {
        settingsActive: false,
        connectionStatus: 'connected',
        health: null,
        theme: 'light',
        onToggleSettings: () => undefined,
        onToggleTheme: () => undefined,
        onCollapseSidebar: () => undefined,
      }),
    );
    assert.match(footerHtml, /data-testid="sidebar-connection-status"/);
    assert.match(footerHtml, /远程 · Prod Linux/);

    const dirtyUpdateHtml = renderToStaticMarkup(
      createElement(ServerUpdateSection, {
        daemonBaseUrl: 'http://100.64.0.88:4310',
        daemonPid: 999,
        initialStatus: {
          version: '0.9.2',
          hostname: 'prod-box',
          platform: 'linux',
          nodeVersion: 'v22.18.0',
          gitBranch: 'main',
          gitCommit: 'deadbeef1234',
          gitDirty: true,
          webUiBuiltAt: '2026-12-09T01:00:00Z',
          updating: false,
          lastUpdate: null,
        },
      }),
    );
    assert.match(dirtyUpdateHtml, /prod-box · v0\.9\.2 · main @ deadbeef/);
    assert.match(dirtyUpdateHtml, /工作区有未提交修改/);
    assert.match(dirtyUpdateHtml, /disabled=""[^>]*data-testid="server-pull-update-btn"|data-testid="server-pull-update-btn"[^>]*disabled=""/);
  });

  it('enforces CSS tokens, <= 500L/<= 50L budgets, and D7 cleanliness on all T69 files', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const relCss of ['features/settings/remote/remoteAccess.css', 'features/settings/daemonSettings.css']) {
      const content = fs.readFileSync(path.join(WEB_UI_SRC, relCss), 'utf8');
      for (const match of content.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
        assert.ok(definedVars.has(match[1]), `Undefined CSS variable ${match[1]} in ${relCss}`);
      }
    }

    const ownedFiles = [
      'src/store/serverProfilesStore.ts',
      'src/api/remoteServerTransport.ts',
      'src/api/runtimeUpdateClient.ts',
      'src/api/daemonClient.ts',
      'src/api/remoteAuthClient.ts',
      'src/api/runtimeControlClient.ts',
      'src/store/daemonSse.ts',
      'src/utils/desktopBridge.ts',
      'src/utils/desktopPortSync.ts',
      'src/features/settings/remote/RemoteServersPanel.tsx',
      'src/features/settings/remote/RemoteServerForm.tsx',
      'src/features/settings/remote/remoteServersModel.ts',
      'src/features/settings/remote/RemoteAccessSettingsSection.tsx',
      'src/features/settings/remote/RemoteAuthPanel.tsx',
      'src/features/settings/ServerUpdateSection.tsx',
      'src/features/settings/DaemonSettingsSection.tsx',
      'src/features/sidebar/SidebarFooterBar.tsx',
    ];
    for (const rel of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
