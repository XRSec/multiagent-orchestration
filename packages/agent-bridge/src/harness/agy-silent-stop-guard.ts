/**
 * Purpose: Per-turn silent-stop detection and single-retry continuation guard for AGY ACP turns.
 * Context: Detects whitespace-only or thinking-only end_turn completions, triggers at most 1 retry, and surfaces AGY_SILENT_EMPTY_STOP.
 * Exports/Usage: Export AgySilentStopState, createSilentStopState, isNormalStopReason, shouldAttemptSilentStopRetry, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ./agy-session-helpers.ts.
 */
import type { DistributiveEventPayload } from './agy-session-helpers.ts';

export const AGY_SILENT_STOP_CONTINUATION_PROMPT =
  'Continue and provide your final response directly.';
export const AGY_SILENT_EMPTY_STOP_CODE = 'AGY_SILENT_EMPTY_STOP';

export interface AgySilentStopState {
  hasNonWhitespaceText: boolean;
  hasToolCall: boolean;
  hasThinking: boolean;
  rawText: string;
  retryCount: number;
  cancelled: boolean;
}

export function createSilentStopState(): AgySilentStopState {
  return {
    hasNonWhitespaceText: false,
    hasToolCall: false,
    hasThinking: false,
    rawText: '',
    retryCount: 0,
    cancelled: false,
  };
}

export function recordSilentStopPayload(
  state: AgySilentStopState,
  payload: DistributiveEventPayload,
): void {
  if (payload.kind === 'text_delta') {
    state.rawText += payload.delta;
    if (payload.delta.trim().length > 0) {
      state.hasNonWhitespaceText = true;
    }
    return;
  }
  if (payload.kind === 'thinking_delta') {
    if (payload.delta.length > 0) {
      state.hasThinking = true;
    }
    return;
  }
  if (payload.kind === 'tool_call' || payload.kind === 'tool_call_update') {
    state.hasToolCall = true;
  }
}

export function isNormalStopReason(stopReason: string | undefined): boolean {
  const normalized = (stopReason ?? '').trim().toLowerCase();
  return normalized === '' || normalized === 'end_turn' || normalized === 'stop';
}

export function shouldAttemptSilentStopRetry(
  state: AgySilentStopState,
  stopReason?: string,
): boolean {
  return (
    !state.cancelled &&
    state.retryCount === 0 &&
    isNormalStopReason(stopReason) &&
    !state.hasNonWhitespaceText &&
    !state.hasToolCall
  );
}

export function shouldFailSilentEmptyStop(
  state: AgySilentStopState,
  stopReason?: string,
): boolean {
  return (
    !state.cancelled &&
    state.retryCount > 0 &&
    isNormalStopReason(stopReason) &&
    !state.hasNonWhitespaceText &&
    !state.hasToolCall
  );
}

export function createSilentEmptyStopError(state: AgySilentStopState): Error & { code: string } {
  const detail = state.hasThinking
    ? 'after thinking-only output'
    : state.rawText.length > 0
      ? 'after whitespace-only output'
      : 'with empty output';
  return Object.assign(
    new Error(
      `AGY turn stopped silently ${detail} and produced no text or tool calls after continuation retry.`,
    ),
    { code: AGY_SILENT_EMPTY_STOP_CODE },
  );
}
