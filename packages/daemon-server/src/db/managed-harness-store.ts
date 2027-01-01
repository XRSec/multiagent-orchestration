/**
 * Purpose: SQLite persistence store for Broker-managed child harness runs (`managed_harness_runs`).
 * Context: Shares the daemon DatabaseSync connection without mutating core sqlite-store.ts schema.
 * Exports/Usage: Export ManagedHarnessStore for ManagedHarnessManager and SSE initial snapshots.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), ../contracts-managed-harness.ts.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  EffortLevel,
  HarnessId,
  NormalizedToolCall,
  SessionPermissionMode,
} from '@multiagent/agent-bridge/contracts';
import {
  MANAGED_HARNESS_WAKE_POLICIES,
  extractLatestToolMeta,
  tailManagedPreview,
  type ListManagedHarnessesOptions,
  type ManagedHarnessModelResolutionKind,
  type ManagedHarnessModelSource,
  type ManagedHarnessRunRecord,
  type ManagedHarnessRunStatus,
  type ManagedHarnessWakePolicy,
} from '../contracts-managed-harness.ts';
import type { TurnTrajectorySegment } from '../orchestrator/turn-segments.ts';
import {
  ensureLaunchCommandColumn,
  parseLaunchCommandJson,
  serializeLaunchCommand,
} from './launch-command-column.ts';

type SqlRow = Record<string, unknown>;

const MANAGED_HARNESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS managed_harness_runs (
  run_id TEXT PRIMARY KEY,
  parent_conversation_id TEXT NOT NULL,
  parent_thread_id TEXT,
  parent_partner_id TEXT NOT NULL,
  daemon_session_id TEXT NOT NULL,
  external_session_id TEXT,
  harness TEXT NOT NULL,
  role TEXT NOT NULL,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  requested_model TEXT,
  resolved_model TEXT NOT NULL,
  model_source TEXT NOT NULL,
  effort_level TEXT NOT NULL,
  permission_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  broker_managed INTEGER NOT NULL DEFAULT 1,
  prompt TEXT NOT NULL,
  thinking_buffer TEXT NOT NULL DEFAULT '',
  text_buffer TEXT NOT NULL DEFAULT '',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  final_output TEXT,
  error_message TEXT,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  duration_ms INTEGER,
  launch_command_json TEXT,
  notify_on_complete INTEGER NOT NULL DEFAULT 0,
  completion_notified_at TEXT,
  affair_key TEXT,
  provider_id TEXT,
  agy_account_id TEXT,
  gemini_dir TEXT,
  model_resolution_kind TEXT,
  route_id TEXT,
  route_source_key TEXT,
  wave_id TEXT,
  wake_policy TEXT,
  segments_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_managed_harness_runs_conv_started
  ON managed_harness_runs(parent_conversation_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_managed_harness_runs_status
  ON managed_harness_runs(status);
`;

function asOptString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseToolCalls(raw: unknown): NormalizedToolCall[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as NormalizedToolCall[]) : [];
  } catch {
    return [];
  }
}

function parseSegments(raw: unknown): TurnTrajectorySegment[] | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as TurnTrajectorySegment[]) : undefined;
  } catch {
    return undefined;
  }
}

function mapRunRow(row: SqlRow): ManagedHarnessRunRecord {
  const durationVal = row.duration_ms;
  const launchCommand = parseLaunchCommandJson(row.launch_command_json);
  const segments = parseSegments(row.segments_json);
  return {
    runId: String(row.run_id),
    parentConversationId: String(row.parent_conversation_id),
    parentThreadId: asOptString(row.parent_thread_id),
    parentPartnerId: String(row.parent_partner_id),
    daemonSessionId: String(row.daemon_session_id),
    externalSessionId: asOptString(row.external_session_id),
    harness: String(row.harness) as HarnessId,
    role: String(row.role),
    title: String(row.title),
    cwd: String(row.cwd),
    requestedModel: asOptString(row.requested_model),
    resolvedModel: String(row.resolved_model),
    modelSource: String(row.model_source) as ManagedHarnessModelSource,
    effortLevel: String(row.effort_level) as EffortLevel,
    permissionMode: String(row.permission_mode) as SessionPermissionMode,
    status: String(row.status) as ManagedHarnessRunStatus,
    brokerManaged: true,
    prompt: String(row.prompt ?? ''),
    thinkingBuffer: String(row.thinking_buffer ?? ''),
    textBuffer: String(row.text_buffer ?? ''),
    toolCalls: parseToolCalls(row.tool_calls_json),
    ...(segments ? { segments } : {}),
    finalOutput: asOptString(row.final_output),
    errorMessage: asOptString(row.error_message),
    contextTokens: asNumber(row.context_tokens, 0),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    completedAt: asOptString(row.completed_at),
    durationMs: typeof durationVal === 'number' && Number.isFinite(durationVal) ? durationVal : null,
    ...(launchCommand ? { launchCommand } : {}),
    notifyOnComplete: row.notify_on_complete === 1 || row.notify_on_complete === true,
    completionNotifiedAt: asOptString(row.completion_notified_at),
    affairKey: asOptString(row.affair_key),
    providerId: asOptString(row.provider_id),
    agyAccountId: asOptString(row.agy_account_id),
    geminiDir: asOptString(row.gemini_dir),
    ...readRouteMetadata(row),
  };
}

function asOptWakePolicy(value: unknown): ManagedHarnessWakePolicy | undefined {
  return typeof value === 'string' && (MANAGED_HARNESS_WAKE_POLICIES as readonly string[]).includes(value)
    ? (value as ManagedHarnessWakePolicy)
    : undefined;
}

function readRouteMetadata(row: SqlRow) {
  const wakePolicy = asOptWakePolicy(row.wake_policy);
  return {
    ...(row.model_resolution_kind === 'direct' || row.model_resolution_kind === 'routed'
      ? { modelResolutionKind: row.model_resolution_kind as ManagedHarnessModelResolutionKind }
      : {}),
    ...(row.route_id !== undefined ? { routeId: asOptString(row.route_id) } : {}),
    ...(row.route_source_key !== undefined ? { routeSourceKey: asOptString(row.route_source_key) } : {}),
    ...(row.wave_id !== undefined ? { waveId: asOptString(row.wave_id) } : {}),
    ...(wakePolicy ? { wakePolicy } : {}),
  };
}

function ensureCompletionNotifyColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(managed_harness_runs)').all() as Array<{ name?: string }>;
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('notify_on_complete')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN notify_on_complete INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('completion_notified_at')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN completion_notified_at TEXT;');
  }
  if (!names.has('affair_key')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN affair_key TEXT;');
  }
}

function ensureProvenanceColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(managed_harness_runs)').all() as Array<{ name?: string }>;
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('provider_id')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN provider_id TEXT;');
  }
  if (!names.has('agy_account_id')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN agy_account_id TEXT;');
  }
  if (!names.has('gemini_dir')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN gemini_dir TEXT;');
  }
  if (!names.has('model_resolution_kind')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN model_resolution_kind TEXT;');
  }
  if (!names.has('route_id')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN route_id TEXT;');
  }
  if (!names.has('route_source_key')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN route_source_key TEXT;');
  }
}

function ensureWaveColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(managed_harness_runs)').all() as Array<{ name?: string }>;
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('wave_id')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN wave_id TEXT;');
  }
  if (!names.has('wake_policy')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN wake_policy TEXT;');
  }
  if (!names.has('segments_json')) {
    db.exec('ALTER TABLE managed_harness_runs ADD COLUMN segments_json TEXT;');
  }
}

function ensureSlimSummaryColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(managed_harness_runs)').all() as Array<{ name?: string }>;
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('tool_call_count')) db.exec('ALTER TABLE managed_harness_runs ADD COLUMN tool_call_count INTEGER;');
  if (!names.has('latest_tool_name')) db.exec('ALTER TABLE managed_harness_runs ADD COLUMN latest_tool_name TEXT;');
  if (!names.has('latest_tool_summary')) db.exec('ALTER TABLE managed_harness_runs ADD COLUMN latest_tool_summary TEXT;');
  if (!names.has('output_preview')) db.exec('ALTER TABLE managed_harness_runs ADD COLUMN output_preview TEXT;');
}

const SLIM_SELECT_COLUMNS = `
  run_id, parent_conversation_id, parent_thread_id, parent_partner_id,
  daemon_session_id, external_session_id, harness, role, title, cwd,
  requested_model, resolved_model, model_source, effort_level, permission_mode,
  status, broker_managed, substr(prompt, 1, 512) AS prompt_preview,
  error_message, context_tokens, started_at, updated_at, completed_at, duration_ms,
  launch_command_json, notify_on_complete, completion_notified_at, affair_key,
  provider_id, agy_account_id, gemini_dir, model_resolution_kind, route_id,
  route_source_key, wave_id, wake_policy, tool_call_count, latest_tool_name,
  latest_tool_summary, output_preview, (final_output IS NOT NULL) AS has_final_output
`;

function mapSlimRunRow(row: SqlRow): ManagedHarnessRunRecord {
  const durationVal = row.duration_ms;
  const status = String(row.status) as ManagedHarnessRunStatus;
  const preview = asOptString(row.output_preview) ?? '';
  const hasFinal = row.has_final_output === 1 || row.has_final_output === true;
  const launchCommand = parseLaunchCommandJson(row.launch_command_json);
  return {
    runId: String(row.run_id), parentConversationId: String(row.parent_conversation_id),
    parentThreadId: asOptString(row.parent_thread_id), parentPartnerId: String(row.parent_partner_id),
    daemonSessionId: String(row.daemon_session_id), externalSessionId: asOptString(row.external_session_id),
    harness: String(row.harness) as HarnessId, role: String(row.role), title: String(row.title), cwd: String(row.cwd),
    requestedModel: asOptString(row.requested_model), resolvedModel: String(row.resolved_model),
    modelSource: String(row.model_source) as ManagedHarnessModelSource,
    effortLevel: String(row.effort_level) as EffortLevel, permissionMode: String(row.permission_mode) as SessionPermissionMode,
    status, brokerManaged: true, prompt: String(row.prompt_preview ?? ''),
    thinkingBuffer: '', textBuffer: status === 'running' ? preview : '', toolCalls: [],
    finalOutput: status !== 'running' && (hasFinal || preview.length > 0) ? (preview || null) : null,
    errorMessage: asOptString(row.error_message), contextTokens: asNumber(row.context_tokens, 0),
    startedAt: String(row.started_at), updatedAt: String(row.updated_at), completedAt: asOptString(row.completed_at),
    durationMs: typeof durationVal === 'number' && Number.isFinite(durationVal) ? durationVal : null,
    ...(launchCommand ? { launchCommand } : {}),
    notifyOnComplete: row.notify_on_complete === 1 || row.notify_on_complete === true,
    completionNotifiedAt: asOptString(row.completion_notified_at), affairKey: asOptString(row.affair_key),
    providerId: asOptString(row.provider_id), agyAccountId: asOptString(row.agy_account_id), geminiDir: asOptString(row.gemini_dir),
    ...readRouteMetadata(row),
    detailsOmitted: true, toolCallCount: asNumber(row.tool_call_count, 0),
    latestToolName: asOptString(row.latest_tool_name), latestToolSummary: asOptString(row.latest_tool_summary),
  };
}

const UPSERT_RUN_SQL = `
INSERT INTO managed_harness_runs (
  run_id, parent_conversation_id, parent_thread_id, parent_partner_id,
  daemon_session_id, external_session_id, harness, role, title, cwd,
  requested_model, resolved_model, model_source, effort_level, permission_mode,
  status, broker_managed, prompt, thinking_buffer, text_buffer, tool_calls_json,
  final_output, error_message, context_tokens, started_at, updated_at,
  completed_at, duration_ms, launch_command_json, notify_on_complete, completion_notified_at, affair_key,
  provider_id, agy_account_id, gemini_dir, model_resolution_kind, route_id, route_source_key, wave_id, wake_policy,
  segments_json, tool_call_count, latest_tool_name, latest_tool_summary, output_preview
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(run_id) DO UPDATE SET
  parent_conversation_id = excluded.parent_conversation_id,
  parent_thread_id = excluded.parent_thread_id,
  parent_partner_id = excluded.parent_partner_id,
  daemon_session_id = excluded.daemon_session_id,
  external_session_id = excluded.external_session_id,
  harness = excluded.harness,
  role = excluded.role,
  title = excluded.title,
  cwd = excluded.cwd,
  requested_model = excluded.requested_model,
  resolved_model = excluded.resolved_model,
  model_source = excluded.model_source,
  effort_level = excluded.effort_level,
  permission_mode = excluded.permission_mode,
  status = excluded.status,
  broker_managed = excluded.broker_managed,
  prompt = excluded.prompt,
  thinking_buffer = excluded.thinking_buffer,
  text_buffer = excluded.text_buffer,
  tool_calls_json = excluded.tool_calls_json,
  final_output = excluded.final_output,
  error_message = excluded.error_message,
  context_tokens = excluded.context_tokens,
  started_at = excluded.started_at,
  updated_at = excluded.updated_at,
  completed_at = excluded.completed_at,
  duration_ms = excluded.duration_ms,
  launch_command_json = CASE WHEN excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.launch_command_json
    ELSE COALESCE(excluded.launch_command_json, managed_harness_runs.launch_command_json) END,
  notify_on_complete = excluded.notify_on_complete,
  completion_notified_at = CASE WHEN excluded.status = 'running' THEN excluded.completion_notified_at
    ELSE COALESCE(excluded.completion_notified_at, managed_harness_runs.completion_notified_at) END,
  affair_key = COALESCE(excluded.affair_key, managed_harness_runs.affair_key),
  provider_id = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.provider_id
    ELSE COALESCE(excluded.provider_id, managed_harness_runs.provider_id) END,
  agy_account_id = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.agy_account_id
    ELSE COALESCE(excluded.agy_account_id, managed_harness_runs.agy_account_id) END,
  gemini_dir = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.gemini_dir
    ELSE COALESCE(excluded.gemini_dir, managed_harness_runs.gemini_dir) END,
  model_resolution_kind = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.model_resolution_kind
    ELSE COALESCE(excluded.model_resolution_kind, managed_harness_runs.model_resolution_kind) END,
  route_id = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.route_id
    ELSE COALESCE(excluded.route_id, managed_harness_runs.route_id) END,
  route_source_key = CASE WHEN excluded.status = 'running' OR excluded.daemon_session_id <> managed_harness_runs.daemon_session_id THEN excluded.route_source_key
    ELSE COALESCE(excluded.route_source_key, managed_harness_runs.route_source_key) END,
  wave_id = COALESCE(excluded.wave_id, managed_harness_runs.wave_id),
  wake_policy = COALESCE(excluded.wake_policy, managed_harness_runs.wake_policy),
  segments_json = COALESCE(excluded.segments_json, managed_harness_runs.segments_json),
  tool_call_count = excluded.tool_call_count,
  latest_tool_name = excluded.latest_tool_name,
  latest_tool_summary = excluded.latest_tool_summary,
  output_preview = excluded.output_preview
`;

export class ManagedHarnessStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(MANAGED_HARNESS_SCHEMA_SQL);
    ensureLaunchCommandColumn(this.db, 'managed_harness_runs');
    ensureCompletionNotifyColumns(this.db);
    ensureProvenanceColumns(this.db);
    ensureWaveColumns(this.db);
    ensureSlimSummaryColumns(this.db);
  }

  upsertRun(record: ManagedHarnessRunRecord): ManagedHarnessRunRecord {
    const toolMeta = extractLatestToolMeta(record.toolCalls);
    const rawPreview = record.finalOutput ?? record.textBuffer ?? '';
    const outputPreview = rawPreview ? tailManagedPreview(rawPreview, 2048) : null;
    const params: SQLInputValue[] = [
      record.runId, record.parentConversationId, record.parentThreadId, record.parentPartnerId,
      record.daemonSessionId, record.externalSessionId, record.harness, record.role, record.title, record.cwd,
      record.requestedModel ?? null, record.resolvedModel, record.modelSource, record.effortLevel, record.permissionMode,
      record.status, 1, record.prompt, record.thinkingBuffer, record.textBuffer, JSON.stringify(record.toolCalls),
      record.finalOutput, record.errorMessage, record.contextTokens, record.startedAt, record.updatedAt,
      record.completedAt, record.durationMs, serializeLaunchCommand(record.launchCommand),
      record.notifyOnComplete ? 1 : 0, record.completionNotifiedAt ?? null, record.affairKey ?? null,
      ...routeParams(record),
      record.segments && record.segments.length > 0 ? JSON.stringify(record.segments) : null,
      record.toolCallCount ?? record.toolCalls.length,
      record.latestToolName !== undefined ? record.latestToolName : toolMeta.latestToolName,
      record.latestToolSummary !== undefined ? record.latestToolSummary : toolMeta.latestToolSummary,
      outputPreview,
    ];
    this.db.prepare(UPSERT_RUN_SQL).run(...params);
    return record;
  }

  getRun(runId: string): ManagedHarnessRunRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM managed_harness_runs WHERE run_id = ?')
      .get(runId) as SqlRow | undefined;
    return row ? mapRunRow(row) : undefined;
  }

  listRuns(conversationId?: string): ManagedHarnessRunRecord[] {
    const sql = conversationId
      ? `SELECT * FROM managed_harness_runs WHERE parent_conversation_id = ? ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC, run_id ASC`
      : `SELECT * FROM managed_harness_runs ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC, run_id ASC`;
    const rows = (conversationId ? this.db.prepare(sql).all(conversationId) : this.db.prepare(sql).all()) as SqlRow[];
    return rows.map(mapRunRow);
  }

  listRunsSlim(conversationId?: string, options?: ListManagedHarnessesOptions): ManagedHarnessRunRecord[] {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (conversationId) { clauses.push('parent_conversation_id = ?'); args.push(conversationId); }
    if (options?.status) { clauses.push('status = ?'); args.push(options.status); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
    const offset = Math.max(0, options?.offset ?? 0);
    const sql = `SELECT ${SLIM_SELECT_COLUMNS} FROM managed_harness_runs ${where}
      ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, started_at DESC, run_id ASC LIMIT ? OFFSET ?`;
    return (this.db.prepare(sql).all(...args, limit, offset) as SqlRow[]).map(mapSlimRunRow);
  }

  listRunningRuns(conversationId?: string): ManagedHarnessRunRecord[] {
    const sql = conversationId
      ? `SELECT * FROM managed_harness_runs
         WHERE parent_conversation_id = ? AND status = 'running'
         ORDER BY started_at ASC, run_id ASC`
      : `SELECT * FROM managed_harness_runs
         WHERE status = 'running'
         ORDER BY started_at ASC, run_id ASC`;
    const rows = (conversationId
      ? this.db.prepare(sql).all(conversationId)
      : this.db.prepare(sql).all()) as SqlRow[];
    return rows.map(mapRunRow);
  }

  listWaveRuns(parentConversationId: string, waveId: string): ManagedHarnessRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM managed_harness_runs
         WHERE parent_conversation_id = ? AND wave_id = ?
         ORDER BY started_at ASC, run_id ASC`,
      )
      .all(parentConversationId, waveId) as SqlRow[];
    return rows.map(mapRunRow);
  }

  claimCompletionNotification(runId: string, notifiedAt: string = new Date().toISOString()): boolean {
    const res = this.db
      .prepare(
        `UPDATE managed_harness_runs
         SET completion_notified_at = ?
         WHERE run_id = ? AND notify_on_complete = 1 AND completion_notified_at IS NULL`,
      )
      .run(notifiedAt, runId);
    return Number(res.changes ?? 0) === 1;
  }

  claimWaveCompletionNotifications(
    runIds: readonly string[],
    notifiedAt: string = new Date().toISOString(),
  ): string[] {
    const claimed: string[] = [];
    for (const runId of new Set(runIds)) {
      if (this.claimCompletionNotification(runId, notifiedAt)) {
        claimed.push(runId);
      }
    }
    return claimed;
  }

  listPendingCompletionNotifications(): ManagedHarnessRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM managed_harness_runs
         WHERE status IN ('completed', 'failed', 'aborted')
           AND notify_on_complete = 1
           AND completion_notified_at IS NULL
           AND (wake_policy IS NULL OR wake_policy <> 'never')
         ORDER BY completed_at ASC, started_at ASC, run_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapRunRow);
  }
}

function routeParams(record: ManagedHarnessRunRecord): SQLInputValue[] {
  return [record.providerId ?? null, record.agyAccountId ?? null, record.geminiDir ?? null,
    record.modelResolutionKind ?? null, record.routeId ?? null, record.routeSourceKey ?? null,
    record.waveId ?? null, record.wakePolicy ?? null];
}
