/**
 * Purpose: Centralized NotificationService for filtering, deduplicating, and emitting live-only notifications.
 * Context: Single backend authority deciding when and what to notify across Desktop APP and Web browser clients.
 * Exports/Usage: Export NotificationService and NotificationServiceOptions; wired into MbotDaemonService.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./scope-turn-handler.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  resolveConversationNotificationConfig,
  type ChatMessageRecord,
  type DaemonStreamEnvelope,
  type NotificationKind,
  type NotificationRecord,
  type PermissionTicketRecord,
  type PublishNotificationInput,
  type PublishNotificationResult,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';

const DEFAULT_DEDUPE_TTL_MS = 3_000;
const MAX_TITLE_LEN = 120;
const MAX_BODY_LEN = 140;

export interface NotificationServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly emitStreamEvent: StreamEmitter;
  readonly dedupeTtlMs?: number;
  readonly now?: () => number;
}

function clipText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeOptionalString(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildDeepLink(conversationId?: string, threadId?: string | null, messageId?: string): string | undefined {
  if (!conversationId) return undefined;
  const params = [`conv=${encodeURIComponent(conversationId)}`];
  if (threadId) params.push(`thread=${encodeURIComponent(threadId)}`);
  if (messageId) params.push(`msg=${encodeURIComponent(messageId)}`);
  return `?${params.join('&')}`;
}

function formatPermissionDetail(ticket: PermissionTicketRecord): string {
  const toolName = ticket.toolName?.trim() ?? '';
  const summary = ticket.summary?.trim() ?? '';
  if (summary && toolName && summary !== toolName) return `${toolName}: ${summary}`;
  return summary || toolName || dt('orchestrator.notification.defaultAction');
}

function formatGroupScopedBody(groupTitle: string | undefined, partnerName: string, body: string): string {
  if (!groupTitle || groupTitle === partnerName) return body;
  return `${partnerName}: ${body}`;
}

export class NotificationService {
  readonly #store: DaemonSqliteStore;
  readonly #emitStreamEvent: StreamEmitter;
  readonly #dedupeTtlMs: number;
  readonly #now: () => number;
  readonly #recentKeys = new Map<string, number>();

  constructor(options: NotificationServiceOptions) {
    this.#store = options.store;
    this.#emitStreamEvent = options.emitStreamEvent;
    this.#dedupeTtlMs = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  publish(input: PublishNotificationInput): PublishNotificationResult {
    const title = clipText(input.title.trim(), MAX_TITLE_LEN);
    const rawBody = input.body.trim();
    if (!title || !rawBody || rawBody === 'NO_REPLY') {
      return { published: false, notification: null };
    }
    const kind = input.kind ?? 'system';
    const conversationId = normalizeOptionalString(input.conversationId);
    if (this.#isSuppressedForKind(conversationId, kind)) {
      return { published: false, notification: null };
    }
    const nowMs = this.#now();
    if (this.#isDuplicateKey(normalizeOptionalString(input.dedupeKey), nowMs)) {
      return { published: false, notification: null };
    }
    const body = clipText(rawBody.replace(/\s+/g, ' ').trim(), MAX_BODY_LEN);
    const notification = this.#buildNotificationRecord(input, title, body, conversationId, nowMs);
    this.#emitStreamEvent({
      ...(notification.conversationId ? { conversationId: notification.conversationId } : {}),
      ...(notification.threadId !== undefined ? { threadId: notification.threadId } : {}),
      timestamp: notification.createdAt,
      payload: { type: 'notification', notification },
    });
    return { published: true, notification };
  }

  handleStreamEnvelope(envelope: DaemonStreamEnvelope): PublishNotificationResult | null {
    if (envelope.isReplay === true || envelope.payload.type === 'notification') {
      return null;
    }
    const { payload } = envelope;
    if (payload.type === 'permission_ticket') return this.#handlePermissionTicket(payload.ticket);
    if (payload.type === 'message_created') return this.#handleMessageCreated(payload.message);
    if (payload.type === 'routine_triggered') return this.#handleRoutineTriggered(envelope, payload);
    return null;
  }

  #buildNotificationRecord(
    input: PublishNotificationInput,
    title: string,
    body: string,
    conversationId: string | undefined,
    nowMs: number,
  ): NotificationRecord {
    const threadId = input.threadId === undefined ? undefined : (normalizeOptionalString(input.threadId) ?? null);
    const messageId = conversationId ? normalizeOptionalString(input.messageId) : undefined;
    const partnerId = normalizeOptionalString(input.partnerId);
    const deepLink = buildDeepLink(conversationId, threadId, messageId);
    return {
      id: `notif_${randomUUID()}`,
      kind: input.kind ?? 'system',
      title,
      body,
      ...(conversationId ? { conversationId, deepLink } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(partnerId ? { partnerId } : {}),
      createdAt: new Date(nowMs).toISOString(),
    };
  }

  #isSuppressedForKind(conversationId: string | undefined, kind: NotificationKind): boolean {
    if (!conversationId) return false;
    const conv = this.#store.getConversation(conversationId);
    if (!conv) return false;
    if (conv.trashedAt != null) return true;
    const { level } = resolveConversationNotificationConfig(conv.meta);
    if (level === 'muted') return true;
    if (level === 'alerts_only') {
      return kind === 'partner_reply' || kind === 'routine';
    }
    return false;
  }

  #isDuplicateKey(dedupeKey: string | undefined, nowMs: number): boolean {
    for (const [key, expiresAt] of this.#recentKeys) {
      if (nowMs >= expiresAt) this.#recentKeys.delete(key);
    }
    if (!dedupeKey) return false;
    const existing = this.#recentKeys.get(dedupeKey);
    if (existing !== undefined && nowMs < existing) return true;
    if (this.#dedupeTtlMs > 0) {
      this.#recentKeys.set(dedupeKey, nowMs + this.#dedupeTtlMs);
    }
    return false;
  }

  #resolvePartnerName(partnerId: string): string {
    return this.#store.getPartner(partnerId)?.name?.trim() || partnerId;
  }

  #resolveGroupTitle(conversationId: string): string | undefined {
    const conv = this.#store.getConversation(conversationId);
    if (!conv || conv.kind !== 'group' || conv.dedicatedPartnerId?.trim()) return undefined;
    return normalizeOptionalString(conv.title);
  }

  #handlePermissionTicket(ticket: PermissionTicketRecord): PublishNotificationResult | null {
    if (ticket.status !== 'pending') return null;
    const partnerName = this.#resolvePartnerName(ticket.partnerId);
    const groupTitle = this.#resolveGroupTitle(ticket.conversationId);
    return this.publish({
      kind: 'permission_request',
      title: groupTitle
        ? dt('orchestrator.notification.permissionTitleGroup', { groupTitle })
        : dt('orchestrator.notification.permissionTitleDefault'),
      body: dt('orchestrator.notification.permissionBody', { partnerName, detail: formatPermissionDetail(ticket) }),
      conversationId: ticket.conversationId,
      threadId: ticket.threadId,
      partnerId: ticket.partnerId,
      dedupeKey: `perm:${ticket.requestId}`,
    });
  }

  #handleMessageCreated(message: ChatMessageRecord): PublishNotificationResult | null {
    if (message.senderKind !== 'partner') return null;
    const partnerName = this.#resolvePartnerName(message.senderId);
    const groupTitle = this.#resolveGroupTitle(message.conversationId);
    const messageId = normalizeOptionalString(message.id);
    if (message.meta?.kind === 'turn_error') {
      const detail = message.content.trim() || dt('orchestrator.turnErrorFallback');
      return this.publish({
        kind: 'turn_error',
        title: dt('orchestrator.notification.turnErrorTitle', { scopeTitle: groupTitle ?? partnerName }),
        body: formatGroupScopedBody(groupTitle, partnerName, detail),
        conversationId: message.conversationId,
        threadId: message.threadId,
        ...(messageId ? { messageId, dedupeKey: `turn_error:${messageId}` } : {}),
        partnerId: message.senderId,
      });
    }
    const trimmed = message.content.trim();
    if (!trimmed || trimmed === 'NO_REPLY') return null;
    return this.publish({
      kind: 'partner_reply',
      title: groupTitle ?? partnerName,
      body: formatGroupScopedBody(groupTitle, partnerName, trimmed),
      conversationId: message.conversationId,
      threadId: message.threadId,
      ...(messageId ? { messageId, dedupeKey: `msg:${messageId}` } : {}),
      partnerId: message.senderId,
    });
  }

  #handleRoutineTriggered(
    envelope: DaemonStreamEnvelope,
    payload: { routineId: string; conversationId: string; suppressedIdle?: boolean },
  ): PublishNotificationResult | null {
    if (payload.suppressedIdle) return null;
    const routineName = this.#store.getRoutine(payload.routineId)?.name?.trim();
    const groupTitle = this.#resolveGroupTitle(payload.conversationId);
    const convTitle = groupTitle ?? normalizeOptionalString(this.#store.getConversation(payload.conversationId)?.title);
    return this.publish({
      kind: 'routine',
      title: groupTitle
        ? dt('orchestrator.notification.routineTitleGroup', { groupTitle })
        : dt('orchestrator.notification.routineTitleDefault'),
      body: groupTitle
        ? (routineName || dt('orchestrator.notification.routineBodyDefault'))
        : (convTitle || routineName || dt('orchestrator.notification.routineBodyDefault')),
      conversationId: payload.conversationId,
      ...(envelope.threadId !== undefined ? { threadId: envelope.threadId } : {}),
      dedupeKey: `routine:${payload.routineId}:${envelope.seq}`,
    });
  }
}
