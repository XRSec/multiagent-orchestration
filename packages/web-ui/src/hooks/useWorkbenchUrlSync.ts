/**
 * Purpose: Bidirectional synchronization between daemonStore/subagentRouteStore navigation state and browser History URLs.
 * Context: Hydrates /settings/:tab and /chat/:convId on mount without Home flicker, pushes History entries on navigation, and handles popstate.
 * Exports/Usage: Export useWorkbenchUrlSync, createWorkbenchUrlSyncController, computeWorkbenchRouteFromState, and deep-link helpers.
 * Prerequisites: React 19, ../store/daemonStore.ts, ../store/subagentRouteStore.ts, ../utils/workbenchRouter.ts, ../utils/deepLinks.ts.
 */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { buildCompanionSubagentNode } from '../features/sidebar/sidebarSubagentTree.ts';
import { resolveSplitRouteConvPair, syncSplitStoreWithChatRoute } from '../features/split-pane/subagentOpenAction.ts';
import { openRightSidebarTab } from '../features/workspace-hub/workspaceHubStore.ts';
import { daemonStore, useDaemonStore, type DaemonState, type DaemonStore } from '../store/daemonStore.ts';
import { createInitialSplitPaneState, type SplitPaneState } from '../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState } from '../store/splitPaneStore.ts';
import { collectConversationSubagentOptions, isSubagentRouteVisible, type SubagentRouteVisibilityState } from '../store/subagentRouteModel.ts';
import { subagentRouteStore, useSubagentRouteStore } from '../store/subagentRouteStore.ts';
import { toScopeKey, type SettingsTabId, type SubagentPaneEntry } from '../types/index.ts';
import { hasConnectedRemoteHost, isPureRemoteClient } from '../utils/clientCapabilities.ts';
import { clearPendingSubagentTarget, getPendingDeepLinkTarget, hasDeepLinkSubagentAnchor, setPendingDeepLinkTarget, subscribeDeepLinkTarget, type ParsedWorkbenchDeepLink } from '../utils/deepLinks.ts';
import { parseInternalWorkbenchLink } from '../utils/workbenchLinkChip.ts';
import { buildWorkbenchRouteUrl, parseWorkbenchRoute, shouldBypassWorkbenchUrlSync, type ParsedWorkbenchRoute } from '../utils/workbenchRouter.ts';

type ChatRoute = Extract<ParsedWorkbenchRoute, { kind: 'chat' }>;
interface SubagentRouteMeta { subagentToolCallId: string | null; managedRunId: string | null; isCompanion: boolean }
export type WorkbenchStoreAdapter = Pick<DaemonStore, 'getState' | 'setActiveNav' | 'openSettings' | 'openNewCollaborationHome' | 'selectConversation' | 'openThread' | 'closeThread' | 'clearSubagentPanes'>;
export interface WorkbenchWindowLike {
  readonly location: { readonly pathname: string; readonly search: string };
  readonly history: { readonly state: unknown; pushState(d: unknown, u: string, url?: string | URL | null): void; replaceState(d: unknown, u: string, url?: string | URL | null): void };
  addEventListener(type: 'popstate', listener: () => void): void; removeEventListener(type: 'popstate', listener: () => void): void;
}
export interface WorkbenchUrlSyncDeps { readonly win?: WorkbenchWindowLike; readonly store?: WorkbenchStoreAdapter; readonly getSubagentState?: () => SubagentRouteVisibilityState; readonly getSplitState?: () => SplitPaneState; readonly isHiddenSettingsTab?: (tab: SettingsTabId, state: DaemonState) => boolean }
export interface WorkbenchUrlSyncController { hydrateInitial(): void; syncOnStoreChange(): void; handlePopState(): void }
interface ControllerCtx extends Required<WorkbenchUrlSyncDeps> { pendingChatRoute: ChatRoute | null; inFlightChatRoute: ChatRoute | null; pendingHomeHydration: boolean }

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

export function resolveDeepLinkSubagentLineage(target: ParsedWorkbenchDeepLink, conversationId: string, state: DaemonState = daemonStore.getState()): readonly SubagentPaneEntry[] | null {
  if (target.isCompanion) return [buildCompanionSubagentNode(conversationId).paneEntry];
  const scopeKey = toScopeKey(conversationId, target.threadId);
  const options = collectConversationSubagentOptions({ conversationId, threadId: target.threadId, activeTurns: state.activeTurnsByScope[scopeKey], messages: state.messagesByScope[scopeKey], managedRuns: state.managedHarnessesByConv[conversationId] });
  if (target.managedRunId) return options.find((o) => o.managedRunId === target.managedRunId)?.lineage ?? null;
  if (!target.subagentToolCallId) return null;
  return options.find((o) => o.paneEntry.pathToolCallIds[o.paneEntry.pathToolCallIds.length - 1] === target.subagentToolCallId || o.paneEntry.rootToolCallId === target.subagentToolCallId)?.lineage ?? null;
}

export async function applyConversationDeepLinkSelection(parsed: ParsedWorkbenchDeepLink, store: WorkbenchStoreAdapter = daemonStore): Promise<void> {
  if (!parsed.convId) return;
  if (store.getState().activeNav !== 'chat') store.setActiveNav('chat');
  if (store.getState().activeConversationId !== parsed.convId) await store.selectConversation(parsed.convId);
  if (!hasDeepLinkSubagentAnchor(parsed) && store.getState().openSubagentPanes.length > 0) store.clearSubagentPanes();
  if (parsed.threadId) {
    if (store.getState().activeThreadId !== parsed.threadId) await store.openThread(parsed.convId, parsed.threadId);
    if (store === daemonStore) openRightSidebarTab('thread');
  } else if (store.getState().activeThreadId !== null) store.closeThread();
}

export function usePendingSubagentDeepLink(): void {
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId), convId = pendingTarget?.convId ?? '';
  const scopeKey = convId ? toScopeKey(convId, pendingTarget?.threadId ?? null) : '';
  const scopeMessages = useDaemonStore((s) => (scopeKey ? s.messagesByScope[scopeKey] : undefined));
  const scopeTurns = useDaemonStore((s) => (scopeKey ? s.activeTurnsByScope[scopeKey] : undefined));
  const managedRuns = useDaemonStore((s) => (convId ? s.managedHarnessesByConv[convId] : undefined));
  useEffect(() => {
    if (!activeConversationId || !pendingTarget || !hasDeepLinkSubagentAnchor(pendingTarget) || activeConversationId !== pendingTarget.convId) return;
    const lineage = resolveDeepLinkSubagentLineage(pendingTarget, activeConversationId);
    if (!lineage || lineage.length === 0) return;
    for (const pane of lineage) daemonStore.openSubagentPane(pane);
    clearPendingSubagentTarget();
  }, [pendingTarget, activeConversationId, scopeMessages, scopeTurns, managedRuns]);
}
function extractActiveSubagentMeta(openPanes: readonly SubagentPaneEntry[], routeState: SubagentRouteVisibilityState, convId: string): SubagentRouteMeta | null {
  if (!isSubagentRouteVisible(openPanes, routeState, convId)) return null;
  const leaf = openPanes.filter((p) => p.conversationId === convId).sort((a, b) => a.depth - b.depth).pop();
  if (!leaf) return null;
  if (leaf.kind === 'companion' || leaf.rootToolCallId === '__companion__') return { subagentToolCallId: null, managedRunId: null, isCompanion: true };
  if (leaf.managedRunId) return { subagentToolCallId: null, managedRunId: leaf.managedRunId, isCompanion: false };
  return { subagentToolCallId: (leaf.pathToolCallIds[leaf.pathToolCallIds.length - 1] ?? leaf.rootToolCallId) || null, managedRunId: null, isCompanion: false };
}
function resolveChatSubMeta(activeSub: SubagentRouteMeta | null, pending: ParsedWorkbenchDeepLink | null): SubagentRouteMeta {
  if (activeSub) return activeSub;
  return pending ? { subagentToolCallId: pending.subagentToolCallId, managedRunId: pending.managedRunId, isCompanion: pending.isCompanion } : { subagentToolCallId: null, managedRunId: null, isCompanion: false };
}
export function computeWorkbenchRouteFromState(
  state: Pick<DaemonState, 'activeNav' | 'activeSettingsTab' | 'activeConversationId' | 'activeThreadId' | 'openSubagentPanes'>,
  subagentRouteState: SubagentRouteVisibilityState, pendingTarget: ParsedWorkbenchDeepLink | null = null, splitState?: SplitPaneState,
): ParsedWorkbenchRoute {
  if (state.activeNav === 'settings') return { kind: 'settings', tab: state.activeSettingsTab };
  if (state.activeNav === 'partners') return { kind: 'settings', tab: 'partners' };
  if (state.activeNav === 'routines') return { kind: 'settings', tab: 'routines' };
  const { convId, splitConvId } = resolveSplitRouteConvPair(state.activeConversationId, splitState);
  if (!convId) return { kind: 'home' };
  const activeSub = extractActiveSubagentMeta(state.openSubagentPanes, subagentRouteState, convId);
  const pending = pendingTarget?.convId === convId ? pendingTarget : null;
  return { kind: 'chat', convId, threadId: state.activeThreadId, msgId: pending?.msgId ?? null, ...resolveChatSubMeta(activeSub, pending), ...(pending?.process ? { process: pending.process } : {}), ...(splitConvId ? { splitConvId } : {}) };
}
export const areWorkbenchRoutesEqual = (a: ParsedWorkbenchRoute, b: ParsedWorkbenchRoute): boolean => buildWorkbenchRouteUrl(a) === buildWorkbenchRouteUrl(b);
const getCurrentUrl = (win: WorkbenchWindowLike): string => `${win.location.pathname}${win.location.search}`;
const writeHistoryUrl = (win: WorkbenchWindowLike, mode: 'push' | 'replace', url: string): void => {
  if (mode === 'replace') win.history.replaceState(null, '', url); else win.history.pushState(null, '', url);
};
function resetMissingConvToHome(ctx: ControllerCtx): void {
  ctx.pendingChatRoute = null; setPendingDeepLinkTarget(null); ctx.store.openNewCollaborationHome(); writeHistoryUrl(ctx.win, 'replace', '/');
}
function routeToInternalLink(route: ChatRoute) {
  const p = new URLSearchParams({ conv: route.convId });
  if (route.msgId) p.set('msg', route.msgId);
  if (route.threadId) p.set('thread', route.threadId);
  if (route.process) p.set('process', route.process);
  return parseInternalWorkbenchLink(`?${p.toString()}`);
}
function activateChatRoute(ctx: ControllerCtx, route: ChatRoute): void {
  ctx.inFlightChatRoute = route;
  const deepLink: ParsedWorkbenchDeepLink = { convId: route.convId, msgId: route.msgId, threadId: route.threadId, subagentToolCallId: route.subagentToolCallId, managedRunId: route.managedRunId, isCompanion: route.isCompanion, ...(route.process ? { process: route.process } : {}) };
  setPendingDeepLinkTarget(deepLink);
  const internalLink = (route.msgId || route.process) && ctx.store === daemonStore ? routeToInternalLink(route) : null;
  const op = internalLink ? import('../utils/workbenchNavigationReadiness.ts').then((m) => m.revealChatRouteFromUrl(internalLink, { skipHistoryNavigation: true })) : applyConversationDeepLinkSelection(deepLink, ctx.store);
  void op.then(() => { if (ctx.store === daemonStore) syncSplitStoreWithChatRoute(route, ctx.store.getState().conversations); }).finally(() => { if (ctx.inFlightChatRoute === route) ctx.inFlightChatRoute = null; });
}
function resolvePendingChatIfReady(ctx: ControllerCtx, route: ChatRoute): boolean {
  if (!ctx.store.getState().conversations.some((c) => c.id === route.convId)) return false;
  ctx.pendingChatRoute = null;
  const canonical = buildWorkbenchRouteUrl(route);
  if (getCurrentUrl(ctx.win) !== canonical) writeHistoryUrl(ctx.win, 'replace', canonical);
  activateChatRoute(ctx, route);
  return true;
}
function hydrateInitialStep(ctx: ControllerCtx): void {
  if (shouldBypassWorkbenchUrlSync(ctx.win.location.search)) return;
  const route = parseWorkbenchRoute(ctx.win.location.pathname, ctx.win.location.search), currentUrl = getCurrentUrl(ctx.win);
  if (route.kind === 'settings') {
    ctx.pendingChatRoute = null; ctx.pendingHomeHydration = false; setPendingDeepLinkTarget(null); ctx.store.openSettings(route.tab);
    const canonical = buildWorkbenchRouteUrl(route);
    if (currentUrl !== canonical) writeHistoryUrl(ctx.win, 'replace', canonical);
    return;
  }
  if (route.kind === 'home') {
    ctx.pendingChatRoute = null; setPendingDeepLinkTarget(null); ctx.pendingHomeHydration = ctx.store.getState().conversations.length === 0;
    if (currentUrl !== '/') writeHistoryUrl(ctx.win, 'replace', '/');
    return;
  }
  ctx.pendingHomeHydration = false; ctx.pendingChatRoute = route; resolvePendingChatIfReady(ctx, route);
}
function consumePendingHomeHydration(ctx: ControllerCtx, state: DaemonState): boolean {
  if (!ctx.pendingHomeHydration) return false;
  if (state.activeNav !== 'chat') { ctx.pendingHomeHydration = false; return false; }
  if (state.conversations.length === 0) { if (state.connectionStatus === 'connected') ctx.pendingHomeHydration = false; return false; }
  ctx.pendingHomeHydration = false;
  if (state.activeConversationId !== state.conversations[0]?.id) return false;
  ctx.store.openNewCollaborationHome();
  return true;
}
function isAwaitingInFlightChat(ctx: ControllerCtx, state: DaemonState): boolean {
  const inFlight = ctx.inFlightChatRoute;
  if (!inFlight) return false;
  if (state.activeNav !== 'chat') { ctx.inFlightChatRoute = null; return false; }
  if ((inFlight.msgId || inFlight.process) && ctx.store === daemonStore) return true;
  if (state.activeConversationId !== null && state.activeConversationId !== inFlight.convId) { ctx.inFlightChatRoute = null; return false; }
  return inFlight.threadId !== null && state.activeThreadId !== inFlight.threadId;
}
function isAwaitingAsyncChat(ctx: ControllerCtx, state: DaemonState): boolean {
  const pending = ctx.pendingChatRoute;
  if (!pending) return isAwaitingInFlightChat(ctx, state);
  if (state.activeNav !== 'chat') { ctx.pendingChatRoute = null; return false; }
  if (!resolvePendingChatIfReady(ctx, pending) && state.connectionStatus === 'connected') resetMissingConvToHome(ctx);
  return true;
}
function syncOnStoreChangeStep(ctx: ControllerCtx): void {
  if (shouldBypassWorkbenchUrlSync(ctx.win.location.search)) return;
  const state = ctx.store.getState();
  if (consumePendingHomeHydration(ctx, state) || isAwaitingAsyncChat(ctx, state)) return;
  const targetRoute = computeWorkbenchRouteFromState(state, ctx.getSubagentState(), getPendingDeepLinkTarget(), ctx.getSplitState());
  const targetUrl = buildWorkbenchRouteUrl(targetRoute);
  if (getCurrentUrl(ctx.win) === targetUrl) return;
  const curRoute = parseWorkbenchRoute(ctx.win.location.pathname, ctx.win.location.search);
  const isHiddenRedirect = curRoute.kind === 'settings' && targetRoute.kind === 'settings' && targetRoute.tab === 'remote' && ctx.isHiddenSettingsTab(curRoute.tab, state);
  writeHistoryUrl(ctx.win, isHiddenRedirect ? 'replace' : 'push', targetUrl);
}
function handlePopStateStep(ctx: ControllerCtx): void {
  if (shouldBypassWorkbenchUrlSync(ctx.win.location.search)) return;
  ctx.pendingChatRoute = null; ctx.inFlightChatRoute = null; ctx.pendingHomeHydration = false;
  const target = parseWorkbenchRoute(ctx.win.location.pathname, ctx.win.location.search);
  const state = ctx.store.getState();
  if (areWorkbenchRoutesEqual(target, computeWorkbenchRouteFromState(state, ctx.getSubagentState(), getPendingDeepLinkTarget(), ctx.getSplitState()))) return;
  if (target.kind === 'home') { setPendingDeepLinkTarget(null); ctx.store.openNewCollaborationHome(); return; }
  if (target.kind === 'settings') { setPendingDeepLinkTarget(null); ctx.store.openSettings(target.tab); return; }
  if (state.conversations.some((c) => c.id === target.convId)) {
    if (!hasDeepLinkSubagentAnchor(target)) ctx.store.clearSubagentPanes();
    activateChatRoute(ctx, target);
  } else if (state.connectionStatus === 'connected') resetMissingConvToHome(ctx);
  else ctx.pendingChatRoute = target;
}

const defaultHiddenTabCheck = (tab: SettingsTabId, state: DaemonState): boolean =>
  (tab === 'daemon' || tab === 'callbacks') && isPureRemoteClient() && !hasConnectedRemoteHost(state);

export function createWorkbenchUrlSyncController(deps?: WorkbenchUrlSyncDeps): WorkbenchUrlSyncController {
  const defaultGetSplit = deps?.store && deps.store !== daemonStore ? createInitialSplitPaneState : () => splitPaneStore.getState();
  const ctx: ControllerCtx = { win: deps?.win ?? (window as unknown as WorkbenchWindowLike), store: deps?.store ?? daemonStore, getSubagentState: deps?.getSubagentState ?? (() => subagentRouteStore.getState()), getSplitState: deps?.getSplitState ?? defaultGetSplit, isHiddenSettingsTab: deps?.isHiddenSettingsTab ?? defaultHiddenTabCheck, pendingChatRoute: null, inFlightChatRoute: null, pendingHomeHydration: false };
  return { hydrateInitial: () => hydrateInitialStep(ctx), syncOnStoreChange: () => syncOnStoreChangeStep(ctx), handlePopState: () => handlePopStateStep(ctx) };
}

export function useWorkbenchUrlSync(): void {
  usePendingSubagentDeepLink();
  const activeNav = useDaemonStore((s) => s.activeNav), activeSettingsTab = useDaemonStore((s) => s.activeSettingsTab);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId), activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const convSignal = useDaemonStore((s) => `${s.conversations.length}:${s.conversations[0]?.id ?? ''}`), connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes), subagentRouteState = useSubagentRouteStore(), splitState = useSplitPaneState();
  const ctrlRef = useRef<WorkbenchUrlSyncController | null>(null);
  useIsomorphicLayoutEffect(() => { if (typeof window === 'undefined') return; ctrlRef.current = ctrlRef.current ?? createWorkbenchUrlSyncController(); ctrlRef.current.hydrateInitial(); }, []);
  useEffect(() => {
    const ctrl = ctrlRef.current;
    if (!ctrl || typeof window === 'undefined') return;
    const onPop = (): void => ctrl.handlePopState();
    window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => { ctrlRef.current?.syncOnStoreChange(); }, [activeNav, activeSettingsTab, activeConversationId, activeThreadId, convSignal, connectionStatus, openSubagentPanes, subagentRouteState, splitState]);
}
