/**
 * Purpose: Automated UI, SSR, contract, and CSS token verification for Track T63 Remote Access Phase 1 + Phase 2/3 shells.
 * Context: Verifies SettingsView 'remote' tab, RemoteAccessSettingsSection, RemoteLoginGate, GroupSettingsDrawer Phase 3 anchor, and tokens.css hygiene.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t63-remote-access-ui.test.ts` or `npm run verify`.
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
  generateStrongRemotePassword,
  resolveEffectiveRemoteUrl,
  validateListenPortInput,
} from '../src/features/settings/remote/remoteAccessModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  createDefaultWorkbenchSettings,
  mergeWorkbenchSettings,
  normalizeWorkbenchSettings,
  type ConversationRecord,
  type RemoteAuthStatusResponse,
  type SettingsTabId,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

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

function makeRemoteStatus(overrides?: Partial<RemoteAuthStatusResponse>): RemoteAuthStatusResponse {
  return {
    authenticated: false,
    isLocal: false,
    passwordConfigured: true,
    remoteEnabled: true,
    publicBaseUrl: 'https://mbot.example.com',
    listenPort: 4310,
    bindHost: '127.0.0.1',
    allowedDomains: ['mbot.example.com'],
    futureShells: { remoteServerClient: 'planned', groupGuestInvite: 'planned' },
    ...overrides,
  };
}

describe('Track T63: Remote Access Settings UI, Password-Only Login Gate & Phase 2/3 Shells', () => {
  it('mounts the remote tab in SettingsView and renders Phase 1 controls + Phase 2/3 shells', async () => {
    ensureTsxHooks();
    const { SettingsView } = await import('../src/features/settings/SettingsView.tsx');
    const tabId: SettingsTabId = 'remote';
    const prevTab = daemonStore.getState().activeSettingsTab;
    try {
      daemonStore.setActiveSettingsTab(tabId);
      const html = renderToStaticMarkup(createElement(SettingsView));
      assert.match(html, /远程访问/);
      assert.match(html, /data-testid="remote-access-settings-section"/);
      assert.match(html, /data-testid="remote-listen-port-input"/);
      assert.match(html, /data-testid="remote-bind-host-control"/);
      assert.match(html, /data-testid="remote-allowed-domain-input"/);
      assert.match(html, /data-testid="remote-public-url-input"/);
      assert.match(html, /data-testid="copy-remote-url-btn"/);
      assert.match(html, /data-testid="remote-password-input"/);
      assert.match(html, /data-testid="remote-generate-pair-link-btn"/);
      assert.match(html, /data-testid="remote-servers-panel"/);
      assert.match(html, /服务器连接与切换/);
      assert.match(html, /data-testid="remote-future-shells"/);
      assert.match(html, /群聊外部访客邀请/);
      assert.match(html, /Phase 3 · 即将支持/);
    } finally {
      daemonStore.setActiveSettingsTab(prevTab);
    }
  });

  it('renders password-only RemoteLoginGate (zero username field) when remote & unauthenticated, and bypasses when local or authenticated', async () => {
    ensureTsxHooks();
    const {
      RemoteLoginGate,
      extractPairCodeFromSearch,
      isLoopbackBrowserLocation,
      stripPairParamFromUrl,
    } = await import('../src/features/auth/RemoteLoginGate.tsx');

    const lockedHtml = renderToStaticMarkup(
      createElement(RemoteLoginGate, {
        initialStatus: makeRemoteStatus({ authenticated: false, isLocal: false, passwordConfigured: true }),
        children: createElement('div', { 'data-testid': 'workbench-root' }, 'Workbench'),
      }),
    );
    assert.match(lockedHtml, /data-testid="remote-login-gate"/);
    assert.match(lockedHtml, /data-testid="remote-login-password-input"/);
    assert.doesNotMatch(lockedHtml, /data-testid="workbench-root"/);
    assert.doesNotMatch(lockedHtml, /type="email"|name="username"|autoComplete="username"/i);

    const noPwdHtml = renderToStaticMarkup(
      createElement(RemoteLoginGate, {
        initialStatus: makeRemoteStatus({ authenticated: false, isLocal: false, passwordConfigured: false }),
        children: createElement('div', { 'data-testid': 'workbench-root' }, 'Workbench'),
      }),
    );
    assert.match(noPwdHtml, /data-testid="remote-password-not-set"/);

    const localHtml = renderToStaticMarkup(
      createElement(RemoteLoginGate, {
        initialStatus: makeRemoteStatus({ authenticated: true, isLocal: true }),
        children: createElement('div', { 'data-testid': 'workbench-root' }, 'Workbench'),
      }),
    );
    assert.match(localHtml, /data-testid="workbench-root"/);
    assert.doesNotMatch(localHtml, /data-testid="remote-login-gate"/);

    assert.equal(isLoopbackBrowserLocation({ protocol: 'http:', hostname: '127.0.0.1' }), true);
    assert.equal(isLoopbackBrowserLocation({ protocol: 'https:', hostname: 'mbot.example.com' }), false);
    assert.equal(extractPairCodeFromSearch('?pair=abc123&conv=1'), 'abc123');
    assert.equal(stripPairParamFromUrl('https://mbot.example.com/?pair=abc123&conv=1#top'), '/?conv=1#top');
  });

  it('renders Phase 3 guest invite anchor inside GroupSettingsDrawer and validates pure helpers', async () => {
    ensureTsxHooks();
    const { GroupSettingsDrawer } = await import('../src/features/chat/GroupSettingsDrawer.tsx');
    const { RemoteAccessSettingsSection } = await import('../src/features/settings/remote/RemoteAccessSettingsSection.tsx');

    const conv: ConversationRecord = {
      id: 'conv_t63_group',
      kind: 'group',
      title: 'MBot 核心开发群',
      replyMode: 'mentioned',
      cwd: '/tmp/ws',
      keepAlive: true,
      members: [{ conversationId: 'conv_t63_group', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };
    const drawerHtml = renderToStaticMarkup(
      createElement(GroupSettingsDrawer, { open: true, conversation: conv, onClose: () => {}, docked: true }),
    );
    assert.match(drawerHtml, /data-testid="group-settings-guest-invite-shell"/);
    assert.match(drawerHtml, /外部访客邀请/);
    assert.match(drawerHtml, /即将支持/);

    assert.deepEqual(validateListenPortInput('4310'), { valid: true, port: 4310 });
    assert.equal(validateListenPortInput('80').valid, false);
    assert.deepEqual(resolveEffectiveRemoteUrl({ publicBaseUrl: 'https://mbot.example.com/', listenPort: 4310 }), {
      url: 'https://mbot.example.com',
      isPublic: true,
    });
    assert.equal(generateStrongRemotePassword(20).length, 20);

    const defaults = createDefaultWorkbenchSettings();
    assert.equal(defaults.remoteAccess.listenPort, 4310);
    const merged = mergeWorkbenchSettings(defaults, {
      remoteAccess: { listenPort: 4888, allowedDomains: ['MBot.Test'], password: 'abc' },
    });
    assert.equal(normalizeWorkbenchSettings(merged).remoteAccess.listenPort, 4888);
    assert.deepEqual(normalizeWorkbenchSettings(merged).remoteAccess.allowedDomains, ['mbot.test']);
    assert.equal(normalizeWorkbenchSettings(merged).remoteAccess.password, 'abc');
    assert.ok(renderToStaticMarkup(createElement(RemoteAccessSettingsSection)).includes('mbot-remote-page'));
  });

  it('uses only CSS custom properties defined in tokens.css for remoteAccess.css and remoteLoginGate.css', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const cssFiles = [
      path.join(WEB_UI_SRC, 'features/settings/remote/remoteAccess.css'),
      path.join(WEB_UI_SRC, 'features/auth/remoteLoginGate.css'),
    ];
    for (const file of cssFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const usedVars = [...content.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((m) => m[1]);
      assert.ok(usedVars.length > 0, `Expected CSS tokens in ${path.basename(file)}`);
      const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
      assert.deepEqual(undefinedVars, [], `Undefined CSS variables in ${path.basename(file)}: ${undefinedVars.join(', ')}`);
    }
  });
});
