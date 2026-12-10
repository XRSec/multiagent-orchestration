/**
 * Purpose: Verification suite for Track T75 (SettingsView/main DaemonErrorBanner titlebar clearance + RightInspector conversation auto-sync).
 * Context: Runs deterministically under Node >= 22.18 type stripping with TSX registerHooks, mock fetch/SSE, and react-dom/server.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t75-titlebar-banner-and-inspector-sync.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getPartnerDrawerId, openPartnerSettingsDrawer } from '../src/features/partners/partnerNavTarget.ts';
import {
  getRightInspectorTarget,
  observeActiveConversationForRightInspector,
  openGroupSettingsPane,
  reconcileRightInspectorOnConversationChange,
  resetRightInspectorForTest,
  type RightInspectorConversationLike,
} from '../src/features/workspace-hub/rightInspectorStore.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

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

function createMockFetch(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
): typeof globalThis.fetch {
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  return async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length });
    if (pathname === '/api/partners') return jsonOk(partners);
    if (pathname === '/api/conversations') return jsonOk(convs);
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/settings') return jsonOk({});
    return jsonOk({});
  };
}

async function mountMockStore(cleanup: (fn: () => void) => void): Promise<void> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  globalThis.fetch = createMockFetch([], []);
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
}

const SAMPLE_CONVERSATIONS: readonly RightInspectorConversationLike[] = [
  { id: 'groupA', kind: 'group', dedicatedPartnerId: null },
  { id: 'groupB', kind: 'group', dedicatedPartnerId: null },
  { id: 'partnerA-dm', kind: 'group', dedicatedPartnerId: 'partnerA' },
  { id: 'partnerB-dm', kind: 'group', dedicatedPartnerId: 'partnerB' },
  { id: 'plain-dm', kind: 'dm', dedicatedPartnerId: null },
];

test('Test 1: SettingsView renders SettingsTopBar strictly before errorBanner and errorBanner before .mbot-settings-body', async (t) => {
  ensureTsxHooks();
  await mountMockStore((fn) => t.after(fn));

  const [{ createElement }, { renderToStaticMarkup }, { SettingsView }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/SettingsView.tsx'),
  ]);

  const SettingsViewComponent = SettingsView as import('react').ComponentType<{
    readonly errorBanner?: import('react').ReactNode;
  }>;

  const html = renderToStaticMarkup(
    createElement(SettingsViewComponent, {
      errorBanner: createElement(
        'div',
        { className: 'mbot-shell__error-banner', role: 'alert' },
        'Load failed',
      ),
    }),
  );

  const topbarIdx = html.indexOf('<header class="mbot-settings-topbar" data-tauri-drag-region=""');
  const bannerIdx = html.indexOf('<div class="mbot-shell__error-banner" role="alert">Load failed</div>');
  const bodyIdx = html.indexOf('<div class="mbot-settings-body">');

  assert.notEqual(topbarIdx, -1, 'Expected SettingsTopBar with data-tauri-drag-region=""');
  assert.notEqual(bannerIdx, -1, 'Expected injected errorBanner in SettingsView output');
  assert.notEqual(bodyIdx, -1, 'Expected .mbot-settings-body in SettingsView output');
  assert.ok(topbarIdx < bannerIdx, 'Expected SettingsTopBar strictly before errorBanner');
  assert.ok(bannerIdx < bodyIdx, 'Expected errorBanner strictly before .mbot-settings-body');

  const cleanHtml = renderToStaticMarkup(createElement(SettingsView));
  assert.equal(cleanHtml.includes('mbot-shell__error-banner'), false);
});

test('Test 2: App.tsx passes errorBanner into SettingsView and enables dragRegion on main DaemonErrorBanner', () => {
  const appSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'App.tsx'), 'utf8');

  const daemonBannerFn = appSrc.match(/function DaemonErrorBanner\([\s\S]*?\n\}\n/)?.[0] ?? '';
  assert.ok(daemonBannerFn.length > 0, 'Expected DaemonErrorBanner in App.tsx');
  assert.match(daemonBannerFn, /dragRegion\s*=\s*false/);
  assert.match(daemonBannerFn, /data-tauri-drag-region=\{dragRegion\s*\?\s*''\s*:\s*undefined\}/);

  const settingsLayerFn = appSrc.match(/function FullscreenSettingsLayer\([\s\S]*?\n\}\n/)?.[0] ?? '';
  assert.ok(settingsLayerFn.length > 0, 'Expected FullscreenSettingsLayer in App.tsx');
  assert.match(
    settingsLayerFn,
    /<SettingsView\s+errorBanner=\{lastError\s*\?\s*<DaemonErrorBanner\s+message=\{lastError\}\s*\/>\s*:\s*null\}\s*\/>/,
  );
  assert.doesNotMatch(settingsLayerFn, /<DaemonErrorBanner[\s\S]*<SettingsView/);

  const mainSection = appSrc.match(/<main className="mbot-shell__main"[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.ok(mainSection.length > 0, 'Expected <main className="mbot-shell__main"> in App.tsx');
  assert.match(mainSection, /<DaemonErrorBanner\s+message=\{s\.mainError\}\s+dragRegion\s*\/>/);
});

test('Test 3: CSS enforces 78px collapsed overlay clearance, drag region on main error banner, and no-drag on button', () => {
  const globalCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/global.css'), 'utf8');
  const peekCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarPeek.css'), 'utf8');

  assert.match(globalCss, /\.mbot-shell__error-banner\s*\{[^}]*min-height:\s*38px;/);
  assert.match(
    peekCss,
    /\[data-desktop-titlebar='overlay'\]\s+\.mbot-shell--collapsed:not\(\.mbot-shell--mobile\)\s+\.mbot-shell__error-banner\s*\{[^}]*padding-left:\s*78px;/,
  );
  assert.match(
    peekCss,
    /\[data-desktop-titlebar='overlay'\]\s+\.mbot-shell__main\s*>\s*\.mbot-shell__error-banner\s*\{[^}]*min-height:\s*38px;[^}]*-webkit-app-region:\s*drag;/,
  );
  assert.match(
    peekCss,
    /\[data-desktop-titlebar='overlay'\]\s+\.mbot-shell__main\s*>\s*\.mbot-shell__error-banner\s+button\s*\{[^}]*-webkit-app-region:\s*no-drag;/,
  );
});

test('Test 4: reconcileRightInspectorOnConversationChange handles all group and partner transitions', () => {
  assert.equal(reconcileRightInspectorOnConversationChange(null, 'groupA', SAMPLE_CONVERSATIONS), null);

  assert.deepEqual(
    reconcileRightInspectorOnConversationChange(
      { kind: 'group-settings', conversationId: 'groupA' },
      'groupB',
      SAMPLE_CONVERSATIONS,
    ),
    { kind: 'group-settings', conversationId: 'groupB' },
  );

  assert.equal(
    reconcileRightInspectorOnConversationChange(
      { kind: 'group-settings', conversationId: 'groupA' },
      'partnerA-dm',
      SAMPLE_CONVERSATIONS,
    ),
    null,
  );

  assert.equal(
    reconcileRightInspectorOnConversationChange(
      { kind: 'group-settings', conversationId: 'groupA' },
      'plain-dm',
      SAMPLE_CONVERSATIONS,
    ),
    null,
  );

  assert.equal(
    reconcileRightInspectorOnConversationChange(
      { kind: 'group-settings', conversationId: 'groupA' },
      null,
      SAMPLE_CONVERSATIONS,
    ),
    null,
  );

  assert.equal(
    reconcileRightInspectorOnConversationChange(
      { kind: 'partner-settings', partnerId: 'partnerA' },
      'groupA',
      SAMPLE_CONVERSATIONS,
    ),
    null,
  );

  assert.equal(
    reconcileRightInspectorOnConversationChange(
      { kind: 'partner-settings', partnerId: 'partnerA' },
      null,
      SAMPLE_CONVERSATIONS,
    ),
    null,
  );

  assert.deepEqual(
    reconcileRightInspectorOnConversationChange(
      { kind: 'partner-settings', partnerId: 'partnerA' },
      'partnerB-dm',
      SAMPLE_CONVERSATIONS,
    ),
    { kind: 'partner-settings', partnerId: 'partnerB' },
  );

  assert.deepEqual(
    reconcileRightInspectorOnConversationChange(
      { kind: 'partner-settings', partnerId: 'partnerA' },
      'partnerA-dm',
      SAMPLE_CONVERSATIONS,
    ),
    { kind: 'partner-settings', partnerId: 'partnerA' },
  );
});

test('Test 5: observeActiveConversationForRightInspector preserves initial/sidebar gear opens and syncs on conversation change', (t) => {
  resetRightInspectorForTest();
  t.after(() => resetRightInspectorForTest());

  // Initial mount never clobbers an already-open inspector
  openGroupSettingsPane('groupA');
  assert.deepEqual(
    observeActiveConversationForRightInspector('groupA', SAMPLE_CONVERSATIONS),
    { kind: 'group-settings', conversationId: 'groupA' },
  );

  // Clicking gear icon on unselected groupB without changing activeConversationId keeps groupB open
  openGroupSettingsPane('groupB');
  assert.deepEqual(
    observeActiveConversationForRightInspector('groupA', SAMPLE_CONVERSATIONS),
    { kind: 'group-settings', conversationId: 'groupB' },
  );

  // Switching groupA -> null (Home) closes group settings
  assert.equal(observeActiveConversationForRightInspector(null, SAMPLE_CONVERSATIONS), null);
  assert.equal(getRightInspectorTarget(), null);

  // Switching groupA -> groupB syncs open group settings to groupB
  openGroupSettingsPane('groupA');
  observeActiveConversationForRightInspector('groupA', SAMPLE_CONVERSATIONS);
  assert.deepEqual(
    observeActiveConversationForRightInspector('groupB', SAMPLE_CONVERSATIONS),
    { kind: 'group-settings', conversationId: 'groupB' },
  );
  assert.deepEqual(getRightInspectorTarget(), { kind: 'group-settings', conversationId: 'groupB' });

  // Switching partnerA chat -> partnerB chat syncs getPartnerDrawerId() to partnerB
  resetRightInspectorForTest();
  openPartnerSettingsDrawer('partnerA');
  observeActiveConversationForRightInspector('partnerA-dm', SAMPLE_CONVERSATIONS);
  observeActiveConversationForRightInspector('partnerB-dm', SAMPLE_CONVERSATIONS);
  assert.equal(getPartnerDrawerId(), 'partnerB');
  assert.deepEqual(getRightInspectorTarget(), { kind: 'partner-settings', partnerId: 'partnerB' });

  const hostSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/workspace-hub/RightInspectorPaneHost.tsx'), 'utf8');
  assert.match(hostSrc, /observeActiveConversationForRightInspector\(activeConversationId,\s*conversations\)/);
});
