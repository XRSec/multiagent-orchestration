/**
 * Purpose: Pure tier-specific collectors (permissions, waiting decisions, turn errors, unread replies) for Attention Inbox.
 * Context: Keeps attentionInboxModel.ts well under 500 lines while keeping each collector <= 50 lines and CC <= 10.
 * Exports/Usage: Export collectPermissionItems, collectWaitingDecisionItems, collectTurnErrorItems, collectUnreadReplyItems, and shared model types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../sidebar/sidebarSelectors.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
  type TaskHandoffRecord,
} from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { getSplitVisibleConversationIds } from '../../store/splitPaneModel.ts';

export type AttentionItemKind = 'pending_permission' | 'waiting_decision' | 'turn_error' | 'unread_reply';
export type AttentionPriority = 1 | 2 | 3 | 4;

export const ATTENTION_PRIORITY: Readonly<Record<AttentionItemKind, AttentionPriority>> = {
  pending_permission: 1,
  waiting_decision: 2,
  turn_error: 3,
  unread_reply: 4,
};

export interface AttentionDispatchJobLike {
  readonly jobId?: string;
  readonly id?: string;
  readonly conversationId?: string;
  readonly threadId?: string | null;
  readonly partnerId?: string;
  readonly title?: string;
  readonly question?: string;
  readonly summary?: string;
  readonly status?: string;
  readonly needsDecision?: boolean;
  readonly updatedAt?: string;
  readonly createdAt?: string;
}

export interface AttentionPendingQuestionLike {
  readonly id?: string;
  readonly questionId?: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId?: string;
  readonly title?: string;
  readonly question?: string;
  readonly summary?: string;
  readonly status?: string;
  readonly resolved?: boolean;
  readonly updatedAt?: string;
  readonly createdAt?: string;
}

export interface AttentionSourceState {
  readonly conversations: readonly ConversationRecord[];
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly activeConversationId: string | null;
  readonly permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  readonly handoffsByConv?: Readonly<Record<string, readonly TaskHandoffRecord[]>>;
  readonly activeTurnsByScope?: Readonly<Record<ScopeKey, Readonly<Record<string, ActivePartnerTurn>>>>;
  readonly messagesByScope?: Readonly<Record<ScopeKey, readonly ChatMessageRecord[]>>;
  readonly lastReadSeqByConv?: Readonly<Record<string, number>>;
  readonly dispatchJobsByConv?: Readonly<Record<string, readonly AttentionDispatchJobLike[]>>;
  readonly pendingQuestions?:
    | readonly AttentionPendingQuestionLike[]
    | Readonly<Record<string, readonly AttentionPendingQuestionLike[]>>;
}

export interface AttentionItem {
  readonly id: string;
  readonly kind: AttentionItemKind;
  readonly priority: AttentionPriority;
  readonly blocking: boolean;
  readonly conversationId: string;
  readonly conversationTitle: string;
  readonly threadId: string | null;
  readonly partnerId?: string;
  readonly partnerName?: string;
  readonly title: string;
  readonly subtitle: string;
  readonly timestamp: string;
  readonly timestampMs: number;
  readonly ticket?: PermissionTicketRecord;
  readonly reauthRequired?: boolean;
  readonly unreadCount?: number;
}

const WAITING_JOB_STATUSES = new Set(['waiting_lead_answer', 'waiting_decision', 'waiting_user']);
const RESOLVED_QUESTION_STATUSES = new Set(['resolved', 'answered', 'cancelled']);

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function pickFirstDefined(...values: Array<string | null | undefined>): string | undefined {
  for (const val of values) if (val !== undefined && val !== null) return val;
  return undefined;
}

export function isEligibleConversation(convId: string, convMap: Map<string, ConversationRecord>): boolean {
  const conv = convMap.get(convId);
  if (!conv) return true;
  return !conv.trashedAt && conv.meta?.hiddenInSidebar !== true;
}

function resolveConvTitle(
  convId: string,
  convMap: Map<string, ConversationRecord>,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const conv = convMap.get(convId);
  if (!conv) return convId;
  const title = conv.title.trim();
  if (title) return title;
  if (conv.dedicatedPartnerId) return getPartnerDisplayName(conv.dedicatedPartnerId, partners);
  return i18n.t('partners:attention.untitledConversation');
}

export function collectPermissionItems(
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const [convId, tickets] of Object.entries(state.permissionsByConv ?? {})) {
    if (!isEligibleConversation(convId, convMap)) continue;
    const convTitle = resolveConvTitle(convId, convMap, state.partners);
    for (const ticket of tickets) {
      if (ticket.status !== 'pending') continue;
      const partnerName = getPartnerDisplayName(ticket.partnerId, state.partners);
      const summary = ticket.summary.trim();
      const useSummary = summary.length > 0 && summary !== ticket.toolName;
      items.push({
        id: `perm:${ticket.requestId}`,
        kind: 'pending_permission',
        priority: ATTENTION_PRIORITY.pending_permission,
        blocking: true,
        conversationId: convId,
        conversationTitle: convTitle,
        threadId: ticket.threadId ?? null,
        partnerId: ticket.partnerId,
        partnerName,
        title: i18n.t('partners:attention.permissionRequestTitle', { partnerName, toolName: ticket.toolName }),
        subtitle: useSummary ? summary : convTitle,
        timestamp: ticket.createdAt,
        timestampMs: parseTimestampMs(ticket.createdAt),
        ticket,
      });
    }
  }
  return items;
}

function buildWaitingDecisionItem(
  raw: { id: string; convId: string; threadId?: string | null; partnerId?: string; title?: string; subtitle?: string; timestamp: string },
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem {
  const convTitle = resolveConvTitle(raw.convId, convMap, state.partners);
  const partnerName = raw.partnerId ? getPartnerDisplayName(raw.partnerId, state.partners) : undefined;
  const fallbackTitle = partnerName
    ? i18n.t('partners:attention.waitingPartnerConfirm', { partnerName })
    : i18n.t('partners:attention.waitingDecisionConfirm');
  return {
    id: raw.id,
    kind: 'waiting_decision',
    priority: ATTENTION_PRIORITY.waiting_decision,
    blocking: true,
    conversationId: raw.convId,
    conversationTitle: convTitle,
    threadId: raw.threadId ?? null,
    partnerId: raw.partnerId,
    partnerName,
    title: raw.title?.trim() || fallbackTitle,
    subtitle: raw.subtitle?.trim() || convTitle,
    timestamp: raw.timestamp,
    timestampMs: parseTimestampMs(raw.timestamp),
  };
}

function toJobWaitingItem(
  convId: string,
  job: AttentionDispatchJobLike,
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem | null {
  const isWaiting = Boolean(job.needsDecision) || WAITING_JOB_STATUSES.has(job.status ?? '');
  if (!isWaiting) return null;
  const key = pickFirstDefined(job.jobId, job.id, `${convId}:${pickFirstDefined(job.title, job.question, 'job')}`);
  return buildWaitingDecisionItem(
    {
      id: `wait:job:${key}`,
      convId: job.conversationId ?? convId,
      threadId: job.threadId ?? null,
      partnerId: job.partnerId,
      title: job.question ?? job.title,
      subtitle: job.summary,
      timestamp: pickFirstDefined(job.updatedAt, job.createdAt, '') ?? '',
    },
    state,
    convMap,
  );
}

function toQuestionWaitingItem(
  q: AttentionPendingQuestionLike,
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem | null {
  if (!isEligibleConversation(q.conversationId, convMap)) return null;
  if (q.resolved || RESOLVED_QUESTION_STATUSES.has(q.status ?? '')) return null;
  const key = pickFirstDefined(q.id, q.questionId, `${q.conversationId}:${pickFirstDefined(q.question, q.title, 'q')}`);
  return buildWaitingDecisionItem(
    {
      id: `wait:q:${key}`,
      convId: q.conversationId,
      threadId: q.threadId ?? null,
      partnerId: q.partnerId,
      title: q.question ?? q.title,
      subtitle: q.summary,
      timestamp: pickFirstDefined(q.updatedAt, q.createdAt, '') ?? '',
    },
    state,
    convMap,
  );
}

export function collectWaitingDecisionItems(
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const [convId, jobs] of Object.entries(state.dispatchJobsByConv ?? {})) {
    if (!isEligibleConversation(convId, convMap)) continue;
    for (const job of jobs) {
      const item = toJobWaitingItem(convId, job, state, convMap);
      if (item) items.push(item);
    }
  }
  const rawQuestions = state.pendingQuestions;
  const questions = !rawQuestions ? [] : Array.isArray(rawQuestions) ? rawQuestions : Object.values(rawQuestions).flat();
  for (const q of questions) {
    const item = toQuestionWaitingItem(q, state, convMap);
    if (item) items.push(item);
  }
  return items;
}

function toActiveTurnErrorItem(
  turn: ActivePartnerTurn,
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
  seenTurnIds: Set<string>,
): AttentionItem | null {
  if (turn.status !== 'error' || !isEligibleConversation(turn.conversationId, convMap)) return null;
  seenTurnIds.add(`${turn.conversationId}:${turn.turnId}`);
  const convTitle = resolveConvTitle(turn.conversationId, convMap, state.partners);
  const partnerName = getPartnerDisplayName(turn.partnerId, state.partners);
  const ts = turn.updatedAt || turn.startedAt;
  const reauth = Boolean((turn as { reauthRequired?: boolean }).reauthRequired);
  return {
    id: `err:turn:${turn.turnId || `${turn.conversationId}:${turn.partnerId}`}`,
    kind: 'turn_error',
    priority: ATTENTION_PRIORITY.turn_error,
    blocking: true,
    conversationId: turn.conversationId,
    conversationTitle: convTitle,
    threadId: turn.threadId ?? null,
    partnerId: turn.partnerId,
    partnerName,
    title: i18n.t(reauth ? 'partners:attention.reauthRequiredTitle' : 'partners:attention.turnErrorTitle', { partnerName }),
    subtitle: turn.errorMessage?.trim() || convTitle,
    timestamp: ts,
    timestampMs: parseTimestampMs(ts),
    reauthRequired: reauth,
  };
}

function isActionableTurnErrorMsg(
  msg: ChatMessageRecord,
  isLastInScope: boolean,
  state: AttentionSourceState,
  seenTurnIds: Set<string>,
  visibleConvIds: ReadonlySet<string>,
): { actionable: boolean; reauth: boolean } {
  if (msg.turnId && seenTurnIds.has(`${msg.conversationId}:${msg.turnId}`)) {
    return { actionable: false, reauth: false };
  }
  const reauth = Boolean(msg.meta?.reauthRequired || msg.meta?.authDiagnostics?.requiresReauth);
  const lastReadSeq = (state.lastReadSeqByConv ?? {})[msg.conversationId] ?? 0;
  const isUnread = !visibleConvIds.has(msg.conversationId) && msg.streamSeq > lastReadSeq;
  return { actionable: isUnread || (reauth && isLastInScope), reauth };
}

function toMessageTurnErrorItem(
  msg: ChatMessageRecord,
  isLastInScope: boolean,
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
  seenTurnIds: Set<string>,
  visibleConvIds: ReadonlySet<string>,
): AttentionItem | null {
  if (msg.meta?.kind !== 'turn_error' || !isEligibleConversation(msg.conversationId, convMap)) return null;
  const { actionable, reauth } = isActionableTurnErrorMsg(msg, isLastInScope, state, seenTurnIds, visibleConvIds);
  if (!actionable) return null;
  if (msg.turnId) seenTurnIds.add(`${msg.conversationId}:${msg.turnId}`);
  const convTitle = resolveConvTitle(msg.conversationId, convMap, state.partners);
  const partnerName = msg.senderKind === 'partner'
    ? getPartnerDisplayName(msg.senderId, state.partners)
    : i18n.t('partners:attention.systemSender');
  return {
    id: `err:msg:${msg.id}`,
    kind: 'turn_error',
    priority: ATTENTION_PRIORITY.turn_error,
    blocking: true,
    conversationId: msg.conversationId,
    conversationTitle: convTitle,
    threadId: msg.threadId ?? null,
    partnerId: msg.senderKind === 'partner' ? msg.senderId : undefined,
    partnerName,
    title: i18n.t(reauth ? 'partners:attention.reauthRequiredTitle' : 'partners:attention.turnErrorTitle', { partnerName }),
    subtitle: msg.content.trim() || convTitle,
    timestamp: msg.createdAt,
    timestampMs: parseTimestampMs(msg.createdAt),
    reauthRequired: reauth,
  };
}

export function collectTurnErrorItems(
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem[] {
  const seenTurnIds = new Set<string>();
  const visibleConvIds = new Set(getSplitVisibleConversationIds(state.activeConversationId));
  const items: AttentionItem[] = [];
  for (const scopeTurns of Object.values(state.activeTurnsByScope ?? {})) {
    for (const turn of Object.values(scopeTurns)) {
      const item = toActiveTurnErrorItem(turn, state, convMap, seenTurnIds);
      if (item) items.push(item);
    }
  }
  for (const messages of Object.values(state.messagesByScope ?? {})) {
    const lastId = messages[messages.length - 1]?.id;
    for (const msg of messages) {
      const item = toMessageTurnErrorItem(msg, msg.id === lastId, state, convMap, seenTurnIds, visibleConvIds);
      if (item) items.push(item);
    }
  }
  return items;
}

function isCountableUnreadMessage(msg: ChatMessageRecord, lastReadSeq: number): boolean {
  if (msg.threadId !== null || msg.senderKind === 'user' || msg.meta?.kind === 'turn_error') return false;
  if (msg.senderKind === 'partner' && msg.content.trim() === 'NO_REPLY') return false;
  return msg.streamSeq > lastReadSeq;
}

function summarizeUnreadRootMessages(
  rootMsgs: readonly ChatMessageRecord[],
  lastReadSeq: number,
): { count: number; latest: ChatMessageRecord | null } {
  let count = 0;
  let latest: ChatMessageRecord | null = null;
  for (const msg of rootMsgs) {
    if (!isCountableUnreadMessage(msg, lastReadSeq)) continue;
    count += 1;
    latest = msg;
  }
  return { count, latest };
}

function toUnreadReplyItem(
  conv: ConversationRecord,
  count: number,
  latest: ChatMessageRecord,
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem {
  const convTitle = resolveConvTitle(conv.id, convMap, state.partners);
  const partnerName = latest.senderKind === 'partner'
    ? getPartnerDisplayName(latest.senderId, state.partners)
    : i18n.t('partners:attention.systemSender');
  const ts = pickFirstDefined(latest.createdAt, conv.updatedAt, conv.createdAt) ?? '';
  const snippet = latest.content.replace(/\s+/g, ' ').trim() || i18n.t('partners:attention.newReplyFallback');
  return {
    id: `unread:${conv.id}`,
    kind: 'unread_reply',
    priority: ATTENTION_PRIORITY.unread_reply,
    blocking: false,
    conversationId: conv.id,
    conversationTitle: convTitle,
    threadId: null,
    partnerId: latest.senderKind === 'partner' ? latest.senderId : undefined,
    partnerName,
    title: i18n.t('partners:attention.unreadTitle', { title: convTitle, count }),
    subtitle: i18n.t('partners:attention.unreadSubtitle', { partnerName, snippet }),
    timestamp: ts,
    timestampMs: parseTimestampMs(ts),
    unreadCount: count,
  };
}

export function collectUnreadReplyItems(
  state: AttentionSourceState,
  convMap: Map<string, ConversationRecord>,
): AttentionItem[] {
  const visibleConvIds = new Set(getSplitVisibleConversationIds(state.activeConversationId));
  const items: AttentionItem[] = [];
  for (const conv of state.conversations) {
    if (!isEligibleConversation(conv.id, convMap) || visibleConvIds.has(conv.id)) continue;
    const lastReadSeq = (state.lastReadSeqByConv ?? {})[conv.id] ?? 0;
    const rootMsgs = (state.messagesByScope ?? {})[toScopeKey(conv.id, null)] ?? [];
    const { count, latest } = summarizeUnreadRootMessages(rootMsgs, lastReadSeq);
    if (count > 0 && latest) items.push(toUnreadReplyItem(conv, count, latest, state, convMap));
  }
  return items;
}
