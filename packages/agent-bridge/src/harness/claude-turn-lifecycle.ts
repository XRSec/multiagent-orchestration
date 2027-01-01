/** Purpose: Identify root Claude output and share turn timing and control envelopes.
 * Context: The CLI may wake after a completed prompt to deliver an asynchronous notification.
 * Usage: Used by ClaudeSessionHandle and ClaudeCodeHarnessAdapter. */
import type { EffortLevel, HarnessLaunchCommand, PartnerRuntimeSnapshot, PermissionPolicy, PreparedMcpGatewaySession, SessionRuntimeConfigPatch, UserQuestionPolicy } from '../contracts.ts';
import { randomUUID } from 'node:crypto';
import { mapPermissionModeToClaudeWire, type ClaudeStreamTransport } from './claude-code-stdio-transport.ts';
import { asRecord, buildClaudeFlagSettingsPatch, readString } from './claude-session-helpers.ts';
import { messageBlocks } from './claude-frame-fields.ts';
import { TurnStallWatchdog, createTurnStallTimeoutError, type TurnStallClock } from './turn-stall-watchdog.ts';

import type { SessionEventReplayLog } from '../daemon/session-supervisor.ts';
import type { McpToolResultBucket } from '../gateway/index.ts';
import type { SteerPreSendPrepHook } from './steer-input-boundary.ts';

export interface ClaudeSessionInit extends ClaudeStallOptions {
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
  userQuestionPolicy?: UserQuestionPolicy;
  ultracode: boolean;
  fastMode?: boolean;
  effortLevel?: EffortLevel;
  releaseOnNetworkChange?: boolean;
  getNetworkFingerprint?: () => string;
  launchCommand?: HarnessLaunchCommand;
  prepareSteer?: SteerPreSendPrepHook;
}

export interface ClaudeStallOptions {
  turnStallMs?: number;
  turnStallSliceMs?: number;
  turnStallSuspendGapMs?: number;
  turnStallClock?: TurnStallClock;
}

export function createClaudeWatchdog(options: ClaudeStallOptions, hasPendingPermissions: () => boolean, fail: (message: string) => void) {
  return new TurnStallWatchdog({
    timeoutMs: options.turnStallMs, sliceMs: options.turnStallSliceMs,
    suspendGapMs: options.turnStallSuspendGapMs, clock: options.turnStallClock, hasPendingPermissions,
    onStallTimeout: (diagnostics) => fail(createTurnStallTimeoutError(diagnostics).message),
  });
}

function startsStream(event?: Record<string, unknown>): boolean {
  if (event?.type === 'message_start') return true;
  if (event?.type === 'content_block_start') return Boolean(asRecord(event.content_block)?.type);
  if (event?.type !== 'content_block_delta') return false;
  const delta = asRecord(event.delta);
  if (delta?.type === 'text_delta') return Boolean(readString(delta.text));
  return delta?.type === 'thinking_delta' && Boolean(readString(delta.thinking));
}

const activityFrames = new Set(['system', 'stream_event', 'assistant', 'user', 'control_request', 'control_response', 'tool_progress', 'tool_use_summary', 'rate_limit_event']);
export function isClaudeActivity(frame: Record<string, unknown>) {
  return typeof frame.type === 'string' && activityFrames.has(frame.type);
}

export function isSessionControlFrame(frame: Record<string, unknown>) {
  return frame.type === 'system' || frame.type === 'control_request' || frame.type === 'rate_limit_event';
}

const WIRE_TURN_ID_FRAME_TYPES = new Set(['stream_event', 'assistant', 'user']);

export function readFrameTurnId(frame: Record<string, unknown>): string | undefined {
  return readString(frame.turn_id) ?? readString(frame.turnId);
}

function isWireTurnIdFrame(frame: Record<string, unknown>): boolean {
  return !readString(frame.parent_tool_use_id) && typeof frame.type === 'string' && WIRE_TURN_ID_FRAME_TYPES.has(frame.type);
}

export function captureWireTurnId(
  current: string | undefined,
  frame: Record<string, unknown>,
  activeId: string | undefined,
  isRetired: (id: string) => boolean,
): string | undefined {
  if (current || !activeId || !isWireTurnIdFrame(frame)) return current;
  const id = readFrameTurnId(frame);
  return id && (id === activeId || !isRetired(id)) ? id : undefined;
}

export function isSpontaneousOutput(frame: Record<string, unknown>) {
  if (readString(frame.parent_tool_use_id)) return false;
  if (frame.type === 'stream_event') return startsStream(asRecord(frame.event));
  if (frame.type === 'assistant') return messageBlocks(frame).some(block => Boolean(asRecord(block)?.type));
  return frame.type === 'control_request' && asRecord(frame.request)?.subtype === 'can_use_tool';
}

export async function sendClaudeSettings(
  transport: ClaudeStreamTransport,
  ultracode: boolean,
  patch: SessionRuntimeConfigPatch,
  fastMode = false,
) {
  const flagSettings = buildClaudeFlagSettingsPatch({ nextUltracode: ultracode, nextFastMode: fastMode, patch });
  if (flagSettings) {
    await transport.send({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'apply_flag_settings', settings: flagSettings },
    });
  }
  if (patch.model !== undefined && patch.model.trim()) {
    await transport.send({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'set_model', model: patch.model.trim() },
    });
  }
  if (patch.permissionMode !== undefined) {
    await transport.send({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'set_permission_mode', mode: mapPermissionModeToClaudeWire(patch.permissionMode) },
    });
  }
}
