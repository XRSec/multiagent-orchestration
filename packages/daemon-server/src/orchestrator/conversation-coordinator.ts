/**
 * Purpose: Multi-partner conversation, isolated thread, stream replay, and handoff coordinator.
 * Context: Implements core DaemonServiceFacade orchestration backed by DaemonSqliteStore and PartnerSessionPool.
 * Exports/Usage: Export ConversationCoordinator, extractPartnerMentions, and ConversationCoordinatorOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./session-pool.ts.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessId, ImageAttachment } from '@multiagent/agent-bridge/contracts';
import {
  CreateConversationInputSchema, CreateTaskHandoffInputSchema, CreateThreadInputSchema,
  PostConversationMessageInputSchema, UpdateConversationInputSchema, UpdateConversationRuntimeConfigInputSchema,
  type CatalogModelEntry, type ChatMessageRecord, type ConversationMemberRecord, type ConversationRecord,
  type CreateConversationInput, type CreateTaskHandoffInput, type CreateThreadInput, type DaemonHealthSnapshot,
  type DaemonStopOptions, type DaemonStreamEnvelope, type DaemonStreamPayload, type DeleteConversationResult,
  type EmptyTrashResult, type ExecuteImportInput, type ExecuteImportResult, type MessageDispatchResult,
  type PermissionTicketRecord, type PostConversationMessageInput, type RegisteredPartnerRecord, type SenderKind,
  type SetDistillModeInput, type SetDistillModeResult, type TaskHandoffRecord, type TopicThreadRecord,
  type UpdateConversationInput, type UpdateConversationRuntimeConfigInput,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import type { ImportCandidateSummary, ImportSourceRoots } from '../imports/types.ts';
import type { WorkbenchSettingsStore } from '../settings/settings-store.ts';
import {
  assertPartnerSelectableForConversation, buildInitialRuntimeConfig, buildPostMessageRuntimePatch,
  computeConversationHarnessChange, ensureBuiltInPartnerRecord, excludeGuideOnlyTargets,
  formatThreadSnippet, hasMessageRuntimeOverrides, inferHarnessFromPartnerAlias,
  mapWakeKindToAction, mapWakeKindToHandoffStatus,
  resolveConversationTaskPermissionFallback, resolveCreateConversationHarness, resolveEffectiveMemberHarness,
  resolveEffectivePostMessageMentions, resolveHarnessForModel, resolveInitialMemberInputs,
  resolveRuntimeUpdatePlan, selectConversationTargets,
} from './conversation-runtime-helpers.ts';
import type { CompanionBriefResult, CompanionDistillerService } from '../blackboard/companion-distiller.ts';
import type { EpochStore } from '../blackboard/epoch-store.ts';
import { ImportHandoffCoordinator } from './import-handoff-coordinator.ts';
import { BlackboardCoordinator } from './blackboard-coordinator.ts';
import { ConversationHistoryService } from './conversation-history-service.ts';
import { isTrueMultiMemberGroupChat } from './group-wake-coalescer.ts';
import { GroupWakeService, mergePerceptionMentionsIfImplicit } from './group-wake-service.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import { appendRequestedSkillsBlock, prepareCoordinatorMemberRequestedSkills } from './requested-skills-helper.ts';
import { PartnerSessionPool, type PartnerSessionPoolOptions } from './session-pool.ts';
import { enrichDaemonHealth } from './runtime-control-service.ts';
import { applyHumanTakeoverDistillActivation, buildPostMessageCallerMeta, executeSetConversationDistillMode, resolveInitialOriginAndDistill } from './conversation-origin-helper.ts';
import { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

export { extractPartnerMentions } from './conversation-runtime-helpers.ts';
const REPLAY_BATCH_SIZE = 500;

export interface ConversationCoordinatorOptions {
  store: DaemonSqliteStore; keepDaemonAlive?: boolean; workspaceRoot?: string;
  settingsStore?: WorkbenchSettingsStore; defaultHarnessProvider?: () => HarnessId;
  catalogModelsProvider?: () => readonly CatalogModelEntry[]; importSourceRoots?: ImportSourceRoots;
  sessionPool?: PartnerSessionPool; companionDistiller?: CompanionDistillerService; epochStore?: EpochStore;
  poolConfig?: Omit<PartnerSessionPoolOptions, 'store' | 'emitStreamEvent' | 'appendChatMessage'>;
}

interface StreamSubscriber { conversationId?: string; listener: (envelope: DaemonStreamEnvelope) => void; }

export class ConversationCoordinator {
  readonly #store: DaemonSqliteStore;
  readonly #keepDaemonAlive: boolean;
  readonly #sessionPool: PartnerSessionPool;
  readonly #blackboard: BlackboardCoordinator;
  readonly #snapshotService: WorkspaceSnapshotService;
  readonly #historyService: ConversationHistoryService;
  readonly #importCoordinator: ImportHandoffCoordinator;
  readonly #groupWakeService: GroupWakeService;
  readonly #settingsStore?: WorkbenchSettingsStore;
  readonly #defaultHarnessProvider?: () => HarnessId;
  readonly #catalogModelsProvider?: () => readonly CatalogModelEntry[];
  readonly #subscribers = new Set<StreamSubscriber>();
  readonly #explicitMemberHarnesses = new Set<string>();

  constructor(options: ConversationCoordinatorOptions) {
    this.#store = options.store;
    this.#keepDaemonAlive = options.keepDaemonAlive ?? true;
    this.#settingsStore = options.settingsStore;
    this.#defaultHarnessProvider = options.defaultHarnessProvider ?? (options.settingsStore ? () => options.settingsStore!.getSettings().defaultHarness : undefined);
    this.#catalogModelsProvider = options.catalogModelsProvider;
    if (options.sessionPool) this.#sessionPool = options.sessionPool;
    else if (options.poolConfig) this.#sessionPool = new PartnerSessionPool({
      ...options.poolConfig, store: options.store,
      emitStreamEvent: (i) => this.emitStreamEvent(i), appendChatMessage: (i) => this.appendChatMessage(i),
    });
    else throw new Error('ConversationCoordinator requires either sessionPool or poolConfig.');
    this.#blackboard = new BlackboardCoordinator({
      store: this.#store, blackboardStore: this.#sessionPool.blackboardStore, orchestration: this.#sessionPool.orchestration,
      stateDir: this.#sessionPool.stateDir,
      ...(options.companionDistiller ? { companionDistiller: options.companionDistiller } : {}),
      ...(options.epochStore ? { epochStore: options.epochStore } : {}),
      getPartnerDelegates: (partnerId) => this.#sessionPool.registry.getPartnerManifest(partnerId)?.delegatesTo,
      appendChatMessage: (input) => this.appendChatMessage(input),
    });
    this.#sessionPool.setOnTurnCompleted((info) => this.#blackboard.recordTurnCompletion(info));
    this.#sessionPool.setCrossHarnessSwitchHandler((input) => this.#blackboard.rotateScopeEpochForHarnessSwitch(input));
    this.#sessionPool.setFailoverPromptAssembler((input) => this.#blackboard.assembleOutboundPrompt(input));
    this.#importCoordinator = new ImportHandoffCoordinator({
      store: this.#store, importStore: this.#sessionPool.importStore, stateDir: this.#sessionPool.stateDir,
      workspaceRoot: options.workspaceRoot ?? options.poolConfig?.workspaceRoot ?? process.cwd(),
      roots: options.importSourceRoots,
      compileLocalPartner: (partnerId, harness, cwd) => this.#sessionPool.compilePartner(partnerId, harness, cwd),
      ensureScopeSession: async (input) => { await this.#sessionPool.ensureScopeSession(input); },
      emitStreamEvent: (input) => this.emitStreamEvent(input),
    });
    const snapshotStore = new TurnSnapshotStore(this.#store.db);
    this.#snapshotService = new WorkspaceSnapshotService(snapshotStore);
    this.#historyService = new ConversationHistoryService({
      store: this.#store, sessionPool: this.#sessionPool, blackboard: this.#blackboard,
      snapshotStore, snapshotService: this.#snapshotService, emitStreamEvent: (i) => this.emitStreamEvent(i),
    });
    this.#groupWakeService = new GroupWakeService({
      store: this.#store, sessionPool: this.#sessionPool, blackboard: this.#blackboard,
      emitStreamEvent: (i) => this.emitStreamEvent(i), resolveEffectiveHarness: (c, m, t) => this.resolveEffectiveHarness(c, m, t),
    });
    this.#sessionPool.setOnScopeIdleAfterSettle((p) => this.#groupWakeService.drainPendingWakeOnSettle(p));
    this.#sessionPool.setLaunchSpecResolver((input) => this.#importCoordinator.resolveSessionLaunchSpec(input));
  }

  get store(): DaemonSqliteStore { return this.#store; }
  get sessionPool(): PartnerSessionPool { return this.#sessionPool; }
  get blackboard(): BlackboardCoordinator { return this.#blackboard; }
  get historyService(): ConversationHistoryService { return this.#historyService; }
  get groupWakeService(): GroupWakeService { return this.#groupWakeService; }
  recoverPendingGroupWakes(): Promise<{ recovered: number; deferred: number; pruned: number }> { return this.#groupWakeService.recoverPendingWakes(); }

  getHealth(): DaemonHealthSnapshot {
    return enrichDaemonHealth({
      ok: true, keepDaemonAlive: this.#keepDaemonAlive, activeSessions: this.#sessionPool.activeSessionCount,
      latestSeq: this.#store.getLatestStreamSeq(), partnerCount: this.#store.listPartners().length,
    }, this.#sessionPool);
  }

  listPartners(): RegisteredPartnerRecord[] { return this.#store.listPartners(); }
  reloadPartners(): Promise<RegisteredPartnerRecord[]> { return this.#sessionPool.reloadPartners(); }
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord> { return this.#sessionPool.setPartnerDefaultHarness(partnerId, harness); }
  listConversations(): ConversationRecord[] { return this.#store.listConversations(); }
  getConversation(conversationId: string): ConversationRecord | undefined { return this.#store.getConversation(conversationId); }
  listThreads(conversationId: string): TopicThreadRecord[] { if (!this.#store.getConversation(conversationId)) throw new Error(`Conversation not found: ${conversationId}`); return this.#store.listThreads(conversationId); }
  createThread(input: CreateThreadInput): TopicThreadRecord {
    const parsed = CreateThreadInputSchema.parse(input);
    if (!this.#store.getConversation(parsed.conversationId)) throw new Error(`Conversation not found: ${parsed.conversationId}`);
    return this.#store.createThread(parsed);
  }
  listMessages(input: { conversationId: string; threadId?: string | null; afterRowId?: number; limit?: number }): ChatMessageRecord[] { return this.#store.listMessages(input); }

  async createConversation(input: CreateConversationInput): Promise<ConversationRecord> {
    const parsed = CreateConversationInputSchema.parse(input);
    const fallbackHarness = this.#defaultHarnessProvider?.() ?? 'agy';
    const smartRoutes = this.#sessionPool.smartRouteStore.listRoutes();
    const routedHarness = resolveCreateConversationHarness(parsed, this.#catalogModelsProvider?.(), fallbackHarness, smartRoutes, this.#sessionPool.routeSourceAvailabilityCheck);
    const resolvedMembers = resolveInitialMemberInputs(parsed, fallbackHarness, routedHarness);
    if (parsed.kind === 'dm' && resolvedMembers.length !== 1) throw new Error('DM conversation must have exactly 1 member.');
    const id = parsed.id ?? `conv_${randomUUID()}`;
    if (this.#store.getConversation(id)) throw new Error(`Conversation already exists: ${id}`);
    const members = await this.buildMemberRecords(id, resolvedMembers);
    const now = new Date().toISOString();
    const inheritedPermissionMode = resolveConversationTaskPermissionFallback(parsed.permissionMode, members, this.#store, this.#settingsStore);
    const runtimeHarness = routedHarness ?? (members.length === 1 && resolvedMembers[0]?.harness ? resolvedMembers[0].harness : undefined);
    const runtimeConfig = buildInitialRuntimeConfig(parsed, now, { ...(runtimeHarness ? { harness: runtimeHarness } : {}), ...(inheritedPermissionMode ? { permissionMode: inheritedPermissionMode } : {}) });
    const originState = resolveInitialOriginAndDistill(parsed);
    const created = this.#store.createConversation({
      id, kind: parsed.kind, title: parsed.title, replyMode: parsed.replyMode ?? (parsed.kind === 'dm' ? 'all' : 'lead'),
      cwd: parsed.cwd, keepAlive: parsed.keepAlive, members, distillMode: originState.distillMode, meta: originState.meta,
      ...(runtimeConfig ? { runtimeConfig } : {}), archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });
    this.emitConversationUpserted(created);
    return created;
  }

  async updateConversation(conversationId: string, input: UpdateConversationInput): Promise<ConversationRecord> {
    const patch = UpdateConversationInputSchema.parse(input);
    const existing = this.#store.getConversation(conversationId);
    if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
    if (patch.trashed === true || (patch.cwd !== undefined && patch.cwd !== existing.cwd)) {
      await this.#sessionPool.closeConversationSessions(conversationId, patch.trashed === true ? 'conversation_trashed' : 'cwd_changed');
    }
    const updated = this.#store.updateConversation(conversationId, patch);
    this.emitConversationUpserted(updated);
    return updated;
  }

  async setConversationDistillMode(conversationId: string, input: SetDistillModeInput): Promise<SetDistillModeResult> { return executeSetConversationDistillMode({ store: this.#store, blackboardStore: this.#sessionPool.blackboardStore, conversationId, input, emitConversationUpserted: (c) => this.emitConversationUpserted(c) }); }

  private clearExplicitHarnesses(conversationId: string): void { const prefix = `${conversationId}::`; for (const k of [...this.#explicitMemberHarnesses]) if (k.startsWith(prefix)) this.#explicitMemberHarnesses.delete(k); }

  async deleteConversation(conversationId: string, options?: { permanent?: boolean }): Promise<DeleteConversationResult> {
    const existing = this.#store.getConversation(conversationId);
    if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
    await this.#sessionPool.closeConversationSessions(conversationId, 'conversation_trashed');
    if (!options?.permanent && existing.trashedAt === null) {
      const conversation = this.#store.updateConversation(conversationId, { trashed: true });
      this.emitConversationUpserted(conversation);
      return { deletedId: conversationId, mode: 'trashed', conversation };
    }
    this.clearExplicitHarnesses(conversationId); this.#groupWakeService.clearConversation(conversationId);
    const result = this.#store.deleteConversationCascade(conversationId);
    this.emitConversationDeleted(conversationId);
    return result;
  }

  async emptyConversationTrash(): Promise<EmptyTrashResult> {
    const trashedIds = this.#store.listTrashedConversationIds();
    for (const id of trashedIds) {
      await this.#sessionPool.closeConversationSessions(id, 'conversation_trashed');
      this.clearExplicitHarnesses(id); this.#groupWakeService.clearConversation(id); this.#store.deleteConversationCascade(id); this.emitConversationDeleted(id);
    }
    return { purgedIds: trashedIds, purgedCount: trashedIds.length };
  }

  async updateConversationRuntimeConfig(conversationId: string, input: UpdateConversationRuntimeConfigInput): Promise<ConversationRecord> {
    const patch = UpdateConversationRuntimeConfigInputSchema.parse(input);
    const existing = this.#store.getConversation(conversationId);
    if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
    const prev = this.#store.getConversationRuntimeConfig(conversationId) ?? {};
    const leadPartner = existing.members[0] ? this.#store.getPartner(existing.members[0].partnerId) : undefined;
    const { merged, targetHarness, sessionPatch, agentModeChanged } = resolveRuntimeUpdatePlan({
      existing, prev, patch, leadPartner, catalogModels: this.#catalogModelsProvider?.() ?? [],
      fallbackHarness: this.#defaultHarnessProvider?.() ?? 'agy', smartRoutes: this.#sessionPool.smartRouteStore.listRoutes(), isSourceAvailable: this.#sessionPool.routeSourceAvailabilityCheck,
    });
    this.#store.upsertConversationRuntimeConfig(conversationId, merged);
    const hasMismatch = targetHarness ? this.#sessionPool.hasMismatchedSessionHarness(conversationId, targetHarness) : false;
    const harnessChanged = computeConversationHarnessChange(existing, prev, targetHarness, hasMismatch);
    if (harnessChanged && targetHarness) await this.rotateMemberEpochsForHarnessSwitch(conversationId, existing.members, prev.harness, targetHarness, hasMismatch);
    if (targetHarness) {
      if (existing.members.some((m) => m.harness !== targetHarness)) this.#store.updateConversationMembersHarness(conversationId, targetHarness);
      for (const m of existing.members) this.#explicitMemberHarnesses.add(`${conversationId}::${m.partnerId}`);
    }
    await this.#sessionPool.updateConversationRuntimeConfig(conversationId, sessionPatch, agentModeChanged || harnessChanged, targetHarness);
    const updated = this.#store.getConversation(conversationId)!;
    this.emitConversationUpserted(updated);
    return updated;
  }

  private async rotateMemberEpochsForHarnessSwitch(
    conversationId: string, members: readonly ConversationMemberRecord[], prevHarness: HarnessId | undefined, targetHarness: HarnessId, hasMismatch: boolean,
  ): Promise<void> {
    for (const m of members) {
      const previousHarness = (this.#blackboard.epochStore.getActiveEpoch(conversationId, m.partnerId)?.harness as HarnessId | undefined) ?? prevHarness ?? m.harness;
      if (previousHarness !== targetHarness || hasMismatch) {
        await this.#blackboard.rotateScopeEpochForHarnessSwitch({ conversationId, partnerId: m.partnerId, previousHarness, nextHarness: targetHarness, reason: 'runtime_config_harness_switch' });
      }
      this.#sessionPool.clearScopeExternalSessionBinding(conversationId, m.partnerId, targetHarness);
    }
  }

  async postMessage(input: PostConversationMessageInput): Promise<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }> {
    const parsed = PostConversationMessageInputSchema.parse(input);
    const baseConversation = await this.resolvePostMessageConversation(parsed);
    const threadId = parsed.threadId ?? null;
    this.assertValidThread(parsed.conversationId, threadId);
    const mentions = resolveEffectivePostMessageMentions(parsed.content, parsed.mentions);
    const meta = buildPostMessageCallerMeta(parsed);
    const { message: userMessage, deduplicated } = this.appendChatMessage({
      conversationId: parsed.conversationId, threadId, senderKind: 'user',
      senderId: parsed.senderId ?? 'user', content: parsed.content, mentions, clientMsgId: parsed.clientMsgId, ...(meta ? { meta } : {}),
    });
    if (deduplicated) return { userMessage, dispatches: [] };
    if (this.#blackboard.isCompactOrLearnCommand(parsed.content)) {
      await this.#blackboard.handleCompactOrLearnCommand(parsed.conversationId, threadId);
      return { userMessage, dispatches: [] };
    }
    const dispatches = await this.runPerceptionAndDispatchTargets(baseConversation, threadId, userMessage, parsed, mentions);
    return { userMessage, dispatches };
  }

  private async runPerceptionAndDispatchTargets(
    baseConversation: ConversationRecord, threadId: string | null, userMessage: ChatMessageRecord,
    parsed: ReturnType<typeof PostConversationMessageInputSchema.parse>, mentions: string[],
  ): Promise<MessageDispatchResult[]> {
    const conversation = applyHumanTakeoverDistillActivation({
      store: this.#store, blackboardStore: this.#sessionPool.blackboardStore, conversation: baseConversation,
      callerKind: parsed.callerKind, emitConversationUpserted: (c) => this.emitConversationUpserted(c),
    });
    await this.#blackboard.awaitPendingRollovers(parsed.conversationId);
    const perception = await this.#blackboard.runPreTurnPerception({
      conversation, threadId, userText: parsed.content, explicitMentions: mentions, rawMessageId: userMessage.id,
    });
    const effectiveMentions = mergePerceptionMentionsIfImplicit(mentions, parsed.mentions, perception.targetPartnerIds);
    const { targets: rawTargets, skipped } = selectConversationTargets(conversation, effectiveMentions);
    const { targets } = excludeGuideOnlyTargets(rawTargets, new Map(this.#store.listPartners().map((p) => [p.partnerId, p])));
    const dispatches = this.recordSkippedTargets(parsed.conversationId, threadId, skipped);
    if (targets.length > 0) await this.#snapshotService.capturePreTurnSnapshot({ conversationId: parsed.conversationId, threadId, userMessageId: userMessage.id, messageRowId: userMessage.rowId, cwd: conversation.cwd });
    for (const member of targets) dispatches.push(await this.dispatchMemberPrompt(conversation, threadId, member, userMessage.id, parsed, perception.perceivedIntent, perception.companionBrief));
    if (!isTrueMultiMemberGroupChat(conversation) && dispatches.some((d) => d.action === 'queued')) this.#historyService.emitQueueUpdated(parsed.conversationId, threadId);
    return dispatches;
  }

  private recordSkippedTargets(conversationId: string, threadId: string | null, skipped: readonly ConversationMemberRecord[]): MessageDispatchResult[] {
    return skipped.map((member) => {
      this.emitStreamEvent({ conversationId, threadId, payload: { type: 'partner_skipped', partnerId: member.partnerId, reason: 'not_mentioned' } });
      return { partnerId: member.partnerId, action: 'skipped', reason: 'not_mentioned' };
    });
  }

  private async resolvePostMessageConversation(
    parsed: ReturnType<typeof PostConversationMessageInputSchema.parse>,
  ): Promise<ConversationRecord> {
    const conversation = this.#store.getConversation(parsed.conversationId);
    if (!conversation) throw new Error(`Conversation not found: ${parsed.conversationId}`);
    if (hasMessageRuntimeOverrides(parsed)) {
      return this.updateConversationRuntimeConfig(parsed.conversationId, buildPostMessageRuntimePatch(parsed));
    }
    const convModel = conversation.runtimeConfig?.modelOverride;
    if (!convModel) return conversation;
    const leadId = conversation.members[0]?.partnerId;
    if (leadId && this.#sessionPool.getActiveRouteHarness(conversation.id, parsed.threadId ?? null, leadId, convModel)) {
      return conversation;
    }
    const fallback = conversation.runtimeConfig?.harness ?? conversation.members[0]?.harness ?? this.#defaultHarnessProvider?.() ?? 'agy';
    const smartRoutes = this.#sessionPool.smartRouteStore.listRoutes();
    const target = resolveHarnessForModel(convModel, conversation.runtimeConfig?.harness, this.#catalogModelsProvider?.(), fallback, smartRoutes, this.#sessionPool.routeSourceAvailabilityCheck);
    const mismatch =
      conversation.runtimeConfig?.harness !== target ||
      conversation.members.some((m) => m.harness !== target) ||
      this.#sessionPool.hasMismatchedSessionHarness(conversation.id, target);
    return mismatch ? this.updateConversationRuntimeConfig(parsed.conversationId, { harness: target }) : conversation;
  }

  private async dispatchMemberPrompt(
    conversation: ConversationRecord, threadId: string | null, member: ConversationMemberRecord,
    userMessageId: string, parsed: ReturnType<typeof PostConversationMessageInputSchema.parse>,
    perceivedIntent?: string, companionBrief?: CompanionBriefResult | null,
  ): Promise<MessageDispatchResult> {
    const coalesced = this.#groupWakeService.tryCoalesceBusyDispatch({
      conversation, threadId, partnerId: member.partnerId, userMessageId, content: parsed.content, deliveryMode: parsed.deliveryMode,
    });
    if (coalesced) return coalesced;
    const harness = this.resolveEffectiveHarness(parsed.conversationId, member, threadId);
    const basePrompt = this.buildPromptWithThreadAnchor(parsed.conversationId, threadId, member.partnerId, parsed.content);
    const handoffPrompt = await this.#importCoordinator.prepareFirstTurnHandoff({
      conversation, threadId, member, harness, userMessageId, rawUserContent: parsed.content, basePromptText: basePrompt,
    });
    const { promptBlock } = await prepareCoordinatorMemberRequestedSkills({ sessionPool: this.#sessionPool, conversationId: parsed.conversationId, partnerId: member.partnerId, harness, cwd: conversation.cwd, explicitIds: parsed.requestedSkills, messageText: parsed.content });
    const assembledPrompt = this.#blackboard.assembleOutboundPrompt({ conversationId: parsed.conversationId, threadId, partnerId: member.partnerId, harness, userText: handoffPrompt, perceivedIntent, companionBrief });
    const promptText = appendRequestedSkillsBlock(assembledPrompt, promptBlock);
    const rawPromptText = appendRequestedSkillsBlock(handoffPrompt, promptBlock);
    const receipt = await this.#sessionPool.dispatchToScope({
      conversationId: parsed.conversationId, threadId, partnerId: member.partnerId, harness, cwd: conversation.cwd,
      promptText, routeModelId: conversation.runtimeConfig?.modelOverride, rawPromptText, perceivedIntent, companionBrief,
      ...(!isTrueMultiMemberGroupChat(conversation) ? { messageId: userMessageId } : {}),
      ...(parsed.attachments && parsed.attachments.length > 0 ? { attachments: parsed.attachments } : {}),
      deliveryMode: parsed.deliveryMode ?? 'queue', provenance: { callerId: parsed.senderId ?? 'user', callerKind: 'lead', attested: true }, targetIsLead: member.role === 'lead',
    });
    return { partnerId: member.partnerId, action: mapWakeKindToAction(receipt.wakeKind), receipt };
  }

  async steerSession(daemonSessionId: string, text: string, attachments?: readonly ImageAttachment[]) {
    const res = await this.#sessionPool.steerSession(daemonSessionId, text, attachments);
    if (res.outcome === 'fallback_queued') this.#historyService.emitQueueUpdatedForDaemonSession(daemonSessionId);
    return res;
  }
  abortSession(daemonSessionId: string): Promise<void> { return this.#sessionPool.abortSession(daemonSessionId); }
  listPendingPermissions(conversationId?: string): PermissionTicketRecord[] { return this.#store.listPendingPermissionTickets(conversationId); }
  listActiveTurns(conversationId?: string) { return this.#sessionPool.listActiveTurnSnapshots(conversationId); }
  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean }) { return this.#sessionPool.respondPermission(requestId, input); }
  listTaskHandoffs(conversationId: string): TaskHandoffRecord[] { return this.#store.listTaskHandoffs(conversationId); }

  async createTaskHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord> {
    const parsed = CreateTaskHandoffInputSchema.parse(input);
    const conversation = this.#store.getConversation(parsed.conversationId);
    if (!conversation) throw new Error(`Conversation not found: ${parsed.conversationId}`);
    const threadId = parsed.threadId ?? null;
    this.assertValidThread(parsed.conversationId, threadId);

    const targetPartner = this.#store.getPartner(parsed.toPartnerId);
    if (!targetPartner) throw new Error(`Partner not found: ${parsed.toPartnerId}`);
    const targetMember = conversation.members.find((m) => m.partnerId === parsed.toPartnerId);
    const harness = targetMember ? this.resolveEffectiveHarness(parsed.conversationId, targetMember) : targetPartner.defaultHarness;
    const now = new Date().toISOString();
    const handoffId = `hoff_${randomUUID()}`;
    this.#store.createTaskHandoff({
      handoffId, conversationId: parsed.conversationId, threadId, fromPartnerId: parsed.fromPartnerId,
      toPartnerId: parsed.toPartnerId, objective: parsed.objective, deliveryMode: parsed.deliveryMode,
      status: 'queued', createdAt: now, updatedAt: now,
    });
    return this.dispatchTaskHandoff({
      handoffId, conversation, threadId, fromPartnerId: parsed.fromPartnerId, toPartnerId: parsed.toPartnerId,
      objective: parsed.objective, deliveryMode: parsed.deliveryMode, harness, targetIsLead: targetMember?.role === 'lead',
    });
  }

  subscribeStream(listener: (envelope: DaemonStreamEnvelope) => void, options?: { afterSeq?: number; conversationId?: string }): () => void {
    if (typeof options?.afterSeq === 'number') {
      const latestSeq = this.#store.getLatestStreamSeq();
      const boundedStart = Math.max(options.afterSeq, latestSeq - REPLAY_BATCH_SIZE);
      const batch = this.#store.listStreamEventsAfter(boundedStart, options.conversationId, REPLAY_BATCH_SIZE);
      for (const envelope of batch) safeInvoke(listener, envelope);
    }
    const entry: StreamSubscriber = { conversationId: options?.conversationId, listener };
    this.#subscribers.add(entry);
    return () => { this.#subscribers.delete(entry); };
  }

  emitStreamEvent(input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }): DaemonStreamEnvelope {
    if (input.payload.type === 'managed_harness_updated') {
      const env: DaemonStreamEnvelope = { seq: this.#store.getLatestStreamSeq(), conversationId: input.conversationId, threadId: input.threadId, timestamp: input.timestamp ?? new Date().toISOString(), payload: input.payload };
      this.broadcastEnvelope(env); return env;
    }
    const envelope = this.#store.appendStreamEvent(input); this.broadcastEnvelope(envelope); return envelope;
  }

  appendChatMessage(input: {
    conversationId: string; threadId?: string | null; senderKind: SenderKind; senderId: string;
    content: string; mentions?: string[]; clientMsgId?: string; turnId?: string; meta?: Record<string, unknown>;
  }): { message: ChatMessageRecord; deduplicated: boolean } {
    const result = this.#store.withTransaction(() => {
      const appended = this.#store.appendMessage({ ...input, streamSeq: this.#store.getLatestStreamSeq() + 1 });
      if (appended.deduplicated) return { appended, envelope: undefined };
      const envelope = this.#store.appendStreamEvent({
        conversationId: appended.message.conversationId, threadId: appended.message.threadId,
        timestamp: appended.message.createdAt, payload: { type: 'message_created', message: appended.message },
      });
      return { appended, envelope };
    });
    if (result.envelope) this.broadcastEnvelope(result.envelope);
    return result.appended;
  }

  scanImports(): ImportCandidateSummary[] { return this.#importCoordinator.scanImports(); }
  executeImport(input: ExecuteImportInput): Promise<ExecuteImportResult> { return this.#importCoordinator.executeImport(input); }
  async close(options?: DaemonStopOptions): Promise<void> { this.#subscribers.clear(); await this.#sessionPool.closeAll(options); }

  private async dispatchTaskHandoff(input: {
    handoffId: string; conversation: ConversationRecord; threadId: string | null;
    fromPartnerId: string; toPartnerId: string; objective: string;
    deliveryMode: 'queue' | 'steer'; harness: HarnessId; targetIsLead: boolean;
  }): Promise<TaskHandoffRecord> {
    const basePrompt = `[Task Handoff ${input.handoffId} from @${input.fromPartnerId}]: ${input.objective}`;
    const promptText = this.buildPromptWithThreadAnchor(input.conversation.id, input.threadId, input.toPartnerId, basePrompt);
    try {
      const receipt = await this.#sessionPool.dispatchToScope({
        conversationId: input.conversation.id, threadId: input.threadId, partnerId: input.toPartnerId,
        harness: input.harness, cwd: input.conversation.cwd, promptText, deliveryMode: input.deliveryMode,
        provenance: { callerId: input.fromPartnerId, callerKind: 'root_worker', attested: true }, handoffId: input.handoffId, targetIsLead: input.targetIsLead,
      });
      const current = this.#store.getTaskHandoff(input.handoffId)!;
      const updated = current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled'
        ? current : this.#store.updateTaskHandoff(input.handoffId, { status: mapWakeKindToHandoffStatus(receipt.wakeKind), wakeKind: receipt.wakeKind, queuedMessageId: receipt.queuedMessageId });
      this.emitStreamEvent({ conversationId: input.conversation.id, threadId: input.threadId, payload: { type: 'handoff_updated', handoff: updated } });
      if (updated.status === 'queued') this.#historyService.emitQueueUpdated(input.conversation.id, input.threadId);
      return updated;
    } catch (error) {
      const failed = this.#store.updateTaskHandoff(input.handoffId, { status: 'failed', resultSummary: error instanceof Error ? error.message : String(error) });
      this.emitStreamEvent({ conversationId: input.conversation.id, threadId: input.threadId, payload: { type: 'handoff_updated', handoff: failed } });
      throw error;
    }
  }

  private emitConversationUpserted(conversation: ConversationRecord): void { this.emitStreamEvent({ conversationId: conversation.id, payload: { type: 'conversation_upserted', conversation } }); }
  private emitConversationDeleted(conversationId: string): void { this.emitStreamEvent({ conversationId, payload: { type: 'conversation_deleted', conversationId } }); }
  private broadcastEnvelope(envelope: DaemonStreamEnvelope): void {
    for (const sub of [...this.#subscribers]) { if (!sub.conversationId || envelope.conversationId === sub.conversationId) safeInvoke(sub.listener, envelope); }
  }

  private async buildMemberRecords(
    conversationId: string,
    inputs: Array<{ partnerId: string; harness?: HarnessId; role: 'lead' | 'specialist' }>,
  ): Promise<ConversationMemberRecord[]> {
    const seen = new Set<string>();
    let reloaded = false;
    const members: ConversationMemberRecord[] = [];
    for (let position = 0; position < inputs.length; position += 1) {
      const item = inputs[position];
      const canonicalId = canonicalizePartnerId(item.partnerId);
      if (seen.has(canonicalId)) throw new Error(`Duplicate conversation member partnerId: ${canonicalId}`);
      seen.add(canonicalId);
      let partner = this.#store.getPartner(canonicalId);
      if (!partner && !reloaded) { await this.reloadPartners(); reloaded = true; partner = this.#store.getPartner(canonicalId); }
      if (!partner && canonicalId === 'default') partner = ensureBuiltInPartnerRecord(this.#store, item.partnerId, item.harness);
      if (!partner) throw new Error(`Partner not found: ${item.partnerId}`);
      assertPartnerSelectableForConversation(partner);
      const memberHarness = item.harness ?? inferHarnessFromPartnerAlias(item.partnerId) ?? partner.defaultHarness;
      if (item.harness || inferHarnessFromPartnerAlias(item.partnerId)) this.#explicitMemberHarnesses.add(`${conversationId}::${canonicalId}`);
      members.push({ conversationId, partnerId: canonicalId, harness: memberHarness, role: item.role ?? 'specialist', position, lastSeenSeq: 0 });
    }
    return members;
  }

  private resolveEffectiveHarness(conversationId: string, member: ConversationMemberRecord, threadId?: string | null): HarnessId {
    const convConfig = this.#store.getConversationRuntimeConfig(conversationId);
    const activeRoute = this.#sessionPool.getActiveRouteHarness(conversationId, threadId ?? null, member.partnerId, convConfig?.modelOverride);
    if (activeRoute) return activeRoute;
    return resolveEffectiveMemberHarness({ convConfig, partner: this.#store.getPartner(member.partnerId), member, hasExplicitMemberHarness: this.#explicitMemberHarnesses.has(`${conversationId}::${member.partnerId}`), catalogModels: this.#catalogModelsProvider?.(), smartRoutes: this.#sessionPool.smartRouteStore.listRoutes(), isSourceAvailable: this.#sessionPool.routeSourceAvailabilityCheck });
  }

  private assertValidThread(conversationId: string, threadId: string | null): void { if (threadId === null) return; const t = this.#store.getThread(threadId); if (!t || t.conversationId !== conversationId) throw new Error(`Thread ${threadId} not found in conversation ${conversationId}`); }

  private buildPromptWithThreadAnchor(conversationId: string, threadId: string | null, partnerId: string, prompt: string): string {
    if (threadId === null || this.#store.getPartnerScopeSession(conversationId, threadId, partnerId)) return prompt;
    const thread = this.#store.getThread(threadId);
    if (!thread) return prompt;
    return `[Thread "${thread.title}" rooted at message ${thread.threadRootId}: "${formatThreadSnippet(this.#store.getMessageById(thread.threadRootId)?.content ?? '')}"]\n\n${prompt}`;
  }
}

function safeInvoke(listener: (envelope: DaemonStreamEnvelope) => void, envelope: DaemonStreamEnvelope): void { try { listener(envelope); } catch { /* Isolate client stream subscriber failures. */ } }
