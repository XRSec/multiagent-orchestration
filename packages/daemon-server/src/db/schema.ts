/**
 * Purpose: SQLite DDL schema, WAL initialization pragmas, and typed row mappers for @multiagent/daemon-server.
 * Context: Provides zero-dependency node:sqlite persistence for partners, conversations, threads, messages, tickets, handoffs, routines, and stream replay.
 * Exports/Usage: Imported by ./sqlite-store.ts; not intended as a public external contract.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and ./contracts.ts types.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type {
  ChatMessageRecord, ConversationKind, ConversationMemberRecord, ConversationRuntimeConfig,
  DaemonStreamEnvelope, DaemonStreamPayload, GroupReplyMode, MemberRole,
  PartnerScopeSessionRecord, PermissionTicketRecord, RegisteredPartnerRecord, RoutineRecord,
  ScheduleKind, SenderKind, SessionImportRecord, TaskHandoffRecord, TaskHandoffStatus, TopicThreadRecord,
} from '../contracts.ts';
import { normalizeImportSourceId, type LegacyImportSourceId } from '../imports/types.ts';
import { ensureAgyAccountColumn } from './agy-account-column.ts';
import { initializeBlackboardSchema } from './blackboard-schema.ts';
import { ensureConversationMetaColumn, parseConversationMetaJson } from './conversation-meta-migration.ts';
import { ensureLaunchCommandColumn, parseLaunchCommandJson, serializeLaunchCommand } from './launch-command-column.ts';
import { ensureMediaTables } from './media-store.ts';
import { ensurePartnerAvatarColumns, readPartnerAvatarFields } from './partner-avatar-column.ts';
import { applySqlitePerformancePragmas } from './sqlite-maintenance.ts';
export { serializeLaunchCommand };
import type {
  EffortLevel, HarnessId, MessageDeliveryMode, ModelTier, PermissionOption, PermissionQuestionItem, SessionPermissionMode, WakeKind,
} from '@multiagent/agent-bridge/contracts';

export type SqlRow = Record<string, SQLOutputValue>;

export const DAEMON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS partners (
  partner_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  default_harness TEXT NOT NULL,
  model_tier TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL,
  skills_json TEXT NOT NULL,
  mcp_servers_json TEXT NOT NULL,
  runtime_epoch_sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  reply_mode TEXT NOT NULL,
  cwd TEXT NOT NULL,
  keep_alive INTEGER NOT NULL DEFAULT 1,
  distill_mode TEXT NOT NULL DEFAULT 'auto',
  dedicated_partner_id TEXT DEFAULT NULL,
  meta_json TEXT DEFAULT NULL,
  archived_at TEXT DEFAULT NULL,
  trashed_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  role TEXT NOT NULL,
  position INTEGER NOT NULL,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, partner_id)
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_root_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_conv_created
  ON threads(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS partner_thread_sessions (
  scope_key TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  daemon_session_id TEXT NOT NULL UNIQUE,
  external_session_id TEXT,
  agy_account_id TEXT,
  runtime_epoch_sha256 TEXT NOT NULL,
  launch_command_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_partner_sessions_conv
  ON partner_thread_sessions(conversation_id);

CREATE TABLE IF NOT EXISTS messages (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  stream_seq INTEGER NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  sender_kind TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL,
  client_msg_id TEXT,
  turn_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_scope_row
  ON messages(conversation_id, thread_id, row_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_msg_id
  ON messages(conversation_id, client_msg_id)
  WHERE client_msg_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS permission_tickets (
  request_id TEXT PRIMARY KEY,
  daemon_session_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  options_json TEXT NOT NULL,
  questions_json TEXT,
  status TEXT NOT NULL,
  selected_option_id TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_permissions_status_conv
  ON permission_tickets(status, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS task_handoffs (
  handoff_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  from_partner_id TEXT NOT NULL,
  to_partner_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  delivery_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  wake_kind TEXT,
  queued_message_id TEXT,
  result_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_handoffs_conv_created
  ON task_handoffs(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  interval_ms INTEGER,
  cron_expr TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  persistent_session INTEGER NOT NULL DEFAULT 0,
  silent_when_idle INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stream_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT,
  thread_id TEXT,
  timestamp TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stream_events_conv_seq
  ON stream_events(conversation_id, seq);

CREATE TABLE IF NOT EXISTS session_imports (
  import_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  cwd TEXT NOT NULL,
  use_default_agent INTEGER NOT NULL DEFAULT 0,
  detected_agent TEXT,
  model TEXT,
  app_data_dir TEXT,
  has_global_agent_file INTEGER NOT NULL DEFAULT 0,
  pending_import_handoff INTEGER NOT NULL DEFAULT 1,
  imported_message_count INTEGER NOT NULL DEFAULT 0,
  imported_tool_call_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source, external_id)
);

CREATE INDEX IF NOT EXISTS idx_session_imports_conv
  ON session_imports(conversation_id);

CREATE TABLE IF NOT EXISTS conversation_runtime_configs (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export function initializeDatabase(db: DatabaseSync): void {
  applySqlitePerformancePragmas(db);
  db.exec(DAEMON_SCHEMA_SQL);
  const partnerCols = db.prepare('PRAGMA table_info(partners)').all() as Array<{ name?: string }>;
  if (!partnerCols.some((c) => c.name === 'config_json')) {
    db.exec('ALTER TABLE partners ADD COLUMN config_json TEXT;');
  }
  const convCols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name?: string }>;
  if (!convCols.some((c) => c.name === 'archived_at')) {
    db.exec('ALTER TABLE conversations ADD COLUMN archived_at TEXT DEFAULT NULL;');
  }
  if (!convCols.some((c) => c.name === 'trashed_at')) {
    db.exec('ALTER TABLE conversations ADD COLUMN trashed_at TEXT DEFAULT NULL;');
  }
  if (!convCols.some((c) => c.name === 'distill_mode')) {
    db.exec("ALTER TABLE conversations ADD COLUMN distill_mode TEXT NOT NULL DEFAULT 'auto';");
  }
  if (!convCols.some((c) => c.name === 'dedicated_partner_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN dedicated_partner_id TEXT DEFAULT NULL;');
  }
  const permCols = db.prepare('PRAGMA table_info(permission_tickets)').all() as Array<{ name?: string }>;
  if (!permCols.some((c) => c.name === 'questions_json')) {
    db.exec('ALTER TABLE permission_tickets ADD COLUMN questions_json TEXT;');
  }
  ensureConversationMetaColumn(db);
  ensureLaunchCommandColumn(db, 'partner_thread_sessions');
  ensureAgyAccountColumn(db, 'partner_thread_sessions');
  ensurePartnerAvatarColumns(db);
  ensureMediaTables(db);
  initializeBlackboardSchema(db);
}

export function asString(val: SQLOutputValue | undefined): string {
  return typeof val === 'string' ? val : String(val ?? '');
}

export function asOptString(val: SQLOutputValue | undefined): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

export function asNumber(val: SQLOutputValue | undefined): number {
  return typeof val === 'number' ? val : Number(val ?? 0);
}

export function asOptNumber(val: SQLOutputValue | undefined): number | undefined {
  return typeof val === 'number' ? val : undefined;
}

export function parseJson<T>(val: SQLOutputValue | undefined, fallback: T): T {
  if (typeof val !== 'string' || val.length === 0) return fallback;
  return JSON.parse(val) as T;
}

interface PartnerConfigBlob {
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  ultracode?: boolean;
  fastMode?: boolean;
  fallbackModels?: string[];
  defaultPermissionMode?: SessionPermissionMode;
  mainAgent?: boolean;
  subagent?: boolean;
  guideOnly?: boolean;
}

export function mapPartnerRow(row: SqlRow): RegisteredPartnerRecord {
  const cfg = parseJson<PartnerConfigBlob>(row.config_json, {});
  const partnerId = asString(row.partner_id);
  const avatarFields = readPartnerAvatarFields(row, partnerId);
  return {
    partnerId,
    name: asString(row.name),
    description: asString(row.description),
    defaultHarness: asString(row.default_harness) as HarnessId,
    modelTier: asString(row.model_tier) as ModelTier,
    ...avatarFields,
    ...(cfg.defaultModel ? { defaultModel: cfg.defaultModel } : {}),
    ...(cfg.defaultEffort ? { defaultEffort: cfg.defaultEffort } : {}),
    ...(cfg.ultracode !== undefined ? { ultracode: cfg.ultracode } : {}),
    ...(cfg.fastMode !== undefined ? { fastMode: cfg.fastMode } : {}),
    ...(cfg.fallbackModels ? { fallbackModels: cfg.fallbackModels } : {}),
    ...(cfg.defaultPermissionMode ? { defaultPermissionMode: cfg.defaultPermissionMode } : {}),
    ...(cfg.mainAgent !== undefined ? { mainAgent: cfg.mainAgent } : {}),
    ...(cfg.subagent !== undefined ? { subagent: cfg.subagent } : {}),
    ...(cfg.guideOnly !== undefined ? { guideOnly: cfg.guideOnly } : {}),
    allowedTools: parseJson<string[]>(row.allowed_tools_json, []),
    skills: parseJson<string[]>(row.skills_json, []),
    mcpServers: parseJson<string[]>(row.mcp_servers_json, []),
    runtimeEpochSha256: asString(row.runtime_epoch_sha256),
    updatedAt: asString(row.updated_at),
  };
}

export function mapMemberRow(row: SqlRow): ConversationMemberRecord {
  return {
    conversationId: asString(row.conversation_id),
    partnerId: asString(row.partner_id),
    harness: asString(row.harness) as HarnessId,
    role: asString(row.role) as MemberRole,
    position: asNumber(row.position),
    lastSeenSeq: asNumber(row.last_seen_seq),
  };
}

export function mapConversationBase(
  row: SqlRow,
  members: ConversationMemberRecord[],
  runtimeConfig?: ConversationRuntimeConfig,
) {
  const meta = parseConversationMetaJson(row.meta_json);
  return {
    id: asString(row.id),
    kind: asString(row.kind) as ConversationKind,
    title: asString(row.title),
    replyMode: asString(row.reply_mode) as GroupReplyMode,
    cwd: asString(row.cwd),
    keepAlive: asNumber(row.keep_alive) === 1,
    dedicatedPartnerId: asOptString(row.dedicated_partner_id) ?? null,
    members,
    ...(runtimeConfig ? { runtimeConfig } : {}),
    ...(runtimeConfig?.agentMode ? { agentMode: runtimeConfig.agentMode } : {}),
    ...(runtimeConfig?.modelOverride ? { modelOverride: runtimeConfig.modelOverride } : {}),
    ...(runtimeConfig?.effortLevel ? { effortLevel: runtimeConfig.effortLevel } : {}),
    ...(runtimeConfig?.ultracode !== undefined ? { ultracode: runtimeConfig.ultracode } : {}),
    ...(runtimeConfig?.fastMode !== undefined ? { fastMode: runtimeConfig.fastMode } : {}),
    ...(runtimeConfig?.permissionMode ? { permissionMode: runtimeConfig.permissionMode } : {}),
    archivedAt: asOptString(row.archived_at) ?? null,
    trashedAt: asOptString(row.trashed_at) ?? null,
    ...(meta ? { meta } : {}),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function mapThreadRow(row: SqlRow): TopicThreadRecord {
  return {
    id: asString(row.id),
    conversationId: asString(row.conversation_id),
    threadRootId: asString(row.thread_root_id),
    title: asString(row.title),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function mapScopeSessionRow(row: SqlRow): PartnerScopeSessionRecord {
  const launchCommand = parseLaunchCommandJson(row.launch_command_json);
  return {
    scopeKey: asString(row.scope_key),
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    partnerId: asString(row.partner_id),
    harness: asString(row.harness) as HarnessId,
    daemonSessionId: asString(row.daemon_session_id),
    externalSessionId: asOptString(row.external_session_id),
    agyAccountId: asOptString(row.agy_account_id) ?? null,
    runtimeEpochSha256: asString(row.runtime_epoch_sha256),
    ...(launchCommand ? { launchCommand } : {}),
    updatedAt: asString(row.updated_at),
  };
}

export function mapMessageRow(row: SqlRow): ChatMessageRecord {
  const metaRaw = asOptString(row.meta_json);
  return {
    rowId: asNumber(row.row_id),
    id: asString(row.id),
    streamSeq: asNumber(row.stream_seq),
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    senderKind: asString(row.sender_kind) as SenderKind,
    senderId: asString(row.sender_id),
    content: asString(row.content),
    mentions: parseJson<string[]>(row.mentions_json, []),
    clientMsgId: asOptString(row.client_msg_id),
    turnId: asOptString(row.turn_id),
    meta: metaRaw ? (JSON.parse(metaRaw) as Record<string, unknown>) : undefined,
    createdAt: asString(row.created_at),
  };
}

export function mapPermissionTicketRow(row: SqlRow): PermissionTicketRecord {
  const questions = parseJson<PermissionQuestionItem[] | undefined>(row.questions_json, undefined);
  return {
    requestId: asString(row.request_id),
    daemonSessionId: asString(row.daemon_session_id),
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    partnerId: asString(row.partner_id),
    toolName: asString(row.tool_name),
    summary: asString(row.summary),
    options: parseJson<PermissionOption[]>(row.options_json, []),
    ...(questions?.length ? { questions } : {}),
    status: asString(row.status) as PermissionTicketRecord['status'],
    selectedOptionId: asOptString(row.selected_option_id),
    createdAt: asString(row.created_at),
    resolvedAt: asOptString(row.resolved_at),
  };
}

export function mapHandoffRow(row: SqlRow): TaskHandoffRecord {
  return {
    handoffId: asString(row.handoff_id),
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    fromPartnerId: asString(row.from_partner_id),
    toPartnerId: asString(row.to_partner_id),
    objective: asString(row.objective),
    deliveryMode: asString(row.delivery_mode) as MessageDeliveryMode,
    status: asString(row.status) as TaskHandoffStatus,
    wakeKind: asOptString(row.wake_kind) as WakeKind | undefined,
    queuedMessageId: asOptString(row.queued_message_id),
    resultSummary: asOptString(row.result_summary),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function mapRoutineRow(row: SqlRow): RoutineRecord {
  return {
    id: asString(row.id),
    name: asString(row.name),
    partnerId: asString(row.partner_id),
    harness: asString(row.harness) as HarnessId,
    conversationId: asString(row.conversation_id),
    threadId: asOptString(row.thread_id) ?? null,
    prompt: asString(row.prompt),
    scheduleKind: asString(row.schedule_kind) as ScheduleKind,
    intervalMs: asOptNumber(row.interval_ms),
    cronExpr: asOptString(row.cron_expr),
    enabled: asNumber(row.enabled) === 1,
    persistentSession: asNumber(row.persistent_session) === 1,
    silentWhenIdle: asNumber(row.silent_when_idle) === 1,
    lastRunAt: asOptString(row.last_run_at),
    nextRunAt: asOptString(row.next_run_at),
    lastStatus: asOptString(row.last_status),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function mapStreamEventRow(row: SqlRow, isReplay = false): DaemonStreamEnvelope {
  return {
    seq: asNumber(row.seq),
    conversationId: asOptString(row.conversation_id),
    threadId: row.thread_id === undefined ? undefined : (asOptString(row.thread_id) ?? null),
    timestamp: asString(row.timestamp),
    isReplay,
    payload: parseJson<DaemonStreamPayload>(row.payload_json, {
      type: 'partner_skipped',
      partnerId: 'unknown',
      reason: 'not_mentioned',
    }),
  };
}

export function mapSessionImportRow(row: SqlRow): SessionImportRecord {
  return {
    importId: asString(row.import_id),
    source: normalizeImportSourceId(asString(row.source) as LegacyImportSourceId),
    externalId: asString(row.external_id),
    conversationId: asString(row.conversation_id),
    partnerId: asString(row.partner_id),
    harness: asString(row.harness) as HarnessId,
    cwd: asString(row.cwd),
    useDefaultAgent: asNumber(row.use_default_agent) === 1,
    detectedAgent: asOptString(row.detected_agent) ?? null,
    model: asOptString(row.model) ?? null,
    appDataDir: asOptString(row.app_data_dir),
    hasGlobalAgentFile: asNumber(row.has_global_agent_file) === 1,
    pendingImportHandoff: asNumber(row.pending_import_handoff) === 1,
    importedMessageCount: asNumber(row.imported_message_count),
    importedToolCallCount: asNumber(row.imported_tool_call_count),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}
