/**
 * Purpose: Single-source conversation read-watermark state, foreground auto-read, and source-session cross-ack helpers.
 * Context: Prevents active-conversation +1 unread badge pops and unifies Sidebar, AttentionInbox, CommandPalette, and Dock badge read state.
 * Exports/Usage: Export isWindowForeground, computeNextReadWatermark, advanceConversationReadState, applyConversationReadWithCrossAck, applyForegroundReadForEnvelope, commitConversationRead, markActiveForegroundConversationRead, bindForegroundReadSync, and createForegroundReadLifecycle.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts, ./daemonState.ts, ./storage.ts.
 */
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type ScopeKey,
} from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';
import { getSplitVisibleConversationIds } from './splitPaneModel.ts';
import { writeStoredLastReadSeq } from './storage.ts';

export interface ForegroundDocumentLike {
  readonly visibilityState?: string;
  readonly hidden?: boolean;
  readonly hasFocus?: () => boolean;
}

export type ForegroundPredicate = () => boolean;

export interface EventTargetLike {
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export interface ForegroundReadSyncTarget {
  readonly win?: EventTargetLike | null;
  readonly doc?: (EventTargetLike & ForegroundDocumentLike) | null;
}

export interface ForegroundReadLifecycle {
  activate(): void;
  syncNow(): void;
  dispose(): void;
}

export function isWindowForeground(doc?: ForegroundDocumentLike | null): boolean {
  const target = doc !== undefined ? doc : pickGlobalObj<ForegroundDocumentLike>('document');
  if (!target) return false;
  if (target.visibilityState !== 'visible' || target.hidden) return false;
  return typeof target.hasFocus === 'function' && target.hasFocus() === true;
}

export function getMaxRootMessageSeq(
  conversationId: string,
  messagesByScope: Readonly<Record<ScopeKey, readonly ChatMessageRecord[]>>,
): number {
  const rootMsgs = messagesByScope[toScopeKey(conversationId, null)] ?? [];
  let maxSeq = 0;
  for (const msg of rootMsgs) {
    if (msg.threadId === null && msg.streamSeq > maxSeq) maxSeq = msg.streamSeq;
  }
  return maxSeq;
}

export function computeNextReadWatermark(
  state: Pick<DaemonState, 'latestSeq' | 'messagesByScope' | 'lastReadSeqByConv'>,
  conversationId: string,
  minSeq = 0,
): number {
  const prevReadSeq = state.lastReadSeqByConv[conversationId] ?? 0;
  const maxRootSeq = getMaxRootMessageSeq(conversationId, state.messagesByScope);
  const safeMin = Number.isFinite(minSeq) && minSeq > 0 ? minSeq : 0;
  return Math.max(prevReadSeq, state.latestSeq, maxRootSeq, safeMin);
}

function advanceReadSeqBounded(
  state: DaemonState,
  conversationId: string,
  targetSeq: number,
): DaemonState {
  const cleanId = conversationId.trim();
  if (!cleanId || !Number.isFinite(targetSeq) || targetSeq <= 0) return state;
  const prevSeq = state.lastReadSeqByConv[cleanId] ?? 0;
  if (targetSeq <= prevSeq) return state;
  return {
    ...state,
    lastReadSeqByConv: {
      ...state.lastReadSeqByConv,
      [cleanId]: targetSeq,
    },
  };
}

export function advanceConversationReadState(
  state: DaemonState,
  conversationId: string,
  minSeq?: number,
): DaemonState {
  const cleanId = conversationId.trim();
  if (!cleanId) return state;
  const prevSeq = state.lastReadSeqByConv[cleanId] ?? 0;
  const nextSeq = computeNextReadWatermark(state, cleanId, minSeq);
  if (nextSeq <= prevSeq) return state;
  return {
    ...state,
    lastReadSeqByConv: {
      ...state.lastReadSeqByConv,
      [cleanId]: nextSeq,
    },
  };
}

function collectConversationTurnIds(
  state: DaemonState,
  conversationId: string,
  extraTurnId?: string,
): Set<string> {
  const rootScope = toScopeKey(conversationId, null);
  const turnIds = new Set<string>();
  if (extraTurnId) turnIds.add(extraTurnId);
  for (const msg of state.messagesByScope[rootScope] ?? []) {
    if (msg.turnId) turnIds.add(msg.turnId);
  }
  for (const turn of Object.values(state.activeTurnsByScope[rootScope] ?? {})) {
    if (turn.turnId) turnIds.add(turn.turnId);
  }
  return turnIds;
}

function findMatchingParentGroupSeq(
  state: DaemonState,
  parentGroupId: string,
  turnIds: ReadonlySet<string>,
): number {
  if (turnIds.size === 0) return 0;
  const rootMsgs = state.messagesByScope[toScopeKey(parentGroupId, null)] ?? [];
  let maxSeq = 0;
  for (const msg of rootMsgs) {
    if (msg.threadId === null && msg.turnId && turnIds.has(msg.turnId) && msg.streamSeq > maxSeq) {
      maxSeq = msg.streamSeq;
    }
  }
  return maxSeq;
}

function applySourceSessionCrossAck(
  state: DaemonState,
  conversationId: string,
  extraTurnId?: string,
): DaemonState {
  const conv = state.conversations.find((c) => c.id === conversationId);
  const rawParentId = conv?.meta?.sourceGroupId;
  const parentGroupId = typeof rawParentId === 'string' ? rawParentId.trim() : '';
  if (!parentGroupId || parentGroupId === conversationId) return state;
  const turnIds = collectConversationTurnIds(state, conversationId, extraTurnId);
  const matchingSeq = findMatchingParentGroupSeq(state, parentGroupId, turnIds);
  return advanceReadSeqBounded(state, parentGroupId, matchingSeq);
}

export function applyConversationReadWithCrossAck(
  state: DaemonState,
  conversationId: string,
  minSeq?: number,
  extraTurnId?: string,
): DaemonState {
  const afterPrimary = advanceConversationReadState(state, conversationId, minSeq);
  return applySourceSessionCrossAck(afterPrimary, conversationId, extraTurnId);
}

function isMatchingSourceTurnMessage(
  state: DaemonState,
  sourceConv: ConversationRecord,
  msg: ChatMessageRecord,
): boolean {
  if (msg.threadId !== null) return false;
  if (msg.turnId && collectConversationTurnIds(state, sourceConv.id).has(msg.turnId)) return true;
  const sourcePartnerId = typeof sourceConv.meta?.sourcePartnerId === 'string' ? sourceConv.meta.sourcePartnerId.trim() : '';
  return Boolean(sourcePartnerId && msg.senderKind === 'partner' && msg.senderId === sourcePartnerId);
}

function applyCrossStreamAutoRead(
  state: DaemonState,
  activeId: string,
  msg: ChatMessageRecord,
): DaemonState {
  const activeConv = state.conversations.find((c) => c.id === activeId);
  const activeParentId = typeof activeConv?.meta?.sourceGroupId === 'string' ? activeConv.meta.sourceGroupId.trim() : '';
  if (activeConv && activeParentId === msg.conversationId && isMatchingSourceTurnMessage(state, activeConv, msg)) {
    const withParent = advanceReadSeqBounded(state, activeParentId, msg.streamSeq);
    return advanceConversationReadState(withParent, activeId, msg.streamSeq);
  }
  const msgConv = state.conversations.find((c) => c.id === msg.conversationId);
  const msgParentId = typeof msgConv?.meta?.sourceGroupId === 'string' ? msgConv.meta.sourceGroupId.trim() : '';
  if (msgParentId === activeId) {
    return advanceReadSeqBounded(state, msg.conversationId, msg.streamSeq);
  }
  return state;
}

export function applyForegroundReadForEnvelope(
  state: DaemonState,
  envelope: DaemonStreamEnvelope,
  isForeground: ForegroundPredicate = isWindowForeground,
): DaemonState {
  if (envelope.payload.type !== 'message_created' || state.activeNav !== 'chat' || !isForeground()) return state;
  const visibleIds = getSplitVisibleConversationIds(state.activeConversationId);
  if (visibleIds.length === 0) return state;
  const msg = envelope.payload.message;
  if (visibleIds.includes(msg.conversationId)) {
    return applyConversationReadWithCrossAck(state, msg.conversationId, msg.streamSeq, msg.turnId);
  }
  for (const visibleId of visibleIds) {
    const next = applyCrossStreamAutoRead(state, visibleId, msg);
    if (next !== state) return next;
  }
  return state;
}

export function commitConversationRead(
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
  minSeq?: number,
): void {
  let nextReadMap: Record<string, number> | null = null;
  setState((prev) => {
    const next = applyConversationReadWithCrossAck(prev, conversationId, minSeq);
    if (next !== prev) nextReadMap = next.lastReadSeqByConv;
    return next;
  });
  if (nextReadMap) writeStoredLastReadSeq(nextReadMap);
}

export function markActiveForegroundConversationRead(
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
): void {
  const snap = getState();
  if (snap.activeNav !== 'chat') return;
  for (const convId of getSplitVisibleConversationIds(snap.activeConversationId)) {
    commitConversationRead(setState, convId);
  }
}

function pickGlobalObj<T>(key: 'window' | 'document'): T | null {
  const val = (globalThis as Record<string, unknown>)[key];
  return typeof val === 'object' && val !== null ? (val as T) : null;
}

function resolveForegroundTargets(target?: ForegroundReadSyncTarget): {
  win: EventTargetLike | null;
  doc: (EventTargetLike & ForegroundDocumentLike) | null;
} {
  const win = target && 'win' in target ? (target.win ?? null) : pickGlobalObj<EventTargetLike>('window');
  const doc = target && 'doc' in target ? (target.doc ?? null) : pickGlobalObj<EventTargetLike & ForegroundDocumentLike>('document');
  return { win, doc };
}

export function bindForegroundReadSync(onForegroundReturn: () => void, target?: ForegroundReadSyncTarget): () => void {
  const { win, doc } = resolveForegroundTargets(target);
  let disposed = false;
  const onFocus = (): void => {
    if (disposed || (doc && (doc.visibilityState === 'hidden' || doc.hidden))) return;
    onForegroundReturn();
  };
  const onVisibilityChange = (): void => {
    if (!disposed && doc && doc.visibilityState === 'visible' && !doc.hidden) onForegroundReturn();
  };
  win?.addEventListener?.('focus', onFocus);
  doc?.addEventListener?.('visibilitychange', onVisibilityChange);
  return () => {
    if (disposed) return;
    disposed = true;
    win?.removeEventListener?.('focus', onFocus);
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
  };
}

export function createForegroundReadLifecycle(
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  target?: ForegroundReadSyncTarget,
): ForegroundReadLifecycle {
  let disposeBinding: (() => void) | null = null;
  const syncNow = (): void => { markActiveForegroundConversationRead(getState, setState); };
  return {
    activate: () => { if (!disposeBinding) disposeBinding = bindForegroundReadSync(syncNow, target); },
    syncNow,
    dispose: () => { disposeBinding?.(); disposeBinding = null; },
  };
}
