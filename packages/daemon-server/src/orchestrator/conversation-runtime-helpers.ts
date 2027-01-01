/**
 * Purpose: Pure helper utilities for conversation dual-mode member resolution and runtime config merging.
 * Context: Keeps ConversationCoordinator compact while handling Main Agent defaults and PATCH runtime config updates.
 * Exports/Usage: Export buildInitialRuntimeConfig, mergeConversationRuntimeConfig, resolveInitialMemberInputs, ensureBuiltInPartnerRecord.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../contracts.ts.
 */
import { createDefaultBuiltInArtifact, createPartnerBridgeRuntime, DaemonSessionSupervisor, PartnerOrchestrationHub, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { EffortLevel, HarnessAdapter, HarnessId, McpServerSpec, PermissionPolicy, PermissionResponseInput, SessionLeasePolicy, SessionPermissionMode, SessionRuntimeConfigPatch, WakeKind } from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../blackboard/index.ts';
import type { CapabilityRegistryService } from '../capabilities/index.ts';
import { dt } from '../i18n/index.ts';
import type { CatalogModelEntry, ConversationMemberRecord, ConversationRecord, ConversationRuntimeConfig, CreateConversationInputSchema, MessageDispatchResult, PermissionTicketRecord, RegisteredPartnerRecord, SmartRouteRecord, TaskHandoffStatus, UpdateConversationRuntimeConfigInput } from '../contracts.ts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveAvailableHarnessOrThrow, type ClaudeAvailabilityCheckable } from '../engines/claude-availability-guard.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { inferHarnessFromPartnerAlias, resolveHarnessForModel, resolveModelOrRouteSelection } from '../engines/model-harness-router.ts';
import type { SmartRouteSourceAvailabilityCheck, SmartRouteSourceMetricsResolver } from '../engines/smart-route-resolver.ts';
import type { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import { assertSmartRouteHasAvailableSource, resolveEffectiveRoutingModel, resolveStartupSmartRouteHarness } from './default-startup-route-helper.ts';
import { extractMemberPartnerMentions, extractPartnerMentions, resolveEffectivePostMessageMentions, stripCodeFromMarkdown, type MentionablePartner } from './mention-parser.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { ChatMessageAppender, PooledScopeSession, StreamEmitter } from './scope-turn-handler.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';
import {
  attachAskAnswerFieldsToTicket, finalizeAskAnswerRecord, isAskQuestionTicket,
  recordPendingAskAnswer, rollbackPendingAskAnswer,
} from './ask-answer-meta.ts';

export { extractMemberPartnerMentions, extractPartnerMentions, inferHarnessFromPartnerAlias, resolveAvailableHarnessOrThrow, resolveEffectivePostMessageMentions, resolveHarnessForModel, resolveModelOrRouteSelection, stripCodeFromMarkdown, type MentionablePartner };

type ParsedCreateConversation = ReturnType<typeof CreateConversationInputSchema.parse>;

const THREAD_SNIPPET_MAX_CHARS = 160;

export function formatThreadSnippet(content: string): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  return collapsed.length <= THREAD_SNIPPET_MAX_CHARS ? collapsed : `${collapsed.slice(0, THREAD_SNIPPET_MAX_CHARS - 3)}...`;
}

export function resolveInitialMemberInputs(
  parsed: ParsedCreateConversation,
  fallbackHarness: HarnessId,
  routedHarness?: HarnessId,
): Array<{ partnerId: string; harness?: HarnessId; role: 'lead' | 'specialist' }> {
  const preferredHarness = routedHarness ?? parsed.harness ?? parsed.defaultHarness;
  if (parsed.members.length > 0) {
    return parsed.members.map((m) => {
      const harness = routedHarness ?? m.harness ?? preferredHarness ?? inferHarnessFromPartnerAlias(m.partnerId);
      return {
        ...m,
        partnerId: canonicalizePartnerId(m.partnerId),
        ...(harness ? { harness } : {}),
      };
    });
  }
  if (parsed.partnerIds && parsed.partnerIds.length > 0) {
    return parsed.partnerIds.map((partnerId, idx) => {
      const harness = routedHarness ?? preferredHarness ?? inferHarnessFromPartnerAlias(partnerId);
      return {
        partnerId: canonicalizePartnerId(partnerId),
        ...(harness ? { harness } : {}),
        role: idx === 0 ? 'lead' : 'specialist',
      };
    });
  }
  return [{ partnerId: 'default', harness: preferredHarness ?? fallbackHarness, role: 'lead' }];
}

export function ensureBuiltInPartnerRecord(
  store: DaemonSqliteStore,
  partnerId: string,
  preferredHarness?: HarnessId,
): RegisteredPartnerRecord {
  const canonicalId = canonicalizePartnerId(partnerId);
  const harness: HarnessId = preferredHarness ?? (partnerId === 'default-claude' ? 'claude-code' : 'agy');
  const artifact = createDefaultBuiltInArtifact({ partnerId: canonicalId, harness, useDefaultAgent: true });
  return store.upsertPartner({
    partnerId: canonicalId,
    name: 'MBot',
    description: dt('orchestrator.defaultPartnerDescription'),
    defaultHarness: harness,
    modelTier: 'inherit',
    mainAgent: true,
    subagent: false,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256,
    updatedAt: new Date().toISOString(),
  });
}

function definedRuntimeFields<T extends object>(fields: T): { [K in keyof T]?: NonNullable<T[K]> } {
  const present = Object.entries(fields).filter(([, value]) => value != null);
  return Object.fromEntries(present) as { [K in keyof T]?: NonNullable<T[K]> };
}

export function buildInitialRuntimeConfig(
  parsed: ParsedCreateConversation,
  now: string,
  overrides?: { harness?: HarnessId; permissionMode?: SessionPermissionMode },
): ConversationRuntimeConfig | undefined {
  const modelOverride = parsed.modelOverride?.trim() || undefined;
  const harness = overrides?.harness ?? parsed.harness ?? parsed.defaultHarness;
  const permissionMode = parsed.permissionMode ?? overrides?.permissionMode;
  const fields = [parsed.agentMode, harness, modelOverride, parsed.effortLevel, parsed.ultracode, parsed.fastMode, permissionMode];
  if (fields.every(value => value == null)) return undefined;
  return {
    ...definedRuntimeFields({ agentMode: parsed.agentMode, harness, modelOverride,
      effortLevel: parsed.effortLevel, ultracode: parsed.ultracode, fastMode: parsed.fastMode, permissionMode }),
    updatedAt: now,
  };
}

export function resolveConversationTaskPermissionFallback(
  parsedPermissionMode: SessionPermissionMode | null | undefined,
  members: readonly ConversationMemberRecord[],
  store: DaemonSqliteStore,
  settingsStore?: WorkbenchSettingsStore,
): SessionPermissionMode | undefined {
  if (parsedPermissionMode != null || !settingsStore) return undefined;
  const leadMember = members[0];
  const leadPartner = leadMember ? store.getPartner(leadMember.partnerId) : undefined;
  const hasCustomOverride = Boolean(leadPartner && leadPartner.partnerId !== 'default' && leadPartner.defaultPermissionMode);
  return hasCustomOverride ? undefined : settingsStore.getSettings().defaultTaskPermissionMode;
}

interface RuntimeUpdateOptions {
  existing: ConversationRecord;
  prev: ConversationRuntimeConfig;
  patch: UpdateConversationRuntimeConfigInput;
  leadPartner?: RegisteredPartnerRecord;
  catalogModels: readonly CatalogModelEntry[];
  fallbackHarness: HarnessId;
  smartRoutes?: readonly SmartRouteRecord[];
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  defaultStartupModel?: string | null;
  getSourceMetrics?: SmartRouteSourceMetricsResolver;
}

function resolveUpdateHarness(opts: RuntimeUpdateOptions, mergedBase: ConversationRuntimeConfig) {
  const currentHarness = opts.prev.harness ?? opts.existing.members[0]?.harness ?? opts.fallbackHarness;
  const fallbackDefault =
    opts.patch.modelOverride !== undefined && !mergedBase.modelOverride
      ? resolveEffectiveRoutingModel({ partnerDefaultModel: opts.leadPartner?.defaultModel, defaultStartupModel: opts.defaultStartupModel })
      : undefined;
  const routingModel = mergedBase.modelOverride ?? (opts.patch.modelOverride === null ? fallbackDefault : undefined);
  const targetHarness = routingModel
    ? resolveHarnessForModel(routingModel, opts.patch.harness, opts.catalogModels, currentHarness, opts.smartRoutes, opts.isSourceAvailable, opts.getSourceMetrics)
    : opts.patch.harness;
  return { targetHarness, fallbackDefault };
}

function resolveSessionPatch(opts: RuntimeUpdateOptions, merged: ConversationRuntimeConfig, effectiveModel?: string): SessionRuntimeConfigPatch {
  const routeSelection = effectiveModel
    ? resolveModelOrRouteSelection(effectiveModel, opts.smartRoutes ?? [], undefined, { isSourceAvailable: opts.isSourceAvailable, getSourceMetrics: opts.getSourceMetrics })
    : null;
  const sessionModel = routeSelection?.routeId ? routeSelection.modelId : effectiveModel;
  const effectiveEffort =
    merged.effortLevel ??
    routeSelection?.effortLevel ??
    (opts.patch.effortLevel !== undefined ? opts.leadPartner?.defaultEffort : undefined);
  return definedRuntimeFields({ model: sessionModel, effortLevel: effectiveEffort,
    ultracode: merged.ultracode, fastMode: merged.fastMode, permissionMode: opts.patch.permissionMode });
}

export function resolveRuntimeUpdatePlan(opts: RuntimeUpdateOptions) {
  const mergedBase = mergeConversationRuntimeConfig(opts.prev, opts.patch);
  const { targetHarness, fallbackDefault } = resolveUpdateHarness(opts, mergedBase);
  const merged: ConversationRuntimeConfig = targetHarness ? { ...mergedBase, harness: targetHarness } : mergedBase;
  const effectiveModel = merged.modelOverride ?? fallbackDefault;
  const sessionPatch = resolveSessionPatch(opts, merged, effectiveModel);
  const agentModeChanged = opts.patch.agentMode !== undefined && opts.patch.agentMode !== opts.prev.agentMode;
  return { merged, targetHarness, sessionPatch, agentModeChanged };
}

export function resolveEffectiveRouteConvConfig(
  convConfig: ConversationRuntimeConfig | undefined,
  routeEffortLevel?: EffortLevel,
): ConversationRuntimeConfig | undefined {
  if (!routeEffortLevel || convConfig?.effortLevel !== undefined) return convConfig;
  return { ...(convConfig ?? { updatedAt: new Date().toISOString() }), effortLevel: routeEffortLevel };
}

export function resolveCreateConversationHarness(
  parsed: ParsedCreateConversation,
  catalogModels: readonly CatalogModelEntry[] | undefined,
  fallbackHarness: HarnessId,
  smartRoutes?: readonly SmartRouteRecord[],
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  defaultStartupModel?: string | null,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): HarnessId | undefined {
  const explicitHarness = parsed.harness ?? parsed.defaultHarness;
  if (!(parsed.modelOverride?.trim() || defaultStartupModel?.trim())) return explicitHarness;
  return resolveStartupSmartRouteHarness({
    requestedModel: parsed.modelOverride, explicitHarness, catalogModels, fallbackHarness,
    smartRoutes: smartRoutes ?? [], isSourceAvailable, getSourceMetrics, defaultStartupModel,
  });
}

export function buildPostMessageRuntimePatch(parsed: {
  harness?: HarnessId;
  modelOverride?: string | null;
  effortLevel?: UpdateConversationRuntimeConfigInput['effortLevel'];
  ultracode?: boolean;
  fastMode?: boolean;
  permissionMode?: SessionPermissionMode | null;
}): UpdateConversationRuntimeConfigInput {
  return {
    ...(parsed.harness !== undefined ? { harness: parsed.harness } : {}),
    ...(parsed.modelOverride !== undefined ? { modelOverride: parsed.modelOverride } : {}),
    ...(parsed.effortLevel !== undefined ? { effortLevel: parsed.effortLevel } : {}),
    ...(parsed.ultracode !== undefined ? { ultracode: parsed.ultracode } : {}),
    ...(parsed.fastMode !== undefined ? { fastMode: parsed.fastMode } : {}),
    ...(parsed.permissionMode !== undefined ? { permissionMode: parsed.permissionMode } : {}),
  };
}

export function resolveEffectiveMemberHarness(opts: {
  convConfig?: ConversationRuntimeConfig;
  partner?: RegisteredPartnerRecord;
  member: ConversationMemberRecord;
  hasExplicitMemberHarness: boolean;
  catalogModels?: readonly CatalogModelEntry[];
  smartRoutes?: readonly SmartRouteRecord[];
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  getSourceMetrics?: SmartRouteSourceMetricsResolver;
  engineService?: ClaudeAvailabilityCheckable;
  fallbackHarness?: HarnessId;
  enforceClaudeAvailability?: boolean;
  defaultStartupModel?: string | null;
}): HarnessId {
  const baseHarness =
    opts.convConfig?.harness ??
    (opts.hasExplicitMemberHarness ? opts.member.harness : undefined) ??
    opts.partner?.defaultHarness ??
    opts.member.harness;
  const routingModel = resolveEffectiveRoutingModel({
    convModelOverride: opts.convConfig?.modelOverride,
    partnerDefaultModel: opts.partner?.defaultModel,
    defaultStartupModel: opts.defaultStartupModel,
  });
  assertSmartRouteHasAvailableSource({
    modelId: routingModel, smartRoutes: opts.smartRoutes, isSourceAvailable: opts.isSourceAvailable, getSourceMetrics: opts.getSourceMetrics,
  });
  const resolvedHarness = routingModel
    ? resolveHarnessForModel(routingModel, baseHarness, opts.catalogModels, baseHarness, opts.smartRoutes, opts.isSourceAvailable, opts.getSourceMetrics)
    : baseHarness;
  if (opts.enforceClaudeAvailability !== false && opts.engineService) {
    return resolveAvailableHarnessOrThrow({
      requestedHarness: resolvedHarness,
      routingModel,
      catalogModels: opts.catalogModels,
      engineService: opts.engineService,
      fallbackHarness: opts.fallbackHarness,
    });
  }
  return resolvedHarness;
}

export function computeConversationHarnessChange(
  existing: ConversationRecord,
  prev: ConversationRuntimeConfig,
  targetHarness: HarnessId | undefined,
  hasSessionMismatch: boolean,
): boolean {
  return Boolean(
    targetHarness &&
      ((prev.harness !== undefined && prev.harness !== targetHarness) ||
        existing.members.some((m) => m.harness !== targetHarness) ||
        hasSessionMismatch),
  );
}

export function mergeConversationRuntimeConfig(
  prev: ConversationRuntimeConfig,
  patch: UpdateConversationRuntimeConfigInput,
): ConversationRuntimeConfig {
  const next: Record<string, unknown> = { ...prev, updatedAt: new Date().toISOString() };
  if (patch.agentMode !== undefined) next.agentMode = patch.agentMode;
  if (patch.harness !== undefined) next.harness = patch.harness;
  if (patch.modelOverride !== undefined) {
    const trimmed = patch.modelOverride?.trim();
    if (trimmed) next.modelOverride = trimmed;
    else delete next.modelOverride;
  }
  for (const key of ['effortLevel', 'ultracode', 'fastMode', 'permissionMode'] as const) {
    if (patch[key] === null) delete next[key];
    else if (patch[key] !== undefined) next[key] = patch[key];
  }
  return next as ConversationRuntimeConfig;
}

export function mergeMentions(parsed: readonly string[], explicit?: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of [...parsed, ...(explicit ?? [])]) {
    if (!seen.has(id)) { seen.add(id); merged.push(id); }
  }
  return merged;
}

export function mapWakeKindToAction(wakeKind: WakeKind): MessageDispatchResult['action'] {
  if (wakeKind === 'resumed') return 'woken';
  if (wakeKind === 'steered') return 'steered';
  return 'queued';
}

export function mapWakeKindToHandoffStatus(wakeKind: WakeKind): TaskHandoffStatus {
  if (wakeKind === 'resumed') return 'running';
  if (wakeKind === 'steered') return 'steered';
  return 'queued';
}

export function assertPartnerSelectableForConversation(partner: RegisteredPartnerRecord): void {
  if (partner.internalOnly || partner.partnerId === 'memory-curator') throw new Error('[INTERNAL_PARTNER_FORBIDDEN] Internal routine partner.');
  if (!partner.guideOnly) return;
  const err = new Error(
    `Partner "${partner.partnerId}" is guideOnly and cannot be selected as a conversation member.`,
  ) as Error & { statusCode: number; code: string };
  err.statusCode = 400;
  err.code = 'PARTNER_GUIDE_ONLY';
  throw err;
}

export function excludeGuideOnlyTargets(
  targets: readonly ConversationMemberRecord[],
  partnersById: ReadonlyMap<string, RegisteredPartnerRecord>,
): { targets: ConversationMemberRecord[]; skippedGuideOnly: ConversationMemberRecord[] } {
  const allowed: ConversationMemberRecord[] = [];
  const skippedGuideOnly: ConversationMemberRecord[] = [];
  for (const member of targets) {
    const partner = partnersById.get(member.partnerId);
    if (partner?.internalOnly || partner?.guideOnly) skippedGuideOnly.push(member);
    else allowed.push(member);
  }
  return { targets: allowed, skippedGuideOnly };
}

export function selectConversationTargets(
  conversation: ConversationRecord,
  mentions: readonly string[],
): { targets: ConversationMemberRecord[]; skipped: ConversationMemberRecord[] } {
  const dedicatedId = conversation.dedicatedPartnerId?.trim();
  if (conversation.kind === 'dm' || dedicatedId) {
    const solo = conversation.members.find((m) => m.partnerId === dedicatedId) ?? conversation.members[0];
    return solo ? { targets: [solo], skipped: [] } : { targets: [], skipped: [] };
  }
  const mentionSet = new Set(mentions);
  const validMentioned = conversation.members.filter((m) => mentionSet.has(m.partnerId));
  if (validMentioned.length > 0) {
    const targetIds = new Set(validMentioned.map((m) => m.partnerId));
    return { targets: validMentioned, skipped: conversation.members.filter((m) => !targetIds.has(m.partnerId)) };
  }
  if (conversation.replyMode === 'lead') {
    const lead = conversation.members.find((m) => m.role === 'lead') ?? conversation.members[0];
    return lead
      ? { targets: [lead], skipped: conversation.members.filter((m) => m.partnerId !== lead.partnerId) }
      : { targets: [], skipped: [] };
  }
  if (conversation.replyMode === 'all') return { targets: [...conversation.members], skipped: [] };
  return { targets: [], skipped: [...conversation.members] };
}

export function hasMessageRuntimeOverrides(parsed: {
  harness?: unknown; modelOverride?: unknown; effortLevel?: unknown; ultracode?: unknown; fastMode?: unknown; permissionMode?: unknown;
}): boolean {
  return parsed.harness !== undefined || parsed.modelOverride !== undefined || parsed.effortLevel !== undefined
    || parsed.ultracode !== undefined || parsed.fastMode !== undefined || parsed.permissionMode !== undefined;
}

export interface PartnerSessionPoolOptions {
  store: DaemonSqliteStore; importStore?: DaemonImportStore; partnersRootDir: string; workspaceRoot: string;
  stateDir?: string; compiledRootDir?: string; sharedSkillsRootDir?: string;
  sharedMcpPool?: Record<string, McpServerSpec>; registerAgentsJson?: 'workspace' | 'custom' | 'none';
  customAgentsJsonPath?: string; adapters?: Partial<Record<HarnessId, HarnessAdapter>>;
  daemon?: DaemonSessionSupervisor; orchestration?: PartnerOrchestrationHub;
  brokerMode?: 'auto' | 'in-process'; brokerClient?: SessionRunnerBrokerClient;
  brokerCliPath?: string; brokerEnv?: Record<string, string>; permissionPolicy?: PermissionPolicy;
  engineService?: EngineService; capabilityRegistry?: CapabilityRegistryService;
  enforceClaudeAvailability?: boolean; defaultStartupModelProvider?: () => string | null | undefined;
  blackboardStore?: GroupBlackboardStore; sessionLeasePolicy?: Partial<SessionLeasePolicy>;
  onTurnCompleted?: (input: { conversationId: string; threadId?: string | null; partnerId: string; harness: HarnessId; settled: ActiveTurnTracker | null; replyText: string; suppressedNoReply: boolean }) => void;
  emitStreamEvent: StreamEmitter; appendChatMessage: ChatMessageAppender;
}

export function resolvePoolRuntimeTransport(
  brokerMode: 'auto' | 'in-process',
  options: Pick<PartnerSessionPoolOptions, 'adapters' | 'daemon' | 'orchestration'>,
): { adapters: Partial<Record<HarnessId, HarnessAdapter>>; daemon: DaemonSessionSupervisor; orchestration: PartnerOrchestrationHub } {
  if (brokerMode === 'in-process') {
    const provided = [options.daemon, options.orchestration, options.adapters?.agy, options.adapters?.['claude-code']];
    const defaults = provided.every(Boolean) ? undefined : createPartnerBridgeRuntime();
    return {
      adapters: { agy: options.adapters?.agy ?? defaults?.agyAdapter, 'claude-code': options.adapters?.['claude-code'] ?? defaults?.claudeCodeAdapter },
      daemon: options.daemon ?? defaults!.daemon,
      orchestration: options.orchestration ?? defaults!.orchestration,
    };
  }
  return {
    adapters: options.adapters ?? {},
    daemon: options.daemon ?? new DaemonSessionSupervisor(),
    orchestration: options.orchestration ?? new PartnerOrchestrationHub(),
  };
}

function formatAskQuestionAnswerText(
  ticket: PermissionTicketRecord, resolved: PermissionTicketRecord,
  input: { optionId?: string; answers?: Record<string, string>; customText?: string },
): string {
  const parts: string[] = [];
  if (input.answers) {
    for (const [q, a] of Object.entries(input.answers)) if (a.trim()) parts.push(`${q}: ${a.trim()}`);
  }
  const custom = input.customText?.trim();
  if (custom && !parts.some((p) => p.includes(custom))) parts.push(custom);
  if (parts.length > 0) return parts.join('; ');
  const optId = resolved.selectedOptionId ?? input.optionId;
  return (optId ? ticket.options.find((o) => o.optionId === optId)?.name ?? optId : '') || 'submitted';
}

function syncAskQuestionAnswerToBlackboard(
  deps: { store: DaemonSqliteStore; blackboardStore?: GroupBlackboardStore },
  ticket: PermissionTicketRecord, resolved: PermissionTicketRecord,
  input: { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string },
): void {
  if (input.cancelled || resolved.status !== 'selected' || !isAskQuestionTicket(ticket)) return;
  try {
    const conv = deps.store.getConversation?.(resolved.conversationId);
    if (!conv || conv.kind !== 'group') return;
    const bb = deps.blackboardStore ?? (deps.store.db ? new GroupBlackboardStore(deps.store.db) : undefined);
    if (!bb) return;
    const rawFact = `User answered @${ticket.partnerId} (${ticket.summary}): ${formatAskQuestionAnswerText(ticket, resolved, input)}`;
    const fact = rawFact.length > 800 ? `${rawFact.slice(0, 797)}...` : rawFact;
    const summary = fact.length > 240 ? `${fact.slice(0, 237)}...` : fact;
    bb.appendEntry({
      conversationId: resolved.conversationId, threadId: resolved.threadId, actorId: 'user',
      summary, cwd: conv.cwd, fact, topic: 'ask_question', rawBytes: Buffer.byteLength(fact, 'utf8'),
    });
  } catch {
    // Best-effort blackboard sync; never block permission resolution.
  }
}

export async function respondScopePermissionTicket(deps: {
  store: DaemonSqliteStore; daemon: DaemonSessionSupervisor;
  getPooledByDaemonId: (daemonSessionId: string) => PooledScopeSession | undefined;
  respondManagedPermission?: (daemonSessionId: string, payload: PermissionResponseInput) => Promise<boolean>;
  blackboardStore?: GroupBlackboardStore; emitStreamEvent: StreamEmitter; requestId: string;
  input: { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string };
}): Promise<PermissionTicketRecord> {
  const ticket = deps.store.getPermissionTicket(deps.requestId);
  if (!ticket) throw new Error(`Permission ticket not found: ${deps.requestId}`);
  const pooled = deps.getPooledByDaemonId(ticket.daemonSessionId);
  const payload = { requestId: deps.requestId, optionId: deps.input.optionId, cancelled: deps.input.cancelled, ...(deps.input.answers ? { answers: deps.input.answers } : {}), ...(deps.input.customText ? { customText: deps.input.customText } : {}) };
  recordPendingAskAnswer(ticket, deps.input);
  try {
    if (pooled) await pooled.handle.respondPermission(payload);
    else if (!(await deps.respondManagedPermission?.(ticket.daemonSessionId, payload))) {
      await deps.daemon.respondPermission(ticket.daemonSessionId, payload);
    }
  } catch (err) {
    if (deps.store.getPermissionTicket(deps.requestId)?.status === 'pending') rollbackPendingAskAnswer(deps.requestId);
    throw err;
  }
  let resolved = deps.store.getPermissionTicket(deps.requestId);
  if (resolved && resolved.status === 'pending') {
    const nextStatus: 'selected' | 'cancelled' = deps.input.cancelled ? 'cancelled' : 'selected';
    resolved = deps.store.resolvePermissionTicket(deps.requestId, {
      status: nextStatus, selectedOptionId: deps.input.optionId,
    });
    finalizeAskAnswerRecord(resolved, { status: nextStatus, selectedOptionId: resolved.selectedOptionId, resolvedAt: resolved.resolvedAt });
    const enriched = isAskQuestionTicket(resolved) ? attachAskAnswerFieldsToTicket(resolved) : resolved;
    deps.emitStreamEvent({ conversationId: resolved.conversationId, threadId: resolved.threadId, payload: { type: 'permission_ticket', ticket: enriched } });
  } else if (resolved) {
    finalizeAskAnswerRecord(resolved, { status: resolved.status === 'selected' ? 'selected' : 'cancelled', selectedOptionId: resolved.selectedOptionId, resolvedAt: resolved.resolvedAt });
  }
  const finalTicket = attachAskAnswerFieldsToTicket(resolved ?? ticket);
  syncAskQuestionAnswerToBlackboard(deps, ticket, finalTicket, deps.input);
  return finalTicket;
}
