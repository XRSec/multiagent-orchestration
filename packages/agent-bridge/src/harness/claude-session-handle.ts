/**
 * Purpose: Session handle implementation for isolated Claude Code stream-json stdio sessions.
 * Context: Manages turn lifecycle, steer, permission gating, and Ultracode + effortLevel config updates.
 * Exports/Usage: Export ClaudeSessionHandle and ClaudeSessionInit for ClaudeCodeHarnessAdapter.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../daemon/session-supervisor.ts, ./claude-*.ts.
 */
import { randomUUID } from 'node:crypto';
import type {
  DaemonSessionStateSnapshot,
  EffortLevel,
  HarnessLaunchCommand,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedToolCall,
  NormalizedTurnEvent,
  PartnerRuntimeSnapshot,
  PermissionPolicy,
  PermissionResponseInput,
  PreparedMcpGatewaySession,
  SessionRunState,
  SessionRuntimeConfigPatch,
  SteerFallbackReason,
  TurnUsageMetrics,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import {
  buildControlDecisionEnvelope,
  buildUserPromptEnvelope,
  mapPermissionModeToClaudeWire,
  type ClaudeStreamTransport,
  type ClaudeTransportCloseInfo,
} from './claude-code-stdio-transport.ts';
import {
  CLAUDE_PERMISSION_OPTIONS,
  MAX_TRACKED_TOOL_CALLS,
  asRecord,
  buildClaudeFlagSettingsPatch,
  buildClaudeToolCall,
  buildClaudeToolResultUpdate,
  extractClaudeTurnUsage,
  extractStructuredPermissionQuestions,
  extractTurnError,
  isInteractiveUserQuestionToolName,
  loadWorkspaceCharter,
  mergePermissionAnswersIntoInput,
  readString,
  type DistributiveEventPayload,
  type PendingClaudePermission,
} from './claude-session-helpers.ts';
import { ClaudeSubagentTracker } from './claude-subagent-tracker.ts';

export interface ClaudeSessionInit {
  sessionId: string;
  externalSessionId?: string;
  cwd: string;
  snapshot: PartnerRuntimeSnapshot;
  transport: ClaudeStreamTransport;
  preparedMcp: PreparedMcpGatewaySession;
  replayLog: SessionEventReplayLog;
  allowedServerNames: string[];
  resultBucket?: McpToolResultBucket;
  permissionPolicy: PermissionPolicy;
  ultracode: boolean;
  effortLevel?: EffortLevel;
  launchCommand?: HarnessLaunchCommand;
}

export class ClaudeSessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness = 'claude-code' as const;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  externalSessionId?: string;
  #state: SessionRunState = 'idle';
  #activeTurnId?: string;
  #pendingPromptCount = 0;
  #controlSeq = 0;
  #streamedTextForMessage = false;
  #streamedThinkingForMessage = false;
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
  readonly #toolCalls = new Map<string, NormalizedToolCall>();
  readonly #pendingPermissions = new Map<string, PendingClaudePermission>();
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
    this.#charterInjected = Boolean(init.externalSessionId);
    this.#updatedAt = new Date().toISOString();
    this.#unsubscribeFrame = this.#transport.onFrame((frame) => this.#handleFrame(frame));
    this.#unsubscribeClose = this.#transport.onClose((info) => this.#handleTransportClose(info));
  }

  getState(): DaemonSessionStateSnapshot {
    return {
      sessionId: this.sessionId,
      partnerId: this.partnerId,
      harness: this.harness,
      cwd: this.#cwd,
      state: this.#state,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      latestSeq: this.#replayLog.latestSeq,
      runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: this.#updatedAt,
    };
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
    this.#streamedTextForMessage = false;
    this.#streamedThinkingForMessage = false;
    this.#latestTurnUsage = undefined;
    this.#emit({ turnId, kind: 'turn_started', promptText: input.text });

    const turnDone = new Promise<void>((resolve, reject) => {
      this.#turnResolve = resolve;
      this.#turnReject = reject;
    });
    const promptText = this.#consumeWorkspaceCharter(input.text);
    this.#transport.send(buildUserPromptEnvelope(promptText, input.attachments)).catch((err) => {
      this.#failActiveTurn(turnId, 'SEND_FAILED', err instanceof Error ? err.message : String(err));
    });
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
    this.#pendingPromptCount += 1;
    const promptText = this.#consumeWorkspaceCharter(input.text);
    try {
      await this.#transport.send(buildUserPromptEnvelope(promptText, input.attachments));
    } catch {
      this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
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
    if (!input.cancelled && input.optionId && input.optionId !== 'allow' && input.optionId !== 'deny') {
      throw new Error(`Invalid permission optionId "${input.optionId}" for request "${input.requestId}"`);
    }
    this.#pendingPermissions.delete(input.requestId);
    const turnId = this.#activeTurnId ?? 'session';
    const hasAnswers = Boolean(input.answers && Object.keys(input.answers).length > 0) || Boolean(readString(input.customText));
    const effectiveOptionId = input.optionId ?? (!input.cancelled && hasAnswers ? 'allow' : undefined);
    const isCancelled = Boolean(input.cancelled) || !effectiveOptionId;
    this.#emit({ turnId, kind: 'permission_resolved', requestId: input.requestId, outcome: isCancelled ? 'cancelled' : 'selected', ...(isCancelled ? {} : { optionId: effectiveOptionId }) });
    const allow = !isCancelled && effectiveOptionId === 'allow';
    const updatedInput = allow ? mergePermissionAnswersIntoInput(pending.originalInput, input.answers, input.customText) : pending.originalInput;
    await this.#transport.send(buildControlDecisionEnvelope(pending.cliRequestId, allow, updatedInput, pending.toolUseID));
  }

  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) {
      throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    }
    if (patch.ultracode !== undefined) this.#ultracode = patch.ultracode;
    if (patch.effortLevel !== undefined) this.#effortLevel = patch.effortLevel;

    const flagSettings = buildClaudeFlagSettingsPatch({ nextUltracode: this.#ultracode, patch });
    if (flagSettings) {
      await this.#transport.send({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'apply_flag_settings', settings: flagSettings },
      });
    }
    if (patch.model !== undefined && patch.model.trim()) {
      await this.#transport.send({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'set_model', model: patch.model.trim() },
      });
    }
    if (patch.permissionMode !== undefined) {
      this.#permissionPolicy = patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask';
      await this.#transport.send({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'set_permission_mode', mode: mapPermissionModeToClaudeWire(patch.permissionMode) },
      });
    }
    this.#updatedAt = new Date().toISOString();
  }

  async abort(): Promise<void> {
    if (this.#state !== 'running') return;
    await this.#transport.send({
      type: 'control_request',
      request_id: `ctrl-${++this.#controlSeq}`,
      request: { subtype: 'interrupt' },
    });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = 'closed';
    const turnId = this.#activeTurnId ?? 'session';
    this.#activeTurnId = undefined;
    this.#pendingPromptCount = 0;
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
    if (frame.type === 'system' && frame.subtype === 'init') {
      const id = readString(frame.session_id);
      if (id) this.externalSessionId = id;
    } else if (frame.type === 'stream_event') this.#handleStreamEventFrame(frame);
    else if (frame.type === 'assistant') this.#handleAssistantFrame(frame);
    else if (frame.type === 'user') this.#handleUserFrame(frame);
    else if (frame.type === 'control_request') this.#handleControlRequestFrame(frame);
    else if (frame.type === 'result') this.#handleResultFrame(frame);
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
    const delta = asRecord(event.delta);
    if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
      this.#streamedTextForMessage = true;
      this.#emit({ turnId, kind: 'text_delta', delta: delta.text });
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
    const rawContent = asRecord(frame.message)?.content;
    const content = Array.isArray(rawContent) ? rawContent : [];
    let sawText = false;
    let sawThinking = false;
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        sawText = true;
        if (!this.#streamedTextForMessage && block.text.length > 0) this.#emit({ turnId, kind: 'text_delta', delta: block.text });
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        sawThinking = true;
        if (!this.#streamedThinkingForMessage && block.thinking.length > 0) this.#emit({ turnId, kind: 'thinking_delta', delta: block.thinking });
      } else if (block.type === 'tool_use') {
        const call = this.#subagentTracker.onRootToolCall(buildClaudeToolCall(block, this.#allowedServerNames), now);
        this.#cacheToolCall(call);
        this.#emit({ turnId, kind: 'tool_call', call });
      }
    }
    if (sawText) this.#streamedTextForMessage = false;
    if (sawThinking) this.#streamedThinkingForMessage = false;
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
    const rawContent = asRecord(frame.message)?.content;
    const content = Array.isArray(rawContent) ? rawContent : [];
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
    if (!req || req.subtype !== 'can_use_tool') return;
    const cliRequestId = readString(frame.request_id) ?? randomUUID();
    const requestId = !this.#pendingPermissions.has(cliRequestId) ? cliRequestId : randomUUID();
    const toolName = readString(req.tool_name) ?? readString(req.toolName) ?? 'unknown_tool';
    const originalInput = asRecord(req.input) ?? {};
    const toolUseID = readString(req.tool_use_id) ?? readString(req.toolUseID);
    const turnId = this.#activeTurnId ?? 'session';
    const summary = Object.keys(originalInput).length === 0 ? toolName : `${toolName} ${JSON.stringify(originalInput).slice(0, 120)}`;

    const isClosed = this.#state === 'closed' || Boolean(this.#closePromise);
    const isUserQuestion = isInteractiveUserQuestionToolName(toolName);
    const questions = isUserQuestion ? extractStructuredPermissionQuestions(originalInput) : undefined;
    const autoResolved = isClosed || (this.#permissionPolicy === 'auto-allow' && !isUserQuestion);
    this.#emit({ turnId, kind: 'permission_requested', requestId, toolName, summary, options: CLAUDE_PERMISSION_OPTIONS, ...(questions?.length ? { questions } : {}), ...(autoResolved ? { autoResolved: true } : {}) });
    if (autoResolved) {
      const allow = this.#permissionPolicy === 'auto-allow' && !isClosed && !isUserQuestion;
      this.#emit({ turnId, kind: 'permission_resolved', requestId, outcome: allow ? 'selected' : 'cancelled', ...(allow ? { optionId: 'allow' } : {}) });
      void this.#transport.send(buildControlDecisionEnvelope(cliRequestId, allow, originalInput, toolUseID)).catch(() => {});
      return;
    }
    this.#pendingPermissions.set(requestId, { cliRequestId, originalInput, toolUseID });
  }

  #handleResultFrame(frame: Record<string, unknown>): void {
    const resultSessionId = readString(frame.session_id);
    if (resultSessionId) this.externalSessionId = resultSessionId;
    this.#streamedTextForMessage = false;
    this.#streamedThinkingForMessage = false;
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    const turnId = this.#activeTurnId ?? 'session';
    if (frame.is_error === true) {
      this.#pendingPromptCount = 0;
      const { code, message } = extractTurnError(frame);
      this.#failActiveTurn(turnId, code, message);
      return;
    }
    if (this.#pendingPromptCount > 0) return;
    const stopReason = readString(frame.stop_reason) ?? readString(frame.subtype) ?? 'end_turn';
    const usage = this.#latestTurnUsage ?? extractClaudeTurnUsage(frame);
    this.#latestTurnUsage = undefined;
    this.#state = 'idle';
    this.#activeTurnId = undefined;
    this.#emit({ turnId, kind: 'turn_completed', stopReason, ...(usage ? { usage } : {}) });
    const resolve = this.#turnResolve;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    resolve?.();
  }

  #handleTransportClose(info: ClaudeTransportCloseInfo): void {
    if (this.#state === 'closed' || this.#closePromise) return;
    if (this.#state === 'running' && this.#activeTurnId) {
      const suffix = info.stderrTail ? ` | stderr: ${info.stderrTail.trim()}` : '';
      const message = info.error?.message ?? `Claude Code process exited unexpectedly (code=${info.code}, signal=${info.signal})${suffix}`;
      this.#pendingPromptCount = 0;
      this.#failActiveTurn(this.#activeTurnId, 'PROCESS_EXITED', message);
      return;
    }
    if (info.error || (info.code !== null && info.code !== 0)) {
      this.#state = 'errored';
      this.#updatedAt = new Date().toISOString();
    }
  }

  #failActiveTurn(turnId: string, code: string, message: string): void {
    this.#state = 'errored';
    this.#activeTurnId = undefined;
    this.#emit({ turnId, kind: 'turn_error', code, message });
    const reject = this.#turnReject;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    reject?.(new Error(message));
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
