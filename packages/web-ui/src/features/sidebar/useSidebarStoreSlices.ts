/**
 * Purpose: Granular store selectors for SidebarPane that eliminate full-store subscriptions and streaming delta re-render storms.
 * Context: Uses a structural turn-status signature so text_delta/thinking_delta updates never trigger sidebar sorting or re-renders.
 * Exports/Usage: Export SidebarStoreSlices, computeSidebarActiveTurnsSignature, and useSidebarStoreSlices.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useRef, useSyncExternalStore } from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConnectionStatus,
  ConversationRecord,
  DaemonHealthSnapshot,
  ImportScanResult,
  ManagedHarnessRunRecord,
  PermissionTicketRecord,
  RegisteredPartnerRecord,
  ScopeKey,
  ThemeMode,
  WorkbenchNavTab,
  WorkbenchSettings,
} from '../../types/index.ts';

type ActiveTurnsByScope = Record<ScopeKey, Record<string, ActivePartnerTurn>>;
type MessagesByScope = Record<ScopeKey, ChatMessageRecord[]>;

const EMPTY_ACTIVE_TURNS: ActiveTurnsByScope = {};
const EMPTY_MESSAGES_BY_SCOPE: MessagesByScope = {};

export interface SidebarStoreSlices {
  readonly sidebarCollapsed: boolean;
  readonly sidebarWidth: number;
  readonly partnersSectionCollapsed: boolean;
  readonly sidebarSearchQuery: string;
  readonly pinnedConversationIds: readonly string[];
  readonly activeNav: WorkbenchNavTab;
  readonly activeConversationId: string | null;
  readonly conversations: readonly ConversationRecord[];
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly messagesByScope: MessagesByScope;
  readonly activeTurnsByScope: ActiveTurnsByScope;
  readonly managedHarnessesByConv: Record<string, ManagedHarnessRunRecord[]>;
  readonly permissionsByConv: Record<string, PermissionTicketRecord[]>;
  readonly lastReadSeqByConv: Record<string, number>;
  readonly connectionStatus: ConnectionStatus;
  readonly health: DaemonHealthSnapshot | null;
  readonly theme: ThemeMode;
  readonly sidebarShortcuts: WorkbenchSettings['sidebarShortcuts'];
  readonly defaultCwd: string;
  readonly importScan: ImportScanResult | null;
}

const toolSummaryCache = new WeakMap<
  ActivePartnerTurn['toolCalls'],
  { readonly orderRef: readonly string[]; readonly orderLen: number; readonly summary: string }
>();
const turnBodySigCache = new WeakMap<ActivePartnerTurn, string>();

function formatCallSummaryPart(call: ActivePartnerTurn['toolCalls'][string]): string {
  const sub = call.subagent;
  const subSig = sub ? `${sub.agentId ?? ''}:${sub.subagentType ?? ''}:${sub.status ?? ''}` : '';
  return `${call.toolCallId}:${call.toolName}:${call.status}:${subSig}`;
}

function serializeTurnToolSummary(turn: ActivePartnerTurn): string {
  const len = turn.toolCallOrder.length;
  if (len === 0) return '';
  const cached = toolSummaryCache.get(turn.toolCalls);
  if (cached && cached.orderRef === turn.toolCallOrder && cached.orderLen === len) return cached.summary;
  const parts: string[] = [];
  for (const id of turn.toolCallOrder) {
    const call = turn.toolCalls[id];
    if (call) parts.push(formatCallSummaryPart(call));
  }
  const summary = parts.join(',');
  toolSummaryCache.set(turn.toolCalls, { orderRef: turn.toolCallOrder, orderLen: len, summary });
  return summary;
}

function getTurnStructuralBody(turn: ActivePartnerTurn): string {
  const cached = turnBodySigCache.get(turn);
  if (cached !== undefined) return cached;
  const body = `${turn.conversationId}|${turn.partnerId}|${turn.status}|${serializeTurnToolSummary(turn)}`;
  turnBodySigCache.set(turn, body);
  return body;
}

/**
 * Computes a structural fingerprint of activeTurnsByScope covering ONLY sidebar-visible state
 * (conversationId, partnerId, turn status, and tool-call / subagent statuses), intentionally
 * ignoring high-frequency text_delta and thinking_delta string mutations.
 */
export function computeSidebarActiveTurnsSignature(activeTurnsByScope: ActiveTurnsByScope): string {
  const scopeKeys = Object.keys(activeTurnsByScope);
  if (scopeKeys.length === 0) return '';
  const scopeParts: string[] = [];
  for (const scopeKey of scopeKeys) {
    const turns = activeTurnsByScope[scopeKey];
    if (!turns) continue;
    const turnKeys = Object.keys(turns);
    if (turnKeys.length === 0) continue;
    const turnParts: string[] = [];
    for (const turnKey of turnKeys) {
      const turn = turns[turnKey];
      if (!turn) continue;
      turnParts.push(`${turnKey}|${getTurnStructuralBody(turn)}`);
    }
    if (turnParts.length > 0) scopeParts.push(`${scopeKey}=${turnParts.join(';')}`);
  }
  return scopeParts.join('#');
}

export interface TurnStructuralStamp {
  turnRef: ActivePartnerTurn;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly status: string;
  readonly orderRef: readonly string[];
  readonly orderLen: number;
  readonly toolCallsRef: ActivePartnerTurn['toolCalls'];
}

export interface SidebarActiveTurnsCache {
  source: ActiveTurnsByScope | null;
  sig: string;
  value: ActiveTurnsByScope;
  totalTurns: number;
  stamps: Map<string, Map<string, TurnStructuralStamp>>;
}

export function createSidebarActiveTurnsCache(): SidebarActiveTurnsCache {
  return { source: null, sig: '', value: EMPTY_ACTIVE_TURNS, totalTurns: 0, stamps: new Map() };
}

function isTurnStampMatch(prev: TurnStructuralStamp, turn: ActivePartnerTurn): boolean {
  if (prev.turnRef === turn) return true;
  if (prev.conversationId !== turn.conversationId || prev.partnerId !== turn.partnerId) return false;
  if (prev.status !== turn.status || prev.toolCallsRef !== turn.toolCalls) return false;
  const orderLen = turn.toolCallOrder.length;
  return prev.orderLen === orderLen && (orderLen === 0 || prev.orderRef === turn.toolCallOrder);
}

function hasSameTurnStructure(raw: ActiveTurnsByScope, cache: SidebarActiveTurnsCache): boolean {
  if (cache.source === null) return false;
  let seenTurns = 0;
  for (const scopeKey in raw) {
    const turns = raw[scopeKey];
    if (!turns) continue;
    const scopeStamps = cache.stamps.get(scopeKey);
    for (const turnKey in turns) {
      const turn = turns[turnKey];
      if (!turn) continue;
      seenTurns += 1;
      const prev = scopeStamps?.get(turnKey);
      if (!prev || !isTurnStampMatch(prev, turn)) return false;
    }
  }
  return seenTurns === cache.totalTurns;
}

function rebuildTurnStamps(raw: ActiveTurnsByScope, cache: SidebarActiveTurnsCache): void {
  cache.stamps.clear();
  let total = 0;
  for (const scopeKey in raw) {
    const turns = raw[scopeKey];
    if (!turns) continue;
    let scopeMap: Map<string, TurnStructuralStamp> | undefined;
    for (const turnKey in turns) {
      const turn = turns[turnKey];
      if (!turn) continue;
      total += 1;
      scopeMap ??= new Map();
      scopeMap.set(turnKey, {
        turnRef: turn,
        conversationId: turn.conversationId,
        partnerId: turn.partnerId,
        status: turn.status,
        orderRef: turn.toolCallOrder,
        orderLen: turn.toolCallOrder.length,
        toolCallsRef: turn.toolCalls,
      });
    }
    if (scopeMap) cache.stamps.set(scopeKey, scopeMap);
  }
  cache.totalTurns = total;
}

export function reconcileSidebarActiveTurnsCache(
  raw: ActiveTurnsByScope,
  cache: SidebarActiveTurnsCache,
): ActiveTurnsByScope {
  if (raw === cache.source) return cache.value;
  if (hasSameTurnStructure(raw, cache)) {
    cache.source = raw;
    return cache.value;
  }
  const sig = computeSidebarActiveTurnsSignature(raw);
  cache.source = raw;
  rebuildTurnStamps(raw, cache);
  if (sig === '') {
    cache.sig = '';
    cache.value = EMPTY_ACTIVE_TURNS;
    return EMPTY_ACTIVE_TURNS;
  }
  if (sig === cache.sig && cache.value !== EMPTY_ACTIVE_TURNS) return cache.value;
  cache.sig = sig;
  cache.value = raw;
  return raw;
}

function useSidebarActiveTurnsSnapshot(): ActiveTurnsByScope {
  const cacheRef = useRef<SidebarActiveTurnsCache | null>(null);
  cacheRef.current ??= createSidebarActiveTurnsCache();
  const getSnapshot = (): ActiveTurnsByScope =>
    reconcileSidebarActiveTurnsCache(daemonStore.getState().activeTurnsByScope, cacheRef.current!);
  return useSyncExternalStore(daemonStore.subscribe, getSnapshot, getSnapshot);
}

interface RootMessagesCache {
  source: MessagesByScope | null;
  value: MessagesByScope;
  rootCount: number;
  rootRefs: Map<string, readonly ChatMessageRecord[]>;
}

function haveSameRootArrays(raw: MessagesByScope, cache: RootMessagesCache): boolean {
  if (cache.source === null) return false;
  let seen = 0;
  for (const key in raw) {
    if (!key.endsWith('::root')) continue;
    seen += 1;
    if (cache.rootRefs.get(key) !== raw[key]) return false;
  }
  return seen === cache.rootCount;
}

function useSidebarRootMessagesSnapshot(): MessagesByScope {
  const cacheRef = useRef<RootMessagesCache>({
    source: null,
    value: EMPTY_MESSAGES_BY_SCOPE,
    rootCount: 0,
    rootRefs: new Map(),
  });
  const getSnapshot = (): MessagesByScope => {
    const raw = daemonStore.getState().messagesByScope;
    const cache = cacheRef.current;
    if (raw === cache.source) return cache.value;
    if (haveSameRootArrays(raw, cache)) {
      cache.source = raw;
      return cache.value;
    }
    cache.source = raw;
    cache.rootRefs.clear();
    let count = 0;
    for (const key in raw) {
      if (!key.endsWith('::root')) continue;
      count += 1;
      cache.rootRefs.set(key, raw[key]);
    }
    cache.rootCount = count;
    cache.value = raw;
    return raw;
  };
  return useSyncExternalStore(daemonStore.subscribe, getSnapshot, getSnapshot);
}

export function useSidebarStoreSlices(): SidebarStoreSlices {
  const sidebarCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useDaemonStore((s) => s.sidebarWidth);
  const partnersSectionCollapsed = useDaemonStore((s) => s.partnersSectionCollapsed);
  const sidebarSearchQuery = useDaemonStore((s) => s.sidebarSearchQuery);
  const pinnedConversationIds = useDaemonStore((s) => s.pinnedConversationIds);
  const activeNav = useDaemonStore((s) => s.activeNav);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const conversations = useDaemonStore((s) => s.conversations);
  const partners = useDaemonStore((s) => s.partners);
  const messagesByScope = useSidebarRootMessagesSnapshot();
  const activeTurnsByScope = useSidebarActiveTurnsSnapshot();
  const managedHarnessesByConv = useDaemonStore((s) => s.managedHarnessesByConv);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const lastReadSeqByConv = useDaemonStore((s) => s.lastReadSeqByConv);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const theme = useDaemonStore((s) => s.theme);
  const sidebarShortcuts = useDaemonStore((s) => s.settings.sidebarShortcuts);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const importScan = useDaemonStore((s) => s.importScan);

  return {
    sidebarCollapsed,
    sidebarWidth,
    partnersSectionCollapsed,
    sidebarSearchQuery,
    pinnedConversationIds,
    activeNav,
    activeConversationId,
    conversations,
    partners,
    messagesByScope,
    activeTurnsByScope,
    managedHarnessesByConv,
    permissionsByConv,
    lastReadSeqByConv,
    connectionStatus,
    health,
    theme,
    sidebarShortcuts,
    defaultCwd,
    importScan,
  };
}
