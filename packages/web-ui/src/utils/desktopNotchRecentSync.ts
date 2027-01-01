/**
 * Purpose: Desktop-only recent conversations projection and signature-deduped IPC sync for the macOS notch island.
 * Context: Projects top conversations from daemonStore into compact items and throttles/coalesces non-key store churn.
 * Exports/Usage: Export MAX_NOTCH_RECENT_ITEMS, NotchRecentSourceState, formatNotchTimeLabel, buildNotchRecentConversations, and installDesktopNotchRecentSync.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ../store/daemonStore.ts, ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import { unrefTimer } from '../store/daemonReconnect.ts';
import { daemonStore } from '../store/daemonStore.ts';
import type { ConversationRecord, ManagedHarnessRunRecord, PermissionTicketRecord, RegisteredPartnerRecord, TaskHandoffRecord } from '../types/index.ts';
import {
  isTauriDesktopRuntime, syncNotchRecentConversations,
  type DesktopNotchRecentItem, type DesktopWindowLike,
} from './desktopBridge.ts';

export const MAX_NOTCH_RECENT_ITEMS = 5;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const NOTCH_SYNC_THROTTLE_MS = 220;
const installedRecentSyncWindows = new WeakSet<object>();
const ACTIVE_HANDOFF_STATUSES = new Set<string>(['running', 'queued', 'steered']);

export interface NotchRecentSourceState {
  readonly conversations: readonly Pick<
    ConversationRecord,
    'id' | 'title' | 'dedicatedPartnerId' | 'createdAt' | 'updatedAt' | 'archivedAt' | 'trashedAt'
  >[];
  readonly partners: readonly Pick<RegisteredPartnerRecord, 'partnerId' | 'name'>[];
  readonly activeConversationId: string | null;
  readonly activeTurnsByScope: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly permissionsByConv: Readonly<Record<string, readonly Pick<PermissionTicketRecord, 'status'>[]>>;
  readonly managedHarnessesByConv?: Readonly<Record<string, readonly Pick<ManagedHarnessRunRecord, 'status'>[]>>;
  readonly handoffsByConv?: Readonly<Record<string, readonly Pick<TaskHandoffRecord, 'status'>[]>>;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');
const parseTimestampMs = (isoTimestamp: string): number => { const p = Date.parse(isoTimestamp); return Number.isFinite(p) ? p : 0; };

export function formatNotchTimeLabel(isoTimestamp: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return '';
  const diffMs = Math.max(0, nowMs - ts);
  if (diffMs < MS_PER_MINUTE) return i18n.t('workspace:utils.justNow');
  if (diffMs < MS_PER_HOUR) return i18n.t('workspace:utils.minutesAgo', { count: Math.floor(diffMs / MS_PER_MINUTE) });
  const date = new Date(ts), now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (startOfDate === startOfToday) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (startOfDate === startOfYesterday) return i18n.t('workspace:utils.yesterday');
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

function resolveNotchConversationTitle(
  conv: Pick<ConversationRecord, 'title' | 'dedicatedPartnerId'>,
  partners: NotchRecentSourceState['partners'],
): string {
  const trimmed = conv.title.trim();
  if (trimmed) return trimmed;
  if (conv.dedicatedPartnerId) {
    const partnerName = partners.find((p) => p.partnerId === conv.dedicatedPartnerId)?.name?.trim();
    if (partnerName) return partnerName;
  }
  return i18n.t('workspace:utils.unnamedConversation');
}

function isConversationRunning(convId: string, state: NotchRecentSourceState): boolean {
  const prefix = `${convId}::`;
  const hasTurn = Object.entries(state.activeTurnsByScope).some(
    ([scopeKey, turns]) => (scopeKey === convId || scopeKey.startsWith(prefix)) && turns && Object.keys(turns).length > 0,
  );
  if (hasTurn) return true;
  if ((state.managedHarnessesByConv?.[convId] ?? []).some((run) => run.status === 'running')) return true;
  return (state.handoffsByConv?.[convId] ?? []).some((h) => ACTIVE_HANDOFF_STATUSES.has(h.status));
}

function resolveNotchSubtitle(
  convId: string, running: boolean, permissionsByConv: NotchRecentSourceState['permissionsByConv'], timestampIso: string, nowMs: number,
): string {
  if ((permissionsByConv[convId] ?? []).some((ticket) => ticket.status === 'pending')) return i18n.t('workspace:utils.pendingConfirm');
  return running ? i18n.t('workspace:utils.running') : formatNotchTimeLabel(timestampIso, nowMs);
}

export function buildNotchRecentConversations(
  state: NotchRecentSourceState, maxItems = MAX_NOTCH_RECENT_ITEMS, nowMs = Date.now(),
): DesktopNotchRecentItem[] {
  const limit = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : MAX_NOTCH_RECENT_ITEMS;
  if (limit === 0) return [];
  return state.conversations
    .filter((conv) => !conv.archivedAt && !conv.trashedAt)
    .sort((a, b) => parseTimestampMs(b.updatedAt || b.createdAt) - parseTimestampMs(a.updatedAt || a.createdAt))
    .slice(0, limit)
    .map((conv) => {
      const running = isConversationRunning(conv.id, state);
      return {
        id: conv.id, title: resolveNotchConversationTitle(conv, state.partners), running,
        subtitle: resolveNotchSubtitle(conv.id, running, state.permissionsByConv, conv.updatedAt || conv.createdAt, nowMs),
        active: state.activeConversationId === conv.id,
      };
    });
}

function resolveTargetWindow(win?: DesktopWindowLike | null): DesktopWindowLike | null {
  if (win !== undefined) return win;
  return typeof globalThis.window === 'object' && globalThis.window !== null ? (globalThis.window as DesktopWindowLike) : null;
}

function computeRunningScopesSig(activeTurnsByScope: NotchRecentSourceState['activeTurnsByScope']): string {
  const keys: string[] = [];
  for (const [k, turns] of Object.entries(activeTurnsByScope)) {
    if (turns && Object.keys(turns).length > 0) keys.push(k);
  }
  return keys.join('\n');
}

export function installDesktopNotchRecentSync(
  win?: DesktopWindowLike | null,
  deps?: {
    getState?: () => NotchRecentSourceState; subscribe?: (listener: () => void) => () => void;
    sync?: (items: readonly DesktopNotchRecentItem[]) => Promise<unknown> | unknown; now?: () => number; throttleMs?: number;
  },
): (() => void) | null {
  const target = resolveTargetWindow(win);
  if (!target || !isTauriDesktopRuntime(target) || installedRecentSyncWindows.has(target)) return null;
  installedRecentSyncWindows.add(target);
  const getState = deps?.getState ?? (() => daemonStore.getState());
  const subscribe = deps?.subscribe ?? ((listener) => daemonStore.subscribe(listener));
  const sync = deps?.sync ?? ((items) => syncNotchRecentConversations(items, target));
  const now = deps?.now ?? Date.now, throttleMs = Math.max(0, deps?.throttleMs ?? NOTCH_SYNC_THROTTLE_MS);
  let lastSignature: string | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  let snap: { convs: unknown; count: number; partners: unknown; active: string | null; perms: unknown; managed: unknown; handoffs: unknown; runSig: string } | null = null;

  const commit = (st: NotchRecentSourceState, runSig: string): void => {
    snap = { convs: st.conversations, count: st.conversations.length, partners: st.partners, active: st.activeConversationId, perms: st.permissionsByConv, managed: st.managedHarnessesByConv, handoffs: st.handoffsByConv, runSig };
    const items = buildNotchRecentConversations(st, MAX_NOTCH_RECENT_ITEMS, now());
    const signature = JSON.stringify(items);
    if (signature === lastSignature) return;
    lastSignature = signature;
    void Promise.resolve(sync(items)).catch(() => undefined);
  };
  const onStoreChange = (): void => {
    const st = getState(), runSig = computeRunningScopesSig(st.activeTurnsByScope);
    const keyChanged = !snap || throttleMs === 0 || [
      [st.activeConversationId, snap.active], [st.conversations.length, snap.count], [st.permissionsByConv, snap.perms],
      [st.managedHarnessesByConv, snap.managed], [st.handoffsByConv, snap.handoffs], [runSig, snap.runSig],
    ].some(([a, b]) => a !== b);
    if (keyChanged) { if (timer !== null) { clearTimeout(timer); timer = null; } commit(st, runSig); return; }
    if (!snap || (st.conversations === snap.convs && st.partners === snap.partners)) return;
    if (timer === null) timer = unrefTimer(setTimeout(() => { timer = null; const cur = getState(); commit(cur, computeRunningScopesSig(cur.activeTurnsByScope)); }, throttleMs));
  };
  onStoreChange();
  const unsubscribe = subscribe(onStoreChange);
  return () => { if (timer !== null) { clearTimeout(timer); timer = null; } installedRecentSyncWindows.delete(target); unsubscribe(); };
}
