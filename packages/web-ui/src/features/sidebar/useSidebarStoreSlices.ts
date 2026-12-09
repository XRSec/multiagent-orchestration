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

const EMPTY_ACTIVE_TURNS: ActiveTurnsByScope = {};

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
  readonly messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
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

function serializeTurnToolSummary(turn: ActivePartnerTurn): string {
  if (turn.toolCallOrder.length === 0) return '';
  const parts: string[] = [];
  for (const id of turn.toolCallOrder) {
    const call = turn.toolCalls[id];
    if (!call) continue;
    const sub = call.subagent;
    const subSig = sub ? `${sub.agentId ?? ''}:${sub.subagentType ?? ''}:${sub.status ?? ''}` : '';
    parts.push(`${call.toolCallId}:${call.toolName}:${call.status}:${subSig}`);
  }
  return parts.join(',');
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
      turnParts.push(`${turnKey}|${turn.conversationId}|${turn.partnerId}|${turn.status}|${serializeTurnToolSummary(turn)}`);
    }
    if (turnParts.length > 0) scopeParts.push(`${scopeKey}=${turnParts.join(';')}`);
  }
  return scopeParts.join('#');
}

function useSidebarActiveTurnsSnapshot(): ActiveTurnsByScope {
  const cacheRef = useRef<{ source: ActiveTurnsByScope | null; sig: string; value: ActiveTurnsByScope }>({
    source: null,
    sig: '',
    value: EMPTY_ACTIVE_TURNS,
  });

  const getSnapshot = (): ActiveTurnsByScope => {
    const raw = daemonStore.getState().activeTurnsByScope;
    const cache = cacheRef.current;
    if (raw === cache.source) return cache.value;
    const sig = computeSidebarActiveTurnsSignature(raw);
    cache.source = raw;
    if (sig === '') {
      cache.sig = '';
      cache.value = EMPTY_ACTIVE_TURNS;
      return EMPTY_ACTIVE_TURNS;
    }
    if (sig === cache.sig && cache.value !== EMPTY_ACTIVE_TURNS) {
      return cache.value;
    }
    cache.sig = sig;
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
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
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
