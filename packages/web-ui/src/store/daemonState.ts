/**
 * Purpose: Pure, DOM-free state model and stream reducer helpers for @multiagent/web-ui.
 * Context: Enables deterministic unit testing in node --test and clean immutable updates in daemonStore.
 * Exports/Usage: Export DaemonState, createInitialDaemonState, applyPendingPermissionsSnapshot, applyStreamEnvelope, and mergeConversationMessages.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../types/index.ts, and ./storage.ts.
 */
import {
  createEmptyCapabilitiesSnapshot, createDefaultEnginesStatus, createDefaultModelsCatalog, createDefaultWorkbenchSettings, toScopeKey,
  type ActivePartnerTurn, type BlackboardSnapshot, type CapabilitiesSnapshot, type ChatMessageRecord,
  type ClaudeLocalProviderSummary, type ClaudeProviderProfile, type ConnectionStatus, type ConversationQueueItem, type ConversationRecord,
  type DaemonHealthSnapshot, type DaemonStreamEnvelope, type EnginesStatusSnapshot, type ImportScanResult,
  type ManagedHarnessRunRecord, type MessageDispatchResult, type ModelsCatalogSnapshot, type NormalizedToolCall, type NormalizedTurnEvent,
  type PartnerDetailRecord, type PermissionTicketRecord, type RegisteredPartnerRecord, type ReplyQuoteTarget,
  type RoutineRecord, type ScopeKey, type SettingsTabId, type SmartRouteRecord, type SubagentPaneEntry,
  type TaskHandoffRecord, type ThemeMode, type TopicThreadRecord, type WorkbenchNavTab, type WorkbenchSettings,
} from '../types/index.ts';
import { upsertManagedHarnessRun } from './managedHarnessState.ts';
import { applyMessagesRewoundEnvelope, applyQueueUpdatedEnvelope } from './daemonStateHistory.ts';
import {
  SIDEBAR_WIDTH_DEFAULT, SUBAGENT_PANE_WIDTH_DEFAULT, THREAD_DRAWER_WIDTH_DEFAULT,
  clampSidebarWidth, clampSubagentPaneWidth, clampThreadDrawerWidth,
} from './storage.ts';

export interface DaemonState {
  daemonBaseUrl: string; connectionStatus: ConnectionStatus; lastError: string | null;
  health: DaemonHealthSnapshot | null; latestSeq: number; theme: ThemeMode; activeNav: WorkbenchNavTab;
  activeConversationId: string | null; activeThreadId: string | null;
  partners: RegisteredPartnerRecord[]; conversations: ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  hasMoreOlderByScope: Record<ScopeKey, boolean>;
  loadingOlderByScope: Record<ScopeKey, boolean>;
  oldestRowIdByScope: Record<ScopeKey, number | null>;
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  handoffsByConv: Record<string, TaskHandoffRecord[]>;
  managedHarnessesByConv: Record<string, ManagedHarnessRunRecord[]>;
  routines: RoutineRecord[];
  draftsByScope: Record<ScopeKey, string>;
  replyTargetByScope: Record<ScopeKey, ReplyQuoteTarget | null>;
  lastReadSeqByConv: Record<string, number>;
  lastDispatchesByScope: Record<ScopeKey, MessageDispatchResult[]>;
  queuedItemsByScope: Record<ScopeKey, ConversationQueueItem[]>;
  sidebarCollapsed: boolean; sidebarWidth: number; partnersSectionCollapsed: boolean;
  sidebarSearchQuery: string; pinnedConversationIds: string[];
  threadDrawerWidth: number; openSubagentPanes: SubagentPaneEntry[]; subagentPaneWidth: number;
  importModalOpen: boolean; importScan: ImportScanResult | null; importScanning: boolean;
  importExecuting: boolean; importError: string | null;
  partnerSoulCache: Record<string, string>; settings: WorkbenchSettings; settingsSaving: boolean;
  activeSettingsTab: SettingsTabId; partnerDetailsById: Record<string, PartnerDetailRecord>;
  enginesStatus: EnginesStatusSnapshot; enginesLoading: boolean;
  modelsCatalog: ModelsCatalogSnapshot; modelsLoading: boolean; smartRoutes: SmartRouteRecord[];
  claudeLocalProviders: ClaudeLocalProviderSummary[]; claudeProviders: ClaudeProviderProfile[];
  activeClaudeProviderId: string | null; claudeProvidersLoading: boolean;
  capabilities: CapabilitiesSnapshot; capabilitiesLoading: boolean;
  blackboardByConv: Record<string, BlackboardSnapshot>; blackboardLoadingByConv: Record<string, boolean>;
}

export interface InitialDaemonStateOptions {
  daemonBaseUrl?: string; theme?: ThemeMode; lastReadSeqByConv?: Record<string, number>;
  sidebarCollapsed?: boolean; sidebarWidth?: number; partnersSectionCollapsed?: boolean;
  pinnedConversationIds?: string[]; threadDrawerWidth?: number; subagentPaneWidth?: number;
  settings?: WorkbenchSettings;
}

function buildInitialLayoutSlice(options?: InitialDaemonStateOptions) {
  return {
    sidebarCollapsed: options?.sidebarCollapsed ?? false,
    sidebarWidth: options?.sidebarWidth !== undefined ? clampSidebarWidth(options.sidebarWidth) : SIDEBAR_WIDTH_DEFAULT,
    partnersSectionCollapsed: options?.partnersSectionCollapsed ?? false,
    sidebarSearchQuery: '',
    pinnedConversationIds: options?.pinnedConversationIds ? [...options.pinnedConversationIds] : [],
    threadDrawerWidth: options?.threadDrawerWidth !== undefined ? clampThreadDrawerWidth(options.threadDrawerWidth) : THREAD_DRAWER_WIDTH_DEFAULT,
    openSubagentPanes: [] as SubagentPaneEntry[],
    subagentPaneWidth: options?.subagentPaneWidth !== undefined ? clampSubagentPaneWidth(options.subagentPaneWidth) : SUBAGENT_PANE_WIDTH_DEFAULT,
  };
}

function buildInitialConfigSlice(options?: InitialDaemonStateOptions) {
  return {
    importModalOpen: false, importScan: null, importScanning: false, importExecuting: false, importError: null,
    partnerSoulCache: {}, settings: options?.settings ?? createDefaultWorkbenchSettings(), settingsSaving: false,
    activeSettingsTab: 'general' as SettingsTabId, partnerDetailsById: {},
    enginesStatus: createDefaultEnginesStatus(), enginesLoading: false,
    modelsCatalog: createDefaultModelsCatalog(), modelsLoading: false,
    smartRoutes: [], claudeLocalProviders: [], claudeProviders: [], activeClaudeProviderId: null, claudeProvidersLoading: false,
    capabilities: createEmptyCapabilitiesSnapshot(), capabilitiesLoading: false,
    blackboardByConv: {}, blackboardLoadingByConv: {},
  };
}

export function createInitialDaemonState(options?: InitialDaemonStateOptions): DaemonState {
  return {
    daemonBaseUrl: options?.daemonBaseUrl ?? '', connectionStatus: 'offline', lastError: null, health: null, latestSeq: 0,
    theme: options?.theme ?? 'light', activeNav: 'chat', activeConversationId: null, activeThreadId: null,
    partners: [], conversations: [], threadsByConv: {}, messagesByScope: {},
    hasMoreOlderByScope: {}, loadingOlderByScope: {}, oldestRowIdByScope: {}, activeTurnsByScope: {},
    permissionsByConv: {}, handoffsByConv: {}, managedHarnessesByConv: {}, routines: [],
    draftsByScope: {}, replyTargetByScope: {}, lastReadSeqByConv: options?.lastReadSeqByConv ?? {}, lastDispatchesByScope: {}, queuedItemsByScope: {},
    ...buildInitialLayoutSlice(options),
    ...buildInitialConfigSlice(options),
  };
}

export function deriveCollaborationTitle(content: string, explicitTitle?: string): string {
  const custom = explicitTitle?.trim();
  if (custom) return custom.slice(0, 200);
  const firstLine =
    content
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find((line) => line.length > 0) ?? '';
  if (!firstLine) return 'New Collaboration';
  if (firstLine.length <= 48) return firstLine;
  return `${firstLine.slice(0, 47).trimEnd()}…`;
}

function compareTimestampsDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  return b.localeCompare(a);
}

export function sortConversationsDescending(list: readonly ConversationRecord[]): ConversationRecord[] {
  return [...list].sort((a, b) => compareTimestampsDesc(a.updatedAt, b.updatedAt));
}

function sortMessagesAscending(list: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  return [...list].sort((a, b) => {
    if (a.rowId !== b.rowId) return a.rowId - b.rowId;
    return a.streamSeq - b.streamSeq;
  });
}

export function mergeConversationMessages(
  existing: readonly ChatMessageRecord[],
  incoming: readonly ChatMessageRecord[],
): ChatMessageRecord[] {
  const byId = new Map<string, ChatMessageRecord>();
  const clientMsgIndex = new Map<string, string>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
    if (msg.clientMsgId) clientMsgIndex.set(msg.clientMsgId, msg.id);
  }
  for (const msg of incoming) {
    const matchedId = msg.clientMsgId ? clientMsgIndex.get(msg.clientMsgId) : undefined;
    if (matchedId && matchedId !== msg.id) byId.delete(matchedId);
    byId.set(msg.id, msg);
    if (msg.clientMsgId) clientMsgIndex.set(msg.clientMsgId, msg.id);
  }
  return sortMessagesAscending(Array.from(byId.values()));
}

export function applyPendingPermissionsSnapshot(
  state: DaemonState,
  tickets: readonly PermissionTicketRecord[],
): DaemonState {
  const grouped: Record<string, PermissionTicketRecord[]> = {};
  for (const ticket of tickets) {
    if (ticket.status !== 'pending') continue;
    const list = grouped[ticket.conversationId] ?? [];
    list.push(ticket);
    grouped[ticket.conversationId] = list;
  }
  return { ...state, permissionsByConv: grouped };
}

export function applyActiveTurnsSnapshot(
  state: DaemonState,
  turns: readonly ActivePartnerTurn[],
): DaemonState {
  const nextByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {};
  for (const [scopeKey, byPartner] of Object.entries(state.activeTurnsByScope)) {
    const keptErrors: Record<string, ActivePartnerTurn> = {};
    for (const [pid, turn] of Object.entries(byPartner)) {
      if (turn.status === 'error') keptErrors[pid] = turn;
    }
    if (Object.keys(keptErrors).length > 0) nextByScope[scopeKey] = keptErrors;
  }
  for (const turn of turns) {
    if (!turn || !turn.conversationId || !turn.partnerId) continue;
    const scopeKey = toScopeKey(turn.conversationId, turn.threadId ?? null);
    const scopeMap = nextByScope[scopeKey] ?? {};
    scopeMap[turn.partnerId] = turn;
    nextByScope[scopeKey] = scopeMap;
  }
  return { ...state, activeTurnsByScope: nextByScope };
}

function createTurnRecord(
  conversationId: string,
  threadId: string | null,
  daemonSessionId: string,
  event: NormalizedTurnEvent,
): ActivePartnerTurn {
  return {
    daemonSessionId, turnId: event.turnId, partnerId: event.partnerId, conversationId, threadId,
    status: 'running', textBuffer: '', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [],
    startedAt: event.timestamp, updatedAt: event.timestamp,
  };
}

function upsertToolCall(turn: ActivePartnerTurn, call: NormalizedToolCall): ActivePartnerTurn {
  const exists = call.toolCallId in turn.toolCalls;
  return {
    ...turn,
    toolCalls: { ...turn.toolCalls, [call.toolCallId]: call },
    toolCallOrder: exists ? turn.toolCallOrder : [...turn.toolCallOrder, call.toolCallId],
  };
}

function reduceTurnEvent(
  turn: ActivePartnerTurn,
  event: NormalizedTurnEvent,
): ActivePartnerTurn {
  const updated = { ...turn, updatedAt: event.timestamp };
  switch (event.kind) {
    case 'text_delta':
      return { ...updated, textBuffer: `${updated.textBuffer}${event.delta}` };
    case 'thinking_delta':
      return { ...updated, thinkingBuffer: `${updated.thinkingBuffer}${event.delta}` };
    case 'tool_call':
    case 'tool_call_update':
      return upsertToolCall(updated, event.call);
    case 'turn_completed':
      return turn.status === 'error'
        ? { ...updated, stopReason: event.stopReason }
        : { ...updated, status: 'completed', stopReason: event.stopReason };
    case 'turn_error':
      return { ...updated, status: 'error', errorMessage: event.message };
    default:
      return updated;
  }
}

function removePartnerTurn(
  turnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
  scopeKey: ScopeKey,
  partnerId: string,
): Record<ScopeKey, Record<string, ActivePartnerTurn>> {
  const currentScope = turnsByScope[scopeKey];
  if (!currentScope || !(partnerId in currentScope)) return turnsByScope;
  const nextScope = { ...currentScope };
  delete nextScope[partnerId];
  return { ...turnsByScope, [scopeKey]: nextScope };
}

function removeMatchingErrorTurns(
  turnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
  scopeKey: ScopeKey,
  turnId?: string,
): Record<ScopeKey, Record<string, ActivePartnerTurn>> {
  const currentScope = turnsByScope[scopeKey];
  if (!currentScope) return turnsByScope;
  let changed = false;
  const nextScope: Record<string, ActivePartnerTurn> = {};
  for (const [partnerId, turn] of Object.entries(currentScope)) {
    if (turn.status === 'error' && (!turnId || turn.turnId === turnId)) {
      changed = true;
    } else {
      nextScope[partnerId] = turn;
    }
  }
  return changed ? { ...turnsByScope, [scopeKey]: nextScope } : turnsByScope;
}

function shouldClearTurnOnEvent(
  state: DaemonState,
  scopeKey: ScopeKey,
  event: NormalizedTurnEvent,
  nextTurn: ActivePartnerTurn,
): boolean {
  const messages = state.messagesByScope[scopeKey] ?? [];
  if (event.kind === 'turn_error') {
    return messages.some((msg) => msg.turnId === event.turnId && msg.meta?.kind === 'turn_error');
  }
  if (event.kind !== 'turn_completed') return false;
  const alreadyPersisted = messages.some((msg) => msg.turnId === nextTurn.turnId && msg.senderKind === 'partner');
  if (alreadyPersisted) return true;
  if (nextTurn.status === 'error') return false;
  const trimmed = nextTurn.textBuffer.trim();
  return trimmed === 'NO_REPLY' || (trimmed.length === 0 && nextTurn.toolCallOrder.length === 0);
}

function applyTurnEventPayload(
  state: DaemonState,
  envelope: DaemonStreamEnvelope,
  daemonSessionId: string,
  event: NormalizedTurnEvent,
): DaemonState {
  if (!envelope.conversationId) return state;
  const threadId = envelope.threadId ?? null;
  const scopeKey = toScopeKey(envelope.conversationId, threadId);
  const currentScope = state.activeTurnsByScope[scopeKey] ?? {};

  if (event.kind === 'turn_started') {
    const fresh = createTurnRecord(envelope.conversationId, threadId, daemonSessionId, event);
    return {
      ...state,
      activeTurnsByScope: { ...state.activeTurnsByScope, [scopeKey]: { ...currentScope, [event.partnerId]: fresh } },
    };
  }

  const baseTurn = currentScope[event.partnerId] ?? createTurnRecord(envelope.conversationId, threadId, daemonSessionId, event);
  const nextTurn = reduceTurnEvent(baseTurn, event);
  if (shouldClearTurnOnEvent(state, scopeKey, event, nextTurn)) {
    return { ...state, activeTurnsByScope: removePartnerTurn(state.activeTurnsByScope, scopeKey, event.partnerId) };
  }

  return {
    ...state,
    activeTurnsByScope: { ...state.activeTurnsByScope, [scopeKey]: { ...currentScope, [event.partnerId]: nextTurn } },
  };
}

function updateThreadsTimestamp(
  threadsByConv: DaemonState['threadsByConv'],
  conversationId: string,
  threadId: string,
  createdAt: string,
): DaemonState['threadsByConv'] {
  const existingThreads = threadsByConv[conversationId];
  if (!existingThreads) return threadsByConv;
  return {
    ...threadsByConv,
    [conversationId]: existingThreads.map((t) =>
      t.id === threadId && createdAt > t.updatedAt ? { ...t, updatedAt: createdAt } : t,
    ),
  };
}

function applyMessageCreatedPayload(state: DaemonState, message: ChatMessageRecord): DaemonState {
  const scopeKey = toScopeKey(message.conversationId, message.threadId);
  const isSuppressedNoReply = message.senderKind === 'partner' && message.content.trim() === 'NO_REPLY';
  let nextTurns = state.activeTurnsByScope;

  const isTurnError = message.meta?.kind === 'turn_error';
  if (message.senderKind === 'partner') {
    const currentTurn = nextTurns[scopeKey]?.[message.senderId];
    if (!currentTurn || currentTurn.turnId === message.turnId || !message.turnId || (isTurnError && currentTurn.status === 'error')) {
      nextTurns = removePartnerTurn(nextTurns, scopeKey, message.senderId);
    }
  } else if (isTurnError) {
    nextTurns = removeMatchingErrorTurns(nextTurns, scopeKey, message.turnId);
  }
  if (isSuppressedNoReply) {
    return nextTurns === state.activeTurnsByScope ? state : { ...state, activeTurnsByScope: nextTurns };
  }

  const nextMessages = mergeConversationMessages(state.messagesByScope[scopeKey] ?? [], [message]);
  const nextMessagesByScope = { ...state.messagesByScope, [scopeKey]: nextMessages };
  if (message.threadId !== null) {
    return {
      ...state,
      messagesByScope: nextMessagesByScope,
      activeTurnsByScope: nextTurns,
      threadsByConv: updateThreadsTimestamp(state.threadsByConv, message.conversationId, message.threadId, message.createdAt),
    };
  }

  const nextConversations = sortConversationsDescending(
    state.conversations.map((conv) =>
      conv.id === message.conversationId && message.createdAt > conv.updatedAt ? { ...conv, updatedAt: message.createdAt } : conv,
    ),
  );
  return { ...state, conversations: nextConversations, messagesByScope: nextMessagesByScope, activeTurnsByScope: nextTurns };
}

function applyPermissionTicketPayload(state: DaemonState, ticket: PermissionTicketRecord): DaemonState {
  const current = state.permissionsByConv[ticket.conversationId] ?? [];
  const filtered = current.filter((item) => item.requestId !== ticket.requestId);
  const nextList = ticket.status === 'pending' ? [...filtered, ticket] : filtered;
  return { ...state, permissionsByConv: { ...state.permissionsByConv, [ticket.conversationId]: nextList } };
}

function applyHandoffUpdatedPayload(state: DaemonState, handoff: TaskHandoffRecord): DaemonState {
  const current = state.handoffsByConv[handoff.conversationId] ?? [];
  const idx = current.findIndex((item) => item.handoffId === handoff.handoffId);
  const nextList = idx >= 0 ? current.map((item, i) => (i === idx ? handoff : item)) : [...current, handoff];
  return { ...state, handoffsByConv: { ...state.handoffsByConv, [handoff.conversationId]: nextList } };
}

function applyRoutineTriggeredPayload(
  state: DaemonState,
  envelope: DaemonStreamEnvelope,
  routineId: string,
  suppressedIdle?: boolean,
): DaemonState {
  if (!state.routines.some((item) => item.id === routineId)) return state;
  const lastStatus = suppressedIdle ? 'suppressed_idle' : 'triggered';
  return {
    ...state,
    routines: state.routines.map((item) =>
      item.id === routineId ? { ...item, lastRunAt: envelope.timestamp, lastStatus } : item,
    ),
  };
}

function omitByKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function omitByScopePrefix<T>(map: Record<ScopeKey, T>, conversationId: string): Record<ScopeKey, T> {
  const prefix = `${conversationId}::`;
  const keys = Object.keys(map);
  if (!keys.some((k) => k.startsWith(prefix))) return map;
  const next: Record<ScopeKey, T> = {};
  for (const k of keys) if (!k.startsWith(prefix)) next[k] = map[k];
  return next;
}

function applyConversationUpsertedPayload(state: DaemonState, conversation: ConversationRecord): DaemonState {
  const rest = state.conversations.filter((c) => c.id !== conversation.id);
  return { ...state, conversations: sortConversationsDescending([conversation, ...rest]) };
}

function clearDeletedConvTransientMaps(state: DaemonState, conversationId: string): Partial<DaemonState> {
  return {
    threadsByConv: omitByKey(state.threadsByConv, conversationId),
    permissionsByConv: omitByKey(state.permissionsByConv, conversationId),
    handoffsByConv: omitByKey(state.handoffsByConv, conversationId),
    managedHarnessesByConv: omitByKey(state.managedHarnessesByConv, conversationId),
    blackboardByConv: omitByKey(state.blackboardByConv, conversationId),
    blackboardLoadingByConv: omitByKey(state.blackboardLoadingByConv, conversationId),
    lastReadSeqByConv: omitByKey(state.lastReadSeqByConv, conversationId),
    messagesByScope: omitByScopePrefix(state.messagesByScope, conversationId),
    hasMoreOlderByScope: omitByScopePrefix(state.hasMoreOlderByScope, conversationId),
    loadingOlderByScope: omitByScopePrefix(state.loadingOlderByScope, conversationId),
    oldestRowIdByScope: omitByScopePrefix(state.oldestRowIdByScope, conversationId),
    activeTurnsByScope: omitByScopePrefix(state.activeTurnsByScope, conversationId),
    draftsByScope: omitByScopePrefix(state.draftsByScope, conversationId),
    replyTargetByScope: omitByScopePrefix(state.replyTargetByScope, conversationId),
    lastDispatchesByScope: omitByScopePrefix(state.lastDispatchesByScope, conversationId),
    queuedItemsByScope: omitByScopePrefix(state.queuedItemsByScope, conversationId),
  };
}

function applyConversationDeletedPayload(state: DaemonState, conversationId: string): DaemonState {
  const isActive = state.activeConversationId === conversationId;
  return {
    ...state,
    conversations: state.conversations.filter((c) => c.id !== conversationId),
    pinnedConversationIds: state.pinnedConversationIds.filter((id) => id !== conversationId),
    openSubagentPanes: state.openSubagentPanes.filter((pane) => pane.conversationId !== conversationId),
    ...(isActive ? { activeConversationId: null, activeThreadId: null } : {}),
    ...clearDeletedConvTransientMaps(state, conversationId),
  };
}

export function applyStreamEnvelope(state: DaemonState, envelope: DaemonStreamEnvelope): DaemonState {
  const nextSeq = Math.max(state.latestSeq, envelope.seq);
  const baseState = nextSeq === state.latestSeq ? state : { ...state, latestSeq: nextSeq };
  const payload = envelope.payload;

  switch (payload.type) {
    case 'turn_event':
      return applyTurnEventPayload(baseState, envelope, payload.daemonSessionId, payload.event);
    case 'message_created':
      return applyMessageCreatedPayload(baseState, payload.message);
    case 'partner_skipped': {
      if (!envelope.conversationId) return baseState;
      const scopeKey = toScopeKey(envelope.conversationId, envelope.threadId ?? null);
      const nextTurns = removePartnerTurn(baseState.activeTurnsByScope, scopeKey, payload.partnerId);
      return nextTurns === baseState.activeTurnsByScope
        ? baseState
        : { ...baseState, activeTurnsByScope: nextTurns };
    }
    case 'permission_ticket':
      return applyPermissionTicketPayload(baseState, payload.ticket);
    case 'handoff_updated':
      return applyHandoffUpdatedPayload(baseState, payload.handoff);
    case 'routine_triggered':
      return applyRoutineTriggeredPayload(baseState, envelope, payload.routineId, payload.suppressedIdle);
    case 'managed_harness_updated':
      return upsertManagedHarnessRun(baseState, payload.run);
    case 'conversation_upserted':
      return applyConversationUpsertedPayload(baseState, payload.conversation);
    case 'conversation_deleted':
      return applyConversationDeletedPayload(baseState, payload.conversationId);
    case 'queue_updated':
      return applyQueueUpdatedEnvelope(baseState, payload);
    case 'messages_rewound':
      return applyMessagesRewoundEnvelope(baseState, payload);
  }
}
