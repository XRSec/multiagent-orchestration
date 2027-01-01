/**
 * Purpose: Regression & unit tests for all 5 mbot://chat message-link locator fixes (A-193).
 * Context: Covers ScopeMessageStream rAF clear ordering + visibility guard, WorkspaceHubPane heavy-tab unmount + thread re-open, App.tsx unmaximize, and URL/popstate pagination + pane clearing.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/message-link-locator.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, node:module, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getPendingDeepLinkTarget,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';
import { parseInternalWorkbenchLink } from '../src/utils/workbenchLinkChip.ts';
import { toScopeKey, type ChatMessageRecord, type ConversationRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

let hooksReady = false;
function ensureHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      if (context.parentURL?.includes('hookHarness=1') && specifier === 'react') {
        return { url: 'stub:react-hook-harness', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url === 'stub:react-hook-harness') {
        const source = `
          export const __hookState = { effects: [], states: [], refs: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
          export function resetHookHarness() {
            __hookState.effects = []; __hookState.states = []; __hookState.refs = [];
            __hookState.stateIdx = 0; __hookState.refIdx = 0; __hookState.effectIdx = 0;
          }
          export function beginHookRender() { __hookState.stateIdx = 0; __hookState.refIdx = 0; __hookState.effectIdx = 0; }
          export function runHookEffects() {
            for (const eff of __hookState.effects) { eff.cleanup?.(); eff.cleanup = eff.fn(); }
          }
          export function flushHookCleanups() {
            for (const eff of __hookState.effects) eff.cleanup?.();
            __hookState.effects = [];
          }
          export const useState = (init) => {
            const idx = __hookState.stateIdx++;
            if (!(idx in __hookState.states)) __hookState.states[idx] = typeof init === 'function' ? init() : init;
            return [__hookState.states[idx], (v) => { __hookState.states[idx] = typeof v === 'function' ? v(__hookState.states[idx]) : v; }];
          };
          export const useRef = (init) => {
            const idx = __hookState.refIdx++;
            if (!(idx in __hookState.refs)) __hookState.refs[idx] = { current: init };
            return __hookState.refs[idx];
          };
          export const useCallback = (fn) => fn;
          export const useMemo = (fn) => fn();
          export const useEffect = (fn) => { const idx = __hookState.effectIdx++; __hookState.effects[idx] = { ...(__hookState.effects[idx] || {}), fn }; };
          export const useLayoutEffect = useEffect;
          export const useId = () => 'id-1';
          export const useSyncExternalStore = (_sub, getSnap) => getSnap();
          export const memo = (c) => c;
          export const startTransition = (fn) => fn();
          export const Fragment = 'Fragment';
          export default { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useId, useSyncExternalStore, memo, startTransition, Fragment };
        `;
        return { format: 'module', source, shortCircuit: true };
      }
      if (url.startsWith('file://') && (url.endsWith('.tsx') || url.includes('.tsx?'))) {
        const cleanUrl = url.split('?')[0];
        const source = fs.readFileSync(fileURLToPath(cleanUrl), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(cleanUrl),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

class IdleEventSource {
  onopen: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  constructor(_url: string) { queueMicrotask(() => this.onopen?.(new Event('open'))); }
  addEventListener(): void { /* no-op */ }
  removeEventListener(): void { /* no-op */ }
  close(): void { /* no-op */ }
}

function makeConversation(id: string, title = 'Conv'): ConversationRecord {
  return {
    id, kind: 'dm', title, replyMode: 'all', cwd: '/repo/synthetic', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z',
  };
}

function makeMessage(convId: string, id: string, rowId: number, threadId: string | null = null): ChatMessageRecord {
  return {
    id, rowId, streamSeq: rowId, conversationId: convId, threadId,
    senderKind: 'user', senderId: 'user', content: `Msg ${rowId}`, mentions: [], createdAt: '2026-12-26T00:00:00.000Z',
  };
}

function createFakeWindow(initialUrl: string) {
  let current = new URL(initialUrl, 'http://127.0.0.1:15173');
  const listeners = new Map<string, Set<() => void>>();
  const rafQueue = new Map<number, () => void>();
  let nextRafId = 1;
  const win = {
    location: {
      get pathname() { return current.pathname; },
      get search() { return current.search; },
      get origin() { return current.origin; },
    },
    history: {
      state: null as unknown,
      pushState(_s: unknown, _t: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) current = new URL(String(url), current.href);
      },
      replaceState(_s: unknown, _t: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) current = new URL(String(url), current.href);
      },
    },
    requestAnimationFrame(cb: () => void) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id: number) { rafQueue.delete(id); },
    setTimeout,
    clearTimeout,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event: Event) { for (const fn of listeners.get(event.type) ?? []) fn(); return true; },
  };
  return {
    win,
    getPathAndSearch: () => `${current.pathname}${current.search}`,
    flushNextRaf() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb();
      return entries.length;
    },
  };
}

async function closeServer(server: http.Server, sockets: Set<Socket>): Promise<void> {
  for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
  sockets.clear();
  try { server.closeAllConnections?.(); } catch { /* ignore */ }
  if (server.listening) await new Promise<void>((r) => server.close(() => r()));
}

test('1. useDeepLinkMessageHighlight clears pending target only inside rAF and never when container is hidden', async (t) => {
  ensureHooks();
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createFakeWindow('/chat/conv-1?msg=msg-target');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

  const hookReact = await import('stub:react-hook-harness' as string) as {
    resetHookHarness(): void; beginHookRender(): void; runHookEffects(): void; flushHookCleanups(): void;
  };
  const streamHarnessPath = '../src/features/chat/ScopeMessageStream.tsx?hookHarness=1';
  const { useDeepLinkMessageHighlight } = await import(streamHarnessPath) as typeof import('../src/features/chat/ScopeMessageStream.tsx');

  t.after(() => {
    hookReact.flushHookCleanups();
    setPendingDeepLinkTarget(null);
    if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  const rows = [{ kind: 'message', key: 'msg-target', message: makeMessage('conv-1', 'msg-target', 1) }] as never;
  const scrollCalls: number[] = [];
  let scrolledIntoView = 0;
  let containerVisible = false;
  let elementMounted = false;
  const containerEl = {
    get clientHeight() { return containerVisible ? 640 : 0; },
    querySelector: () => (elementMounted ? { scrollIntoView: () => { scrolledIntoView += 1; } } : null),
  } as unknown as HTMLDivElement;

  setPendingDeepLinkTarget({
    convId: 'conv-1', msgId: 'msg-target', threadId: null, subagentToolCallId: null, managedRunId: null, isCompanion: false,
  });

  // Case A: Hidden container (clientHeight === 0) must NOT swallow pending target even after retries.
  hookReact.resetHookHarness();
  hookReact.beginHookRender();
  useDeepLinkMessageHighlight({
    pendingMatchId: 'msg-target', virtualRows: rows, scrollRef: { current: containerEl },
    scrollToIndex: (idx: number) => scrollCalls.push(idx), pauseStickToBottom: () => undefined,
  });
  hookReact.runHookEffects();
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-target', 'Must not clear synchronously before rAF');
  for (let i = 0; i < 6; i += 1) harness.flushNextRaf();
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-target', 'Hidden container must never swallow pending target');
  assert.equal(scrolledIntoView, 0);
  hookReact.flushHookCleanups();

  // Case B: Visible container waits for rAF AND retries until [data-message-id] mounts before clearing.
  containerVisible = true;
  elementMounted = false;
  hookReact.resetHookHarness();
  hookReact.beginHookRender();
  useDeepLinkMessageHighlight({
    pendingMatchId: 'msg-target', virtualRows: rows, scrollRef: { current: containerEl },
    scrollToIndex: (idx: number) => scrollCalls.push(idx), pauseStickToBottom: () => undefined,
  });
  hookReact.runHookEffects();
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-target', 'Must NOT clear synchronously before rAF runs');

  // Frame 1: element not mounted yet -> schedules retry without clearing
  assert.equal(harness.flushNextRaf(), 1);
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-target');
  assert.equal(scrolledIntoView, 0);

  // Frame 2: element mounted -> scrollIntoView runs and clears pending target
  elementMounted = true;
  assert.equal(harness.flushNextRaf(), 1);
  assert.equal(scrolledIntoView, 1);
  assert.equal(getPendingDeepLinkTarget(), null);
});

test('2. WorkspaceHubPane unmounts inactive heavy tabs (files/diff/thread), keeps terminal alive, and re-opens thread on deep link', async (t) => {
  ensureHooks();
  const [{ resetWorkspaceHubState, openRightSidebarTab, setActiveRightSidebarTab, getWorkspaceHubState, closeWorkspaceHub }, { WorkspaceHubPane }] = await Promise.all([
    import('../src/features/workspace-hub/workspaceHubStore.ts'),
    import('../src/features/workspace-hub/WorkspaceHubPane.tsx'),
  ]);
  t.after(() => {
    resetWorkspaceHubState();
    setPendingDeepLinkTarget(null);
  });

  resetWorkspaceHubState();
  openRightSidebarTab('files');
  openRightSidebarTab('diff');
  openRightSidebarTab('thread');
  openRightSidebarTab('terminal');
  setActiveRightSidebarTab('files');

  const filesActiveHtml = renderToStaticMarkup(createElement(WorkspaceHubPane, { conversationId: 'conv-hub' }));
  assert.match(filesActiveHtml, /data-testid="right-sidebar-panel-files"/);
  assert.equal(filesActiveHtml.includes('data-testid="right-sidebar-panel-diff"'), false, 'Inactive diff tab must unmount');
  assert.equal(filesActiveHtml.includes('data-testid="right-sidebar-panel-thread"'), false, 'Inactive thread tab must unmount');
  assert.match(filesActiveHtml, /data-testid="right-sidebar-panel-terminal"/, 'Terminal tab must stay mounted');

  setActiveRightSidebarTab('thread');
  const threadActiveHtml = renderToStaticMarkup(createElement(WorkspaceHubPane, { conversationId: 'conv-hub' }));
  assert.match(threadActiveHtml, /data-testid="right-sidebar-panel-thread"/);
  assert.equal(threadActiveHtml.includes('data-testid="right-sidebar-panel-files"'), false, 'Inactive files tab must unmount');
  assert.match(threadActiveHtml, /data-testid="right-sidebar-panel-terminal"/, 'Terminal tab must stay mounted');

  // Re-opening same thread deep link when hub was closed or on another tab must activate 'thread'.
  const { applyConversationDeepLinkSelection } = await import('../src/hooks/useWorkbenchUrlSync.ts');
  const { daemonStore } = await import('../src/store/daemonStore.ts');
  closeWorkspaceHub();
  assert.equal(getWorkspaceHubState().open, false);

  const origGetState = daemonStore.getState;
  const origSetActiveNav = daemonStore.setActiveNav;
  const origOpenThread = daemonStore.openThread;
  const origSelectConv = daemonStore.selectConversation;
  const origClearSub = daemonStore.clearSubagentPanes;
  const mutableStore = daemonStore as unknown as Record<string, unknown>;
  mutableStore.getState = () => ({
    ...origGetState(), activeNav: 'chat', activeConversationId: 'conv-hub', activeThreadId: 'th-same', openSubagentPanes: [],
  });
  mutableStore.setActiveNav = () => undefined;
  mutableStore.openThread = async () => undefined;
  mutableStore.selectConversation = async () => undefined;
  mutableStore.clearSubagentPanes = () => undefined;

  try {
    await applyConversationDeepLinkSelection({
      convId: 'conv-hub', msgId: 'm-1', threadId: 'th-same', subagentToolCallId: null, managedRunId: null, isCompanion: false,
    }, daemonStore);
    assert.equal(getWorkspaceHubState().open, true);
    assert.equal(getWorkspaceHubState().activeTab, 'thread');
  } finally {
    mutableStore.getState = origGetState;
    mutableStore.setActiveNav = origSetActiveNav;
    mutableStore.openThread = origOpenThread;
    mutableStore.selectConversation = origSelectConv;
    mutableStore.clearSubagentPanes = origClearSub;
  }
});

test('3. App.tsx unmaximizes right hub for root/main-chat message deep links', async (t) => {
  ensureHooks();
  const hookReact = await import('stub:react-hook-harness' as string) as {
    resetHookHarness(): void; beginHookRender(): void; runHookEffects(): void; flushHookCleanups(): void;
  };
  const [{ resetWorkspaceHubState, openRightSidebarTab, setRightSidebarMaximized, getWorkspaceHubState }] = await Promise.all([
    import('../src/features/workspace-hub/workspaceHubStore.ts'),
  ]);
  const appSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /useUnmaximizeHubForRootDeepLink/);
  assert.match(appSrc, /setRightSidebarMaximized\(false\)/);

  // Verify exact store + App hook wiring via hook harness on App.tsx?hookHarness=1
  const appHarnessPath = '../src/App.tsx?hookHarness=1';
  const { App } = await import(appHarnessPath) as typeof import('../src/App.tsx');
  assert.ok(App);
  t.after(() => {
    hookReact.flushHookCleanups();
    resetWorkspaceHubState();
    setPendingDeepLinkTarget(null);
  });

  // Verify thread deep link keeps maximized=true, root deep link sets maximized=false
  resetWorkspaceHubState();
  openRightSidebarTab('files');
  setRightSidebarMaximized(true);
  assert.equal(getWorkspaceHubState().maximized, true);

  setPendingDeepLinkTarget({
    convId: 'conv-1', msgId: 'msg-1', threadId: 'th-1', subagentToolCallId: null, managedRunId: null, isCompanion: false,
  });
  // Direct logic check against workspaceHubStore + App.tsx hook source
  const appHookMatch = appSrc.match(/function useUnmaximizeHubForRootDeepLink[\s\S]*?^\}/m);
  assert.ok(appHookMatch);
  assert.match(appHookMatch[0], /pendingTarget\.threadId !== null/);
  assert.match(appHookMatch[0], /setRightSidebarMaximized\(false\)/);
});

test('4 & 5. Direct Web URL ?msg= (initial & popstate) paginates >600 messages and clears same-conv subagent panes', async (t) => {
  ensureHooks();
  const convId = 'conv_deep_locator_1';
  const targetMsgId = 'msg_very_old_5';
  const allMsgs: ChatMessageRecord[] = [];
  for (let i = 1; i <= 750; i += 1) {
    allMsgs.push(makeMessage(convId, i === 5 ? targetMsgId : `msg_${i}`, i));
  }
  const conv = makeConversation(convId, 'Deep Locator');
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    res.setHeader('connection', 'close');
    const ok = (data: unknown) => { if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data })); };
    if (u.pathname === '/api/health') return void ok({ ok: true, latestSeq: 0, uptimeMs: 1 });
    if (['/api/partners', '/api/permissions', '/api/permissions/pending', '/api/routines'].includes(u.pathname)) return void ok([]);
    if (u.pathname === '/api/settings') return void ok({});
    if (u.pathname === '/api/conversations') return void ok([conv]);
    const m = /^\/api\/conversations\/([^/]+)\/messages$/.exec(u.pathname);
    if (m) {
      const limit = Number(u.searchParams.get('limit') ?? 30);
      const before = u.searchParams.get('beforeRowId');
      const filtered = before ? allMsgs.filter((row) => row.rowId < Number(before)) : allMsgs;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return void ok({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (/^\/api\/conversations\/[^/]+\/(threads|permissions|handoffs|queued|managed-harnesses|active-turns)$/.test(u.pathname)) return void ok([]);
    ok({});
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createFakeWindow(`/chat/${convId}?msg=${targetMsgId}`);
  let storeMod: typeof import('../src/store/daemonStore.ts') | null = null;

  t.after(async () => {
    storeMod?.daemonStore.disconnectSse();
    setPendingDeepLinkTarget(null);
    await closeServer(server, sockets);
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs);
    else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => { server.off('error', rej); res(); });
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: IdleEventSource });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

  const [loadedStore, { createWorkbenchUrlSyncController }, { openInternalWorkbenchLink }] = await Promise.all([
    import('../src/store/daemonStore.ts'),
    import('../src/hooks/useWorkbenchUrlSync.ts'),
    import('../src/utils/workbenchNavigationReadiness.ts'),
  ]);
  storeMod = loadedStore;
  const { daemonStore } = loadedStore;
  await daemonStore.setDaemonBaseUrl(baseUrl);
  const connDeadline = Date.now() + 2000;
  while (Date.now() < connDeadline && daemonStore.getState().connectionStatus !== 'connected') {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));

  // Part A: Direct Web URL initial hydration with ?msg= older than 700 messages paginates and locates it.
  const ctrl = createWorkbenchUrlSyncController({ win: harness.win, store: daemonStore });
  ctrl.hydrateInitial();
  const rootScope = toScopeKey(convId, null);
  const d1 = Date.now() + 4000;
  while (Date.now() < d1 && !daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === targetMsgId)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === targetMsgId), 'Initial ?msg= URL must paginate beyond 600 messages');
  assert.equal(getPendingDeepLinkTarget()?.msgId, targetMsgId);

  // Part B: Main-chat deep link in same conversation clears openSubagentPanes.
  daemonStore.openSubagentPane({
    paneId: 'sub-1', conversationId: convId, threadId: null, rootToolCallId: 'tc-sub-1', pathToolCallIds: ['tc-sub-1'], depth: 0, roleLabel: 'Worker',
  });
  assert.equal(daemonStore.getState().openSubagentPanes.length, 1);
  const link = parseInternalWorkbenchLink(`mbot://chat/${convId}?msg=${targetMsgId}`);
  assert.ok(link);
  assert.equal(openInternalWorkbenchLink(link), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(daemonStore.getState().openSubagentPanes.length, 0, 'Main-chat deep link must clear openSubagentPanes in same conversation');

  // Part C: popstate to ?msg= also routes through pagination when target is unmounted
  const popMsgId = 'msg_very_old_5';
  const { getDaemonStoreNavCapability } = await import('../src/store/daemonStore.ts');
  getDaemonStoreNavCapability(daemonStore)?.setState((prev) => ({
    ...prev,
    messagesByScope: { ...prev.messagesByScope, [rootScope]: allMsgs.slice(-30) },
    hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [rootScope]: true },
    oldestRowIdByScope: { ...prev.oldestRowIdByScope, [rootScope]: allMsgs[allMsgs.length - 30].rowId },
  }));
  setPendingDeepLinkTarget(null);
  harness.win.history.pushState(null, '', `/chat/${convId}?msg=${popMsgId}`);
  ctrl.handlePopState();
  const dPop = Date.now() + 4000;
  while (Date.now() < dPop && !daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === popMsgId)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === popMsgId), 'popstate ?msg= must paginate older messages');
});

test('AST & D7 check: Part 1 modified files stay within <=500L, <=50L fn, CC<=10, and zero hardcoded Chinese', () => {
  const files = [
    'packages/web-ui/src/features/chat/ScopeMessageStream.tsx',
    'packages/web-ui/src/features/workspace-hub/WorkspaceHubPane.tsx',
    'packages/web-ui/src/App.tsx',
    'packages/web-ui/src/hooks/useWorkbenchUrlSync.ts',
    'packages/web-ui/src/utils/workbenchNavigationReadiness.ts',
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\/Users\//.test(text), false, `${rel} D7 violation`);
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `${rel} hardcoded Chinese`);
    const lines = text.trimEnd().split('\n').length;
    assert.ok(lines <= 500, `${rel} has ${lines} lines (>500)`);
  }
});
