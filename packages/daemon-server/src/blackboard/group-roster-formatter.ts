/**
 * Purpose: Formats dynamic <group_roster> XML prompt blocks for multi-member group conversations and gates injection by SHA-256 fingerprint.
 * Context: Provides lead/specialist visibility into partner capabilities, subagents, and live DispatchJobRecord execution status without repeating unchanged blocks on delta turns.
 * Exports/Usage: Export GroupRosterMemberInfo, FormatGroupRosterInput, FormattedGroupRoster, formatGroupRoster, resolveGatedRosterBlock, and selectRosterBlockForTurn.
 * Prerequisites: Node >= 22.18.0 (node:crypto, erasableSyntaxOnly TS), ../contracts.ts, and ../contracts-dispatch.ts.
 */
import crypto from 'node:crypto';
import type { ConversationKind, MemberRole } from '../contracts.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';

const MAX_ROSTER_DESC_CHARS = 100;

export interface GroupRosterMemberInfo {
  readonly partnerId: string;
  readonly role?: MemberRole;
  readonly name?: string;
  readonly description?: string;
  readonly skills?: readonly string[];
  readonly mcpServers?: readonly string[];
  readonly delegatesTo?: readonly string[];
}

export interface GroupRosterActiveTurn {
  readonly partnerId: string;
  readonly status: string;
  readonly turnId?: string;
}

export interface FormatGroupRosterInput {
  readonly conversationKind?: ConversationKind;
  readonly members: readonly GroupRosterMemberInfo[];
  readonly jobs?: readonly DispatchJobRecord[];
  readonly activeTurns?: readonly GroupRosterActiveTurn[];
}

export interface FormattedGroupRoster {
  readonly block: string;
  readonly fingerprint: string;
}

export interface ResolveGatedRosterBlockInput {
  readonly fingerprints: Map<string, string>;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly mode: 'delta' | 'snapshot';
  readonly formatted: FormattedGroupRoster | null | undefined;
}

function sanitizeInlineText(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
}

function clipDescription(raw: string | undefined): string {
  const clean = sanitizeInlineText(raw);
  if (clean.length <= MAX_ROSTER_DESC_CHARS) return clean;
  return `${clean.slice(0, MAX_ROSTER_DESC_CHARS - 3).trimEnd()}...`;
}

function formatListField(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return '';
  return items.map((item) => item.trim()).filter(Boolean).join(',');
}

function formatRunningJobStatus(job: DispatchJobRecord): string {
  if (job.mode !== 'read_only' && job.writePaths.length > 0) {
    return `running(${job.id}, writePaths=[${job.writePaths.join(',')}])`;
  }
  return `running(${job.id})`;
}

function computeMemberStatus(
  partnerId: string,
  jobs: readonly DispatchJobRecord[],
  activeTurns: readonly GroupRosterActiveTurn[],
): string {
  const memberJobs = jobs.filter((job) => job.targetPartnerId === partnerId);
  const runningJob =
    memberJobs.find((job) => job.status === 'running') ??
    memberJobs.find((job) => job.status === 'waiting_lead_answer');
  const queuedCount = memberJobs.filter(
    (job) => job.status === 'queued' || job.status === 'blocked_by_conflict',
  ).length;
  const hasDirectTurn =
    !runningJob && activeTurns.some((turn) => turn.partnerId === partnerId && turn.status === 'running');
  const parts: string[] = [];
  if (runningJob) parts.push(formatRunningJobStatus(runningJob));
  else if (hasDirectTurn) parts.push('replying');
  if (queuedCount > 0) parts.push(`queued(${queuedCount})`);
  return parts.length > 0 ? parts.join(' ') : 'idle';
}

function formatMemberLine(
  member: GroupRosterMemberInfo,
  jobs: readonly DispatchJobRecord[],
  activeTurns: readonly GroupRosterActiveTurn[],
): string {
  const role = member.role ?? 'specialist';
  const name = sanitizeInlineText(member.name) || member.partnerId;
  const desc = clipDescription(member.description);
  const skills = formatListField(member.skills);
  const mcp = formatListField(member.mcpServers);
  const subagents = formatListField(member.delegatesTo);
  const status = computeMemberStatus(member.partnerId, jobs, activeTurns);
  return `- ${member.partnerId} (${role}) name="${name}" desc="${desc}" skills=[${skills}] mcp=[${mcp}] subagents=[${subagents}] status=${status}`;
}

export function formatGroupRoster(input: FormatGroupRosterInput): FormattedGroupRoster | null {
  if (input.conversationKind !== undefined && input.conversationKind !== 'group') {
    return null;
  }
  if (input.members.length <= 1) {
    return null;
  }
  const jobs = input.jobs ?? [];
  const activeTurns = input.activeTurns ?? [];
  const lines = [
    '<group_roster>',
    ...input.members.map((member) => formatMemberLine(member, jobs, activeTurns)),
    '</group_roster>',
  ];
  const block = lines.join('\n');
  const fingerprint = crypto.createHash('sha256').update(block).digest('hex');
  return { block, fingerprint };
}

export function resolveGatedRosterBlock(input: ResolveGatedRosterBlockInput): string | undefined {
  const key = `${input.conversationId}::${input.partnerId}`;
  if (!input.formatted) {
    input.fingerprints.delete(key);
    return undefined;
  }
  const prev = input.fingerprints.get(key);
  if (input.mode !== 'snapshot' && prev === input.formatted.fingerprint) {
    return undefined;
  }
  input.fingerprints.set(key, input.formatted.fingerprint);
  return input.formatted.block;
}

export const selectRosterBlockForTurn = resolveGatedRosterBlock;
