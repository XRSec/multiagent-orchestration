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
  HarnessSessionHandle, ImageAttachment, NormalizedTurnEvent, PartnerRuntimeSnapshot,
  PermissionPolicy, PreparedMcpGatewaySession, SessionRunState, SessionRuntimeConfigPatch,
  SteerFallbackReason, TurnUsageMetrics,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import { AcpPermissionGate } from './acp-permission-gate.ts';
import type { AcpTransport } from './acp-stdio-transport.ts';
import {
  detectAgyModelFallback, extractAcpMessageId, extractResolvedModelId, forkAgyAcpSession,
} from './agy-acp-fork.ts';
import { buildAgyTurnErrorPayload, toAgyAuthError } from './agy-auth-errors.ts';
import {
  asRecord, buildAcpPromptBlocks, dispatchConcurrentAcpSteer, extractAcpTurnUsage,
  syncAgySessionConfig, type AcpConfigOption, type AcpMcpServerEntry,
  type DistributiveEventPayload, type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';
import {
  AGY_SILENT_STOP_CONTINUATION_PROMPT, createSilentEmptyStopError, createSilentStopState,
  recordSilentStopPayload, shouldAttemptSilentStopRetry, shouldFailSilentEmptyStop,
} from './agy-silent-stop-guard.ts';
import { AgySubagentTracker } from './agy-subagent-tracker.ts';

export interface AgySessionInit {
  sessionId: string;
  externalSessionId: string;
  cwd: string;
  snapshot: PartnerRuntimeSnapshot;
  transport: AcpTransport;
  preparedMcp: PreparedMcpGatewaySession;
  replayLog: SessionEventReplayLog;
  allowedServerNames: string[];
  mcpServers: AcpMcpServerEntry[];
  normalizeToolFrame: ToolNotificationNormalizer;
  permissionPolicy: PermissionPolicy;
  forkCapabilities: AgyForkCapabilities;
  requestedModelId?: string;
  launchCommand?: HarnessLaunchCommand;
}

export class AgySessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness = 'agy' as const;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  readonly forkCapabilities: AgyForkCapabilities;
  externalSessionId: string;
  #modelFallbackNotice?: AgyModelFallbackNotice;
  #configOptions: AcpConfigOption[] = [];
  #state: SessionRunState = 'idle';
  #activeTurnId?: string;
  #pendingPromptCount = 0;
  #latestStopReason = 'end_turn';
  #latestTurnUsage?: TurnUsageMetrics;
  #latestAcpMessageId?: string;
  #silentStop = createSilentStopState();
  #turnError?: Error;
  #turnResolve?: () => void;
  #turnReject?: (err: Error) => void;
  #updatedAt: string;
  #isLoadingReplay = false;
  #closePromise?: Promise<void>;
  readonly #init: AgySessionInit;
  readonly #permissionGate: AcpPermissionGate;
  readonly #subagentTracker = new AgySubagentTracker();
  readonly #unsubscribeTransport: () => void;

  constructor(init: AgySessionInit) {
    this.#init = init;
    this.sessionId = init.sessionId;
    this.externalSessionId = init.externalSessionId;
    this.partnerId = init.snapshot.partnerId;
    this.snapshot = init.snapshot;
    this.launchCommand = init.launchCommand;
    this.forkCapabilities = init.forkCapabilities;
    this.#updatedAt = new Date().toISOString();
    this.#permissionGate = new AcpPermissionGate({
      policy: init.permissionPolicy,
      emitEvent: (payload) => {
        this.#updatedAt = new Date().toISOString();
        this.#emit({ ...payload, turnId: this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session') });
      },
    });
    init.transport.onServerRequest((method, params) => this.#permissionGate.handleServerRequest(method, params));
    this.#unsubscribeTransport = init.transport.onNotification((method, params) => this.#handleNotification(method, params));
  }

  get modelFallbackNotice(): AgyModelFallbackNotice | undefined { return this.#modelFallbackNotice; }
  get configOptions(): readonly AcpConfigOption[] { return this.#configOptions; }

  setLoadingReplay(active: boolean): void { this.#isLoadingReplay = active; }
  setConfigOptions(options: AcpConfigOption[]): void { this.#configOptions = options; }
  setModelFallbackNotice(notice: AgyModelFallbackNotice | undefined): void { this.#modelFallbackNotice = notice; }

  getState(): DaemonSessionStateSnapshot {
    return {
      sessionId: this.sessionId,
      partnerId: this.partnerId,
      harness: this.harness,
      cwd: this.#init.cwd,
      state: this.#state,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      latestSeq: this.#init.replayLog.latestSeq,
      runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: this.#updatedAt,
    };
  }

  forkExternalSession(request: ForkExternalSessionRequest): Promise<ForkExternalSessionResult> {
    if (this.#state === 'closed' || this.#closePromise) {
      throw new Error(`Cannot fork closed session "${this.sessionId}"`);
    }
    return forkAgyAcpSession({
      transport: this.#init.transport,
      sourceExternalSessionId: request.sourceExternalSessionId || this.externalSessionId,
      cwd: request.cwd ?? this.#init.cwd,
      mcpServers: this.#init.mcpServers,
      forkAtMessageId: request.forkAtMessageId,
      requestedModelId: this.#init.requestedModelId,
      forkCapabilities: this.forkCapabilities,
    });
  }

  async sendPrompt(input: {
    turnId?: string;
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running' || this.#pendingPromptCount > 0) throw new Error(`Session "${this.sessionId}" already has an active turn`);
    const turnId = input.turnId ?? randomUUID();
    this.#state = 'running';
    this.#activeTurnId = turnId;
    this.#pendingPromptCount = 1;
    this.#latestStopReason = 'end_turn';
    this.#latestTurnUsage = undefined;
    this.#latestAcpMessageId = undefined;
    this.#silentStop = createSilentStopState();
    this.#turnError = undefined;
    this.#updatedAt = new Date().toISOString();
    this.#emit({ turnId, kind: 'turn_started', promptText: input.text });

    const turnDone = new Promise<void>((resolve, reject) => {
      this.#turnResolve = resolve;
      this.#turnReject = reject;
    });
    this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(input.text, input.attachments));
    await turnDone;
    return { turnId };
  }

  async steer(input: {
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot steer closed session "${this.sessionId}"`);
    const turnId = this.#activeTurnId ?? 'session';
    if (this.#state !== 'running' || this.#pendingPromptCount === 0) {
      const reason: SteerFallbackReason = 'INPUT_BOUNDARY_BUSY';
      this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason });
      return { outcome: 'fallback_queued', reason };
    }
    return dispatchConcurrentAcpSteer({
      transport: this.#init.transport,
      externalSessionId: this.externalSessionId,
      turnId,
      text: input.text,
      attachments: input.attachments,
      onStart: () => { this.#pendingPromptCount += 1; },
      onSuccess: (res) => this.#onPromptSuccess(turnId, res),
      onImmediateFailure: () => {
        this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
        if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId);
      },
      onAsyncFailure: (err) => this.#onPromptFailure(turnId, err),
      emitSteer: (outcome, reason) => this.#emit({
        turnId, kind: 'steer_applied', text: input.text, outcome, ...(reason ? { reason } : {}),
      }),
    });
  }

  async respondPermission(input: { requestId: string; optionId?: string; cancelled?: boolean }): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot respond to permission on closed session "${this.sessionId}"`);
    this.#permissionGate.respondPermission(input);
  }

  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    if (patch.permissionMode !== undefined) {
      this.#permissionGate.setPolicy(patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask');
    }
    this.#updatedAt = new Date().toISOString();
    await syncAgySessionConfig({ transport: this.#init.transport, sessionId: this.externalSessionId, configOptions: this.#configOptions, patch });
  }

  async abort(): Promise<void> {
    if (this.#state !== 'running') return;
    this.#silentStop.cancelled = true;
    await this.#init.transport.notify('session/cancel', { sessionId: this.externalSessionId });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = 'closed';
    this.#activeTurnId = undefined;
    this.#updatedAt = new Date().toISOString();
    this.#unsubscribeTransport();
    this.#permissionGate.cancelAllPending();
    this.#init.replayLog.clearListeners();
    this.#closePromise = Promise.allSettled([this.#init.transport.close(), this.#init.preparedMcp.dispose()]).then(() => undefined);
    return this.#closePromise;
  }

  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void {
    return this.#init.replayLog.subscribe(listener, options);
  }

  #sendAcpPrompt(turnId: string, prompt: Array<Record<string, unknown>>): void {
    this.#init.transport
      .request<Record<string, unknown>>('session/prompt', { sessionId: this.externalSessionId, prompt })
      .then((res) => this.#onPromptSuccess(turnId, res), (err) => this.#onPromptFailure(turnId, err));
  }

  #onPromptSuccess(turnId: string, res: Record<string, unknown> | undefined): void {
    if (typeof res?.stopReason === 'string') this.#latestStopReason = res.stopReason;
    const usage = extractAcpTurnUsage(res);
    if (usage) this.#latestTurnUsage = usage;
    const msgId = extractAcpMessageId(res);
    if (msgId) this.#latestAcpMessageId = msgId;
    if (extractResolvedModelId(res)) {
      this.#modelFallbackNotice = detectAgyModelFallback(this.#init.requestedModelId, res);
    }
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount > 0) return;
    if (!this.#turnError && !this.#closePromise && shouldAttemptSilentStopRetry(this.#silentStop, this.#latestStopReason)) {
      this.#silentStop.retryCount += 1;
      this.#pendingPromptCount = 1;
      this.#latestStopReason = 'end_turn';
      this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(AGY_SILENT_STOP_CONTINUATION_PROMPT));
      return;
    }
    this.#finalizeTurn(turnId);
  }

  #onPromptFailure(turnId: string, err: unknown): void {
    if (!this.#turnError) this.#turnError = toAgyAuthError(err);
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
      turnId,
      kind: 'turn_completed',
      stopReason: this.#latestStopReason,
      ...(usage ? { usage } : {}),
      ...(acpMessageId ? { acpMessageId } : {}),
      ...(this.#modelFallbackNotice ? { modelFallbackNotice: this.#modelFallbackNotice } : {}),
    });
  }

  #finalizeTurn(turnId: string): void {
    const { resolve, reject, rawErr } = this.#takeTurnSettlement();
    if (this.#closePromise) {
      if (rawErr) reject?.(rawErr); else resolve?.();
      return;
    }
    const err = this.#resolveTurnError(rawErr);
    this.#activeTurnId = undefined;
    const now = new Date().toISOString();
    this.#updatedAt = now;
    this.#finalizeActiveSubagents(turnId, now, Boolean(err));
    if (err) {
      this.#state = 'errored';
      this.#emit(buildAgyTurnErrorPayload(turnId, err));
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
    const usage = extractAcpTurnUsage(update) ?? extractAcpTurnUsage(raw);
    if (usage) this.#latestTurnUsage = usage;
    const updateType = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : update.type;
    if (!this.#isLoadingReplay && updateType === 'agent_message_chunk') {
      const msgId = extractAcpMessageId(update) ?? extractAcpMessageId(raw);
      if (msgId) this.#latestAcpMessageId = msgId;
    }
  }

  #resolveActiveTurnId(): string {
    return this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session');
  }

  #handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const raw = asRecord(params);
    if (!raw) return;
    const update = asRecord(raw.update) ?? raw;
    this.#captureNotificationMetadata(raw, update);
    const now = new Date().toISOString();
    const payload = this.#subagentTracker.processNotification({
      raw, update, externalSessionId: this.externalSessionId,
      allowedServerNames: this.#init.allowedServerNames, normalizeToolFrame: this.#init.normalizeToolFrame, now,
    });
    if (!payload) return;
    if (!this.#isLoadingReplay) recordSilentStopPayload(this.#silentStop, payload);
    this.#updatedAt = now;
    this.#emit({ ...payload, turnId: this.#resolveActiveTurnId() });
  }
}
