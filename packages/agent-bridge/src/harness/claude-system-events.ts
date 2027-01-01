/**
 * Purpose: Stateful tracker and notice extractor for Claude Code system/* and fast_mode wire frames.
 * Context: Handles model_refusal_fallback, model_restriction, api_retry, compact_boundary, task_notification, and fast_mode downgrades.
 * Exports/Usage: Export ClaudeSystemFrameTracker, ClaudeBackgroundTaskRecord, and ClaudeSystemNotice.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */
import { extractStartupFailureReason, redactClaudeErrorText } from './claude-error-and-rate-limit.ts';

export interface ClaudeBackgroundTaskRecord {
  readonly taskId: string;
  readonly status: string;
  readonly summary?: string;
  readonly outputFile?: string;
}

export interface ClaudeSystemNotice {
  readonly subtype: string;
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isFastModeDisabledState(state?: string, disabledReason?: string): boolean {
  if (disabledReason) return true;
  if (!state) return false;
  const lower = state.toLowerCase();
  return lower === 'cooldown' || lower === 'disabled' || lower === 'off' || lower === 'unavailable' || lower === 'standard';
}

export class ClaudeSystemFrameTracker {
  #compacting = false;
  #fastModeActive = false;
  #fastModeDowngradeNotified = false;
  readonly #seenCompactBoundaries = new Set<string>();
  readonly #backgroundTasks = new Map<string, ClaudeBackgroundTaskRecord>();

  constructor(fastModeEnabled = false) {
    this.#fastModeActive = fastModeEnabled;
  }

  get isCompacting(): boolean { return this.#compacting; }
  get fastModeDowngradeNotified(): boolean { return this.#fastModeDowngradeNotified; }
  getBackgroundTask(taskId: string): ClaudeBackgroundTaskRecord | undefined { return this.#backgroundTasks.get(taskId); }
  listBackgroundTasks(): readonly ClaudeBackgroundTaskRecord[] { return [...this.#backgroundTasks.values()]; }

  setFastModeRequested(enabled: boolean): void {
    this.#fastModeActive = enabled;
    if (enabled) this.#fastModeDowngradeNotified = false;
  }

  checkFastModeState(frame: Record<string, unknown>): ClaudeSystemNotice | undefined {
    const fastState = readString(frame.fast_mode_state ?? frame.fastModeState);
    const reason = readString(frame.fast_mode_disabled_reason ?? frame.fastModeDisabledReason);
    if (!fastState && !reason) return undefined;
    if (fastState && (fastState.toLowerCase() === 'on' || fastState.toLowerCase() === 'active' || fastState.toLowerCase() === 'enabled')) {
      this.#fastModeDowngradeNotified = false;
      return undefined;
    }
    if (!isFastModeDisabledState(fastState, reason)) return undefined;
    if (!this.#fastModeActive && !reason) return undefined;
    if (this.#fastModeDowngradeNotified) return undefined;
    this.#fastModeDowngradeNotified = true;
    const detail = reason ?? fastState ?? 'disabled';
    return {
      subtype: 'fast_mode_downgrade',
      message: `Fast mode fell back to standard speed (${redactClaudeErrorText(detail)}).`,
      metadata: { ...(fastState ? { fastModeState: fastState } : {}), ...(reason ? { reason } : {}) },
    };
  }

  handleSystemFrame(frame: Record<string, unknown>): ClaudeSystemNotice[] {
    const notices: ClaudeSystemNotice[] = [];
    const subtype = readString(frame.subtype) ?? '';
    if (subtype === 'init') {
      const startupReason = extractStartupFailureReason(frame);
      if (startupReason) {
        const rawMsg = readString(frame.message ?? frame.error) ?? startupReason;
        notices.push({
          subtype: 'startup_failure',
          message: redactClaudeErrorText(rawMsg),
          metadata: { reason: startupReason },
        });
      }
    } else if (subtype === 'status') {
      if (readString(frame.status) === 'compacting') this.#compacting = true;
    } else if (subtype === 'model_refusal_fallback' || subtype === 'model_restriction') {
      notices.push(this.#buildModelPolicyNotice(subtype, frame));
    } else if (subtype === 'api_retry') {
      notices.push(this.#buildApiRetryNotice(frame));
    } else if (subtype === 'compact_boundary') {
      const boundaryNotice = this.#handleCompactBoundary(frame);
      if (boundaryNotice) notices.push(boundaryNotice);
    } else if (subtype === 'task_notification') {
      notices.push(this.#handleTaskNotification(frame));
    }
    const fastNotice = this.checkFastModeState(frame);
    if (fastNotice) notices.push(fastNotice);
    return notices;
  }

  #buildModelPolicyNotice(subtype: 'model_refusal_fallback' | 'model_restriction', frame: Record<string, unknown>): ClaudeSystemNotice {
    const requestedModel = readString(frame.requested_model ?? frame.requestedModel ?? frame.model);
    const fallbackModel = readString(frame.fallback_model ?? frame.fallbackModel ?? frame.replacement_model);
    const reason = readString(frame.reason ?? frame.restriction ?? frame.message ?? frame.detail);
    const fallbackPart = fallbackModel ? ` (fallback: ${fallbackModel})` : '';
    const message = reason
      ? redactClaudeErrorText(`${reason}${fallbackPart}`)
      : subtype === 'model_refusal_fallback'
        ? `Model refusal fallback${requestedModel ? ` from ${requestedModel}` : ''}${fallbackPart}`
        : `Model restriction${requestedModel ? ` for ${requestedModel}` : ''}`;
    return {
      subtype,
      message,
      metadata: {
        ...(requestedModel ? { requestedModel } : {}),
        ...(fallbackModel ? { fallbackModel } : {}),
        ...(reason ? { reason } : {}),
      },
    };
  }

  #buildApiRetryNotice(frame: Record<string, unknown>): ClaudeSystemNotice {
    const attempt = readNum(frame.attempt ?? frame.retry_attempt);
    const maxRetries = readNum(frame.max_retries ?? frame.maxRetries);
    const delayMs = readNum(frame.retry_delay_ms ?? frame.delay_ms ?? frame.retryDelayMs);
    const errorStatus = readNum(frame.error_status ?? frame.status);
    const detail = readString(frame.error ?? frame.message);
    const countPart = attempt !== undefined ? (maxRetries !== undefined ? ` ${attempt}/${maxRetries}` : ` #${attempt}`) : '';
    const statusPart = errorStatus !== undefined ? ` (HTTP ${errorStatus})` : '';
    const delayPart = delayMs !== undefined ? ` in ${Math.round(delayMs)}ms` : '';
    const message = `API retry${countPart}${statusPart}${delayPart}${detail ? `: ${redactClaudeErrorText(detail)}` : ''}`;
    return {
      subtype: 'api_retry',
      message,
      metadata: {
        ...(attempt !== undefined ? { attempt } : {}),
        ...(maxRetries !== undefined ? { maxRetries } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(errorStatus !== undefined ? { errorStatus } : {}),
      },
    };
  }

  #handleCompactBoundary(frame: Record<string, unknown>): ClaudeSystemNotice | undefined {
    this.#compacting = false;
    const meta = asRecord(frame.compact_metadata ?? frame.compactMetadata);
    const trigger = readString(meta?.trigger ?? frame.trigger);
    const preTokens = readNum(meta?.pre_tokens ?? meta?.preTokens);
    const uuid = readString(frame.uuid);
    const dedupeKey = uuid ?? `${trigger ?? 'auto'}:${preTokens ?? ''}:${readString(frame.session_id) ?? ''}`;
    if (this.#seenCompactBoundaries.has(dedupeKey)) return undefined;
    this.#seenCompactBoundaries.add(dedupeKey);
    if (this.#seenCompactBoundaries.size > 128) {
      const oldest = this.#seenCompactBoundaries.values().next().value;
      if (oldest) this.#seenCompactBoundaries.delete(oldest);
    }
    return {
      subtype: 'compact_boundary',
      message: `Context compacted${trigger ? ` (${trigger})` : ''}.`,
      metadata: { ...(trigger ? { trigger } : {}), ...(preTokens !== undefined ? { preTokens } : {}), ...(uuid ? { uuid } : {}) },
    };
  }

  #handleTaskNotification(frame: Record<string, unknown>): ClaudeSystemNotice {
    const taskId = readString(frame.task_id ?? frame.taskId) ?? `task-${this.#backgroundTasks.size + 1}`;
    const status = readString(frame.status) ?? 'completed';
    const summary = readString(frame.summary ?? frame.message);
    const outputFile = readString(frame.output_file ?? frame.outputFile);
    const record: ClaudeBackgroundTaskRecord = {
      taskId,
      status,
      ...(summary ? { summary: redactClaudeErrorText(summary) } : {}),
      ...(outputFile ? { outputFile } : {}),
    };
    this.#backgroundTasks.set(taskId, record);
    return {
      subtype: 'task_notification',
      message: summary ? redactClaudeErrorText(summary) : `Background task ${taskId} ${status}.`,
      metadata: { taskId, status, ...(outputFile ? { outputFile } : {}) },
    };
  }
}
