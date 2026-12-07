/**
 * Purpose: Coordinates Group Blackboard L0/Companion perception, /compact|/learn, rolling epochs, and post-turn E-seq recording.
 * Context: Bridges ConversationCoordinator/PartnerSessionPool with CompanionDistillerService, EpochStore, and 3-Layer Handoff Packets.
 * Exports/Usage: Export BlackboardCoordinator, BlackboardCoordinatorOptions, and PreTurnPerceptionWithBrief from './blackboard-coordinator.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/*, and ../db/sqlite-store.ts.
 */
import type { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type { HarnessId, SessionRole, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import {
  BLACKBOARD_HIGH_WATERMARK, assembleBlackboardOutboundPrompt, buildToolFootprintDigest,
  compactAndLearn, distillPreTurnIntent, estimateTokenCount,
  recordPostTurnEntry, shouldBypassL0Perception, type CompactAndLearnResult,
  type GroupBlackboardStore, type PerceptionPartnerInfo, type PreTurnPerceptionResult,
} from '../blackboard/index.ts';
import { computeContextTokensFromUsage } from '../blackboard/perception-distiller.ts';
import {
  EPOCH_HARD_ROLLOVER_TOKENS, EPOCH_SOFT_PREWARM_TOKENS, EPOCH_TAIL_VERBATIM_TURNS,
  shouldDistillConversation, type CompanionBriefResult, type CompanionDistillerService,
} from '../blackboard/companion-distiller.ts';
import { CompanionSessionStore } from '../blackboard/companion-session-store.ts';
import { buildConversationCompanionSnapshot } from '../blackboard/companion-snapshot.ts';
import { EpochStore, type SessionEpochRecord } from '../blackboard/epoch-store.ts';
import { buildEpochHandoffPacket, formatEpochHandoffPrompt, type EpochHandoffPacket } from '../blackboard/handoff-packet.ts';
import type { BlackboardDigestRecord, BlackboardPageResult } from '../blackboard/types.ts';
import type {
  ChatMessageRecord, ConversationBlackboardSnapshot, ConversationCompanionSnapshot,
  ConversationRecord, CreateBlackboardDigestInput, PatchBlackboardDigestInput, SenderKind,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  buildCreateDigestPatch,
  buildMutateDigestPatch,
  collectActiveGroupDigestHints,
  extractTouchedFiles,
  isEpochHydrationNeeded,
  runBeat1WithAsyncBackfill,
} from './blackboard-coordinator-helpers.ts';
import { getTurnExternalSessionId, getTurnPromptTokens, getTurnUsage } from './scope-turn-handler.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

export interface BlackboardCoordinatorOptions {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly orchestration: PartnerOrchestrationHub;
  readonly epochStore?: EpochStore;
  readonly companionDistiller?: CompanionDistillerService;
  readonly getSessionRole?: (conversationId: string, partnerId?: string) => SessionRole | undefined;
  readonly prewarmTokens?: number;
  readonly rolloverTokens?: number;
  readonly getPartnerDelegates?: (partnerId: string) => readonly string[] | undefined;
  readonly appendChatMessage: (input: {
    conversationId: string; threadId?: string | null; senderKind: SenderKind; senderId: string;
    content: string; mentions?: string[]; turnId?: string; meta?: Record<string, unknown>;
  }) => { message: ChatMessageRecord; deduplicated: boolean };
}

export interface PreTurnPerceptionWithBrief extends PreTurnPerceptionResult {
  readonly companionBrief?: CompanionBriefResult | null;
}

const SLASH_COMPACT_LEARN_RE = /^\/(?:compact|learn)(?:\s|$)/i;

export class BlackboardCoordinator {
  readonly #store: DaemonSqliteStore;
  readonly #blackboard: GroupBlackboardStore;
  readonly #orchestration: PartnerOrchestrationHub;
  readonly #epochStore: EpochStore;
  readonly #companionSessionStore: CompanionSessionStore;
  readonly #companionDistiller?: CompanionDistillerService;
  readonly #getSessionRole?: (conversationId: string, partnerId?: string) => SessionRole | undefined;
  readonly #prewarmTokens: number;
  readonly #rolloverTokens: number;
  readonly #getPartnerDelegates?: (partnerId: string) => readonly string[] | undefined;
  readonly #appendChatMessage: BlackboardCoordinatorOptions['appendChatMessage'];
  readonly #pendingWork = new Map<string, Promise<void>>();
  readonly #hydratedEpochIds = new Set<string>();
  readonly #pendingHandoffPrompts = new Map<string, string>();
  readonly #managedFootprints = new Map<string, Set<string>>();
  readonly #pendingTurnUserTexts = new Map<string, string>();

  constructor(options: BlackboardCoordinatorOptions) {
    this.#store = options.store;
    this.#blackboard = options.blackboardStore;
    this.#orchestration = options.orchestration;
    this.#epochStore = options.epochStore ?? new EpochStore(options.blackboardStore.db);
    this.#companionSessionStore = new CompanionSessionStore(options.blackboardStore.db);
    this.#companionDistiller = options.companionDistiller;
    this.#getSessionRole = options.getSessionRole;
    this.#prewarmTokens = options.prewarmTokens ?? EPOCH_SOFT_PREWARM_TOKENS;
    this.#rolloverTokens = options.rolloverTokens ?? EPOCH_HARD_ROLLOVER_TOKENS;
    this.#getPartnerDelegates = options.getPartnerDelegates;
    this.#appendChatMessage = options.appendChatMessage;
  }

  get epochStore(): EpochStore { return this.#epochStore; }
  get companionDistiller(): CompanionDistillerService | undefined { return this.#companionDistiller; }
  isCompactOrLearnCommand(content: string): boolean { return SLASH_COMPACT_LEARN_RE.test(content.trim()); }

  recordManagedHarnessFootprint(conversationId: string, touchedFiles: readonly string[]): void {
    if (!conversationId || touchedFiles.length === 0) return;
    let bucket = this.#managedFootprints.get(conversationId);
    if (!bucket) {
      bucket = new Set<string>();
      this.#managedFootprints.set(conversationId, bucket);
    }
    for (const file of touchedFiles) {
      const clean = file.trim();
      if (clean && bucket.size < 64) bucket.add(clean);
    }
  }

  private drainManagedHarnessFootprint(conversationId: string): string[] {
    const bucket = this.#managedFootprints.get(conversationId);
    if (!bucket) return [];
    this.#managedFootprints.delete(conversationId);
    return Array.from(bucket);
  }

  async awaitPendingRollovers(conversationId: string): Promise<void> {
    while (this.#pendingWork.has(conversationId)) {
      const pending = this.#pendingWork.get(conversationId);
      if (pending) await pending;
    }
    if (this.#companionDistiller) await this.#companionDistiller.drainConversation(conversationId);
  }

  async handleCompactOrLearnCommand(conversationId: string, threadId: string | null): Promise<CompactAndLearnResult> {
    await this.awaitPendingRollovers(conversationId);
    const conv = this.#store.getConversation(conversationId);
    if (conv) {
      for (const m of conv.members) {
        const active = this.#epochStore.getActiveEpoch(conversationId, m.partnerId);
        if (active) {
          const packet = this.buildHandoffPacket(conversationId, active.epochNo + 1);
          const endSeq = this.getLatestEntrySeq(conversationId);
          this.#epochStore.rotateEpoch({ conversationId, partnerId: m.partnerId, endEntrySeq: endSeq, handoffPacketJson: JSON.stringify(packet) });
        }
      }
    }
    const result = await compactAndLearn({ conversationId, store: this.#blackboard, force: true });
    const summary = result.compacted
      ? `Blackboard compacted: folded ${result.foldedCount} entries, kept ${result.keptCount}, patches=${result.patches.length}, lease_epoch=${result.newLeaseEpoch}.`
      : `Blackboard compact skipped: unarchived=${result.unarchivedCount}, lease_epoch=${result.newLeaseEpoch}.`;
    this.#appendChatMessage({ conversationId, threadId, senderKind: 'system', senderId: 'mbot-blackboard', content: summary, meta: { blackboardCompact: result } });
    return result;
  }

  async runPreTurnPerception(input: {
    conversation: ConversationRecord;
    threadId: string | null;
    userText: string;
    explicitMentions: readonly string[];
    rawMessageId?: string;
    sessionRole?: string;
  }): Promise<PreTurnPerceptionWithBrief> {
    const partners = this.buildPartnerInfoList(input.conversation);
    const distillMode = this.#blackboard.getConversationDistillMode(input.conversation.id);
    const sessionRole = input.sessionRole ?? this.#getSessionRole?.(input.conversation.id) ?? 'primary';
    if (shouldDistillConversation(sessionRole, distillMode)) {
      this.#pendingTurnUserTexts.set(input.conversation.id, input.userText);
    }
    let companionBrief: CompanionBriefResult | null = null;
    if (this.#companionDistiller && shouldDistillConversation(sessionRole, distillMode)) {
      const peerIndexHint = this.buildPeerIndexHint(input.conversation.cwd, input.conversation.id);
      companionBrief = await runBeat1WithAsyncBackfill({
        distiller: this.#companionDistiller,
        blackboard: this.#blackboard,
        pendingTurnUserTexts: this.#pendingTurnUserTexts,
        conversation: input.conversation,
        userText: input.userText,
        rawMessageId: input.rawMessageId,
        sessionRole,
        distillMode,
        peerIndexHint,
        knownPartnerIds: partners.map((p) => p.partnerId),
        mentions: input.explicitMentions,
      });
    }
    const gate = shouldBypassL0Perception({ text: input.userText, knownPartnerIds: partners.map((p) => p.partnerId), mentions: input.explicitMentions });
    if (gate.bypass) {
      return { bypassed: true, bypassReason: gate.reason, targetPartnerIds: input.explicitMentions, immediatePatches: [], perceivedIntent: '', companionBrief };
    }
    const result = await distillPreTurnIntent({
      conversationId: input.conversation.id, userText: input.userText, store: this.#blackboard,
      partners, explicitMentions: input.explicitMentions, applyPatches: true,
    });
    if (result.immediatePatches.some((p) => p.op === 'SUPERSEDE' || p.op === 'REVOKE')) {
      this.sweepStaleQueuedTasks(input.conversation, input.threadId);
    }
    return { ...result, companionBrief };
  }

  async rotateScopeEpochForHarnessSwitch(input: {
    conversationId: string;
    partnerId: string;
    previousHarness: HarnessId;
    nextHarness: HarnessId;
    reason?: string;
  }): Promise<{ previousEpoch: SessionEpochRecord; nextEpoch: SessionEpochRecord; packet: EpochHandoffPacket }> {
    await this.awaitPendingRollovers(input.conversationId);
    const previousEpoch = this.#epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.previousHarness);
    const packet = this.buildHandoffPacket(input.conversationId, previousEpoch.epochNo + 1);
    const endEntrySeq = this.getLatestEntrySeq(input.conversationId);
    const nextEpoch = this.#epochStore.rotateEpoch({
      conversationId: input.conversationId,
      partnerId: input.partnerId,
      endEntrySeq,
      handoffPacketJson: JSON.stringify(packet),
      harness: input.nextHarness,
      nextHarness: input.nextHarness,
    });
    this.#blackboard.incrementGroupLeaseEpoch(input.conversationId);
    this.#pendingHandoffPrompts.set(nextEpoch.id, formatEpochHandoffPrompt(packet));
    return { previousEpoch, nextEpoch, packet };
  }

  assembleOutboundPrompt(input: {
    conversationId: string;
    threadId?: string | null;
    partnerId: string;
    harness?: HarnessId;
    userText: string;
    perceivedIntent?: string;
    companionBrief?: CompanionBriefResult | null;
    hasActiveEngineSession?: boolean;
    forceFresh?: boolean;
    nowMs?: number;
    hotLeaseTtlMs?: number;
  }): string {
    const activeEpoch = this.#epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.harness);
    const persisted = this.#store.getPartnerScopeSession(input.conversationId, input.threadId ?? null, input.partnerId);
    const pendingHandoff = this.#pendingHandoffPrompts.get(activeEpoch.id);
    const forceFresh = Boolean(pendingHandoff) || Boolean(input.forceFresh);
    const hasActiveEngineSession = pendingHandoff ? false : (input.hasActiveEngineSession ?? Boolean(persisted?.externalSessionId));
    const handoffPrompt =
      pendingHandoff ?? this.resolveHandoffPromptIfTurnZero(input.conversationId, input.partnerId, activeEpoch, forceFresh);
    const assembled = assembleBlackboardOutboundPrompt({
      conversationId: input.conversationId, partnerId: input.partnerId, userText: input.userText,
      store: this.#blackboard, perceivedIntent: input.perceivedIntent, companionBrief: input.companionBrief,
      handoffPrompt, hasActiveEngineSession, forceFresh, nowMs: input.nowMs, hotLeaseTtlMs: input.hotLeaseTtlMs,
    });
    if (assembled.mode === 'snapshot' && handoffPrompt) {
      this.#hydratedEpochIds.add(activeEpoch.id);
      this.#pendingHandoffPrompts.delete(activeEpoch.id);
    }
    return assembled.prompt;
  }

  recordTurnCompletion(input: {
    conversationId: string;
    partnerId: string;
    harness?: HarnessId;
    settled: ActiveTurnTracker | null;
    replyText: string;
    suppressedNoReply: boolean;
    usage?: TurnUsageMetrics;
  }): void {
    const conv = this.#store.getConversation(input.conversationId);
    const activeEpoch = this.#epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.harness);
    this.#pendingHandoffPrompts.delete(activeEpoch.id);
    const cursor = this.#blackboard.getCursor(input.conversationId, input.partnerId);
    const prevTokens = Math.max(cursor?.estimatedTokens ?? 0, activeEpoch.contextTokens);
    const usage = input.usage ?? getTurnUsage(input.settled);
    const usageTokens = computeContextTokensFromUsage(usage);
    const deltaEstimate = (getTurnPromptTokens(input.settled) ?? 0) + estimateTokenCount(input.replyText);
    const contextTokens = usageTokens ?? (prevTokens + Math.max(1, deltaEstimate));
    const updatedEpoch =
      this.#epochStore.updateEpochTokens(activeEpoch.id, contextTokens, getTurnExternalSessionId(input.settled), undefined, input.harness) ??
      activeEpoch;

    const distillMode = this.#blackboard.getConversationDistillMode(input.conversationId);
    const sessionRole = this.#getSessionRole?.(input.conversationId, input.partnerId) ?? 'primary';
    const allowDistill = shouldDistillConversation(sessionRole, distillMode);
    if (!allowDistill) {
      this.#blackboard.upsertCursor({ conversationId: input.conversationId, partnerId: input.partnerId, estimatedTokens: contextTokens, lastTurnAtMs: Date.now() });
    } else {
      this.persistOrEnqueueBeat2({ ...input, cwd: conv?.cwd, contextTokens, deltaEstimate });
    }
    this.scheduleThresholdLifecycle(input.conversationId, input.partnerId, updatedEpoch, contextTokens, allowDistill);
  }

  private persistOrEnqueueBeat2(input: {
    conversationId: string; partnerId: string; settled: ActiveTurnTracker | null;
    replyText: string; suppressedNoReply: boolean; cwd?: string; contextTokens: number; deltaEstimate: number;
  }): void {
    const rawBytes = Buffer.byteLength(input.replyText, 'utf8');
    const managedFiles = this.drainManagedHarnessFootprint(input.conversationId);
    const touchedFiles = Array.from(new Set([...extractTouchedFiles(input.settled), ...managedFiles])).slice(0, 32);
    const summary = input.suppressedNoReply ? 'NO_REPLY (silent turn)' : input.replyText.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!this.#companionDistiller || input.suppressedNoReply) {
      recordPostTurnEntry(this.#blackboard, {
        conversationId: input.conversationId, actorId: input.partnerId, summary, cwd: input.cwd ?? null,
        rawMessageId: input.settled?.turnId, rawBytes, touchedFiles, updateCursorPartnerId: input.partnerId,
        contextTokens: input.contextTokens, deltaTokensEstimate: input.deltaEstimate,
      });
      return;
    }
    this.#blackboard.upsertCursor({
      conversationId: input.conversationId, partnerId: input.partnerId,
      estimatedTokens: input.contextTokens, lastTurnAtMs: Date.now(),
    });
    const pendingUserText = this.#pendingTurnUserTexts.get(input.conversationId);
    this.#pendingTurnUserTexts.delete(input.conversationId);
    const activeDigests = collectActiveGroupDigestHints(this.#blackboard, input.conversationId);
    const footprint = buildToolFootprintDigest({ summary: `${input.partnerId} turn`, rawBytes, touchedFiles });
    void this.#companionDistiller.enqueueBeat2PostTurn({
      conversationId: input.conversationId, actorId: input.partnerId, content: input.replyText,
      userText: pendingUserText, assistantReply: input.replyText,
      rawMessageId: input.settled?.turnId, cwd: input.cwd, toolFootprint: footprint, touchedFiles, activeDigests,
      coalesceKey: `${input.conversationId}:${input.partnerId}`,
      onDistilled: (payload) => {
        recordPostTurnEntry(this.#blackboard, {
          conversationId: input.conversationId, actorId: input.partnerId, summary: payload.fact,
          cwd: payload.cwd ?? input.cwd ?? null, fact: payload.fact, inferredIntent: payload.inferredIntent,
          rawMessageId: input.settled?.turnId, rawBytes, touchedFiles, updateCursorPartnerId: input.partnerId,
          contextTokens: input.contextTokens, deltaTokensEstimate: input.deltaEstimate,
        });
        if (payload.digestPatches && payload.digestPatches.length > 0) {
          try { this.#blackboard.applyDigestPatches(input.conversationId, payload.digestPatches); } catch { /* Non-fatal. */ }
        }
      },
    });
  }

  private scheduleThresholdLifecycle(
    conversationId: string, partnerId: string, epoch: SessionEpochRecord, contextTokens: number, allowDistill: boolean,
  ): void {
    const effectiveTokens = Math.max(contextTokens, epoch.contextTokens);
    if (effectiveTokens >= this.#rolloverTokens) {
      this.enqueueBackgroundWork(conversationId, () => this.performEpochRollover(conversationId, partnerId, epoch));
      return;
    }
    if (effectiveTokens >= this.#prewarmTokens && !epoch.handoffPacketJson) {
      this.enqueueBackgroundWork(conversationId, async () => {
        const packet = this.buildHandoffPacket(conversationId, epoch.epochNo + 1);
        this.#epochStore.savePrewarmedHandoff(epoch.id, JSON.stringify(packet));
      });
    }
    if (allowDistill && this.#blackboard.listEntries(conversationId, { archived: false }).length >= BLACKBOARD_HIGH_WATERMARK) {
      void compactAndLearn({ conversationId, store: this.#blackboard });
    }
  }

  private enqueueBackgroundWork(conversationId: string, fn: () => Promise<void>): void {
    const prev = this.#pendingWork.get(conversationId) ?? Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (this.#pendingWork.get(conversationId) === next) this.#pendingWork.delete(conversationId);
    });
    this.#pendingWork.set(conversationId, next);
  }

  private async performEpochRollover(conversationId: string, partnerId: string, epoch: SessionEpochRecord): Promise<void> {
    if (this.#companionDistiller) await this.#companionDistiller.drainConversation(conversationId);
    const activeNow = this.#epochStore.getActiveEpoch(conversationId, partnerId);
    if (!activeNow || activeNow.id !== epoch.id) return;
    const packetJson = JSON.stringify(this.buildHandoffPacket(conversationId, activeNow.epochNo + 1));
    const endEntrySeq = this.getLatestEntrySeq(conversationId);
    this.#epochStore.rotateEpoch({ conversationId, partnerId, endEntrySeq, handoffPacketJson: packetJson });
    this.#blackboard.incrementGroupLeaseEpoch(conversationId);
  }

  private resolveHandoffPromptIfTurnZero(
    conversationId: string, partnerId: string, activeEpoch: SessionEpochRecord, forceFresh?: boolean,
  ): string | undefined {
    if (activeEpoch.epochNo <= 0 || this.#hydratedEpochIds.has(activeEpoch.id) || activeEpoch.contextTokens > 0) return undefined;
    const groupEpoch = this.#blackboard.getGroupLeaseEpoch(conversationId);
    const cursor = this.#blackboard.getCursor(conversationId, partnerId);
    if (!isEpochHydrationNeeded(cursor, groupEpoch, forceFresh)) return undefined;
    const prevClosed = this.#epochStore.listEpochs(conversationId, partnerId).filter((e) => e.status === 'closed').pop();
    let packet: EpochHandoffPacket | undefined;
    if (prevClosed?.handoffPacketJson) {
      try { packet = JSON.parse(prevClosed.handoffPacketJson) as EpochHandoffPacket; } catch { packet = undefined; }
    }
    return formatEpochHandoffPrompt(packet ?? this.buildHandoffPacket(conversationId, activeEpoch.epochNo));
  }

  private buildHandoffPacket(conversationId: string, epochNo: number): EpochHandoffPacket {
    const digests = [
      ...this.#blackboard.listDigests({ scopeType: 'global', status: 'active' }),
      ...this.#blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
      ...this.#blackboard.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
    ];
    const entries = this.#blackboard.listEntries(conversationId, { archived: false, limit: 30, order: 'desc' }).reverse();
    const recentTurns = this.#blackboard.listRecentRawMessages(conversationId, EPOCH_TAIL_VERBATIM_TURNS).map((m) => ({
      role: m.senderKind, actor: m.senderId, content: m.content, rawMessageId: m.id,
    }));
    return buildEpochHandoffPacket({ epochNo, digests, entries, recentTurns, tailTurnsLimit: EPOCH_TAIL_VERBATIM_TURNS });
  }

  private getLatestEntrySeq(conversationId: string): number {
    const latest = this.#blackboard.listEntries(conversationId, { limit: 1, order: 'desc' });
    return latest[0]?.entrySeq ?? 0;
  }

  private buildPeerIndexHint(cwd: string, excludeConversationId: string): string | undefined {
    const peers = this.#blackboard.queryPeerActivityIndex({ cwd, excludeConversationId, limit: 5 });
    if (peers.length === 0) return undefined;
    return peers.map((p) => `${p.partnerId}@${p.conversationTitle}: ${p.fact ?? p.summary}`).join(' | ');
  }

  getConversationBlackboard(conversationId: string): ConversationBlackboardSnapshot {
    this.requireConversation(conversationId);
    const unarchived = this.#blackboard.listEntries(conversationId, { archived: false, order: 'asc' });
    return {
      conversationId, leaseEpoch: this.#blackboard.getGroupLeaseEpoch(conversationId), unarchivedCount: unarchived.length,
      digests: {
        global: this.#blackboard.listDigests({ scopeType: 'global', status: 'active' }),
        workspace: this.#blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
        group: this.#blackboard.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
      },
      entries: unarchived, cursors: this.#blackboard.listCursors(conversationId),
    };
  }

  getConversationCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot {
    this.requireConversation(conversationId);
    return buildConversationCompanionSnapshot({
      conversationId,
      blackboard: this.#blackboard,
      sessionStore: this.#companionSessionStore,
    });
  }

  pageBlackboardEntries(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): BlackboardPageResult {
    this.requireConversation(input.conversationId);
    return this.#blackboard.pageEntries(input.conversationId, input);
  }

  createBlackboardDigest(input: CreateBlackboardDigestInput): BlackboardDigestRecord[] {
    this.requireConversation(input.conversationId);
    return this.#blackboard.applyDigestPatches(input.conversationId, [buildCreateDigestPatch(input)]);
  }

  patchBlackboardDigest(input: PatchBlackboardDigestInput): BlackboardDigestRecord[] {
    this.requireConversation(input.conversationId);
    return this.#blackboard.applyDigestPatches(input.conversationId, [buildMutateDigestPatch(input)]);
  }

  compactConversationBlackboard(conversationId: string, options?: { force?: boolean }): Promise<CompactAndLearnResult> {
    this.requireConversation(conversationId);
    return compactAndLearn({ conversationId, store: this.#blackboard, force: options?.force ?? true });
  }

  private requireConversation(conversationId: string): ConversationRecord {
    const conv = this.#store.getConversation(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
    return conv;
  }

  private buildPartnerInfoList(conversation: ConversationRecord): PerceptionPartnerInfo[] {
    return conversation.members.map((m) => {
      const reg = this.#store.getPartner(m.partnerId);
      const delegatesTo = reg?.delegatesTo ?? this.#getPartnerDelegates?.(m.partnerId);
      return { partnerId: m.partnerId, name: reg?.name ?? m.partnerId, description: reg?.description, role: m.role, ...(delegatesTo ? { delegatesTo } : {}) };
    });
  }

  private sweepStaleQueuedTasks(conversation: ConversationRecord, threadId: string | null): void {
    for (const member of conversation.members) {
      const scopeKey = buildScopeKey(conversation.id, threadId, member.partnerId);
      const status = this.#orchestration.getQueueStatus(scopeKey);
      for (const item of status.items) this.#orchestration.cancelQueuedMessage(scopeKey, item.messageId);
    }
  }
}
