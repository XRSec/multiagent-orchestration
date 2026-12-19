/**
 * Purpose: Session handle implementation for isolated Claude Code stream-json stdio sessions.
 * Context: Manages turn lifecycle, steer, permission gating, and Ultracode + effortLevel config updates.
 * Exports/Usage: Export ClaudeSessionHandle and ClaudeSessionInit for ClaudeCodeHarnessAdapter.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../daemon/session-supervisor.ts, ./claude-*.ts.
 */
import { randomUUID } from 'node:crypto';
import type {
  DaemonSessionStateSnapshot, EffortLevel, HarnessLaunchCommand, HarnessSessionHandle,
  ImageAttachment, NormalizedToolCall, NormalizedTurnEvent, PartnerRuntimeSnapshot,
  PermissionPolicy, PermissionResponseInput, PreparedMcpGatewaySession,
  SessionRunState, SessionRuntimeConfigPatch, SteerFallbackReason, TurnUsageMetrics,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import {
  buildControlDecisionEnvelope, buildUserPromptEnvelope,
  type ClaudeStreamTransport, type ClaudeTransportCloseInfo,
} from './claude-code-stdio-transport.ts';
import {
  CLAUDE_PERMISSION_OPTIONS, ClaudeTurnTextTracker, MAX_TRACKED_TOOL_CALLS, asRecord,
  buildClaudeToolCall, buildClaudeToolResultUpdate, extractClaudeTurnUsage,
  extractTurnError, hasToolUseAfterIndex,
  loadWorkspaceCharter, mergePermissionAnswersIntoInput, readString,
  type DistributiveEventPayload, type PendingClaudePermission,
} from './claude-session-helpers.ts';
import { messageBlocks, permissionChoice, toolRequestFields, transportExitMessage, validateOption } from './claude-frame-fields.ts';
import { resolveClaudeResultUsage } from './claude-result-usage.ts';
import { ClaudeSubagentTracker } from './claude-subagent-tracker.ts';
import { runPreSendSteerGuard, type SteerBoundaryOutcome, type SteerPreSendPrepHook } from './steer-input-boundary.ts';
import { createClaudeWatchdog, isClaudeActivity, isSessionControlFrame, isSpontaneousOutput, sendClaudeSettings, type ClaudeSessionInit } from './claude-turn-lifecycle.ts';

export type { ClaudeSessionInit } from './claude-turn-lifecycle.ts';

export class ClaudeSessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness = 'claude-code' as const;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  externalSessionId?: string;
  #state: SessionRunState = 'idle';
  #activeTurnId?: string;
  #wireTurnId?: string;
  readonly #watchdog: ReturnType<typeof createClaudeWatchdog>;
  #controlSeq = 0;
  #streamedTextForMessage = false;
  #streamedThinkingForMessage = false;
  #primaryModel?: string;
  #latestTurnUsage?: TurnUsageMetrics;
  #permissionPolicy: PermissionPolicy;
  #ultracode: boolean;
  #effortLevel?: EffortLevel;
  #turnResolve?: () => void;
  #turnReject?: (err: Error) => void;
  #updatedAt: string;
  #closePromise?: Promise<void>;
  #charterInjected: boolean;
  readonly #cwd: string;
  readonly #transport: ClaudeStreamTransport;
  readonly #preparedMcp: PreparedMcpGatewaySession;
  readonly #replayLog: SessionEventReplayLog;
  readonly #allowedServerNames: string[];
  readonly #resultBucket?: McpToolResultBucket;
  readonly #subagentTracker: ClaudeSubagentTracker;
  readonly #turnTextTracker = new ClaudeTurnTextTracker();
  readonly #toolCalls = new Map<string, NormalizedToolCall>();
  readonly #pendingPermissions = new Map<string, PendingClaudePermission>();
  #inFlightPermissionCount = 0;
  readonly #prepareSteer?: SteerPreSendPrepHook;
  readonly #unsubscribeFrame: () => void;
  readonly #unsubscribeClose: () => void;

  constructor(init: ClaudeSessionInit) {
    this.sessionId = init.sessionId;
    this.externalSessionId = init.externalSessionId;
    this.partnerId = init.snapshot.partnerId;
    this.snapshot = init.snapshot;
    this.launchCommand = init.launchCommand;
    this.#cwd = init.cwd;
    this.#transport = init.transport;
    this.#preparedMcp = init.preparedMcp;
    this.#replayLog = init.replayLog;
    this.#allowedServerNames = init.allowedServerNames;
    this.#resultBucket = init.resultBucket;
    this.#subagentTracker = new ClaudeSubagentTracker(init.allowedServerNames, init.resultBucket);
    this.#permissionPolicy = init.permissionPolicy;
    this.#ultracode = init.ultracode;
    this.#effortLevel = init.effortLevel;
    this.#prepareSteer = init.prepareSteer;
    this.#charterInjected = Boolean(init.externalSessionId);
    this.#updatedAt = new Date().toISOString();
    this.#watchdog = createClaudeWatchdog(init, () => this.#pendingPermissions.size > 0, (message) => {
      const id = this.#activeTurnId;
      if (!id) return;
      this.#failActiveTurn(id, 'TURN_STALLED', message);
      void this.#interrupt().catch(() => {});
    });
    this.#unsubscribeFrame = this.#transport.onFrame((frame) => this.#handleFrame(frame));
    this.#unsubscribeClose = this.#transport.onClose((info) => this.#handleTransportClose(info));
  }

  getState(): DaemonSessionStateSnapshot {
    return {
      sessionId: this.sessionId, partnerId: this.partnerId,
      harness: this.harness, cwd: this.#cwd,
      state: this.#state,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      latestSeq: this.#replayLog.latestSeq,
      runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: this.#updatedAt,
    };
  }

  #beginTurn(turnId: string, promptText: string, wireTurnId?: string) {
    this.#state = 'running';
    this.#activeTurnId = turnId;
    this.#streamedTextForMessage = false;
    this.#streamedThinkingForMessage = false;
    this.#latestTurnUsage = undefined;
    this.#turnTextTracker.reset();
    this.#wireTurnId = wireTurnId;
    this.#watchdog.start();
    this.#emit({ turnId, kind: 'turn_started', promptText });
  }

  async sendPrompt(input: { turnId?: string; text: string; attachments?: readonly ImageAttachment[] }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running') throw new Error(`Session "${this.sessionId}" already has an active turn`);
    const turnId = input.turnId ?? randomUUID();
    const turnDone = new Promise<void>((resolve, reject) => {
      this.#turnResolve = resolve;
      this.#turnReject = reject;
    });
    this.#beginTurn(turnId, input.text);
    const promptText = this.#consumeWorkspaceCharter(input.text);
    this.#transport.send(buildUserPromptEnvelope(promptText, input.attachments)).catch((err) => {
      this.#failActiveTurn(turnId, 'SEND_FAILED', err instanceof Error ? err.message : String(err));
    });
    await turnDone;
    return { turnId };
  }

  async steer(input: { text: string; attachments?: readonly ImageAttachment[] }): Promise<SteerBoundaryOutcome> {
    return runPreSendSteerGuard({
      sessionId: this.sessionId,
      readSnapshot: () => ({
        closed: this.#state === 'closed' || Boolean(this.#closePromise),
        state: this.#state,
        activeTurnId: this.#activeTurnId,
        pendingPromptCount: this.#activeTurnId ? 1 : 0,
        hasPendingGate: this.#pendingPermissions.size > 0 || this.#inFlightPermissionCount > 0,
      }),
      prepare: () => this.#prepareSteer?.(input),
      submitPrepared: (_prepared, turnId) => this.#submitClaudeSteer(input, turnId),
      emitBusyFallback: (turnId) => this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }),
    });
  }

  async #submitClaudeSteer(
    input: { text: string; attachments?: readonly ImageAttachment[] },
    turnId: string,
  ): Promise<SteerBoundaryOutcome> {
    // Claude Code CLI merges mid-turn stdin steer frames into the active turn (single result frame).
    const promptText = this.#consumeWorkspaceCharter(input.text);
    try {
      await this.#transport.send(buildUserPromptEnvelope(promptText, input.attachments));
    } catch {
      const reason: SteerFallbackReason = 'STEER_UNSUPPORTED';
      this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason });
      return { outcome: 'fallback_queued', reason };
    }
    this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'injected' });
    return { outcome: 'injected' };
  }

  async respondPermission(input: PermissionResponseInput): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot respond to permission on closed session "${this.sessionId}"`);
    const pending = this.#pendingPermissions.get(input.requestId);
    if (!pending) throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    validateOption(input);
    this.#watchdog.recordActivity();
    this.#pendingPermissions.delete(input.requestId);
    const turnId = this.#activeTurnId ?? 'session';
    const { effectiveOptionId, isCancelled } = permissionChoice(input);
    this.#emit({ turnId, kind: 'permission_resolved', requestId: input.requestId, outcome: isCancelled ? 'cancelled' : 'selected', ...(isCancelled ? {} : { optionId: effectiveOptionId }) });
    const allow = !isCancelled && effectiveOptionId === 'allow';
    const updatedInput = allow ? mergePermissionAnswersIntoInput(pending.originalInput, input.answers, input.customText) : pending.originalInput;
    this.#inFlightPermissionCount += 1;
    try {
      await this.#transport.send(buildControlDecisionEnvelope(pending.cliRequestId, allow, updatedInput, pending.toolUseID));
    } finally {
      this.#inFlightPermissionCount = Math.max(0, this.#inFlightPermissionCount - 1);
      if (turnId === this.#activeTurnId) this.#watchdog.recordActivity();
    }
  }

  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) {
      throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    }
    if (patch.ultracode !== undefined) this.#ultracode = patch.ultracode;
    if (patch.effortLevel !== undefined) this.#effortLevel = patch.effortLevel;

    await sendClaudeSettings(this.#transport, this.#ultracode, patch);
    if (patch.permissionMode !== undefined) this.#permissionPolicy = patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask';
    this.#updatedAt = new Date().toISOString();
  }

  async abort(): Promise<void> {
    if (this.#state === 'running') await this.#interrupt();
  }

  async #interrupt() {
    await this.#transport.send({
      type: 'control_request',
      request_id: `ctrl-${++this.#controlSeq}`,
      request: { subtype: 'interrupt' },
    });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#watchdog.stop();
    this.#state = 'closed';
    const turnId = this.#activeTurnId ?? 'session';
    this.#activeTurnId = undefined;
    this.#turnTextTracker.reset();
    this.#updatedAt = new Date().toISOString();
    this.#cancelAllPendingPermissions(turnId);
    this.#unsubscribeFrame();
    this.#unsubscribeClose();
    this.#replayLog.clearListeners();
    const resolve = this.#turnResolve;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    resolve?.();
    this.#closePromise = Promise.allSettled([this.#transport.close(), this.#preparedMcp.dispose()]).then(() => undefined);
    return this.#closePromise;
  }

  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void {
    return this.#replayLog.subscribe(listener, options);
  }

  #consumeWorkspaceCharter(text: string): string {
    if (this.#charterInjected) return text;
    this.#charterInjected = true;
    const charter = loadWorkspaceCharter(this.#cwd);
    if (!charter) return text;
    return text.length > 0 ? `${charter}\n\n${text}` : charter;
  }

  #emit(payload: DistributiveEventPayload): void {
    this.#updatedAt = new Date().toISOString();
    this.#replayLog.append({
      ...payload,
      sessionId: this.sessionId,
      partnerId: this.partnerId,
      timestamp: this.#updatedAt,
    } as NormalizedTurnEventInput);
  }

  #handleFrame(frame: Record<string, unknown>): void {
    if (this.#state === 'closed' || this.#closePromise) return;
    if (this.#state === 'idle' && isSpontaneousOutput(frame)) {
      this.#beginTurn(`bg-${randomUUID()}`, '', readString(frame.turn_id) ?? readString(frame.turnId));
    }
    if (isClaudeActivity(frame)) this.#watchdog.recordActivity();
    if (this.#state === 'running' || isSessionControlFrame(frame)) this.#dispatchFrame(frame);
  }

  #dispatchFrame(frame: Record<string, unknown>): void {
    if (frame.type === 'system' && frame.subtype === 'init') {
      const id = readString(frame.session_id);
      if (id) this.externalSessionId = id;
      this.#primaryModel = readString(frame.model);
    } else if (frame.type === 'stream_event') this.#handleStreamEventFrame(frame);
    else if (frame.type === 'assistant') this.#handleAssistantFrame(frame);
    else if (frame.type === 'user') this.#handleUserFrame(frame);
    else if (frame.type === 'control_request') this.#handleControlRequestFrame(frame);
    else if (frame.type === 'result' && !frame.parent_tool_use_id) this.#handleResultFrame(frame);
  }

  #emitSubagentUpdate(turnId: string, updated: NormalizedToolCall | undefined): void {
    if (!updated) return;
    this.#cacheToolCall(updated);
    this.#emit({ turnId, kind: 'tool_call_update', call: updated });
  }

  #handleStreamEventFrame(frame: Record<string, unknown>): void {
    const turnId = this.#activeTurnId ?? 'session';
    const parentToolUseId = readString(frame.parent_tool_use_id);
    if (parentToolUseId) {
      this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildStreamEvent(parentToolUseId, frame));
      return;
    }
    const event = asRecord(frame.event);
    if (!event) return;
    if (event.type === 'message_start') {
      this.#streamedTextForMessage = false;
      this.#streamedThinkingForMessage = false;
      return;
    }
    if (event.type !== 'content_block_delta') return;
    this.#emitStreamDelta(turnId, asRecord(event.delta));
  }

  #emitStreamDelta(turnId: string, delta?: Record<string, unknown>): void {
    if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
      this.#streamedTextForMessage = true;
      this.#emit({ turnId, kind: 'text_delta', delta: delta.text, segmentIndex: this.#turnTextTracker.recordText(delta.text) });
    } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
      this.#streamedThinkingForMessage = true;
      this.#emit({ turnId, kind: 'thinking_delta', delta: delta.thinking });
    }
  }

  #handleAssistantFrame(frame: Record<string, unknown>): void {
    const turnId = this.#activeTurnId ?? 'session';
    const now = new Date().toISOString();
    const parentToolUseId = readString(frame.parent_tool_use_id);
    if (parentToolUseId) {
      this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildAssistant(parentToolUseId, frame, now));
      return;
    }
    const assistantUsage = extractClaudeTurnUsage(frame);
    if (assistantUsage) this.#latestTurnUsage = assistantUsage;
    this.#primaryModel = readString(asRecord(frame.message)?.model) ?? this.#primaryModel;
    const content = messageBlocks(frame);
    this.#handleAssistantBlocks(turnId, now, content);
  }

  #handleAssistantBlocks(turnId: string, now: string, content: unknown[]): void {
    let sawText = false;
    let sawThinking = false;
    for (let i = 0; i < content.length; i += 1) {
      const block = asRecord(content[i]);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        sawText = true;
        this.#emitAssistantText(turnId, block.text, content, i);
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        sawThinking = true;
        this.#emitAssistantThinking(turnId, block.thinking);
      } else if (block.type === 'tool_use') {
        this.#turnTextTracker.recordToolCall();
        const call = this.#subagentTracker.onRootToolCall(buildClaudeToolCall(block, this.#allowedServerNames), now);
        this.#cacheToolCall(call);
        this.#emit({ turnId, kind: 'tool_call', call });
      }
    }
    if (sawText) this.#streamedTextForMessage = false;
    if (sawThinking) this.#streamedThinkingForMessage = false;
  }

  #emitAssistantThinking(turnId: string, delta: string): void {
    if (!this.#streamedThinkingForMessage && delta.length > 0) this.#emit({ turnId, kind: 'thinking_delta', delta });
  }

  #emitAssistantText(turnId: string, text: string, content: unknown[], index: number): void {
    if (this.#streamedTextForMessage || !text.length) return;
    const segmentIndex = this.#turnTextTracker.recordText(text);
    this.#emit({ turnId, kind: 'text_delta', delta: text, segmentIndex, ...(hasToolUseAfterIndex(content, index) ? { textPhase: 'progress' as const } : {}) });
  }

  #handleUserFrame(frame: Record<string, unknown>): void {
    const turnId = this.#activeTurnId ?? 'session';
    const now = new Date().toISOString();
    const parentToolUseId = readString(frame.parent_tool_use_id);
    if (parentToolUseId) {
      this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildUser(parentToolUseId, frame, now));
      return;
    }
    const assistantUsage = extractClaudeTurnUsage(frame);
    if (assistantUsage) this.#latestTurnUsage = assistantUsage;
    const content = messageBlocks(frame);
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      const toolUseId = block?.type === 'tool_result' ? readString(block.tool_use_id) : undefined;
      if (!block || !toolUseId) continue;
      const existing = this.#toolCalls.get(toolUseId) ?? {
        toolCallId: toolUseId, canonicalName: 'unknown', kind: 'native' as const, toolName: 'unknown', arguments: {}, status: 'running' as const,
      };
      const rawUpdated = buildClaudeToolResultUpdate(block, existing, this.#resultBucket);
      const updated = this.#subagentTracker.onRootToolResult(rawUpdated, block, frame, now);
      this.#cacheToolCall(updated);
      this.#emit({ turnId, kind: 'tool_call_update', call: updated });
    }
  }

  #canAutoAllow(isUserQuestion: boolean): boolean { return this.#permissionPolicy === 'auto-allow' && !isUserQuestion; }
  #handleControlRequestFrame(frame: Record<string, unknown>): void {
    const req = asRecord(frame.request);
    if (req?.subtype !== 'can_use_tool') return;
    const cliRequestId = readString(frame.request_id) ?? randomUUID();
    const requestId = !this.#pendingPermissions.has(cliRequestId) ? cliRequestId : randomUUID();
    const { toolName, originalInput, toolUseID, summary, isUserQuestion, ...questionFields } = toolRequestFields(req);
    const turnId = this.#activeTurnId ?? 'session';
    const isClosed = this.#state === 'closed' || Boolean(this.#closePromise);
    const autoResolved = isClosed || this.#canAutoAllow(isUserQuestion);
    this.#emit({ turnId, kind: 'permission_requested', requestId, toolName, summary, options: CLAUDE_PERMISSION_OPTIONS, ...questionFields, ...(autoResolved ? { autoResolved: true } : {}) });
    if (autoResolved) {
      this.#resolveAutomaticPermission(turnId, requestId, !isClosed, { cliRequestId, originalInput, toolUseID });
      return;
    }
    this.#pendingPermissions.set(requestId, { cliRequestId, originalInput, toolUseID });
  }

  #resolveAutomaticPermission(turnId: string, requestId: string, allow: boolean, pending: PendingClaudePermission): void {
    const { cliRequestId, originalInput, toolUseID } = pending;
    this.#emit({ turnId, kind: 'permission_resolved', requestId, outcome: allow ? 'selected' : 'cancelled', ...(allow ? { optionId: 'allow' } : {}) });
    void this.#transport.send(buildControlDecisionEnvelope(cliRequestId, allow, originalInput, toolUseID)).catch(() => {});
  }

  #handleResultFrame(frame: Record<string, unknown>): void {
    // Ignore late/stale result frames belonging to closed, idle, or already-settled turns.
    if (this.#state !== 'running' || !this.#activeTurnId || this.#closePromise) return;
    if (!this.#turnTextTracker.acceptsResult(frame, this.#wireTurnId ?? this.#activeTurnId)) return;
    const resultSessionId = readString(frame.session_id);
    if (resultSessionId) this.externalSessionId = resultSessionId;
    this.#streamedTextForMessage = false;
    this.#streamedThinkingForMessage = false;
    const turnId = this.#activeTurnId;
    if (frame.is_error === true) {
      const { code, message } = extractTurnError(frame);
      this.#failActiveTurn(turnId, code, message);
      return;
    }
    this.#completeResult(turnId, frame);
  }

  #completeResult(turnId: string, frame: Record<string, unknown>): void {
    const stopReason = readString(frame.stop_reason) ?? readString(frame.subtype) ?? 'end_turn';
    const usage = resolveClaudeResultUsage(frame, this.#latestTurnUsage, this.#primaryModel, this.launchCommand?.args);
    const textFields = this.#turnTextTracker.buildCompletionFields();
    this.#watchdog.stop();
    this.#turnTextTracker.reset();
    this.#latestTurnUsage = undefined;
    this.#state = 'idle';
    this.#activeTurnId = undefined;
    this.#cancelAllPendingPermissions(turnId);
    const resolve = this.#turnResolve;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    this.#emit({ turnId, kind: 'turn_completed', stopReason, ...(usage ? { usage } : {}), ...textFields });
    resolve?.();
  }

  #handleTransportClose(info: ClaudeTransportCloseInfo): void {
    if (this.#state === 'closed' || this.#closePromise) return;
    if (this.#state === 'running' && this.#activeTurnId) {
      this.#failActiveTurn(this.#activeTurnId, 'PROCESS_EXITED', transportExitMessage(info));
      return;
    }
    if (info.error || (info.code !== null && info.code !== 0)) {
      this.#state = 'errored';
      this.#updatedAt = new Date().toISOString();
    }
  }

  #failActiveTurn(turnId: string, code: string, message: string): void {
    if (this.#state !== 'running' || this.#activeTurnId !== turnId || this.#closePromise) return;
    this.#watchdog.stop();
    this.#state = 'errored';
    this.#cancelAllPendingPermissions(turnId);
    this.#activeTurnId = undefined;
    this.#turnTextTracker.reset();
    const reject = this.#turnReject;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    this.#emit({ turnId, kind: 'turn_error', code, message });
    reject?.(Object.assign(new Error(message), { code }));
  }

  #cancelAllPendingPermissions(turnId: string): void {
    for (const [requestId, pending] of [...this.#pendingPermissions.entries()]) {
      this.#pendingPermissions.delete(requestId);
      this.#emit({ turnId, kind: 'permission_resolved', requestId, outcome: 'cancelled' });
      void this.#transport.send(buildControlDecisionEnvelope(pending.cliRequestId, false, pending.originalInput, pending.toolUseID)).catch(() => {});
    }
  }

  #cacheToolCall(call: NormalizedToolCall): void {
    this.#toolCalls.delete(call.toolCallId);
    this.#toolCalls.set(call.toolCallId, call);
    while (this.#toolCalls.size > MAX_TRACKED_TOOL_CALLS) {
      const oldestKey = this.#toolCalls.keys().next().value;
      if (oldestKey === undefined) break;
      this.#toolCalls.delete(oldestKey);
    }
  }
}
