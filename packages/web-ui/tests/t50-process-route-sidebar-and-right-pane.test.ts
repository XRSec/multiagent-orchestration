/**
 * Purpose: Verification suite for Track T50 Lanes 1-4 (process route, 1280x800 Tauri drag regions, 4-state sidebar peek, flat right pane, collapsed AGY matrix).
 * Context: Runs deterministically under Node >= 22.18 type stripping with TSX registerHooks, mock SSE/fetch, and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t50-process-route-sidebar-and-right-pane.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  INITIAL_SIDEBAR_PEEK_STATE,
  reduceSidebarPeekAction,
} from '../src/features/sidebar/useSidebarPeek.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  type AntigravityAccountSummary,
  type ChatMessageRecord,
  type ConversationRecord,
  type NormalizedToolCall,
  type RegisteredPartnerRecord,
  type SubagentPaneKind,
  type TurnTrajectorySegment,
} from '../src/types/index.ts';
import {
  buildProcessDeepLink,
  buildSubagentDeepLink,
  clearPendingProcessTarget,
  getPendingDeepLinkTarget,
  parseWorkbenchDeepLink,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');
const DESKTOP_TAURI_DIR = path.resolve(TEST_DIR, '../../desktop/src-tauri');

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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

type StreamListener = (event: MessageEvent<string>) => void;

class MockSseSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly listeners = new Map<string, StreamListener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: StreamListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  close(): void {
    this.readyState = 2;
  }
}

function createStoreMockFetch(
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
    if (pathname.endsWith('/messages')) return jsonOk({ messages: [], hasMore: false });
    if (pathname.endsWith('/queue')) return jsonOk({ items: [] });
    if (pathname.endsWith('/group-wake')) return jsonOk({ wakes: [] });
    if (pathname.endsWith('/managed-harnesses')) return jsonOk({ runs: [] });
    if (pathname.endsWith('/workflow')) return jsonOk({ workflow: null });
    if (pathname.endsWith('/threads') || pathname.endsWith('/handoffs')) return jsonOk([]);
    return jsonOk({});
  };
}

async function mountMockDaemonStore(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
  cleanup: (fn: () => void) => void,
): Promise<MockSseSource> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  let capturedSse: MockSseSource | null = null;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  globalThis.fetch = createStoreMockFetch(convs, partners);
  (globalThis as { EventSource?: unknown }).EventSource = class extends MockSseSource {
    constructor(url: string) {
      super(url);
      capturedSse = this;
    }
  };
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
  assert.ok(capturedSse, 'Expected daemonStore bootstrap to instantiate mock EventSource');
  return capturedSse;
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: `${name} desc`, defaultHarness: 'claude-code', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-08T01:00:00Z',
  };
}

function makeConversation(id = 'conv-t50'): ConversationRecord {
  return {
    id, kind: 'group', title: 'T50 协作群', replyMode: 'mentioned', cwd: '/repo/mbot', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-08T01:00:00Z', updatedAt: '2026-12-08T01:00:00Z',
  };
}

function makeToolCall(id: string): NormalizedToolCall {
  return { toolCallId: id, canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { path: `src/${id}.ts` }, status: 'completed' };
}

function makePartnerMessage(id: string, withRef: boolean): ChatMessageRecord {
  const segments: TurnTrajectorySegment[] = [
    { kind: 'thinking', text: 'Inspecting route state', startedAt: '2026-12-08T02:00:00Z', updatedAt: '2026-12-08T02:00:01Z' },
    { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T02:00:02Z', updatedAt: '2026-12-08T02:00:03Z' },
    { kind: 'text', text: 'Final verified answer.', startedAt: '2026-12-08T02:00:04Z', updatedAt: '2026-12-08T02:00:05Z' },
  ];
  return {
    rowId: withRef ? 2 : 4, id, streamSeq: withRef ? 2 : 4, conversationId: 'conv-t50', threadId: null,
    senderKind: 'partner', senderId: 'alpha', content: 'Final verified answer.', mentions: [], createdAt: '2026-12-08T02:00:05Z',
    meta: {
      ...(withRef ? { trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-t50-1', turnId: 'turn-1' } } : {}),
      trajectory: { thinking: 'Inspecting route state', model: 'claude-sonnet-4', toolCalls: [makeToolCall('c1')], segments, durationMs: 1400 },
    },
  };
}

function makeAgyAccount(id: string, subscriptionTier: string, plan?: AntigravityAccountSummary['plan']): AntigravityAccountSummary {
  return {
    id, label: `Account ${id}`, email: `${id}@example.com`, fingerprint: `fp-${id}`, subscriptionTier,
    ...(plan ? { plan } : {}), paused: false, weight: 1, concurrencyLimit: null, activeLeases: 0,
    status: 'ready', verificationRequired: false, verificationUrl: null, quotaGroups: [],
    quotaUpdatedAt: '2026-12-08T00:00:00.000Z', cooldownUntil: null, lastError: null, isDefault: id === 'acc-1',
    createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Lane 1 — Full-Page 'process' Conversation Route & Deep Links
// ---------------------------------------------------------------------------

test('Suite 1.1: T87 removes process SubagentPaneKind and routes ScopeMessageStream 看过程 ↗ to openSourceSession', () => {
  const kinds: SubagentPaneKind[] = ['subagent', 'managed', 'companion'];
  assert.equal(kinds.length, 3);

  const typesSrc = readSrc('types/index.ts');
  assert.equal(/export type SubagentPaneKind =[^;]*'process'/.test(typesSrc), false);

  const streamSrc = readSrc('features/chat/ScopeMessageStream.tsx');
  assert.match(streamSrc, /daemonStore\.openSourceSession\(/);
  assert.equal(streamSrc.includes('SessionProcessDrawer'), false);
  assert.equal(streamSrc.includes('ProcessSessionRouteView'), false);

  const columnPaneSrc = readSrc('features/subagent-columns/SubagentColumnPane.tsx');
  assert.equal(columnPaneSrc.includes('ProcessSessionRouteView'), false);
  assert.equal(columnPaneSrc.includes("entry.kind === 'process'"), false);
});

test('Suite 1.2: buildProcessDeepLink & parseWorkbenchDeepLink round-trip ?conv=<id>&process=<msgId> and pending target store', () => {
  const link = buildProcessDeepLink({ conversationId: 'conv-t50', messageId: 'msg-p1' }, 'https://mbot.local', '/');
  assert.equal(link, 'https://mbot.local/?conv=conv-t50&process=msg-p1');
  const parsed = parseWorkbenchDeepLink(new URL(link).search);
  assert.equal(parsed.convId, 'conv-t50');
  assert.equal(parsed.process, 'msg-p1');
  assert.equal(parsed.threadId, null);

  const threadLink = buildProcessDeepLink({ conversationId: 'conv-t50', messageId: 'msg-p1', threadId: 'th-7' }, 'https://mbot.local', '/');
  const parsedThread = parseWorkbenchDeepLink(new URL(threadLink).search);
  assert.equal(parsedThread.process, 'msg-p1');
  assert.equal(parsedThread.threadId, 'th-7');

  const subagentProcessLink = buildSubagentDeepLink(
    { conversationId: 'conv-t50', kind: 'process', toolCallId: 'process:msg-p1' },
    'https://mbot.local',
    '/',
  );
  assert.equal(subagentProcessLink, 'https://mbot.local/?conv=conv-t50&process=msg-p1');

  setPendingDeepLinkTarget(parseWorkbenchDeepLink('?conv=conv-t50&msg=msg-1&process=msg-p1'));
  assert.equal(getPendingDeepLinkTarget()?.process, 'msg-p1');
  clearPendingProcessTarget('msg-p1');
  assert.equal(getPendingDeepLinkTarget()?.process, undefined);
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-1');
  setPendingDeepLinkTarget(null);
});

test('Suite 1.3: Native source-session DM SSR hides 看过程 ↗ and renders clickable ← <sourceGroupTitle> breadcrumb', async (t) => {
  ensureTsxHooks();
  const groupConv = makeConversation('conv-t50');
  const sourceDmConv: ConversationRecord = {
    id: 'conv-t50-source-dm',
    kind: 'dm',
    title: 'Alpha',
    replyMode: 'all',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: 'conv-t50-source-dm', partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    meta: {
      hiddenInSidebar: true,
      sourceGroupId: 'conv-t50',
      sourceGroupTitle: 'T50 协作群',
      sourcePartnerId: 'alpha',
      sourceSessionExternalId: 'ext-t50-1',
      sourceSessionHarness: 'claude-code',
    },
    createdAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
  };
  const partner = makePartner('alpha', 'Alpha');
  const sse = await mountMockDaemonStore([groupConv, sourceDmConv], [partner], (fn) => t.after(fn));

  const dmMsg: ChatMessageRecord = {
    ...makePartnerMessage('msg-dm-ref', true),
    conversationId: 'conv-t50-source-dm',
  };
  sse.emit('message_created', {
    seq: 2, conversationId: 'conv-t50-source-dm', threadId: null, timestamp: dmMsg.createdAt,
    payload: { type: 'message_created', message: dmMsg },
  });

  const [{ createElement }, { renderToStaticMarkup }, { ScopeMessageStream }, { ConversationRouteBreadcrumbs }] = await Promise.all([
    import('react'), import('react-dom/server'),
    import('../src/features/chat/ScopeMessageStream.tsx'),
    import('../src/features/chat/ConversationRouteBreadcrumbs.tsx'),
  ]);

  const streamHtml = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: 'conv-t50-source-dm' }));
  assert.ok(streamHtml.includes('data-testid="settled-execution-summary"'));
  assert.equal(streamHtml.includes('data-testid="msg-inspect-process-btn"'), false);

  const crumbHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: sourceDmConv }));
  assert.ok(crumbHtml.includes('data-testid="source-group-back-btn"'));
  assert.ok(crumbHtml.includes('data-testid="source-group-crumb"'));
  assert.ok(crumbHtml.includes('T50 协作群'));
  assert.ok(crumbHtml.includes('Alpha'));
  assert.equal(crumbHtml.includes('mbot-crumb--project'), false);
});

// ---------------------------------------------------------------------------
// Suite 2: Lane 2 — 1280x800, Tauri v2 Drag Regions & Cindy 4-State Sidebar
// ---------------------------------------------------------------------------

test('Suite 2.1: Tauri desktop window is 1280x800 Overlay and allows core:window:allow-start-dragging', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(DESKTOP_TAURI_DIR, 'tauri.conf.json'), 'utf8')) as {
    app?: { windows?: Array<{ width?: number; height?: number; titleBarStyle?: string; hiddenTitle?: boolean }> };
  };
  const win = conf.app?.windows?.[0];
  assert.equal(win?.width, 1280);
  assert.equal(win?.height, 800);
  assert.equal(win?.titleBarStyle, 'Overlay');
  assert.equal(win?.hiddenTitle, true);

  const cap = JSON.parse(fs.readFileSync(path.join(DESKTOP_TAURI_DIR, 'capabilities/default.json'), 'utf8')) as {
    permissions?: string[];
  };
  assert.ok(cap.permissions?.includes('core:window:allow-start-dragging'));
});

test('Suite 2.2: SidebarHeader, SidebarFooterBar, ConversationHeaderBar, SettingsView & RightSidebarTabBar wire drag spacers and footer status', async (t) => {
  ensureTsxHooks();
  await mountMockDaemonStore([makeConversation('conv-t50')], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn));

  const sidebarSrc = readSrc('features/sidebar/SidebarPane.tsx');
  assert.equal(sidebarSrc.includes('[M]'), false);
  assert.equal(sidebarSrc.includes('mbot-brand-mark'), false);
  assert.match(sidebarSrc, /className="mbot-drag-spacer"\s+data-tauri-drag-region=""/);
  assert.match(readSrc('features/settings/SettingsView.tsx'), /className="mbot-drag-spacer"\s+data-tauri-drag-region=""/);

  const [{ createElement }, { renderToStaticMarkup }, { SidebarPane }, { SidebarFooterBar }, { ConversationHeaderBar }] = await Promise.all([
    import('react'), import('react-dom/server'),
    import('../src/features/sidebar/SidebarPane.tsx'),
    import('../src/features/sidebar/SidebarFooterBar.tsx'),
    import('../src/features/chat/ConversationHeaderBar.tsx'),
  ]);

  const sidebarHtml = renderToStaticMarkup(createElement(SidebarPane, {}));
  assert.match(sidebarHtml, /class="mbot-drag-spacer"[^>]*data-tauri-drag-region=""/);
  assert.equal(sidebarHtml.includes('[M]'), false);
  assert.equal(sidebarHtml.includes('mbot-brand-mark'), false);

  const footerHtml = renderToStaticMarkup(
    createElement(SidebarFooterBar, {
      settingsActive: false, connectionStatus: 'connected', health: null, theme: 'light',
      onToggleSettings: () => undefined, onToggleTheme: () => undefined, onCollapseSidebar: () => undefined,
    }),
  );
  assert.match(footerHtml, /class="mbot-sidebar-footer__left"[\s\S]*aria-label="设置"[\s\S]*data-testid="sidebar-connection-status"/);

  const headerHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: makeConversation('conv-t50') }));
  assert.match(headerHtml, /class="mbot-header-drag-spacer"[^>]*data-tauri-drag-region=""/);
});

test('Suite 2.3: reduceSidebarPeekAction executes 4-state idle -> peeking -> pinning -> idle and hoverLock transitions', () => {
  const s0 = INITIAL_SIDEBAR_PEEK_STATE;
  assert.deepEqual(s0, { peekState: 'idle', hoverLock: false });

  // 1. Hover open while collapsed: idle -> peeking
  const sPeeking = reduceSidebarPeekAction(s0, { type: 'open_ready', effectiveCollapsed: true });
  assert.deepEqual(sPeeking, { peekState: 'peeking', hoverLock: false });

  // 2. Click while peeking pins without collapsing: peeking -> pinning -> idle
  const sPinning = reduceSidebarPeekAction(sPeeking, { type: 'toggle_click', effectiveCollapsed: true });
  assert.deepEqual(sPinning, { peekState: 'pinning', hoverLock: false });
  const sPinnedIdle = reduceSidebarPeekAction(sPinning, { type: 'pin_done' });
  assert.deepEqual(sPinnedIdle, { peekState: 'idle', hoverLock: false });

  // 3. Hover leave grace window: peeking -> peekClosing -> (click pins | close_ready settles)
  const sClosing = reduceSidebarPeekAction(sPeeking, { type: 'hover_leave' });
  assert.deepEqual(sClosing, { peekState: 'peekClosing', hoverLock: false });
  assert.equal(reduceSidebarPeekAction(sClosing, { type: 'close_ready', hasOverlay: true }).peekState, 'peeking');
  assert.equal(reduceSidebarPeekAction(sClosing, { type: 'close_ready', hasOverlay: false }).peekState, 'idle');
  assert.equal(reduceSidebarPeekAction(sClosing, { type: 'toggle_click', effectiveCollapsed: true }).peekState, 'pinning');

  // 4. Docked click collapses and engages hoverLock, ignoring hover until clear_hover_lock
  const sLocked = reduceSidebarPeekAction(sPinnedIdle, { type: 'toggle_click', effectiveCollapsed: false });
  assert.deepEqual(sLocked, { peekState: 'idle', hoverLock: true });
  assert.deepEqual(reduceSidebarPeekAction(sLocked, { type: 'hover_enter', effectiveCollapsed: true, immediate: true }), sLocked);
  assert.deepEqual(reduceSidebarPeekAction(sLocked, { type: 'open_ready', effectiveCollapsed: true }), sLocked);

  const sUnlocked = reduceSidebarPeekAction(sLocked, { type: 'clear_hover_lock' });
  assert.deepEqual(sUnlocked, { peekState: 'idle', hoverLock: false });
  assert.deepEqual(reduceSidebarPeekAction(sUnlocked, { type: 'open_ready', effectiveCollapsed: true }), {
    peekState: 'peeking',
    hoverLock: false,
  });

  // 5. Referential idempotency guards against React #185 render loops when already idle/unlocked
  assert.strictEqual(reduceSidebarPeekAction(s0, { type: 'reset_idle' }), s0);
  assert.strictEqual(reduceSidebarPeekAction(s0, { type: 'hover_leave' }), s0);
  assert.strictEqual(reduceSidebarPeekAction(sPinning, { type: 'reset_idle' }), sPinning);
  const peekSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/useSidebarPeek.ts'), 'utf8');
  assert.match(peekSrc, /return useMemo\(\(\) => \(\{ openTimerRef, closeTimerRef, pinTimerRef, clearOpen, clearClose, clearPin \}\)/);
  assert.match(peekSrc, /if \(Object\.is\(next, prev\)\) return prev;/);
});

// ---------------------------------------------------------------------------
// Suite 3: Lane 3 & Lane 4 UI — Flat Right Sidebar & Collapsed AGY Matrix
// ---------------------------------------------------------------------------

test('Suite 3.1: rightSidebarFlat.css flattens nested boxes, centers maximized reading width, and RightSidebarTabBar renders on-demand openTabs with close/add controls', async () => {
  ensureTsxHooks();
  const flatCss = readSrc('features/workspace-hub/rightSidebarFlat.css');
  assert.match(flatCss, /\.mbot-hub-pane\s*\{[^}]*background-color:\s*var\(--bg-surface\)/);
  assert.match(flatCss, /\.mbot-hub-pane \.mbot-hub-task__card,\s*\.mbot-hub-pane \.mbot-hub-task__row-shell\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/);
  assert.match(flatCss, /\.mbot-hub-pane \.mbot-rs-cwd-bar[\s\S]*?\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/);
  assert.match(flatCss, /\.mbot-hub-pane \.mbot-bb-entry[\s\S]*?\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/);
  assert.match(flatCss, /\.mbot-hub-pane--maximized\s+\.mbot-rs-tabpanel--scroll\s*>\s*\*\s*\{[^}]*max-width:\s*var\(--mbot-reading-max-w/);
  assert.match(flatCss, /@media\s*\(max-width:\s*640px\)/);

  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarTabBar }] = await Promise.all([
    import('react'), import('react-dom/server'), import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
  ]);
  const tabHtml = renderToStaticMarkup(
    createElement(RightSidebarTabBar, {
      openTabs: ['files', 'tasks'], activeTab: 'tasks', maximized: false, isGroupChat: true,
      runningTaskCount: 2, blackboardActiveCount: 1,
      onSelectTab: () => undefined, onCloseTab: () => undefined, onAddTab: () => undefined,
      onToggleMaximize: () => undefined, onClosePanel: () => undefined,
    }),
  );
  assert.match(tabHtml, /class="mbot-rs-drag-spacer mbot-drag-spacer"[^>]*data-tauri-drag-region=""/);
  assert.ok(tabHtml.includes('data-testid="right-sidebar-tab-files"'));
  assert.ok(tabHtml.includes('data-testid="right-sidebar-tab-tasks"'));
  assert.ok(tabHtml.includes('aria-label="关闭文件"'));
  assert.ok(tabHtml.includes('aria-label="关闭任务"'));
  assert.ok(tabHtml.includes('data-testid="right-sidebar-add-tab-btn"'));
  for (const hiddenId of ['diff', 'blackboard', 'thread', 'expert', 'btw']) {
    assert.equal(tabHtml.includes(`data-testid="right-sidebar-tab-${hiddenId}"`), false, `Unexpected unopened tab ${hiddenId}`);
  }

  const allOpenHtml = renderToStaticMarkup(
    createElement(RightSidebarTabBar, {
      openTabs: ['files', 'diff', 'tasks', 'blackboard', 'thread', 'expert', 'btw', 'terminal'],
      activeTab: 'files', maximized: true, isGroupChat: true,
      runningTaskCount: 0, blackboardActiveCount: 0,
      onSelectTab: () => undefined, onCloseTab: () => undefined, onAddTab: () => undefined,
      onToggleMaximize: () => undefined, onClosePanel: () => undefined,
    }),
  );
  assert.equal(allOpenHtml.includes('data-testid="right-sidebar-add-tab-btn"'), false);
  assert.match(allOpenHtml, /aria-label="退出最大化"[^>]*title="退出最大化 \/ 还原"[^>]*data-testid="right-sidebar-maximize-btn"/);
  assert.match(allOpenHtml, />还原</);
});

test('Suite 3.2: AgyModelAllocationMatrix SSR defaults collapsed with plan summary and omits <table>', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { AgyModelAllocationMatrix }] = await Promise.all([
    import('react'), import('react-dom/server'), import('../src/features/settings/AgyModelAllocationMatrix.tsx'),
  ]);

  const html = renderToStaticMarkup(
    createElement(AgyModelAllocationMatrix, {
      accounts: [makeAgyAccount('acc-1', 'Google AI Ultra', 'ultra'), makeAgyAccount('acc-2', 'PRO', 'pro')],
      strategy: 'model-weighted',
      busy: false,
      onSave: async () => true,
    }),
  );

  assert.match(html, /data-testid="agy-alloc-toggle"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Ultra × 1/);
  assert.match(html, /Pro × 1/);
  assert.match(html, /按模型比例/);
  assert.equal(html.includes('<table'), false);
});
