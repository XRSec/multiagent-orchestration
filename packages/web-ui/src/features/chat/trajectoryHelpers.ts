/**
 * Purpose: Pure historical trajectory parsing, duration formatting, stream filtering, and permission matching helpers.
 * Context: Split from trajectoryModel.ts to keep every module compact (<= 300 lines) while preserving barrel exports.
 * Exports/Usage: Re-exported by ./trajectoryModel.ts; consumed by ThinkingFold, MessageTrajectory, and tests.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  extractHistoricalTrajectory,
  normalizeHistoricalToolCall,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type HistoricalTrajectoryData,
  type MessageTrajectoryMeta,
  type NormalizedToolCall,
  type PermissionTicketRecord,
} from '../../types/index.ts';

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0.0s';
  const elapsedSec = durationMs / 1000;
  if (elapsedSec < 60) return `${elapsedSec.toFixed(1)}s`;
  return `${Math.floor(elapsedSec / 60)}m ${Math.floor(elapsedSec % 60)}s`;
}

const TRAJECTORY_UNAVAILABLE_KEY_MAP: Record<string, string> = {
  raw_session_not_found: 'chat:trajectory.rawSessionNotFound',
  no_trajectory_ref: 'chat:trajectory.noTrajectoryRef',
  parse_error: 'chat:trajectory.parseError',
  read_failed: 'chat:trajectory.parseError',
};

export function formatTrajectoryUnavailableReason(reason?: string | null): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmed) return i18n.t('chat:trajectory.unavailableDefault');
  const key = TRAJECTORY_UNAVAILABLE_KEY_MAP[trimmed];
  if (key === 'chat:trajectory.rawSessionNotFound') return i18n.t('chat:trajectory.rawSessionNotFound');
  if (key === 'chat:trajectory.noTrajectoryRef') return i18n.t('chat:trajectory.noTrajectoryRef');
  if (key === 'chat:trajectory.parseError') return i18n.t('chat:trajectory.parseError');
  return /^[a-z0-9_]+$/.test(trimmed) ? i18n.t('chat:trajectory.unavailableGeneric') : trimmed;
}

export function formatThoughtDuration(startedAt: string, updatedAt: string, nowMs?: number): string {
  const startMs = Date.parse(startedAt);
  const endMs = nowMs !== undefined ? nowMs : Date.parse(updatedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '0.0s';
  return formatDurationMs(Math.max(0, endMs - startMs));
}

export function formatWorkedSummaryLabel(durationMs?: number, startedAt?: string, updatedAt?: string): string {
  if (durationMs !== undefined && Number.isFinite(durationMs)) {
    return durationMs > 0 ? `Worked for ${formatDurationMs(durationMs)}` : 'Worked';
  }
  if (startedAt && updatedAt) {
    const startMs = Date.parse(startedAt);
    const endMs = Date.parse(updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return `Worked for ${formatDurationMs(endMs - startMs)}`;
    }
  }
  return 'Worked';
}

function isEmptyStructuredOutput(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.every(isEmptyStructuredOutput);
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).every(isEmptyStructuredOutput);
  return false;
}

function isEmptyJsonContainerString(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const isObj = trimmed.startsWith('{') && trimmed.endsWith('}');
  const isArr = trimmed.startsWith('[') && trimmed.endsWith(']');
  if (!isObj && !isArr) return false;
  try {
    return isEmptyStructuredOutput(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

function isEmptyTextBlock(item: unknown): boolean {
  return (
    item !== null &&
    typeof item === 'object' &&
    'text' in item &&
    typeof (item as { text?: unknown }).text === 'string' &&
    (item as { text: string }).text.trim().length === 0
  );
}

function extractArrayOutputText(items: readonly unknown[]): string {
  const parts = items
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && 'text' in item && typeof (item as { text?: unknown }).text === 'string') {
        return (item as { text: string }).text;
      }
      return '';
    })
    .filter(Boolean);
  if (parts.length > 0) return parts.join('\n');
  if (isEmptyStructuredOutput(items) || items.every(isEmptyTextBlock)) return '';
  return JSON.stringify(items, null, 2);
}

function extractObjectOutputText(rec: Record<string, unknown>): string {
  if (isEmptyStructuredOutput(rec)) return '';
  const direct =
    (typeof rec.output === 'string' && rec.output) ||
    (typeof rec.stdout === 'string' && rec.stdout) ||
    (typeof rec.result === 'string' && rec.result) ||
    (typeof rec.content === 'string' && rec.content) ||
    '';
  const stderr = typeof rec.stderr === 'string' && rec.stderr.trim() ? rec.stderr.trim() : '';
  if (direct || stderr) return [direct.trimEnd(), stderr].filter(Boolean).join('\n');
  return JSON.stringify(rec, null, 2);
}

function unwrapStructuredOutputText(output: unknown): string {
  if (typeof output === 'string') return isEmptyJsonContainerString(output) ? '' : output;
  if (Array.isArray(output)) return extractArrayOutputText(output);
  if (output && typeof output === 'object') return extractObjectOutputText(output as Record<string, unknown>);
  return JSON.stringify(output, null, 2);
}

export function formatToolOutputPreview(output: unknown, maxLen = 400): string {
  if (output === undefined || output === null) return '';
  const raw = unwrapStructuredOutputText(output).trim();
  if (!raw) return '';
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`;
}

function extractRawTrajectoryParts(metaRec: Record<string, unknown>): {
  rec: Record<string, unknown> | null;
  rawCalls: unknown[] | null;
  thinking: string | undefined;
} {
  const rawTraj = metaRec.trajectory;
  const rec =
    rawTraj && typeof rawTraj === 'object' && !Array.isArray(rawTraj) ? (rawTraj as Record<string, unknown>) : null;
  const rawCalls = Array.isArray(rec?.toolCalls)
    ? rec.toolCalls
    : Array.isArray(rec?.steps)
      ? rec.steps
      : Array.isArray(metaRec.toolCalls)
        ? metaRec.toolCalls
        : Array.isArray(metaRec.steps)
          ? metaRec.steps
          : null;
  const thinking =
    typeof rec?.thinking === 'string'
      ? rec.thinking
      : typeof rec?.reasoning === 'string'
        ? rec.reasoning
        : typeof metaRec.thinking === 'string'
          ? metaRec.thinking
          : undefined;
  return { rec, rawCalls, thinking };
}

export function parseMessageTrajectoryMeta(meta: unknown): MessageTrajectoryMeta | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const metaRec = meta as Record<string, unknown>;
  if (metaRec.trajectory === null) return null;
  const { rec, rawCalls, thinking } = extractRawTrajectoryParts(metaRec);
  if (!rec && !rawCalls && thinking === undefined) return null;

  const toolCalls = (rawCalls ?? [])
    .map((item, idx) => normalizeHistoricalToolCall(item, idx))
    .filter((item): item is NormalizedToolCall => item !== null);
  const durationVal = rec?.durationMs ?? metaRec.durationMs;
  const modelVal = rec?.model ?? metaRec.model;
  const agentVal = rec?.agentName ?? rec?.agentSlug ?? metaRec.agentSlug ?? metaRec.detectedAgent;

  return {
    ...(thinking !== undefined ? { thinking } : {}),
    ...(typeof durationVal === 'number' && Number.isFinite(durationVal) && durationVal >= 0 ? { durationMs: durationVal } : {}),
    ...(typeof rec?.startedAt === 'string' && rec.startedAt.trim() ? { startedAt: rec.startedAt } : {}),
    ...(typeof rec?.completedAt === 'string' && rec.completedAt.trim() ? { completedAt: rec.completedAt } : {}),
    ...(typeof modelVal === 'string' && modelVal.trim() ? { model: modelVal.trim() } : {}),
    ...(typeof agentVal === 'string' || agentVal === null ? { agentName: agentVal } : {}),
    ...(typeof rec?.stepCount === 'number' && Number.isFinite(rec.stepCount) ? { stepCount: rec.stepCount } : {}),
    toolCalls,
  };
}

export function hasTrajectoryContent(trajectory: MessageTrajectoryMeta | HistoricalTrajectoryData | null): boolean {
  if (!trajectory) return false;
  return Boolean((typeof trajectory.thinking === 'string' && trajectory.thinking.trim().length > 0) || trajectory.toolCalls.length > 0);
}

export function resolveTrajectoryDurationMs(
  trajectory: MessageTrajectoryMeta | HistoricalTrajectoryData,
): number | undefined {
  if (trajectory.durationMs !== undefined && Number.isFinite(trajectory.durationMs) && trajectory.durationMs >= 0) {
    return trajectory.durationMs;
  }
  if (trajectory.startedAt && trajectory.completedAt) {
    const startMs = Date.parse(trajectory.startedAt);
    const endMs = Date.parse(trajectory.completedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) return endMs - startMs;
  }
  return undefined;
}

export function isSuppressedPartnerMessage(message: ChatMessageRecord): boolean {
  if (message.senderKind !== 'partner') return false;
  const historical = extractHistoricalTrajectory(message);
  const trimmed = message.content.trim();
  if (trimmed === 'NO_REPLY') return historical === null || historical.toolCalls.length === 0;
  if (trimmed.length > 0) return false;
  return historical === null;
}

export function computeUnreadDividerMessageId(
  messages: readonly ChatMessageRecord[],
  lastReadSeq: number,
  threadId: string | null,
): string | null {
  if (threadId !== null || lastReadSeq <= 0) return null;
  if (!messages.some((m) => m.streamSeq <= lastReadSeq)) return null;
  const firstUnread = messages.find((m) => m.streamSeq > lastReadSeq);
  return firstUnread ? firstUnread.id : null;
}

function findMatchingCallId(turn: ActivePartnerTurn, ticket: PermissionTicketRecord): string | null {
  const ordered = turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c));
  const pendingMatch = [...ordered].reverse().find(
    (c) =>
      (c.status === 'pending' || c.status === 'running') &&
      (c.toolName === ticket.toolName || c.canonicalName === ticket.toolName),
  );
  if (pendingMatch) return pendingMatch.toolCallId;
  const activeFallback = [...ordered].reverse().find((c) => c.status === 'pending' || c.status === 'running');
  return activeFallback ? activeFallback.toolCallId : null;
}

export function matchPermissionsToTurn(
  turn: ActivePartnerTurn,
  tickets: readonly PermissionTicketRecord[],
): {
  byCallId: Record<string, PermissionTicketRecord[]>;
  unmatched: PermissionTicketRecord[];
} {
  const byCallId: Record<string, PermissionTicketRecord[]> = {};
  const unmatched: PermissionTicketRecord[] = [];
  for (const ticket of tickets) {
    if (ticket.status !== 'pending') continue;
    if (ticket.daemonSessionId !== turn.daemonSessionId && ticket.partnerId !== turn.partnerId) continue;
    const matchedCallId = findMatchingCallId(turn, ticket);
    if (matchedCallId) byCallId[matchedCallId] = [...(byCallId[matchedCallId] ?? []), ticket];
    else unmatched.push(ticket);
  }
  return { byCallId, unmatched };
}
