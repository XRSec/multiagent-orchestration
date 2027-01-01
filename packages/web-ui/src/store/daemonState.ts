/**
 * Purpose: Pure, DOM-free state model and stream reducer helpers for @multiagent/web-ui.
 * Context: Enables deterministic unit testing in node --test and clean immutable updates in daemonStore.
 * Exports/Usage: Export DaemonState, createInitialDaemonState, applyPendingPermissionsSnapshot, applyStreamEnvelope, and mergeConversationMessages.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../types/index.ts, and ./storage.ts.
 */
import { compareLocaleText } from '../i18n/index.ts';
import {
  createEmptyCapabilitiesSnapshot, createDefaultEnginesStatus, createDefaultModelsCatalog, createDefaultWorkbenchSettings, toScopeKey,
  type ActivePartnerTurn, type AgyPoolStrategy, type AntigravityAccountSummary, type AntigravityHeadlessLoginStatus, type BlackboardSnapshot, type CapabilitiesSnapshot, type ChatMessageRecord,
  type ClaudeLocalProviderSummary, type ClaudeProviderProfile, type ConnectionStatus, type ConversationQueueItem, type ConversationRecord,
  type DaemonAgyApiProvidersState, type DaemonHealthSnapshot, type DaemonStreamEnvelope, type DaemonStreamPayload, type DiscoveredSkillSummary, type EnginesStatusSnapshot, type GroupWakeRecord, type ImportScanResult,
  type ManagedHarnessRunRecord, type MessageDispatchResult, type MessagesRewoundStreamPayload, type ModelsCatalogSnapshot, type NormalizedTurnEvent,
  type PartnerDetailRecord, type PermissionTicketRecord, type RegisteredPartnerRecord, type ReplyQuoteTarget,
  type RoutineRecord, type ScopeKey, type SettingsTabId, type SmartRouteRecord, type SubagentPaneEntry,
  type TaskHandoffRecord, type ThemeMode, type TopicThreadRecord, type WorkbenchNavTab, type WorkbenchSettings,
} from '../types/index.ts';
import { upsertManagedHarnessRun } from './managedHarnessState.ts';
import { applyMessagesRewoundEnvelope, applyQueueUpdatedEnvelope } from './daemonStateHistory.ts';
import { applyGroupWakeUpdated, clearConversationGroupWakes } from './groupWakeState.ts';
import { evictInactiveScopeMemory, removeConvScopesFromLru } from './scopeMemoryLru.ts';
import { createTurnRecord, reconcileActiveTurnSegments, reduceTurnEvent } from './turnSegments.ts';
import { advanceTurnLastEventSeq, isTurnAlreadyPersistedInScope, shouldSkipTurnEventBySeq } from './turnEventSeqGuard.ts';
import { applyWorkflowUpdatedToState, createInitialWorkflowSlice, type WorkflowStoreSlice } from './workflowState.ts';
import { recordResolvedAskTicketFromRecord } from '../features/chat/resolvedAskRegistry.ts';
import {
  SIDEBAR_WIDTH_DEFAULT, SUBAGENT_PANE_WIDTH_DEFAULT, THREAD_DRAWER_WIDTH_DEFAULT,
  clampSidebarWidth, clampSubagentPaneWidth, clampThreadDrawerWidth,
} from './storage.ts';

export interface DaemonState extends DaemonAgyApiProvidersState, WorkflowStoreSlice {
  daemonBaseUrl: string; connectionStatus: ConnectionStatus; lastError: string | null;
  health: DaemonHealthSnapshot | null; latestSeq: number; theme: ThemeMode; activeNav: WorkbenchNavTab;
  activeConversationId: string | null; activeThreadId: string | null;
  partners: RegisteredPartnerRecord[]; conversations: ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  scopeLruOrder: ScopeKey[];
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
  groupWakesByScope: Record<ScopeKey, GroupWakeRecord[]>;
  sidebarCollapsed: boolean; sidebarWidth: number; partnersSectionCollapsed: boolean;
  sidebarSearchQuery: string; pinnedConversationIds: string[];
  threadDrawerWidth: number; openSubagentPanes: SubagentPaneEntry[]; subagentPaneWidth: number;
  importModalOpen: boolean; importScan: ImportScanResult | null; importScanning: boolean;
  importExecuting: boolean; importError: string | null;
  partnerSoulCache: Record<string, string>; settings: WorkbenchSettings; settingsSaving: boolean;
  activeSettingsTab: SettingsTabId; partnerDetailsById: Record<string, PartnerDetailRecord>;
  enginesStatus: EnginesStatusSnapshot; enginesLoading: boolean;
  agyAccounts: AntigravityAccountSummary[]; agyPoolStrategy: AgyPoolStrategy; agyAccountsLoading: boolean; agyRefreshingAccountIds: string[]; agyBrowserLoginRunning: boolean; agyBrowserLoginError: string | null; agyHeadlessLogin: AntigravityHeadlessLoginStatus | null;
  modelsCatalog: ModelsCatalogSnapshot; modelsLoading: boolean; smartRoutes: SmartRouteRecord[];
  claudeLocalProviders: ClaudeLocalProviderSummary[]; claudeProviders: ClaudeProviderProfile[];
  activeClaudeProviderId: string | null; claudeProvidersLoading: boolean;
  capabilities: CapabilitiesSnapshot; capabilitiesLoading: boolean; discoveredSkills: DiscoveredSkillSummary[];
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
    agyAccounts: [], agyPoolStrategy: 'least-busy' as AgyPoolStrategy, agyAccountsLoading: false, agyRefreshingAccountIds: [], agyBrowserLoginRunning: false, agyBrowserLoginError: null, agyHeadlessLogin: null,
    agyApiProviders: [], agyApiProvidersLoading: false,
    modelsCatalog: createDefaultModelsCatalog(), modelsLoading: false,
    smartRoutes: [], claudeLocalProviders: [], claudeProviders: [], activeClaudeProviderId: null, claudeProvidersLoading: false,
    capabilities: createEmptyCapabilitiesSnapshot(), capabilitiesLoading: false, discoveredSkills: [],
    blackboardByConv: {}, blackboardLoadingByConv: {},
    ...createInitialWorkflowSlice(),
  };
}

export function createInitialDaemonState(options?: InitialDaemonStateOptions): DaemonState {
  return {
    daemonBaseUrl: options?.daemonBaseUrl ?? '', connectionStatus: 'offline', lastError: null, health: null, latestSeq: 0,
    theme: options?.theme ?? 'light', activeNav: 'chat', activeConversationId: null, activeThreadId: null,
    partners: [], conversations: [], threadsByConv: {}, messagesByScope: {}, scopeLruOrder: [],
    hasMoreOlderByScope: {}, loadingOlderByScope: {}, oldestRowIdByScope: {}, activeTurnsByScope: {},
    permissionsByConv: {}, handoffsByConv: {}, managedHarnessesByConv: {}, routines: [],
    draftsByScope: {}, replyTargetByScope: {}, lastReadSeqByConv: options?.lastReadSeqByConv ?? {}, lastDispatchesByScope: {}, queuedItemsByScope: {}, groupWakesByScope: {},
    ...buildInitialLayoutSlice(options),
    ...buildInitialConfigSlice(options),
  };
}

export function deriveCollaborationTitle(content: string, explicitTitle?: string): string {
  const custom = explicitTitle?.trim();
  if (custom) return custom.slice(0, 200);
  const firstLine = content.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, '').trim()).find((line) => line.length > 0) ?? '';
  if (!firstLine) return 'New Collaboration';
  return firstLine.length <= 48 ? firstLine : `${firstLine.slice(0, 47).trimEnd()}…`;
}

function compareTimestampsDesc(a: string, b: string): number {
  const ta = Date.parse(a), tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? tb - ta : compareLocaleText(b, a);
}

export const sortConversationsDescending = (list: readonly ConversationRecord[]): ConversationRecord[] =>
  [...list].sort((a, b) => compareTimestampsDesc(a.updatedAt, b.updatedAt));

const sortMessagesAscending = (list: readonly ChatMessageRecord[]): ChatMessageRecord[] =>
  [...list].sort((a, b) => (a.rowId !== b.rowId ? a.rowId - b.rowId : a.streamSeq - b.streamSeq));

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

function collectKeptErrorTurns(
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
): Record<ScopeKey, Record<string, ActivePartnerTurn>> {
  const nextByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {};
  for (const [scopeKey, byPartner] of Object.entries(activeTurnsByScope)) {
    const keptErrors: Record<string, ActivePartnerTurn> = {};
    for (const [pid, turn] of Object.entries(byPartner)) {
      if (turn.status === 'error') keptErrors[pid] = turn;
    }
    if (Object.keys(keptErrors).length > 0) nextByScope[scopeKey] = keptErrors;
  }
  return nextByScope;
}

export function applyActiveTurnsSnapshot(
  state: DaemonState,
  turns: readonly ActivePartnerTurn[],
): DaemonState {
  const nextByScope = collectKeptErrorTurns(state.activeTurnsByScope);
  for (const turn of turns) {
    if (!turn || !turn.conversationId || !turn.partnerId) continue;
    const scopeKey = toScopeKey(turn.conversationId, turn.threadId ?? null);
    if (isTurnAlreadyPersistedInScope(state.messagesByScope[scopeKey], turn.turnId)) continue;
    const existing = state.activeTurnsByScope[scopeKey]?.[turn.partnerId];
    const scopeMap = nextByScope[scopeKey] ?? {};
    scopeMap[turn.partnerId] = reconcileActiveTurnSegments(turn, existing);
    nextByScope[scopeKey] = scopeMap;
  }
  return { ...state, activeTurnsByScope: nextByScope };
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
  const existing = currentScope[event.partnerId];
  if (shouldSkipTurnEventBySeq(existing, event.turnId, envelope.seq)) return state;
  if (event.kind === 'turn_started') {
    const fresh = advanceTurnLastEventSeq(createTurnRecord(envelope.conversationId, threadId, daemonSessionId, event), undefined, envelope.seq);
    return { ...state, activeTurnsByScope: { ...state.activeTurnsByScope, [scopeKey]: { ...currentScope, [event.partnerId]: fresh } } };
  }
  const baseTurn = existing && existing.turnId === event.turnId ? existing : createTurnRecord(envelope.conversationId, threadId, daemonSessionId, event);
  const nextTurn = advanceTurnLastEventSeq(reduceTurnEvent(baseTurn, event), baseTurn.lastEventSeq, envelope.seq);
  if (shouldClearTurnOnEvent(state, scopeKey, event, nextTurn)) {
    return { ...state, activeTurnsByScope: removePartnerTurn(state.activeTurnsByScope, scopeKey, event.partnerId) };
  }
  return { ...state, activeTurnsByScope: { ...state.activeTurnsByScope, [scopeKey]: { ...currentScope, [event.partnerId]: nextTurn } } };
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

function reconcileTurnsOnMessageCreated(
  turnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
  scopeKey: ScopeKey,
  message: ChatMessageRecord,
): Record<ScopeKey, Record<string, ActivePartnerTurn>> {
  const isTurnError = message.meta?.kind === 'turn_error';
  if (message.senderKind !== 'partner') {
    return isTurnError ? removeMatchingErrorTurns(turnsByScope, scopeKey, message.turnId) : turnsByScope;
  }
  const currentTurn = turnsByScope[scopeKey]?.[message.senderId];
  const shouldClear = !currentTurn || currentTurn.turnId === message.turnId || !message.turnId || (isTurnError && currentTurn.status === 'error');
  return shouldClear ? removePartnerTurn(turnsByScope, scopeKey, message.senderId) : turnsByScope;
}

function advanceConversationUpdatedAt(
  conversations: ConversationRecord[],
  conversationId: string,
  createdAt: string,
): ConversationRecord[] {
  const idx = conversations.findIndex((c) => c.id === conversationId);
  if (idx < 0 || createdAt <= conversations[idx].updatedAt) return conversations;
  const updated = { ...conversations[idx], updatedAt: createdAt };
  if (idx === 0 || compareTimestampsDesc(updated.updatedAt, conversations[idx - 1].updatedAt) >= 0) {
    const next = conversations.slice();
    next[idx] = updated;
    return next;
  }
  return sortConversationsDescending(conversations.map((c, i) => (i === idx ? updated : c)));
}

function applyMessageCreatedPayload(state: DaemonState, message: ChatMessageRecord): DaemonState {
  const scopeKey = toScopeKey(message.conversationId, message.threadId);
  const nextTurns = reconcileTurnsOnMessageCreated(state.activeTurnsByScope, scopeKey, message);
  if (message.senderKind === 'partner' && message.content.trim() === 'NO_REPLY') {
    return nextTurns === state.activeTurnsByScope ? state : { ...state, activeTurnsByScope: nextTurns };
  }

  const nextMessages = mergeConversationMessages(state.messagesByScope[scopeKey] ?? [], [message]);
  const nextMessagesByScope = { ...state.messagesByScope, [scopeKey]: nextMessages };
  if (message.threadId !== null) {
    return evictInactiveScopeMemory({
      ...state,
      messagesByScope: nextMessagesByScope,
      activeTurnsByScope: nextTurns,
      threadsByConv: updateThreadsTimestamp(state.threadsByConv, message.conversationId, message.threadId, message.createdAt),
    }, scopeKey);
  }

  const nextConversations = advanceConversationUpdatedAt(state.conversations, message.conversationId, message.createdAt);
  return evictInactiveScopeMemory(
    { ...state, conversations: nextConversations, messagesByScope: nextMessagesByScope, activeTurnsByScope: nextTurns },
    scopeKey,
  );
}

function applyPermissionTicketPayload(state: DaemonState, ticket: PermissionTicketRecord): DaemonState {
  if (ticket.status !== 'pending') recordResolvedAskTicketFromRecord(ticket);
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

function clearTrashedConvTransientState(state: DaemonState, conversationId: string): Partial<DaemonState> {
  const nextPanes = state.openSubagentPanes.some((pane) => pane.conversationId === conversationId)
    ? state.openSubagentPanes.filter((pane) => pane.conversationId !== conversationId)
    : state.openSubagentPanes;
  return {
    managedHarnessesByConv: omitByKey(state.managedHarnessesByConv, conversationId),
    openSubagentPanes: nextPanes,
    permissionsByConv: omitByKey(state.permissionsByConv, conversationId),
    activeTurnsByScope: omitByScopePrefix(state.activeTurnsByScope, conversationId),
    queuedItemsByScope: omitByScopePrefix(state.queuedItemsByScope, conversationId),
    groupWakesByScope: clearConversationGroupWakes(state.groupWakesByScope, conversationId),
  };
}

function applyConversationUpsertedPayload(state: DaemonState, conversation: ConversationRecord): DaemonState {
  const rest = state.conversations.filter((c) => c.id !== conversation.id);
  const next: DaemonState = { ...state, conversations: sortConversationsDescending([conversation, ...rest]) };
  return conversation.trashedAt != null ? { ...next, ...clearTrashedConvTransientState(next, conversation.id) } : next;
}

function clearDeletedConvTransientMaps(state: DaemonState, conversationId: string): Partial<DaemonState> {
  return {
    ...clearTrashedConvTransientState(state, conversationId),
    threadsByConv: omitByKey(state.threadsByConv, conversationId), handoffsByConv: omitByKey(state.handoffsByConv, conversationId),
    blackboardByConv: omitByKey(state.blackboardByConv, conversationId), blackboardLoadingByConv: omitByKey(state.blackboardLoadingByConv, conversationId),
    workflowByConv: omitByKey(state.workflowByConv, conversationId), workflowBusyByConv: omitByKey(state.workflowBusyByConv, conversationId),
    lastReadSeqByConv: omitByKey(state.lastReadSeqByConv, conversationId), messagesByScope: omitByScopePrefix(state.messagesByScope, conversationId),
    hasMoreOlderByScope: omitByScopePrefix(state.hasMoreOlderByScope, conversationId), loadingOlderByScope: omitByScopePrefix(state.loadingOlderByScope, conversationId),
    oldestRowIdByScope: omitByScopePrefix(state.oldestRowIdByScope, conversationId), draftsByScope: omitByScopePrefix(state.draftsByScope, conversationId),
    replyTargetByScope: omitByScopePrefix(state.replyTargetByScope, conversationId), lastDispatchesByScope: omitByScopePrefix(state.lastDispatchesByScope, conversationId),
    scopeLruOrder: removeConvScopesFromLru(state.scopeLruOrder, conversationId),
  };
}

function applyConversationDeletedPayload(state: DaemonState, conversationId: string): DaemonState {
  const isActive = state.activeConversationId === conversationId;
  return {
    ...state,
    conversations: state.conversations.filter((c) => c.id !== conversationId),
    pinnedConversationIds: state.pinnedConversationIds.filter((id) => id !== conversationId),
    ...(isActive ? { activeConversationId: null, activeThreadId: null } : {}),
    ...clearDeletedConvTransientMaps(state, conversationId),
  };
}

function applyPartnerSkippedPayload(
  state: DaemonState,
  envelope: DaemonStreamEnvelope,
  partnerId: string,
): DaemonState {
  if (!envelope.conversationId) return state;
  const scopeKey = toScopeKey(envelope.conversationId, envelope.threadId ?? null);
  const nextTurns = removePartnerTurn(state.activeTurnsByScope, scopeKey, partnerId);
  return nextTurns === state.activeTurnsByScope ? state : { ...state, activeTurnsByScope: nextTurns };
}

function applyMessagesRewoundPayload(state: DaemonState, payload: MessagesRewoundStreamPayload): DaemonState {
  const scopeKey = toScopeKey(payload.conversationId, payload.threadId ?? null);
  const existing = state.messagesByScope[scopeKey];
  const isQueuedCancelOnly = Boolean(
    existing &&
    payload.removedMessageIds.length > 0 &&
    payload.removedMessageIds.every((id) => existing.find((m) => m.id === id)?.meta?.queuedPending === true),
  );
  const next = applyMessagesRewoundEnvelope(state, payload);
  return isQueuedCancelOnly && state.activeTurnsByScope[scopeKey]
    ? { ...next, activeTurnsByScope: { ...next.activeTurnsByScope, [scopeKey]: state.activeTurnsByScope[scopeKey] } }
    : next;
}

type StreamPayloadType = DaemonStreamPayload['type'];
type StreamEnvelopeHandler<K extends StreamPayloadType> = (
  state: DaemonState,
  envelope: DaemonStreamEnvelope,
  payload: Extract<DaemonStreamPayload, { type: K }>,
) => DaemonState;
type StreamEnvelopeHandlerMap = {
  [K in StreamPayloadType]: StreamEnvelopeHandler<K>;
};

const STREAM_ENVELOPE_HANDLERS: StreamEnvelopeHandlerMap = {
  turn_event: (s, env, p) => applyTurnEventPayload(s, env, p.daemonSessionId, p.event),
  message_created: (s, _env, p) => applyMessageCreatedPayload(s, p.message),
  partner_skipped: (s, env, p) => applyPartnerSkippedPayload(s, env, p.partnerId),
  permission_ticket: (s, _env, p) => applyPermissionTicketPayload(s, p.ticket),
  handoff_updated: (s, _env, p) => applyHandoffUpdatedPayload(s, p.handoff),
  routine_triggered: (s, env, p) => applyRoutineTriggeredPayload(s, env, p.routineId, p.suppressedIdle),
  managed_harness_updated: (s, _env, p) => {
    const parent = s.conversations.find((c) => c.id === p.run.parentConversationId);
    return parent && parent.trashedAt != null ? s : upsertManagedHarnessRun(s, p.run);
  },
  conversation_upserted: (s, _env, p) => applyConversationUpsertedPayload(s, p.conversation),
  conversation_deleted: (s, _env, p) => applyConversationDeletedPayload(s, p.conversationId),
  queue_updated: (s, _env, p) => applyQueueUpdatedEnvelope(s, p),
  messages_rewound: (s, _env, p) => applyMessagesRewoundPayload(s, p),
  workflow_updated: (s, _env, p) => applyWorkflowUpdatedToState(s, p.conversationId, p.workflow),
  group_wake_updated: (s, _env, p) => ({ ...s, groupWakesByScope: applyGroupWakeUpdated(s.groupWakesByScope, p) }),
  notification: (s) => s,
};

export function applyStreamEnvelope(state: DaemonState, envelope: DaemonStreamEnvelope): DaemonState {
  const nextSeq = Math.max(state.latestSeq, envelope.seq);
  const baseState = nextSeq === state.latestSeq ? state : { ...state, latestSeq: nextSeq };
  const payload = envelope.payload;
  const handler = STREAM_ENVELOPE_HANDLERS[payload.type] as StreamEnvelopeHandler<typeof payload.type> | undefined;
  return handler ? handler(baseState, envelope, payload) : baseState;
}
