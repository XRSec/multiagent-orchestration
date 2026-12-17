/**
 * Purpose: Pre-turn epoch rollover evaluation, Turn-0 <epoch_handoff> hydration, and deduplicated rollover notice emission.
 * Context: Prevents ping-pong group epoch bumps and guarantees Turn-0 handoff delivery before outbound prompt assembly.
 * Exports/Usage: Export AssembleCoordinatorOutboundInput, AssembleCoordinatorOutboundResult, emitEpochRolloverNotice, preparePreTurnEpochAndHandoff.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, ../contracts.ts, ../db/sqlite-store.ts.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import type { EpochStore, SessionEpochRecord } from '../blackboard/epoch-store.ts';
import { formatEpochHandoffPrompt, type EpochHandoffPacket } from '../blackboard/handoff-packet.ts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type { PartnerGroupCursorRecord } from '../blackboard/types.ts';
import type { ChatMessageRecord, SenderKind } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { GEMINI_CACHE_HOT_LEASE_IDLE_MS } from './session-lease-helper.ts';

export type AutoRolloverNoticeReason = 'token_watermark' | 'idle_expired';
type PreTurnRolloverReason = AutoRolloverNoticeReason | 'compact_epoch_bump';

export interface AssembleCoordinatorOutboundInput {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId: string;
  readonly harness?: HarnessId;
  readonly userText: string;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly hasActiveEngineSession?: boolean;
  readonly forceFresh?: boolean;
  readonly nowMs?: number;
  readonly hotLeaseTtlMs?: number;
}

export interface AssembleCoordinatorOutboundResult {
  readonly prompt: string;
  readonly forceFresh: boolean;
  readonly mode: 'snapshot' | 'delta';
  readonly handoffInjected: boolean;
  readonly epochId: string;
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
}

export interface PreparePreTurnEpochDeps {
  readonly store: DaemonSqliteStore;
  readonly blackboard: GroupBlackboardStore;
  readonly epochStore: EpochStore;
  readonly hydratedEpochIds: Set<string>;
  readonly pendingHandoffPrompts: Map<string, string>;
  readonly notifiedRolloverKeys: Set<string>;
  readonly rolloverTokens: number;
  readonly appendChatMessage: RolloverChatMessageAppender;
  readonly buildHandoffPacket: (epochNo: number) => EpochHandoffPacket;
  readonly getLatestEntrySeq: () => number;
}

export interface PreparedPreTurnEpochState {
  readonly activeEpoch: SessionEpochRecord;
  readonly handoffPrompt?: string;
  readonly forceFresh: boolean;
  readonly hasActiveEngineSession: boolean;
  readonly sinceMs?: number;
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
  const clientMsgId = `epoch-rollover:${input.conversationId}:${input.partnerId}:${input.epochNo}`;
  if (input.notifiedKeys.has(clientMsgId)) return false;
  if (input.notifiedKeys.size >= 2_000) input.notifiedKeys.clear();
  input.notifiedKeys.add(clientMsgId);
  const content = formatRolloverNoticeContent(input.reason, input.partnerId, input.epochNo, input.previousTokens);
  const res = input.appendChatMessage({
    conversationId: input.conversationId, threadId: input.threadId ?? null,
    senderKind: 'system', senderId: 'mbot-blackboard', clientMsgId, content,
    meta: {
      kind: 'epoch_rollover', partnerId: input.partnerId, epochNo: input.epochNo,
      reason: input.reason, previousTokens: input.previousTokens, handoffLoaded: true,
    },
  });
  return !res.deduplicated;
}

function detectPreTurnRolloverReason(params: {
  activeEpoch: SessionEpochRecord; cursor: PartnerGroupCursorRecord | undefined; groupEpoch: number;
  allowIdleRollover: boolean; nowMs: number; idleTtlMs: number; rolloverTokens: number;
}): PreTurnRolloverReason | undefined {
  const { activeEpoch, cursor, groupEpoch, allowIdleRollover, nowMs, idleTtlMs, rolloverTokens } = params;
  if (activeEpoch.contextTokens <= 0) return undefined;
  if (activeEpoch.contextTokens >= rolloverTokens) return 'token_watermark';
  if (allowIdleRollover && cursor && cursor.lastTurnAtMs > 0 && nowMs - cursor.lastTurnAtMs >= idleTtlMs) return 'idle_expired';
  if (cursor && cursor.leaseEpoch < groupEpoch) return 'compact_epoch_bump';
  return undefined;
}

function resolveClosedPriorHandoffPrompt(
  deps: PreparePreTurnEpochDeps, conversationId: string, partnerId: string, activeEpoch: SessionEpochRecord,
): string | undefined {
  if (activeEpoch.epochNo <= 0 || activeEpoch.externalSessionId) return undefined;
  const prevClosed = deps.epochStore.listEpochs(conversationId, partnerId).filter((e) => e.status === 'closed').pop();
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
  const previousTokens = activeEpoch.contextTokens;
  const prevLastTurnAtMs = cursor?.lastTurnAtMs;
  const packet = deps.buildHandoffPacket(activeEpoch.epochNo + 1);
  const nextEpoch = deps.epochStore.rotateEpoch({
    conversationId: input.conversationId, partnerId: input.partnerId, endEntrySeq: deps.getLatestEntrySeq(),
    handoffPacketJson: JSON.stringify(packet), nextHarness: input.harness ?? activeEpoch.harness,
  });
  deps.blackboard.upsertCursor({
    conversationId: input.conversationId, partnerId: input.partnerId, leaseEpoch: groupEpoch, estimatedTokens: 0, lastTurnAtMs: nowMs,
  });
  if (reason === 'token_watermark' || reason === 'idle_expired') {
    emitEpochRolloverNotice({
      appendChatMessage: deps.appendChatMessage, notifiedKeys: deps.notifiedRolloverKeys,
      conversationId: input.conversationId, threadId: input.threadId ?? null, partnerId: input.partnerId,
      epochNo: nextEpoch.epochNo, reason, previousTokens,
    });
  }
  deps.pendingHandoffPrompts.delete(activeEpoch.id);
  deps.pendingHandoffPrompts.delete(nextEpoch.id);
  deps.hydratedEpochIds.add(nextEpoch.id);
  return { activeEpoch: nextEpoch, handoffPrompt: formatEpochHandoffPrompt(packet), forceFresh: true, hasActiveEngineSession: false, sinceMs: prevLastTurnAtMs };
}

function tryHydrateTurnZeroEpoch(
  deps: PreparePreTurnEpochDeps,
  input: AssembleCoordinatorOutboundInput,
  activeEpoch: SessionEpochRecord,
  sinceMs?: number,
): PreparedPreTurnEpochState | undefined {
  if (activeEpoch.contextTokens !== 0 || deps.hydratedEpochIds.has(activeEpoch.id)) return undefined;
  const turnZeroHandoff = deps.pendingHandoffPrompts.get(activeEpoch.id)
    ?? resolveClosedPriorHandoffPrompt(deps, input.conversationId, input.partnerId, activeEpoch);
  if (!turnZeroHandoff) return undefined;
  deps.pendingHandoffPrompts.delete(activeEpoch.id);
  deps.hydratedEpochIds.add(activeEpoch.id);
  return { activeEpoch, handoffPrompt: turnZeroHandoff, forceFresh: true, hasActiveEngineSession: false, sinceMs };
}

export function preparePreTurnEpochAndHandoff(
  deps: PreparePreTurnEpochDeps, input: AssembleCoordinatorOutboundInput,
): PreparedPreTurnEpochState {
  const nowMs = input.nowMs ?? Date.now();
  const idleTtlMs = input.hotLeaseTtlMs ?? GEMINI_CACHE_HOT_LEASE_IDLE_MS;
  const activeEpoch = deps.epochStore.ensureActiveEpoch(input.conversationId, input.partnerId, 0, input.harness);
  const persisted = deps.store.getPartnerScopeSession(input.conversationId, input.threadId ?? null, input.partnerId);
  const cursor = deps.blackboard.getCursor(input.conversationId, input.partnerId);
  const groupEpoch = deps.blackboard.getGroupLeaseEpoch(input.conversationId);
  const allowIdleRollover = deps.blackboard.getConversationDistillMode(input.conversationId) === 'auto';

  const rolloverReason = detectPreTurnRolloverReason({
    activeEpoch, cursor, groupEpoch, allowIdleRollover, nowMs, idleTtlMs, rolloverTokens: deps.rolloverTokens,
  });
  if (rolloverReason) {
    return rotatePartnerEpochPreTurn(deps, input, activeEpoch, cursor, groupEpoch, rolloverReason, nowMs);
  }
  const hydrated = tryHydrateTurnZeroEpoch(deps, input, activeEpoch, cursor?.lastTurnAtMs);
  if (hydrated) return hydrated;
  const forceFresh = Boolean(input.forceFresh) || Boolean(cursor && cursor.leaseEpoch < groupEpoch);
  const hasActiveEngineSession = forceFresh ? false : (input.hasActiveEngineSession ?? Boolean(persisted?.externalSessionId));
  return { activeEpoch, forceFresh, hasActiveEngineSession, sinceMs: cursor?.lastTurnAtMs };
}
