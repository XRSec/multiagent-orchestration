/**
 * Purpose: Desktop-only blocking-attention count projection and throttled IPC sync for macOS Dock tile badge.
 * Context: Mirrors desktopNotchRecentSync.ts while strictly remaining a no-op in Web browsers (preserving U-2).
 * Exports/Usage: Export computeDesktopDockBadgeCount and installDesktopDockBadgeSync.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ../store/daemonStore.ts, ../features/attention/attentionInboxModel.ts.
 */
import {
  blockingCount,
  collectAttentionItems,
  type AttentionSourceState,
} from '../features/attention/attentionInboxModel.ts';
import { unrefTimer } from '../store/daemonReconnect.ts';
import { daemonStore } from '../store/daemonStore.ts';
import {
  isDesktopEnvironment,
  setDesktopDockBadge,
  type DesktopWindowLike,
} from './desktopBridge.ts';

const DOCK_BADGE_THROTTLE_MS = 220;
const installedDockBadgeWindows = new WeakSet<object>();

function resolveTargetWindow(win?: DesktopWindowLike | null): DesktopWindowLike | null {
  if (win !== undefined) return win;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as DesktopWindowLike)
    : null;
}

export function computeDesktopDockBadgeCount(state: AttentionSourceState): number {
  return blockingCount(collectAttentionItems(state));
}

interface BadgeSyncSnap {
  readonly perms: unknown; readonly jobs: unknown; readonly questions: unknown; readonly convCount: number;
  readonly convs: unknown; readonly active: string | null; readonly turns: unknown;
  readonly handoffs: unknown; readonly msgs: unknown; readonly readSeq: unknown;
}

const isBadgeKeyChanged = (st: AttentionSourceState, prev: BadgeSyncSnap): boolean =>
  [[st.permissionsByConv, prev.perms], [st.dispatchJobsByConv, prev.jobs], [st.pendingQuestions, prev.questions], [st.conversations.length, prev.convCount]].some(([a, b]) => a !== b);

const isBadgeAnyChanged = (st: AttentionSourceState, prev: BadgeSyncSnap): boolean =>
  [[st.conversations, prev.convs], [st.activeConversationId, prev.active], [st.activeTurnsByScope, prev.turns], [st.handoffsByConv, prev.handoffs], [st.messagesByScope, prev.msgs], [st.lastReadSeqByConv, prev.readSeq]].some(([a, b]) => a !== b);

export function installDesktopDockBadgeSync(
  win?: DesktopWindowLike | null,
  deps?: { getState?: () => AttentionSourceState; subscribe?: (listener: () => void) => () => void; sync?: (count: number) => Promise<unknown> | unknown; throttleMs?: number },
): (() => void) | null {
  const target = resolveTargetWindow(win);
  if (!target || !isDesktopEnvironment(target) || installedDockBadgeWindows.has(target)) return null;
  installedDockBadgeWindows.add(target);
  const getState: () => AttentionSourceState = deps?.getState ?? (() => daemonStore.getState());
  const subscribe = deps?.subscribe ?? ((listener) => daemonStore.subscribe(listener));
  const sync = deps?.sync ?? ((count) => setDesktopDockBadge(count, target));
  const throttleMs = Math.max(0, deps?.throttleMs ?? DOCK_BADGE_THROTTLE_MS);
  let lastCount: number | null = null, timer: ReturnType<typeof setTimeout> | null = null, prev: BadgeSyncSnap | null = null;

  const commit = (st: AttentionSourceState): void => {
    prev = { perms: st.permissionsByConv, jobs: st.dispatchJobsByConv, questions: st.pendingQuestions, convCount: st.conversations.length, convs: st.conversations, active: st.activeConversationId, turns: st.activeTurnsByScope, handoffs: st.handoffsByConv, msgs: st.messagesByScope, readSeq: st.lastReadSeqByConv };
    const nextCount = computeDesktopDockBadgeCount(st);
    if (nextCount === lastCount) return;
    lastCount = nextCount;
    void Promise.resolve(sync(nextCount)).catch(() => undefined);
  };
  const onStoreChange = (): void => {
    const st = getState();
    if (!prev || throttleMs === 0 || isBadgeKeyChanged(st, prev)) { if (timer !== null) { clearTimeout(timer); timer = null; } commit(st); return; }
    if (!isBadgeAnyChanged(st, prev) || timer !== null) return;
    timer = unrefTimer(setTimeout(() => { timer = null; commit(getState()); }, throttleMs));
  };
  onStoreChange();
  const unsubscribe = subscribe(onStoreChange);
  return () => { if (timer !== null) { clearTimeout(timer); timer = null; } installedDockBadgeWindows.delete(target); unsubscribe(); };
}
