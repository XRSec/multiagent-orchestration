/**
 * Purpose: SQLite persistence store for pre-turn workspace file snapshots, rewind truncation, and conversation fork copying.
 * Context: Shares DaemonSqliteStore's DatabaseSync connection to manage turn_file_snapshots, messages, and blackboard history atomically.
 * Exports/Usage: Export TurnSnapshotStore, TurnFileSnapshotRecord, SnapshotDirtyFileEntry, and helper result types.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), ./schema.ts, and ../contracts.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ChatMessageRecord } from '../contracts.ts';
import { asNumber, asOptString, asString, mapMessageRow, parseJson, type SqlRow } from './schema.ts';
import { withImmediateTransaction } from './sqlite-maintenance.ts';

export type SnapshotDirtyFileStatus = 'modified' | 'added' | 'deleted' | 'untracked';
export type SnapshotSkipReason = 'too_large' | 'binary' | 'unreadable';

export interface SnapshotDirtyFileEntry {
  readonly path: string;
  readonly status: SnapshotDirtyFileStatus;
  readonly contentBase64: string | null;
  readonly skippedReason?: SnapshotSkipReason;
}

export interface TurnFileSnapshotRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly userMessageId: string;
  readonly messageRowId: number;
  readonly cwd: string;
  readonly repoRoot: string | null;
  readonly isGit: boolean;
  readonly gitHeadSha: string | null;
  readonly gitRef?: string | null;
  readonly gitRepoRoot?: string | null;
  readonly dirtyFiles: readonly SnapshotDirtyFileEntry[];
  readonly createdAt: string;
}

export interface SaveTurnSnapshotInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly userMessageId: string;
  readonly messageRowId: number;
  readonly cwd: string;
  readonly repoRoot: string | null;
  readonly isGit: boolean;
  readonly gitHeadSha: string | null;
  readonly gitRef?: string | null;
  readonly gitRepoRoot?: string | null;
  readonly dirtyFiles: readonly SnapshotDirtyFileEntry[];
}

export interface TruncateConversationResult {
  readonly removedMessages: ChatMessageRecord[];
  readonly removedMessageIds: string[];
}

const TURN_SNAPSHOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS turn_file_snapshots (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  user_message_id TEXT NOT NULL,
  message_row_id INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  repo_root TEXT,
  is_git INTEGER NOT NULL DEFAULT 0,
  git_head_sha TEXT,
  git_ref TEXT,
  git_repo_root TEXT,
  dirty_files_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id, user_message_id)
);

CREATE INDEX IF NOT EXISTS idx_turn_snapshots_conv_row
  ON turn_file_snapshots(conversation_id, message_row_id);
`;

function mapSnapshotRow(row: SqlRow): TurnFileSnapshotRecord {
  return {
    id: asString(row.id),
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    userMessageId: asString(row.user_message_id),
    messageRowId: asNumber(row.message_row_id),
    cwd: asString(row.cwd),
    repoRoot: asOptString(row.repo_root) ?? null,
    isGit: asNumber(row.is_git) === 1,
    gitHeadSha: asOptString(row.git_head_sha) ?? null,
    gitRef: asOptString(row.git_ref) ?? null,
    gitRepoRoot: asOptString(row.git_repo_root) ?? null,
    dirtyFiles: parseJson<SnapshotDirtyFileEntry[]>(row.dirty_files_json, []),
    createdAt: asString(row.created_at),
  };
}

function threadWhereSql(threadId: string | null): { clause: string; args: SQLInputValue[] } {
  return threadId === null
    ? { clause: 'thread_id IS NULL', args: [] }
    : { clause: 'thread_id = ?', args: [threadId] };
}

function collectMessageAndTurnIds(messages: readonly ChatMessageRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    ids.add(m.id);
    if (m.turnId) ids.add(m.turnId);
  }
  return ids;
}

export class TurnSnapshotStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(TURN_SNAPSHOT_SCHEMA_SQL);
    this.ensureSnapshotColumns();
  }

  private ensureSnapshotColumns(): void {
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(turn_file_snapshots)').all() as SqlRow[]).map((r) => asString(r.name)),
    );
    if (!cols.has('git_ref')) this.db.exec('ALTER TABLE turn_file_snapshots ADD COLUMN git_ref TEXT;');
    if (!cols.has('git_repo_root')) this.db.exec('ALTER TABLE turn_file_snapshots ADD COLUMN git_repo_root TEXT;');
  }

  saveSnapshot(input: SaveTurnSnapshotInput): TurnFileSnapshotRecord {
    const id = `snap_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO turn_file_snapshots (
           id, conversation_id, thread_id, user_message_id, message_row_id,
           cwd, repo_root, is_git, git_head_sha, git_ref, git_repo_root, dirty_files_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, user_message_id) DO UPDATE SET
           message_row_id = excluded.message_row_id,
           cwd = excluded.cwd,
           repo_root = excluded.repo_root,
           is_git = excluded.is_git,
           git_head_sha = excluded.git_head_sha,
           git_ref = excluded.git_ref,
           git_repo_root = excluded.git_repo_root,
           dirty_files_json = excluded.dirty_files_json`,
      )
      .run(
        id, input.conversationId, input.threadId, input.userMessageId, input.messageRowId,
        input.cwd, input.repoRoot, input.isGit ? 1 : 0, input.gitHeadSha,
        input.gitRef ?? null, input.gitRepoRoot ?? null,
        JSON.stringify(input.dirtyFiles), createdAt,
      );
    return this.getSnapshot(input.conversationId, input.userMessageId)!;
  }

  getSnapshot(conversationId: string, userMessageId: string): TurnFileSnapshotRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM turn_file_snapshots WHERE conversation_id = ? AND user_message_id = ?')
      .get(conversationId, userMessageId) as SqlRow | undefined;
    return row ? mapSnapshotRow(row) : undefined;
  }

  findCutoffSnapshot(
    conversationId: string,
    threadId: string | null,
    target: { rowId: number; senderKind: string },
    includeTarget: boolean,
  ): TurnFileSnapshotRecord | undefined {
    const tw = threadWhereSql(threadId);
    let sql: string;
    if (!includeTarget && target.senderKind !== 'user') {
      sql = `SELECT * FROM turn_file_snapshots WHERE conversation_id = ? AND ${tw.clause} AND message_row_id > ? ORDER BY message_row_id ASC LIMIT 1`;
    } else if (target.senderKind !== 'user' && includeTarget) {
      sql = `SELECT * FROM turn_file_snapshots WHERE conversation_id = ? AND ${tw.clause} AND message_row_id <= ? ORDER BY message_row_id DESC LIMIT 1`;
    } else {
      sql = `SELECT * FROM turn_file_snapshots WHERE conversation_id = ? AND ${tw.clause} AND message_row_id >= ? ORDER BY message_row_id ASC LIMIT 1`;
    }
    const row = this.db.prepare(sql).get(conversationId, ...tw.args, target.rowId) as SqlRow | undefined;
    return row ? mapSnapshotRow(row) : undefined;
  }

  listMessagesInScope(conversationId: string, threadId: string | null): ChatMessageRecord[] {
    const tw = threadWhereSql(threadId);
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE conversation_id = ? AND ${tw.clause} ORDER BY row_id ASC`)
      .all(conversationId, ...tw.args) as SqlRow[];
    return rows.map(mapMessageRow);
  }

  listBlackboardTouchedFiles(conversationId: string, removedIds: ReadonlySet<string>, cutoffCreatedAt?: string, threadId?: string | null): string[] {
    const rows = this.db
      .prepare('SELECT raw_message_id, touched_files_json, created_at FROM group_blackboard_entries WHERE conversation_id = ? AND thread_id IS ? ORDER BY entry_seq ASC')
      .all(conversationId, threadId ?? null) as SqlRow[];
    const files = new Set<string>();
    for (const row of rows) {
      const rawId = asOptString(row.raw_message_id);
      const createdAt = asString(row.created_at);
      const matchesRemoved = Boolean(rawId && removedIds.has(rawId));
      const matchesTime = Boolean(!rawId && cutoffCreatedAt && createdAt >= cutoffCreatedAt);
      if (!matchesRemoved && !matchesTime) continue;
      addTouchedFiles(files, row);
    }
    return [...files];
  }

  truncateConversationAtMessage(input: {
    conversationId: string;
    threadId: string | null;
    targetRowId: number;
    includeTarget: boolean;
  }): TruncateConversationResult {
    return withImmediateTransaction(this.db, () => {
      const allMsgs = this.listMessagesInScope(input.conversationId, input.threadId);
      const keptMsgs = allMsgs.filter((m) => (input.includeTarget ? m.rowId < input.targetRowId : m.rowId <= input.targetRowId));
      const removedMsgs = allMsgs.filter((m) => (input.includeTarget ? m.rowId >= input.targetRowId : m.rowId > input.targetRowId));
      if (removedMsgs.length === 0) return { removedMessages: [], removedMessageIds: [] };

      const tw = threadWhereSql(input.threadId);
      const op = input.includeTarget ? '>=' : '>';
      this.db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND ${tw.clause} AND row_id ${op} ?`)
        .run(input.conversationId, ...tw.args, input.targetRowId);
      this.db.prepare(`DELETE FROM turn_file_snapshots WHERE conversation_id = ? AND ${tw.clause} AND message_row_id ${op} ?`)
        .run(input.conversationId, ...tw.args, input.targetRowId);
      this.pruneBlackboardEntriesAfterRewind(input.conversationId, input.threadId, keptMsgs, removedMsgs);
      return { removedMessages: removedMsgs, removedMessageIds: removedMsgs.map((m) => m.id) };
    });
  }

  private pruneBlackboardEntriesAfterRewind(
    conversationId: string,
    threadId: string | null,
    keptMsgs: readonly ChatMessageRecord[],
    removedMsgs: readonly ChatMessageRecord[],
  ): void {
    const removedIds = collectMessageAndTurnIds(removedMsgs);
    const keptIds = collectMessageAndTurnIds(keptMsgs);
    const lastKeptTime = keptMsgs[keptMsgs.length - 1]?.createdAt;
    const firstRemovedTime = removedMsgs[0]?.createdAt;
    const rows = this.db
      .prepare('SELECT id, raw_message_id, created_at FROM group_blackboard_entries WHERE conversation_id = ? AND thread_id IS ?')
      .all(conversationId, threadId) as SqlRow[];
    const deleteStmt = this.db.prepare('DELETE FROM group_blackboard_entries WHERE id = ?');
    for (const row of rows) {
      const id = asString(row.id);
      const rawId = asOptString(row.raw_message_id);
      const createdAt = asString(row.created_at);
      if (rawId && removedIds.has(rawId)) { deleteStmt.run(id); continue; }
      if (rawId && keptIds.has(rawId)) continue;
      const afterKept = isAfterRewind(createdAt, lastKeptTime, firstRemovedTime);
      if (afterKept) deleteStmt.run(id);
    }
  }

  copyForkedConversationData(input: {
    sourceConversationId: string;
    sourceThreadId: string | null;
    targetRowId: number;
    targetCreatedAt: string;
    newConversationId: string;
  }): { copiedMessageCount: number; copiedEntryCount: number; latestEntrySeq: number } {
    return withImmediateTransaction(this.db, () => {
      const allMsgs = this.listMessagesInScope(input.sourceConversationId, input.sourceThreadId);
      const keptMsgs = allMsgs.filter((m) => m.rowId <= input.targetRowId);
      const keptTurnIds = new Set(keptMsgs.map((m) => m.turnId).filter((v): v is string => Boolean(v)));
      const removedIds = collectMessageAndTurnIds(allMsgs.filter((m) => m.rowId > input.targetRowId));
      const msgIdMap = this.copyForkedMessages(keptMsgs, input.newConversationId);
      const { copiedEntryCount, latestEntrySeq } = this.copyForkedBlackboardEntries(
        input.sourceConversationId, input.newConversationId, input.targetCreatedAt, msgIdMap, keptTurnIds, removedIds, input.sourceThreadId,
      );
      this.copyForkedBlackboardDigests(input.sourceConversationId, input.newConversationId);
      return { copiedMessageCount: keptMsgs.length, copiedEntryCount, latestEntrySeq };
    });
  }

  private copyForkedMessages(keptMsgs: readonly ChatMessageRecord[], newConversationId: string): Map<string, string> {
    const msgIdMap = new Map<string, string>();
    const insertMsg = this.db.prepare(
      `INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id,
         content, mentions_json, client_msg_id, turn_id, meta_json, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    for (const m of keptMsgs) {
      const newId = `msg_${randomUUID()}`;
      msgIdMap.set(m.id, newId);
      insertMsg.run(
        newId, m.streamSeq, newConversationId, m.senderKind, m.senderId, m.content,
        JSON.stringify(m.mentions), m.turnId ?? null, m.meta ? JSON.stringify(m.meta) : null, m.createdAt,
      );
    }
    return msgIdMap;
  }

  private copyForkedBlackboardEntries(
    sourceConversationId: string,
    newConversationId: string,
    targetCreatedAt: string,
    msgIdMap: ReadonlyMap<string, string>,
    keptTurnIds: ReadonlySet<string>,
    removedIds: ReadonlySet<string>, sourceThreadId: string | null,
  ): { copiedEntryCount: number; latestEntrySeq: number } {
    const rows = this.db
      .prepare('SELECT * FROM group_blackboard_entries WHERE conversation_id = ? AND (thread_id IS NULL OR thread_id = ?) ORDER BY entry_seq ASC')
      .all(sourceConversationId, sourceThreadId) as SqlRow[];
    const insertEntry = this.db.prepare(
      `INSERT INTO group_blackboard_entries (id, conversation_id, entry_seq, actor_id, summary, cwd, fact,
         inferred_intent, raw_message_id, raw_bytes, touched_files_json, archived, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let seq = 0;
    for (const row of rows) {
      const rawId = asOptString(row.raw_message_id) ?? null;
      const createdAt = asString(row.created_at);
      if (rawId && removedIds.has(rawId)) continue;
      const isKeptById = isForkedEntry(rawId, msgIdMap, keptTurnIds);
      if (!isKeptById && createdAt > targetCreatedAt) continue;
      seq += 1;
      const remappedRawId = remapRawId(rawId, msgIdMap);
      insertEntry.run(
        `bb_e_${randomUUID()}`, newConversationId, seq, asString(row.actor_id), asString(row.summary),
        asOptString(row.cwd) ?? null, asOptString(row.fact) ?? null, asOptString(row.inferred_intent) ?? null,
        remappedRawId, asNumber(row.raw_bytes), asString(row.touched_files_json), asNumber(row.archived), createdAt,
      );
    }
    return { copiedEntryCount: seq, latestEntrySeq: seq };
  }

  private copyForkedBlackboardDigests(sourceConversationId: string, newConversationId: string): void {
    const rows = this.db
      .prepare("SELECT * FROM group_blackboard_digests WHERE scope_type = 'group' AND conversation_id = ? AND status = 'active'")
      .all(sourceConversationId) as SqlRow[];
    const insertDigest = this.db.prepare(
      `INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, superseded_by, updated_at)
       VALUES (?, 'group', ?, ?, ?, 'active', NULL, ?)`,
    );
    for (const row of rows) {
      insertDigest.run(`bb_d_${randomUUID()}`, newConversationId, asString(row.key_id), asString(row.content), asString(row.updated_at));
    }
  }
}

function isAfterRewind(createdAt: string, lastKept?: string, firstRemoved?: string) {
  return lastKept ? createdAt > lastKept : Boolean(firstRemoved && createdAt >= firstRemoved);
}

function isForkedEntry(id: string | null, messages: ReadonlyMap<string, string>, turns: ReadonlySet<string>) {
  return Boolean(id && (messages.has(id) || turns.has(id)));
}

function remapRawId(id: string | null, messages: ReadonlyMap<string, string>) {
  return id ? (messages.get(id) ?? id) : null;
}

function addTouchedFiles(files: Set<string>, row: SqlRow) {
  for (const file of parseJson<string[]>(row.touched_files_json, [])) {
    if (typeof file === 'string' && file.trim()) files.add(file.trim());
  }
}
