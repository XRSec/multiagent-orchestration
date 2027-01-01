/**
 * Purpose: Unit & performance-contract tests for A-211 Lane 1A (singleton viewport listener, direct-DOM drag, debounced storage, selector/reducer perf).
 * Context: Verifies P0-1 listener sharing & noopSubscribe, P0-2 debounced localStorage & SplitWorkspaceLayout drag commit, P1-1 hub/viewport narrowing, P1-3 applyMessageCreatedPayload.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/web-ui/tests/a211-split-and-selector-perf.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:module, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function buildReactHookHarnessSource(): string {
  return [
    'const trackedUnsubs = [];',
    'let activeHooks = null;',
    'let hookIdx = 0;',
    'export function beginHookCapture() { activeHooks = []; hookIdx = 0; }',
    'export function endHookCapture() { const h = activeHooks; activeHooks = null; return h ?? []; }',
    'export function flushTrackedUnsubs() { while (trackedUnsubs.length > 0) trackedUnsubs.pop()(); }',
    'export const useState = (init) => { const v = typeof init === "function" ? init() : init; return [v, () => {}]; };',
    'export const useRef = (init) => { const slot = { current: init ?? null }; if (activeHooks) activeHooks.push(slot); return slot; };',
    'export const useCallback = (fn) => fn;',
    'export const useMemo = (fn) => fn();',
    'export const useEffect = () => {};',
    'export const useLayoutEffect = () => {};',
    'export const useDebugValue = () => {};',
    'export const useImperativeHandle = () => {};',
    'export const createRef = () => ({ current: null });',
    'export const version = "19.1.0";',
    'export const useId = () => "stub-id";',
    'export const startTransition = (fn) => fn();',
    'export const useDeferredValue = (v) => v;',
    'export const StrictMode = ({ children }) => children;',
    'export const useContext = (ctx) => ctx?._defaultValue;',
    'export const createContext = (v) => ({ _defaultValue: v });',
    'export const useSyncExternalStore = (subscribe, getSnapshot) => {',
    '  let notified = 0;',
    '  const unsub = subscribe(() => { notified += 1; });',
    '  if (typeof unsub === "function") trackedUnsubs.push(unsub);',
    '  const val = getSnapshot();',
    '  if (activeHooks) activeHooks.push({ subscribe, getSnapshot, getNotified: () => notified, unsub });',
    '  return val;',
    '};',
    'export const Fragment = Symbol("Fragment");',
    'export const isValidElement = (v) => Boolean(v && typeof v === "object" && "type" in v);',
    'export const memo = (comp) => { const w = (props) => comp(props); w.$$typeof = Symbol.for("react.memo"); w.type = comp; return w; };',
    'export const forwardRef = (fn) => fn;',
    'export class Component {};',
    'export class PureComponent {};',
    'export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) } });',
    'export const cloneElement = (el, props, ...children) => createElement(el?.type, { ...(el?.props ?? {}), ...(props ?? {}) }, ...children);',
    'export const Children = { toArray: (c) => (Array.isArray(c) ? c.flat() : c == null ? [] : [c]), map: (c, fn) => Children.toArray(c).map(fn), count: (c) => Children.toArray(c).length };',
    'export default { Component, PureComponent, useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useDebugValue, useImperativeHandle, createRef, version, useId, startTransition, useDeferredValue, StrictMode, useContext, createContext, useSyncExternalStore, Fragment, isValidElement, memo, forwardRef, createElement, cloneElement, Children };',
  ].join('\n');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'react-i18next') {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
    if (url === 'stub:react') return { format: 'module', source: buildReactHookHarnessSource(), shortCircuit: true };
    if (url === 'stub:react/jsx-runtime') {
      return {
        format: 'module',
        source: [
          'import { createElement, Fragment } from "react";',
          'export { Fragment };',
          'export const jsx = (type, props) => createElement(type, props);',
          'export const jsxs = (type, props) => createElement(type, props);',
          'export const jsxDEV = (type, props) => createElement(type, props);',
        ].join('\n'),
        shortCircuit: true,
      };
    }
    if (url === 'stub:react-i18next') {
      return {
        format: 'module',
        source: [
          'export const initReactI18next = { type: "3rdParty", init() {} };',
          'export const useTranslation = () => ({ t: (k) => k, i18n: {}, ready: true });',
          'export const I18nextProvider = ({ children }) => children;',
        ].join('\n'),
        shortCircuit: true,
      };
    }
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

function installFakeBrowserWindow(initialWidth = 1280) {
  let width = initialWidth;
  let matchMediaCalls = 0;
  let activeMqlListeners = 0;
  let rawResizeListeners = 0;
  const mqlRegistry = new Map<string, Set<(ev: { matches: boolean }) => void>>();
  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const storageMap = new Map<string, string>();
  const storageSetCalls: Array<{ key: string; value: string }> = [];

  const parseMinWidth = (query: string): number => {
    const m = /\(min-width:\s*(\d+)px\)/.exec(query);
    return m ? Number(m[1]) : 0;
  };

  const fakeWin = {
    get innerWidth() { return width; },
    set innerWidth(v: number) { width = v; },
    matchMedia(query: string) {
      matchMediaCalls += 1;
      const minW = parseMinWidth(query);
      let set = mqlRegistry.get(query);
      if (!set) { set = new Set(); mqlRegistry.set(query, set); }
      return {
        media: query,
        get matches() { return width >= minW; },
        addEventListener(type: string, fn: (ev: { matches: boolean }) => void) {
          if (type === 'change' && !set!.has(fn)) { set!.add(fn); activeMqlListeners += 1; }
        },
        removeEventListener(type: string, fn: (ev: { matches: boolean }) => void) {
          if (type === 'change' && set!.delete(fn)) activeMqlListeners -= 1;
        },
      };
    },
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      if (!set.has(fn)) {
        set.add(fn);
        if (type === 'resize') rawResizeListeners += 1;
      }
    },
    removeEventListener(type: string, fn: (ev?: unknown) => void) {
      const set = winListeners.get(type);
      if (set?.delete(fn) && type === 'resize') rawResizeListeners -= 1;
    },
    dispatch(type: string, ev?: unknown) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev);
    },
    setWidthAndNotify(nextWidth: number) {
      width = nextWidth;
      for (const [query, listeners] of mqlRegistry.entries()) {
        const matches = width >= parseMinWidth(query);
        for (const fn of [...listeners]) fn({ matches });
      }
    },
  };

  const fakeDoc = { body: { style: { cursor: '', userSelect: '' } } };
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); storageSetCalls.push({ key: k, value: v }); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };

  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWin });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDoc });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage });

  return {
    fakeWin,
    fakeDoc,
    storageMap,
    storageSetCalls,
    getStats: () => ({ matchMediaCalls, activeMqlListeners, rawResizeListeners, winListeners }),
    restore() {
      if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
      else Reflect.deleteProperty(globalThis, 'window');
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    },
  };
}

describe('A-211 P0-1: singleton viewport eligibility store and noopSubscribe row props', () => {
  it('shares at most 1 matchMedia listener and 0 raw window.resize listeners across multiple consumers', async (t) => {
    const reactStub = (await import('react')) as unknown as {
      beginHookCapture: () => void;
      endHookCapture: () => Array<{ getNotified?: () => number }>;
      flushTrackedUnsubs: () => void;
    };
    const { useSplitViewportEligible, splitPaneStore } = await import('../src/store/splitPaneStore.ts');
    const { useSplitRowContext } = await import('../src/features/sidebar/sidebarSplitHelpers.ts');
    const { SidebarSubagentTree } = await import('../src/features/sidebar/SidebarSubagentTree.tsx');
    const { createInitialSplitPaneState } = await import('../src/store/splitPaneModel.ts');

    const env = installFakeBrowserWindow(1280);
    t.after(() => {
      reactStub.flushTrackedUnsubs();
      splitPaneStore.reset();
      env.restore();
    });

    // Mount 6 consumers of useSplitViewportEligible(900)
    reactStub.beginHookCapture();
    const results: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      results.push(useSplitViewportEligible(900));
    }
    const hooks = reactStub.endHookCapture();
    assert.deepEqual(results, [true, true, true, true, true, true]);
    assert.equal(env.getStats().activeMqlListeners, 1, 'Expected exactly 1 shared matchMedia listener for minWidth=900');
    assert.equal(env.getStats().rawResizeListeners, 0, 'Expected 0 raw window.resize listeners when matchMedia exists');

    // Cross threshold 1280 -> 800 -> all 6 subscribers are notified
    env.fakeWin.setWidthAndNotify(800);
    assert.equal(useSplitViewportEligible(900, { disabled: false }), false);
    for (const h of hooks) {
      assert.equal(h.getNotified?.(), 1);
    }

    // Passing props to useSplitRowContext and SidebarSubagentTree registers ZERO additional listeners
    const beforeListeners = env.getStats().activeMqlListeners;
    const splitProp = createInitialSplitPaneState();
    for (let i = 0; i < 10; i += 1) {
      const ctx = useSplitRowContext(splitProp, false);
      assert.equal(ctx.splitState, splitProp);
      assert.equal(ctx.viewportEligible, false);
      SidebarSubagentTree({
        nodes: [],
        onSelectConversation: () => {},
        splitState: splitProp,
        splitViewportEligible: false,
      });
    }
    assert.equal(env.getStats().activeMqlListeners, beforeListeners);
    assert.equal(env.getStats().rawResizeListeners, 0);

    // Unsubscribing all consumers cleans up the shared matchMedia listener
    reactStub.flushTrackedUnsubs();
    assert.equal(env.getStats().activeMqlListeners, 0);

    // Fallback when matchMedia is missing shares 1 window.resize listener and cleans up on unmount
    const prevMatchMedia = (env.fakeWin as { matchMedia?: unknown }).matchMedia;
    (env.fakeWin as { matchMedia?: unknown }).matchMedia = undefined;
    env.fakeWin.innerWidth = 1280;
    try {
      assert.equal(useSplitViewportEligible(1024), true);
      assert.equal(useSplitViewportEligible(1024), true);
      assert.equal(env.getStats().rawResizeListeners, 1);
      reactStub.flushTrackedUnsubs();
      assert.equal(env.getStats().rawResizeListeners, 0);
    } finally {
      (env.fakeWin as { matchMedia?: unknown }).matchMedia = prevMatchMedia;
    }
  });
});

describe('A-211 P0-2 & P1-1: direct-DOM gutter drag, debounced persistence, and memoized SplitPaneContainer', () => {
  it('drives left pane via direct DOM on pointermove and commits ratio once on pointerup', async (t) => {
    const reactStub = (await import('react')) as unknown as {
      beginHookCapture: () => void;
      endHookCapture: () => Array<{ current?: unknown }>;
      flushTrackedUnsubs: () => void;
    };
    const { SplitWorkspaceLayout } = await import('../src/features/split-pane/SplitWorkspaceLayout.tsx');
    const { SplitPaneContainer } = await import('../src/features/split-pane/SplitPaneContainer.tsx');
    const { applyOpenConversationInSplit, createInitialSplitPaneState } = await import('../src/store/splitPaneModel.ts');

    const env = installFakeBrowserWindow(1440);
    t.after(() => {
      reactStub.flushTrackedUnsubs();
      env.restore();
    });

    assert.equal((SplitPaneContainer as unknown as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));

    const splitState = applyOpenConversationInSplit(createInitialSplitPaneState(), 'c1', 'c2');
    const ratioCommits: number[] = [];

    reactStub.beginHookCapture();
    const tree = SplitWorkspaceLayout({
      splitStateOverride: splitState,
      viewportEligibleOverride: true,
      onSetRatio: (r) => ratioCommits.push(r),
      children: null,
    }) as unknown as { props: { children: Array<{ props: Record<string, unknown> }> } };
    const captured = reactStub.endHookCapture();

    const styleSetCalls: Array<{ key: string; value: string }> = [];
    const fakeLeftPane = { style: { flex: '' } };
    const fakeGutterAttrs = new Map<string, string>();
    const fakeGutter = {
      setAttribute: (k: string, v: string) => fakeGutterAttrs.set(k, v),
    };
    const fakeLayoutEl = {
      getBoundingClientRect: () => ({ left: 0, width: 1000 }),
      querySelector: (sel: string) => (sel === '[data-split-pane="left"]' ? fakeLeftPane : null),
      style: { setProperty: (key: string, value: string) => styleSetCalls.push({ key, value }) },
    };

    const refSlot = captured.find((item) => item && 'current' in item && item.current === null);
    assert.ok(refSlot, 'layoutRef slot should exist');
    refSlot.current = fakeLayoutEl;

    const gutterEl = tree.props.children[1];
    const onPointerDown = gutterEl.props.onPointerDown as (ev: unknown) => void;
    const onDoubleClick = gutterEl.props.onDoubleClick as () => void;
    const onKeyDown = gutterEl.props.onKeyDown as (ev: unknown) => void;

    onPointerDown({ button: 0, preventDefault: () => {}, currentTarget: fakeGutter });
    for (const x of [360, 420, 580, 620]) {
      env.fakeWin.dispatch('pointermove', { clientX: x });
    }
    assert.equal(ratioCommits.length, 0, 'pointermove must not trigger store commits/re-renders');
    assert.equal(fakeLeftPane.style.flex, '0 0 calc(62%)');
    assert.equal(fakeGutterAttrs.get('aria-valuenow'), '62');
    assert.equal(styleSetCalls[styleSetCalls.length - 1]?.value, '0.62');

    env.fakeWin.dispatch('pointerup', {});
    assert.deepEqual(ratioCommits, [0.62]);
    assert.equal(env.getStats().winListeners.get('pointermove')?.size ?? 0, 0);

    // Keyboard & double-click still commit immediately
    onKeyDown({ key: 'ArrowRight', preventDefault: () => {} });
    onDoubleClick();
    assert.deepEqual(ratioCommits, [0.62, 0.55, 0.5]);
  });

  it('debounces localStorage writes in splitPaneStore, workspaceHubStore, and daemonStorePhase4 with pagehide flush', async (t) => {
    const { createSplitPaneStore, SPLIT_PANE_RATIO_STORAGE_KEY } = await import('../src/store/splitPaneStore.ts');
    const {
      RIGHT_SIDEBAR_WIDTH_STORAGE_KEY,
      resetWorkspaceHubState,
      setWorkspaceHubWidth,
      getWorkspaceHubState,
    } = await import('../src/features/workspace-hub/workspaceHubStore.ts');
    const { createDaemonStore } = await import('../src/store/daemonStore.ts');

    const env = installFakeBrowserWindow(1440);
    const sp = createSplitPaneStore({ bindGlobalBridges: false });
    const ds = createDaemonStore();
    t.after(() => {
      sp.dispose();
      ds.disconnectSse();
      resetWorkspaceHubState();
      env.restore();
    });

    sp.setLeftRatio(0.41);
    sp.setLeftRatio(0.57);
    sp.setLeftRatio(0.63);
    assert.equal(sp.getState().leftRatio, 0.63);

    setWorkspaceHubWidth(400);
    setWorkspaceHubWidth(510);
    assert.equal(getWorkspaceHubState().width, 510);

    ds.setSidebarWidth(240);
    ds.setSidebarWidth(310);
    assert.equal(ds.getState().sidebarWidth, 310);

    assert.equal(env.storageSetCalls.length, 0, 'Rapid resizer updates must not synchronously call localStorage.setItem');

    env.fakeWin.dispatch('pagehide', {});
    assert.equal(env.storageMap.get(SPLIT_PANE_RATIO_STORAGE_KEY), '0.63');
    assert.equal(env.storageMap.get(RIGHT_SIDEBAR_WIDTH_STORAGE_KEY), '510');
    assert.equal(env.storageMap.get('mbot.ui.sidebarWidth'), '310');
    assert.equal(env.storageSetCalls.length, 3, 'Should coalesce all rapid writes into 1 write per store on flush');
  });

  it('keeps useWorkspaceHubOpen and ChatWorkspace shallow hub slice invariant across hub width drags', async (t) => {
    const reactStub = (await import('react')) as unknown as {
      beginHookCapture: () => void;
      endHookCapture: () => Array<{ getSnapshot?: () => unknown }>;
      flushTrackedUnsubs: () => void;
    };
    const {
      openRightSidebarTab,
      resetWorkspaceHubState,
      setWorkspaceHubWidth,
      useWorkspaceHubOpen,
      useWorkspaceHubStoreShallow,
    } = await import('../src/features/workspace-hub/workspaceHubStore.ts');

    const env = installFakeBrowserWindow(1440);
    t.after(() => {
      reactStub.flushTrackedUnsubs();
      resetWorkspaceHubState();
      env.restore();
    });

    openRightSidebarTab('files');
    reactStub.beginHookCapture();
    const isOpen = useWorkspaceHubOpen();
    const chatHubSlice = useWorkspaceHubStoreShallow((h) => ({
      hubOpen: h.open,
      hubMaximized: h.maximized,
      isBtwTab: h.activeTab === 'btw',
    }));
    const hooks = reactStub.endHookCapture().filter((h) => typeof h.getSnapshot === 'function');
    assert.equal(isOpen, true);
    assert.deepEqual(chatHubSlice, { hubOpen: true, hubMaximized: false, isBtwTab: false });

    setWorkspaceHubWidth(540);
    setWorkspaceHubWidth(600);
    assert.equal(hooks[0]?.getSnapshot?.(), true);
    assert.equal(hooks[1]?.getSnapshot?.(), chatHubSlice, 'ChatWorkspace hub slice reference must stay identical on width drag');
  });
});

describe('A-211 P1-3: daemonState applyMessageCreatedPayload avoids redundant clone/sort', () => {
  it('preserves conversations reference when updatedAt does not advance and avoids sort when top conv advances', async () => {
    const { applyStreamEnvelope, createInitialDaemonState } = await import('../src/store/daemonState.ts');

    const convA = {
      id: 'c-top', kind: 'group' as const, title: 'Top', replyMode: 'lead' as const, cwd: '/repo',
      keepAlive: true, members: [], createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:05:00.000Z',
    };
    const convB = {
      id: 'c-second', kind: 'group' as const, title: 'Second', replyMode: 'lead' as const, cwd: '/repo',
      keepAlive: true, members: [], createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:01:00.000Z',
    };

    const s0 = { ...createInitialDaemonState(), conversations: [convA, convB] };

    // 1. Message with createdAt <= convA.updatedAt does not clone or re-sort state.conversations
    const s1 = applyStreamEnvelope(s0, {
      seq: 1, conversationId: 'c-top', threadId: null, timestamp: '2026-12-31T00:04:00.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 1, id: 'm1', streamSeq: 1, conversationId: 'c-top', threadId: null,
          senderKind: 'user', senderId: 'u1', content: 'hi', mentions: [], createdAt: '2026-12-31T00:04:00.000Z',
        },
      },
    });
    assert.equal(s1.conversations, s0.conversations, 'Conversations array reference should stay identical when updatedAt does not advance');

    // 2. Message advancing index 0 updatedAt keeps index 0 at top without reordering
    const s2 = applyStreamEnvelope(s1, {
      seq: 2, conversationId: 'c-top', threadId: null, timestamp: '2026-12-31T00:06:00.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 2, id: 'm2', streamSeq: 2, conversationId: 'c-top', threadId: null,
          senderKind: 'partner', senderId: 'alpha', content: 'ok', mentions: [], createdAt: '2026-12-31T00:06:00.000Z',
        },
      },
    });
    assert.equal(s2.conversations[0]?.id, 'c-top');
    assert.equal(s2.conversations[0]?.updatedAt, '2026-12-31T00:06:00.000Z');
    assert.equal(s2.conversations[1], convB);

    // 3. Message on second conversation newer than top reorders it to index 0
    const s3 = applyStreamEnvelope(s2, {
      seq: 3, conversationId: 'c-second', threadId: null, timestamp: '2026-12-31T00:07:00.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 3, id: 'm3', streamSeq: 3, conversationId: 'c-second', threadId: null,
          senderKind: 'user', senderId: 'u1', content: 'bump', mentions: [], createdAt: '2026-12-31T00:07:00.000Z',
        },
      },
    });
    assert.deepEqual(s3.conversations.map((c) => c.id), ['c-second', 'c-top']);
  });
});
