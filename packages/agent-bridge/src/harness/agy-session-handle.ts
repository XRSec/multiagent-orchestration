/**
 * Purpose: Runtime HarnessSessionHandle implementation for Antigravity (AGY) ACP sessions.
 * Context: Manages per-turn streaming, concurrent steer, silent-stop continuation retry, permission gate, and session/fork.
 * Exports/Usage: Export AgySessionHandle and AgySessionInit for AgyHarnessAdapter.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ./acp-*.ts, and ./agy-*.ts.
 */
import { randomUUID } from 'node:crypto';
import type {
  AgyForkCapabilities, AgyModelFallbackNotice, DaemonSessionStateSnapshot,
  ForkExternalSessionRequest, ForkExternalSessionResult, HarnessLaunchCommand,
  HarnessSessionHandle, ImageAttachment, NormalizedToolCall, NormalizedTurnEvent, PartnerRuntimeSnapshot,
  PermissionPolicy, PermissionResponseInput, PreparedMcpGatewaySession, SessionRunState, SessionRuntimeConfigPatch,
  TurnUsageMetrics, UserQuestionPolicy,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import { AcpPermissionGate } from './acp-permission-gate.ts';
import type { AcpTransport } from './acp-stdio-transport.ts';
import {
  ACP_PLAN_TOOL_CALL_ID, buildCancelledToolCallUpdate, formatActiveToolLabel,
  parseAcpSessionInfoUpdate, prioritizeAgyMcpServers,
} from './agy-acp-capabilities.ts';
import { AGY_SESSION_NOT_FOUND_CODE, AGY_SESSION_POISONED_CODE, isAgyPoisonedSessionError, isTerminalAgyNotFoundError } from './agy-acp-errors.ts';
import { detectAgyModelFallback, extractAcpMessageId, extractResolvedModelId, forkAgyAcpSession } from './agy-acp-fork.ts';
import { buildAgyTurnErrorPayload, isTransientAgyPromptRetryError, normalizeAgyPromptError } from './agy-auth-errors.ts';
import { diagnoseAgyTransportErrorStorageFull } from './agy-media-and-diagnostics.ts';
import {
  appendAgyConfigDiagnostics, attachContextSnapshotToTurnError, buildAgyContextSnapshot,
  buildAgyTurnEnvelopeOptions, parseAgyCompactionNotice, type AgyConfigDiagnostic, type AgyContextSnapshot,
} from './agy-compaction-budget.ts';
import {
  asRecord, buildAcpPromptBlocks, dispatchConcurrentAcpSteer, extractAcpTurnUsage,
  extractRawAcpContextWindow, syncAgySessionConfig,
  type AcpConfigOption, type AcpMcpServerEntry, type DistributiveEventPayload, type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';
import {
  AGY_SILENT_STOP_CONTINUATION_PROMPT, createSilentEmptyStopError, createSilentStopState,
  isNormalStopReason, recordSilentStopPayload, shouldAttemptSilentStopRetry, shouldFailSilentEmptyStop,
} from './agy-silent-stop-guard.ts';
import { AgySubagentTracker } from './agy-subagent-tracker.ts';
import { AgySystemMessageFilter } from './agy-system-message-filter.ts';
import { isSteerBoundaryOpen, runPreSendSteerGuard, type SteerBoundaryOutcome, type SteerBoundarySnapshot, type SteerPreSendPrepHook } from './steer-input-boundary.ts';
import { TurnStallWatchdog, createTurnStallTimeoutError, type TurnStallClock, type TurnStallDiagnostics } from './turn-stall-watchdog.ts';

export const DEFAULT_ACP_NOTIFICATION_DRAIN_MS = 250;
export const DEFAULT_ACP_TRANSIENT_RETRY_DELAYS_MS = [50, 150] as const;
export {
  AGY_SESSION_NOT_FOUND_CODE, AGY_SESSION_POISONED_CODE, isAgyPoisonedSessionError,
  isTerminalAgyNotFoundError, isTransientAgyPromptRetryError, normalizeAgyPromptError,
};

export interface AgySessionInit {
  sessionId: string; externalSessionId: string; cwd: string; snapshot: PartnerRuntimeSnapshot;
  transport: AcpTransport; preparedMcp: PreparedMcpGatewaySession; replayLog: SessionEventReplayLog;
  allowedServerNames: string[]; mcpServers: AcpMcpServerEntry[]; normalizeToolFrame: ToolNotificationNormalizer;
  permissionPolicy: PermissionPolicy; userQuestionPolicy?: UserQuestionPolicy; forkCapabilities: AgyForkCapabilities; requestedModelId?: string;
  launchCommand?: HarnessLaunchCommand; turnStallMs?: number; turnStallSliceMs?: number;
  turnStallSuspendGapMs?: number; turnStallClock?: TurnStallClock; notificationDrainMs?: number;
  promptRetryDelaysMs?: readonly number[]; prepareSteer?: SteerPreSendPrepHook;
  spawnEnv?: Readonly<Record<string, string>>; onConfigDiagnostic?: (diag: AgyConfigDiagnostic) => void;
  compactionRecoveryHint?: string;
}

export class AgySessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness = 'agy' as const;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  readonly forkCapabilities: AgyForkCapabilities;
  externalSessionId: string;
  #modelFallbackNotice?: AgyModelFallbackNotice; #sessionTitle?: string; #configOptions: AcpConfigOption[] = [];
  #state: SessionRunState = 'idle'; #activeTurnId?: string; #pendingPromptCount = 0; #latestStopReason = 'end_turn';
  #latestTurnUsage?: TurnUsageMetrics; #latestAcpMessageId?: string; #silentStop = createSilentStopState();
  #turnError?: Error; #turnResolve?: () => void; #turnReject?: (err: Error) => void; #updatedAt: string;
  #isLoadingReplay = false; #inFlightPermissionCount = 0; #closePromise?: Promise<void>;
  #compactionCount = 0; #lastCompactedAt?: string; #pendingCompactionRecovery = false; #turnHadCompactionBoundary = false;
  #rawContextWindowTokens?: number; #latestContextTokens?: number; readonly #configDiagnostics: AgyConfigDiagnostic[] = [];
  #drainTimer?: ReturnType<typeof setTimeout>; #drainWake?: () => void; #retryTimer?: ReturnType<typeof setTimeout>;
  readonly #init: AgySessionInit; readonly #permissionGate: AcpPermissionGate;
  readonly #subagentTracker = new AgySubagentTracker(); readonly #systemMessageFilter = new AgySystemMessageFilter();
  readonly #activeTools = new Map<string, NormalizedToolCall>(); readonly #timedOutTurnIds = new Set<string>();
  readonly #stallWatchdog: TurnStallWatchdog; readonly #unsubscribeTransport: () => void;

  constructor(init: AgySessionInit) {
    this.#init = init; this.sessionId = init.sessionId; this.externalSessionId = init.externalSessionId;
    this.partnerId = init.snapshot.partnerId; this.snapshot = init.snapshot;
    this.launchCommand = init.launchCommand; this.forkCapabilities = init.forkCapabilities;
    this.#updatedAt = new Date().toISOString();
    this.#stallWatchdog = new TurnStallWatchdog({
      timeoutMs: init.turnStallMs, sliceMs: init.turnStallSliceMs, suspendGapMs: init.turnStallSuspendGapMs,
      clock: init.turnStallClock, hasPendingPermissions: () => this.#hasPendingPermissionOrFlush(),
      onStallTimeout: (diagnostics) => this.#onStallTimeout(diagnostics),
    });
    this.#permissionGate = new AcpPermissionGate({
      policy: init.permissionPolicy, userQuestionPolicy: init.userQuestionPolicy,
      hasPendingTransportReplies: () => init.transport.hasPendingServerReplies?.() ?? false,
      waitForTransportReplies: () => init.transport.waitForPendingServerReplies?.() ?? Promise.resolve(),
      emitEvent: (payload) => {
        this.#updatedAt = new Date().toISOString();
        if (!this.#isLoadingReplay) this.#stallWatchdog.recordActivity();
        this.#emit({ ...payload, turnId: this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session') });
      },
    });
    init.transport.onServerRequest((method, params) => this.#permissionGate.handleServerRequest(method, params));
    this.#unsubscribeTransport = init.transport.onNotification((method, params) => this.#handleNotification(method, params));
  }

  get modelFallbackNotice(): AgyModelFallbackNotice | undefined { return this.#modelFallbackNotice; }
  get sessionTitle(): string | undefined { return this.#sessionTitle; }
  get configOptions(): readonly AcpConfigOption[] { return this.#configOptions; }
  get configDiagnostics(): readonly AgyConfigDiagnostic[] { return this.#configDiagnostics; }
  get userQuestionPolicy(): UserQuestionPolicy { return this.#permissionGate.userQuestionPolicy; }
  setLoadingReplay(active: boolean): void { this.#isLoadingReplay = active; this.#systemMessageFilter.reset(); }
  setConfigOptions(options: AcpConfigOption[]): void { this.#configOptions = options; }
  setModelFallbackNotice(notice: AgyModelFallbackNotice | undefined): void { this.#modelFallbackNotice = notice; }
  markCompactionRecoveryPending(): void { this.#pendingCompactionRecovery = true; }
  getContextSnapshot(): AgyContextSnapshot {
    return buildAgyContextSnapshot({
      modelId: this.#init.requestedModelId, rawContextWindowTokens: this.#rawContextWindowTokens,
      latestContextTokens: this.#latestContextTokens, compactionCount: this.#compactionCount,
      lastCompactedAt: this.#lastCompactedAt, checkpointDetected: this.#compactionCount > 0,
      configDiagnosticsCount: this.#configDiagnostics.length, env: this.#init.spawnEnv,
    });
  }
  recordConfigDiagnostics(diagnostics: readonly AgyConfigDiagnostic[], alreadyReported = false): void {
    appendAgyConfigDiagnostics({
      target: this.#configDiagnostics, diagnostics, alreadyReported, onDiagnostic: this.#init.onConfigDiagnostic,
      emitWarningNotice: (diag) => this.#emit({
        turnId: this.#resolveActiveTurnId(), kind: 'status_notice', subtype: 'config_warning',
        message: diag.message, metadata: { diagnostic: diag },
      }),
    });
  }

  getState(): DaemonSessionStateSnapshot {
    return {
      sessionId: this.sessionId, partnerId: this.partnerId, harness: this.harness, cwd: this.#init.cwd,
      state: this.#state, ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      latestSeq: this.#init.replayLog.latestSeq, runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false, updatedAt: this.#updatedAt,
    };
  }

  forkExternalSession(request: ForkExternalSessionRequest): Promise<ForkExternalSessionResult> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot fork closed session "${this.sessionId}"`);
    return forkAgyAcpSession({
      transport: this.#init.transport, sourceExternalSessionId: request.sourceExternalSessionId || this.externalSessionId,
      cwd: request.cwd ?? this.#init.cwd, mcpServers: prioritizeAgyMcpServers(this.#init.mcpServers), forkAtMessageId: request.forkAtMessageId,
      requestedModelId: this.#init.requestedModelId, forkCapabilities: this.forkCapabilities,
    });
  }

  async sendPrompt(input: { turnId?: string; text: string; attachments?: readonly ImageAttachment[] }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running' || this.#pendingPromptCount > 0) throw new Error(`Session "${this.sessionId}" already has an active turn`);
    const turnId = input.turnId ?? randomUUID();
    this.#state = 'running'; this.#activeTurnId = turnId; this.#pendingPromptCount = 1;
    this.#latestStopReason = 'end_turn'; this.#latestTurnUsage = undefined; this.#latestAcpMessageId = undefined;
    this.#silentStop = createSilentStopState(); this.#turnError = undefined; this.#turnHadCompactionBoundary = false;
    this.#activeTools.clear(); this.#systemMessageFilter.reset();
    this.#updatedAt = new Date().toISOString();
    this.#emit({ turnId, kind: 'turn_started', promptText: input.text });
    const turnDone = new Promise<void>((resolve, reject) => { this.#turnResolve = resolve; this.#turnReject = reject; });
    this.#stallWatchdog.start();
    const envelope = buildAgyTurnEnvelopeOptions(input.text, this.#pendingCompactionRecovery, this.#init.compactionRecoveryHint);
    this.#pendingCompactionRecovery = false;
    this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(envelope.normalizedText, input.attachments, envelope.options));
    await turnDone;
    return { turnId };
  }
  #hasPendingPermissionOrFlush(): boolean { return this.#permissionGate.hasPending || this.#inFlightPermissionCount > 0 || Boolean(this.#init.transport.hasPendingServerReplies?.()); }
  #readSteerSnapshot(): SteerBoundarySnapshot {
    return { closed: this.#state === 'closed' || Boolean(this.#closePromise), state: this.#state, activeTurnId: this.#activeTurnId, pendingPromptCount: this.#pendingPromptCount, hasPendingGate: this.#hasPendingPermissionOrFlush() };
  }

  async steer(input: { text: string; attachments?: readonly ImageAttachment[] }): Promise<SteerBoundaryOutcome> {
    return runPreSendSteerGuard({
      sessionId: this.sessionId,
      readSnapshot: () => this.#readSteerSnapshot(),
      prepare: () => this.#init.prepareSteer?.(input),
      submitPrepared: (_prepared, turnId) =>
        dispatchConcurrentAcpSteer({
          transport: this.#init.transport, externalSessionId: this.externalSessionId, turnId, text: input.text, attachments: input.attachments,
          canSubmit: () => isSteerBoundaryOpen(this.#readSteerSnapshot(), turnId),
          onStart: () => { this.#pendingPromptCount += 1; this.#stallWatchdog.recordActivity(); },
          onSuccess: (res) => this.#onPromptSuccess(turnId, res),
          onImmediateFailure: () => { this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1); if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId); },
          onAsyncFailure: (err) => this.#onPromptFailure(turnId, err),
          emitSteer: (outcome, reason) => this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome, ...(reason ? { reason } : {}) }),
        }),
      emitBusyFallback: (turnId) => this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }),
    });
  }

  async respondPermission(input: PermissionResponseInput): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot respond to permission on closed session "${this.sessionId}"`);
    this.#inFlightPermissionCount += 1;
    try { await this.#permissionGate.respondPermission(input); }
    finally { this.#inFlightPermissionCount = Math.max(0, this.#inFlightPermissionCount - 1); if (this.#activeTurnId) this.#stallWatchdog.recordActivity(); }
  }

  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    if (patch.permissionMode !== undefined) {
      this.#permissionGate.setPolicy(patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask');
    }
    this.#updatedAt = new Date().toISOString();
    const outcome = await syncAgySessionConfig({
      transport: this.#init.transport, sessionId: this.externalSessionId, configOptions: this.#configOptions,
      patch, onDiagnostic: this.#init.onConfigDiagnostic,
    });
    if (outcome.configOptions) this.#configOptions = outcome.configOptions;
    if (outcome.diagnostics.length > 0) this.recordConfigDiagnostics(outcome.diagnostics, true);
  }

  async abort(): Promise<void> {
    if (this.#state !== 'running') return;
    const turnId = this.#resolveActiveTurnId();
    this.#silentStop.cancelled = true;
    this.#clearTimersAndWakeDrain();
    try { await this.#init.transport.notify('session/cancel', { sessionId: this.externalSessionId }); }
    finally { this.#settleCancelledTools(turnId); }
  }

  #settleCancelledTools(turnId: string): void {
    for (const [id, call] of [...this.#activeTools.entries()]) {
      this.#activeTools.delete(id);
      this.#subagentTracker.markSettled(id, 'failed');
      this.#emit({ ...buildCancelledToolCallUpdate(call), turnId });
    }
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = 'closed'; this.#activeTurnId = undefined; this.#updatedAt = new Date().toISOString();
    this.#stallWatchdog.stop(); this.#clearTimersAndWakeDrain(); this.#activeTools.clear();
    this.#systemMessageFilter.reset(); this.#unsubscribeTransport();
    this.#permissionGate.cancelAllPending(); this.#init.replayLog.clearListeners();
    this.#closePromise = Promise.allSettled([this.#init.transport.close(), this.#init.preparedMcp.dispose()]).then(() => undefined);
    return this.#closePromise;
  }
  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void { return this.#init.replayLog.subscribe(listener, options); }
  #wakeDrain(): void {
    if (this.#drainTimer) { clearTimeout(this.#drainTimer); this.#drainTimer = undefined; }
    const wake = this.#drainWake; this.#drainWake = undefined; wake?.();
  }
  #clearTimersAndWakeDrain(): void {
    if (this.#retryTimer) { clearTimeout(this.#retryTimer); this.#retryTimer = undefined; }
    this.#wakeDrain();
  }
  #sendAcpPrompt(turnId: string, prompt: Array<Record<string, unknown>>, attempt = 0): void {
    this.#init.transport.request<Record<string, unknown>>('session/prompt', { sessionId: this.externalSessionId, prompt })
      .then((res) => this.#onPromptSuccess(turnId, res), (err) => this.#handlePromptRequestError(turnId, prompt, attempt, err));
  }

  #handlePromptRequestError(turnId: string, prompt: Array<Record<string, unknown>>, attempt: number, err: unknown): void {
    if (this.#timedOutTurnIds.has(turnId)) return;
    const delays = this.#init.promptRetryDelaysMs ?? DEFAULT_ACP_TRANSIENT_RETRY_DELAYS_MS;
    if (!this.#closePromise && !this.#silentStop.cancelled && isTransientAgyPromptRetryError(err) && attempt < delays.length) {
      this.#stallWatchdog.recordActivity();
      const delayMs = Math.max(0, delays[attempt] ?? 0);
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = undefined;
        if (!this.#closePromise && !this.#silentStop.cancelled && !this.#timedOutTurnIds.has(turnId)) {
          this.#sendAcpPrompt(turnId, prompt, attempt + 1);
        }
      }, delayMs);
      return;
    }
    this.#onPromptFailure(turnId, err);
  }

  #shouldDrainBeforeSettle(): boolean {
    return !this.#turnError && !this.#closePromise && !this.#silentStop.cancelled && isNormalStopReason(this.#latestStopReason) && !this.#silentStop.hasNonWhitespaceText && !this.#silentStop.hasToolCall;
  }
  async #awaitDrainThenSettle(turnId: string): Promise<void> {
    const drainMs = Math.max(0, this.#init.notificationDrainMs ?? DEFAULT_ACP_NOTIFICATION_DRAIN_MS);
    if (drainMs > 0 && !this.#closePromise && !this.#silentStop.cancelled && !this.#timedOutTurnIds.has(turnId)) {
      this.#stallWatchdog.recordActivity();
      await new Promise<void>((resolve) => {
        this.#drainWake = resolve;
        this.#drainTimer = setTimeout(() => { this.#drainTimer = undefined; const wake = this.#drainWake; this.#drainWake = undefined; wake?.(); }, drainMs);
      });
    }
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (this.#closePromise) { this.#finalizeTurn(turnId); return; }
    this.#settlePromptOutcome(turnId);
  }

  #settlePromptOutcome(turnId: string): void {
    if (!this.#turnError && !this.#closePromise && !this.#turnHadCompactionBoundary && shouldAttemptSilentStopRetry(this.#silentStop, this.#latestStopReason)) {
      this.#silentStop.retryCount += 1; this.#pendingPromptCount = 1; this.#latestStopReason = 'end_turn';
      this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(AGY_SILENT_STOP_CONTINUATION_PROMPT));
      return;
    }
    this.#finalizeTurn(turnId);
  }
  #recordUsageSnapshot(source: unknown): void {
    const rawWindow = extractRawAcpContextWindow(source);
    if (rawWindow !== undefined) this.#rawContextWindowTokens = rawWindow;
    const usage = extractAcpTurnUsage(source, { modelId: this.#init.requestedModelId, env: this.#init.spawnEnv });
    if (!usage) return;
    this.#latestTurnUsage = usage;
    if (usage.totalContextTokens !== undefined) this.#latestContextTokens = usage.totalContextTokens;
  }
  #onPromptSuccess(turnId: string, res: Record<string, unknown> | undefined): void {
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (typeof res?.stopReason === 'string') this.#latestStopReason = res.stopReason;
    this.#recordUsageSnapshot(res);
    const msgId = extractAcpMessageId(res);
    if (msgId) this.#latestAcpMessageId = msgId;
    if (extractResolvedModelId(res)) this.#modelFallbackNotice = detectAgyModelFallback(this.#init.requestedModelId, res);
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount > 0) return;
    this.#flushSystemMessageText(turnId);
    if (this.#shouldDrainBeforeSettle()) { void this.#awaitDrainThenSettle(turnId); return; }
    this.#settlePromptOutcome(turnId);
  }

  #onPromptFailure(turnId: string, err: unknown): void {
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (!this.#turnError) {
      const storageDiag = diagnoseAgyTransportErrorStorageFull(err);
      this.#turnError = storageDiag
        ? Object.assign(new Error(storageDiag.message, { cause: err }), { code: storageDiag.code })
        : normalizeAgyPromptError(err);
    }
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId);
  }

  #takeTurnSettlement() {
    const settlement = { resolve: this.#turnResolve, reject: this.#turnReject, rawErr: this.#turnError };
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    this.#turnError = undefined;
    return settlement;
  }

  #resolveTurnError(rawErr: Error | undefined): Error | undefined {
    if (rawErr) return rawErr;
    if (this.#turnHadCompactionBoundary && isNormalStopReason(this.#latestStopReason)) return undefined;
    return shouldFailSilentEmptyStop(this.#silentStop, this.#latestStopReason)
      ? createSilentEmptyStopError(this.#silentStop)
      : undefined;
  }

  #finalizeActiveSubagents(turnId: string, now: string, failed: boolean): void {
    for (const call of this.#subagentTracker.finalizeActiveSubagents(now, failed ? 'failed' : 'completed')) {
      this.#emit({ turnId, kind: 'tool_call_update', call });
    }
  }

  #emitTurnCompleted(turnId: string): void {
    this.#state = 'idle';
    const usage = this.#latestTurnUsage;
    const acpMessageId = this.#latestAcpMessageId;
    this.#latestTurnUsage = undefined;
    this.#latestAcpMessageId = undefined;
    this.#emit({
      turnId, kind: 'turn_completed', stopReason: this.#latestStopReason,
      ...(usage ? { usage } : {}), ...(acpMessageId ? { acpMessageId } : {}),
      ...(this.#modelFallbackNotice ? { modelFallbackNotice: this.#modelFallbackNotice } : {}),
    });
  }

  #finalizeTurn(turnId: string): void {
    this.#stallWatchdog.stop();
    this.#activeTools.clear();
    const { resolve, reject, rawErr } = this.#takeTurnSettlement();
    if (this.#closePromise) {
      if (rawErr) reject?.(rawErr); else resolve?.();
      return;
    }
    this.#flushSystemMessageText(turnId);
    const err = this.#resolveTurnError(rawErr);
    this.#activeTurnId = undefined;
    const now = new Date().toISOString();
    this.#updatedAt = now;
    this.#finalizeActiveSubagents(turnId, now, Boolean(err) || this.#silentStop.cancelled);
    if (err) {
      this.#state = 'errored';
      this.#emit(attachContextSnapshotToTurnError(buildAgyTurnErrorPayload(turnId, err), this.getContextSnapshot()));
      reject?.(err);
      return;
    }
    this.#emitTurnCompleted(turnId);
    resolve?.();
  }

  #emit(payload: DistributiveEventPayload): void {
    this.#init.replayLog.append({
      ...payload, sessionId: this.sessionId, partnerId: this.partnerId,
      timestamp: new Date().toISOString(), ...(this.#isLoadingReplay ? { isReplay: true } : {}),
    } as NormalizedTurnEventInput);
  }

  #captureNotificationMetadata(raw: Record<string, unknown>, update: Record<string, unknown>): void {
    this.#recordUsageSnapshot(update);
    if (!this.#latestTurnUsage) this.#recordUsageSnapshot(raw);
    const compactNotice = parseAgyCompactionNotice(update, raw);
    if (compactNotice) {
      this.#compactionCount += 1; this.#lastCompactedAt = new Date().toISOString();
      this.#pendingCompactionRecovery = true;
      if (!this.#isLoadingReplay) this.#turnHadCompactionBoundary = true;
      this.#emit({
        turnId: this.#resolveActiveTurnId(), kind: 'status_notice', subtype: 'compact_boundary',
        message: compactNotice.message, metadata: { ...compactNotice, contextSnapshot: this.getContextSnapshot() },
      });
    }
    const updateType = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : update.type;
    if (updateType === 'session_info_update') {
      const info = parseAcpSessionInfoUpdate(update);
      if (info?.title) this.#sessionTitle = info.title;
      this.#updatedAt = info?.updatedAt ?? new Date().toISOString();
    }
    if (!this.#isLoadingReplay && updateType === 'agent_message_chunk') {
      const msgId = extractAcpMessageId(update) ?? extractAcpMessageId(raw);
      if (msgId) this.#latestAcpMessageId = msgId;
    }
  }

  #resolveActiveTurnId(): string { return this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session'); }
  #recordTimedOutTurn(turnId: string): void {
    if (this.#timedOutTurnIds.size >= 32) this.#timedOutTurnIds.delete(this.#timedOutTurnIds.values().next().value!);
    this.#timedOutTurnIds.add(turnId);
  }
  #onStallTimeout(diagnostics: TurnStallDiagnostics): void {
    if (this.#state !== 'running' || !this.#activeTurnId || this.#closePromise) return;
    const turnId = this.#activeTurnId;
    const err = createTurnStallTimeoutError(diagnostics, [...this.#activeTools.values()].map(formatActiveToolLabel));
    this.#recordTimedOutTurn(turnId); this.#clearTimersAndWakeDrain();
    this.#emit(attachContextSnapshotToTurnError(buildAgyTurnErrorPayload(turnId, err), this.getContextSnapshot()));
    void this.abort().catch(() => {});
    this.#state = 'errored'; this.#activeTurnId = undefined; this.#pendingPromptCount = 0;
    this.#finalizeActiveSubagents(turnId, new Date().toISOString(), true); this.#activeTools.clear();
    this.#takeTurnSettlement().reject?.(err);
  }
  #trackActiveTool(call: NormalizedToolCall): void {
    if (call.toolCallId === ACP_PLAN_TOOL_CALL_ID) return;
    if (call.status === 'pending' || call.status === 'running') { this.#activeTools.set(call.toolCallId, call); return; }
    this.#activeTools.delete(call.toolCallId);
  }

  #recordLiveNotification(payload: DistributiveEventPayload): void {
    if (this.#isLoadingReplay) return;
    recordSilentStopPayload(this.#silentStop, payload);
    if (this.#silentStop.hasNonWhitespaceText || this.#silentStop.hasToolCall) this.#wakeDrain();
    if (payload.kind === 'tool_call' || payload.kind === 'tool_call_update') this.#trackActiveTool(payload.call);
  }

  #flushSystemMessageText(turnId: string): void {
    const trailing = this.#systemMessageFilter.flush();
    if (!trailing) return;
    const payload: DistributiveEventPayload = { turnId, kind: 'text_delta', delta: trailing };
    this.#recordLiveNotification(payload);
    this.#updatedAt = new Date().toISOString();
    this.#emit({ ...payload, turnId });
  }

  #handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const raw = asRecord(params);
    if (!raw) return;
    if (!this.#isLoadingReplay) this.#stallWatchdog.recordActivity();
    const update = asRecord(raw.update) ?? raw;
    this.#captureNotificationMetadata(raw, update);
    const now = new Date().toISOString();
    const rawPayload = this.#subagentTracker.processNotification({
      raw, update, externalSessionId: this.externalSessionId,
      allowedServerNames: this.#init.allowedServerNames, normalizeToolFrame: this.#init.normalizeToolFrame, now,
    });
    if (!rawPayload) return;
    let payload = rawPayload;
    if (rawPayload.kind === 'text_delta') {
      const delta = this.#systemMessageFilter.push(rawPayload.delta);
      if (!delta) return;
      payload = { ...rawPayload, delta };
    }
    this.#recordLiveNotification(payload);
    this.#updatedAt = now;
    this.#emit({ ...payload, turnId: this.#resolveActiveTurnId() });
  }
}
