/**
 * Purpose: Deterministic final-completion settlement and outbound callback engine for @multiagent/daemon-server.
 * Context: Evaluates conversation/harness settlement, atomically claims callbacks, formats summaries, and dispatches deliveries.
 * Exports/Usage: Export CallbackService and CallbackServiceOptions from './callback-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ./callback-store.ts, ./callback-dispatcher.ts.
 */
import type { GroupAffairsSnapshot } from '../blackboard/workflow-types.ts';
import type {
  CallbackDeliveryRecord,
  CallbackRegistrationResult,
  CastorProbeResult,
  ConversationOrigin,
  DaemonStreamEnvelope,
  DispatchJobsSnapshot,
  ManagedHarnessRunRecord,
  MessageDispatchResult,
  TaskCallbackRecord,
  TaskCallbackRequest,
  TestCallbackRequest,
  WorkbenchSettings,
} from '../contracts.ts';
import {
  DEFAULT_CASTOR_MCP_URL,
  resolveConversationNotificationConfig,
  shouldDispatchNotificationForLevel,
  type AttentionNotificationCandidate,
} from '../contracts-callbacks.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { annotateCallbackPayload, coalesceCallbacks, type CallbackGroup } from './callback-coalesce.ts';
import { CallbackSettlement } from './callback-settlement.ts';
import { CallbackDispatcher, buildTargetSummary } from './callback-dispatcher.ts';
import {
  formatConversationCallbackPayload,
  formatManagedHarnessCallbackPayload,
  type FormatCallbackDeps,
  type FormattedCallbackPayload,
} from './callback-formatter.ts';
import {
  ACTIVE_DISPATCH_JOB_STATUSES,
  BOARD_SETTLEMENT_EVENTS,
  collectPendingConversationThreadIds,
  isScopedCallbackReady, settlementConversationId, unansweredTrigger,
} from './callback-scope-guard.ts';
import type { CallbackStore } from './callback-store.ts';
import {
  buildRegistrationStatus,
  hasAntiLoopMarker,
  normalizeCallbackSettings,
  resolveTargetForRequest,
  shouldAutoFallback,
} from './callback-targets.ts';
import { executeRetryCallbackDelivery, executeTestCallback, type TestRetryDeps } from './callback-test-retry.ts';

const DEFAULT_SETTLE_DEBOUNCE_MS = 40;
const SETTLEMENT_TRIGGER_EVENTS = new Set([
  'turn_event',
  'message_created',
  'partner_skipped',
  'queue_updated',
  'group_wake_updated',
  'dispatch_jobs_updated',
  'managed_harness_updated',
  ...BOARD_SETTLEMENT_EVENTS,
]);

export interface CallbackServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly callbackStore: CallbackStore;
  readonly dispatcher: CallbackDispatcher;
  readonly getSettings: () => WorkbenchSettings;
  readonly listActiveTurns: (conversationId?: string) => Array<{ threadId: string | null }>;
  readonly listConversationQueue: (conversationId: string, threadId?: string | null) => unknown[];
  readonly listGroupWakes: (conversationId: string, threadId?: string | null) => unknown[];
  readonly getDispatchSnapshot: (conversationId: string) => DispatchJobsSnapshot;
  readonly hasPendingDispatchWake: (conversationId: string) => boolean;
  readonly listManagedHarnesses: (conversationId?: string) => ManagedHarnessRunRecord[];
  readonly getConversationAffairs?: (conversationId: string) => GroupAffairsSnapshot;
  readonly settleDebounceMs?: number;
}

export interface ConversationSettledInfo {
  readonly explicitChannelIds: ReadonlySet<string>;
  readonly attentionNeeded?: boolean;
}

export type ConversationSettledListener = (
  conversationId: string,
  threadId: string | null,
  info?: ConversationSettledInfo,
) => void;

export class CallbackService {
  readonly #opts: CallbackServiceOptions;
  readonly #settlement: CallbackSettlement;
  readonly #inflight = new Set<Promise<void>>();
  readonly #pendingHarnessWakes = new Map<string, number>();
  readonly #runRegistrations = new Map<string, CallbackRegistrationResult>();
  readonly #settledListeners = new Set<ConversationSettledListener>();
  readonly #attentionScopes = new Set<string>();
  readonly #closeHooks = new Set<() => Promise<void> | void>();
  #unsubscribeStream?: () => void;
  #closed = false;

  constructor(options: CallbackServiceOptions) {
    this.#opts = options;
    this.#settlement = new CallbackSettlement(
      options.settleDebounceMs ?? DEFAULT_SETTLE_DEBOUNCE_MS,
      (id, threadId) => this.#evaluateConversationSettlement(id, threadId),
    );
  }

  duringRecovery(recover: () => Promise<number>): Promise<number> {
    return this.#settlement.duringRecovery(this.#opts.callbackStore, recover);
  }

  attachStreamUnsubscribe(unsubscribe: () => void): void {
    this.#unsubscribeStream = unsubscribe;
  }

  addCloseHook(hook: () => Promise<void> | void): () => void {
    this.#closeHooks.add(hook);
    return () => this.#closeHooks.delete(hook);
  }

  onConversationSettled(listener: ConversationSettledListener): () => void {
    this.#settledListeners.add(listener);
    return () => this.#settledListeners.delete(listener);
  }

  isConversationSettled(conversationId: string, threadId: string | null = null): boolean {
    if (this.#hasActiveDispatchJobs(conversationId, threadId)) return false;
    if (this.#hasRunningHarnesses(conversationId, threadId)) return false;
    return !this.#hasActiveTurnsOrQueues(conversationId, threadId);
  }

  registerConversationCallbackOnPost(input: {
    conversationId: string;
    threadId: string | null;
    userMessageId: string;
    content: string;
    origin: ConversationOrigin;
    callback?: TaskCallbackRequest;
    dispatches: readonly MessageDispatchResult[];
  }): CallbackRegistrationResult | undefined {
    const settings = normalizeCallbackSettings(this.#opts.getSettings().callbacks);
    const request = input.callback ?? (shouldAutoFallback(input.origin, settings)
      ? { channel: 'castor', chatId: settings.castor.defaultChatId! }
      : undefined);
    if (!request) return undefined;
    if (hasAntiLoopMarker(input.content)) {
      return buildRegistrationStatus(false, undefined, 'Skipped callback registration due to anti-loop guard (hop > 1).');
    }
    const existing = this.#opts.callbackStore.getByTriggerMessageId(input.userMessageId);
    if (existing) return buildRegistrationStatus(true, existing.id);

    const resolved = resolveTargetForRequest(settings, request);
    if (!resolved.ok) return buildRegistrationStatus(false, undefined, resolved.warning);

    const partnerIds = input.dispatches.filter((d) => d.action !== 'skipped').map((d) => d.partnerId);
    const record = this.#opts.callbackStore.createCallback({
      targetKind: 'conversation',
      conversationId: input.conversationId,
      threadId: input.threadId,
      runId: null,
      triggerMessageId: input.userMessageId,
      partnerIds,
      channelId: resolved.target.channelId,
      channelKind: resolved.target.kind,
      options: request,
      label: request.label ?? null,
      affairKey: request.affairKey ?? null,
      waveId: request.waveId ?? null,
    });
    this.#settlement.schedule(input.conversationId, input.threadId);
    return buildRegistrationStatus(true, record.id);
  }

  registerManagedHarnessCallback(
    run: ManagedHarnessRunRecord,
    request?: TaskCallbackRequest,
  ): CallbackRegistrationResult | undefined {
    if (!request) return undefined;
    const settings = normalizeCallbackSettings(this.#opts.getSettings().callbacks);
    const resolved = resolveTargetForRequest(settings, request);
    if (!resolved.ok) {
      const reg = buildRegistrationStatus(false, undefined, resolved.warning);
      this.#runRegistrations.set(run.runId, reg);
      return reg;
    }
    const record = this.#opts.callbackStore.createCallback({
      targetKind: 'managed_harness',
      conversationId: run.parentConversationId === 'standalone' ? null : run.parentConversationId,
      threadId: run.parentThreadId,
      runId: run.runId,
      triggerMessageId: null,
      partnerIds: run.parentPartnerId ? [run.parentPartnerId] : [],
      channelId: resolved.target.channelId,
      channelKind: resolved.target.kind,
      options: request,
      label: request.label ?? run.title,
      affairKey: request.affairKey ?? null,
      waveId: request.waveId ?? null,
    });
    const reg = buildRegistrationStatus(true, record.id);
    this.#runRegistrations.set(run.runId, reg);
    if (run.status !== 'running') this.onManagedRunSettled(run);
    return reg;
  }

  getCallbackRegistrationByRunId(runId: string): CallbackRegistrationResult | undefined {
    const cached = this.#runRegistrations.get(runId);
    if (cached) return cached;
    const row = this.#opts.callbackStore.getLatestByRunId(runId);
    return row ? buildRegistrationStatus(row.status !== 'skipped', row.id, row.lastError ?? undefined) : undefined;
  }

  onManagedRunSettled(run: ManagedHarnessRunRecord, wakePromise?: Promise<boolean>): void {
    if (this.#closed) return;
    for (const cb of this.#opts.callbackStore.listPendingByRunId(run.runId)) {
      if (this.#opts.callbackStore.claimPendingCallback(cb.id)) {
        const [group] = coalesceCallbacks([cb], this.#opts.getSettings());
        const format = () => formatManagedHarnessCallbackPayload(cb, run, this.#formatDeps());
        this.#trackInflight(this.#executeCallbackDelivery(group, format));
      }
    }
    const convId = run.parentConversationId;
    if (!convId || convId === 'standalone') return;
    if (!wakePromise) {
      this.#settlement.schedule(convId, run.parentThreadId ?? null);
      return;
    }
    this.#pendingHarnessWakes.set(convId, (this.#pendingHarnessWakes.get(convId) ?? 0) + 1);
    void wakePromise.finally(() => {
      const next = (this.#pendingHarnessWakes.get(convId) ?? 1) - 1;
      if (next <= 0) this.#pendingHarnessWakes.delete(convId);
      else this.#pendingHarnessWakes.set(convId, next);
      this.#settlement.schedule(convId, run.parentThreadId ?? null);
    });
  }

  onDispatchWakeSettled(conversationId: string): void {
    if (!this.#closed) this.#settlement.schedule(conversationId, null);
  }

  shouldDispatchConversationNotification(conversationId: string, candidate: AttentionNotificationCandidate): boolean {
    const conv = this.#opts.store.getConversation(conversationId);
    const { level } = resolveConversationNotificationConfig(conv?.meta);
    return shouldDispatchNotificationForLevel(level, candidate);
  }

  #isSettlementTriggerPayload(payload: DaemonStreamEnvelope['payload']): boolean {
    if (!SETTLEMENT_TRIGGER_EVENTS.has(payload.type)) return false;
    if (payload.type !== 'turn_event') return true;
    return payload.event.kind === 'turn_completed' || payload.event.kind === 'turn_error';
  }

  #hasPendingOrListeners(conversationId: string): boolean {
    return this.#settledListeners.size > 0 || this.#opts.callbackStore.listPendingByConversation(conversationId).length > 0;
  }

  #recordAttentionFlag(conversationId: string, threadId: string | null, payload: DaemonStreamEnvelope['payload']): void {
    if (payload.type !== 'turn_event') return;
    if ((payload.event as { attentionNeeded?: boolean }).attentionNeeded === true) {
      this.#attentionScopes.add(`${conversationId}::${threadId ?? 'main'}`);
    }
  }

  handleStreamEnvelope(envelope: DaemonStreamEnvelope): void {
    if (this.#closed || envelope.isReplay === true) return;
    const { payload } = envelope;
    if (payload.type === 'routine_triggered') {
      this.#handleRoutineTriggered(envelope.conversationId ?? payload.conversationId, envelope.threadId ?? null, payload);
      return;
    }
    const convId = settlementConversationId(envelope);
    if (!convId || !this.#isSettlementTriggerPayload(payload)) return;
    if (!this.#hasPendingOrListeners(convId)) return;
    this.#scheduleStreamCheck(convId, envelope);
  }

  #scheduleStreamCheck(convId: string, envelope: DaemonStreamEnvelope): void {
    const { payload } = envelope;
    if (envelope.threadId === undefined && BOARD_SETTLEMENT_EVENTS.has(payload.type)) {
      const pending = this.#opts.callbackStore.listPendingByConversation(convId);
      const threadIds = collectPendingConversationThreadIds(pending, this.#settledListeners.size > 0);
      for (const tid of threadIds) this.#settlement.schedule(convId, tid);
      return;
    }
    const threadId = envelope.threadId ?? null;
    this.#recordAttentionFlag(convId, threadId, payload);
    this.#settlement.schedule(convId, threadId);
  }

  listDeliveries(limit = 10): CallbackDeliveryRecord[] {
    return this.#opts.callbackStore.listDeliveries(limit);
  }

  probeCastor(input?: { mcpUrl?: string }): Promise<CastorProbeResult> {
    const settings = normalizeCallbackSettings(this.#opts.getSettings().callbacks);
    const mcpUrl = input?.mcpUrl?.trim() || settings.castor.mcpUrl || DEFAULT_CASTOR_MCP_URL;
    return this.#opts.dispatcher.probeCastor(mcpUrl);
  }

  testCallback(input: TestCallbackRequest): Promise<CallbackDeliveryRecord> {
    return executeTestCallback(this.#testRetryDeps(), input);
  }

  retryDelivery(deliveryId: string): Promise<CallbackDeliveryRecord> {
    return executeRetryCallbackDelivery(this.#testRetryDeps(), deliveryId);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribeStream?.();
    this.#unsubscribeStream = undefined;
    this.#settlement.close();
    for (const hook of this.#closeHooks) {
      try { await hook(); } catch { /* isolate close hooks */ }
    }
    this.#closeHooks.clear();
    this.#opts.dispatcher.close();
    await Promise.allSettled([...this.#inflight]);
  }

  #hasActiveDispatchJobs(conversationId: string, threadId: string | null): boolean {
    if (this.#opts.hasPendingDispatchWake(conversationId)) return true;
    const snapshot = this.#opts.getDispatchSnapshot(conversationId);
    return snapshot.jobs.some((j) => (j.threadId ?? null) === threadId && ACTIVE_DISPATCH_JOB_STATUSES.has(j.status));
  }

  #hasRunningHarnesses(conversationId: string, threadId: string | null): boolean {
    if ((this.#pendingHarnessWakes.get(conversationId) ?? 0) > 0) return true;
    return this.#opts.listManagedHarnesses(conversationId).some(
      (r) => (r.parentThreadId ?? null) === threadId && r.status === 'running',
    );
  }

  #hasActiveTurnsOrQueues(conversationId: string, threadId: string | null): boolean {
    if (this.#opts.listActiveTurns(conversationId).some((t) => (t.threadId ?? null) === threadId)) return true;
    try {
      if (this.#opts.listConversationQueue(conversationId, threadId).length > 0) return true;
      if (this.#opts.listGroupWakes(conversationId, threadId).length > 0) return true;
    } catch {
      // Missing queue state is not proof that a restored conversation is idle.
      if (this.#opts.store.getConversation(conversationId)) this.#settlement.schedule(conversationId, threadId, 1_000);
      return true;
    }
    return false;
  }

  #readyConversationCallbacks(conversationId: string, threadId: string | null): TaskCallbackRecord[] {
    const pending = this.#opts.callbackStore.listPendingByConversation(conversationId)
      .filter((cb) => cb.targetKind === 'conversation' && cb.threadId === threadId);
    const needsAffairs = pending.some((cb) => Boolean(cb.affairKey ?? cb.options.affairKey));
    const needsDispatch = pending.some((cb) => Boolean(cb.waveId ?? cb.options.waveId));
    const affairs = needsAffairs ? this.#opts.getConversationAffairs?.(conversationId) : undefined;
    const dispatchSnapshot = needsDispatch ? this.#opts.getDispatchSnapshot(conversationId) : undefined;
    return pending.filter((cb) => isScopedCallbackReady(cb, { affairs, dispatchSnapshot }));
  }

  #claimConversationPendingCallbacks(conversationId: string, threadId: string | null): Set<string> | undefined {
    const ready = this.#readyConversationCallbacks(conversationId, threadId);
    if (!ready.length) {
      this.#settlement.resetWait(conversationId, threadId);
      return new Set();
    }
    const deps = this.#formatDeps();
    const messages = deps.listMessages(conversationId, threadId);
    const trigger = unansweredTrigger(ready, messages);
    if (this.#settlement.waitForReply(conversationId, threadId, trigger)) return undefined;
    const settings = this.#opts.getSettings();
    const claimed = this.#opts.callbackStore.claimReadyCallbacks(ready);
    const snapshot = { ...deps, listMessages: () => messages };
    for (const group of coalesceCallbacks(claimed, settings)) {
      const format = () => formatConversationCallbackPayload(group.primary, snapshot);
      this.#trackInflight(this.#executeCallbackDelivery(group, format));
    }
    return new Set(claimed.map((cb) => cb.channelId));
  }

  #evaluateConversationSettlement(conversationId: string, threadId: string | null): void {
    if (this.#closed || !this.isConversationSettled(conversationId, threadId)) {
      this.#settlement.resetWait(conversationId, threadId);
      return;
    }
    const explicitChannelIds = this.#claimConversationPendingCallbacks(conversationId, threadId);
    if (!explicitChannelIds) return;
    const attentionNeeded = this.#attentionScopes.delete(`${conversationId}::${threadId ?? 'main'}`);
    const info: ConversationSettledInfo = attentionNeeded
      ? { explicitChannelIds, attentionNeeded: true }
      : { explicitChannelIds };
    for (const listener of this.#settledListeners) {
      try { listener(conversationId, threadId, info); } catch { /* isolate listeners */ }
    }
  }

  #handleRoutineTriggered(
    conversationId: string,
    threadId: string | null,
    payload: { routineId: string; suppressedIdle?: boolean },
  ): void {
    if (payload.suppressedIdle) return;
    if (!this.shouldDispatchConversationNotification(conversationId, { eventKind: 'routine', isRoutine: true })) return;
    const settings = normalizeCallbackSettings(this.#opts.getSettings().callbacks);
    if (!shouldAutoFallback('routine', settings)) return;
    const record = this.#opts.callbackStore.createCallback({
      targetKind: 'conversation',
      conversationId,
      threadId,
      runId: null,
      triggerMessageId: null,
      partnerIds: [],
      channelId: 'castor',
      channelKind: 'castor',
      options: { channel: 'castor', chatId: settings.castor.defaultChatId!, label: `Routine ${payload.routineId}` },
      label: `Routine ${payload.routineId}`,
    });
    this.#settlement.schedule(conversationId, threadId);
    void record;
  }

  async #executeCallbackDelivery(group: CallbackGroup, format: () => FormattedCallbackPayload): Promise<void> {
    const { primary, ids, resolved } = group;
    const { callbackStore, dispatcher } = this.#opts;
    if (!resolved.ok) {
      callbackStore.markCallbackSettled(primary.id, 'skipped', 0, resolved.warning);
      return;
    }
    const { target } = resolved;
    const delivery = callbackStore.recordGroupDelivery({
      callbackId: primary.id, channelId: target.channelId, channelKind: target.kind,
      targetSummary: buildTargetSummary(target), label: primary.label, status: 'retrying',
      responsePreview: null, errorMessage: null, attempts: 1,
    }, ids);
    let attempts = 0;
    let outcome;
    try {
      const payload = annotateCallbackPayload(format(), ids);
      attempts = 1;
      outcome = await dispatcher.deliverWithRetry(target, payload, (attempt, errorMessage) => {
        attempts = attempt + 1;
        callbackStore.updateDelivery(delivery.id, { status: 'retrying', responsePreview: null, errorMessage, attempts: attempt });
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      outcome = { ok: false, attempts, responsePreview: null, errorMessage };
    }
    callbackStore.settleDelivery(delivery.id, ids, outcome);
  }

  #testRetryDeps(): TestRetryDeps {
    return {
      callbackStore: this.#opts.callbackStore,
      dispatcher: this.#opts.dispatcher,
      getSettings: this.#opts.getSettings,
      listManagedHarnesses: this.#opts.listManagedHarnesses,
      formatDeps: this.#formatDeps(),
    };
  }

  formatDeps(): FormatCallbackDeps {
    return this.#formatDeps();
  }

  #formatDeps(): FormatCallbackDeps {
    return {
      listMessages: (conversationId, threadId) => this.#opts.store.listMessages({ conversationId, threadId, limit: 200, latest: true }),
      listManagedHarnesses: (conversationId) => this.#opts.listManagedHarnesses(conversationId),
      getConversationCwd: (conversationId) => this.#opts.store.getConversation(conversationId)?.cwd,
      getConversationTitle: (conversationId) => this.#opts.store.getConversation(conversationId)?.title,
      getPartnerName: (partnerId) => this.#opts.store.getPartner(partnerId)?.name,
      getConversationAffairs: this.#opts.getConversationAffairs,
    };
  }

  #trackInflight(task: Promise<void>): void {
    this.#inflight.add(task);
    void task.finally(() => this.#inflight.delete(task));
  }
}
