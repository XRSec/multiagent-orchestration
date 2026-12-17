/**
 * Purpose: React lifecycle hook coordinating REST terminal sync, binary/JSON WebSocket streams, and LRU xtermPool mounting.
 * Context: Used by RightSidebarTerminalTab to keep component code under 320L and every function <= 50L.
 * Exports/Usage: Export useTerminalLifecycle from './useTerminalLifecycle.ts'.
 * Prerequisites: React 19, ../../api/terminalClient.ts, ./terminalStore.ts, ./xtermPool.ts, ./terminalFileLinks.ts.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { i18n } from '../../i18n/index.ts';
import {
  connectTerminalSocket,
  createTerminal,
  deleteTerminal,
  fetchTerminalShells,
  listTerminals,
  restartTerminal,
  type TerminalSocketConnection,
} from '../../api/terminalClient.ts';
import { TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, type TerminalTabRecord } from '../../types/terminal.ts';
import { createTerminalFileLinkProvider } from './terminalFileLinks.ts';
import {
  getConversationTerminalState,
  markTerminalUnreadActivity,
  removeTerminalTab,
  setActiveTerminalTab,
  setConversationTerminalsError,
  setConversationTerminalsLoading,
  setTerminalShells,
  syncConversationTerminals,
  updateTerminalConnectionState,
  updateTerminalLiveCwd,
  updateTerminalProgress,
  updateTerminalSessionPatch,
  upsertTerminalSession,
} from './terminalStore.ts';
import type { TerminalCursorStyle } from './terminalPreferences.ts';
import { resolveTerminalXtermTheme } from './terminalTheme.ts';
import { applyStickyModifiers, type TouchModifierState } from './TerminalTouchKeyBar.tsx';
import { createXtermPool, type XtermPool } from './xtermPool.ts';

interface LifecycleParams {
  readonly active: boolean;
  readonly baseUrl: string;
  readonly conversationId: string | null;
  readonly selectedCwd: string;
  readonly selectedShellId: string;
  readonly extraDirs: readonly string[];
  readonly themeKey: string;
  readonly tabs: readonly TerminalTabRecord[];
  readonly activeTerminalId: string | null;
  readonly visibleIds: readonly string[];
  readonly fontSize: number;
  readonly cursorStyle: TerminalCursorStyle;
  readonly shellsLoaded: boolean;
}

function connectSocketForTab(params: {
  baseUrl: string; conversationId: string; terminalId: string;
  pool: XtermPool; sockets: Map<string, TerminalSocketConnection>; isFocusedRef: MutableRefObject<boolean>;
}): void {
  if (params.sockets.has(params.terminalId)) return;
  const dims = params.pool.getDimensions(params.terminalId);
  const conn = connectTerminalSocket({
    baseUrl: params.baseUrl, terminalId: params.terminalId,
    cols: dims?.cols ?? TERMINAL_DEFAULT_COLS, rows: dims?.rows ?? TERMINAL_DEFAULT_ROWS,
    handlers: {
      onStateChange: (st) => updateTerminalConnectionState(params.conversationId, params.terminalId, st),
      onReady: (msg) => updateTerminalSessionPatch(params.conversationId, params.terminalId, {
        pid: msg.pid, cols: msg.cols, rows: msg.rows, status: msg.status, exitCode: msg.exitCode, exitSignal: msg.exitSignal,
        ...(msg.liveCwd ? { liveCwd: msg.liveCwd } : {}), ...(msg.progress ? { progress: msg.progress } : {}),
      }),
      onReplay: (text) => params.pool.replay(params.terminalId, text),
      onData: (text) => {
        params.pool.write(params.terminalId, text);
        markTerminalUnreadActivity(params.conversationId, params.terminalId, params.isFocusedRef.current);
      },
      onTitle: (title) => updateTerminalSessionPatch(params.conversationId, params.terminalId, { title }),
      onCwd: (cwd) => updateTerminalLiveCwd(params.conversationId, params.terminalId, cwd),
      onProgress: (progress) => updateTerminalProgress(params.conversationId, params.terminalId, progress),
      onExit: (msg) => updateTerminalSessionPatch(params.conversationId, params.terminalId, {
        status: 'exited', exitCode: msg.code, exitSignal: msg.signal, exitedAt: msg.exitedAt,
      }),
      onError: (_code, msg) => updateTerminalConnectionState(params.conversationId, params.terminalId, 'error', msg),
    },
  });
  params.sockets.set(params.terminalId, conn);
}

async function loadOrSpawnTerminals(
  p: Pick<LifecycleParams, 'baseUrl' | 'shellsLoaded'>,
  conversationId: string,
  cwd: string,
  autoSpawnedConvRef: MutableRefObject<string | null>,
  isCancelled: () => boolean,
): Promise<void> {
  try {
    if (!p.shellsLoaded) setTerminalShells(await fetchTerminalShells(p.baseUrl));
    const sessions = await listTerminals(p.baseUrl, conversationId);
    if (isCancelled()) return;
    syncConversationTerminals(conversationId, sessions);
    if (sessions.length === 0 && autoSpawnedConvRef.current !== conversationId) {
      autoSpawnedConvRef.current = conversationId;
      const created = await createTerminal(p.baseUrl, { conversationId, ...(cwd ? { cwd } : {}) });
      if (!isCancelled()) upsertTerminalSession(created, true);
    }
  } catch (err) {
    if (isCancelled()) return;
    setConversationTerminalsLoading(conversationId, false);
    setConversationTerminalsError(conversationId, err instanceof Error ? err.message : i18n.t('workspace:terminal.loadFailed'));
  }
}

function useInitialTerminalLoad(
  p: Pick<LifecycleParams, 'active' | 'baseUrl' | 'conversationId' | 'shellsLoaded'>,
  selectedCwdRef: MutableRefObject<string>,
  autoSpawnedConvRef: MutableRefObject<string | null>,
): void {
  useEffect(() => {
    if (!p.active || !p.conversationId) return;
    let cancelled = false;
    setConversationTerminalsLoading(p.conversationId, true);
    void loadOrSpawnTerminals(p, p.conversationId, selectedCwdRef.current, autoSpawnedConvRef, () => cancelled);
    return () => { cancelled = true; };
  }, [p.active, p.baseUrl, p.conversationId, p.shellsLoaded, selectedCwdRef, autoSpawnedConvRef]);
}

function resolveTabLiveCwd(conversationId: string, terminalId: string, fallbackCwd: string): string {
  const cur = getConversationTerminalState(conversationId).tabs.find((t) => t.session.id === terminalId)?.session;
  return cur?.liveCwd ?? cur?.cwd ?? fallbackCwd;
}

function useTerminalMountSync(params: {
  p: Pick<LifecycleParams, 'active' | 'baseUrl' | 'conversationId' | 'tabs' | 'visibleIds' | 'fontSize' | 'cursorStyle'>;
  pool: XtermPool; socketsRef: MutableRefObject<Map<string, TerminalSocketConnection>>;
  slotsRef: MutableRefObject<Map<string, HTMLDivElement>>; modifiersRef: MutableRefObject<TouchModifierState>;
  activeRef: MutableRefObject<boolean>; activeTerminalIdRef: MutableRefObject<string | null>;
  extraDirsRef: MutableRefObject<readonly string[]>;
  setModifiers: (next: TouchModifierState) => void; setSelectionText: (text: string) => void;
}): void {
  const { p, pool, socketsRef, slotsRef, modifiersRef, activeRef, activeTerminalIdRef, extraDirsRef, setModifiers, setSelectionText } = params;
  useEffect(() => {
    if (!p.conversationId) return;
    if (!p.active) {
      for (const tab of p.tabs) pool.setTerminalVisible(tab.session.id, false);
      pool.releaseAllWebglContexts();
      return;
    }
    const activeIds = new Set(p.tabs.map((t) => t.session.id));
    for (const [id, conn] of [...socketsRef.current.entries()]) {
      if (!activeIds.has(id)) { conn.close(); socketsRef.current.delete(id); pool.dispose(id); }
    }
    for (const tab of p.tabs) {
      const slot = slotsRef.current.get(tab.session.id);
      if (!slot) continue;
      const isVisible = p.active && p.visibleIds.includes(tab.session.id);
      pool.mount({
        id: tab.session.id, container: slot, theme: resolveTerminalXtermTheme(),
        fontSize: p.fontSize, cursorStyle: p.cursorStyle, visible: isVisible,
        createLinkProvider: (terminal) => createTerminalFileLinkProvider({
          terminal: terminal as unknown as Terminal,
          getCwd: () => resolveTabLiveCwd(p.conversationId!, tab.session.id, tab.session.cwd),
          getExtraDirs: () => [tab.session.cwd, ...extraDirsRef.current], conversationId: p.conversationId,
        }),
        onData: (raw) => {
          const { data, nextModifiers } = applyStickyModifiers(raw, modifiersRef.current);
          if (nextModifiers !== modifiersRef.current) setModifiers(nextModifiers);
          socketsRef.current.get(tab.session.id)?.sendInput(data);
        },
        onResize: (cols, rows) => socketsRef.current.get(tab.session.id)?.sendResize(cols, rows),
        onSelectionChange: (sel) => { if (tab.session.id === activeTerminalIdRef.current) setSelectionText(sel); },
      });
      pool.setTerminalVisible(tab.session.id, isVisible);
      connectSocketForTab({ baseUrl: p.baseUrl, conversationId: p.conversationId, terminalId: tab.session.id, pool, sockets: socketsRef.current, isFocusedRef: activeRef });
    }
  }, [p.active, p.baseUrl, p.conversationId, p.tabs, p.visibleIds, p.fontSize, p.cursorStyle, pool, socketsRef, slotsRef, modifiersRef, activeRef, activeTerminalIdRef, extraDirsRef, setModifiers, setSelectionText]);
}

function useTerminalActions(params: {
  p: Pick<LifecycleParams, 'baseUrl' | 'conversationId' | 'selectedShellId' | 'activeTerminalId'>;
  poolRef: MutableRefObject<XtermPool | null>; socketsRef: MutableRefObject<Map<string, TerminalSocketConnection>>;
  selectedCwdRef: MutableRefObject<string>; activeRef: MutableRefObject<boolean>;
  setSelectionText: (text: string) => void;
}) {
  const { p, poolRef, socketsRef, selectedCwdRef, activeRef, setSelectionText } = params;
  const [creating, setCreating] = useState(false);

  const handleCreate = useCallback(async () => {
    if (!p.conversationId || creating) return;
    setCreating(true);
    try {
      const created = await createTerminal(p.baseUrl, {
        conversationId: p.conversationId, ...(selectedCwdRef.current ? { cwd: selectedCwdRef.current } : {}), ...(p.selectedShellId ? { shellId: p.selectedShellId } : {}),
      });
      upsertTerminalSession(created, true);
    } catch (err) {
      setConversationTerminalsError(p.conversationId, err instanceof Error ? err.message : i18n.t('workspace:terminal.createFailed'));
    } finally { setCreating(false); }
  }, [p.baseUrl, p.conversationId, p.selectedShellId, creating, selectedCwdRef]);

  const handleCloseTab = useCallback(async (id: string) => {
    socketsRef.current.get(id)?.close(); socketsRef.current.delete(id); poolRef.current?.dispose(id);
    if (p.conversationId) removeTerminalTab(p.conversationId, id);
    try { await deleteTerminal(p.baseUrl, id); } catch { /* already closed */ }
  }, [p.baseUrl, p.conversationId, poolRef, socketsRef]);

  const handleRestartTab = useCallback(async (id: string) => {
    socketsRef.current.get(id)?.close(); socketsRef.current.delete(id);
    try {
      const restarted = await restartTerminal(p.baseUrl, id);
      upsertTerminalSession(restarted, true);
      if (p.conversationId && poolRef.current) {
        poolRef.current.replay(id, '');
        connectSocketForTab({ baseUrl: p.baseUrl, conversationId: p.conversationId, terminalId: id, pool: poolRef.current, sockets: socketsRef.current, isFocusedRef: activeRef });
      }
    } catch (err) {
      if (p.conversationId) updateTerminalConnectionState(p.conversationId, id, 'error', err instanceof Error ? err.message : i18n.t('workspace:terminal.restartFailed'));
    }
  }, [p.baseUrl, p.conversationId, poolRef, socketsRef, activeRef]);

  return {
    creating, handleCreate, handleCloseTab, handleRestartTab,
    handleSelectTab: (id: string) => { if (p.conversationId) { setActiveTerminalTab(p.conversationId, id); setSelectionText(poolRef.current?.getSelection(id) ?? ''); poolRef.current?.focus(id); } },
    sendActiveInput: (data: string) => { if (p.activeTerminalId) socketsRef.current.get(p.activeTerminalId)?.sendInput(data); },
  };
}

export function useTerminalLifecycle(p: LifecycleParams) {
  const poolRef = useRef<XtermPool | null>(null);
  const socketsRef = useRef<Map<string, TerminalSocketConnection>>(new Map());
  const slotsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const autoSpawnedConvRef = useRef<string | null>(null);
  const [selectionText, setSelectionText] = useState('');
  const [modifiers, setModifiers] = useState<TouchModifierState>({ ctrl: false, alt: false });
  const modifiersRef = useRef(modifiers);
  modifiersRef.current = modifiers;
  const activeRef = useRef(p.active);
  activeRef.current = p.active;
  const activeTerminalIdRef = useRef(p.activeTerminalId);
  activeTerminalIdRef.current = p.activeTerminalId;
  const extraDirsRef = useRef(p.extraDirs);
  extraDirsRef.current = p.extraDirs;
  const selectedCwdRef = useRef(p.selectedCwd);
  selectedCwdRef.current = p.selectedCwd;
  if (!poolRef.current) poolRef.current = createXtermPool();

  useEffect(() => { poolRef.current?.updateTheme(resolveTerminalXtermTheme()); }, [p.themeKey]);
  useEffect(() => { poolRef.current?.updateOptions({ fontSize: p.fontSize, cursorStyle: p.cursorStyle }); }, [p.fontSize, p.cursorStyle]);
  useEffect(() => () => {
    for (const conn of socketsRef.current.values()) conn.close();
    socketsRef.current.clear();
    poolRef.current?.disposeAll();
    setSelectionText('');
  }, [p.conversationId]);

  useInitialTerminalLoad(p, selectedCwdRef, autoSpawnedConvRef);
  useTerminalMountSync({ p, pool: poolRef.current, socketsRef, slotsRef, modifiersRef, activeRef, activeTerminalIdRef, extraDirsRef, setModifiers, setSelectionText });
  const actions = useTerminalActions({ p, poolRef, socketsRef, selectedCwdRef, activeRef, setSelectionText });
  const registerSlot = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) slotsRef.current.set(id, el); else slotsRef.current.delete(id);
  }, []);

  return { poolRef, slotsRef, selectionText, setSelectionText, modifiers, setModifiers, registerSlot, ...actions };
}
