/**
 * Purpose: Pure DOM-free state model, transition reducers, and selectors for flat 2-pane Left/Right split view.
 * Context: Supports 2 conversation panes or 1 conversation pane (Left) + 1 subagent pane (Right) for A-210.
 * Exports/Usage: Export SplitSlot, SplitPaneTarget, SplitPaneState, ratio constants, reducers, selectors, and visibility bridge.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts.
 */
import type { SubagentPaneEntry } from '../types/index.ts';

export const SPLIT_PANE_MIN_VIEWPORT_WIDTH = 900;
export const SPLIT_PANE_MIN_WIDTH_PX = 340;
export const SPLIT_PANE_RATIO_MIN = 0.25;
export const SPLIT_PANE_RATIO_MAX = 0.75;
export const SPLIT_PANE_RATIO_DEFAULT = 0.5;

export type SplitSlot = 'left' | 'right';

export type SplitPaneTarget =
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'subagent'; parentConversationId: string; lineage: SubagentPaneEntry[] };

export interface SplitPaneState {
  enabled: boolean;
  leftConversationId: string | null;
  rightPane: SplitPaneTarget | null;
  focusedSlot: SplitSlot;
  leftRatio: number;
}

export interface SidebarSelectSplitResult {
  readonly nextState: SplitPaneState;
  readonly action: 'focus_existing' | 'replace_focused' | 'single_select';
}

let splitVisibilityProvider: (() => readonly string[]) | null = null;

export function registerSplitVisibilityProvider(provider: (() => readonly string[]) | null): () => void {
  splitVisibilityProvider = provider;
  return () => {
    if (splitVisibilityProvider === provider) splitVisibilityProvider = null;
  };
}

export function getSplitVisibleConversationIds(fallbackConversationId?: string | null): string[] {
  const fromProvider = splitVisibilityProvider?.() ?? [];
  if (fromProvider.length > 0) return [...fromProvider];
  const clean = fallbackConversationId?.trim();
  return clean ? [clean] : [];
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_PANE_RATIO_DEFAULT;
  return Math.min(SPLIT_PANE_RATIO_MAX, Math.max(SPLIT_PANE_RATIO_MIN, ratio));
}

export function createInitialSplitPaneState(initialRatio?: number): SplitPaneState {
  return {
    enabled: false,
    leftConversationId: null,
    rightPane: null,
    focusedSlot: 'left',
    leftRatio: clampSplitRatio(initialRatio ?? SPLIT_PANE_RATIO_DEFAULT),
  };
}

export function isSplitActive(state: SplitPaneState): boolean {
  return state.enabled && Boolean(state.leftConversationId) && Boolean(state.rightPane);
}

function getRightOwningConversationId(rightPane: SplitPaneTarget | null): string | null {
  if (!rightPane) return null;
  return rightPane.kind === 'conversation' ? rightPane.conversationId : rightPane.parentConversationId;
}

export function getFocusedConversationId(state: SplitPaneState): string | null {
  if (state.focusedSlot === 'right' && state.rightPane) {
    return getRightOwningConversationId(state.rightPane) || state.leftConversationId;
  }
  return state.leftConversationId;
}

export function getVisibleConversationIds(state: SplitPaneState): string[] {
  if (!isSplitActive(state)) {
    const focused = getFocusedConversationId(state);
    return focused ? [focused] : [];
  }
  const visible: string[] = [];
  if (state.leftConversationId) visible.push(state.leftConversationId);
  const rightId = getRightOwningConversationId(state.rightPane);
  if (rightId && !visible.includes(rightId)) visible.push(rightId);
  return visible;
}

export function getConversationSplitSlot(state: SplitPaneState, conversationId: string): SplitSlot | null {
  if (!isSplitActive(state) || !conversationId) return null;
  if (state.leftConversationId === conversationId) return 'left';
  if (state.rightPane?.kind === 'conversation' && state.rightPane.conversationId === conversationId) return 'right';
  return null;
}

function matchesSubagentEntry(entry: SubagentPaneEntry, id: string): boolean {
  if (entry.managedRunId === id || entry.rootToolCallId === id || entry.paneId === id) return true;
  return entry.pathToolCallIds.includes(id);
}

export function isSubagentOpenInRightSplit(
  state: SplitPaneState,
  parentConversationId: string,
  toolCallIdOrRunId?: string,
): boolean {
  if (!isSplitActive(state) || state.rightPane?.kind !== 'subagent') return false;
  if (state.rightPane.parentConversationId !== parentConversationId) return false;
  if (!toolCallIdOrRunId) return true;
  return state.rightPane.lineage.some((entry) => matchesSubagentEntry(entry, toolCallIdOrRunId));
}

export function applyFocusSplitSlot(state: SplitPaneState, slot: SplitSlot): SplitPaneState {
  if (slot === 'right' && !isSplitActive(state)) return state;
  return state.focusedSlot === slot ? state : { ...state, focusedSlot: slot };
}

export function applySetSplitRatio(state: SplitPaneState, ratio: number): SplitPaneState {
  const nextRatio = clampSplitRatio(ratio);
  return state.leftRatio === nextRatio ? state : { ...state, leftRatio: nextRatio };
}

export function applySwapSplitPanes(state: SplitPaneState): SplitPaneState {
  if (!isSplitActive(state) || !state.leftConversationId || state.rightPane?.kind !== 'conversation') return state;
  return {
    ...state,
    leftConversationId: state.rightPane.conversationId,
    rightPane: { kind: 'conversation', conversationId: state.leftConversationId },
    focusedSlot: state.focusedSlot === 'left' ? 'right' : 'left',
  };
}

function openConversationInActiveSplit(
  state: SplitPaneState,
  targetConvId: string,
  preferredSlot?: SplitSlot,
): SplitPaneState {
  const existingSlot = getConversationSplitSlot(state, targetConvId);
  if (existingSlot !== null) {
    if (!preferredSlot || existingSlot === preferredSlot) return applyFocusSplitSlot(state, existingSlot);
    if (state.rightPane?.kind === 'conversation') return { ...applySwapSplitPanes(state), focusedSlot: preferredSlot };
    return applyFocusSplitSlot(state, existingSlot);
  }
  const slot = preferredSlot ?? 'right';
  if (slot === 'left') return { ...state, leftConversationId: targetConvId, focusedSlot: 'left' };
  return { ...state, rightPane: { kind: 'conversation', conversationId: targetConvId }, focusedSlot: 'right' };
}

export function applyOpenConversationInSplit(
  state: SplitPaneState,
  currentActiveConvId: string | null,
  targetConvId: string,
  preferredSlot?: SplitSlot,
): SplitPaneState {
  const cleanTarget = targetConvId.trim();
  if (!cleanTarget) return state;
  if (isSplitActive(state)) return openConversationInActiveSplit(state, cleanTarget, preferredSlot);
  const leftId = (currentActiveConvId ?? '').trim() || cleanTarget;
  if (cleanTarget === leftId) return state;
  if (preferredSlot === 'left') {
    return {
      ...state,
      enabled: true,
      leftConversationId: cleanTarget,
      rightPane: { kind: 'conversation', conversationId: leftId },
      focusedSlot: 'left',
    };
  }
  return {
    ...state,
    enabled: true,
    leftConversationId: leftId,
    rightPane: { kind: 'conversation', conversationId: cleanTarget },
    focusedSlot: 'right',
  };
}

export function applySelectConversationFromSidebar(
  state: SplitPaneState,
  _currentActiveConvId: string | null,
  targetConvId: string,
): SidebarSelectSplitResult {
  const cleanTarget = targetConvId.trim();
  if (!cleanTarget || !isSplitActive(state)) return { nextState: state, action: 'single_select' };
  const existingSlot = getConversationSplitSlot(state, cleanTarget);
  if (existingSlot !== null) return { nextState: applyFocusSplitSlot(state, existingSlot), action: 'focus_existing' };
  if (state.focusedSlot === 'left') {
    return { nextState: { ...state, leftConversationId: cleanTarget, focusedSlot: 'left' }, action: 'replace_focused' };
  }
  return {
    nextState: { ...state, rightPane: { kind: 'conversation', conversationId: cleanTarget }, focusedSlot: 'right' },
    action: 'replace_focused',
  };
}

function normalizeLineageEntry(entry: SubagentPaneEntry, fallbackDepth: number): SubagentPaneEntry {
  const targetDepth = Math.max(1, entry.depth || entry.pathToolCallIds.length || fallbackDepth);
  return entry.depth === targetDepth ? entry : { ...entry, depth: targetDepth };
}

function buildNormalizedSubagentLineage(
  state: SplitPaneState,
  parentConversationId: string,
  entryOrLineage: SubagentPaneEntry | readonly SubagentPaneEntry[],
): SubagentPaneEntry[] {
  if (Array.isArray(entryOrLineage)) {
    return entryOrLineage
      .filter((entry) => entry.conversationId === parentConversationId)
      .map((entry, idx) => normalizeLineageEntry(entry, idx + 1));
  }
  const single = normalizeLineageEntry(entryOrLineage as SubagentPaneEntry, 1);
  const existing = state.rightPane?.kind === 'subagent' && state.rightPane.parentConversationId === parentConversationId
    ? state.rightPane.lineage.filter((p) => p.conversationId === single.conversationId)
    : [];
  return [...existing.slice(0, single.depth - 1), single];
}

export function applyOpenSubagentInSplit(
  state: SplitPaneState,
  parentConversationId: string,
  entryOrLineage: SubagentPaneEntry | readonly SubagentPaneEntry[],
): SplitPaneState {
  const cleanParent = parentConversationId.trim();
  if (!cleanParent) return state;
  const lineage = buildNormalizedSubagentLineage(state, cleanParent, entryOrLineage);
  if (lineage.length === 0) return state;
  const leftConversationId = isSplitActive(state) ? (state.leftConversationId || cleanParent) : cleanParent;
  return {
    ...state,
    enabled: true,
    leftConversationId,
    rightPane: { kind: 'subagent', parentConversationId: cleanParent, lineage },
    focusedSlot: 'right',
  };
}

export function applyCloseSplitSlot(state: SplitPaneState, slot: SplitSlot): SplitPaneState {
  if (!isSplitActive(state)) {
    return state.enabled || state.rightPane !== null || state.focusedSlot !== 'left'
      ? { ...state, enabled: false, rightPane: null, focusedSlot: 'left' }
      : state;
  }
  const survivingId = slot === 'right' ? state.leftConversationId : getRightOwningConversationId(state.rightPane);
  return {
    ...state,
    enabled: false,
    leftConversationId: survivingId,
    rightPane: null,
    focusedSlot: 'left',
  };
}

function reconcileInactiveSplit(state: SplitPaneState, validConversationIds: ReadonlySet<string>): SplitPaneState {
  if (state.leftConversationId && !validConversationIds.has(state.leftConversationId)) {
    return { ...state, enabled: false, leftConversationId: null, rightPane: null, focusedSlot: 'left' };
  }
  return state;
}

export function applyReconcileSplitWithConversations(
  state: SplitPaneState,
  validConversationIds: ReadonlySet<string>,
): SplitPaneState {
  if (!isSplitActive(state)) return reconcileInactiveSplit(state, validConversationIds);
  const leftValid = Boolean(state.leftConversationId && validConversationIds.has(state.leftConversationId));
  const rightOwnerId = getRightOwningConversationId(state.rightPane);
  const rightValid = Boolean(rightOwnerId && validConversationIds.has(rightOwnerId));
  if (leftValid && rightValid) {
    const isDup = state.rightPane?.kind === 'conversation' && state.rightPane.conversationId === state.leftConversationId;
    return isDup ? applyCloseSplitSlot(state, 'right') : state;
  }
  if (leftValid) return applyCloseSplitSlot(state, 'right');
  if (rightValid) return applyCloseSplitSlot(state, 'left');
  return { ...state, enabled: false, leftConversationId: null, rightPane: null, focusedSlot: 'left' };
}
