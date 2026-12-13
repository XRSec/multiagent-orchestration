/**
 * Purpose: Manages mounted @xterm/xterm instances with a strict T90-Perf LRU WebGL pool (<= 2 contexts), DOM fallback, and visibility pause.
 * Context: Used by RightSidebarTerminalTab; accepts DI factories so Node tests verify LRU eviction, context loss, visibility, and 0x0 resize guards.
 * Exports/Usage: Export MAX_WEBGL_CONTEXTS, createXtermPool, and xterm pool interfaces from './xtermPool.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), @xterm/xterm and addons.
 */
import * as xtermFitNs from '@xterm/addon-fit';
import * as xtermSearchNs from '@xterm/addon-search';
import * as xtermWebLinksNs from '@xterm/addon-web-links';
import * as xtermWebglNs from '@xterm/addon-webgl';
import * as xtermNs from '@xterm/xterm';
import type { IDisposable, ILinkProvider, ITheme } from '@xterm/xterm';
import { resolveTerminalFontFamily } from './terminalTheme.ts';

export const MAX_WEBGL_CONTEXTS = 2;

export interface XtermTerminalLike {
  cols: number; rows: number; options: Record<string, unknown>;
  textarea?: HTMLTextAreaElement | null; element?: HTMLElement | null;
  open(parent: HTMLElement): void; write(data: string | Uint8Array): void;
  reset(): void; clear(): void; focus(): void; dispose(): void; clearTextureAtlas?(): void;
  getSelection(): string; clearSelection(): void;
  onData(listener: (data: string) => void): IDisposable;
  onSelectionChange(listener: () => void): IDisposable;
  onTitleChange(listener: (title: string) => void): IDisposable;
  loadAddon(addon: unknown): void;
  registerLinkProvider(provider: ILinkProvider): IDisposable;
  buffer?: { active: { cursorX?: number; cursorY?: number; getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined } };
}

export interface FitAddonLike { fit(): void; dispose(): void; }
export interface WebglAddonLike { readonly onContextLoss: (listener: () => void) => IDisposable; dispose(): void; }
export interface SearchAddonLike {
  findNext(term: string, opts?: { caseSensitive?: boolean; incremental?: boolean }): boolean;
  findPrevious(term: string, opts?: { caseSensitive?: boolean }): boolean; clearDecorations?(): void; dispose(): void;
}
export interface WebLinksAddonLike { dispose(): void; }

export interface XtermPoolFactories {
  createTerminal(options: Record<string, unknown>): XtermTerminalLike;
  createFitAddon(): FitAddonLike; createWebglAddon(): WebglAddonLike; createSearchAddon(): SearchAddonLike;
  createWebLinksAddon(handler?: (event: MouseEvent, uri: string) => void): WebLinksAddonLike;
  observeResize?(el: HTMLElement, cb: () => void): () => void;
  scheduleRaf?(cb: () => void): number; cancelRaf?(id: number): void; isDocumentHidden?(): boolean;
}

export interface MountTerminalParams {
  readonly id: string; readonly container: HTMLElement; readonly theme: ITheme; readonly visible: boolean;
  readonly fontSize?: number; readonly cursorStyle?: 'block' | 'underline' | 'bar';
  readonly linkProvider?: ILinkProvider; readonly createLinkProvider?: (terminal: XtermTerminalLike) => ILinkProvider;
  readonly onData?: (data: string) => void; readonly onResize?: (cols: number, rows: number) => void;
  readonly onSelectionChange?: (selection: string) => void; readonly onTitleChange?: (title: string) => void;
}

interface PoolEntry {
  readonly id: string; readonly container: HTMLElement; readonly terminal: XtermTerminalLike;
  readonly fitAddon: FitAddonLike; readonly searchAddon: SearchAddonLike;
  readonly disposables: IDisposable[]; readonly stopResize: () => void;
  readonly onResize?: (cols: number, rows: number) => void;
  visible: boolean; webglAddon: WebglAddonLike | null; webglFailed: boolean;
  rafId: number | null; lastCols: number; lastRows: number; lastWidth: number; lastHeight: number;
}

interface PoolState {
  readonly factories: XtermPoolFactories; readonly entries: Map<string, PoolEntry>;
  readonly webglMruOrder: string[]; visibilityUnsub: (() => void) | null; lastThemeSig: string; fontsReadyHooked: boolean;
}

const unwrapCjs = <T,>(ns: T): T => (ns as { default?: T }).default ?? ns;

function defaultObserveResize(el: HTMLElement, cb: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => undefined;
  const ro = new ResizeObserver(cb); ro.observe(el); return () => ro.disconnect();
}

function createDefaultFactories(): XtermPoolFactories {
  const { Terminal } = unwrapCjs(xtermNs); const { FitAddon } = unwrapCjs(xtermFitNs);
  const { WebglAddon } = unwrapCjs(xtermWebglNs); const { SearchAddon } = unwrapCjs(xtermSearchNs);
  const { WebLinksAddon } = unwrapCjs(xtermWebLinksNs);
  return {
    createTerminal: (opts) => new Terminal(opts as ConstructorParameters<typeof Terminal>[0]) as unknown as XtermTerminalLike,
    createFitAddon: () => new FitAddon(), createWebglAddon: () => new WebglAddon(),
    createSearchAddon: () => new SearchAddon(), createWebLinksAddon: (h) => new WebLinksAddon(h),
    observeResize: defaultObserveResize,
    scheduleRaf: (cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : 0),
    cancelRaf: (id) => { if (typeof cancelAnimationFrame === 'function' && id) cancelAnimationFrame(id); },
    isDocumentHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  };
}

function disposeWebglSlot(state: PoolState, id: string): void {
  const idx = state.webglMruOrder.indexOf(id);
  if (idx !== -1) state.webglMruOrder.splice(idx, 1);
  const entry = state.entries.get(id);
  if (!entry?.webglAddon) return;
  const addon = entry.webglAddon; entry.webglAddon = null;
  try { addon.dispose(); } catch { /* ignore addon dispose error */ }
}

function releaseAllWebglContexts(state: PoolState): void {
  for (const id of [...state.webglMruOrder]) disposeWebglSlot(state, id);
}

function acquireWebglSlot(state: PoolState, id: string): boolean {
  const entry = state.entries.get(id);
  if (!entry || !entry.visible || entry.webglFailed || state.factories.isDocumentHidden?.()) return false;
  const existingIdx = state.webglMruOrder.indexOf(id);
  if (existingIdx !== -1) { state.webglMruOrder.splice(existingIdx, 1); state.webglMruOrder.push(id); return true; }
  while (state.webglMruOrder.length >= MAX_WEBGL_CONTEXTS) {
    const lruId = state.webglMruOrder.shift();
    if (lruId) disposeWebglSlot(state, lruId);
  }
  try {
    const addon = state.factories.createWebglAddon();
    entry.disposables.push(addon.onContextLoss(() => { disposeWebglSlot(state, id); entry.webglFailed = true; }));
    entry.terminal.loadAddon(addon);
    entry.webglAddon = addon;
    state.webglMruOrder.push(id);
    return true;
  } catch {
    disposeWebglSlot(state, id); entry.webglFailed = true; return false;
  }
}

function canRunFit(entry: PoolEntry | undefined): entry is PoolEntry {
  if (!entry || !entry.visible) return false;
  const w = entry.container.clientWidth, h = entry.container.clientHeight;
  return w > 0 && h > 0 && (w !== entry.lastWidth || h !== entry.lastHeight);
}

function runFitNow(state: PoolState, id: string): void {
  const entry = state.entries.get(id);
  if (!canRunFit(entry)) return;
  entry.lastWidth = entry.container.clientWidth; entry.lastHeight = entry.container.clientHeight;
  try { entry.fitAddon.fit(); } catch { return; }
  const { cols, rows } = entry.terminal;
  if (cols > 0 && rows > 0 && (cols !== entry.lastCols || rows !== entry.lastRows)) {
    entry.lastCols = cols; entry.lastRows = rows; entry.onResize?.(cols, rows);
  }
}

function scheduleFit(state: PoolState, id: string): void {
  const entry = state.entries.get(id);
  if (!entry || !entry.visible) return;
  if (entry.rafId !== null) state.factories.cancelRaf?.(entry.rafId);
  entry.rafId = state.factories.scheduleRaf?.(() => { entry.rafId = null; runFitNow(state, id); }) ?? 0;
  if (entry.rafId === 0) { entry.rafId = null; runFitNow(state, id); }
}

function ensureVisibilityListener(state: PoolState): void {
  const ready = typeof document !== 'undefined' ? document.fonts?.ready : undefined;
  if (!state.fontsReadyHooked && ready && typeof ready.then === 'function') {
    state.fontsReadyHooked = true;
    void ready.then(() => {
      for (const e of state.entries.values()) {
        e.terminal.clearTextureAtlas?.(); e.lastWidth = 0; e.lastHeight = 0;
        if (e.visible) scheduleFit(state, e.id);
      }
    }, () => undefined);
  }
  if (state.visibilityUnsub || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  const onVis = (): void => {
    if (state.factories.isDocumentHidden?.()) { releaseAllWebglContexts(state); return; }
    for (const entry of state.entries.values()) if (entry.visible) { acquireWebglSlot(state, entry.id); scheduleFit(state, entry.id); }
  };
  document.addEventListener('visibilitychange', onVis);
  state.visibilityUnsub = () => document.removeEventListener('visibilitychange', onVis);
}

function bindTerminalListeners(terminal: XtermTerminalLike, params: MountTerminalParams, disposables: IDisposable[]): void {
  const provider = params.createLinkProvider ? params.createLinkProvider(terminal) : params.linkProvider;
  if (provider) disposables.push(terminal.registerLinkProvider(provider));
  if (params.onData) disposables.push(terminal.onData(params.onData));
  if (params.onSelectionChange) disposables.push(terminal.onSelectionChange(() => params.onSelectionChange?.(terminal.getSelection())));
  if (params.onTitleChange) disposables.push(terminal.onTitleChange(params.onTitleChange));
}

function mountEntry(state: PoolState, params: MountTerminalParams): void {
  if (state.entries.has(params.id)) return;
  const terminal = state.factories.createTerminal({
    theme: params.theme, fontSize: params.fontSize ?? 13, cursorStyle: params.cursorStyle ?? 'block',
    cursorBlink: true, scrollback: 5000, allowProposedApi: true, fontFamily: resolveTerminalFontFamily(),
  });
  const fitAddon = state.factories.createFitAddon();
  const searchAddon = state.factories.createSearchAddon();
  const webLinksAddon = state.factories.createWebLinksAddon((_ev, uri) => { if (typeof window !== 'undefined') window.open(uri, '_blank', 'noopener,noreferrer'); });
  terminal.loadAddon(fitAddon); terminal.loadAddon(searchAddon); terminal.loadAddon(webLinksAddon);
  const disposables: IDisposable[] = [webLinksAddon, searchAddon, fitAddon];
  bindTerminalListeners(terminal, params, disposables);
  terminal.open(params.container);
  const stopResize = (state.factories.observeResize ?? defaultObserveResize)(params.container, () => scheduleFit(state, params.id));
  state.entries.set(params.id, {
    id: params.id, container: params.container, terminal, fitAddon, searchAddon, disposables, stopResize,
    onResize: params.onResize, visible: params.visible, webglAddon: null, webglFailed: false, rafId: null,
    lastCols: terminal.cols, lastRows: terminal.rows, lastWidth: 0, lastHeight: 0,
  });
  ensureVisibilityListener(state);
  if (params.visible) { acquireWebglSlot(state, params.id); runFitNow(state, params.id); }
}

function disposeEntry(state: PoolState, id: string): void {
  const entry = state.entries.get(id);
  if (!entry) return;
  disposeWebglSlot(state, id);
  if (entry.rafId !== null) state.factories.cancelRaf?.(entry.rafId);
  entry.stopResize();
  for (const d of entry.disposables) { try { d.dispose(); } catch { /* ignore */ } }
  try { entry.terminal.dispose(); } catch { /* ignore */ }
  state.entries.delete(id);
  if (state.entries.size === 0 && state.visibilityUnsub) { state.visibilityUnsub(); state.visibilityUnsub = null; }
}

function setEntryVisible(state: PoolState, id: string, visible: boolean): void {
  const entry = state.entries.get(id);
  if (!entry) return;
  const wasVisible = entry.visible;
  entry.visible = visible;
  if (!visible) disposeWebglSlot(state, id);
  else { acquireWebglSlot(state, id); if (!wasVisible) scheduleFit(state, id); }
}

function updatePoolTheme(state: PoolState, theme: ITheme): void {
  const sig = JSON.stringify(theme);
  if (sig === state.lastThemeSig) return;
  state.lastThemeSig = sig;
  for (const e of state.entries.values()) e.terminal.options = { theme };
}

function updatePoolOptions(state: PoolState, opts: { fontSize?: number; cursorStyle?: 'block' | 'underline' | 'bar' }): void {
  for (const e of state.entries.values()) {
    const fontChanged = opts.fontSize !== undefined && e.terminal.options.fontSize !== opts.fontSize;
    const cursorChanged = opts.cursorStyle !== undefined && e.terminal.options.cursorStyle !== opts.cursorStyle;
    if (!fontChanged && !cursorChanged) continue;
    e.terminal.options = { ...(fontChanged ? { fontSize: opts.fontSize } : {}), ...(cursorChanged ? { cursorStyle: opts.cursorStyle } : {}) };
    if (fontChanged) { e.lastWidth = 0; e.lastHeight = 0; scheduleFit(state, e.id); }
  }
}

export function createXtermPool(customFactories?: Partial<XtermPoolFactories>) {
  const state: PoolState = {
    factories: { ...createDefaultFactories(), ...customFactories }, entries: new Map(), webglMruOrder: [],
    visibilityUnsub: null, lastThemeSig: '', fontsReadyHooked: false,
  };
  return {
    mount: (params: MountTerminalParams) => mountEntry(state, params),
    dispose: (id: string) => disposeEntry(state, id),
    disposeAll: () => { for (const id of [...state.entries.keys()]) disposeEntry(state, id); },
    setTerminalVisible: (id: string, visible: boolean) => setEntryVisible(state, id, visible),
    releaseAllWebglContexts: () => releaseAllWebglContexts(state),
    triggerVisibilityCheck(hidden: boolean) {
      if (hidden) releaseAllWebglContexts(state); else for (const e of state.entries.values()) if (e.visible) acquireWebglSlot(state, e.id);
    },
    triggerResize: (id: string) => scheduleFit(state, id),
    write: (id: string, data: string | Uint8Array) => state.entries.get(id)?.terminal.write(data),
    paste: (id: string, text: string) => { if (text) state.entries.get(id)?.terminal.write(text); },
    replay(id: string, data: string) { const e = state.entries.get(id); if (!e) return; e.terminal.reset(); if (data) e.terminal.write(data); },
    clear: (id: string) => state.entries.get(id)?.terminal.clear(),
    focus: (id: string) => state.entries.get(id)?.terminal.focus(),
    getSelection: (id: string): string => state.entries.get(id)?.terminal.getSelection() ?? '',
    clearSelection: (id: string) => state.entries.get(id)?.terminal.clearSelection(),
    findNext: (id: string, query: string): boolean => Boolean(state.entries.get(id)?.searchAddon.findNext(query, { incremental: true })),
    findPrevious: (id: string, query: string): boolean => Boolean(state.entries.get(id)?.searchAddon.findPrevious(query)),
    clearSearch: (id: string) => state.entries.get(id)?.searchAddon.clearDecorations?.(),
    updateTheme: (theme: ITheme) => updatePoolTheme(state, theme),
    updateOptions: (opts: { fontSize?: number; cursorStyle?: 'block' | 'underline' | 'bar' }) => updatePoolOptions(state, opts),
    getTerminal: (id: string): XtermTerminalLike | null => state.entries.get(id)?.terminal ?? null,
    getDimensions: (id: string) => { const e = state.entries.get(id); return e ? { cols: e.terminal.cols, rows: e.terminal.rows } : null; },
    getActiveWebglIds: (): string[] => [...state.webglMruOrder],
    getRendererMode: (id: string): 'webgl' | 'dom' | null => { const e = state.entries.get(id); return e ? (e.webglAddon ? 'webgl' : 'dom') : null; },
    getStats: () => ({ mountedCount: state.entries.size, activeWebglCount: state.webglMruOrder.length }),
  };
}

export type XtermPool = ReturnType<typeof createXtermPool>;
