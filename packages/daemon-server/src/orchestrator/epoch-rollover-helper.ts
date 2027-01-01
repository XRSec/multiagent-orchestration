/**
 * Purpose: Pre-turn epoch rollover evaluation, Turn-0 <epoch_handoff> hydration, and deduplicated rollover notice emission.
 * Context: Prevents ping-pong group epoch bumps and guarantees Turn-0 handoff delivery before outbound prompt assembly.
 * Exports/Usage: Export AssembleCoordinatorOutboundInput, AssembleCoordinatorOutboundResult, emitEpochRolloverNotice, preparePreTurnEpochAndHandoff.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, ../contracts.ts, ../db/sqlite-store.ts.
 */
import { effectiveEpochTokens, IDLE_ROLLOVER_MIN_CONTEXT_TOKENS } from './epoch-rollover-policy.ts';
import { randomUUID } from 'node:crypto';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type { EpochStore, SessionEpochRecord } from '../blackboard/epoch-store.ts';
import { formatEpochHandoffPrompt, type EpochHandoffMeta, type EpochHandoffPacket } from '../blackboard/handoff-packet.ts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type { PartnerGroupCursorRecord } from '../blackboard/types.ts';
import type { ChatMessageRecord, SenderKind } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { GEMINI_CACHE_HOT_LEASE_IDLE_MS } from './session-lease-helper.ts';

export type AutoRolloverNoticeReason = 'token_watermark' | 'idle_expired';
type PreTurnRolloverReason = AutoRolloverNoticeReason | 'compact_epoch_bump' | 'harness_switch';

export interface AssembleCoordinatorOutboundInput {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId: string;
  readonly harness?: HarnessId;
  readonly modelId?: string;
  readonly userText: string;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly hasActiveEngineSession?: boolean;
  readonly forceFresh?: boolean;
  readonly nowMs?: number;
  readonly hotLeaseTtlMs?: number;
  readonly deferHandoffCommit?: boolean;
  readonly triggerMessageId?: string;
}

export interface AssembleCoordinatorOutboundResult {
  readonly prompt: string;
  readonly forceFresh: boolean;
  readonly mode: 'snapshot' | 'delta';
  readonly handoffInjected: boolean;
  readonly epochId: string;
  readonly handoffClaimToken?: string;
}

export type RolloverChatMessageAppender = (input: {
  conversationId: string;
  threadId?: string | null;
  senderKind: SenderKind;
  senderId: string;
  content: string;
  mentions?: string[];
  clientMsgId?: string;
  turnId?: string;
  meta?: Record<string, unknown>;
  beforeMessageId?: string;
}) => { message: ChatMessageRecord; deduplicated: boolean };

export interface EmitEpochRolloverNoticeInput {
  readonly appendChatMessage: RolloverChatMessageAppender;
  readonly notifiedKeys: Set<string>;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId: string;
  readonly epochNo: number;
  readonly reason: AutoRolloverNoticeReason;
  readonly previousTokens: number;
  readonly beforeMessageId?: string;
}

export interface PreparePreTurnEpochDeps {
  readonly store: DaemonSqliteStore;
  readonly blackboard: GroupBlackboardStore;
  readonly epochStore: EpochStore;
  readonly hydratedEpochIds: Set<string>;
  readonly pendingHandoffPrompts: Map<string, string>;
  readonly claimedHandoffTokens?: Map<string, string>;
  readonly notifiedRolloverKeys: Set<string>;
  readonly rolloverTokens: number;
  readonly idleRolloverMinTokens?: number;
  readonly hotLeaseIdleMs?: number;
  readonly appendChatMessage: RolloverChatMessageAppender;
  readonly buildHandoffPacket: (epochNo: number, meta?: EpochHandoffMeta) => EpochHandoffPacket;
  readonly getLatestEntrySeq: () => number;
}

export interface PreparedPreTurnEpochState {
  readonly activeEpoch: SessionEpochRecord;
  readonly handoffPrompt?: string;
  readonly handoffClaimToken?: string;
  readonly forceFresh: boolean;
  readonly hasActiveEngineSession: boolean;
  readonly sinceMs?: number;
}

export function commitEpochHandoffClaim(
  deps: { hydratedEpochIds: Set<string>; pendingHandoffPrompts: Map<string, string>; claimedHandoffTokens: Map<string, string> },
  epochId: string,
  claimToken?: string,
): boolean {
  if (deps.hydratedEpochIds.has(epochId)) {
    deps.claimedHandoffTokens.delete(epochId);
    deps.pendingHandoffPrompts.delete(epochId);
    return false;
  }
  if (claimToken === undefined && deps.claimedHandoffTokens.has(epochId)) {
    return false;
  }
  if (claimToken !== undefined && deps.claimedHandoffTokens.get(epochId) !== claimToken) {
    return false;
  }
  deps.claimedHandoffTokens.delete(epochId);
  deps.pendingHandoffPrompts.delete(epochId);
  deps.hydratedEpochIds.add(epochId);
  return true;
}

export function releaseEpochHandoffClaim(
  deps: { hydratedEpochIds: ReadonlySet<string>; claimedHandoffTokens: Map<string, string> },
  epochId: string,
  claimToken: string,
): boolean {
  if (!claimToken || deps.hydratedEpochIds.has(epochId)) return false;
  if (deps.claimedHandoffTokens.get(epochId) !== claimToken) return false;
  deps.claimedHandoffTokens.delete(epochId);
  return true;
}

function formatRolloverNoticeContent(
  reason: AutoRolloverNoticeReason, partnerId: string, epochNo: number, previousTokens: number,
): string {
  if (reason === 'token_watermark') {
    return dt('orchestrator.epochRolloverTokenWatermark', {
      tokensK: Math.round(previousTokens / 1000),
      partnerId,
      epochNo,
    });
  }
  return dt('orchestrator.epochRolloverIdleTimeout', { partnerId, epochNo });
}

export function emitEpochRolloverNotice(input: EmitEpochRolloverNoticeInput): boolean {
  if (input.previousTokens <= 0) return false;
  const scope = input.threadId?.trim();
  const suffix = scope ? `:thread:${encodeURIComponent(scope)}` : '';
  const clientMsgId = `epoch-rollover:${input.conversationId}:${input.partnerId}:${input.epochNo}${suffix}`;
  if (input.notifiedKeys.has(clientMsgId)) return false;
  if (input.notifiedKeys.size >= 2_000) input.notifiedKeys.clear();
  input.notifiedKeys.add(clientMsgId);
  const content = formatRolloverNoticeContent(input.reason, input.partnerId, input.epochNo, input.previousTokens);
  const threadId = input.threadId?.trim() || null;
  const beforeMessageId = input.beforeMessageId?.trim() || undefined;
  const res = input.appendChatMessage({
    conversationId: input.conversationId, threadId,
    senderKind: 'system', senderId: 'mbot-blackboard', clientMsgId, content,
    ...(beforeMessageId ? { beforeMessageId } : {}),
    meta: {
      kind: 'epoch_rollover', partnerId: input.partnerId, epochNo: input.epochNo,
      reason: input.reason, previousTokens: input.previousTokens, handoffLoaded: true,
      ...(beforeMessageId ? { beforeMessageId } : {}),
    },
  });
  return !res.deduplicated;
}

function isIdle(cursor: PartnerGroupCursorRecord | undefined, nowMs: number, ttl: number) {
  return Boolean(cursor && cursor.lastTurnAtMs > 0 && nowMs - cursor.lastTurnAtMs >= ttl);
}

function detectPreTurnRolloverReason(params: {
  activeEpoch: SessionEpochRecord; cursor: PartnerGroupCursorRecord | undefined; groupEpoch: number;
  idleRolloverMinTokens: number; allowIdleRollover: boolean; nowMs: number; idleTtlMs: number; rolloverTokens: number; hasPendingHandoff?: boolean; targetHarness?: HarnessId;
}): PreTurnRolloverReason | undefined {
  const { activeEpoch, cursor, groupEpoch, allowIdleRollover, nowMs, idleTtlMs, rolloverTokens, hasPendingHandoff, targetHarness } = params;
  const tokens = effectiveEpochTokens(activeEpoch.contextTokens, cursor?.estimatedTokens);
  const hasPriorActivity = tokens > 0 || activeEpoch.epochNo > 0 || Boolean(activeEpoch.externalSessionId);
  if (targetHarness && activeEpoch.harness && activeEpoch.harness !== targetHarness && hasPriorActivity) {
    return 'harness_switch';
  }
  if (tokens <= 0) return undefined;
  if (tokens >= rolloverTokens) return 'token_watermark';
  if (hasPendingHandoff) return undefined;
  if (allowIdleRollover && tokens >= params.idleRolloverMinTokens && isIdle(cursor, nowMs, idleTtlMs)) return 'idle_expired';
  if (cursor && cursor.leaseEpoch < groupEpoch) return 'compact_epoch_bump';
  return undefined;
}

function resolveClosedPriorHandoffPrompt(
  deps: PreparePreTurnEpochDeps, conversationId: string, partnerId: string, activeEpoch: SessionEpochRecord,
): string | undefined {
  if (activeEpoch.epochNo <= 0 || activeEpoch.contextTokens > 0) return undefined;
  const prevClosed = deps.epochStore.listEpochs(conversationId, partnerId, activeEpoch.threadId).filter((e) => e.status === 'closed').pop();
  if (!prevClosed) return undefined;
  let packet: EpochHandoffPacket | undefined;
  if (prevClosed.handoffPacketJson) {
    try { packet = JSON.parse(prevClosed.handoffPacketJson) as EpochHandoffPacket; } catch { packet = undefined; }
  }
  return formatEpochHandoffPrompt(packet ?? deps.buildHandoffPacket(activeEpoch.epochNo));
}

function rotatePartnerEpochPreTurn(
  deps: PreparePreTurnEpochDeps, input: AssembleCoordinatorOutboundInput, activeEpoch: SessionEpochRecord,
  cursor: PartnerGroupCursorRecord | undefined, groupEpoch: number, reason: PreTurnRolloverReason, nowMs: number,
): PreparedPreTurnEpochState {
  const previousTokens = effectiveEpochTokens(activeEpoch.contextTokens, cursor?.estimatedTokens);
  const prevLastTurnAtMs = cursor?.lastTurnAtMs;
  const handoffMeta: EpochHandoffMeta = {
    reason,
    ...(reason === 'harness_switch' && activeEpoch.harness ? { fromHarness: activeEpoch.harness } : {}),
    ...(reason === 'harness_switch' && input.harness ? { toHarness: input.harness } : {}),
  };
  const packet = deps.buildHandoffPacket(activeEpoch.epochNo + 1, handoffMeta);
  const nextEpoch = deps.epochStore.rotateEpoch({
    conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, endEntrySeq: deps.getLatestEntrySeq(),
    handoffPacketJson: JSON.stringify(packet), nextHarness: input.harness ?? activeEpoch.harness,
  });
  deps.blackboard.upsertCursor({
    conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId, leaseEpoch: groupEpoch, estimatedTokens: 0, lastTurnAtMs: nowMs,
  });
  if (reason === 'token_watermark' || reason === 'idle_expired') {
    emitEpochRolloverNotice({
      appendChatMessage: deps.appendChatMessage, notifiedKeys: deps.notifiedRolloverKeys,
      conversationId: input.conversationId, threadId: input.threadId?.trim() || null, partnerId: input.partnerId,
      epochNo: nextEpoch.epochNo, reason, previousTokens,
      ...(input.triggerMessageId ? { beforeMessageId: input.triggerMessageId } : {}),
    });
  }
  const handoffPrompt = formatEpochHandoffPrompt(packet);
  deps.pendingHandoffPrompts.delete(activeEpoch.id);
  deps.claimedHandoffTokens?.delete(activeEpoch.id);
  if (input.deferHandoffCommit && deps.claimedHandoffTokens) {
    const claimToken = randomUUID();
    deps.pendingHandoffPrompts.set(nextEpoch.id, handoffPrompt);
    deps.claimedHandoffTokens.set(nextEpoch.id, claimToken);
    return { activeEpoch: nextEpoch, handoffPrompt, handoffClaimToken: claimToken, forceFresh: true, hasActiveEngineSession: false, sinceMs: prevLastTurnAtMs };
  }
  deps.pendingHandoffPrompts.delete(nextEpoch.id);
  deps.hydratedEpochIds.add(nextEpoch.id);
  return { activeEpoch: nextEpoch, handoffPrompt, forceFresh: true, hasActiveEngineSession: false, sinceMs: prevLastTurnAtMs };
}

function tryHydrateTurnZeroEpoch(
  deps: PreparePreTurnEpochDeps,
  input: AssembleCoordinatorOutboundInput,
  activeEpoch: SessionEpochRecord,
  sinceMs?: number,
): PreparedPreTurnEpochState | undefined {
  if (deps.hydratedEpochIds.has(activeEpoch.id)) return undefined;
  if (deps.claimedHandoffTokens?.has(activeEpoch.id)) return undefined;
  const pendingHandoff = deps.pendingHandoffPrompts.get(activeEpoch.id);
  if (!pendingHandoff && activeEpoch.contextTokens !== 0) return undefined;
  const turnZeroHandoff = pendingHandoff
    ?? resolveClosedPriorHandoffPrompt(deps, input.conversationId, input.partnerId, activeEpoch);
  if (!turnZeroHandoff) return undefined;
  if (input.deferHandoffCommit && deps.claimedHandoffTokens) {
    const claimToken = randomUUID();
    deps.pendingHandoffPrompts.set(activeEpoch.id, turnZeroHandoff);
    deps.claimedHandoffTokens.set(activeEpoch.id, claimToken);
    return { activeEpoch, handoffPrompt: turnZeroHandoff, handoffClaimToken: claimToken, forceFresh: true, hasActiveEngineSession: false, sinceMs };
  }
  deps.pendingHandoffPrompts.delete(activeEpoch.id);
  deps.hydratedEpochIds.add(activeEpoch.id);
  return { activeEpoch, handoffPrompt: turnZeroHandoff, forceFresh: true, hasActiveEngineSession: false, sinceMs };
}

export function preparePreTurnEpochAndHandoff(
  deps: PreparePreTurnEpochDeps, input: AssembleCoordinatorOutboundInput,
): PreparedPreTurnEpochState {
  const nowMs = input.nowMs ?? Date.now();
  const idleTtlMs = input.hotLeaseTtlMs ?? deps.hotLeaseIdleMs ?? GEMINI_CACHE_HOT_LEASE_IDLE_MS;
  const activeEpoch = deps.epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.harness, input.threadId);
  const threadId = input.threadId?.trim() || null;
  const persisted = deps.store.getPartnerScopeSession(input.conversationId, threadId, input.partnerId);
  const cursor = deps.blackboard.getCursor(input.conversationId, input.partnerId, input.threadId);
  const groupEpoch = deps.blackboard.getGroupLeaseEpoch(input.conversationId, input.threadId);
  const allowIdleRollover = deps.blackboard.getConversationDistillMode(input.conversationId) === 'auto';

  const rolloverReason = detectPreTurnRolloverReason({
    activeEpoch, cursor, groupEpoch, allowIdleRollover, nowMs, idleTtlMs, rolloverTokens: deps.rolloverTokens,
    idleRolloverMinTokens: deps.idleRolloverMinTokens ?? IDLE_ROLLOVER_MIN_CONTEXT_TOKENS,
    hasPendingHandoff: deps.pendingHandoffPrompts.has(activeEpoch.id), targetHarness: input.harness,
  });
  if (rolloverReason) {
    return rotatePartnerEpochPreTurn(deps, input, activeEpoch, cursor, groupEpoch, rolloverReason, nowMs);
  }
  const hydrated = tryHydrateTurnZeroEpoch(deps, input, activeEpoch, cursor?.lastTurnAtMs);
  if (hydrated) return hydrated;
  return resolveExistingLease(input, activeEpoch, cursor, groupEpoch, Boolean(persisted?.externalSessionId));
}

function resolveExistingLease(input: AssembleCoordinatorOutboundInput, activeEpoch: SessionEpochRecord,
  cursor: PartnerGroupCursorRecord | undefined, groupEpoch: number, persistedSession: boolean): PreparedPreTurnEpochState {
  const forceFresh = Boolean(input.forceFresh) || Boolean(cursor && cursor.leaseEpoch < groupEpoch);
  const hasActiveEngineSession = forceFresh ? false : (input.hasActiveEngineSession ?? persistedSession);
  return { activeEpoch, forceFresh, hasActiveEngineSession, sinceMs: cursor?.lastTurnAtMs };
}
