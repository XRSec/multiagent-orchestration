/**
 * Purpose: Pure external React store managing per-conversation integrated terminal tabs, connection state, exits, and unread activity badges.
 * Context: Uses useSyncExternalStore with zero CSS or DOM imports so Node unit tests can import directly.
 * Exports/Usage: Export store selectors, hooks, tab/session mutators, unread activity helpers, and resetTerminalStore.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/terminal.ts.
 */
import { useSyncExternalStore } from 'react';
import type {
  TerminalConnectionState,
  TerminalProgressState,
  TerminalSessionInfo,
  TerminalShellInfo,
  TerminalShellsResponse,
  TerminalTabRecord,
} from '../../types/terminal.ts';

export interface ConversationTerminalState {
  readonly tabs: readonly TerminalTabRecord[];
  readonly activeTerminalId: string | null;
  readonly loading: boolean;
  readonly errorMessage: string | null;
}

export interface TerminalStoreState {
  readonly shells: readonly TerminalShellInfo[];
  readonly defaultShellId: string;
  readonly byConv: Readonly<Record<string, ConversationTerminalState>>;
}

export const EMPTY_CONVERSATION_TERMINALS: ConversationTerminalState = {
  tabs: [],
  activeTerminalId: null,
  loading: false,
  errorMessage: null,
};

let currentState: TerminalStoreState = { shells: [], defaultShellId: '', byConv: {} };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function updateConvState(
  conversationId: string,
  updater: (prev: ConversationTerminalState) => ConversationTerminalState,
): void {
  if (!conversationId) return;
  const prevConv = currentState.byConv[conversationId] ?? EMPTY_CONVERSATION_TERMINALS;
  const nextConv = updater(prevConv);
  if (nextConv === prevConv) return;
  currentState = { ...currentState, byConv: { ...currentState.byConv, [conversationId]: nextConv } };
  emit();
}

export const getTerminalStoreState = (): TerminalStoreState => currentState;

export const getConversationTerminalState = (conversationId: string | null): ConversationTerminalState =>
  conversationId ? (currentState.byConv[conversationId] ?? EMPTY_CONVERSATION_TERMINALS) : EMPTY_CONVERSATION_TERMINALS;

export function subscribeTerminalStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useTerminalStore = (): TerminalStoreState =>
  useSyncExternalStore(subscribeTerminalStore, getTerminalStoreState, getTerminalStoreState);

export const useConversationTerminalState = (conversationId: string | null): ConversationTerminalState =>
  useSyncExternalStore(
    subscribeTerminalStore,
    () => getConversationTerminalState(conversationId),
    () => getConversationTerminalState(conversationId),
  );

export function setTerminalShells(response: TerminalShellsResponse): void {
  currentState = { ...currentState, shells: response.shells, defaultShellId: response.defaultShellId };
  emit();
}

export function setConversationTerminalsLoading(conversationId: string, loading: boolean): void {
  updateConvState(conversationId, (prev) => (prev.loading === loading ? prev : { ...prev, loading }));
}

export function setConversationTerminalsError(conversationId: string, errorMessage: string | null): void {
  updateConvState(conversationId, (prev) => (prev.errorMessage === errorMessage ? prev : { ...prev, errorMessage }));
}

export function syncConversationTerminals(conversationId: string, sessions: readonly TerminalSessionInfo[]): void {
  updateConvState(conversationId, (prev) => {
    const prevById = new Map(prev.tabs.map((t) => [t.session.id, t]));
    const nextTabs: TerminalTabRecord[] = sessions.map((session) => {
      const existing = prevById.get(session.id);
      return {
        session,
        connectionState: existing?.connectionState ?? (session.status === 'exited' ? 'closed' : 'idle'),
        errorMessage: existing?.errorMessage ?? null,
        hasUnreadActivity: existing?.hasUnreadActivity ?? false,
      };
    });
    const hasActive = prev.activeTerminalId !== null && nextTabs.some((t) => t.session.id === prev.activeTerminalId);
    return { ...prev, tabs: nextTabs, activeTerminalId: hasActive ? prev.activeTerminalId : (nextTabs[0]?.session.id ?? null), loading: false, errorMessage: null };
  });
}

export function upsertTerminalSession(session: TerminalSessionInfo, activate = false): void {
  updateConvState(session.conversationId, (prev) => {
    const idx = prev.tabs.findIndex((t) => t.session.id === session.id);
    const prevTab = idx >= 0 ? prev.tabs[idx] : undefined;
    const nextRecord: TerminalTabRecord = prevTab
      ? {
          ...prevTab,
          session,
          errorMessage: session.status === 'running' ? null : prevTab.errorMessage,
          hasUnreadActivity: activate ? false : prevTab.hasUnreadActivity,
        }
      : { session, connectionState: session.status === 'exited' ? 'closed' : 'idle', errorMessage: null, hasUnreadActivity: false };
    const nextTabs = idx >= 0 ? prev.tabs.map((tab, i) => (i === idx ? nextRecord : tab)) : [...prev.tabs, nextRecord];
    return { ...prev, tabs: nextTabs, activeTerminalId: activate || !prev.activeTerminalId ? session.id : prev.activeTerminalId, errorMessage: null };
  });
}

export function removeTerminalTab(conversationId: string, terminalId: string): void {
  updateConvState(conversationId, (prev) => {
    const idx = prev.tabs.findIndex((t) => t.session.id === terminalId);
    if (idx === -1) return prev;
    const nextTabs = prev.tabs.filter((t) => t.session.id !== terminalId);
    const nextActive = prev.activeTerminalId === terminalId
      ? (nextTabs[idx]?.session.id ?? nextTabs[idx - 1]?.session.id ?? null)
      : prev.activeTerminalId;
    return { ...prev, tabs: nextTabs, activeTerminalId: nextActive };
  });
}

export function setActiveTerminalTab(conversationId: string, terminalId: string): void {
  updateConvState(conversationId, (prev) => {
    if (!prev.tabs.some((t) => t.session.id === terminalId)) return prev;
    const nextTabs = prev.tabs.map((t) => (t.session.id === terminalId && t.hasUnreadActivity ? { ...t, hasUnreadActivity: false } : t));
    return { ...prev, tabs: nextTabs, activeTerminalId: terminalId };
  });
}

export function updateTerminalConnectionState(
  conversationId: string,
  terminalId: string,
  connectionState: TerminalConnectionState,
  errorMessage?: string | null,
): void {
  updateConvState(conversationId, (prev) => {
    const nextTabs = prev.tabs.map((tab) => {
      if (tab.session.id !== terminalId) return tab;
      const nextError = errorMessage !== undefined ? errorMessage : connectionState === 'connected' ? null : tab.errorMessage;
      if (tab.connectionState === connectionState && tab.errorMessage === nextError) return tab;
      return { ...tab, connectionState, errorMessage: nextError };
    });
    return { ...prev, tabs: nextTabs };
  });
}

export function updateTerminalSessionPatch(
  conversationId: string,
  terminalId: string,
  patch: Partial<Pick<TerminalSessionInfo, 'status' | 'exitCode' | 'exitSignal' | 'exitedAt' | 'title' | 'pid' | 'cols' | 'rows' | 'liveCwd' | 'progress'>>,
): void {
  updateConvState(conversationId, (prev) => ({
    ...prev,
    tabs: prev.tabs.map((tab) => (tab.session.id === terminalId ? { ...tab, session: { ...tab.session, ...patch } } : tab)),
  }));
}

export const updateTerminalLiveCwd = (conversationId: string, terminalId: string, liveCwd: string): void =>
  updateTerminalSessionPatch(conversationId, terminalId, { liveCwd });

export const updateTerminalProgress = (conversationId: string, terminalId: string, progress: TerminalProgressState): void =>
  updateTerminalSessionPatch(conversationId, terminalId, { progress });

function setUnreadFlag(conversationId: string, terminalId: string, unread: boolean): void {
  updateConvState(conversationId, (prev) => {
    let changed = false;
    const nextTabs = prev.tabs.map((tab) => {
      if (tab.session.id !== terminalId || tab.hasUnreadActivity === unread) return tab;
      changed = true;
      return { ...tab, hasUnreadActivity: unread };
    });
    return changed ? { ...prev, tabs: nextTabs } : prev;
  });
}

export function markTerminalUnreadActivity(conversationId: string, terminalId: string, isFocusedTerminalVisible: boolean): void {
  const prev = getConversationTerminalState(conversationId);
  if (isFocusedTerminalVisible && prev.activeTerminalId === terminalId) return;
  setUnreadFlag(conversationId, terminalId, true);
}

export const clearTerminalUnreadActivity = (conversationId: string, terminalId: string): void =>
  setUnreadFlag(conversationId, terminalId, false);

export const hasConversationUnreadTerminals = (conversationId: string | null): boolean =>
  getConversationTerminalState(conversationId).tabs.some((tab) => tab.hasUnreadActivity);

export function resetTerminalStore(): void {
  currentState = { shells: [], defaultShellId: '', byConv: {} };
  emit();
}
