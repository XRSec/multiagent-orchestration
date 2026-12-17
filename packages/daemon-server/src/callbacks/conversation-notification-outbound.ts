/**
 * Purpose: Per-conversation final-completion, terminal error, and permission-request outbound notification fan-out.
 * Context: Hooks into T109 CallbackService settlement & stream events for Group/DM outboundChannelIds with deduplication.
 * Exports/Usage: Export ConversationNotificationOutbound and ConversationNotificationOutboundOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../contracts-callbacks.ts, ./callback-*.ts.
 */
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { ChatMessageRecord, DaemonStreamEnvelope, PermissionTicketRecord, TaskCallbackRecord, WorkbenchSettings } from '../contracts.ts';
import {
  isNeedsAttentionEvent,
  resolveConversationNotificationConfig,
  shouldDispatchNotificationForLevel,
  type ConversationNotificationLevel,
} from '../contracts-callbacks.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { CallbackDispatcher, buildTargetSummary, type ResolvedCallbackTarget } from './callback-dispatcher.ts';
import { formatConversationCallbackPayload, type FormatCallbackDeps, type FormattedCallbackPayload } from './callback-formatter.ts';
import type { CallbackStore } from './callback-store.ts';
import { normalizeCallbackSettings, resolveTargetForRequest } from './callback-targets.ts';
import type { ConversationSettledInfo } from './callback-service.ts';

const MAX_SEEN_PERMISSIONS = 500;

export interface ConversationNotificationOutboundOptions {
  readonly store: DaemonSqliteStore;
  readonly callbackStore: CallbackStore;
  readonly dispatcher: CallbackDispatcher;
  readonly getSettings: () => WorkbenchSettings;
  readonly formatDeps: FormatCallbackDeps;
}

function findLastBySender(messages: readonly ChatMessageRecord[], kind: ChatMessageRecord['senderKind']): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].senderKind === kind) return i;
  }
  return -1;
}

function formatPermissionBody(partnerName: string, ticket: PermissionTicketRecord): string {
  const tool = ticket.toolName?.trim() ?? '';
  const summary = ticket.summary?.trim() ?? '';
  const detail = summary && tool && summary !== tool ? `${tool}: ${summary}` : summary || tool || dt('callbacks.defaultAction');
  return dt('callbacks.permissionBody', { partnerName, detail });
}

function pickNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function extractQuestionDetail(call: NormalizedToolCall): string {
  const args = call.arguments;
  const direct = pickNonEmptyString([args?.question, args?.prompt, args?.message, args?.title]);
  if (direct) return direct;
  const first = Array.isArray(args?.questions) ? (args.questions[0] as { question?: unknown; header?: unknown } | undefined) : undefined;
  return pickNonEmptyString([first?.question, first?.header, call.toolName]) ?? dt('callbacks.askQuestionFallback');
}

function extractPendingAttentionToolCall(
  envelope: DaemonStreamEnvelope,
): { conversationId: string; partnerId: string; timestamp: string; call: NormalizedToolCall } | undefined {
  if (envelope.payload.type !== 'turn_event' || !envelope.conversationId) return undefined;
  const { event } = envelope.payload;
  if (event.kind !== 'tool_call' && event.kind !== 'tool_call_update') return undefined;
  const { call } = event;
  const active = call.status === 'pending' || call.status === 'running';
  if (!active || !isNeedsAttentionEvent({ eventKind: event.kind, toolName: call.toolName, canonicalName: call.canonicalName })) {
    return undefined;
  }
  return { conversationId: envelope.conversationId, partnerId: event.partnerId, timestamp: event.timestamp, call };
}

function buildSyntheticCallback(
  conversationId: string, threadId: string | null, triggerMessageId: string | null, partnerId: string, createdAt: string,
): TaskCallbackRecord {
  return {
    id: `outbound_${Date.now().toString(36)}`, targetKind: 'conversation', conversationId, threadId,
    runId: null, triggerMessageId, partnerIds: [partnerId], channelId: 'outbound', channelKind: 'outbound',
    options: { channel: 'outbound' }, label: null, status: 'pending', attempts: 0, lastError: null,
    createdAt, firedAt: null, updatedAt: createdAt,
  };
}

export class ConversationNotificationOutbound {
  readonly #opts: ConversationNotificationOutboundOptions;
  readonly #lastPartnerMsgByScope = new Map<string, string>();
  readonly #seenPermissions = new Set<string>();
  readonly #inflight = new Set<Promise<void>>();
  #closed = false;

  constructor(options: ConversationNotificationOutboundOptions) {
    this.#opts = options;
  }

  #shouldDeliverPartnerReply(
    level: ConversationNotificationLevel,
    content: string,
    isError: boolean,
    meta?: Readonly<Record<string, unknown>> | null,
    attentionNeeded?: boolean,
  ): boolean {
    if (isError) return true;
    const trimmed = content.trim();
    if (level === 'needs_attention' || level === 'alerts_only') {
      return shouldDispatchNotificationForLevel(level, {
        eventKind: 'turn_completed',
        isError,
        attentionNeeded,
        meta,
      });
    }
    return Boolean(trimmed) && trimmed !== 'NO_REPLY';
  }

  onConversationSettled(conversationId: string, threadId: string | null, info?: ConversationSettledInfo): void {
    const policy = this.#resolveActivePolicy(conversationId);
    if (!policy) return;
    const messages = this.#opts.store.listMessages({ conversationId, threadId, limit: 200, latest: true });
    const lastPartnerIdx = findLastBySender(messages, 'partner');
    const lastUserIdx = findLastBySender(messages, 'user');
    if (lastPartnerIdx < 0 || lastPartnerIdx < lastUserIdx) return;

    const lastPartner = messages[lastPartnerIdx];
    const scopeKey = `${conversationId}::${threadId ?? 'main'}`;
    if (this.#lastPartnerMsgByScope.get(scopeKey) === lastPartner.id) return;
    this.#lastPartnerMsgByScope.set(scopeKey, lastPartner.id);

    const isError = lastPartner.meta?.kind === 'turn_error';
    if (!this.#shouldDeliverPartnerReply(policy.level, lastPartner.content, isError, lastPartner.meta, info?.attentionNeeded)) return;

    const triggerMessageId = lastUserIdx >= 0 ? messages[lastUserIdx].id : null;
    const synthetic = buildSyntheticCallback(conversationId, threadId, triggerMessageId, lastPartner.senderId, lastPartner.createdAt);
    this.#fanOutToChannels(policy.outboundChannelIds, formatConversationCallbackPayload(synthetic, this.#opts.formatDeps), info?.explicitChannelIds);
  }

  handleStreamEnvelope(envelope: DaemonStreamEnvelope): void {
    if (this.#closed || envelope.isReplay === true) return;
    if (envelope.payload.type === 'permission_ticket') {
      this.#handlePermissionTicket(envelope.payload.ticket);
      return;
    }
    if (envelope.payload.type === 'turn_event') {
      this.#handleTurnAttentionEvent(envelope);
    }
  }

  #handlePermissionTicket(ticket: PermissionTicketRecord): void {
    if (ticket.status !== 'pending' || this.#seenPermissions.has(ticket.requestId)) return;
    const policy = this.#resolveActivePolicy(ticket.conversationId);
    if (!policy) return;

    this.#trackSeenKey(this.#seenPermissions, ticket.requestId);
    const conv = this.#opts.store.getConversation(ticket.conversationId);
    const partnerName = this.#opts.store.getPartner(ticket.partnerId)?.name?.trim() || ticket.partnerId;
    const bodyText = formatPermissionBody(partnerName, ticket);
    const callbackId = `perm_${ticket.requestId}`;
    this.#fanOutToChannels(policy.outboundChannelIds, {
      source: 'mbot', callbackId, label: ticket.toolName?.trim() || 'Permission Request', status: 'failed',
      summary: `[MBot Callback] id=${callbackId} hop=1 status=permission_request\nTarget: conversation ${ticket.conversationId}\n\n${bodyText}`,
      conversationId: ticket.conversationId, runId: null, hop: 1, timestamp: ticket.createdAt,
      eventKind: 'permission_request', conversationTitle: conv?.title ?? null, partnerName, touchedFilesCount: 0, bodyText,
    });
  }

  #handleTurnAttentionEvent(envelope: DaemonStreamEnvelope): void {
    const item = extractPendingAttentionToolCall(envelope);
    if (!item) return;
    const dedupeKey = `ask:${item.call.toolCallId}`;
    if (this.#seenPermissions.has(dedupeKey)) return;
    const policy = this.#resolveActivePolicy(item.conversationId);
    if (!policy) return;

    this.#trackSeenKey(this.#seenPermissions, dedupeKey);
    const conv = this.#opts.store.getConversation(item.conversationId);
    const partnerName = this.#opts.store.getPartner(item.partnerId)?.name?.trim() || item.partnerId;
    const bodyText = dt('callbacks.waitingInputBody', { partnerName, detail: extractQuestionDetail(item.call) });
    const callbackId = `ask_${item.call.toolCallId}`;
    this.#fanOutToChannels(policy.outboundChannelIds, {
      source: 'mbot', callbackId, label: item.call.toolName?.trim() || dt('callbacks.manualInputLabel'), status: 'failed',
      summary: `[MBot Callback] id=${callbackId} hop=1 status=ask_question\nTarget: conversation ${item.conversationId}\n\n${bodyText}`,
      conversationId: item.conversationId, runId: null, hop: 1, timestamp: item.timestamp,
      eventKind: 'permission_request', conversationTitle: conv?.title ?? null, partnerName, touchedFilesCount: 0, bodyText,
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#inflight]);
  }

  #resolveActivePolicy(conversationId: string) {
    if (this.#closed) return null;
    const conv = this.#opts.store.getConversation(conversationId);
    if (!conv || conv.trashedAt != null) return null;
    const policy = resolveConversationNotificationConfig(conv.meta);
    return policy.level === 'muted' || policy.outboundChannelIds.length === 0 ? null : policy;
  }

  #trackSeenKey(seen: Set<string>, key: string): void {
    seen.add(key);
    if (seen.size > MAX_SEEN_PERMISSIONS) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
  }

  #fanOutToChannels(
    channelIds: readonly string[], payload: FormattedCallbackPayload, explicitChannelIds?: ReadonlySet<string>,
  ): void {
    const fullSettings = this.#opts.getSettings();
    const callbackSettings = normalizeCallbackSettings(fullSettings.callbacks);
    const publicBaseUrl = fullSettings.remoteAccess?.publicBaseUrl;
    for (const channelId of channelIds) {
      if (explicitChannelIds?.has(channelId)) continue;
      const resolved = resolveTargetForRequest(
        callbackSettings, { channel: channelId },
        { requireGlobalEnabled: false, requireChannelEnabled: true, publicBaseUrl },
      );
      if (!resolved.ok) continue;
      const task = this.#deliverToTarget(resolved.target, payload);
      this.#inflight.add(task);
      void task.finally(() => this.#inflight.delete(task));
    }
  }

  async #deliverToTarget(target: ResolvedCallbackTarget, payload: FormattedCallbackPayload): Promise<void> {
    const delivery = this.#opts.callbackStore.recordDelivery({
      callbackId: null, channelId: target.channelId, channelKind: target.kind,
      targetSummary: buildTargetSummary(target), label: payload.label, status: 'retrying',
      responsePreview: null, errorMessage: null, attempts: 1,
    });
    const outcome = await this.#opts.dispatcher.deliverWithRetry(target, payload, (attempt, errMsg) => {
      this.#opts.callbackStore.updateDelivery(delivery.id, { status: 'retrying', responsePreview: null, errorMessage: errMsg, attempts: attempt });
    });
    this.#opts.callbackStore.updateDelivery(delivery.id, {
      status: outcome.ok ? 'delivered' : 'failed', responsePreview: outcome.responsePreview,
      errorMessage: outcome.errorMessage, attempts: outcome.attempts,
    });
  }
}
