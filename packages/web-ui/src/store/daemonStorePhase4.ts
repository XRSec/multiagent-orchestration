/**
 * Purpose: Phase 4B layout preferences, batch session import, one-shot collaboration creation, and partner soul actions.
 * Context: Keeps daemonStore.ts modular and <= 500 lines while exposing clean typed methods on DaemonStore.
 * Exports/Usage: Import Phase4StoreActions, CreateAndSendInput, and buildPhase4Actions from './daemonStorePhase4.ts'.
 * Prerequisites: ../api/daemonClient.ts, ../api/importNormalizers.ts, ./daemonState.ts, ./daemonSse.ts, ./storage.ts.
 */
import { DaemonApiError } from '../api/daemonClient.ts';
import {
  crossMarkImportedCandidates,
  normalizeExecuteImportResult,
  normalizeImportScanResult,
  toImportCandidateSummary,
} from '../api/importNormalizers.ts';
import type {
  ConversationAgentMode,
  ConversationKind,
  ConversationRecord,
  CreateConversationInput,
  CreateConversationMemberInput,
  EffortLevel,
  ExecuteImportRequest,
  GroupReplyMode,
  HarnessId,
  ImageAttachment,
  ImportCandidateSummary,
  ImportScanResult,
  ImportSessionCandidate,
  MessageDispatchResult,
  PermissionMode,
  SingleExecuteImportResult,
} from '../types/index.ts';
import { deriveCollaborationTitle, sortConversationsDescending } from './daemonState.ts';
import type { StoreRuntime } from './daemonSse.ts';
import {
  clampSidebarWidth,
  clampThreadDrawerWidth,
  writeStoredPartnersCollapsed,
  writeStoredPinnedConversationIds,
  writeStoredSidebarCollapsed,
  writeStoredSidebarWidth,
  writeStoredThreadDrawerWidth,
} from './storage.ts';

export interface CreateAndSendInput {
  content: string;
  members: CreateConversationMemberInput[];
  kind?: ConversationKind;
  replyMode?: GroupReplyMode;
  cwd: string;
  title?: string;
  mentions?: string[];
  requestedSkills?: string[];
  attachments?: readonly ImageAttachment[];
  defaultHarness?: HarnessId;
  harness?: HarnessId;
  agentMode?: ConversationAgentMode;
  modelOverride?: string | null;
  effortLevel?: EffortLevel | null;
  ultracode?: boolean;
  fastMode?: boolean;
  permissionMode?: PermissionMode | null;
  meta?: Record<string, unknown>;
}

export interface Phase4StoreActions {
  openNewCollaborationHome(preferredCwd?: string): void;
  setSidebarCollapsed(collapsed: boolean): void;
  toggleSidebarCollapsed(): void;
  setSidebarWidth(width: number): void;
  setPartnersSectionCollapsed(collapsed: boolean): void;
  setSidebarSearchQuery(query: string): void;
  togglePinConversation(conversationId: string): void;
  setThreadDrawerWidth(width: number): void;
  setImportModalOpen(open: boolean): void;
  refreshImportScan(): Promise<ImportScanResult | null>;
  importSessions(
    candidates: readonly ImportSessionCandidate[],
    options?: { openFirst?: boolean },
  ): Promise<string[]>;
  createAndSend(input: CreateAndSendInput): Promise<ConversationRecord>;
  loadPartnerSoul(partnerId: string): Promise<string>;
  scanImports(): Promise<ImportCandidateSummary[]>;
  importSession(input: ExecuteImportRequest): Promise<SingleExecuteImportResult>;
  refreshConversations(): Promise<ConversationRecord[]>;
}

function createDebouncedSidebarWidthWriter() {
  let timer: ReturnType<typeof setTimeout> | null = null, pending: number | null = null, boundWin: Window | null = null;
  const unbind = (): void => {
    if (!boundWin) return;
    boundWin.removeEventListener?.('pagehide', flush);
    boundWin.removeEventListener?.('beforeunload', flush);
    boundWin = null;
  };
  const flush = (): void => {
    if (timer !== null) { globalThis.clearTimeout(timer); timer = null; }
    if (pending !== null) { writeStoredSidebarWidth(pending); pending = null; }
    unbind();
  };
  const schedule = (width: number): void => {
    if (typeof globalThis.window === 'undefined') { writeStoredSidebarWidth(width); return; }
    pending = width;
    if (timer !== null) globalThis.clearTimeout(timer);
    if (!boundWin) { boundWin = globalThis.window; boundWin.addEventListener?.('pagehide', flush); boundWin.addEventListener?.('beforeunload', flush); }
    timer = globalThis.setTimeout(flush, 150);
  };
  return schedule;
}

function buildSidebarLayoutActions(
  rt: StoreRuntime,
): Pick<
  Phase4StoreActions,
  'openNewCollaborationHome' | 'setSidebarCollapsed' | 'toggleSidebarCollapsed' | 'setSidebarWidth' | 'setPartnersSectionCollapsed'
> {
  const scheduleSidebarWidth = createDebouncedSidebarWidthWriter();
  return {
    openNewCollaborationHome(preferredCwd) {
      const cleanCwd = preferredCwd?.trim();
      rt.setState((prev) => ({
        ...prev,
        activeNav: 'chat',
        activeConversationId: null,
        activeThreadId: null,
        openSubagentPanes: [],
        ...(cleanCwd ? { settings: { ...prev.settings, defaultCwd: cleanCwd } } : {}),
      }));
    },
    setSidebarCollapsed(collapsed) {
      writeStoredSidebarCollapsed(collapsed);
      rt.setState((prev) => (prev.sidebarCollapsed === collapsed ? prev : { ...prev, sidebarCollapsed: collapsed }));
    },
    toggleSidebarCollapsed() {
      const next = !rt.getState().sidebarCollapsed;
      writeStoredSidebarCollapsed(next);
      rt.setState((prev) => ({ ...prev, sidebarCollapsed: next }));
    },
    setSidebarWidth(width) {
      const clamped = clampSidebarWidth(width);
      scheduleSidebarWidth(clamped);
      rt.setState((prev) => (prev.sidebarWidth === clamped ? prev : { ...prev, sidebarWidth: clamped }));
    },
    setPartnersSectionCollapsed(collapsed) {
      writeStoredPartnersCollapsed(collapsed);
      rt.setState((prev) =>
        prev.partnersSectionCollapsed === collapsed ? prev : { ...prev, partnersSectionCollapsed: collapsed },
      );
    },
  };
}

function buildSearchPinAndModalActions(
  rt: StoreRuntime,
): Pick<
  Phase4StoreActions,
  'setSidebarSearchQuery' | 'togglePinConversation' | 'setThreadDrawerWidth' | 'setImportModalOpen'
> {
  return {
    setSidebarSearchQuery(sidebarSearchQuery) {
      rt.setState((prev) => (prev.sidebarSearchQuery === sidebarSearchQuery ? prev : { ...prev, sidebarSearchQuery }));
    },
    togglePinConversation(conversationId) {
      const current = rt.getState().pinnedConversationIds;
      const next = current.includes(conversationId) ? current.filter((id) => id !== conversationId) : [conversationId, ...current];
      writeStoredPinnedConversationIds(next);
      rt.setState((prev) => ({ ...prev, pinnedConversationIds: next }));
    },
    setThreadDrawerWidth(width) {
      const clamped = clampThreadDrawerWidth(width);
      writeStoredThreadDrawerWidth(clamped);
      rt.setState((prev) => (prev.threadDrawerWidth === clamped ? prev : { ...prev, threadDrawerWidth: clamped }));
    },
    setImportModalOpen(importModalOpen) {
      rt.setState((prev) => ({ ...prev, importModalOpen, ...(importModalOpen ? {} : { importError: null }) }));
    },
  };
}

const inFlightImportScans = new WeakMap<StoreRuntime, Promise<ImportScanResult | null>>();

async function runNonFatalImportScan(rt: StoreRuntime): Promise<ImportScanResult | null> {
  const client = rt.getClient();
  rt.setState((prev) => ({ ...prev, importScanning: true, importError: null }));
  try {
    const rawScan = client.scanImportCatalog
      ? await client.scanImportCatalog()
      : await client.scanImports();
    const normalized = normalizeImportScanResult(
      rawScan,
      rt.getState().conversations.filter((c) => !c.trashedAt),
    );
    rt.setState((prev) => ({
      ...prev,
      importScan: crossMarkImportedCandidates(
        normalized,
        prev.conversations.filter((c) => !c.trashedAt),
      ),
      importScanning: false,
      importError: null,
    }));
    return rt.getState().importScan;
  } catch (err) {
    const isMissingRoute = err instanceof DaemonApiError && err.status === 404;
    const msg = isMissingRoute ? null : err instanceof Error ? err.message : String(err);
    rt.setState((prev) => ({ ...prev, importScanning: false, importError: msg }));
    return null;
  }
}

export function executeNonFatalImportScan(rt: StoreRuntime): Promise<ImportScanResult | null> {
  const existing = inFlightImportScans.get(rt);
  if (existing) return existing;
  const promise = runNonFatalImportScan(rt).finally(() => {
    if (inFlightImportScans.get(rt) === promise) {
      inFlightImportScans.delete(rt);
    }
  });
  inFlightImportScans.set(rt, promise);
  return promise;
}

async function runBatchCandidatesImport(
  rt: StoreRuntime,
  candidates: readonly ImportSessionCandidate[],
): Promise<string[]> {
  const client = rt.getClient();
  const refs = candidates.map((c) => ({ key: c.key, source: c.source, externalId: c.externalId }));
  if (client.executeImports) {
    const result = await client.executeImports({
      keys: refs.map((r) => r.key),
      externalIds: refs.map((r) => r.externalId),
      candidates: refs,
    });
    return result.importedConversationIds;
  }
  if (!client.executeImport) {
    throw new Error('Daemon client does not implement executeImports.');
  }
  const ids: string[] = [];
  for (const ref of refs) {
    const validSource =
      ref.source === 'antigravity-cli' || ref.source === 'claude-code' || ref.source === 'claude'
        ? ref.source
        : 'antigravity';
    const single = await client.executeImport({ source: validSource, externalId: ref.externalId });
    const norm = normalizeExecuteImportResult(single, ref);
    for (const id of norm.importedConversationIds) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

interface Phase4ActionDeps {
  selectConversation: (conversationId: string | null) => Promise<void>;
  createConversation: (input: CreateConversationInput) => Promise<ConversationRecord>;
  sendMessage: (input: {
    conversationId: string;
    threadId?: string | null;
    content: string;
    mentions?: string[];
    requestedSkills?: string[];
    attachments?: readonly ImageAttachment[];
  }) => Promise<MessageDispatchResult[]>;
}

function buildImportStoreActions(
  rt: StoreRuntime,
  selectConversation: (conversationId: string | null) => Promise<void>,
): Pick<Phase4StoreActions, 'refreshImportScan' | 'scanImports' | 'importSession' | 'importSessions'> {
  return {
    refreshImportScan: () => rt.refreshImportScan(),
    async scanImports() {
      const scan = await rt.refreshImportScan();
      return scan ? scan.candidates.map(toImportCandidateSummary) : [];
    },
    async importSession(input) {
      const client = rt.getClient();
      const result = await client.executeImport(input);
      const [conversations, partners] = await Promise.all([client.listConversations(), client.listPartners()]);
      const targetId = result.conversation.id;
      const merged = sortConversationsDescending([result.conversation, ...conversations.filter((c) => c.id !== targetId)]);
      rt.setState((prev) => ({
        ...prev,
        partners,
        conversations: merged,
        activeConversationId: targetId,
        activeThreadId: null,
        activeNav: 'chat',
        openSubagentPanes: [],
      }));
      await rt.loadConversationScope(targetId);
      void rt.refreshImportScan();
      return result;
    },
    async importSessions(candidates, options) {
      if (candidates.length === 0) return [];
      rt.setState((prev) => ({ ...prev, importExecuting: true, importError: null }));
      try {
        const importedIds = await runBatchCandidatesImport(rt, candidates);
        const [conversations, partners] = await Promise.all([rt.getClient().listConversations(), rt.getClient().listPartners()]);
        rt.setState((prev) => ({ ...prev, conversations: sortConversationsDescending(conversations), partners, importExecuting: false }));
        await rt.refreshImportScan();
        if (options?.openFirst && importedIds[0]) {
          rt.setState((prev) => ({ ...prev, activeNav: 'chat' }));
          await selectConversation(importedIds[0]);
        }
        return importedIds;
      } catch (err) {
        rt.setState((prev) => ({ ...prev, importExecuting: false, importError: err instanceof Error ? err.message : String(err) }));
        throw err;
      }
    },
  };
}

function toOptionalCreateFields(input: CreateAndSendInput): Partial<CreateConversationInput> {
  return {
    ...(input.defaultHarness ? { defaultHarness: input.defaultHarness } : {}),
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.agentMode ? { agentMode: input.agentMode } : {}),
    ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
    ...(input.effortLevel !== undefined ? { effortLevel: input.effortLevel } : {}),
    ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
    ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    ...(input.meta ? { meta: input.meta } : {}),
  };
}

function toCreateConversationPayload(input: CreateAndSendInput): CreateConversationInput {
  const kind: ConversationKind = input.kind ?? 'group';
  const replyMode: GroupReplyMode = input.replyMode ?? (input.members.length > 1 ? 'lead' : 'all');
  return {
    kind,
    title: deriveCollaborationTitle(input.content, input.title),
    replyMode,
    cwd: input.cwd,
    members: input.members,
    ...toOptionalCreateFields(input),
  };
}

async function fetchPartnerDetailSoul(rt: StoreRuntime, partnerId: string): Promise<string | null> {
  const client = rt.getClient();
  if (!client.getPartnerDetail || partnerId === 'default-agy' || partnerId === 'default-claude') return null;
  try {
    const detail = await client.getPartnerDetail(partnerId);
    const soul = detail.soulMarkdown ?? '';
    rt.setState((prev) => ({
      ...prev,
      partnerDetailsById: { ...prev.partnerDetailsById, [detail.id]: detail },
      partnerSoulCache: { ...prev.partnerSoulCache, [partnerId]: soul },
    }));
    return soul;
  } catch {
    return null;
  }
}

async function resolvePartnerSoulMarkdown(rt: StoreRuntime, partnerId: string): Promise<string> {
  const state = rt.getState();
  const cached = state.partnerSoulCache[partnerId];
  if (typeof cached === 'string' && cached.length > 0) return cached;
  const inlineSoul = state.partners.find((p) => p.partnerId === partnerId)?.soulMarkdown;
  if (typeof inlineSoul === 'string' && inlineSoul.length > 0) {
    rt.setState((prev) => ({ ...prev, partnerSoulCache: { ...prev.partnerSoulCache, [partnerId]: inlineSoul } }));
    return inlineSoul;
  }
  const detailSoul = await fetchPartnerDetailSoul(rt, partnerId);
  if (detailSoul !== null) return detailSoul;
  try {
    const content = (await rt.getClient().getPartnerSoul?.(partnerId))?.content ?? '';
    rt.setState((prev) => ({ ...prev, partnerSoulCache: { ...prev.partnerSoulCache, [partnerId]: content } }));
    return content;
  } catch {
    return '';
  }
}

function buildCollabAndSoulActions(
  rt: StoreRuntime,
  deps: Phase4ActionDeps,
): Pick<Phase4StoreActions, 'refreshConversations' | 'createAndSend' | 'loadPartnerSoul'> {
  return {
    async refreshConversations() {
      const sorted = sortConversationsDescending(await rt.getClient().listConversations());
      const activeConvs = sorted.filter((c) => !c.trashedAt);
      rt.setState((prev) => ({
        ...prev,
        conversations: sorted,
        importScan: prev.importScan ? crossMarkImportedCandidates(prev.importScan, activeConvs) : null,
      }));
      return sorted;
    },
    async createAndSend(input) {
      const created = await deps.createConversation(toCreateConversationPayload(input));
      await deps.sendMessage({
        conversationId: created.id,
        threadId: null,
        content: input.content,
        mentions: input.mentions,
        ...(input.requestedSkills && input.requestedSkills.length > 0 ? { requestedSkills: input.requestedSkills } : {}),
        ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      });
      return rt.getState().conversations.find((c) => c.id === created.id) ?? created;
    },
    loadPartnerSoul: (partnerId) => resolvePartnerSoulMarkdown(rt, partnerId),
  };
}

export function buildPhase4Actions(rt: StoreRuntime, deps: Phase4ActionDeps): Phase4StoreActions {
  return {
    ...buildSidebarLayoutActions(rt),
    ...buildSearchPinAndModalActions(rt),
    ...buildImportStoreActions(rt, deps.selectConversation),
    ...buildCollabAndSoulActions(rt, deps),
  };
}
