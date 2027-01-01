/**
 * Purpose: SQLite persistence store and pure path-lease arbitration for Track T77 Group Lead dispatch jobs and worker questions.
 * Context: Shares the daemon DatabaseSync connection without mutating core sqlite-store.ts schema.
 * Exports/Usage: Export DispatchJobStore, normalizeLeasePath, pathsOverlap, and findConflictingJobs.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), ../contracts-dispatch.ts.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { resolveDispatchJobInConversation } from './dispatch-job-prefix.ts';
import type {
  DispatchJobDelivery,
  DispatchJobMode,
  DispatchJobRecord,
  DispatchJobStatus,
  DispatchJobTargetKind,
  DispatchWakePolicy,
  WorkerQuestionRecord,
  WorkerQuestionStatus,
} from '../contracts-dispatch.ts';

type SqlRow = Record<string, unknown>;

const DISPATCH_JOB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_dispatch_jobs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  cwd TEXT NOT NULL,
  parent_partner_id TEXT NOT NULL,
  target_partner_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  run_id TEXT,
  mode TEXT NOT NULL,
  write_paths_json TEXT NOT NULL DEFAULT '[]',
  delivery TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  affair_key TEXT,
  wave_id TEXT DEFAULT NULL,
  wake_policy TEXT NOT NULL DEFAULT 'each',
  blocked_by_json TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 100,
  result_summary TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_group_dispatch_jobs_conv
  ON group_dispatch_jobs(conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_group_dispatch_jobs_cwd_status
  ON group_dispatch_jobs(cwd, status, priority ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_group_dispatch_jobs_run_id
  ON group_dispatch_jobs(run_id);

CREATE TABLE IF NOT EXISTS group_worker_questions (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  from_partner_id TEXT NOT NULL,
  to_lead_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  answer TEXT,
  granted_paths_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_group_worker_questions_conv
  ON group_worker_questions(conversation_id, status, created_at ASC);
`;

export function normalizeLeasePath(raw: string): string {
  const collapsed = raw.replace(/\\/g, '/').trim().replace(/\/+/g, '/');
  const stripped = collapsed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!stripped || stripped === '.' || stripped === '*' || stripped === '**') {
    return '*';
  }
  return stripped;
}

export function normalizeLeasePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const norm = normalizeLeasePath(raw);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeLeasePath(a);
  const nb = normalizeLeasePath(b);
  if (na === '*' || nb === '*') return true;
  if (na === nb) return true;
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

export function findConflictingJobs(
  candidatePaths: readonly string[],
  activeJobs: readonly DispatchJobRecord[],
  excludeJobId?: string,
): DispatchJobRecord[] {
  if (candidatePaths.length === 0) return [];
  const conflicts: DispatchJobRecord[] = [];
  for (const job of activeJobs) {
    if (excludeJobId && job.id === excludeJobId) continue;
    if (job.mode !== 'write') continue;
    if (job.status !== 'running' && job.status !== 'waiting_lead_answer') continue;
    const heldPaths = job.writePaths.length > 0 ? job.writePaths : ['*'];
    const overlaps = candidatePaths.some((cp) => heldPaths.some((hp) => pathsOverlap(cp, hp)));
    if (overlaps) conflicts.push(job);
  }
  return conflicts;
}

export function normalizeDispatchThreadId(threadId?: string | null): string | null {
  const trimmed = threadId?.trim();
  return trimmed ? trimmed : null;
}

function asOptString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseWakePolicy(value: unknown): DispatchWakePolicy {
  if (value === 'on_error_or_wave_idle' || value === 'never') return value;
  return 'each';
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function mapJobRow(row: SqlRow): DispatchJobRecord {
  const priority = typeof row.priority === 'number' && Number.isFinite(row.priority) ? row.priority : 100;
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    threadId: asOptString(row.thread_id),
    cwd: String(row.cwd),
    parentPartnerId: String(row.parent_partner_id),
    targetPartnerId: String(row.target_partner_id),
    targetKind: String(row.target_kind) as DispatchJobTargetKind,
    runId: asOptString(row.run_id),
    ...(row.partner_turn_id ? { partnerTurnId: String(row.partner_turn_id) } : {}),
    ...(row.launch_json ? { launch: JSON.parse(String(row.launch_json)) } : {}),
    mode: String(row.mode) as DispatchJobMode,
    writePaths: parseStringArray(row.write_paths_json),
    delivery: String(row.delivery) as DispatchJobDelivery,
    status: String(row.status) as DispatchJobStatus,
    title: String(row.title),
    brief: String(row.brief),
    affairKey: asOptString(row.affair_key),
    waveId: asOptString(row.wave_id),
    wakePolicy: parseWakePolicy(row.wake_policy),
    blockedByJobIds: parseStringArray(row.blocked_by_json),
    priority,
    resultSummary: asOptString(row.result_summary),
    errorMessage: asOptString(row.error_message),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: asOptString(row.completed_at),
  };
}

function mapQuestionRow(row: SqlRow): WorkerQuestionRecord {
  return {
    id: String(row.id),
    jobId: asOptString(row.job_id),
    conversationId: String(row.conversation_id),
    threadId: asOptString(row.thread_id),
    fromPartnerId: String(row.from_partner_id),
    toLeadId: String(row.to_lead_id),
    question: String(row.question),
    context: asOptString(row.context),
    options: parseStringArray(row.options_json),
    status: String(row.status) as WorkerQuestionStatus,
    answer: asOptString(row.answer),
    grantedPaths: parseStringArray(row.granted_paths_json),
    createdAt: String(row.created_at),
    answeredAt: asOptString(row.answered_at),
  };
}

export interface CreateDispatchJobInput {
  readonly launch?: DispatchJobRecord['launch'];
  readonly id?: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly cwd: string;
  readonly parentPartnerId: string;
  readonly targetPartnerId: string;
  readonly targetKind: DispatchJobTargetKind;
  readonly runId?: string | null;
  readonly mode: DispatchJobMode;
  readonly writePaths?: readonly string[];
  readonly delivery: DispatchJobDelivery;
  readonly status: DispatchJobStatus;
  readonly title: string;
  readonly brief: string;
  readonly affairKey?: string | null;
  readonly waveId?: string | null;
  readonly wakePolicy?: DispatchWakePolicy;
  readonly blockedByJobIds?: readonly string[];
  readonly priority?: number;
  readonly resultSummary?: string | null;
  readonly errorMessage?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly completedAt?: string | null;
}

export interface UpdateDispatchJobPatch {
  readonly partnerTurnId?: string;
  readonly runId?: string | null;
  readonly mode?: DispatchJobMode;
  readonly writePaths?: readonly string[];
  readonly status?: DispatchJobStatus;
  readonly brief?: string;
  readonly blockedByJobIds?: readonly string[];
  readonly priority?: number;
  readonly resultSummary?: string | null;
  readonly errorMessage?: string | null;
  readonly updatedAt?: string;
  readonly completedAt?: string | null;
}

export interface CreateWorkerQuestionInput {
  readonly id?: string;
  readonly jobId?: string | null;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly fromPartnerId: string;
  readonly toLeadId: string;
  readonly question: string;
  readonly context?: string | null;
  readonly options?: readonly string[];
  readonly createdAt?: string;
}

function buildJobPatchColumns(patch: UpdateDispatchJobPatch, nowIso: string): {
  clauses: string[];
  values: SQLInputValue[];
} {
  const clauses: string[] = ['updated_at = ?'];
  const values: SQLInputValue[] = [patch.updatedAt ?? nowIso];
  const entries: Array<[string, SQLInputValue | undefined]> = [
    ['partner_turn_id', patch.partnerTurnId],
    ['run_id', patch.runId],
    ['mode', patch.mode],
    ['write_paths_json', patch.writePaths !== undefined ? JSON.stringify(normalizeLeasePaths(patch.writePaths)) : undefined],
    ['status', patch.status],
    ['brief', patch.brief],
    ['blocked_by_json', patch.blockedByJobIds !== undefined ? JSON.stringify([...patch.blockedByJobIds]) : undefined],
    ['priority', patch.priority],
    ['result_summary', patch.resultSummary],
    ['error_message', patch.errorMessage],
    ['completed_at', patch.completedAt],
  ];
  for (const [col, val] of entries) {
    if (val !== undefined) {
      clauses.push(`${col} = ?`);
      values.push(val);
    }
  }
  return { clauses, values };
}

function optVal<T>(value: T | undefined | null, fallback: T | null = null): T | null {
  return value === undefined ? fallback : value;
}

function buildCreateJobRowParams(id: string, input: CreateDispatchJobInput, now: string, updatedAt: string): SQLInputValue[] {
  const writePaths = normalizeLeasePaths(input.writePaths ?? []);
  const blockedBy = [...(input.blockedByJobIds ?? [])];
  const waveId = input.waveId?.trim() || null;
  return [
    id, input.conversationId, normalizeDispatchThreadId(input.threadId), path.resolve(input.cwd),
    input.parentPartnerId, input.targetPartnerId, input.targetKind,
    optVal(input.runId), input.mode, JSON.stringify(writePaths), input.delivery,
    input.status, input.title, input.brief, optVal(input.affairKey),
    waveId, input.wakePolicy ?? 'each',
    JSON.stringify(blockedBy), input.priority ?? 100,
    optVal(input.resultSummary), optVal(input.errorMessage),
    now, updatedAt, optVal(input.completedAt), input.launch ? JSON.stringify(input.launch) : null,
  ];
}

export class DispatchJobStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(DISPATCH_JOB_SCHEMA_SQL);
    this.#db.exec('SAVEPOINT dispatch_columns');
    try {
      this.#migrateLegacyColumns();
      this.#db.exec('RELEASE dispatch_columns');
    } catch (error) {
      this.#db.exec('ROLLBACK TO dispatch_columns; RELEASE dispatch_columns');
      throw error;
    }
  }

  #migrateLegacyColumns(): void {
    const rows = this.#db.prepare('PRAGMA table_info(group_dispatch_jobs)').all() as Array<{ name?: unknown }>;
    const cols = new Set(rows.map((r) => String(r.name)));
    for (const column of ['launch_json', 'partner_turn_id']) {
      if (!cols.has(column)) this.#db.exec(`ALTER TABLE group_dispatch_jobs ADD COLUMN ${column} TEXT`);
    }
    if (!cols.has('wave_id')) {
      this.#db.exec('ALTER TABLE group_dispatch_jobs ADD COLUMN wave_id TEXT DEFAULT NULL;');
    }
    if (!cols.has('wake_policy')) {
      this.#db.exec("ALTER TABLE group_dispatch_jobs ADD COLUMN wake_policy TEXT NOT NULL DEFAULT 'each';");
    }
    this.#db.exec('CREATE INDEX IF NOT EXISTS idx_group_dispatch_jobs_conv_wave ON group_dispatch_jobs(conversation_id, wave_id);');
  }

  createJob(input: CreateDispatchJobInput): DispatchJobRecord {
    const id = input.id ?? `djob_${randomUUID()}`;
    const now = input.createdAt ?? new Date().toISOString();
    const updatedAt = input.updatedAt ?? now;
    this.#db.prepare(
      `INSERT INTO group_dispatch_jobs (
        id, conversation_id, thread_id, cwd, parent_partner_id, target_partner_id, target_kind,
        run_id, mode, write_paths_json, delivery, status, title, brief, affair_key, wave_id, wake_policy,
        blocked_by_json, priority, result_summary, error_message, created_at, updated_at, completed_at, launch_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(...buildCreateJobRowParams(id, input, now, updatedAt));
    return this.getJob(id)!;
  }

  getJob(jobId: string): DispatchJobRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM group_dispatch_jobs WHERE id = ?').get(jobId) as SqlRow | undefined;
    return row ? mapJobRow(row) : undefined;
  }
  resolveJobInConversation(conversationId: string, jobIdOrPrefix: string): DispatchJobRecord {
    return resolveDispatchJobInConversation(this.#db, mapJobRow, conversationId, jobIdOrPrefix);
  }

  getJobByRunId(runId: string): DispatchJobRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM group_dispatch_jobs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as SqlRow | undefined;
    return row ? mapJobRow(row) : undefined;
  }

  listJobs(conversationId: string): DispatchJobRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM group_dispatch_jobs WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(conversationId) as SqlRow[];
    return rows.map(mapJobRow);
  }

  listJobsByWave(conversationId: string, waveId: string, threadId?: string | null): DispatchJobRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM group_dispatch_jobs WHERE conversation_id = ? AND wave_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(conversationId, waveId) as SqlRow[];
    const jobs = rows.map(mapJobRow);
    if (threadId === undefined) return jobs;
    const targetThreadId = normalizeDispatchThreadId(threadId);
    return jobs.filter((job) => normalizeDispatchThreadId(job.threadId) === targetThreadId);
  }

  #hasConversationsTable(): boolean {
    const row = this.#db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
      .get() as { ok?: unknown } | undefined;
    return Boolean(row?.ok);
  }

  listActiveJobsByCwd(cwd: string): DispatchJobRecord[] {
    const resolvedCwd = path.resolve(cwd);
    const sql = this.#hasConversationsTable()
      ? `SELECT j.* FROM group_dispatch_jobs j
         JOIN conversations c ON c.id = j.conversation_id
         WHERE j.cwd = ? AND j.status IN ('running', 'waiting_lead_answer') AND c.trashed_at IS NULL
         ORDER BY j.created_at ASC, j.rowid ASC`
      : `SELECT * FROM group_dispatch_jobs
         WHERE cwd = ? AND status IN ('running', 'waiting_lead_answer')
         ORDER BY created_at ASC, rowid ASC`;
    const rows = this.#db.prepare(sql).all(resolvedCwd) as SqlRow[];
    return rows.map(mapJobRow);
  }

  listNonTerminalJobs(): DispatchJobRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM group_dispatch_jobs
         WHERE status IN ('running', 'queued', 'waiting_lead_answer', 'blocked_by_conflict')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapJobRow);
  }

  listQueuedOrBlockedJobsByCwd(cwd: string): DispatchJobRecord[] {
    const resolvedCwd = path.resolve(cwd);
    const sql = this.#hasConversationsTable()
      ? `SELECT j.* FROM group_dispatch_jobs j
         JOIN conversations c ON c.id = j.conversation_id
         WHERE j.cwd = ? AND j.status IN ('queued', 'blocked_by_conflict') AND c.trashed_at IS NULL
         ORDER BY j.priority ASC, j.created_at ASC, j.rowid ASC`
      : `SELECT * FROM group_dispatch_jobs
         WHERE cwd = ? AND status IN ('queued', 'blocked_by_conflict')
         ORDER BY priority ASC, created_at ASC, rowid ASC`;
    const rows = this.#db.prepare(sql).all(resolvedCwd) as SqlRow[];
    return rows.map(mapJobRow);
  }

  updateJob(jobId: string, patch: UpdateDispatchJobPatch): DispatchJobRecord {
    const existing = this.getJob(jobId);
    if (!existing) throw new Error(`[DISPATCH_JOB_NOT_FOUND] Dispatch job "${jobId}" not found.`);
    const { clauses, values } = buildJobPatchColumns(patch, new Date().toISOString());
    this.#db
      .prepare(`UPDATE group_dispatch_jobs SET ${clauses.join(', ')} WHERE id = ?`)
      .run(...values, jobId);
    return this.getJob(jobId)!;
  }

  createQuestion(input: CreateWorkerQuestionInput): WorkerQuestionRecord {
    const id = input.id ?? `wq_${randomUUID()}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.#db.prepare(
      `INSERT INTO group_worker_questions (
        id, job_id, conversation_id, thread_id, from_partner_id, to_lead_id,
        question, context, options_json, status, answer, granted_paths_json, created_at, answered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, '[]', ?, NULL)`,
    ).run(
      id, input.jobId ?? null, input.conversationId, input.threadId ?? null,
      input.fromPartnerId, input.toLeadId, input.question,
      input.context ?? null, JSON.stringify([...(input.options ?? [])]), createdAt,
    );
    return this.getQuestion(id)!;
  }

  getQuestion(questionId: string): WorkerQuestionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM group_worker_questions WHERE id = ?').get(questionId) as SqlRow | undefined;
    return row ? mapQuestionRow(row) : undefined;
  }

  listQuestions(conversationId: string, status?: WorkerQuestionStatus): WorkerQuestionRecord[] {
    const rows = status
      ? (this.#db
          .prepare('SELECT * FROM group_worker_questions WHERE conversation_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC')
          .all(conversationId, status) as SqlRow[])
      : (this.#db
          .prepare('SELECT * FROM group_worker_questions WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(conversationId) as SqlRow[]);
    return rows.map(mapQuestionRow);
  }

  answerQuestion(
    questionId: string,
    input: { answer: string; grantedPaths?: readonly string[]; answeredAt?: string },
  ): WorkerQuestionRecord {
    const existing = this.getQuestion(questionId);
    if (!existing) throw new Error(`[WORKER_QUESTION_NOT_FOUND] Worker question "${questionId}" not found.`);
    const answeredAt = input.answeredAt ?? new Date().toISOString();
    const grantedPaths = normalizeLeasePaths(input.grantedPaths ?? []);
    this.#db.prepare(
      `UPDATE group_worker_questions
       SET status = 'answered', answer = ?, granted_paths_json = ?, answered_at = ?
       WHERE id = ?`,
    ).run(input.answer, JSON.stringify(grantedPaths), answeredAt, questionId);
    return this.getQuestion(questionId)!;
  }

  dismissConversationQuestions(conversationId: string): number {
    const res = this.#db.prepare(
      `UPDATE group_worker_questions
       SET status = 'dismissed', answered_at = ?
       WHERE conversation_id = ? AND status = 'pending'`,
    ).run(new Date().toISOString(), conversationId);
    return Number(res.changes ?? 0);
  }
}
