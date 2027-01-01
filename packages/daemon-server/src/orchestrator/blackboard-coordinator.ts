/**
 * Purpose: Coordinates Group Blackboard L0/Companion perception, /compact|/learn, rolling epochs, and post-turn E-seq recording.
 * Context: Bridges ConversationCoordinator/PartnerSessionPool with CompanionDistillerService, EpochStore, and 3-Layer Handoff Packets.
 * Exports/Usage: Export BlackboardCoordinator, BlackboardCoordinatorOptions, and PreTurnPerceptionWithBrief from './blackboard-coordinator.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/*, and ../db/sqlite-store.ts.
 */
import { matchesCompanionScopeKey, normalizeThreadId, threadScopeKey } from '../blackboard/thread-scope-helpers.ts';
import type { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type { HarnessId, SessionRole, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import {
  BLACKBOARD_HIGH_WATERMARK, PartnerMemoryStore, assembleBlackboardOutboundPrompt, buildToolFootprintDigest,
  compactAndLearn, distillPreTurnIntent, persistBeat2RichEntries,
  recordPostTurnEntry, shouldBypassL0Perception, type CompactAndLearnResult,
  type GroupAffairsStore, type GroupBlackboardStore, type PerceptionPartnerInfo, type PreTurnPerceptionResult,
} from '../blackboard/index.ts';
import {
  shouldDistillConversation, type Beat2DistilledPayload, type CompanionBriefResult, type CompanionDistillerService,
} from '../blackboard/companion-distiller.ts';
import type { GroupRosterActiveTurn } from '../blackboard/group-roster-formatter.ts';
import type { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import { CompanionSessionStore } from '../blackboard/companion-session-store.ts';
import { buildConversationCompanionSnapshot } from '../blackboard/companion-snapshot.ts';
import { EpochStore, type SessionEpochRecord } from '../blackboard/epoch-store.ts';
import { formatEpochHandoffPrompt, type EpochHandoffMeta, type EpochHandoffPacket } from '../blackboard/handoff-packet.ts';
import type { BlackboardDigestRecord, BlackboardPageResult } from '../blackboard/types.ts';
import type {
  ChatMessageRecord, ConversationBlackboardSnapshot, ConversationCompanionSnapshot,
  ConversationRecord, CreateBlackboardDigestInput, DispatchJobRecord, ManagedHarnessRunRecord, PatchBlackboardDigestInput, SenderKind,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  HARNESS_SWITCH_DRAIN_TIMEOUT_MS, applyMainDigestPatches, awaitWithFailOpenTimeout, buildConversationBlackboardSnapshot, buildCoordinatorHandoffPacket,
  buildCreateDigestPatch, buildMutateDigestPatch, collectActiveAffairHints, collectActiveGroupDigestHints, extractTouchedFiles,
  finalizeCoordinatorOutboundPrompt, mirrorSourceSessionTurnToParentGroup, recordDeterministicTurnEntry, resolveCoordinatorRosterBlock, runBeat1WithAsyncBackfill,
} from './blackboard-coordinator-helpers.ts';
import {
  commitEpochHandoffClaim, emitEpochRolloverNotice, preparePreTurnEpochAndHandoff, releaseEpochHandoffClaim,
  type AssembleCoordinatorOutboundInput, type AssembleCoordinatorOutboundResult,
} from './epoch-rollover-helper.ts';
import { EpochRolloverRuntime } from './epoch-rollover-runtime.ts';
import { resolveTurnEpochUsageAndSync } from './epoch-usage-helper.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

export type { AssembleCoordinatorOutboundInput, AssembleCoordinatorOutboundResult };

export interface BlackboardCoordinatorOptions {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly orchestration: PartnerOrchestrationHub;
  readonly epochStore?: EpochStore;
  readonly affairsStore?: GroupAffairsStore;
  readonly workflowStore?: GroupWorkflowStore;
  readonly partnerMemoryStore?: PartnerMemoryStore;
  readonly companionDistiller?: CompanionDistillerService;
  readonly getSessionRole?: (conversationId: string, partnerId?: string) => SessionRole | undefined;
  readonly rollover?: EpochRolloverRuntime;
  readonly idleRolloverMinTokens?: number;
  readonly claudeRolloverProfile?: import('./epoch-rollover-policy.ts').ClaudeRolloverProfile;
  readonly prewarmTokens?: number;
  readonly rolloverTokens?: number;
  readonly harnessSwitchDrainTimeoutMs?: number;
  readonly stateDir?: string;
  readonly getPartnerDelegates?: (partnerId: string) => readonly string[] | undefined;
  readonly getDispatchJobs?: (conversationId: string) => readonly DispatchJobRecord[];
  readonly getManagedRuns?: (conversationId: string) => readonly ManagedHarnessRunRecord[];
  readonly getActiveTurns?: (conversationId: string) => readonly GroupRosterActiveTurn[];
  readonly appendChatMessage: (input: {
    conversationId: string; threadId?: string | null; senderKind: SenderKind; senderId: string;
    content: string; mentions?: string[]; clientMsgId?: string; turnId?: string; meta?: Record<string, unknown>;
    beforeMessageId?: string;
  }) => { message: ChatMessageRecord; deduplicated: boolean };
}

export interface PreTurnPerceptionWithBrief extends PreTurnPerceptionResult {
  readonly companionBrief?: CompanionBriefResult | null;
}

const SLASH_COMPACT_LEARN_RE = /^\/(?:compact|learn)(?:\s|$)/i;
const SKIP_DETERMINISTIC_ORIGINS = new Set<string>(['routine', 'system', 'companion']);

function shouldSkipBlackboardTurnEntry(conv: ConversationRecord | undefined): boolean {
  const meta = conv?.meta;
  if (!meta) return false;
  if (meta.ephemeral === true) return true;
  return typeof meta.origin === 'string' && SKIP_DETERMINISTIC_ORIGINS.has(meta.origin);
}

export class BlackboardCoordinator {
  readonly #store: DaemonSqliteStore;
  readonly #blackboard: GroupBlackboardStore;
  readonly #orchestration: PartnerOrchestrationHub;
  readonly #epochStore: EpochStore;
  readonly #companionSessionStore: CompanionSessionStore;
  readonly #partnerMemoryStore: PartnerMemoryStore;
  readonly #companionDistiller?: CompanionDistillerService;
  #affairsStore?: GroupAffairsStore;
  #workflowStore?: GroupWorkflowStore;
  readonly #getSessionRole?: (conversationId: string, partnerId?: string) => SessionRole | undefined;
  readonly #rollover: EpochRolloverRuntime; readonly #harnessSwitchDrainTimeoutMs: number;
  readonly #stateDir?: string;
  readonly #getPartnerDelegates?: (partnerId: string) => readonly string[] | undefined;
  #getDispatchJobs?: BlackboardCoordinatorOptions['getDispatchJobs'];
  #getManagedRuns?: BlackboardCoordinatorOptions['getManagedRuns'];
  readonly #getActiveTurns?: BlackboardCoordinatorOptions['getActiveTurns'];
  readonly #rosterFingerprints = new Map<string, string>();
  readonly #appendChatMessage: BlackboardCoordinatorOptions['appendChatMessage'];
  readonly #pendingWork = new Map<string, Promise<void>>();
  readonly #hydratedEpochIds = new Set<string>();
  readonly #pendingHandoffPrompts = new Map<string, string>();
  readonly #claimedHandoffTokens = new Map<string, string>();
  readonly #notifiedRolloverKeys = new Set<string>();
  readonly #managedFootprints = new Map<string, Set<string>>();
  readonly #pendingTurnUserTexts = new Map<string, string>();

  constructor(options: BlackboardCoordinatorOptions) {
    this.#store = options.store;
    this.#blackboard = options.blackboardStore;
    this.#orchestration = options.orchestration;
    this.#epochStore = options.epochStore ?? new EpochStore(options.blackboardStore.db);
    this.#companionSessionStore = new CompanionSessionStore(options.blackboardStore.db);
    this.#partnerMemoryStore = options.partnerMemoryStore ?? new PartnerMemoryStore(options.blackboardStore.db);
    this.#companionDistiller = options.companionDistiller;
    this.#affairsStore = options.affairsStore;
    this.#workflowStore = options.workflowStore;
    this.#getSessionRole = options.getSessionRole;
    this.#rollover = options.rollover ?? new EpochRolloverRuntime(options);
    this.#harnessSwitchDrainTimeoutMs = options.harnessSwitchDrainTimeoutMs ?? HARNESS_SWITCH_DRAIN_TIMEOUT_MS;
    this.#stateDir = options.stateDir;
    this.#getPartnerDelegates = options.getPartnerDelegates;
    this.#getDispatchJobs = options.getDispatchJobs; this.#getManagedRuns = options.getManagedRuns; this.#getActiveTurns = options.getActiveTurns;
    this.#appendChatMessage = options.appendChatMessage;
  }

  get epochStore(): EpochStore { return this.#epochStore; }
  get partnerMemoryStore(): PartnerMemoryStore { return this.#partnerMemoryStore; }
  get companionDistiller(): CompanionDistillerService | undefined { return this.#companionDistiller; }
  setAffairsStore(affairsStore?: GroupAffairsStore): void { this.#affairsStore = affairsStore; }
  setWorkflowStore(workflowStore?: GroupWorkflowStore): void { this.#workflowStore = workflowStore; }
  setDispatchJobsProvider(provider?: BlackboardCoordinatorOptions['getDispatchJobs']): void { this.#getDispatchJobs = provider; }
  setManagedRunsProvider(provider?: BlackboardCoordinatorOptions['getManagedRuns']): void { this.#getManagedRuns = provider; }
  isCompactOrLearnCommand(content: string): boolean { return SLASH_COMPACT_LEARN_RE.test(content.trim()); }

  recordManagedHarnessFootprint(conversationId: string, touchedFiles: readonly string[], threadId?: string | null): void {
    const key = threadScopeKey(conversationId, threadId);
    if (!conversationId || touchedFiles.length === 0) return;
    let bucket = this.#managedFootprints.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      this.#managedFootprints.set(key, bucket);
    }
    for (const file of touchedFiles) {
      const clean = file.trim();
      if (clean && bucket.size < 64) bucket.add(clean);
    }
  }

  private drainManagedHarnessFootprint(key: string): string[] {
    const bucket = this.#managedFootprints.get(key);
    if (!bucket) return [];
    this.#managedFootprints.delete(key);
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
        const active = this.#epochStore.getActiveEpoch(conversationId, m.partnerId, threadId);
        if (active) {
          const packet = this.buildHandoffPacket(conversationId, active.epochNo + 1, threadId, { reason: 'compact_epoch_bump' });
          const endSeq = this.getLatestEntrySeq(conversationId, threadId);
          this.#epochStore.rotateEpoch({ conversationId, threadId, partnerId: m.partnerId, endEntrySeq: endSeq, handoffPacketJson: JSON.stringify(packet) });
        }
      }
    }
    const result = await this.#compactBoard(conversationId, true, threadId);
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
      this.#pendingTurnUserTexts.set(threadScopeKey(input.conversation.id, input.threadId), input.userText);
    }
    let companionBrief: CompanionBriefResult | null = null;
    if (this.#companionDistiller && shouldDistillConversation(sessionRole, distillMode)) {
      const peerIndexHint = this.buildPeerIndexHint(input.conversation.cwd, input.conversation.id);
      companionBrief = await runBeat1WithAsyncBackfill({
        distiller: this.#companionDistiller, blackboard: this.#blackboard, pendingTurnUserTexts: this.#pendingTurnUserTexts,
        conversation: input.conversation, threadId: input.threadId, userText: input.userText, rawMessageId: input.rawMessageId,
        sessionRole, distillMode, peerIndexHint, knownPartnerIds: partners.map((p) => p.partnerId), mentions: input.explicitMentions,
      });
    }
    const gate = shouldBypassL0Perception({ text: input.userText, knownPartnerIds: partners.map((p) => p.partnerId), mentions: input.explicitMentions });
    if (gate.bypass) {
      return { bypassed: true, bypassReason: gate.reason, targetPartnerIds: input.explicitMentions, immediatePatches: [], perceivedIntent: '', companionBrief };
    }
    const result = await distillPreTurnIntent({
      conversationId: input.conversation.id, threadId: input.threadId, userText: input.userText, store: this.#blackboard,
      partners, explicitMentions: input.explicitMentions, applyPatches: !normalizeThreadId(input.threadId),
    });
    if (result.immediatePatches.some((p) => p.op === 'SUPERSEDE' || p.op === 'REVOKE')) {
      this.sweepStaleQueuedTasks(input.conversation, input.threadId);
    }
    return { ...result, companionBrief };
  }

  async rotateScopeEpochForHarnessSwitch(input: {
    conversationId: string; threadId?: string | null;
    partnerId: string;
    previousHarness: HarnessId;
    nextHarness: HarnessId;
    reason?: string;
  }): Promise<{ previousEpoch: SessionEpochRecord; nextEpoch: SessionEpochRecord; packet: EpochHandoffPacket }> {
    await awaitWithFailOpenTimeout(this.awaitPendingRollovers(input.conversationId), this.#harnessSwitchDrainTimeoutMs);
    const previousEpoch = this.#epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.previousHarness, input.threadId);
    const packet = this.buildHandoffPacket(input.conversationId, previousEpoch.epochNo + 1, input.threadId, {
      reason: input.reason ?? 'harness_switch', fromHarness: input.previousHarness, toHarness: input.nextHarness,
    });
    const endEntrySeq = this.getLatestEntrySeq(input.conversationId, input.threadId);
    const nextEpoch = this.#epochStore.rotateEpoch({
      conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, endEntrySeq,
      handoffPacketJson: JSON.stringify(packet), harness: input.nextHarness, nextHarness: input.nextHarness,
    });
    this.#blackboard.incrementGroupLeaseEpoch(input.conversationId, input.threadId);
    this.#claimedHandoffTokens.delete(previousEpoch.id); this.#pendingHandoffPrompts.delete(previousEpoch.id);
    this.#pendingHandoffPrompts.set(nextEpoch.id, formatEpochHandoffPrompt(packet));
    return { previousEpoch, nextEpoch, packet };
  }

  assembleOutboundPrompt(input: AssembleCoordinatorOutboundInput): string {
    return this.assembleOutboundPromptWithMeta(input).prompt;
  }

  assembleOutboundPromptWithMeta(input: AssembleCoordinatorOutboundInput): AssembleCoordinatorOutboundResult {
    const limits = this.#rollover.resolve(input);
    const prep = preparePreTurnEpochAndHandoff({
      store: this.#store, blackboard: this.#blackboard, epochStore: this.#epochStore,
      hydratedEpochIds: this.#hydratedEpochIds, pendingHandoffPrompts: this.#pendingHandoffPrompts,
      claimedHandoffTokens: this.#claimedHandoffTokens, notifiedRolloverKeys: this.#notifiedRolloverKeys,
      rolloverTokens: limits.hardRolloverTokens, idleRolloverMinTokens: limits.idleRolloverMinTokens,
      hotLeaseIdleMs: this.#rollover.leasePolicy?.hotLeaseIdleMs, appendChatMessage: this.#appendChatMessage,
      buildHandoffPacket: (epochNo, meta) => this.buildHandoffPacket(input.conversationId, epochNo, input.threadId, meta, input.nowMs),
      getLatestEntrySeq: () => this.getLatestEntrySeq(input.conversationId, input.threadId),
    }, input);
    const assembled = assembleBlackboardOutboundPrompt({
      conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, userText: input.userText,
      store: this.#blackboard, perceivedIntent: input.perceivedIntent, companionBrief: input.companionBrief,
      handoffPrompt: prep.handoffPrompt, hasActiveEngineSession: prep.hasActiveEngineSession, forceFresh: prep.forceFresh,
      nowMs: input.nowMs, hotLeaseTtlMs: input.hotLeaseTtlMs,
      affairs: this.#affairsStore?.listAffairs(input.conversationId),
      workflow: this.#workflowStore?.getWorkflowSnapshot(input.conversationId),
      sinceMs: prep.sinceMs,
      resolveRosterBlock: (mode) => resolveCoordinatorRosterBlock({ store: this.#store, conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, mode, fingerprints: this.#rosterFingerprints, getPartnerDelegates: this.#getPartnerDelegates, getDispatchJobs: this.#getDispatchJobs, getActiveTurns: this.#getActiveTurns }),
    });
    const prompt = finalizeCoordinatorOutboundPrompt({ prompt: assembled.prompt, store: this.#store, memoryStore: this.#partnerMemoryStore, conversationId: input.conversationId, partnerId: input.partnerId });
    return { prompt, forceFresh: prep.forceFresh, mode: assembled.mode, handoffInjected: Boolean(prep.handoffPrompt && assembled.mode === 'snapshot'), epochId: prep.activeEpoch.id, ...(prep.handoffClaimToken ? { handoffClaimToken: prep.handoffClaimToken } : {}) };
  }

  commitEpochHandoffDelivery(epochId: string, claimToken?: string): boolean { return commitEpochHandoffClaim({ hydratedEpochIds: this.#hydratedEpochIds, pendingHandoffPrompts: this.#pendingHandoffPrompts, claimedHandoffTokens: this.#claimedHandoffTokens }, epochId, claimToken); }
  releaseEpochHandoffClaim(epochId: string, claimToken: string): boolean { return releaseEpochHandoffClaim({ hydratedEpochIds: this.#hydratedEpochIds, claimedHandoffTokens: this.#claimedHandoffTokens }, epochId, claimToken); }

  recordTurnCompletion(input: {
    conversationId: string; threadId?: string | null; partnerId: string;
    harness?: HarnessId; modelId?: string;
    settled: ActiveTurnTracker | null;
    replyText: string;
    suppressedNoReply: boolean;
    usage?: TurnUsageMetrics;
  }): void {
    const conv = this.#store.getConversation(input.conversationId);
    const { activeEpoch: updatedEpoch, contextTokens, deltaEstimate, contextWindow } = resolveTurnEpochUsageAndSync({
      epochStore: this.#epochStore, blackboard: this.#blackboard, store: this.#store, stateDir: this.#stateDir,
      conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, harness: input.harness,
      settled: input.settled, replyText: input.replyText, explicitUsage: input.usage,
      getLatestEntrySeq: () => this.getLatestEntrySeq(input.conversationId, input.threadId),
      buildHandoffPacket: (epochNo) => this.buildHandoffPacket(input.conversationId, epochNo, input.threadId),
    });
    if (!this.#claimedHandoffTokens.has(updatedEpoch.id) && !this.#pendingHandoffPrompts.has(updatedEpoch.id)) {
      this.#hydratedEpochIds.add(updatedEpoch.id);
    }

    const distillMode = this.#blackboard.getConversationDistillMode(input.conversationId);
    const sessionRole = this.#getSessionRole?.(input.conversationId, input.partnerId) ?? 'primary';
    const allowDistill = shouldDistillConversation(sessionRole, distillMode);
    if (shouldSkipBlackboardTurnEntry(conv)) {
      this.drainManagedHarnessFootprint(threadScopeKey(input.conversationId, input.threadId));
    } else if (!allowDistill || !this.#companionDistiller || input.suppressedNoReply) {
      recordDeterministicTurnEntry({
        blackboard: this.#blackboard, conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
        settled: input.settled, managedFiles: this.drainManagedHarnessFootprint(threadScopeKey(input.conversationId, input.threadId)),
        replyText: input.replyText, suppressedNoReply: input.suppressedNoReply, cwd: conv?.cwd, contextTokens, deltaEstimate,
      });
    } else {
      this.enqueueDistilledBeat2({ ...input, cwd: conv?.cwd, contextTokens, deltaEstimate, distiller: this.#companionDistiller });
    }
    mirrorSourceSessionTurnToParentGroup({
      store: this.#store, blackboard: this.#blackboard, conv, ...input, contextTokens, deltaEstimate,
    });
    this.scheduleThresholdLifecycle(updatedEpoch, allowDistill, this.#rollover.resolve(input, contextWindow));
  }

  private enqueueDistilledBeat2(input: {
    conversationId: string; threadId?: string | null; partnerId: string; settled: ActiveTurnTracker | null;
    replyText: string; suppressedNoReply: boolean; cwd?: string; contextTokens: number; deltaEstimate: number; distiller: CompanionDistillerService;
  }): void {
    const key = threadScopeKey(input.conversationId, input.threadId);
    const managedFiles = this.drainManagedHarnessFootprint(key);
    const rawBytes = Buffer.byteLength(input.replyText, 'utf8');
    const touchedFiles = Array.from(new Set([...extractTouchedFiles(input.settled), ...managedFiles])).slice(0, 32);
    this.#blackboard.upsertCursor({ conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, estimatedTokens: input.contextTokens, lastTurnAtMs: Date.now() });
    const pendingUserText = this.#pendingTurnUserTexts.get(key);
    this.#pendingTurnUserTexts.delete(key);
    const activeDigests = collectActiveGroupDigestHints(this.#blackboard, input.conversationId);
    const activeAffairs = collectActiveAffairHints(this.#affairsStore, input.conversationId);
    const footprint = buildToolFootprintDigest({ summary: `${input.partnerId} turn`, rawBytes, touchedFiles });
    void input.distiller.enqueueBeat2PostTurn({
      conversationId: input.conversationId, threadId: input.threadId, actorId: input.partnerId, content: input.replyText,
      userText: pendingUserText, assistantReply: input.replyText,
      rawMessageId: input.settled?.turnId, cwd: input.cwd, toolFootprint: footprint, touchedFiles, activeDigests,
      ...(activeAffairs.length > 0 ? { activeAffairs } : {}),
      coalesceKey: `${key}:${input.partnerId}`,
      onDistilled: (payload) => this.persistDistilledBeat2(input, rawBytes, touchedFiles, pendingUserText, payload),
    });
  }

  private persistDistilledBeat2(
    input: {
      conversationId: string; threadId?: string | null; partnerId: string; settled: ActiveTurnTracker | null;
      replyText: string; cwd?: string; contextTokens: number; deltaEstimate: number;
    },
    rawBytes: number, touchedFiles: readonly string[], pendingUserText: string | undefined, payload: Beat2DistilledPayload,
  ): void {
    const conv = this.#store.getConversation(input.conversationId);
    if (!conv || conv.trashedAt !== null) return;
    const cwd = payload.cwd ?? input.cwd ?? null;
    const rawMessageId = input.settled?.turnId ?? null;
    if (this.#affairsStore) {
      this.#persistRichBeat2(this.#affairsStore, input, { rawBytes, touchedFiles, pendingUserText, payload, cwd, rawMessageId });
    } else {
      recordPostTurnEntry(this.#blackboard, {
        conversationId: input.conversationId, threadId: input.threadId, actorId: input.partnerId, summary: payload.fact,
        cwd, fact: payload.fact, inferredIntent: payload.inferredIntent, rawMessageId: rawMessageId ?? undefined,
        rawBytes, touchedFiles, updateCursorPartnerId: input.partnerId,
        contextTokens: input.contextTokens, deltaTokensEstimate: input.deltaEstimate,
      });
    }
    applyMainDigestPatches(this.#blackboard, input, payload);
  }

  #persistRichBeat2(
    affairsStore: GroupAffairsStore,
    input: { conversationId: string; threadId?: string | null; partnerId: string; replyText: string; contextTokens: number },
    meta: { rawBytes: number; touchedFiles: readonly string[]; pendingUserText?: string; payload: Beat2DistilledPayload; cwd: string | null; rawMessageId: string | null },
  ): void {
    const { payload } = meta;
    const res = persistBeat2RichEntries({
      store: this.#blackboard, affairsStore, conversationId: input.conversationId, threadId: input.threadId, actorId: input.partnerId,
      fact: payload.fact, inferredIntent: payload.inferredIntent, anchors: payload.anchors, normalized: payload.normalized,
      corrections: payload.corrections, userText: payload.userText ?? meta.pendingUserText,
      assistantReply: payload.assistantReply ?? input.replyText, rawMessageId: meta.rawMessageId, rawBytes: meta.rawBytes,
      cwd: meta.cwd, touchedFiles: meta.touchedFiles, items: payload.items, affairPatches: payload.affairPatches,
    });
    const lastSeq = res.entries[res.entries.length - 1]?.entrySeq;
    if (lastSeq === undefined) return;
    this.#blackboard.upsertCursor({
      conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
      lastSeenEntrySeq: lastSeq, estimatedTokens: input.contextTokens, lastTurnAtMs: Date.now(),
    });
  }

  private scheduleThresholdLifecycle(
    epoch: SessionEpochRecord, allowDistill: boolean, limits: ReturnType<EpochRolloverRuntime['resolve']>,
  ): void {
    const { conversationId, partnerId, threadId, contextTokens: effectiveTokens } = epoch;
    if (effectiveTokens >= limits.hardRolloverTokens) {
      this.enqueueBackgroundWork(conversationId, () => this.performEpochRollover(conversationId, partnerId, epoch, threadId));
      return;
    }
    if (effectiveTokens >= limits.softPrewarmTokens && !epoch.handoffPacketJson) {
      this.enqueueBackgroundWork(conversationId, async () => {
        const packet = this.buildHandoffPacket(conversationId, epoch.epochNo + 1, threadId, { reason: 'token_watermark' });
        this.#epochStore.savePrewarmedHandoff(epoch.id, JSON.stringify(packet));
      });
    }
    if (allowDistill && this.#blackboard.listEntries(conversationId, { threadId, ownOnly: true, archived: false }).length >= BLACKBOARD_HIGH_WATERMARK) {
      void this.#compactBoard(conversationId, false, threadId);
    }
  }

  private enqueueBackgroundWork(conversationId: string, fn: () => Promise<void>): void {
    const prev = this.#pendingWork.get(conversationId) ?? Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (this.#pendingWork.get(conversationId) === next) this.#pendingWork.delete(conversationId);
    });
    this.#pendingWork.set(conversationId, next);
  }

  private async performEpochRollover(
    conversationId: string, partnerId: string, epoch: SessionEpochRecord, threadId: string | null = null,
  ): Promise<void> {
    if (this.#companionDistiller) await this.#companionDistiller.drainConversation(conversationId);
    const activeNow = this.#epochStore.getActiveEpoch(conversationId, partnerId, threadId);
    if (!activeNow || activeNow.id !== epoch.id) return;
    const previousTokens = Math.max(activeNow.contextTokens, epoch.contextTokens);
    const packetJson = JSON.stringify(this.buildHandoffPacket(conversationId, activeNow.epochNo + 1, threadId, { reason: 'token_watermark' }));
    const endEntrySeq = this.getLatestEntrySeq(conversationId, threadId);
    const nextEpoch = this.#epochStore.rotateEpoch({ conversationId, threadId, partnerId, endEntrySeq, handoffPacketJson: packetJson });
    const currentGroupEpoch = this.#blackboard.getGroupLeaseEpoch(conversationId, threadId);
    this.#blackboard.upsertCursor({ conversationId, threadId, partnerId, leaseEpoch: currentGroupEpoch, estimatedTokens: 0 });
    if (previousTokens > 0) {
      emitEpochRolloverNotice({
        appendChatMessage: this.#appendChatMessage, notifiedKeys: this.#notifiedRolloverKeys,
        conversationId, threadId, partnerId, epochNo: nextEpoch.epochNo, reason: 'token_watermark', previousTokens,
      });
    }
  }

  private buildHandoffPacket(conversationId: string, epochNo: number, threadId?: string | null, handoffMeta?: EpochHandoffMeta, nowMs?: number): EpochHandoffPacket {
    return buildCoordinatorHandoffPacket({
      blackboard: this.#blackboard, affairsStore: this.#affairsStore, workflowStore: this.#workflowStore,
      conversationId, threadId, epochNo, handoffMeta, nowMs, managedRuns: this.#getManagedRuns?.(conversationId),
    });
  }
  private getLatestEntrySeq(conversationId: string, threadId?: string | null): number {
    return this.#blackboard.listEntries(conversationId, { threadId, limit: 1, order: 'desc' })[0]?.entrySeq ?? 0;
  }
  private buildPeerIndexHint(cwd: string, excludeConversationId: string): string | undefined {
    const peers = this.#blackboard.queryPeerActivityIndex({ cwd, excludeConversationId, limit: 5 });
    return peers.length === 0 ? undefined : peers.map((p) => `${p.partnerId}@${p.conversationTitle}: ${p.fact ?? p.summary}`).join(' | ');
  }
  getConversationBlackboard(conversationId: string): ConversationBlackboardSnapshot { this.requireConversation(conversationId); return buildConversationBlackboardSnapshot(this.#blackboard, conversationId); }
  getConversationCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot { const conv = this.requireConversation(conversationId); return buildConversationCompanionSnapshot({ conversationId, trashed: conv.trashedAt !== null, blackboard: this.#blackboard, sessionStore: this.#companionSessionStore }); }
  async clearConversation(conversationId: string): Promise<void> {
    for (const key of [...this.#pendingTurnUserTexts.keys()]) if (matchesCompanionScopeKey(key, conversationId)) this.#pendingTurnUserTexts.delete(key);
    for (const key of [...this.#managedFootprints.keys()]) if (matchesCompanionScopeKey(key, conversationId)) this.#managedFootprints.delete(key);
    for (const key of [...this.#rosterFingerprints.keys()]) if (key.startsWith(`${conversationId}::`)) this.#rosterFingerprints.delete(key);
    await this.#companionDistiller?.closeConversation(conversationId);
  }
  pageBlackboardEntries(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): BlackboardPageResult { this.requireConversation(input.conversationId); return this.#blackboard.pageEntries(input.conversationId, input); }
  createBlackboardDigest(input: CreateBlackboardDigestInput): BlackboardDigestRecord[] { this.requireConversation(input.conversationId); return this.#blackboard.applyDigestPatches(input.conversationId, [buildCreateDigestPatch(input)]); }
  patchBlackboardDigest(input: PatchBlackboardDigestInput): BlackboardDigestRecord[] { this.requireConversation(input.conversationId); return this.#blackboard.applyDigestPatches(input.conversationId, [buildMutateDigestPatch(input)]); }
  compactConversationBlackboard(conversationId: string, options?: { force?: boolean }): Promise<CompactAndLearnResult> { this.requireConversation(conversationId); return this.#compactBoard(conversationId, options?.force ?? true); }

  #compactBoard(conversationId: string, force?: boolean, threadId?: string | null): Promise<CompactAndLearnResult> {
    const protectedEntrySeqs = this.#affairsStore?.getActiveProtectedEntrySeqs(conversationId);
    return compactAndLearn({
      conversationId, threadId, store: this.#blackboard, affairsStore: this.#affairsStore,
      ...(protectedEntrySeqs ? { protectedEntrySeqs } : {}), ...(force !== undefined ? { force } : {}),
    });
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
