/**
 * Purpose: Synchronous WAL-backed SQLite persistence store for @multiagent/daemon-server.
 * Context: Persists partners, conversations, isolated topic threads, scoped sessions, messages, permission tickets, handoffs, routines, and stream replay logs.
 * Exports/Usage: Export DaemonSqliteStore and buildScopeKey from './db/sqlite-store.ts' or './db/index.ts'.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), ./schema.ts, and ../contracts.ts.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { HarnessId, WakeKind } from '@multiagent/agent-bridge/contracts';
import type {
  ChatMessageRecord, ConversationMemberRecord, ConversationRecord, ConversationRuntimeConfig,
  DaemonStreamEnvelope, DaemonStreamPayload, DeleteConversationResult, ListMessagesInput,
  MessagesPageResult, PartnerScopeSessionRecord, PermissionTicketRecord, RegisteredPartnerRecord,
  RoutineRecord, SenderKind, TaskHandoffRecord, TaskHandoffStatus, TopicThreadRecord,
  UpdateConversationInput, UpdateRoutineInput,
} from '../contracts.ts';
import { resolveScopeAgyAccountId, UPSERT_PARTNER_SCOPE_SESSION_SQL } from './agy-account-column.ts';
import { executeDeleteConversationCascade } from './conversation-cascade-delete.ts';
import { buildConversationUpdateParams, serializeConversationMeta } from './conversation-meta-migration.ts';
import { mapRegisteredPartner as mapPartnerRow, buildPartnerConfigJson, UPSERT_PARTNER_SQL } from './partner-avatar-column.ts';
import {
  asNumber, asOptString, initializeDatabase, mapConversationBase, mapHandoffRow, mapMemberRow,
  mapMessageRow, mapPermissionTicketRow, mapRoutineRow, mapScopeSessionRow,
  mapStreamEventRow, parseJson, serializeLaunchCommand, type SqlRow,
} from './schema.ts';
import { initializeThreadRuntimeConfigs, mapThreadWithRuntime, THREAD_WITH_RUNTIME_SQL } from './thread-runtime-config-store.ts';
import { runWalCheckpoint, shrinkSqliteMemory, withImmediateTransaction, type WalCheckpointMode } from './sqlite-maintenance.ts';

export function buildScopeKey(conversationId: string, threadId: string | null | undefined, partnerId: string): string {
  return `${conversationId}::${threadId ? `thread:${threadId}` : 'main'}::${partnerId}`;
}

export class DaemonSqliteStore {
  readonly db: DatabaseSync;
  #writesSinceMaintenance = 0;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    initializeDatabase(this.db);
    initializeThreadRuntimeConfigs(this.db);
  }

  get database(): DatabaseSync {
    return this.db;
  }

  close(): void {
    if (!this.db.isOpen) return;
    runWalCheckpoint(this.db, 'TRUNCATE');
    this.db.close();
  }
  checkpointAndShrink(mode: WalCheckpointMode = 'PASSIVE') {
    const res = runWalCheckpoint(this.db, mode);
    shrinkSqliteMemory(this.db);
    return res;
  }
  withTransaction<T>(fn: () => T): T { return withImmediateTransaction(this.db, fn); }

  private queryOne<T>(sql: string, map: (row: SqlRow) => T, ...args: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...args);
    return row ? map(row) : undefined;
  }

  private queryAll<T>(sql: string, map: (row: SqlRow) => T, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map(map);
  }

  // Partner Registry
  upsertPartner(record: RegisteredPartnerRecord): RegisteredPartnerRecord {
    this.db.prepare(UPSERT_PARTNER_SQL).run(
      record.partnerId, record.name, record.description, record.defaultHarness, record.modelTier,
      JSON.stringify(record.allowedTools), JSON.stringify(record.skills), JSON.stringify(record.mcpServers),
      record.runtimeEpochSha256, record.updatedAt, buildPartnerConfigJson(record),
      record.avatar ?? null, record.avatarColor ?? null,
    );
    return record;
  }

  getPartner(partnerId: string): RegisteredPartnerRecord | undefined {
    return this.queryOne('SELECT * FROM partners WHERE partner_id = ?', mapPartnerRow, partnerId);
  }

  listPartners(): RegisteredPartnerRecord[] {
    return this.queryAll('SELECT * FROM partners ORDER BY partner_id ASC', mapPartnerRow);
  }

  updatePartnerDefaultHarness(partnerId: string, harness: HarnessId): RegisteredPartnerRecord {
    const res = this.db.prepare('UPDATE partners SET default_harness = ?, updated_at = ? WHERE partner_id = ?')
      .run(harness, new Date().toISOString(), partnerId);
    if (Number(res.changes) === 0) throw new Error(`Partner not found: ${partnerId}`);
    return this.getPartner(partnerId)!;
  }

  deletePartner(partnerId: string): boolean {
    return Number(this.db.prepare('DELETE FROM partners WHERE partner_id = ?').run(partnerId).changes) > 0;
  }

  deleteMissingPartners(activePartnerIds: string[]): number {
    if (activePartnerIds.length === 0) return Number(this.db.prepare('DELETE FROM partners').run().changes);
    const placeholders = activePartnerIds.map(() => '?').join(', ');
    return Number(this.db.prepare(`DELETE FROM partners WHERE partner_id NOT IN (${placeholders})`).run(...activePartnerIds).changes);
  }

  // Conversations & Members
  createConversation(
    record: Omit<ConversationRecord, 'archivedAt' | 'trashedAt'> & { archivedAt?: string | null; trashedAt?: string | null; distillMode?: 'auto' | 'off' },
  ): ConversationRecord {
    const full: ConversationRecord = {
      ...record, dedicatedPartnerId: record.dedicatedPartnerId ?? null,
      archivedAt: record.archivedAt ?? null, trashedAt: record.trashedAt ?? null,
    };
    return this.withTransaction(() => {
      this.db.prepare(
        'INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, distill_mode, dedicated_partner_id, meta_json, archived_at, trashed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(full.id, full.kind, full.title, full.replyMode, full.cwd, full.keepAlive ? 1 : 0, record.distillMode ?? 'auto', full.dedicatedPartnerId ?? null, serializeConversationMeta(full.meta), full.archivedAt, full.trashedAt, full.createdAt, full.updatedAt);
      const stmt = this.db.prepare(
        'INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const m of full.members) stmt.run(full.id, m.partnerId, m.harness, m.role, m.position, m.lastSeenSeq);
      if (full.runtimeConfig) this.upsertConversationRuntimeConfig(full.id, full.runtimeConfig);
      return this.getConversation(full.id) ?? full;
    });
  }

  setConversationDedicatedPartnerId(conversationId: string, dedicatedPartnerId: string | null): void {
    this.db.prepare('UPDATE conversations SET dedicated_partner_id = ? WHERE id = ?').run(dedicatedPartnerId, conversationId);
  }

  updateConversation(conversationId: string, patch: UpdateConversationInput): ConversationRecord {
    return this.withTransaction(() => {
      const existing = this.getConversation(conversationId);
      if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
      const next = buildConversationUpdateParams(existing, patch, new Date().toISOString());
      this.db.prepare('UPDATE conversations SET title = ?, reply_mode = ?, cwd = ?, meta_json = ?, archived_at = ?, trashed_at = ?, updated_at = ? WHERE id = ?')
        .run(next.title, patch.replyMode ?? existing.replyMode, next.cwd, next.metaJson, next.archivedAt, next.trashedAt, next.updatedAt, conversationId);
      return this.getConversation(conversationId)!;
    });
  }

  listTrashedConversationIds(): string[] {
    const rows = this.db.prepare('SELECT id FROM conversations WHERE trashed_at IS NOT NULL ORDER BY trashed_at ASC')
      .all() as Array<{ id?: string }>;
    return rows.map((r) => String(r.id ?? '')).filter(Boolean);
  }

  updateConversationMembersHarness(conversationId: string, harness: HarnessId): void {
    this.db.prepare('UPDATE conversation_members SET harness = ? WHERE conversation_id = ?').run(harness, conversationId);
  }

  deleteConversationCascade(conversationId: string): DeleteConversationResult {
    return this.withTransaction(() => executeDeleteConversationCascade(this.db, conversationId));
  }

  upsertConversationRuntimeConfig(conversationId: string, config: ConversationRuntimeConfig): ConversationRuntimeConfig {
    return this.withTransaction(() => {
      const updatedAt = config.updatedAt ?? new Date().toISOString();
      const next: ConversationRuntimeConfig = { ...config, updatedAt };
      this.db.prepare(
        `INSERT INTO conversation_runtime_configs (conversation_id, config_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      ).run(conversationId, JSON.stringify(next), updatedAt);
      this.touchConversation(conversationId, updatedAt);
      return next;
    });
  }

  getConversationRuntimeConfig(conversationId: string): ConversationRuntimeConfig | undefined {
    const row = this.db.prepare('SELECT config_json, updated_at FROM conversation_runtime_configs WHERE conversation_id = ?')
      .get(conversationId) as SqlRow | undefined;
    if (!row) return undefined;
    const parsed = parseJson<ConversationRuntimeConfig>(row.config_json, {});
    return { ...parsed, ...(asOptString(row.updated_at) ? { updatedAt: asOptString(row.updated_at) } : {}) };
  }

  private listMembers(conversationId: string): ConversationMemberRecord[] {
    return this.queryAll('SELECT * FROM conversation_members WHERE conversation_id = ? ORDER BY position ASC', mapMemberRow, conversationId);
  }

  private listAllMembersByConversation(): Map<string, ConversationMemberRecord[]> {
    const byConv = new Map<string, ConversationMemberRecord[]>();
    for (const row of this.db.prepare('SELECT * FROM conversation_members ORDER BY conversation_id ASC, position ASC').all() as SqlRow[]) {
      const m = mapMemberRow(row);
      const list = byConv.get(m.conversationId);
      if (list) list.push(m);
      else byConv.set(m.conversationId, [m]);
    }
    return byConv;
  }

  private listAllRuntimeConfigsByConversation(): Map<string, ConversationRuntimeConfig> {
    const byConv = new Map<string, ConversationRuntimeConfig>();
    for (const row of this.db.prepare('SELECT conversation_id, config_json, updated_at FROM conversation_runtime_configs').all() as SqlRow[]) {
      const convId = asOptString(row.conversation_id);
      if (!convId) continue;
      const parsed = parseJson<ConversationRuntimeConfig>(row.config_json, {});
      byConv.set(convId, { ...parsed, ...(asOptString(row.updated_at) ? { updatedAt: asOptString(row.updated_at) } : {}) });
    }
    return byConv;
  }

  getConversation(conversationId: string): ConversationRecord | undefined {
    return this.queryOne('SELECT * FROM conversations WHERE id = ?',
      (row) => mapConversationBase(row, this.listMembers(conversationId), this.getConversationRuntimeConfig(conversationId)),
      conversationId);
  }

  listConversations(): ConversationRecord[] {
    const membersByConv = this.listAllMembersByConversation();
    const configsByConv = this.listAllRuntimeConfigsByConversation();
    return this.queryAll('SELECT * FROM conversations ORDER BY updated_at DESC', (row) => {
      const id = String(row.id ?? '');
      return mapConversationBase(row, membersByConv.get(id) ?? [], configsByConv.get(id));
    });
  }

  touchConversation(conversationId: string, updatedAt = new Date().toISOString()): void {
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(updatedAt, conversationId);
  }

  updateMemberLastSeenSeq(conversationId: string, partnerId: string, lastSeenSeq: number): void {
    this.db.prepare('UPDATE conversation_members SET last_seen_seq = MAX(last_seen_seq, ?) WHERE conversation_id = ? AND partner_id = ?')
      .run(lastSeenSeq, conversationId, partnerId);
  }

  // Isolated Topic Threads & Partner Scope Sessions
  createThread(input: { id?: string; conversationId: string; threadRootId: string; title: string; createdAt?: string }): TopicThreadRecord {
    const rootRow = this.db.prepare('SELECT conversation_id FROM messages WHERE id = ?').get(input.threadRootId);
    if (!rootRow || String(rootRow.conversation_id) !== input.conversationId) {
      throw new Error(`threadRootId ${input.threadRootId} does not belong to conversation ${input.conversationId}`);
    }
    const now = input.createdAt ?? new Date().toISOString();
    const record: TopicThreadRecord = {
      id: input.id ?? `thr_${randomUUID()}`, conversationId: input.conversationId,
      threadRootId: input.threadRootId, title: input.title, createdAt: now, updatedAt: now,
    };
    this.db.prepare('INSERT INTO threads (id, conversation_id, thread_root_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.id, record.conversationId, record.threadRootId, record.title, record.createdAt, record.updatedAt);
    return record;
  }

  getThread(threadId: string): TopicThreadRecord | undefined {
    return this.queryOne(`${THREAD_WITH_RUNTIME_SQL} WHERE t.id = ?`, mapThreadWithRuntime, threadId);
  }

  listThreads(conversationId: string): TopicThreadRecord[] {
    return this.queryAll(`${THREAD_WITH_RUNTIME_SQL} WHERE t.conversation_id = ? ORDER BY t.created_at ASC`, mapThreadWithRuntime, conversationId);
  }

  upsertPartnerScopeSession(record: Omit<PartnerScopeSessionRecord, 'scopeKey'> & { scopeKey?: string }): PartnerScopeSessionRecord {
    const scopeKey = record.scopeKey ?? buildScopeKey(record.conversationId, record.threadId, record.partnerId);
    const full: PartnerScopeSessionRecord = { ...record, scopeKey };
    this.db.prepare(UPSERT_PARTNER_SCOPE_SESSION_SQL).run(
      full.scopeKey, full.conversationId, full.threadId, full.partnerId, full.harness,
      full.daemonSessionId, full.externalSessionId ?? null,
      resolveScopeAgyAccountId(full.harness, full.agyAccountId),
      full.runtimeEpochSha256, serializeLaunchCommand(full.launchCommand), full.updatedAt,
    );
    return full;
  }

  getPartnerScopeSession(conversationId: string, threadId: string | null, partnerId: string): PartnerScopeSessionRecord | undefined {
    return this.queryOne('SELECT * FROM partner_thread_sessions WHERE scope_key = ?', mapScopeSessionRow, buildScopeKey(conversationId, threadId, partnerId));
  }

  getPartnerScopeSessionByDaemonId(daemonSessionId: string): PartnerScopeSessionRecord | undefined {
    return this.queryOne('SELECT * FROM partner_thread_sessions WHERE daemon_session_id = ?', mapScopeSessionRow, daemonSessionId);
  }

  listPartnerScopeSessions(conversationId?: string): PartnerScopeSessionRecord[] {
    const sql = conversationId
      ? 'SELECT * FROM partner_thread_sessions WHERE conversation_id = ? ORDER BY updated_at DESC'
      : 'SELECT * FROM partner_thread_sessions ORDER BY updated_at DESC';
    return conversationId ? this.queryAll(sql, mapScopeSessionRow, conversationId) : this.queryAll(sql, mapScopeSessionRow);
  }

  private requireMessageThread(conversationId: string, threadId?: string | null) {
    if (threadId == null) return null;
    if (this.getThread(threadId)?.conversationId !== conversationId) throw new Error(`Thread ${threadId} does not belong to conversation ${conversationId}`);
    return threadId;
  }

  // Messages (Main Chat vs Thread Hard-Isolated)
  appendMessage(input: {
    id?: string; streamSeq: number; conversationId: string; threadId?: string | null;
    senderKind: SenderKind; senderId: string; content: string; mentions?: string[];
    clientMsgId?: string; turnId?: string; meta?: Record<string, unknown>; createdAt?: string;
  }): { message: ChatMessageRecord; deduplicated: boolean } {
    return this.withTransaction(() => {
      if (input.clientMsgId) {
        const existing = this.getMessageByClientMsgId(input.conversationId, input.clientMsgId);
        if (existing) return { message: existing, deduplicated: true };
      }
      const threadId = this.requireMessageThread(input.conversationId, input.threadId);
      const id = input.id ?? `msg_${randomUUID()}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const mentions = input.mentions ?? [];
      const res = this.db.prepare(
        `INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id,
           content, mentions_json, client_msg_id, turn_id, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, input.streamSeq, input.conversationId, threadId, input.senderKind, input.senderId,
        input.content, JSON.stringify(mentions), input.clientMsgId ?? null, input.turnId ?? null,
        input.meta ? JSON.stringify(input.meta) : null, createdAt,
      );
      this.touchConversation(input.conversationId, createdAt);
      return {
        deduplicated: false,
        message: {
          rowId: Number(res.lastInsertRowid), id, streamSeq: input.streamSeq, conversationId: input.conversationId,
          threadId, senderKind: input.senderKind, senderId: input.senderId, content: input.content,
          mentions, clientMsgId: input.clientMsgId, turnId: input.turnId, meta: input.meta, createdAt,
        },
      };
    });
  }

  getMessageById(messageId: string): ChatMessageRecord | undefined {
    return this.queryOne('SELECT * FROM messages WHERE id = ?', mapMessageRow, messageId);
  }

  getMessageByClientMsgId(conversationId: string, clientMsgId: string): ChatMessageRecord | undefined {
    return this.queryOne('SELECT * FROM messages WHERE conversation_id = ? AND client_msg_id = ?', mapMessageRow, conversationId, clientMsgId);
  }

  private messagePageQuery(input: ListMessagesInput) {
    const threadId = input.threadId ?? null;
    const args: SQLInputValue[] = threadId === null ? [input.conversationId] : [input.conversationId, threadId];
    const clauses = ['conversation_id = ?', threadId === null ? 'thread_id IS NULL' : 'thread_id = ?'];
    const reverseMode = input.beforeRowId !== undefined || input.latest === true;
    if (input.beforeRowId !== undefined) { clauses.push('row_id < ?'); args.push(input.beforeRowId); }
    const effectiveAfter = input.afterRowId ?? (reverseMode ? undefined : 0);
    if (effectiveAfter !== undefined) { clauses.push('row_id > ?'); args.push(effectiveAfter); }
    const order = reverseMode ? 'DESC' : 'ASC';
    return { clauses, args, order, reverseMode };
  }

  listMessagesPage(input: ListMessagesInput): MessagesPageResult {
    const { clauses, args, order, reverseMode } = this.messagePageQuery(input);
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
    const rows = this.queryAll(
      `SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY row_id ${order} LIMIT ?`,
      mapMessageRow, ...args, limit + 1,
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const messages = reverseMode ? pageRows.reverse() : pageRows;
    return {
      messages,
      hasMore,
      oldestRowId: messages[0]?.rowId ?? null,
      newestRowId: messages[messages.length - 1]?.rowId ?? null,
    };
  }

  listMessages(input: ListMessagesInput): ChatMessageRecord[] {
    return this.listMessagesPage(input).messages;
  }

  // Permission Tickets, Task Handoffs, Routines & Durable Stream Replay
  upsertPermissionTicket(ticket: PermissionTicketRecord): PermissionTicketRecord {
    this.db.prepare(
      `INSERT INTO permission_tickets (request_id, daemon_session_id, conversation_id, thread_id, partner_id,
         tool_name, summary, options_json, questions_json, status, selected_option_id, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(request_id) DO UPDATE SET
         questions_json = COALESCE(excluded.questions_json, permission_tickets.questions_json),
         status = excluded.status, selected_option_id = excluded.selected_option_id, resolved_at = excluded.resolved_at`,
    ).run(
      ticket.requestId, ticket.daemonSessionId, ticket.conversationId, ticket.threadId, ticket.partnerId,
      ticket.toolName, ticket.summary, JSON.stringify(ticket.options), ticket.questions?.length ? JSON.stringify(ticket.questions) : null,
      ticket.status, ticket.selectedOptionId ?? null, ticket.createdAt, ticket.resolvedAt ?? null,
    );
    return ticket;
  }

  getPermissionTicket(requestId: string): PermissionTicketRecord | undefined {
    return this.queryOne('SELECT * FROM permission_tickets WHERE request_id = ?', mapPermissionTicketRow, requestId);
  }

  listPendingPermissionTickets(conversationId?: string): PermissionTicketRecord[] {
    const sql = conversationId
      ? "SELECT * FROM permission_tickets WHERE status = 'pending' AND conversation_id = ? ORDER BY created_at ASC"
      : "SELECT * FROM permission_tickets WHERE status = 'pending' ORDER BY created_at ASC";
    return conversationId ? this.queryAll(sql, mapPermissionTicketRow, conversationId) : this.queryAll(sql, mapPermissionTicketRow);
  }

  resolvePermissionTicket(
    requestId: string,
    resolution: { status: 'selected' | 'cancelled'; selectedOptionId?: string; resolvedAt?: string },
  ): PermissionTicketRecord {
    const res = this.db.prepare('UPDATE permission_tickets SET status = ?, selected_option_id = ?, resolved_at = ? WHERE request_id = ?')
      .run(resolution.status, resolution.selectedOptionId ?? null, resolution.resolvedAt ?? new Date().toISOString(), requestId);
    if (Number(res.changes) === 0) throw new Error(`Permission ticket not found: ${requestId}`);
    return this.getPermissionTicket(requestId)!;
  }

  createTaskHandoff(handoff: TaskHandoffRecord): TaskHandoffRecord {
    this.db.prepare(
      `INSERT INTO task_handoffs (handoff_id, conversation_id, thread_id, from_partner_id, to_partner_id,
         objective, delivery_mode, status, wake_kind, queued_message_id, result_summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      handoff.handoffId, handoff.conversationId, handoff.threadId, handoff.fromPartnerId, handoff.toPartnerId,
      handoff.objective, handoff.deliveryMode, handoff.status, handoff.wakeKind ?? null,
      handoff.queuedMessageId ?? null, handoff.resultSummary ?? null, handoff.createdAt, handoff.updatedAt,
    );
    return handoff;
  }

  getTaskHandoff(handoffId: string): TaskHandoffRecord | undefined { return this.queryOne('SELECT * FROM task_handoffs WHERE handoff_id = ?', mapHandoffRow, handoffId); }

  updateTaskHandoff(
    handoffId: string,
    patch: { status?: TaskHandoffStatus; wakeKind?: WakeKind; queuedMessageId?: string; resultSummary?: string; updatedAt?: string },
  ): TaskHandoffRecord {
    const existing = this.getTaskHandoff(handoffId);
    if (!existing) throw new Error(`Task handoff not found: ${handoffId}`);
    const next: TaskHandoffRecord = { ...existing, ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() };
    this.db.prepare(
      'UPDATE task_handoffs SET status = ?, wake_kind = ?, queued_message_id = ?, result_summary = ?, updated_at = ? WHERE handoff_id = ?',
    ).run(next.status, next.wakeKind ?? null, next.queuedMessageId ?? null, next.resultSummary ?? null, next.updatedAt, handoffId);
    return next;
  }

  listTaskHandoffs(conversationId: string): TaskHandoffRecord[] { return this.queryAll('SELECT * FROM task_handoffs WHERE conversation_id = ? ORDER BY created_at ASC', mapHandoffRow, conversationId); }

  createRoutine(routine: RoutineRecord): RoutineRecord {
    this.db.prepare(
      `INSERT INTO routines (id, name, partner_id, harness, conversation_id, thread_id, prompt,
         schedule_kind, interval_ms, cron_expr, enabled, persistent_session, silent_when_idle,
         last_run_at, next_run_at, last_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      routine.id, routine.name, routine.partnerId, routine.harness, routine.conversationId, routine.threadId,
      routine.prompt, routine.scheduleKind, routine.intervalMs ?? null, routine.cronExpr ?? null,
      routine.enabled ? 1 : 0, routine.persistentSession ? 1 : 0, routine.silentWhenIdle ? 1 : 0,
      routine.lastRunAt ?? null, routine.nextRunAt ?? null, routine.lastStatus ?? null, routine.createdAt, routine.updatedAt,
    );
    return routine;
  }

  getRoutine(routineId: string): RoutineRecord | undefined { return this.queryOne('SELECT * FROM routines WHERE id = ?', mapRoutineRow, routineId); }
  listRoutines(): RoutineRecord[] { return this.queryAll('SELECT * FROM routines ORDER BY created_at ASC', mapRoutineRow); }

  private mergeRoutine(existing: RoutineRecord, patch: UpdateRoutineInput & { updatedAt?: string }): RoutineRecord {
    return {
      ...existing, ...patch,
      partnerId: patch.partnerId ?? existing.partnerId, conversationId: patch.conversationId ?? existing.conversationId,
      threadId: patch.threadId !== undefined ? patch.threadId : existing.threadId, updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
  }
  updateRoutine(routineId: string, patch: UpdateRoutineInput & { updatedAt?: string }): RoutineRecord {
    const existing = this.getRoutine(routineId);
    if (!existing) throw new Error(`Routine not found: ${routineId}`);
    const next = this.mergeRoutine(existing, patch);
    this.db.prepare(
      `UPDATE routines SET name = ?, partner_id = ?, harness = ?, conversation_id = ?, thread_id = ?, prompt = ?,
         schedule_kind = ?, interval_ms = ?, cron_expr = ?, enabled = ?, persistent_session = ?,
         silent_when_idle = ?, last_run_at = ?, next_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?`,
    ).run(
      next.name, next.partnerId, next.harness, next.conversationId, next.threadId, next.prompt, next.scheduleKind,
      next.intervalMs ?? null, next.cronExpr ?? null, next.enabled ? 1 : 0, next.persistentSession ? 1 : 0,
      next.silentWhenIdle ? 1 : 0, next.lastRunAt ?? null, next.nextRunAt ?? null, next.lastStatus ?? null, next.updatedAt, routineId,
    );
    return next;
  }

  deleteRoutine(routineId: string): boolean { return Number(this.db.prepare('DELETE FROM routines WHERE id = ?').run(routineId).changes) > 0; }

  appendStreamEvent(input: {
    conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload;
  }): DaemonStreamEnvelope {
    const timestamp = input.timestamp ?? new Date().toISOString();
    const res = this.db.prepare('INSERT INTO stream_events (conversation_id, thread_id, timestamp, payload_json) VALUES (?, ?, ?, ?)')
      .run(input.conversationId ?? null, input.threadId ?? null, timestamp, JSON.stringify(input.payload));
    if (++this.#writesSinceMaintenance >= 500) { this.#writesSinceMaintenance = 0; this.checkpointAndShrink('PASSIVE'); }
    return { seq: Number(res.lastInsertRowid), conversationId: input.conversationId, threadId: input.threadId, timestamp, payload: input.payload };
  }

  listStreamEventsAfter(afterSeq: number, conversationId?: string, limit = 500): DaemonStreamEnvelope[] {
    const sql = conversationId
      ? 'SELECT * FROM stream_events WHERE seq > ? AND conversation_id = ? ORDER BY seq ASC LIMIT ?'
      : 'SELECT * FROM stream_events WHERE seq > ? ORDER BY seq ASC LIMIT ?';
    const args: SQLInputValue[] = conversationId ? [afterSeq, conversationId, limit] : [afterSeq, limit];
    return this.queryAll(sql, (row) => mapStreamEventRow(row, true), ...args);
  }

  getLatestStreamSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM stream_events').get();
    return row ? asNumber(row.latest_seq) : 0;
  }
}
