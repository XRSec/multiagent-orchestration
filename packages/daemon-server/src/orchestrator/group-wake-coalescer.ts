/**
 * Purpose: Antigravity Swarm-style coalesced pending wake tracker for multi-member group chats.
 * Context: Replaces redundant FIFO pending_queue_items in group chats with a single dirty wake marker per busy partner.
 * Exports/Usage: Export isTrueMultiMemberGroupChat, GroupWakeEntry, and GroupWakeCoalescer from './group-wake-coalescer.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationRecord, MessageDispatchResult } from '../contracts.ts';
import { asNumber, asOptString, asString, type SqlRow } from '../db/schema.ts';
import { buildScopeKey } from '../db/sqlite-store.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';

export interface GroupWakeCoalescerOptions {
  readonly db?: DatabaseSync;
}

export interface GroupWakeEntry {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly latestUserMessageId: string;
  readonly pendingMessageIds: readonly string[];
  readonly count: number;
  readonly latestContentPreview: string;
  readonly updatedAt: string;
}

export interface RecordGroupWakeInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly userMessageId: string;
  readonly content: string;
  readonly nowIso?: string;
}

const PREVIEW_MAX_CHARS = 120;

export function isTrueMultiMemberGroupChat(
  conversation: Pick<ConversationRecord, 'kind' | 'dedicatedPartnerId' | 'members'> | null | undefined,
): boolean {
  if (!conversation) return false;
  return (
    conversation.kind === 'group' &&
    !conversation.dedicatedPartnerId?.trim() &&
    conversation.members.length > 1
  );
}

function makeWakeKey(conversationId: string, threadId: string | null, partnerId: string): string {
  return `${conversationId}::${threadId ?? 'root'}::${partnerId}`;
}

function summarizePreview(content: string): string {
  const singleLine = content.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= PREVIEW_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

export function buildCoalescedCatchupPrompt(entry: GroupWakeEntry, deltaSummary?: string): string {
  const header = `[Group Blackboard Catch-Up] ${entry.count} new group message(s) arrived while you were busy.`;
  const preview = entry.latestContentPreview
    ? `Latest message preview: "${entry.latestContentPreview}"`
    : '';
  const body = deltaSummary?.trim()
    ? deltaSummary.trim()
    : 'Review the attached <group_blackboard> delta (seq > last_seen_entry_seq) and respond concisely if action is needed; otherwise reply NO_REPLY.';
  return [header, preview, body].filter(Boolean).join('\n');
}

const GROUP_PENDING_WAKES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_pending_wakes (
  wake_key TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  partner_id TEXT NOT NULL,
  latest_user_message_id TEXT NOT NULL,
  pending_message_ids_json TEXT,
  count INTEGER NOT NULL,
  latest_content_preview TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_pending_wakes_conv_thread
  ON group_pending_wakes(conversation_id, thread_id);
`;

function initGroupWakeSchema(db: DatabaseSync): void {
  db.exec(GROUP_PENDING_WAKES_SCHEMA_SQL);
  const cols = db.prepare('PRAGMA table_info(group_pending_wakes)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'pending_message_ids_json')) {
    db.exec('ALTER TABLE group_pending_wakes ADD COLUMN pending_message_ids_json TEXT;');
  }
}

function dedupeNonEmptyStrings(items: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item === 'string' && item.length > 0) seen.add(item);
  }
  return [...seen];
}

function parsePendingMessageIds(raw: unknown, latestUserMessageId: string): string[] {
  const fallback = latestUserMessageId ? [latestUserMessageId] : [];
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback;
    const out = dedupeNonEmptyStrings(parsed);
    return out.length > 0 ? out : fallback;
  } catch {
    return fallback;
  }
}

function mapGroupWakeRow(row: SqlRow): GroupWakeEntry {
  const latestUserMessageId = asString(row.latest_user_message_id);
  return {
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    partnerId: asString(row.partner_id),
    latestUserMessageId,
    pendingMessageIds: parsePendingMessageIds(row.pending_message_ids_json, latestUserMessageId),
    count: asNumber(row.count),
    latestContentPreview: asString(row.latest_content_preview),
    updatedAt: asString(row.updated_at),
  };
}

function hydratePendingWakes(db: DatabaseSync, entries: Map<string, GroupWakeEntry>): void {
  const rows = db
    .prepare(
      'SELECT wake_key, conversation_id, thread_id, partner_id, latest_user_message_id, pending_message_ids_json, count, latest_content_preview, updated_at FROM group_pending_wakes ORDER BY updated_at ASC',
    )
    .all() as SqlRow[];
  for (const row of rows) {
    entries.set(asString(row.wake_key), mapGroupWakeRow(row));
  }
}

function upsertPendingWakeRow(db: DatabaseSync, wakeKey: string, entry: GroupWakeEntry): void {
  db.prepare(
    `INSERT INTO group_pending_wakes (
      wake_key, conversation_id, thread_id, partner_id,
      latest_user_message_id, pending_message_ids_json, count, latest_content_preview, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wake_key) DO UPDATE SET
      latest_user_message_id = excluded.latest_user_message_id,
      pending_message_ids_json = excluded.pending_message_ids_json,
      count = excluded.count,
      latest_content_preview = excluded.latest_content_preview,
      updated_at = excluded.updated_at`,
  ).run(
    wakeKey,
    entry.conversationId,
    entry.threadId,
    entry.partnerId,
    entry.latestUserMessageId,
    JSON.stringify(entry.pendingMessageIds),
    entry.count,
    entry.latestContentPreview,
    entry.updatedAt,
  );
}

export class GroupWakeCoalescer {
  readonly #entries = new Map<string, GroupWakeEntry>();
  readonly #db?: DatabaseSync;

  constructor(options?: GroupWakeCoalescerOptions) {
    this.#db = options?.db;
    if (this.#db) {
      initGroupWakeSchema(this.#db);
      hydratePendingWakes(this.#db, this.#entries);
    }
  }

  recordPendingWake(input: RecordGroupWakeInput): GroupWakeEntry {
    const key = makeWakeKey(input.conversationId, input.threadId, input.partnerId);
    const prev = this.#entries.get(key);
    const prevIds = prev?.pendingMessageIds ?? [];
    const pendingMessageIds =
      input.userMessageId && !prevIds.includes(input.userMessageId)
        ? [...prevIds, input.userMessageId]
        : [...prevIds];
    const entry: GroupWakeEntry = {
      conversationId: input.conversationId,
      threadId: input.threadId,
      partnerId: input.partnerId,
      latestUserMessageId: input.userMessageId,
      pendingMessageIds,
      count: (prev?.count ?? 0) + 1,
      latestContentPreview: summarizePreview(input.content),
      updatedAt: input.nowIso ?? new Date().toISOString(),
    };
    this.#entries.set(key, entry);
    if (this.#db) upsertPendingWakeRow(this.#db, key, entry);
    return entry;
  }

  getPendingWake(conversationId: string, threadId: string | null, partnerId: string): GroupWakeEntry | null {
    return this.#entries.get(makeWakeKey(conversationId, threadId, partnerId)) ?? null;
  }

  listAllPendingWakes(): GroupWakeEntry[] {
    return this.listPendingWakes();
  }

  listPendingWakes(conversationId?: string, threadId?: string | null): GroupWakeEntry[] {
    const out: GroupWakeEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (conversationId && entry.conversationId !== conversationId) continue;
      if (threadId !== undefined && entry.threadId !== threadId) continue;
      out.push(entry);
    }
    return out.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  consumePendingWake(conversationId: string, threadId: string | null, partnerId: string): GroupWakeEntry | null {
    const key = makeWakeKey(conversationId, threadId, partnerId);
    const existing = this.#entries.get(key) ?? null;
    if (existing) {
      this.#entries.delete(key);
      this.#db?.prepare('DELETE FROM group_pending_wakes WHERE wake_key = ?').run(key);
    }
    return existing;
  }

  cancelPendingWake(conversationId: string, threadId: string | null, partnerId: string): boolean {
    const key = makeWakeKey(conversationId, threadId, partnerId);
    const deleted = this.#entries.delete(key);
    if (deleted) {
      this.#db?.prepare('DELETE FROM group_pending_wakes WHERE wake_key = ?').run(key);
    }
    return deleted;
  }

  clearConversation(conversationId: string): void {
    for (const [key, entry] of this.#entries.entries()) {
      if (entry.conversationId === conversationId) this.#entries.delete(key);
    }
    this.#db?.prepare('DELETE FROM group_pending_wakes WHERE conversation_id = ?').run(conversationId);
  }
}

export function emitGroupWakesSnapshot(
  coalescer: GroupWakeCoalescer,
  emitStreamEvent: StreamEmitter,
  conversationId: string,
  threadId: string | null,
): void {
  emitStreamEvent({
    conversationId,
    threadId,
    payload: {
      type: 'group_wake_updated',
      conversationId,
      threadId,
      wakes: coalescer.listPendingWakes(conversationId, threadId),
    },
  });
}

export function tryCoalesceBusyGroupDispatch(opts: {
  readonly coalescer: GroupWakeCoalescer;
  readonly conversation: ConversationRecord;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly userMessageId: string;
  readonly content: string;
  readonly deliveryMode?: string;
  readonly activeDaemonSessionId?: string;
  readonly emitStreamEvent: StreamEmitter;
}): MessageDispatchResult | null {
  if (!isTrueMultiMemberGroupChat(opts.conversation)) return null;
  if (!opts.activeDaemonSessionId || opts.deliveryMode === 'steer') return null;
  opts.coalescer.recordPendingWake({
    conversationId: opts.conversation.id,
    threadId: opts.threadId,
    partnerId: opts.partnerId,
    userMessageId: opts.userMessageId,
    content: opts.content,
  });
  emitGroupWakesSnapshot(opts.coalescer, opts.emitStreamEvent, opts.conversation.id, opts.threadId);
  return {
    partnerId: opts.partnerId,
    action: 'queued',
    receipt: {
      recipientId: buildScopeKey(opts.conversation.id, opts.threadId, opts.partnerId),
      wakeKind: 'queued',
      queueDepth: 1,
      otherQueuedPreviews: [],
    },
  };
}

