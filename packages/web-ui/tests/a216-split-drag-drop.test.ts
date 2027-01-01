/**
 * Purpose: Comprehensive A-216 drag-to-split model, pointer lifecycle, SSR integration, and hygiene tests.
 * Context: Verifies T3-Code-style conversation, subagent, and pane-header drag behavior across split layouts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a216-split-drag-drop.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, React 19, react-dom/server, TypeScript.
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
import { I18nextProvider } from 'react-i18next';
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import {
  applyOpenConversationInSplit,
  applyOpenSubagentInSplit,
  createInitialSplitPaneState,
  type SplitPaneState,
} from '../src/store/splitPaneModel.ts';
import {
  beginSplitPointerDrag,
  createSplitDragStore,
  executeSplitDrop,
  getSplitDragSourceKey,
  resolveSplitDropContainerRect,
  resolveSplitDropZone,
  type SplitDragPayload,
  type SplitDropRect,
  type SplitPointerDownEventLike,
} from '../src/features/split-pane/splitDragStore.ts';
import type { SubagentPaneEntry } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:a216-css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:a216-css') return { format: 'module', source: 'export default {};', shortCircuit: true };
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

function makeEntry(conversationId: string, id: string): SubagentPaneEntry {
  return {
    paneId: `pane-${id}`, conversationId, threadId: null, rootToolCallId: id,
    pathToolCallIds: [id], depth: 1, roleLabel: `Worker-${id}`,
  };
}

function makeRect(): SplitDropRect {
  return { left: 100, top: 40, width: 1000, height: 700 };
}

function makeConversationPayload(id = 'c3'): SplitDragPayload {
  return { kind: 'conversation', conversationId: id, title: `Chat ${id}` };
}

function makeSubagentPayload(): SplitDragPayload {
  return { kind: 'subagent', parentConversationId: 'c1', lineage: [makeEntry('c1', 'worker')], title: 'Worker' };
}

function makeHeaderPayload(slot: 'left' | 'right'): SplitDragPayload {
  return { kind: 'pane-header', sourceSlot: slot, conversationId: slot === 'left' ? 'c1' : 'c2', title: slot.toUpperCase() };
}

function makeStoreSpy() {
  const calls: Array<{ kind: string; value?: string }> = [];
  return {
    calls,
    store: {
      async openConversationInSplit(id: string, slot?: 'left' | 'right') { calls.push({ kind: `open-${slot}`, value: id }); },
      openSubagentInRightSplit(id: string) { calls.push({ kind: 'subagent', value: id }); },
      async focusSlot(slot: 'left' | 'right') { calls.push({ kind: `focus-${slot}` }); },
      swapPanes() { calls.push({ kind: 'swap' }); },
    },
  };
}

function makeSplitState(): SplitPaneState {
  return applyOpenConversationInSplit(createInitialSplitPaneState(0.62), 'c1', 'c2');
}

function makeTarget(selector: string): EventTarget {
  return { closest: (value: string) => value.includes(selector) ? {} : null } as unknown as EventTarget;
}

function installFakeBrowser() {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const body = { style: { userSelect: '', cursor: '' } };
  const fakeWindow = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) { listeners.get(type)?.delete(listener); },
    getSelection: () => ({ removeAllRanges: () => undefined }),
    dispatch(type: string, event: Record<string, unknown> = {}) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
  };
  const fakeDocument = {
    body,
    visibilityState: 'visible',
    addEventListener: fakeWindow.addEventListener,
    removeEventListener: fakeWindow.removeEventListener,
    querySelector: () => null,
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  return {
    fakeWindow,
    restore() {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else Reflect.deleteProperty(globalThis, 'window');
      if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
      else Reflect.deleteProperty(globalThis, 'document');
    },
  };
}

function pointerEvent(overrides: Record<string, unknown> = {}): SplitPointerDownEventLike {
  return {
    button: 0, pointerType: 'mouse', clientX: 200, clientY: 200,
    metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, target: {}, ...overrides,
  } as SplitPointerDownEventLike;
}

describe('A-216 split model and drop-zone semantics', () => {
  it('resolves single-pane left/right/same-conversation and active split replacement/focus/swap', () => {
    const single = createInitialSplitPaneState();
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 200, clientY: 100, splitState: single, activeConversationId: 'c1', payload: makeConversationPayload('c1') }), 'same-conversation');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 200, clientY: 100, splitState: single, activeConversationId: 'c1', payload: makeConversationPayload('c3') }), 'split-left');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 800, clientY: 100, splitState: single, activeConversationId: 'c1', payload: makeConversationPayload('c3') }), 'split-right');

    const active = makeSplitState();
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 200, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload('c3') }), 'replace-left');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 800, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload('c3') }), 'replace-right');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 200, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload('c1') }), 'focus-left');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 800, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload('c1') }), 'swap-right');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 800, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload('c2') }), 'focus-right');
    assert.equal(resolveSplitDropZone({ rect: null, clientX: 200, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload() }), null);
  });

  it('resolves subagent and pane-header zones, including custom ratio and own-side no-op', () => {
    const active = makeSplitState();
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 200, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeSubagentPayload() }), 'subagent-right');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 300, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeHeaderPayload('left') }), null);
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 900, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeHeaderPayload('left') }), 'swap-right');
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 900, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeHeaderPayload('right') }), null);
    assert.equal(resolveSplitDropZone({ rect: makeRect(), clientX: 99, clientY: 100, splitState: active, activeConversationId: 'c2', payload: makeConversationPayload() }), null);
  });

  it('commits all payload types and ignores invalid or same-conversation drops', async () => {
    const spy = makeStoreSpy();
    assert.equal(executeSplitDrop(makeConversationPayload('c3'), 'split-left', spy.store), true);
    assert.equal(executeSplitDrop(makeConversationPayload('c4'), 'focus-right', spy.store), true);
    assert.equal(executeSplitDrop(makeSubagentPayload(), 'subagent-right', spy.store), true);
    assert.equal(executeSplitDrop(makeHeaderPayload('left'), 'swap-right', spy.store), true);
    assert.equal(executeSplitDrop(makeConversationPayload(), 'same-conversation', spy.store), false);
    assert.equal(executeSplitDrop(makeConversationPayload(), null, spy.store), false);
    assert.equal(executeSplitDrop(makeSubagentPayload(), 'split-right', spy.store), false);
    assert.equal(executeSplitDrop(makeHeaderPayload('left'), 'focus-left', spy.store), false);
    await Promise.resolve();
    assert.deepEqual(spy.calls, [
      { kind: 'open-left', value: 'c3' }, { kind: 'focus-right' },
      { kind: 'subagent', value: 'c1' }, { kind: 'swap' },
    ]);
  });

  it('keeps source keys stable and locates the real workspace center before generic fallbacks', () => {
    assert.equal(getSplitDragSourceKey(makeConversationPayload('c1')), 'conv:c1');
    assert.equal(getSplitDragSourceKey(makeHeaderPayload('left')), 'pane:left:c1');
    assert.equal(getSplitDragSourceKey(makeSubagentPayload()), 'sub:c1:pane-worker');
    const target = { getBoundingClientRect: () => makeRect() };
    assert.deepEqual(resolveSplitDropContainerRect(target), makeRect());
    const prevDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: (selector: string) => selector === '.mbot-shell__workspace > .mbot-shell__center' ? target : null },
    });
    try { assert.deepEqual(resolveSplitDropContainerRect(), makeRect()); }
    finally { Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument }); }
  });
});

describe('A-216 pointer drag lifecycle and guards', () => {
  it('uses six-pixel hysteresis, updates hover zone, commits on pointerup, and suppresses click', async (t) => {
    const env = installFakeBrowser();
    const dragStore = createSplitDragStore();
    const spy = makeStoreSpy();
    t.after(env.restore);
    assert.equal(beginSplitPointerDrag(pointerEvent(), makeConversationPayload('c3'), {
      viewportEligible: true, dragStore, splitStore: { ...spy.store, getState: () => createInitialSplitPaneState() },
      daemon: { getState: () => ({ activeConversationId: 'c1' }) } as never, getTargetRect: makeRect,
    }), true);
    env.fakeWindow.dispatch('pointermove', { clientX: 205, clientY: 200 });
    assert.equal(dragStore.getState().active, false);
    env.fakeWindow.dispatch('pointermove', { clientX: 206, clientY: 200 });
    assert.equal(dragStore.getState().active, true);
    assert.equal(dragStore.getState().hoverZone, 'split-left');
    env.fakeWindow.dispatch('pointermove', { clientX: 900, clientY: 200 });
    assert.equal(dragStore.getState().hoverZone, 'split-right');
    env.fakeWindow.dispatch('pointerup', { clientX: 900, clientY: 200 });
    await Promise.resolve();
    assert.equal(dragStore.getState().active, false);
    assert.deepEqual(spy.calls, [{ kind: 'open-right', value: 'c3' }]);
    let prevented = false;
    env.fakeWindow.dispatch('click', { preventDefault: () => { prevented = true; }, stopPropagation: () => undefined });
    assert.equal(prevented, true);
  });

  it('cleans active sessions on Escape, blur, pointercancel, and hidden visibility', (t) => {
    const env = installFakeBrowser();
    t.after(env.restore);
    for (const eventName of ['keydown', 'blur', 'pointercancel', 'visibilitychange']) {
      const dragStore = createSplitDragStore();
      beginSplitPointerDrag(pointerEvent(), makeConversationPayload(), {
        viewportEligible: true, dragStore, getTargetRect: makeRect,
        daemon: { getState: () => ({ activeConversationId: 'c1' }) } as never,
      });
      env.fakeWindow.dispatch('pointermove', { clientX: 206, clientY: 200 });
      if (eventName === 'keydown') env.fakeWindow.dispatch(eventName, { key: 'Escape', preventDefault: () => undefined, stopPropagation: () => undefined });
      else if (eventName === 'visibilitychange') {
        Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: 'hidden' });
        env.fakeWindow.dispatch(eventName);
        Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: 'visible' });
      } else env.fakeWindow.dispatch(eventName);
      assert.equal(dragStore.getState().active, false, eventName);
    }
  });

  it('rejects touch, non-left button, modifiers, narrow viewport, multi-select, and nested action targets', (t) => {
    const env = installFakeBrowser();
    t.after(env.restore);
    const cases = [
      { pointerType: 'touch' }, { button: 2 }, { metaKey: true }, { ctrlKey: true },
      { shiftKey: true }, { altKey: true },
    ];
    for (const overrides of cases) {
      assert.equal(beginSplitPointerDrag(pointerEvent(overrides), makeConversationPayload(), { viewportEligible: true }), false);
    }
    assert.equal(beginSplitPointerDrag(pointerEvent(), makeConversationPayload(), { viewportEligible: false }), false);
    assert.equal(beginSplitPointerDrag(pointerEvent(), makeConversationPayload(), { viewportEligible: true, multiSelectActive: true }), false);
    assert.equal(beginSplitPointerDrag(pointerEvent({ target: makeTarget('.mbot-conv-actions') }), makeConversationPayload(), { viewportEligible: true }), false);
  });
});

describe('A-216 overlay, layout, and drag-source integration', () => {
  it('renders localized ghost, left/right zones, same-conversation hint, and ratio preview', async () => {
    ensureTsxHooks();
    initUiI18n();
    await i18n.changeLanguage('en-US');
    const { SplitDropOverlay } = await import('../src/features/split-pane/SplitDropOverlay.tsx');
    const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(SplitDropOverlay, {
      splitState: makeSplitState(), disablePortal: true, targetRectOverride: makeRect(),
      dragStateOverride: { active: true, payload: makeConversationPayload('c3'), clientX: 250, clientY: 180, hoverZone: 'same-conversation' },
    })));
    assert.match(html, /data-testid="split-drag-ghost"/);
    assert.match(html, /data-testid="split-drop-zone-left"/);
    assert.match(html, /data-testid="split-drop-zone-right"/);
    assert.match(html, /Already open here/);
    assert.match(html, /flex:0 0 62%/);
  });

  it('preserves idle single-pane children and wires conversation, subagent, and header drag sources', async () => {
    ensureTsxHooks();
    const [{ SplitWorkspaceLayout }, { SplitPaneHeader }, { ConversationRow }, { SidebarSubagentTree }] = await Promise.all([
      import('../src/features/split-pane/SplitWorkspaceLayout.tsx'),
      import('../src/features/split-pane/SplitPaneHeader.tsx'),
      import('../src/features/sidebar/ConversationRow.tsx'),
      import('../src/features/sidebar/SidebarSubagentTree.tsx'),
    ]);
    const idle = renderToStaticMarkup(createElement(SplitWorkspaceLayout, {
      splitStateOverride: createInitialSplitPaneState(), viewportEligibleOverride: true,
      children: createElement('section', { 'data-testid': 'direct-child' }, 'Idle'),
    }));
    assert.match(idle, /^<section[^>]*data-testid="direct-child"/);
    assert.doesNotMatch(idle, /split-workspace-layout/);

    initUiI18n();
    const header = renderToStaticMarkup(createElement(SplitPaneHeader, {
      slot: 'left', isFocused: true, title: 'Chat c1', rightPaneKind: 'conversation', conversationId: 'c1', viewportEligible: true,
    }));
    assert.match(header, /data-split-drag-source="true"/);
    const rowSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ConversationRow.tsx'), 'utf8');
    const treeSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarSubagentTree.tsx'), 'utf8');
    assert.match(rowSource, /onPointerDown=\{onPointerDown\}/);
    assert.match(treeSource, /onPointerDown=\{onPointerDown\}/);
    assert.equal(typeof ConversationRow, 'object');
    assert.equal(typeof SidebarSubagentTree, 'function');
  });
});

describe('A-216 source budgets and localization hygiene', () => {
  it('keeps touched drag sources within 500 lines with explicit ESM and no hardcoded Chinese', () => {
    const files = [
      'packages/web-ui/src/store/splitPaneModel.ts', 'packages/web-ui/src/store/splitPaneStore.ts',
      'packages/web-ui/src/features/split-pane/splitDragStore.ts', 'packages/web-ui/src/features/split-pane/SplitDropOverlay.tsx',
      'packages/web-ui/src/features/split-pane/SplitWorkspaceLayout.tsx', 'packages/web-ui/src/features/split-pane/SplitPaneContainer.tsx',
      'packages/web-ui/src/features/split-pane/SplitPaneHeader.tsx', 'packages/web-ui/src/features/sidebar/sidebarSplitDrag.ts',
      'packages/web-ui/src/features/sidebar/ConversationRow.tsx', 'packages/web-ui/src/features/sidebar/SidebarSubagentTree.tsx',
    ];
    for (const rel of files) {
      const source = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.ok(source.trimEnd().split('\n').length <= 500, `${rel} exceeds 500 lines`);
      assert.equal(/[\u4e00-\u9fff]/.test(source), false, `${rel} contains hardcoded Chinese`);
      assert.equal(/from ['"][^./][^'"]*['"]/.test(source.replace(/from ['"](?:react|react-dom|react-i18next|lucide-react|typescript|node:[^'"]+)['"]/g, '')), false, `${rel} has unexpected bare import`);
    }
  });
});
