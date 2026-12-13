/**
 * Purpose: Desktop-only blocking-attention count projection and deduplicated IPC sync for macOS Dock tile badge.
 * Context: Mirrors desktopNotchRecentSync.ts while strictly remaining a no-op in Web browsers (preserving U-2).
 * Exports/Usage: Export computeDesktopDockBadgeCount and installDesktopDockBadgeSync.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ../store/daemonStore.ts, ../features/attention/attentionInboxModel.ts.
 */
import {
  blockingCount,
  collectAttentionItems,
  type AttentionSourceState,
} from '../features/attention/attentionInboxModel.ts';
import { daemonStore } from '../store/daemonStore.ts';
import {
  isDesktopEnvironment,
  setDesktopDockBadge,
  type DesktopWindowLike,
} from './desktopBridge.ts';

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

export function installDesktopDockBadgeSync(
  win?: DesktopWindowLike | null,
  deps?: {
    getState?: () => AttentionSourceState;
    subscribe?: (listener: () => void) => () => void;
    sync?: (count: number) => Promise<unknown> | unknown;
  },
): (() => void) | null {
  const target = resolveTargetWindow(win);
  if (!target || !isDesktopEnvironment(target) || installedDockBadgeWindows.has(target)) {
    return null;
  }
  installedDockBadgeWindows.add(target);

  const getState = deps?.getState ?? (() => daemonStore.getState());
  const subscribe = deps?.subscribe ?? ((listener) => daemonStore.subscribe(listener));
  const sync = deps?.sync ?? ((count) => setDesktopDockBadge(count, target));

  let lastCount: number | null = null;
  const pushIfChanged = (): void => {
    const nextCount = computeDesktopDockBadgeCount(getState());
    if (nextCount === lastCount) return;
    lastCount = nextCount;
    void Promise.resolve(sync(nextCount)).catch(() => undefined);
  };

  pushIfChanged();
  const unsubscribe = subscribe(pushIfChanged);
  return () => {
    installedDockBadgeWindows.delete(target);
    unsubscribe();
  };
}
