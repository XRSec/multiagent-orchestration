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
  SessionRunState, SessionRuntimeConfigPatch, SteerFallbackReason, TurnUsageMetrics, UserQuestionPolicy,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import { buildControlDecisionEnvelope, buildUserPromptEnvelope, type ClaudeStreamTransport, type ClaudeTransportCloseInfo } from './claude-code-stdio-transport.ts';
import {
  CLAUDE_PERMISSION_OPTIONS, ClaudeTurnTextTracker, MAX_TRACKED_TOOL_CALLS, asRecord, buildClaudeToolCall, buildClaudeToolResultUpdate,
  extractClaudeTurnUsage, hasToolUseAfterIndex, loadWorkspaceCharter, mergePermissionAnswersIntoInput, readString,
  type DistributiveEventPayload, type PendingClaudePermission,
} from './claude-session-helpers.ts';
import { resolveClaudeResultFailure, toClaudeRateLimitNotice } from './claude-error-and-rate-limit.ts';
import { ClaudeSystemFrameTracker, type ClaudeBackgroundTaskRecord } from './claude-system-events.ts';
import { computeNetworkInterfaceFingerprint } from './network-fingerprint.ts';
import { messageBlocks, permissionChoice, toolRequestFields, transportExitMessage, validateOption } from './claude-frame-fields.ts';
import { resolveClaudeResultUsage } from './claude-result-usage.ts';
import { ClaudeSubagentTracker } from './claude-subagent-tracker.ts';
import { runPreSendSteerGuard, type SteerBoundaryOutcome, type SteerPreSendPrepHook } from './steer-input-boundary.ts';
import { captureWireTurnId, createClaudeWatchdog, isClaudeActivity, isSessionControlFrame, isSpontaneousOutput, readFrameTurnId, sendClaudeSettings, type ClaudeSessionInit } from './claude-turn-lifecycle.ts';
import { buildClaudeAutoControlDecision, resolveUserQuestionPolicy } from './user-question-policy.ts';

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
  #userQuestionPolicy: UserQuestionPolicy;
  #ultracode: boolean;
  #fastMode: boolean;
  #effortLevel?: EffortLevel;
  #sawAssistantEnvelope = false;
  #terminalErrorRecorded = false;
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
  readonly #systemTracker: ClaudeSystemFrameTracker;
  readonly #turnTextTracker = new ClaudeTurnTextTracker();
  readonly #toolCalls = new Map<string, NormalizedToolCall>();
  readonly #pendingPermissions = new Map<string, PendingClaudePermission>();
  #inFlightPermissionCount = 0;
  readonly #prepareSteer?: SteerPreSendPrepHook;
  readonly #releaseOnNetworkChange: boolean;
  readonly #getNetworkFingerprint: () => string;
  readonly #networkFingerprint: string;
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
    this.#userQuestionPolicy = resolveUserQuestionPolicy(init.userQuestionPolicy);
    this.#ultracode = init.ultracode;
    this.#fastMode = Boolean(init.fastMode);
    this.#effortLevel = init.effortLevel;
    this.#systemTracker = new ClaudeSystemFrameTracker(this.#fastMode);
    this.#releaseOnNetworkChange = init.releaseOnNetworkChange !== false;
    this.#getNetworkFingerprint = init.getNetworkFingerprint ?? (() => computeNetworkInterfaceFingerprint());
    this.#networkFingerprint = this.#releaseOnNetworkChange ? this.#getNetworkFingerprint() : '';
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
    const activeTurnId = this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {};
    return {
      sessionId: this.sessionId, partnerId: this.partnerId, harness: this.harness, cwd: this.#cwd, state: this.#state,
      ...activeTurnId, latestSeq: this.#replayLog.latestSeq, runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false, updatedAt: this.#updatedAt,
    };
  }

  get userQuestionPolicy(): UserQuestionPolicy { return this.#userQuestionPolicy; }
  get isCompacting(): boolean { return this.#systemTracker.isCompacting; }
  getBackgroundTask(taskId: string): ClaudeBackgroundTaskRecord | undefined { return this.#systemTracker.getBackgroundTask(taskId); }
  hasNetworkChanged(): boolean { return this.#releaseOnNetworkChange && this.#getNetworkFingerprint() !== this.#networkFingerprint; }
  async releaseIfNetworkChanged(): Promise<boolean> {
    if (this.#state !== 'idle' || this.#closePromise || !this.hasNetworkChanged()) return false;
    await this.close();
    return true;
  }

  #beginTurn(turnId: string, promptText: string, wireTurnId?: string) {
    this.#state = 'running'; this.#activeTurnId = turnId;
    this.#streamedTextForMessage = this.#streamedThinkingForMessage = false;
    this.#sawAssistantEnvelope = this.#terminalErrorRecorded = false;
    this.#latestTurnUsage = undefined; this.#turnTextTracker.reset(); this.#wireTurnId = wireTurnId;
    this.#watchdog.start(); this.#emit({ turnId, kind: 'turn_started', promptText });
  }

  async sendPrompt(input: { turnId?: string; text: string; attachments?: readonly ImageAttachment[] }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running') throw new Error(`Session "${this.sessionId}" already has an active turn`);
    if (this.#state === 'idle' && this.hasNetworkChanged()) {
      await this.close();
      throw new Error(`Session "${this.sessionId}" closed due to host network interface change before turn`);
    }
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
        closed: this.#state === 'closed' || Boolean(this.#closePromise), state: this.#state,
        activeTurnId: this.#activeTurnId, pendingPromptCount: this.#activeTurnId ? 1 : 0,
        hasPendingGate: this.#pendingPermissions.size > 0 || this.#inFlightPermissionCount > 0,
      }),
      prepare: () => this.#prepareSteer?.(input),
      submitPrepared: (_prepared, turnId) => this.#submitClaudeSteer(input, turnId),
      emitBusyFallback: (turnId) => this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }),
    });
  }
  async #submitClaudeSteer(input: { text: string; attachments?: readonly ImageAttachment[] }, turnId: string): Promise<SteerBoundaryOutcome> {
    // Claude Code CLI merges mid-turn stdin steer frames into the active turn (single result frame).
    try { await this.#transport.send(buildUserPromptEnvelope(this.#consumeWorkspaceCharter(input.text), input.attachments)); }
    catch { const r: SteerFallbackReason = 'STEER_UNSUPPORTED'; this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason: r }); return { outcome: 'fallback_queued', reason: r }; }
    this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'injected' });
    return { outcome: 'injected' };
  }
  async respondPermission(input: PermissionResponseInput): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot respond to permission on closed session "${this.sessionId}"`);
    const pending = this.#pendingPermissions.get(input.requestId);
    if (!pending) throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    validateOption(input); this.#watchdog.recordActivity(); this.#pendingPermissions.delete(input.requestId);
    const turnId = this.#activeTurnId ?? 'session'; const { effectiveOptionId, isCancelled } = permissionChoice(input);
    this.#emit({ turnId, kind: 'permission_resolved', requestId: input.requestId, outcome: isCancelled ? 'cancelled' : 'selected', ...(isCancelled ? {} : { optionId: effectiveOptionId }) });
    const allow = !isCancelled && effectiveOptionId === 'allow';
    const updatedInput = allow ? mergePermissionAnswersIntoInput(pending.originalInput, input.answers, input.customText) : pending.originalInput;
    this.#inFlightPermissionCount += 1;
    try { await this.#transport.send(buildControlDecisionEnvelope(pending.cliRequestId, allow, updatedInput, pending.toolUseID)); }
    finally { this.#inFlightPermissionCount = Math.max(0, this.#inFlightPermissionCount - 1); if (turnId === this.#activeTurnId) this.#watchdog.recordActivity(); }
  }
  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    if (patch.ultracode !== undefined) this.#ultracode = patch.ultracode;
    if (patch.fastMode !== undefined) { this.#fastMode = patch.fastMode; this.#systemTracker.setFastModeRequested(patch.fastMode); }
    if (patch.effortLevel !== undefined) this.#effortLevel = patch.effortLevel;
    await sendClaudeSettings(this.#transport, this.#ultracode, patch, this.#fastMode);
    if (patch.permissionMode !== undefined) this.#permissionPolicy = patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask';
    this.#updatedAt = new Date().toISOString();
  }
  async abort(): Promise<void> { if (this.#state === 'running') await this.#interrupt(); }
  async #interrupt() { await this.#transport.send({ type: 'control_request', request_id: `ctrl-${++this.#controlSeq}`, request: { subtype: 'interrupt' } }); }
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#watchdog.stop(); this.#state = 'closed';
    const turnId = this.#activeTurnId ?? 'session';
    this.#activeTurnId = this.#wireTurnId = undefined; this.#turnTextTracker.reset(); this.#updatedAt = new Date().toISOString();
    this.#emitSettledSubagents(turnId, 'failed');
    this.#cancelAllPendingPermissions(turnId); this.#unsubscribeFrame(); this.#unsubscribeClose(); this.#replayLog.clearListeners();
    const resolve = this.#turnResolve; this.#turnResolve = this.#turnReject = undefined; resolve?.();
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
    this.#replayLog.append({ ...payload, sessionId: this.sessionId, partnerId: this.partnerId, timestamp: this.#updatedAt } as NormalizedTurnEventInput);
  }

  #handleFrame(frame: Record<string, unknown>): void {
    if (this.#state === 'closed' || this.#closePromise) return;
    if (this.#state === 'idle' && isSpontaneousOutput(frame)) {
      this.#beginTurn(`bg-${randomUUID()}`, '', readFrameTurnId(frame));
    }
    this.#wireTurnId = captureWireTurnId(this.#wireTurnId, frame, this.#activeTurnId, (id) => this.#turnTextTracker.isRetiredTurnId(id));
    if (isClaudeActivity(frame)) this.#watchdog.recordActivity();
    if (this.#state === 'running' || isSessionControlFrame(frame)) this.#dispatchFrame(frame);
  }

  #emitNotice(notice: { subtype: string; message: string; metadata?: Record<string, unknown> }): void {
    this.#emit({ turnId: this.#activeTurnId ?? 'session', kind: 'status_notice', subtype: notice.subtype, message: notice.message, ...(notice.metadata ? { metadata: notice.metadata } : {}) });
  }

  #dispatchFrame(frame: Record<string, unknown>): void {
    const hasParent = Boolean(readString(frame.parent_tool_use_id));
    if (frame.type === 'system' && !hasParent) {
      if (frame.subtype === 'init') {
        const id = readString(frame.session_id);
        if (id) this.externalSessionId = id;
        this.#primaryModel = readString(frame.model);
      }
      for (const notice of this.#systemTracker.handleSystemFrame(frame)) this.#emitNotice(notice);
    } else if (frame.type === 'rate_limit_event' && !hasParent) {
      const notice = toClaudeRateLimitNotice(frame);
      if (notice) this.#emitNotice(notice);
    } else if (frame.type === 'stream_event') this.#handleStreamEventFrame(frame);
    else if (frame.type === 'tool_progress') this.#handleToolProgressFrame(frame);
    else if (frame.type === 'assistant') this.#handleAssistantFrame(frame);
    else if (frame.type === 'user') this.#handleUserFrame(frame);
    else if (frame.type === 'control_request') this.#handleControlRequestFrame(frame);
    else if (frame.type === 'result' && !hasParent) this.#handleResultFrame(frame);
  }

  #emitSubagentUpdate(turnId: string, updated: NormalizedToolCall | undefined): void {
    if (!updated) return;
    this.#cacheToolCall(updated);
    this.#emit({ turnId, kind: 'tool_call_update', call: updated });
  }

  #handleStreamEventFrame(frame: Record<string, unknown>): void {
    const turnId = this.#activeTurnId ?? 'session';
    const parentToolUseId = readString(frame.parent_tool_use_id);
    if (parentToolUseId) return this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildStreamEvent(parentToolUseId, frame));
    const event = asRecord(frame.event);
    if (!event) return;
    if (event.type === 'message_start') {
      this.#streamedTextForMessage = false;
      this.#streamedThinkingForMessage = false;
    } else if (event.type === 'content_block_start') {
      const block = asRecord(event.content_block);
      if (block?.type === 'tool_use' && readString(block.id) && readString(block.name)) this.#emitRootToolUse(turnId, block, new Date().toISOString());
    } else if (event.type === 'content_block_delta') this.#emitStreamDelta(turnId, asRecord(event.delta));
  }

  #handleToolProgressFrame(frame: Record<string, unknown>): void {
    const turnId = this.#activeTurnId ?? 'session';
    const now = new Date().toISOString();
    const parentToolUseId = readString(frame.parent_tool_use_id);
    if (parentToolUseId) return this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildToolProgress(parentToolUseId, frame, now));
    const toolUseId = readString(frame.tool_use_id);
    const toolName = readString(frame.tool_name);
    if (toolUseId && toolName && !this.#toolCalls.has(toolUseId)) this.#emitRootToolUse(turnId, { id: toolUseId, name: toolName, input: {} }, now);
  }

  #emitRootToolUse(turnId: string, block: Record<string, unknown>, now: string): void {
    const built = buildClaudeToolCall(block, this.#allowedServerNames);
    const alreadyEmitted = this.#toolCalls.has(built.toolCallId);
    if (!alreadyEmitted) this.#turnTextTracker.recordToolCall();
    const call = this.#subagentTracker.onRootToolCall(built, now);
    this.#cacheToolCall(call);
    this.#emit({ turnId, kind: alreadyEmitted ? 'tool_call_update' : 'tool_call', call });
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
    if (parentToolUseId) return this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildAssistant(parentToolUseId, frame, now));
    if (!frame.error) this.#sawAssistantEnvelope = true;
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
        this.#emitRootToolUse(turnId, block, now);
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
    if (parentToolUseId) return this.#emitSubagentUpdate(turnId, this.#subagentTracker.handleChildUser(parentToolUseId, frame, now));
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

  #handleControlRequestFrame(frame: Record<string, unknown>): void {
    const req = asRecord(frame.request);
    if (req?.subtype !== 'can_use_tool') return;
    const cliRequestId = readString(frame.request_id) ?? randomUUID();
    const requestId = !this.#pendingPermissions.has(cliRequestId) ? cliRequestId : randomUUID();
    const { toolName, originalInput, toolUseID, summary, isUserQuestion, ...questionFields } = toolRequestFields(req);
    const turnId = this.#activeTurnId ?? 'session';
    const isClosed = this.#state === 'closed' || Boolean(this.#closePromise);
    const autoDecision = buildClaudeAutoControlDecision({
      isClosed, isUserQuestion, permissionPolicy: this.#permissionPolicy, userQuestionPolicy: this.#userQuestionPolicy,
      requestId, toolName, cliRequestId, originalInput, toolUseID,
    });
    this.#emit({ turnId, kind: 'permission_requested', requestId, toolName, summary, options: CLAUDE_PERMISSION_OPTIONS, ...questionFields, ...(autoDecision ? { autoResolved: true } : {}) });
    if (autoDecision) {
      this.#emit({ turnId, ...autoDecision.resolved });
      void this.#transport.send(autoDecision.envelope).catch(() => {});
      return;
    }
    this.#pendingPermissions.set(requestId, { cliRequestId, originalInput, toolUseID });
  }

  #handleResultFrame(frame: Record<string, unknown>): void {
    // Ignore late/stale result frames belonging to closed, idle, or already-settled turns.
    if (this.#state !== 'running' || !this.#activeTurnId || this.#closePromise) return;
    if (!this.#turnTextTracker.acceptsResult(frame, this.#activeTurnId, this.#wireTurnId)) return;
    this.#wireTurnId ??= readFrameTurnId(frame);
    const resultSessionId = readString(frame.session_id);
    if (resultSessionId) this.externalSessionId = resultSessionId;
    this.#streamedTextForMessage = false;
    this.#streamedThinkingForMessage = false;
    const turnId = this.#activeTurnId;
    const fastNotice = this.#systemTracker.checkFastModeState(frame);
    if (fastNotice) this.#emitNotice(fastNotice);
    const failure = resolveClaudeResultFailure(frame, { sawAssistantEnvelope: this.#sawAssistantEnvelope });
    if (failure) {
      if (!this.#terminalErrorRecorded) this.#failActiveTurn(turnId, failure.code, failure.message, failure.reauthRequired);
      return;
    }
    this.#completeResult(turnId, frame);
  }

  #emitSettledSubagents(turnId: string, status: 'completed' | 'failed'): void {
    for (const updated of this.#subagentTracker.finalizeAllRunning(status, new Date().toISOString())) {
      this.#emitSubagentUpdate(turnId, updated);
    }
  }

  #completeResult(turnId: string, frame: Record<string, unknown>): void {
    const stopReason = readString(frame.stop_reason) ?? readString(frame.subtype) ?? 'end_turn';
    const usage = resolveClaudeResultUsage(frame, this.#latestTurnUsage, this.#primaryModel, this.launchCommand?.args);
    const textFields = this.#turnTextTracker.buildCompletionFields();
    this.#watchdog.stop(); this.#turnTextTracker.retireTurn(turnId, this.#wireTurnId);
    this.#latestTurnUsage = undefined; this.#state = 'idle'; this.#activeTurnId = this.#wireTurnId = undefined;
    this.#emitSettledSubagents(turnId, 'completed'); this.#cancelAllPendingPermissions(turnId);
    const resolve = this.#turnResolve; this.#turnResolve = this.#turnReject = undefined;
    this.#emit({ turnId, kind: 'turn_completed', stopReason, ...(usage ? { usage } : {}), ...textFields });
    resolve?.();
  }

  #handleTransportClose(info: ClaudeTransportCloseInfo): void {
    if (this.#state === 'closed' || this.#closePromise) return;
    if (this.#state === 'running' && this.#activeTurnId) return this.#failActiveTurn(this.#activeTurnId, 'PROCESS_EXITED', transportExitMessage(info));
    if (info.error || (info.code !== null && info.code !== 0) || info.signal !== null) {
      this.#state = 'errored'; this.#updatedAt = new Date().toISOString();
    } else if (this.#state === 'idle') {
      void this.close();
    }
  }

  #failActiveTurn(turnId: string, code: string, message: string, reauthRequired?: boolean): void {
    if (this.#state !== 'running' || this.#activeTurnId !== turnId || this.#closePromise) return;
    this.#terminalErrorRecorded = true;
    this.#watchdog.stop(); this.#state = 'errored';
    this.#emitSettledSubagents(turnId, 'failed'); this.#cancelAllPendingPermissions(turnId);
    this.#turnTextTracker.retireTurn(turnId, this.#wireTurnId); this.#activeTurnId = this.#wireTurnId = undefined;
    const reject = this.#turnReject; this.#turnResolve = this.#turnReject = undefined;
    this.#emit({ turnId, kind: 'turn_error', code, message, ...(reauthRequired ? { reauthRequired: true } : {}) });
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
export { ClaudeSessionHandle as ClaudeCodeSessionHandle };
