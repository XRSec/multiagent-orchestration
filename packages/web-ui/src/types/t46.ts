/**
 * Purpose: Track T46 shared contracts for interleaved turn trajectory segments and group coalesced wakes.
 * Context: Mirrors @multiagent/daemon-server turn-segments and group-wake-coalescer wire DTOs cleanly.
 * Exports/Usage: Re-exported by ./index.ts; import types, isTrueMultiMemberGroupChat, and extractTrajectorySegments.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export type TurnTrajectorySegment =
  | { kind: 'thinking'; text: string; startedAt: string; updatedAt: string }
  | { kind: 'tools'; callIds: string[]; startedAt: string; updatedAt: string }
  | { kind: 'text'; text: string; startedAt: string; updatedAt: string };

export interface GroupWakeRecord {
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  latestUserMessageId: string;
  pendingMessageIds?: readonly string[];
  count: number;
  latestContentPreview: string;
  updatedAt: string;
}

export interface GroupWakeUpdatedPayload {
  type: 'group_wake_updated';
  conversationId: string;
  threadId: string | null;
  wakes: GroupWakeRecord[];
}

export interface GroupWakeListResponse {
  wakes: GroupWakeRecord[];
}

export interface CancelGroupWakeResult {
  cancelled: boolean;
  wakes?: GroupWakeRecord[];
}

export interface SteerGroupWakeResult {
  promoted: boolean;
  result: unknown;
  wakes: GroupWakeRecord[];
}

export function isTrueMultiMemberGroupChat(
  conversation: { kind: string; dedicatedPartnerId?: string | null; members: readonly unknown[] } | null | undefined,
): boolean {
  if (!conversation) return false;
  return (
    conversation.kind === 'group' &&
    !conversation.dedicatedPartnerId?.trim() &&
    conversation.members.length > 1
  );
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeTextSegment(
  kind: 'thinking' | 'text',
  rec: Record<string, unknown>,
  startedAt: string,
  updatedAt: string,
): TurnTrajectorySegment | null {
  if (typeof rec.text !== 'string') return null;
  return { kind, text: rec.text, startedAt, updatedAt };
}

function normalizeToolsSegment(
  rec: Record<string, unknown>,
  startedAt: string,
  updatedAt: string,
): TurnTrajectorySegment | null {
  if (!Array.isArray(rec.callIds)) return null;
  const callIds: string[] = [];
  for (const id of rec.callIds) {
    if (typeof id === 'string' && id.length > 0 && !callIds.includes(id)) {
      callIds.push(id);
    }
  }
  return callIds.length > 0 ? { kind: 'tools', callIds, startedAt, updatedAt } : null;
}

function normalizeSegmentItem(raw: unknown): TurnTrajectorySegment | null {
  const rec = asPlainRecord(raw);
  if (!rec) return null;
  const startedAt = typeof rec.startedAt === 'string' ? rec.startedAt : '';
  const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.length > 0 ? rec.updatedAt : startedAt;
  if (rec.kind === 'thinking' || rec.kind === 'text') {
    return normalizeTextSegment(rec.kind, rec, startedAt, updatedAt);
  }
  if (rec.kind === 'tools') {
    return normalizeToolsSegment(rec, startedAt, updatedAt);
  }
  return null;
}

function resolveRawSegmentList(trajectory: unknown): unknown[] | null {
  if (Array.isArray(trajectory)) return trajectory;
  const rec = asPlainRecord(trajectory);
  if (!rec) return null;
  if (Array.isArray(rec.segments)) return rec.segments;
  const nested = asPlainRecord(rec.trajectory);
  return nested && Array.isArray(nested.segments) ? nested.segments : null;
}

export function extractTrajectorySegments(trajectory: unknown): readonly TurnTrajectorySegment[] {
  const rawList = resolveRawSegmentList(trajectory);
  if (!rawList) return [];
  const out: TurnTrajectorySegment[] = [];
  for (const item of rawList) {
    const normalized = normalizeSegmentItem(item);
    if (normalized) out.push(normalized);
  }
  return out;
}
