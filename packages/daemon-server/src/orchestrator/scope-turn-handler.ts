/**
 * Purpose: Normalizes turn event callbacks into activeTurn trajectory accumulation, SQLite messages, and permission tickets.
 * Context: Shared between live PartnerSessionPool sessions and hot-reattached SessionRunnerBroker handles.
 * Exports/Usage: Export createScopeTurnEventHandler and ScopeTurnHandlerDeps from './scope-turn-handler.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, and ../db/*.
 */
import { randomUUID } from 'node:crypto';
import { extractAgyAuthDiagnostics } from '@multiagent/agent-bridge';
import { extractStandalonePseudoSuccessAgyError } from './agy-account-failover.ts';
import {
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
  type AgyAuthErrorDiagnostics, type AgyModelFallbackNotice, type AgyReauthKind, type CallerProvenance, type HarnessId, type HarnessSessionHandle, type ImageAttachment, type MessageDeliveryMode, type NormalizedTurnEvent, type PermissionPolicy, type TurnUsageMetrics,
} from '@multiagent/agent-bridge/contracts';
import { shouldBlockInteractiveUserQuestionForScope } from './group-autonomy-charter.ts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import { estimateTokenCount } from '../blackboard/perception-distiller.ts';
import type { ChatMessageRecord, DaemonStreamEnvelope, DaemonStreamPayload, PermissionTicketRecord, SenderKind } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { isSmartRouteModelId, type ResolvedSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import { cleanReply, completedReply } from './completed-reply.ts';
import { buildCompletedTurnMeta } from '../imports/trajectory-cache-reader.ts';
import type { ImportSourceRoots } from '../imports/types.ts';
import { resolveLiveAgyTurnUsage } from '../usage/agy-live-usage-fallback.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import { decorateCrossNodePermissionTicket } from '../federation/cross-node-permission-guard.ts';
import { isConfirmedPreOpenFailure, resolveFailoverPromptMeta, type FailoverHandoffHooks, type FailoverPromptWithMetaResult } from './dm-retry-delivery.ts';
import { createActiveTurnTracker, type ActiveTurnTracker, type TurnWaiter } from './turn-trajectory.ts';
import {
  attachAskAnswerFieldsToTicket, finalizeAskAnswerRecord, getTurnResolvedAskRequestIds,
  isAskQuestionTicket, recordResolvedAskRequestId, resolveTurnAskAnswers, type ResolvedAskAnswerRecord,
} from './ask-answer-meta.ts';

export { getTurnResolvedAskRequestIds };

export type StreamEmitter = ScopeTurnHandlerDeps['emitStreamEvent'];
export type ChatMessageAppender = ScopeTurnHandlerDeps['appendChatMessage'];

export interface PooledScopeSession {
  scopeKey: string; conversationId: string; threadId: string | null; partnerId: string;
  harness: HarnessId; cwd: string; permissionPolicy?: PermissionPolicy; modelOverride?: string; providerId?: string; agyAccountId?: string;
  modelFallbackNotice?: AgyModelFallbackNotice;
  handle: HarnessSessionHandle; unsubscribe: () => void; activeTurn: ActiveTurnTracker | null; draining: boolean; runtimeMcpToken?: string;
}

export interface EnsureScopeSessionInput {
  dispatchLaunch?: import('../contracts-dispatch.ts').DispatchJobRecord['launch'];
  conversationId: string; threadId: string | null; partnerId: string; harness: HarnessId; cwd: string; forceFresh?: boolean; preserveActiveRoute?: boolean; preferredAgyAccountId?: string;
  previousModelId?: string;
  launchOverride?: Partial<SessionLaunchSpec> & { resumeExternalSessionId?: string; forkSession?: boolean; forkExternalSessionId?: string; forkAtMessageId?: string; appDataDir?: string; forceFresh?: boolean };
}

export interface DispatchScopeInput {
  dispatchTurnId?: string; dispatchLaunch?: import('../contracts-dispatch.ts').DispatchJobRecord['launch'];
  conversationId: string; threadId: string | null; partnerId: string; harness: HarnessId; cwd: string;
  promptText: string; attachments?: readonly ImageAttachment[]; deliveryMode: MessageDeliveryMode;
  provenance: CallerProvenance; handoffId?: string; messageId?: string; targetIsLead?: boolean; forceFresh?: boolean;
  routeModelId?: string; rawPromptText?: string; perceivedIntent?: string; companionBrief?: CompanionBriefResult | null;
}

export type CrossHarnessSwitchHandler = (input: {
  conversationId: string; threadId?: string | null; partnerId: string; previousHarness: HarnessId; nextHarness: HarnessId; reason?: string;
}) => Promise<unknown>;

export type FailoverPromptAssembler = (input: {
  conversationId: string; threadId?: string | null; partnerId: string; harness?: HarnessId;
  userText: string; perceivedIntent?: string; companionBrief?: CompanionBriefResult | null;
}) => string;

export interface TurnRouteAttemptState {
  readonly routeModelId: string; readonly visitedKeys: Set<string>; readonly rawPromptText: string; readonly outboundText: string;
  readonly perceivedIntent?: string; readonly companionBrief?: CompanionBriefResult | null;
  readonly attachments?: readonly ImageAttachment[]; readonly currentSourceKey?: string;
}

export interface ScopeTurnTarget {
  scopeKey: string; conversationId: string; threadId: string | null; partnerId: string;
  harness: HarnessId; agyAccountId?: string; geminiDir?: string; modelFallbackNotice?: AgyModelFallbackNotice;
  handle: HarnessSessionHandle; activeTurn: ActiveTurnTracker | null;
}

export interface ScopeTurnHandlerDeps {
  store: DaemonSqliteStore;
  emitStreamEvent: (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }) => DaemonStreamEnvelope;
  appendChatMessage: (input: {
    conversationId: string; threadId?: string | null; senderKind: SenderKind; senderId: string;
    content: string; mentions?: string[]; turnId?: string; meta?: Record<string, unknown>;
  }) => { message: ChatMessageRecord; deduplicated: boolean };
  canFailoverTurnError?: (target: ScopeTurnTarget, settled: ActiveTurnTracker | null, error: { turnId?: string; code: string; message: string }) => boolean;
  onTurnSettled: (
    target: ScopeTurnTarget, settled: ActiveTurnTracker | null,
    outcome:
      | { kind: 'completed'; replyText: string; suppressedNoReply: boolean; usage?: TurnUsageMetrics }
      | { kind: 'error'; summary: string; code?: string; message?: string; failoverHandled?: boolean; reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics },
  ) => void;
  handledErrorTurnIds?: Set<string>; stateDir?: string; trajectoryRoots?: ImportSourceRoots;
}

const turnUsageByTracker = new WeakMap<ActiveTurnTracker, TurnUsageMetrics>();
const turnPromptTokensByTracker = new WeakMap<ActiveTurnTracker, number>();
const turnExternalSessionIdByTracker = new WeakMap<ActiveTurnTracker, string>();
const turnRouteAttemptByTracker = new WeakMap<ActiveTurnTracker, TurnRouteAttemptState>();

export function setTurnRouteAttemptState(tracker: ActiveTurnTracker, state: TurnRouteAttemptState): void {
  turnRouteAttemptByTracker.set(tracker, state);
}

export function getTurnRouteAttemptState(settled: ActiveTurnTracker | null | undefined): TurnRouteAttemptState | undefined {
  return settled ? turnRouteAttemptByTracker.get(settled) : undefined;
}

export function clearPersistedScopeExternalSession(
  store: DaemonSqliteStore, conversationId: string, partnerId: string, nextHarness: HarnessId, threadId?: string | null,
): void {
  const now = new Date().toISOString();
  if (threadId !== undefined) {
    store.db.prepare(`UPDATE partner_thread_sessions SET external_session_id = NULL, harness = ?, updated_at = ? WHERE conversation_id = ? AND partner_id = ? AND COALESCE(thread_id, '') = COALESCE(?, '')`).run(nextHarness, now, conversationId, partnerId, threadId);
    return;
  }
  store.db.prepare(`UPDATE partner_thread_sessions SET external_session_id = NULL, harness = ?, updated_at = ? WHERE conversation_id = ? AND partner_id = ?`).run(nextHarness, now, conversationId, partnerId);
}

export function buildTurnRouteAttemptState(input: {
  routeModelId?: string; promptText: string; rawPromptText?: string; perceivedIntent?: string;
  companionBrief?: CompanionBriefResult | null; attachments?: readonly ImageAttachment[]; currentSourceKey?: string;
}): TurnRouteAttemptState | undefined {
  if (!input.routeModelId || !isSmartRouteModelId(input.routeModelId)) return undefined;
  return {
    routeModelId: input.routeModelId, visitedKeys: new Set<string>(), rawPromptText: input.rawPromptText ?? input.promptText, outboundText: input.promptText,
    ...(input.perceivedIntent !== undefined ? { perceivedIntent: input.perceivedIntent } : {}),
    ...(input.companionBrief !== undefined ? { companionBrief: input.companionBrief } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.currentSourceKey ? { currentSourceKey: input.currentSourceKey } : {}),
  };
}

export function settleScopeHandoffs(
  store: DaemonSqliteStore,
  emitStreamEvent: ScopeTurnHandlerDeps['emitStreamEvent'],
  handoffIds: readonly string[],
  status: 'completed' | 'failed',
  resultSummary: string,
): void {
  for (const handoffId of handoffIds) {
    if (!store.getTaskHandoff(handoffId)) continue;
    const handoff = store.updateTaskHandoff(handoffId, { status, resultSummary });
    emitStreamEvent({ conversationId: handoff.conversationId, threadId: handoff.threadId, payload: { type: 'handoff_updated', handoff } });
  }
}

export interface ExecuteScopeRouteFailoverDeps {
  store: DaemonSqliteStore; pooled: PooledScopeSession; settled: ActiveTurnTracker;
  failover: { state: TurnRouteAttemptState; nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget };
  activeRouteTargets: Map<string, { routeModelId: string; target: ResolvedSmartRouteTarget }>;
  handledErrorTurnIds: Set<string>; emitStreamEvent: StreamEmitter; appendChatMessage: ChatMessageAppender;
  crossHarnessSwitchHandler?: CrossHarnessSwitchHandler; failoverPromptAssembler?: FailoverPromptAssembler; failoverHandoff?: FailoverHandoffHooks;
  closeScopeSession: (scopeKey: string) => Promise<void>;
  ensureScopeSession: (input: EnsureScopeSessionInput) => Promise<PooledScopeSession>;
  startBackgroundTurn: (p: PooledScopeSession, text: string, hIds: string[], waiters: TurnWaiter[], att?: readonly ImageAttachment[], rs?: TurnRouteAttemptState) => void;
  failSettledTurn: (settled: ActiveTurnTracker, summary: string) => void;
  scheduleNextQueuedDrain: (pooled: PooledScopeSession) => void;
}

function releaseFailedClaim(deps: ExecuteScopeRouteFailoverDeps, assembled: FailoverPromptWithMetaResult | undefined, err: unknown) {
  if (assembled?.epochId && assembled.handoffClaimToken && isConfirmedPreOpenFailure(err)) {
    deps.failoverHandoff?.releaseClaim(assembled.epochId, assembled.handoffClaimToken);
  }
}

export async function executeScopeRouteFailover(deps: ExecuteScopeRouteFailoverDeps): Promise<void> {
  const { pooled, settled, failover } = deps;
  const { state, nextVisited, nextTarget } = failover;
  const prevHarness = pooled.harness;
  const nextHarness = nextTarget.engine;
  let assembled: FailoverPromptWithMetaResult | undefined;
  try {
    await deps.closeScopeSession(pooled.scopeKey);
    if (nextHarness !== prevHarness) {
      clearPersistedScopeExternalSession(deps.store, pooled.conversationId, pooled.partnerId, nextHarness, pooled.threadId);
      await deps.crossHarnessSwitchHandler?.({
        conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId, previousHarness: prevHarness, nextHarness, reason: 'smart_route_failover',
      });
    }
    deps.activeRouteTargets.set(pooled.scopeKey, { routeModelId: state.routeModelId, target: nextTarget });
    assembled = resolveFailoverPromptMeta({
      prevHarness, nextHarness, pooled, state, failoverPromptAssembler: deps.failoverPromptAssembler, failoverHandoff: deps.failoverHandoff,
    });
    const nextPooled = await deps.ensureScopeSession({
      conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId,
      harness: nextHarness, cwd: pooled.cwd, forceFresh: true, preserveActiveRoute: true,
    });
    deps.startBackgroundTurn(nextPooled, assembled.prompt, [...settled.handoffIds], [...settled.waiters], state.attachments, {
      ...state, visitedKeys: nextVisited, outboundText: assembled.prompt, currentSourceKey: nextTarget.sourceKey,
    });
    if (assembled.epochId && assembled.handoffClaimToken) {
      deps.failoverHandoff?.commitClaim(assembled.epochId, assembled.handoffClaimToken);
    }
  } catch (err) {
    releaseFailedClaim(deps, assembled, err);
    const msg = err instanceof Error ? err.message : String(err);
    emitTurnErrorAndPersist({
      emitStreamEvent: deps.emitStreamEvent, appendChatMessage: deps.appendChatMessage,
      target: pooled, turnId: settled.turnId, code: 'ROUTE_FAILOVER_FAILED', message: msg, handledErrorTurnIds: deps.handledErrorTurnIds,
    });
    deps.failSettledTurn(settled, `[ROUTE_FAILOVER_FAILED] ${msg}`);
    deps.scheduleNextQueuedDrain(pooled);
  }
}

export function getTurnUsage(settled: ActiveTurnTracker | null | undefined): TurnUsageMetrics | undefined {
  return settled ? turnUsageByTracker.get(settled) : undefined;
}

export function getTurnPromptTokens(settled: ActiveTurnTracker | null | undefined): number | undefined {
  return settled ? turnPromptTokensByTracker.get(settled) : undefined;
}

export function getTurnExternalSessionId(settled: ActiveTurnTracker | null | undefined): string | undefined {
  return settled ? turnExternalSessionIdByTracker.get(settled) : undefined;
}

export function syncExternalSessionId(store: DaemonSqliteStore, target: ScopeTurnTarget): void {
  const extId = target.handle.externalSessionId;
  if (!extId && !target.handle.launchCommand) return;
  store.upsertPartnerScopeSession({
    scopeKey: target.scopeKey,
    conversationId: target.conversationId,
    threadId: target.threadId,
    partnerId: target.partnerId,
    harness: target.harness,
    daemonSessionId: target.handle.sessionId,
    externalSessionId: extId,
    runtimeEpochSha256: target.handle.snapshot.runtimeEpochSha256,
    launchCommand: target.handle.launchCommand,
    updatedAt: new Date().toISOString(),
  });
}

function handlePermissionRequested(
  deps: ScopeTurnHandlerDeps, target: ScopeTurnTarget, event: Extract<NormalizedTurnEvent, { kind: 'permission_requested' }>,
): void {
  if (event.autoResolved) return;
  if (shouldBlockInteractiveUserQuestionForScope({ store: deps.store, conversationId: target.conversationId, partnerId: target.partnerId, event })) {
    if (typeof target.handle?.respondPermission === 'function') {
      void target.handle.respondPermission({
        requestId: event.requestId, cancelled: true, customText: BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
      }).catch(() => undefined);
    }
    return;
  }
  const ticket = decorateCrossNodePermissionTicket(target.scopeKey, {
    requestId: event.requestId, daemonSessionId: target.handle.sessionId, conversationId: target.conversationId,
    threadId: target.threadId, partnerId: target.partnerId, toolName: event.toolName, summary: event.summary,
    options: event.options, ...(event.questions?.length ? { questions: event.questions } : {}), status: 'pending', createdAt: event.timestamp,
  });
  deps.store.upsertPermissionTicket(ticket);
  deps.emitStreamEvent({ conversationId: target.conversationId, threadId: target.threadId, timestamp: event.timestamp, payload: { type: 'permission_ticket', ticket } });
}

function handlePermissionResolved(
  deps: ScopeTurnHandlerDeps, target: ScopeTurnTarget, event: Extract<NormalizedTurnEvent, { kind: 'permission_resolved' }>,
): void {
  const existing = deps.store.getPermissionTicket(event.requestId);
  if (!existing) return;
  const isAsk = isAskQuestionTicket(existing);
  if (isAsk) {
    recordResolvedAskRequestId(target.activeTurn, event.requestId);
    finalizeAskAnswerRecord(existing, { status: event.outcome, selectedOptionId: event.optionId, resolvedAt: event.timestamp });
  }
  if (existing.status !== 'pending') return;
  const ticket = deps.store.resolvePermissionTicket(event.requestId, { status: event.outcome, selectedOptionId: event.optionId, resolvedAt: event.timestamp });
  const enriched = isAsk ? attachAskAnswerFieldsToTicket(ticket) : ticket;
  deps.emitStreamEvent({ conversationId: target.conversationId, threadId: target.threadId, timestamp: event.timestamp, payload: { type: 'permission_ticket', ticket: enriched } });
}

function resolveTurnTrajectoryRoots(deps: ScopeTurnHandlerDeps): ImportSourceRoots | undefined {
  return deps.trajectoryRoots ?? (deps.stateDir ? { stateDir: deps.stateDir } : undefined);
}

function appendCompletedPartnerMessage(
  deps: ScopeTurnHandlerDeps, target: ScopeTurnTarget, settled: ActiveTurnTracker | null,
  event: Extract<NormalizedTurnEvent, { kind: 'turn_completed' }>, replyText: string,
): void {
  const built = settled?.trajectory.buildMeta(event.timestamp);
  const baseMeta = buildCompletedTurnMeta({
    store: deps.store, conversationId: target.conversationId, partnerId: target.partnerId,
    harness: target.harness, externalSessionId: target.handle.externalSessionId,
    turnId: event.turnId, trajectory: built?.trajectory, agyAccountId: target.agyAccountId, roots: resolveTurnTrajectoryRoots(deps),
  });
  const acpMessageId = typeof event.acpMessageId === 'string' && event.acpMessageId.trim() ? event.acpMessageId.trim() : undefined;
  const modelFallbackNotice = event.modelFallbackNotice ?? target.handle.modelFallbackNotice ?? target.modelFallbackNotice;
  const resolvedAskRequestIds = getTurnResolvedAskRequestIds(settled);
  const resolvedAskAnswers = resolveTurnAskAnswers(deps.store, resolvedAskRequestIds);
  const meta: Record<string, unknown> = {
    ...baseMeta,
    ...(event.progressText ? { progressText: cleanReply(event.progressText) } : {}),
    ...(acpMessageId ? { acpMessageId } : {}),
    ...(modelFallbackNotice ? { modelFallbackNotice } : {}),
    ...(resolvedAskRequestIds ? { resolvedAskRequestIds, askQuestionResolved: true } : {}),
    ...(resolvedAskAnswers?.length ? { resolvedAskAnswers } : {}),
  };
  deps.appendChatMessage({
    conversationId: target.conversationId, threadId: target.threadId,
    senderKind: 'partner', senderId: target.partnerId, content: replyText, turnId: event.turnId, meta,
  });
}

function recordSettledUsage(target: ScopeTurnTarget, settled: ScopeTurnTarget['activeTurn'], usage: TurnUsageMetrics | undefined) {
  if (settled && usage) turnUsageByTracker.set(settled, usage);
  if (settled && target.handle.externalSessionId) turnExternalSessionIdByTracker.set(settled, target.handle.externalSessionId);
}

function handleTurnCompleted(
  deps: ScopeTurnHandlerDeps,
  target: ScopeTurnTarget,
  event: Extract<NormalizedTurnEvent, { kind: 'turn_completed' }>,
): void {
  const usage = resolveLiveAgyTurnUsage({
    harness: target.harness,
    externalSessionId: target.handle.externalSessionId,
    geminiDir: target.geminiDir,
    agyAccountId: target.agyAccountId,
    stateDir: deps.stateDir,
    trajectoryRoots: deps.trajectoryRoots,
    explicitUsage: event.usage,
  });
  const settled = target.activeTurn;
  target.activeTurn = null;
  syncExternalSessionId(deps.store, target);
  recordSettledUsage(target, settled, usage);
  const replyText = completedReply(event, settled?.textBuffer ?? '', target.harness, settled?.trajectory.snapshot().segments);
  const pseudoErr = target.harness === 'agy' ? extractStandalonePseudoSuccessAgyError(replyText) : null;
  if (pseudoErr) { target.activeTurn = settled; handleTurnErrorEvent(deps, target, { kind: 'turn_error', seq: event.seq, sessionId: event.sessionId, partnerId: event.partnerId, turnId: event.turnId, timestamp: event.timestamp, code: 'AGY_EXECUTOR_ERROR', message: pseudoErr }); return; }
  const suppressedNoReply = replyText.trim() === 'NO_REPLY' || replyText.trim().length === 0;
  if (suppressedNoReply) {
    deps.emitStreamEvent({ conversationId: target.conversationId, threadId: target.threadId, payload: { type: 'partner_skipped', partnerId: target.partnerId, reason: 'no_reply_suppressed' } });
  } else {
    appendCompletedPartnerMessage(deps, target, settled, event, replyText);
  }
  deps.onTurnSettled(target, settled, { kind: 'completed', replyText, suppressedNoReply, ...(usage ? { usage } : {}) });
}

function extractTurnAuthDiagnostics(
  harness: HarnessId,
  event: { code?: string; message: string; authDiagnostics?: AgyAuthErrorDiagnostics },
): AgyAuthErrorDiagnostics | undefined {
  if (event.authDiagnostics) return event.authDiagnostics;
  if (harness !== 'agy') return undefined;
  const numericCode = event.code && /^-?\d+$/.test(event.code.trim()) ? Number(event.code.trim()) : undefined;
  return extractAgyAuthDiagnostics({ ...(numericCode !== undefined ? { code: numericCode } : {}), message: event.message });
}

function resolveTurnAuthDiagnostics(
  harness: HarnessId,
  event: { code?: string; message: string; reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics },
): { reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics } {
  const extracted = extractTurnAuthDiagnostics(harness, event);
  const reauthRequired = event.reauthRequired ?? extracted?.requiresReauth;
  const reauthKind = event.reauthKind ?? extracted?.reauthKind;
  return {
    ...(reauthRequired !== undefined ? { reauthRequired } : {}),
    ...(reauthKind ? { reauthKind } : {}),
    ...(extracted ? { authDiagnostics: extracted } : {}),
  };
}

export function persistTurnErrorMessage(input: {
  appendChatMessage: ScopeTurnHandlerDeps['appendChatMessage']; target: Pick<ScopeTurnTarget, 'conversationId' | 'threadId' | 'partnerId'>;
  turnId?: string; code?: string; message: string; reauthRequired?: boolean; reauthKind?: AgyReauthKind;
  authDiagnostics?: AgyAuthErrorDiagnostics; resolvedAskRequestIds?: readonly string[];
  resolvedAskAnswers?: readonly ResolvedAskAnswerRecord[];
}): void {
  const content = input.message.trim() || dt('orchestrator.turnErrorFallback');
  input.appendChatMessage({
    conversationId: input.target.conversationId, threadId: input.target.threadId, senderKind: 'partner', senderId: input.target.partnerId, content,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    meta: {
      kind: 'turn_error', ...(input.turnId ? { turnId: input.turnId } : {}), ...(input.code ? { code: input.code, errorCode: input.code } : {}),
      ...(input.reauthRequired !== undefined ? { reauthRequired: input.reauthRequired } : {}), ...(input.reauthKind ? { reauthKind: input.reauthKind } : {}),
      ...(input.authDiagnostics ? { authDiagnostics: input.authDiagnostics } : {}),
      ...(input.resolvedAskRequestIds?.length ? { resolvedAskRequestIds: input.resolvedAskRequestIds, askQuestionResolved: true } : {}),
      ...(input.resolvedAskAnswers?.length ? { resolvedAskAnswers: input.resolvedAskAnswers } : {}),
    },
  });
}

export function emitTurnErrorAndPersist(input: {
  emitStreamEvent: ScopeTurnHandlerDeps['emitStreamEvent']; appendChatMessage: ScopeTurnHandlerDeps['appendChatMessage'];
  target: Pick<ScopeTurnTarget, 'conversationId' | 'threadId' | 'partnerId' | 'handle'>;
  turnId?: string; code: string; message: string; handledErrorTurnIds?: Set<string>;
  reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics;
  stateDir?: string; trajectoryRoots?: ImportSourceRoots;
}): void {
  if (input.turnId && input.handledErrorTurnIds?.has(input.turnId)) return;
  const turnId = input.turnId ?? `err_${randomUUID()}`;
  if (input.handledErrorTurnIds) {
    if (input.handledErrorTurnIds.size >= 500) input.handledErrorTurnIds.clear();
    input.handledErrorTurnIds.add(turnId);
  }
  const timestamp = new Date().toISOString();
  const event: NormalizedTurnEvent = {
    seq: input.target.handle.getState().latestSeq, sessionId: input.target.handle.sessionId, turnId,
    partnerId: input.target.partnerId, timestamp, kind: 'turn_error', code: input.code, message: input.message,
    ...(input.reauthRequired !== undefined ? { reauthRequired: input.reauthRequired } : {}),
    ...(input.reauthKind ? { reauthKind: input.reauthKind } : {}),
    ...(input.authDiagnostics ? { authDiagnostics: input.authDiagnostics } : {}),
  };
  input.emitStreamEvent({ conversationId: input.target.conversationId, threadId: input.target.threadId, timestamp, payload: { type: 'turn_event', daemonSessionId: input.target.handle.sessionId, event } });
  persistTurnErrorMessage({
    appendChatMessage: input.appendChatMessage, target: input.target, turnId, code: input.code, message: input.message,
    reauthRequired: input.reauthRequired, reauthKind: input.reauthKind, authDiagnostics: input.authDiagnostics,
  });
}

function handleTurnErrorEvent(
  deps: ScopeTurnHandlerDeps, target: ScopeTurnTarget, event: Extract<NormalizedTurnEvent, { kind: 'turn_error' }>,
): void {
  const settled = target.activeTurn;
  target.activeTurn = null;
  syncExternalSessionId(deps.store, target);
  const authFields = resolveTurnAuthDiagnostics(target.harness, event);
  const failoverHandled = deps.canFailoverTurnError?.(target, settled, { turnId: event.turnId, code: event.code, message: event.message }) ?? false;
  if (!failoverHandled && (!event.turnId || !deps.handledErrorTurnIds?.has(event.turnId))) {
    if (event.turnId && deps.handledErrorTurnIds) {
      if (deps.handledErrorTurnIds.size >= 500) deps.handledErrorTurnIds.clear();
      deps.handledErrorTurnIds.add(event.turnId);
    }
    const resolvedAskRequestIds = getTurnResolvedAskRequestIds(settled);
    const resolvedAskAnswers = resolveTurnAskAnswers(deps.store, resolvedAskRequestIds);
    persistTurnErrorMessage({ appendChatMessage: deps.appendChatMessage, target, turnId: event.turnId, code: event.code, message: event.message, resolvedAskRequestIds, resolvedAskAnswers, ...authFields });
  }
  deps.onTurnSettled(target, settled, { kind: 'error', summary: `[${event.code}] ${event.message}`, code: event.code, message: event.message, failoverHandled, ...authFields });
}

function ensureActiveTurnTracker(target: ScopeTurnTarget, turnId: string): ActiveTurnTracker {
  if (!target.activeTurn) target.activeTurn = createActiveTurnTracker({ turnId });
  return target.activeTurn;
}

function dispatchStreamingTurnEvent(
  deps: ScopeTurnHandlerDeps,
  target: ScopeTurnTarget,
  canonical: NormalizedTurnEvent,
): boolean {
  if (canonical.kind === 'turn_started') {
    if (!target.activeTurn) target.activeTurn = createActiveTurnTracker({ turnId: canonical.turnId });
    else target.activeTurn.turnId = canonical.turnId;
    turnPromptTokensByTracker.set(target.activeTurn, estimateTokenCount(canonical.promptText));
    target.activeTurn.trajectory.applyEvent(canonical);
    syncExternalSessionId(deps.store, target);
    return true;
  }
  if (canonical.kind === 'text_delta') {
    const active = ensureActiveTurnTracker(target, canonical.turnId);
    active.textBuffer += canonical.delta;
    active.trajectory.applyEvent(canonical);
    return true;
  }
  if (canonical.kind === 'thinking_delta' || canonical.kind === 'tool_call' || canonical.kind === 'tool_call_update') {
    ensureActiveTurnTracker(target, canonical.turnId).trajectory.applyEvent(canonical);
    return true;
  }
  return false;
}

function isStaleDispatchResult(target: ScopeTurnTarget, event: NormalizedTurnEvent) {
  if (event.kind !== 'turn_completed' && event.kind !== 'turn_error') return false;
  const turnId = target.activeTurn?.turnId;
  return event.turnId !== turnId && (event.turnId.startsWith('dispatch:') || turnId?.startsWith('dispatch:'));
}

export function createScopeTurnEventHandler(deps: ScopeTurnHandlerDeps) {
  return (target: ScopeTurnTarget, event: NormalizedTurnEvent): void => {
    if (isStaleDispatchResult(target, event) || (event.kind === 'tool_call_update' && !target.activeTurn)) return;
    const canonical = 'isReplay' in event && event.isReplay !== undefined ? ({ ...event, isReplay: undefined } as NormalizedTurnEvent) : event;
    deps.emitStreamEvent({
      conversationId: target.conversationId, threadId: target.threadId, timestamp: canonical.timestamp,
      payload: { type: 'turn_event', daemonSessionId: target.handle.sessionId, event: canonical },
    });
    if (dispatchStreamingTurnEvent(deps, target, canonical)) return;
    switch (canonical.kind) {
      case 'permission_requested': handlePermissionRequested(deps, target, canonical); return;
      case 'permission_resolved': handlePermissionResolved(deps, target, canonical); return;
      case 'turn_completed': handleTurnCompleted(deps, target, canonical); return;
      case 'turn_error': handleTurnErrorEvent(deps, target, canonical); return;
    }
  };
}
