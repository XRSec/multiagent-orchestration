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
  PermissionPolicy, PreparedMcpGatewaySession, SessionRunState, SessionRuntimeConfigPatch,
  SteerFallbackReason, TurnUsageMetrics,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import { AcpPermissionGate } from './acp-permission-gate.ts';
import type { AcpTransport } from './acp-stdio-transport.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';
import { detectAgyModelFallback, extractAcpMessageId, extractResolvedModelId, forkAgyAcpSession } from './agy-acp-fork.ts';
import { buildAgyTurnErrorPayload, isTransientAgyAuthRaceError, toAgyAuthError } from './agy-auth-errors.ts';
import {
  asRecord, buildAcpPromptBlocks, dispatchConcurrentAcpSteer, extractAcpTurnUsage,
  syncAgySessionConfig, type AcpConfigOption, type AcpMcpServerEntry,
  type DistributiveEventPayload, type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';
import {
  AGY_SILENT_STOP_CONTINUATION_PROMPT, createSilentEmptyStopError, createSilentStopState,
  isNormalStopReason, recordSilentStopPayload, shouldAttemptSilentStopRetry, shouldFailSilentEmptyStop,
} from './agy-silent-stop-guard.ts';
import { AgySubagentTracker } from './agy-subagent-tracker.ts';
import {
  TurnStallWatchdog, createTurnStallTimeoutError,
  type TurnStallClock, type TurnStallDiagnostics,
} from './turn-stall-watchdog.ts';

export const DEFAULT_ACP_NOTIFICATION_DRAIN_MS = 250;
export const DEFAULT_ACP_TRANSIENT_RETRY_DELAYS_MS = [50, 150] as const;
export const AGY_SESSION_NOT_FOUND_CODE = 'AGY_SESSION_NOT_FOUND';

const TERMINAL_404_CODES = new Set<string | number>([404, -32004, '404', 'AGY_SESSION_NOT_FOUND', 'SESSION_NOT_FOUND', 'HTTP_404', 'NOT_FOUND', 'ENOENT']);
const TERMINAL_404_RE = /\b(?:http\s*)?404\b|not\s+found|session[\s_-]*not[\s_-]*found|unknown[\s_-]*session|stale[\s_-]*(?:external[\s_-]*)?session|session[\s_-]*(?:expired|gone|closed|deleted)|no\s+such\s+session/i;
const TRANSIENT_STATUS_CODES = new Set<number>([429, 502, 503, 504]);
const TRANSIENT_NET_CODES = new Set<string>(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN']);
const TRANSIENT_MSG_RE = /rate[\s_-]*limit|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|timed?\s*out|econnreset|etimedout/i;

function readErrorMeta(err: unknown): { codes: Array<string | number>; statuses: number[]; text: string } {
  const rec = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const data = (rec.data && typeof rec.data === 'object' ? rec.data : {}) as Record<string, unknown>;
  const codes = [rec.code, data.code].filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
  const statuses = [rec.status, rec.statusCode, data.status, data.statusCode].filter((v): v is number => typeof v === 'number');
  const textParts = [err instanceof Error ? err.message : typeof err === 'string' ? err : '', data.message, data.error];
  return { codes, statuses, text: textParts.filter((v): v is string => typeof v === 'string' && v.length > 0).join(' ') };
}

export function isTerminalAgyNotFoundError(err: unknown): boolean {
  const { codes, statuses, text } = readErrorMeta(err);
  if (statuses.includes(404) || codes.some((c) => TERMINAL_404_CODES.has(c))) return true;
  return TERMINAL_404_RE.test(text);
}

export function isTransientAgyPromptRetryError(err: unknown): boolean {
  if (isTerminalAgyNotFoundError(err)) return false;
  if (isTransientAgyAuthRaceError(err)) return true;
  const { codes, statuses, text } = readErrorMeta(err);
  if (statuses.some((s) => TRANSIENT_STATUS_CODES.has(s))) return true;
  if (codes.some((c) => typeof c === 'string' && TRANSIENT_NET_CODES.has(c))) return true;
  return TRANSIENT_MSG_RE.test(text);
}

export function normalizeAgyPromptError(err: unknown): Error {
  if (isTerminalAgyNotFoundError(err)) {
    const base = err instanceof Error ? err : new Error(String(err));
    const rpcCode = err instanceof AcpRpcError ? err.code : undefined;
    return Object.assign(new Error(base.message, { cause: err }), {
      code: AGY_SESSION_NOT_FOUND_CODE, status: 404, retryable: false, ...(rpcCode !== undefined ? { rpcCode } : {}),
    });
  }
  return toAgyAuthError(err);
}

function formatActiveToolLabel(call: NormalizedToolCall): string {
  if (call.subagent) {
    const agentLabel = call.subagent.subagentType ?? call.toolName;
    const activeChild = call.subagent.toolCalls?.find((c) => c.status === 'pending' || c.status === 'running');
    return activeChild ? `subagent:${agentLabel} (${activeChild.toolName})` : `subagent:${agentLabel}`;
  }
  return call.canonicalName || call.toolName;
}

export interface AgySessionInit {
  sessionId: string; externalSessionId: string; cwd: string; snapshot: PartnerRuntimeSnapshot;
  transport: AcpTransport; preparedMcp: PreparedMcpGatewaySession; replayLog: SessionEventReplayLog;
  allowedServerNames: string[]; mcpServers: AcpMcpServerEntry[]; normalizeToolFrame: ToolNotificationNormalizer;
  permissionPolicy: PermissionPolicy; forkCapabilities: AgyForkCapabilities; requestedModelId?: string;
  launchCommand?: HarnessLaunchCommand; turnStallMs?: number; turnStallSliceMs?: number;
  turnStallSuspendGapMs?: number; turnStallClock?: TurnStallClock; notificationDrainMs?: number;
  promptRetryDelaysMs?: readonly number[];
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
  #drainTimer?: ReturnType<typeof setTimeout>;
  #drainWake?: () => void;
  #retryTimer?: ReturnType<typeof setTimeout>;
  readonly #init: AgySessionInit;
  readonly #permissionGate: AcpPermissionGate;
  readonly #subagentTracker = new AgySubagentTracker();
  readonly #activeTools = new Map<string, string>();
  readonly #timedOutTurnIds = new Set<string>();
  readonly #stallWatchdog: TurnStallWatchdog;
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
    this.#stallWatchdog = new TurnStallWatchdog({
      timeoutMs: init.turnStallMs, sliceMs: init.turnStallSliceMs, suspendGapMs: init.turnStallSuspendGapMs,
      clock: init.turnStallClock, hasPendingPermissions: () => this.#permissionGate.hasPending,
      onStallTimeout: (diagnostics) => this.#onStallTimeout(diagnostics),
    });
    this.#permissionGate = new AcpPermissionGate({
      policy: init.permissionPolicy,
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
  get configOptions(): readonly AcpConfigOption[] { return this.#configOptions; }

  setLoadingReplay(active: boolean): void { this.#isLoadingReplay = active; }
  setConfigOptions(options: AcpConfigOption[]): void { this.#configOptions = options; }
  setModelFallbackNotice(notice: AgyModelFallbackNotice | undefined): void { this.#modelFallbackNotice = notice; }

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
      cwd: request.cwd ?? this.#init.cwd, mcpServers: this.#init.mcpServers, forkAtMessageId: request.forkAtMessageId,
      requestedModelId: this.#init.requestedModelId, forkCapabilities: this.forkCapabilities,
    });
  }

  async sendPrompt(input: { turnId?: string; text: string; attachments?: readonly ImageAttachment[] }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running' || this.#pendingPromptCount > 0) throw new Error(`Session "${this.sessionId}" already has an active turn`);
    const turnId = input.turnId ?? randomUUID();
    this.#state = 'running'; this.#activeTurnId = turnId; this.#pendingPromptCount = 1;
    this.#latestStopReason = 'end_turn'; this.#latestTurnUsage = undefined; this.#latestAcpMessageId = undefined;
    this.#silentStop = createSilentStopState(); this.#turnError = undefined; this.#activeTools.clear();
    this.#updatedAt = new Date().toISOString();
    this.#emit({ turnId, kind: 'turn_started', promptText: input.text });
    const turnDone = new Promise<void>((resolve, reject) => { this.#turnResolve = resolve; this.#turnReject = reject; });
    this.#stallWatchdog.start();
    this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(input.text, input.attachments));
    await turnDone;
    return { turnId };
  }

  async steer(input: { text: string; attachments?: readonly ImageAttachment[] }): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot steer closed session "${this.sessionId}"`);
    const turnId = this.#activeTurnId ?? 'session';
    if (this.#state !== 'running' || this.#pendingPromptCount === 0) {
      const reason: SteerFallbackReason = 'INPUT_BOUNDARY_BUSY';
      this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason });
      return { outcome: 'fallback_queued', reason };
    }
    return dispatchConcurrentAcpSteer({
      transport: this.#init.transport, externalSessionId: this.externalSessionId, turnId, text: input.text, attachments: input.attachments,
      onStart: () => { this.#pendingPromptCount += 1; this.#stallWatchdog.recordActivity(); },
      onSuccess: (res) => this.#onPromptSuccess(turnId, res),
      onImmediateFailure: () => { this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1); if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId); },
      onAsyncFailure: (err) => this.#onPromptFailure(turnId, err),
      emitSteer: (outcome, reason) => this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome, ...(reason ? { reason } : {}) }),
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
    this.#clearTimersAndWakeDrain();
    await this.#init.transport.notify('session/cancel', { sessionId: this.externalSessionId });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = 'closed';
    this.#activeTurnId = undefined;
    this.#updatedAt = new Date().toISOString();
    this.#stallWatchdog.stop();
    this.#clearTimersAndWakeDrain();
    this.#activeTools.clear();
    this.#unsubscribeTransport();
    this.#permissionGate.cancelAllPending();
    this.#init.replayLog.clearListeners();
    this.#closePromise = Promise.allSettled([this.#init.transport.close(), this.#init.preparedMcp.dispose()]).then(() => undefined);
    return this.#closePromise;
  }

  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void {
    return this.#init.replayLog.subscribe(listener, options);
  }

  #wakeDrain(): void {
    if (this.#drainTimer) { clearTimeout(this.#drainTimer); this.#drainTimer = undefined; }
    const wake = this.#drainWake;
    this.#drainWake = undefined;
    wake?.();
  }

  #clearTimersAndWakeDrain(): void {
    if (this.#retryTimer) { clearTimeout(this.#retryTimer); this.#retryTimer = undefined; }
    this.#wakeDrain();
  }

  #sendAcpPrompt(turnId: string, prompt: Array<Record<string, unknown>>, attempt = 0): void {
    this.#init.transport
      .request<Record<string, unknown>>('session/prompt', { sessionId: this.externalSessionId, prompt })
      .then(
        (res) => this.#onPromptSuccess(turnId, res),
        (err) => this.#handlePromptRequestError(turnId, prompt, attempt, err),
      );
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
      this.#retryTimer.unref?.();
      return;
    }
    this.#onPromptFailure(turnId, err);
  }

  #shouldDrainBeforeSettle(): boolean {
    return (
      !this.#turnError && !this.#closePromise && !this.#silentStop.cancelled &&
      isNormalStopReason(this.#latestStopReason) && !this.#silentStop.hasNonWhitespaceText && !this.#silentStop.hasToolCall
    );
  }

  async #awaitDrainThenSettle(turnId: string): Promise<void> {
    const drainMs = Math.max(0, this.#init.notificationDrainMs ?? DEFAULT_ACP_NOTIFICATION_DRAIN_MS);
    if (drainMs > 0 && !this.#closePromise && !this.#silentStop.cancelled && !this.#timedOutTurnIds.has(turnId)) {
      this.#stallWatchdog.recordActivity();
      await new Promise<void>((resolve) => {
        this.#drainWake = resolve;
        this.#drainTimer = setTimeout(() => {
          this.#drainTimer = undefined;
          const wake = this.#drainWake;
          this.#drainWake = undefined;
          wake?.();
        }, drainMs);
        this.#drainTimer.unref?.();
      });
    }
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (this.#closePromise) { this.#finalizeTurn(turnId); return; }
    this.#settlePromptOutcome(turnId);
  }

  #settlePromptOutcome(turnId: string): void {
    if (!this.#turnError && !this.#closePromise && shouldAttemptSilentStopRetry(this.#silentStop, this.#latestStopReason)) {
      this.#silentStop.retryCount += 1;
      this.#pendingPromptCount = 1;
      this.#latestStopReason = 'end_turn';
      this.#sendAcpPrompt(turnId, buildAcpPromptBlocks(AGY_SILENT_STOP_CONTINUATION_PROMPT));
      return;
    }
    this.#finalizeTurn(turnId);
  }

  #onPromptSuccess(turnId: string, res: Record<string, unknown> | undefined): void {
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (typeof res?.stopReason === 'string') this.#latestStopReason = res.stopReason;
    const usage = extractAcpTurnUsage(res);
    if (usage) this.#latestTurnUsage = usage;
    const msgId = extractAcpMessageId(res);
    if (msgId) this.#latestAcpMessageId = msgId;
    if (extractResolvedModelId(res)) this.#modelFallbackNotice = detectAgyModelFallback(this.#init.requestedModelId, res);
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount > 0) return;
    if (this.#shouldDrainBeforeSettle()) { void this.#awaitDrainThenSettle(turnId); return; }
    this.#settlePromptOutcome(turnId);
  }

  #onPromptFailure(turnId: string, err: unknown): void {
    if (this.#timedOutTurnIds.has(turnId)) return;
    if (!this.#turnError) this.#turnError = normalizeAgyPromptError(err);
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

  #recordTimedOutTurn(turnId: string): void {
    if (this.#timedOutTurnIds.size >= 32) {
      const oldest = this.#timedOutTurnIds.values().next().value;
      if (oldest !== undefined) this.#timedOutTurnIds.delete(oldest);
    }
    this.#timedOutTurnIds.add(turnId);
  }

  #onStallTimeout(diagnostics: TurnStallDiagnostics): void {
    if (this.#state !== 'running' || !this.#activeTurnId || this.#closePromise) return;
    const turnId = this.#activeTurnId;
    const err = createTurnStallTimeoutError(diagnostics, [...this.#activeTools.values()]);
    this.#recordTimedOutTurn(turnId);
    this.#clearTimersAndWakeDrain();
    this.#emit(buildAgyTurnErrorPayload(turnId, err));
    void this.abort().catch(() => {});
    this.#state = 'errored';
    this.#activeTurnId = undefined;
    this.#pendingPromptCount = 0;
    this.#finalizeActiveSubagents(turnId, new Date().toISOString(), true);
    this.#activeTools.clear();
    const { reject } = this.#takeTurnSettlement();
    reject?.(err);
  }

  #trackActiveTool(call: NormalizedToolCall): void {
    if (call.status === 'pending' || call.status === 'running') {
      this.#activeTools.set(call.toolCallId, formatActiveToolLabel(call));
      return;
    }
    this.#activeTools.delete(call.toolCallId);
  }

  #recordLiveNotification(payload: DistributiveEventPayload): void {
    if (this.#isLoadingReplay) return;
    recordSilentStopPayload(this.#silentStop, payload);
    if (this.#silentStop.hasNonWhitespaceText || this.#silentStop.hasToolCall) this.#wakeDrain();
    if (payload.kind === 'tool_call' || payload.kind === 'tool_call_update') this.#trackActiveTool(payload.call);
  }

  #handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const raw = asRecord(params);
    if (!raw) return;
    if (!this.#isLoadingReplay) this.#stallWatchdog.recordActivity();
    const update = asRecord(raw.update) ?? raw;
    this.#captureNotificationMetadata(raw, update);
    const now = new Date().toISOString();
    const payload = this.#subagentTracker.processNotification({
      raw, update, externalSessionId: this.externalSessionId,
      allowedServerNames: this.#init.allowedServerNames, normalizeToolFrame: this.#init.normalizeToolFrame, now,
    });
    if (!payload) return;
    this.#recordLiveNotification(payload);
    this.#updatedAt = now;
    this.#emit({ ...payload, turnId: this.#resolveActiveTurnId() });
  }
}
