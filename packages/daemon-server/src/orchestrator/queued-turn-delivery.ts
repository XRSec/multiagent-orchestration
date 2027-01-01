/**
 * Purpose: Queued-turn pre-delivery rollover wait, stale-session reopen, and prompt refresh coordinator.
 * Context: Prevents Epoch rollover races where drained FIFO messages run on stale >400K handles with pre-rollover prompts.
 * Exports/Usage: Export QueuedPromptRefreshStore, bindSessionEpochId, bindTrackerEpochId, recordQueuedTurnEnqueued, and scheduleQueuedTurnDrain.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/epoch-store.ts, and ./scope-session-lifecycle.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PartnerDeliveryTarget, PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type { HarnessId, ImageAttachment, MessageDeliveryMode, QueuedPartnerMessage, SteerFallbackReason } from '@multiagent/agent-bridge/contracts';
import type { CompanionBriefResult } from '../blackboard/companion-distiller.ts';
import { EpochStore, type SessionEpochRecord } from '../blackboard/epoch-store.ts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import type { FailoverHandoffHooks, FailoverPromptWithMetaResult } from './dm-retry-delivery.ts';
import { setTurnExpectedEpochId } from './epoch-usage-helper.ts';
import type { EpochRolloverRuntime } from './epoch-rollover-runtime.ts';
import { reanchorQueuedMessagesOnDelivery, refreshReanchoredSnapshots } from './queued-delivery-reanchor.ts';
import type { QueuedTurnMeta, QueuedTurnMetadataStore } from './queued-turn-metadata.ts';
import {
  emitTurnErrorAndPersist, settleScopeHandoffs,
  type ChatMessageAppender, type DispatchScopeInput, type EnsureScopeSessionInput,
  type PooledScopeSession, type StreamEmitter, type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import { evaluatePartnerSessionLease, resolveScopeCwd, toLeaseCheckSessionInfo } from './session-lease-helper.ts';
import type { ActiveTurnTracker, TurnCompletionResult, TurnWaiter } from './turn-trajectory.ts';
import { withQueuedDispatchProvenance } from './queued-turn-metadata.ts';

export interface QueuedPromptRefreshMeta {
  readonly rawPromptText: string;
  readonly originalDisplayText?: string;
  readonly perceivedIntent?: string;
  readonly companionBrief?: CompanionBriefResult | null;
  readonly routeModelId?: string;
  readonly dispatchTurnId?: string;
  readonly dispatchLaunch?: DispatchJobRecord['launch'];
  readonly triggerMessageId?: string;
  readonly queuedEpochId?: string;
}

const MAX_REFRESH_ENTRIES_PER_SCOPE = 512;
const pooledEpochIds = new WeakMap<PooledScopeSession, string>();

export function resolveScopeActiveEpochId(db: DatabaseSync, input: { conversationId: string; threadId?: string | null; partnerId: string }): string | undefined {
  return new EpochStore(db).getActiveEpoch(input.conversationId, input.partnerId, input.threadId)?.id;
}

export function bindSessionEpochId(db: DatabaseSync, pooled: PooledScopeSession): void {
  const activeId = resolveScopeActiveEpochId(db, pooled);
  if (activeId) pooledEpochIds.set(pooled, activeId);
}

export function getPooledEpochId(pooled: PooledScopeSession): string | undefined {
  return pooledEpochIds.get(pooled);
}

export function bindTrackerEpochId(db: DatabaseSync, pooled: PooledScopeSession, tracker: ActiveTurnTracker): void {
  const activeId = new EpochStore(db).getActiveEpoch(pooled.conversationId, pooled.partnerId, pooled.threadId)?.id;
  if (activeId) setTurnExpectedEpochId(tracker, activeId);
}

export class QueuedPromptRefreshStore {
  readonly #byScope = new Map<string, Map<string, QueuedPromptRefreshMeta>>();

  set(scopeKey: string, messageId: string, meta: QueuedPromptRefreshMeta): void {
    let scopeMap = this.#byScope.get(scopeKey);
    if (!scopeMap) { scopeMap = new Map(); this.#byScope.set(scopeKey, scopeMap); }
    scopeMap.set(messageId, meta);
    while (scopeMap.size > MAX_REFRESH_ENTRIES_PER_SCOPE) {
      const oldest = scopeMap.keys().next().value;
      if (oldest === undefined) break;
      scopeMap.delete(oldest);
    }
  }

  take(scopeKey: string, messageId: string): QueuedPromptRefreshMeta | undefined {
    const scopeMap = this.#byScope.get(scopeKey);
    const entry = scopeMap?.get(messageId);
    if (!scopeMap || !entry) return undefined;
    scopeMap.delete(messageId);
    if (scopeMap.size === 0) this.#byScope.delete(scopeKey);
    return entry;
  }

  clearScope(scopeKey: string): void { this.#byScope.delete(scopeKey); }

  clearConversation(conversationId: string): string[] {
    const prefix = `${conversationId}::`;
    const cleared: string[] = [];
    for (const key of [...this.#byScope.keys()]) if (key.startsWith(prefix)) { this.#byScope.delete(key); cleared.push(key); }
    return cleared;
  }
}

export function recordQueuedTurnEnqueued(deps: {
  readonly queuedMeta: QueuedTurnMetadataStore;
  readonly refreshMeta: QueuedPromptRefreshStore;
  readonly store: DaemonSqliteStore;
  readonly db: DatabaseSync;
  readonly scopeKey: string;
  readonly messageId: string;
  readonly input: DispatchScopeInput;
  readonly pooled: PooledScopeSession;
  readonly entryEpochId?: string;
  readonly handoffId?: string;
  readonly waiter?: TurnWaiter;
  readonly routeState?: TurnRouteAttemptState;
}): void {
  deps.queuedMeta.setMeta(deps.scopeKey, deps.messageId, {
    handoffId: deps.handoffId,
    waiter: deps.waiter,
    routeState: deps.routeState,
  });
  const activeEpochId = deps.entryEpochId ?? resolveScopeActiveEpochId(deps.db, deps.pooled) ?? getPooledEpochId(deps.pooled);
  const originalDisplayText = deps.input.messageId ? deps.store.getMessageById(deps.input.messageId)?.content : undefined;
  deps.refreshMeta.set(deps.scopeKey, deps.messageId, {
    rawPromptText: deps.input.rawPromptText ?? deps.input.promptText,
    ...(originalDisplayText !== undefined ? { originalDisplayText } : {}),
    ...(deps.input.perceivedIntent !== undefined ? { perceivedIntent: deps.input.perceivedIntent } : {}),
    ...(deps.input.companionBrief !== undefined ? { companionBrief: deps.input.companionBrief } : {}),
    ...(deps.input.routeModelId ? { routeModelId: deps.input.routeModelId } : {}),
    ...(deps.input.dispatchTurnId ? { dispatchTurnId: deps.input.dispatchTurnId } : {}),
    ...(deps.input.dispatchLaunch ? { dispatchLaunch: deps.input.dispatchLaunch } : {}),
    ...(deps.input.messageId ? { triggerMessageId: deps.input.messageId } : {}),
    ...(activeEpochId ? { queuedEpochId: activeEpochId } : {}),
  });
}

export function recordSteerFallbackMeta(
  refreshMeta: QueuedPromptRefreshStore,
  db: DatabaseSync,
  pooled: PooledScopeSession,
  messageId: string,
  text: string,
): void {
  const activeEpochId =
    new EpochStore(db).getActiveEpoch(pooled.conversationId, pooled.partnerId, pooled.threadId)?.id
    ?? getPooledEpochId(pooled);
  refreshMeta.set(pooled.scopeKey, messageId, {
    rawPromptText: text,
    originalDisplayText: text,
    ...(activeEpochId ? { queuedEpochId: activeEpochId } : {}),
  });
}

export interface QueuedTurnDrainDeps {
  readonly pooled: PooledScopeSession; readonly drainingScopes: Set<string>;
  readonly orchestration: PartnerOrchestrationHub; readonly queuedMeta: QueuedTurnMetadataStore;
  readonly refreshMeta: QueuedPromptRefreshStore; readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore; readonly rollover: EpochRolloverRuntime;
  readonly sessions: ReadonlyMap<string, PooledScopeSession>; readonly isPoolClosed: () => boolean;
  readonly emitStreamEvent: StreamEmitter; readonly appendChatMessage: ChatMessageAppender;
  readonly awaitPendingRollovers?: (conversationId: string) => Promise<void>;
  readonly failoverHandoff?: FailoverHandoffHooks;
  readonly getActiveRouteHarness?: (conversationId: string, threadId: string | null, partnerId: string, modelOverride?: string) => HarnessId | undefined;
  readonly defaultStartupModelProvider?: () => string | null | undefined;
  readonly onScopeIdleAfterSettle?: (pooled: PooledScopeSession) => void | Promise<void>;
  readonly reopenScopeSession: (input: EnsureScopeSessionInput) => Promise<PooledScopeSession>;
  readonly startBackgroundTurn: (
    pooled: PooledScopeSession, text: string, handoffIds: string[], waiters: TurnWaiter[],
    attachments?: readonly ImageAttachment[], routeState?: TurnRouteAttemptState,
    attemptedAgyAccounts?: ReadonlySet<string>, turnId?: string,
  ) => void;
}

interface ExecuteDrainedQueuedTurnDeps extends QueuedTurnDrainDeps {
  readonly drained: { readonly message: QueuedPartnerMessage; readonly formattedText: string };
  readonly meta: QueuedTurnMeta | undefined; readonly refreshMetaEntry: QueuedPromptRefreshMeta | undefined;
  readonly queuedMessageId?: string;
}

interface DrainTransitionDecision {
  readonly kind: 'ready' | 'closed'; readonly current?: PooledScopeSession;
  readonly targetHarness: HarnessId; readonly needsForceFresh: boolean;
  readonly needsReopen: boolean; readonly needsPromptRefresh: boolean;
}

const OUTBOUND_XML_TAGS = [
  'companion_brief', 'group_blackboard', 'active_affairs', 'workflow_state',
  'group_roster', 'epoch_handoff', 'perceived_intent', 'group_role_charter', 'partner_memory',
];

function stripStaleOutboundSections(text: string): string {
  let cleaned = text;
  for (const tag of OUTBOUND_XML_TAGS) {
    cleaned = cleaned.replace(new RegExp(`\\n\\n<${tag}\\b[^>]*/>`, 'g'), '');
    cleaned = cleaned.replace(new RegExp(`\\n\\n<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  return cleaned.trim() ? cleaned : text;
}

function resolveRefreshedUserText(
  drained: { readonly message: QueuedPartnerMessage },
  meta: QueuedTurnMeta | undefined,
  refreshMeta: QueuedPromptRefreshMeta | undefined,
): string {
  if (refreshMeta) {
    const edited = meta?.provenance?.visibility === 'user' ? meta.provenance.displayText : undefined;
    if (edited !== undefined && refreshMeta.originalDisplayText !== undefined && edited !== refreshMeta.originalDisplayText) {
      return refreshMeta.rawPromptText.includes(refreshMeta.originalDisplayText)
        ? refreshMeta.rawPromptText.replace(refreshMeta.originalDisplayText, edited)
        : edited;
    }
    return refreshMeta.rawPromptText;
  }
  if (meta?.provenance?.visibility === 'user' && meta.provenance.displayText !== undefined) {
    const reconstructed = `${meta.provenance.internalPrefix ?? ''}${meta.provenance.displayText}${meta.provenance.internalSuffix ?? ''}`;
    return stripStaleOutboundSections(reconstructed);
  }
  return stripStaleOutboundSections(drained.message.text);
}

function resolveQueuedTargetHarness(
  deps: ExecuteDrainedQueuedTurnDeps,
  current: PooledScopeSession | undefined,
): HarnessId {
  const { pooled, refreshMetaEntry, meta } = deps;
  if (refreshMetaEntry?.dispatchLaunch?.harness) return refreshMetaEntry.dispatchLaunch.harness;
  const convConfig = resolveScopedRuntimeConfig(deps.store, pooled.conversationId, pooled.threadId);
  const effectiveModel = resolveEffectiveRoutingModel({
    convModelOverride: convConfig?.modelOverride,
    launchModelOverride: refreshMetaEntry?.routeModelId ?? meta?.routeState?.routeModelId,
    partnerDefaultModel: deps.store.getPartner(pooled.partnerId)?.defaultModel,
    defaultStartupModel: deps.defaultStartupModelProvider?.(),
  });
  const activeRoute = deps.getActiveRouteHarness?.(pooled.conversationId, pooled.threadId, pooled.partnerId, effectiveModel);
  if (activeRoute) return activeRoute;
  if (convConfig?.harness) return convConfig.harness;
  return current?.harness ?? pooled.harness;
}

function isEpochRotatedForPooled(
  activePooled: PooledScopeSession,
  activeEpoch: SessionEpochRecord | undefined,
): { rotated: boolean; knownSameEpoch: boolean; pooledEpochId?: string } {
  const pooledEpochId = getPooledEpochId(activePooled);
  const knownSameEpoch = Boolean(pooledEpochId && activeEpoch && pooledEpochId === activeEpoch.id);
  if (!activeEpoch || knownSameEpoch) {
    return { rotated: false, knownSameEpoch, pooledEpochId };
  }
  const driftedEpochId = Boolean(
    pooledEpochId &&
      activeEpoch.id !== pooledEpochId &&
      (!activeEpoch.externalSessionId || activeEpoch.externalSessionId !== activePooled.handle.externalSessionId),
  );
  const emptyRotatedEpoch = !activeEpoch.externalSessionId && activeEpoch.epochNo > 0 && activeEpoch.contextTokens === 0;
  const externalIdDrifted = Boolean(
    activePooled.handle.externalSessionId &&
      activeEpoch.externalSessionId &&
      activeEpoch.externalSessionId !== activePooled.handle.externalSessionId,
  );
  return { rotated: driftedEpochId || emptyRotatedEpoch || externalIdDrifted, knownSameEpoch, pooledEpochId };
}

function evaluateQueuedDrainTransition(deps: ExecuteDrainedQueuedTurnDeps): DrainTransitionDecision {
  const { pooled, refreshMetaEntry } = deps;
  const current = deps.sessions.get(pooled.scopeKey);
  const activePooled = current ?? pooled;
  const targetHarness = resolveQueuedTargetHarness(deps, current);
  const persisted = deps.store.getPartnerScopeSession(pooled.conversationId, pooled.threadId, pooled.partnerId);
  const activeEpoch = new EpochStore(deps.blackboardStore.db).getActiveEpoch(pooled.conversationId, pooled.partnerId, pooled.threadId);
  const lease = evaluatePartnerSessionLease({
    blackboardStore: deps.blackboardStore, conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId,
    cached: current ? toLeaseCheckSessionInfo(current) : undefined, persisted,
    currentRuntimeEpochSha256: activePooled.handle.snapshot.runtimeEpochSha256,
    harness: targetHarness, effectiveCwd: resolveScopeCwd(pooled.cwd),
    permissionPolicy: activePooled.permissionPolicy, modelOverride: refreshMetaEntry?.dispatchLaunch?.model ?? activePooled.modelOverride,
    rollover: deps.rollover, leasePolicy: deps.rollover.leasePolicy,
    allowIdleRollover: deps.blackboardStore.getConversationDistillMode(pooled.conversationId) === 'auto',
  });
  const { rotated: epochRotated, knownSameEpoch, pooledEpochId } = isEpochRotatedForPooled(activePooled, activeEpoch);
  const unexpectedClose = current === pooled && pooled.handle.getState().state === 'closed'
    && !epochRotated && lease.action === 'rotate_lease' && lease.reason === 'session_open' && !lease.forceFresh;
  if (unexpectedClose) return { kind: 'closed', current, targetHarness, needsForceFresh: false, needsReopen: false, needsPromptRefresh: false };
  const handleClosed = !current || current.handle.getState().state === 'closed';
  const needsForceFresh = Boolean(epochRotated || (lease.action === 'rotate_lease' && lease.forceFresh));
  const needsReopen = Boolean(handleClosed || needsForceFresh || lease.action === 'rotate_lease');
  const queuedEpochChanged = Boolean(activeEpoch && ((refreshMetaEntry?.queuedEpochId && refreshMetaEntry.queuedEpochId !== activeEpoch.id) || (pooledEpochId && !knownSameEpoch)));
  const needsPromptRefresh = Boolean(needsReopen || current !== pooled || queuedEpochChanged);
  return { kind: 'ready', current, targetHarness, needsForceFresh, needsReopen, needsPromptRefresh };
}

function isPoolOrConversationUnavailable(deps: ExecuteDrainedQueuedTurnDeps): boolean {
  if (deps.isPoolClosed()) return true;
  const conv = deps.store.getConversation(deps.pooled.conversationId);
  return !conv || conv.trashedAt !== null || conv.archivedAt !== null;
}

function failQueuedTurnClosed(
  deps: ExecuteDrainedQueuedTurnDeps, target: PooledScopeSession,
  handoffId: string | undefined, waiters: readonly TurnWaiter[], message: string, code = 'SESSION_CLOSED',
): void {
  emitTurnErrorAndPersist({ emitStreamEvent: deps.emitStreamEvent, appendChatMessage: deps.appendChatMessage, target, code, message });
  if (handoffId) settleScopeHandoffs(deps.store, deps.emitStreamEvent, [handoffId], 'failed', message);
  const err = new Error(message);
  for (const w of waiters) w.reject(err);
}

function refreshQueuedPromptIfNeeded(
  deps: ExecuteDrainedQueuedTurnDeps, decision: DrainTransitionDecision,
): FailoverPromptWithMetaResult | undefined {
  if (!decision.needsPromptRefresh || !deps.failoverHandoff) return undefined;
  const { pooled, drained, meta, refreshMetaEntry } = deps;
  const userText = resolveRefreshedUserText(drained, meta, refreshMetaEntry);
  const hasActiveEngineSession = !(decision.needsForceFresh || decision.needsReopen);
  const triggerMessageId = refreshMetaEntry?.triggerMessageId ?? deps.queuedMessageId;
  return deps.failoverHandoff.assemblePromptWithMeta({
    conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId,
    harness: decision.targetHarness, userText, perceivedIntent: refreshMetaEntry?.perceivedIntent,
    companionBrief: refreshMetaEntry?.companionBrief, hasActiveEngineSession,
    ...(decision.needsForceFresh ? { forceFresh: true } : {}), deferHandoffCommit: true,
    ...(triggerMessageId ? { triggerMessageId } : {}),
  } as Parameters<FailoverHandoffHooks['assemblePromptWithMeta']>[0]);
}

async function resolveTargetPooledSession(
  deps: ExecuteDrainedQueuedTurnDeps,
  decision: DrainTransitionDecision,
  assembled: FailoverPromptWithMetaResult | undefined,
): Promise<PooledScopeSession> {
  const shouldReopen = decision.needsReopen || Boolean(assembled && 'forceFresh' in assembled && (assembled as { forceFresh?: boolean }).forceFresh);
  if (!shouldReopen && decision.current) return decision.current;
  const { pooled, refreshMetaEntry } = deps;
  return deps.reopenScopeSession({
    conversationId: pooled.conversationId,
    threadId: pooled.threadId,
    partnerId: pooled.partnerId,
    harness: decision.targetHarness,
    cwd: pooled.cwd,
    forceFresh: Boolean(decision.needsForceFresh || (assembled as { forceFresh?: boolean } | undefined)?.forceFresh),
    ...(refreshMetaEntry?.dispatchLaunch ? { dispatchLaunch: refreshMetaEntry.dispatchLaunch } : {}),
  });
}

function buildFinalQueuedPrompt(
  deps: ExecuteDrainedQueuedTurnDeps,
  assembled: FailoverPromptWithMetaResult | undefined,
): string {
  if (!assembled) return deps.drained.formattedText;
  const remaining = deps.orchestration.getQueueStatus(deps.pooled.scopeKey).items.length;
  return remaining > 0
    ? `${assembled.prompt}\n\n(Queue note: ${remaining} more message(s) waiting in FIFO queue.)`
    : assembled.prompt;
}

function releaseClaimSafe(deps: ExecuteDrainedQueuedTurnDeps, claim?: { epochId: string; token: string }): void {
  if (claim) deps.failoverHandoff?.releaseClaim(claim.epochId, claim.token);
}

function clearDrainingState(
  deps: Pick<ExecuteDrainedQueuedTurnDeps, 'pooled' | 'drainingScopes'>,
  targetPooled?: PooledScopeSession,
): void {
  deps.drainingScopes.delete(deps.pooled.scopeKey);
  deps.pooled.draining = false;
  if (targetPooled) targetPooled.draining = false;
}

function launchRefreshedQueuedTurn(
  deps: ExecuteDrainedQueuedTurnDeps,
  targetPooled: PooledScopeSession,
  assembled: FailoverPromptWithMetaResult | undefined,
  handoffId: string | undefined,
  waiters: TurnWaiter[],
  routeState: TurnRouteAttemptState | undefined,
  claimedHandoff: { epochId: string; token: string } | undefined,
  markHandedOff: () => void,
): { epochId: string; token: string } | undefined {
  if (deps.queuedMessageId) {
    const reanchored = reanchorQueuedMessagesOnDelivery({ store: deps.store, emitStreamEvent: deps.emitStreamEvent, messageIds: [deps.queuedMessageId] });
    if (reanchored.length > 0) void refreshReanchoredSnapshots(deps.store, reanchored);
  }
  if (handoffId) {
    const updated = deps.store.updateTaskHandoff(handoffId, { status: 'running' });
    deps.emitStreamEvent({ conversationId: targetPooled.conversationId, threadId: targetPooled.threadId, payload: { type: 'handoff_updated', handoff: updated } });
  }
  const finalPrompt = buildFinalQueuedPrompt(deps, assembled);
  const nextRouteState = routeState ? { ...routeState, outboundText: finalPrompt } : undefined;
  const msgId = deps.drained.message.messageId;
  const turnId = msgId.startsWith('dispatch:') ? msgId : deps.refreshMetaEntry?.dispatchTurnId;
  clearDrainingState(deps, targetPooled);
  markHandedOff();
  deps.startBackgroundTurn(targetPooled, finalPrompt, handoffId ? [handoffId] : [], waiters, deps.drained.message.attachments, nextRouteState, undefined, turnId);
  if (claimedHandoff) deps.failoverHandoff?.commitClaim(claimedHandoff.epochId, claimedHandoff.token);
  return undefined;
}

export async function executeDrainedQueuedTurn(deps: ExecuteDrainedQueuedTurnDeps): Promise<void> {
  const { pooled, meta } = deps;
  const { handoffId, waiters = [], routeState } = meta ?? {};
  let targetPooled: PooledScopeSession | undefined = pooled;
  let claimedHandoff: { epochId: string; token: string } | undefined;
  let handedOffToTurn = false;
  try {
    await deps.awaitPendingRollovers?.(pooled.conversationId);
    if (isPoolOrConversationUnavailable(deps)) {
      failQueuedTurnClosed(deps, pooled, handoffId, waiters, 'Session closed before queued turn ran.');
      return;
    }
    const decision = evaluateQueuedDrainTransition(deps);
    if (decision.kind === 'closed') {
      failQueuedTurnClosed(deps, pooled, handoffId, waiters, 'Session closed before queued turn ran.');
      return;
    }
    const assembled = refreshQueuedPromptIfNeeded(deps, decision);
    if (assembled?.epochId && assembled.handoffClaimToken) {
      claimedHandoff = { epochId: assembled.epochId, token: assembled.handoffClaimToken };
    }
    targetPooled = await resolveTargetPooledSession(deps, decision, assembled);
    claimedHandoff = launchRefreshedQueuedTurn(
      deps, targetPooled, assembled, handoffId, waiters, routeState, claimedHandoff,
      () => { handedOffToTurn = true; },
    );
  } catch (err) {
    releaseClaimSafe(deps, claimedHandoff);
    const msg = err instanceof Error ? err.message : String(err);
    failQueuedTurnClosed(deps, targetPooled ?? pooled, handoffId, waiters, msg);
  } finally {
    if (!handedOffToTurn) clearDrainingState(deps, targetPooled);
  }
}

export function scheduleQueuedTurnDrain(deps: QueuedTurnDrainDeps): void {
  const { pooled, drainingScopes } = deps;
  if (pooled.draining || drainingScopes.has(pooled.scopeKey)) return;
  const drained = deps.orchestration.drainNextForRecipient(pooled.scopeKey);
  if (!drained) {
    queueMicrotask(() => { void deps.onScopeIdleAfterSettle?.(pooled); });
    return;
  }
  pooled.draining = true;
  drainingScopes.add(pooled.scopeKey);
  const meta = deps.queuedMeta.take(pooled.scopeKey, drained.message.messageId);
  const refreshMetaEntry = deps.refreshMeta.take(pooled.scopeKey, drained.message.messageId);
  const queuedMessageId = meta?.provenance?.visibility === 'internal' ? undefined : drained.message.messageId;
  queueMicrotask(() => {
    void executeDrainedQueuedTurn({ ...deps, drained, meta, refreshMetaEntry, queuedMessageId });
  });
}

export async function dispatchAndWaitScope(deps: {
  readonly store: DaemonSqliteStore;
  readonly db: DatabaseSync;
  readonly orchestration: PartnerOrchestrationHub;
  readonly queuedMeta: QueuedTurnMetadataStore;
  readonly refreshMeta: QueuedPromptRefreshStore;
  readonly pooled: PooledScopeSession;
  readonly input: Omit<DispatchScopeInput, 'deliveryMode'> & { deliveryMode?: MessageDeliveryMode };
  readonly entryEpochId?: string;
  readonly routeState: TurnRouteAttemptState | undefined;
  readonly isQueued: (scopeKey: string, messageId: string) => boolean;
  readonly createDeliveryTarget: (pooled: PooledScopeSession, handoffId?: string, waiter?: TurnWaiter, routeState?: TurnRouteAttemptState) => PartnerDeliveryTarget;
}): Promise<TurnCompletionResult> {
  const { pooled, input, routeState } = deps;
  let resolveTurn!: (r: TurnCompletionResult) => void;
  let rejectTurn!: (e: Error) => void;
  const promise = new Promise<TurnCompletionResult>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
  const waiter: TurnWaiter = { resolve: resolveTurn, reject: rejectTurn };
  const deliveryMode = input.deliveryMode ?? 'queue';
  const receipt = await withQueuedDispatchProvenance(deps.store, pooled.scopeKey, input, deps.queuedMeta, deps.isQueued, () =>
    deps.orchestration.sendMessage({
      provenance: input.provenance, recipientId: pooled.scopeKey, text: input.promptText, attachments: input.attachments,
      deliveryMode, target: deps.createDeliveryTarget(pooled, input.handoffId, waiter, routeState), targetIsLead: input.targetIsLead,
      ...(input.messageId ? { messageId: input.messageId } : {}),
    }));
  if (receipt.wakeKind === 'queued' && receipt.queuedMessageId) {
    recordQueuedTurnEnqueued({ queuedMeta: deps.queuedMeta, refreshMeta: deps.refreshMeta, store: deps.store, db: deps.db, scopeKey: pooled.scopeKey, messageId: receipt.queuedMessageId, input: { ...input, deliveryMode }, pooled, entryEpochId: deps.entryEpochId, handoffId: input.handoffId, waiter, routeState });
  } else if (receipt.wakeKind === 'steered' && pooled.activeTurn) pooled.activeTurn.waiters.push(waiter);
  return promise;
}

export async function steerPooledScopeSession(deps: {
  readonly db: DatabaseSync;
  readonly orchestration: PartnerOrchestrationHub;
  readonly queuedMeta: QueuedTurnMetadataStore;
  readonly refreshMeta: QueuedPromptRefreshStore;
  readonly pooled: PooledScopeSession;
  readonly text: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly createDeliveryTarget: (pooled: PooledScopeSession) => PartnerDeliveryTarget;
}): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
  const { pooled, text, attachments } = deps;
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const result = await pooled.handle.steer(hasAttachments ? { text, attachments } : { text });
  if (result.outcome === 'fallback_queued') {
    const release = deps.queuedMeta.pushInFlightProvenance(pooled.scopeKey, text, { visibility: 'internal', callerId: 'operator' });
    try {
      const receipt = await deps.orchestration.sendMessage({
        provenance: { callerId: 'operator', callerKind: 'lead', attested: true }, recipientId: pooled.scopeKey,
        text, ...(hasAttachments ? { attachments } : {}), deliveryMode: 'queue', target: deps.createDeliveryTarget(pooled),
      });
      if (receipt.wakeKind === 'queued' && receipt.queuedMessageId) recordSteerFallbackMeta(deps.refreshMeta, deps.db, pooled, receipt.queuedMessageId, text);
    } finally { release(); }
  }
  return result;
}
