/**
 * Purpose: Track T65 frontend verification suite for dynamic port cleanup, Desktop port sync, GroupSettings Danger Zone, and header More menu copy alignment.
 * Context: Verifies formatDaemonEndpoint, runtimeProcessControlModel, desktopPortSync, RemoteNetworkPanel 15173 warning, GroupSettingsDrawer danger zone, and ConversationHeaderBar copy.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t65-dynamic-port-and-group-delete-ui.test.ts`.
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
import { i18n } from '../src/i18n/index.ts';
import {
  buildDaemonStatusSnapshotData,
  formatDaemonEndpoint,
  formatDaemonExampleUrl,
} from '../src/features/settings/daemonSettingsModel.ts';
import { RUNTIME_SUPERVISOR_COPY } from '../src/features/sidebar/runtimeProcessControlModel.ts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  type ConversationRecord,
  type DaemonHealthSnapshot,
} from '../src/types/index.ts';
import {
  bootstrapWithDesktopPortSync,
  resolveDesktopSyncedDaemonUrl,
} from '../src/utils/desktopPortSync.ts';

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

function makeGroupConversation(overrides?: Partial<ConversationRecord>): ConversationRecord {
  return {
    id: 'conv-group-t65',
    kind: 'group',
    title: '核心研发讨论群',
    cwd: '/workspace/demo',
    replyMode: 'mentioned',
    keepAlive: true,
    members: [{ conversationId: 'conv-group-t65', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

describe('Track T65 Part A: Dynamic port propagation and :4310 cleanup', () => {
  it('resolves formatDaemonEndpoint from health.listenPort and window.location.host before fallback', () => {
    const customHealth = {
      ok: true,
      keepDaemonAlive: true,
      activeSessions: 0,
      latestSeq: 1,
      partnerCount: 1,
      listenPort: 5432,
      bindHost: '127.0.0.1',
    } as DaemonHealthSnapshot;

    assert.equal(formatDaemonEndpoint('', customHealth), 'localhost:5432');
    assert.equal(formatDaemonEndpoint('http://127.0.0.1:6789', customHealth), '127.0.0.1:6789');
    assert.equal(formatDaemonExampleUrl(customHealth, 4888), 'http://127.0.0.1:5432');
    assert.equal(formatDaemonExampleUrl(null, 4888), 'http://127.0.0.1:4888');

    const snapshot = buildDaemonStatusSnapshotData({
      connectionStatus: 'connected',
      daemonBaseUrl: '',
      health: customHealth,
      latestSeq: 1,
      partnerCount: 1,
      idleRelease: DEFAULT_IDLE_RELEASE_SETTINGS,
    });
    assert.ok(snapshot.daemonMetrics.some((row) => row.label === '网关端点' && row.value === 'localhost:5432'));

    const prevWindow = (globalThis as Record<string, unknown>).window;
    try {
      (globalThis as Record<string, unknown>).window = { location: { host: 'mbot.example.com:8443' } };
      assert.equal(formatDaemonEndpoint('', customHealth), 'mbot.example.com:8443');
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it('contains zero hardcoded :4310 in runtimeProcessControlModel', () => {
    const source = fs.readFileSync(
      path.join(WEB_UI_SRC, 'features/sidebar/runtimeProcessControlModel.ts'),
      'utf8',
    );
    assert.doesNotMatch(source, /:4310/);
    assert.doesNotMatch(RUNTIME_SUPERVISOR_COPY.alwaysAliveBanner, /:4310/);
  });

  it('syncs custom Desktop daemonUrl on startup while preserving explicit remote URLs', async () => {
    assert.equal(
      resolveDesktopSyncedDaemonUrl('http://127.0.0.1:4310', { daemonUrl: 'http://127.0.0.1:5432' }),
      'http://127.0.0.1:5432',
    );
    assert.equal(
      resolveDesktopSyncedDaemonUrl('', { daemonUrl: 'http://127.0.0.1:5432/' }),
      'http://127.0.0.1:5432',
    );
    assert.equal(
      resolveDesktopSyncedDaemonUrl('http://127.0.0.1:5432', { daemonUrl: 'http://127.0.0.1:5432' }),
      null,
    );
    assert.equal(
      resolveDesktopSyncedDaemonUrl('https://mbot.example.com', { daemonUrl: 'http://127.0.0.1:5432' }),
      null,
    );

    const calls: string[] = [];
    const synced = await bootstrapWithDesktopPortSync({
      win: { __TAURI_INTERNALS__: { invoke: async <T,>() => null as T } },
      fetchDesktopStatus: async () => ({
        daemonUrl: 'http://127.0.0.1:5432',
        daemonPort: 5432,
        daemonStatus: 'running',
        managedByDesktop: true,
        keepDaemonAlive: true,
        workspaceRoot: null,
        platform: 'macos',
      }),
      getCurrentBaseUrl: () => 'http://127.0.0.1:4310',
      setDaemonBaseUrl: async (url) => { calls.push(`set:${url}`); },
      bootstrap: async () => { calls.push('bootstrap'); },
    });
    assert.equal(synced, true);
    assert.deepEqual(calls, ['set:http://127.0.0.1:5432']);

    const remoteCalls: string[] = [];
    const skipped = await bootstrapWithDesktopPortSync({
      win: { __TAURI_INTERNALS__: { invoke: async <T,>() => null as T } },
      fetchDesktopStatus: async () => ({
        daemonUrl: 'http://127.0.0.1:5432',
        daemonPort: 5432,
        daemonStatus: 'running',
        managedByDesktop: true,
        keepDaemonAlive: true,
        workspaceRoot: null,
        platform: 'macos',
      }),
      getCurrentBaseUrl: () => 'https://mbot.example.com',
      setDaemonBaseUrl: async (url) => { remoteCalls.push(`set:${url}`); },
      bootstrap: async () => { remoteCalls.push('bootstrap'); },
    });
    assert.equal(skipped, false);
    assert.deepEqual(remoteCalls, ['bootstrap']);
  });

  it('shows non-blocking Vite 15173 port warning and uses fallbackPort in RemoteNetworkPanel', async () => {
    ensureTsxHooks();
    const { RemoteNetworkPanel } = await import('../src/features/settings/remote/RemoteNetworkPanel.tsx');
    const baseProps = {
      bindHost: '127.0.0.1' as const,
      allowedDomains: [],
      domainDraft: '',
      publicBaseUrl: '',
      copiedUrl: false,
      saving: false,
      restarting: false,
      networkError: null,
      networkFeedback: null,
      onPortChange: () => undefined,
      onBindHostChange: () => undefined,
      onDomainDraftChange: () => undefined,
      onAddDomain: () => undefined,
      onRemoveDomain: () => undefined,
      onPublicBaseUrlChange: () => undefined,
      onCopyRemoteUrl: () => undefined,
      onSaveNetwork: () => undefined,
      onSaveAndRestart: () => undefined,
    };
    const warnHtml = renderToStaticMarkup(
      createElement(RemoteNetworkPanel, { ...baseProps, portInput: '15173', fallbackPort: 5432 }),
    );
    assert.match(warnHtml, /data-testid="remote-port-vite-warning"/);
    assert.match(warnHtml, /15173/);

    const fallbackHtml = renderToStaticMarkup(
      createElement(RemoteNetworkPanel, { ...baseProps, portInput: '', fallbackPort: 5432 }),
    );
    assert.doesNotMatch(fallbackHtml, /data-testid="remote-port-vite-warning"/);
    assert.match(fallbackHtml, /127\.0\.0\.1:5432/);
  });
});

describe('Track T65 Part B: GroupSettingsDrawer Danger Zone & ConversationHeaderBar copy alignment', () => {
  it('renders Danger Zone with trash/restore and permanent delete controls in GroupSettingsDrawer', async () => {
    ensureTsxHooks();
    const { GroupSettingsDrawer } = await import('../src/features/chat/GroupSettingsDrawer.tsx');

    const activeHtml = renderToStaticMarkup(
      createElement(GroupSettingsDrawer, {
        open: true,
        docked: true,
        conversation: makeGroupConversation(),
        onClose: () => undefined,
        partners: [],
      }),
    );
    assert.match(activeHtml, /data-testid="group-settings-danger-zone"/);
    assert.match(activeHtml, /危险区域/);
    assert.match(activeHtml, /data-testid="group-settings-archive-btn"/);
    assert.match(activeHtml, /归档群聊/);
    assert.match(activeHtml, /data-testid="group-settings-trash-btn"/);
    assert.match(activeHtml, /移入垃圾篓/);
    assert.match(activeHtml, /data-testid="group-settings-delete-btn"/);
    assert.match(activeHtml, /彻底删除群聊/);
    assert.doesNotMatch(activeHtml, /data-testid="group-settings-restore-btn"/);

    const trashedHtml = renderToStaticMarkup(
      createElement(GroupSettingsDrawer, {
        open: true,
        docked: true,
        conversation: makeGroupConversation({ trashedAt: '2026-12-08T01:00:00.000Z' }),
        onClose: () => undefined,
        partners: [],
      }),
    );
    assert.match(trashedHtml, /data-testid="group-settings-danger-zone"/);
    assert.doesNotMatch(trashedHtml, /data-testid="group-settings-archive-btn"/);
    assert.match(trashedHtml, /data-testid="group-settings-restore-btn"/);
    assert.match(trashedHtml, /从垃圾篓还原/);
    assert.match(trashedHtml, /data-testid="group-settings-delete-btn"/);
    assert.doesNotMatch(trashedHtml, /data-testid="group-settings-trash-btn"/);
  });

  it('aligns ConversationHeaderBar group more-menu copy and wires GroupSettingsDangerZone store actions', () => {
    const headerSource = fs.readFileSync(
      path.join(WEB_UI_SRC, 'features/chat/ConversationHeaderBar.tsx'),
      'utf8',
    );
    assert.match(headerSource, /t\('header\.archiveConv'\)/);
    assert.match(headerSource, /t\('header\.moveToTrash'\)/);
    assert.match(headerSource, /t\('header\.restoreFromTrash'\)/);
    assert.match(headerSource, /t\('header\.deletePerm'\)/);
    assert.equal(i18n.t('chat:header.archiveGroup'), '归档群聊');
    assert.equal(i18n.t('chat:header.archiveConv'), '归档对话');
    assert.equal(i18n.t('chat:header.moveToTrash'), '移入垃圾篓');
    assert.equal(i18n.t('chat:header.restoreFromTrash'), '从垃圾篓还原');
    assert.equal(i18n.t('chat:header.deleteGroupPerm'), '彻底删除群聊');
    assert.equal(i18n.t('chat:header.deletePerm'), '彻底删除');

    const dangerSource = fs.readFileSync(
      path.join(WEB_UI_SRC, 'features/chat/GroupSettingsDangerZone.tsx'),
      'utf8',
    );
    assert.match(dangerSource, /daemonStore\.trashConversation\(conversation\.id\)/);
    assert.match(dangerSource, /daemonStore\.restoreConversation\(conversation\.id\)/);
    assert.match(dangerSource, /daemonStore\.deleteConversation\(conversation\.id,\s*\{\s*permanent:\s*true\s*\}\)/);
    assert.match(dangerSource, /chat:groupSettings\.trashedToast/);
    assert.match(dangerSource, /chat:groupSettings\.deletedToast/);
    assert.equal(i18n.t('chat:groupSettings.trashedToast'), '群聊已移入垃圾篓');
    assert.equal(i18n.t('chat:groupSettings.deletedToast'), '群聊已彻底删除');

    const inspectorCss = fs.readFileSync(
      path.join(WEB_UI_SRC, 'features/workspace-hub/rightInspector.css'),
      'utf8',
    );
    assert.doesNotMatch(inspectorCss, /calc\(var\(--z-modal[^)]*\)\s*\+/);
    assert.match(inspectorCss, /calc\(var\(--z-modal,\s*1000\)\s*-\s*10\)/);

    const globalCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/global.css'), 'utf8');
    assert.match(globalCss, /\.mbot-modal-scrim\s*\{[^}]*z-index:\s*calc\(var\(--z-modal,\s*1000\)\s*\+\s*50\)/s);
  });
});
