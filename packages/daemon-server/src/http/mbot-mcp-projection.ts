/**
 * Purpose: Compact body-only projection, 70/30 truncation, and unique short-prefix ID resolution for :4310/mcp tools.
 * Context: Eliminates multi-MB meta.trajectory / toolCalls / thinkingBuffer bloat in mbot_get_status and mbot_manage_harness.
 * Exports/Usage: Export truncateMcpText, resolveConversationIdPrefix, resolveRunIdPrefix, projectManagedRun, projectCompactStatusOverview, projectConversationStatus.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../contracts.ts.
 */
import path from 'node:path';
import type {
  ChatMessageRecord,
  ConversationOrigin,
  ConversationRecord,
  DaemonHealthSnapshot,
  DaemonServiceFacade,
  ManagedHarnessRunRecord,
  ManagedHarnessRunStatus,
} from '../contracts.ts';

const DEFAULT_MCP_MAX_CHARS = 2000;
const DEFAULT_OVERVIEW_LIMIT = 20;
const MAX_TOUCHED_FILES = 25;
const FILE_PATH_KEYS = ['file_path', 'path', 'TargetFile', 'file', 'Path', 'AbsolutePath'] as const;

export interface TruncatedMcpText {
  readonly text: string;
  readonly origChars: number;
  readonly truncated: boolean;
}

export interface CompactManagedRunView {
  readonly runId: string;
  readonly parentConversationId: string;
  readonly role: string;
  readonly title: string;
  readonly harness: ManagedHarnessRunRecord['harness'];
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessRunRecord['modelSource'];
  readonly modelResolutionKind?: ManagedHarnessRunRecord['modelResolutionKind'];
  readonly routeId?: string | null;
  readonly routeSourceKey?: string | null;
  readonly providerId?: string | null;
  readonly status: ManagedHarnessRunStatus;
  readonly durationMs: number | null;
  readonly errorMessage: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly origChars: number;
  readonly truncated: boolean;
  readonly body: string;
  readonly touchedFiles: string[];
}

export interface CompactConversationRunSummary {
  readonly runId: string;
  readonly role: string;
  readonly title: string;
  readonly harness: ManagedHarnessRunRecord['harness'];
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessRunRecord['modelSource'];
  readonly modelResolutionKind?: ManagedHarnessRunRecord['modelResolutionKind'];
  readonly routeId?: string | null;
  readonly status: ManagedHarnessRunStatus;
  readonly durationMs: number | null;
  readonly errorMessage: string | null;
  readonly outChars: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface CompactMessageView {
  readonly id: string;
  readonly rowId: number;
  readonly threadId: string | null;
  readonly senderKind: ChatMessageRecord['senderKind'];
  readonly senderId: string;
  readonly createdAt: string;
  readonly origChars: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface StatusProjectionOptions {
  readonly maxChars?: number;
  readonly includeRaw?: boolean;
  readonly messageLimit?: number;
  readonly origin?: ConversationOrigin | 'all';
  readonly status?: ManagedHarnessRunStatus | 'all';
  readonly limit?: number;
}

export function truncateMcpText(text: string, maxChars: number = DEFAULT_MCP_MAX_CHARS): TruncatedMcpText {
  const origChars = text.length;
  const cap = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : DEFAULT_MCP_MAX_CHARS;
  if (origChars <= cap) return { text, origChars, truncated: false };
  const headLen = Math.max(1, Math.floor(cap * 0.7));
  const tailLen = Math.max(0, cap - headLen);
  const omitted = Math.max(0, origChars - headLen - tailLen);
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(origChars - tailLen) : '';
  return {
    text: `${head}\n... [omitted ${omitted} chars; orig=${origChars} chars] ...\n${tail}`,
    origChars,
    truncated: true,
  };
}

export function resolveConversationIdPrefix(facade: DaemonServiceFacade, idOrPrefix: string): string {
  const needle = idOrPrefix.trim();
  if (!needle) throw new Error('Conversation id/prefix must not be empty.');
  const exact = facade.getConversation(needle);
  if (exact) return exact.id;
  const matches = facade.listConversations().filter((c) => c.id.startsWith(needle));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    const preview = matches.slice(0, 5).map((m) => m.id).join(', ');
    throw new Error(`Ambiguous conversationId prefix "${needle}" (${matches.length} matches: ${preview}); specify more characters.`);
  }
  throw new Error(`Conversation not found: ${needle}`);
}

export function resolveRunIdPrefix(facade: DaemonServiceFacade, idOrPrefix: string): string {
  const needle = idOrPrefix.trim();
  if (!needle) throw new Error('Run id/prefix must not be empty.');
  const exact = facade.getManagedHarness(needle);
  if (exact) return exact.runId;
  const matches = facade.listManagedHarnesses().filter((r) => r.runId.startsWith(needle));
  if (matches.length === 1) return matches[0]!.runId;
  if (matches.length > 1) {
    const preview = matches.slice(0, 5).map((m) => m.runId).join(', ');
    throw new Error(`Ambiguous runId prefix "${needle}" (${matches.length} matches: ${preview}); specify more characters.`);
  }
  throw new Error(`Managed harness run not found: ${needle}`);
}

function stripWorkspacePrefix(normalized: string, baseCwd: string): string | null {
  if (!baseCwd) return normalized;
  for (const prefix of [`${baseCwd}/`, `/private${baseCwd}/`]) {
    if (normalized.startsWith(prefix)) {
      const rel = normalized.slice(prefix.length);
      return rel && rel !== '.' ? rel : null;
    }
  }
  return normalized;
}

function normalizeWorkspaceRelPath(rawPath: string, baseCwd: string): string | null {
  const slashPath = rawPath.trim().replace(/\\/g, '/');
  if (!slashPath || slashPath === '.') return null;
  const normalized = path.posix.normalize(slashPath);
  if (normalized === '.' || normalized === '..') return null;
  const stripped = stripWorkspacePrefix(normalized, baseCwd);
  if (!stripped) return null;
  return stripped.length > 1 && stripped.endsWith('/') ? stripped.slice(0, -1) : stripped;
}

function collectToolCallPaths(seen: Set<string>, args: unknown, baseCwd: string): void {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  const record = args as Record<string, unknown>;
  for (const key of FILE_PATH_KEYS) {
    const value = record[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const clean = normalizeWorkspaceRelPath(value, baseCwd);
    if (clean) seen.add(clean);
    if (seen.size >= MAX_TOUCHED_FILES) return;
  }
}

export function extractCompactTouchedFiles(
  run: Pick<ManagedHarnessRunRecord, 'cwd' | 'toolCalls'>,
): string[] {
  const baseCwd = run.cwd ? path.posix.normalize(run.cwd.replace(/\\/g, '/')).replace(/\/+$/, '') : '';
  const seen = new Set<string>();
  for (const tc of run.toolCalls) {
    collectToolCallPaths(seen, tc.arguments, baseCwd);
    if (seen.size >= MAX_TOUCHED_FILES) break;
  }
  return [...seen];
}

function readRunText(run: Pick<ManagedHarnessRunRecord, 'finalOutput' | 'textBuffer'>): string {
  if (run.finalOutput && run.finalOutput.length > 0) return run.finalOutput;
  return run.textBuffer || '';
}

export function projectCompactManagedRun(
  run: ManagedHarnessRunRecord,
  maxChars: number = DEFAULT_MCP_MAX_CHARS,
): CompactManagedRunView {
  const body = truncateMcpText(readRunText(run), maxChars);
  return {
    runId: run.runId,
    parentConversationId: run.parentConversationId,
    role: run.role,
    title: run.title,
    harness: run.harness,
    resolvedModel: run.resolvedModel,
    modelSource: run.modelSource,
    ...(run.modelResolutionKind ? { modelResolutionKind: run.modelResolutionKind } : {}),
    ...(run.routeId ? { routeId: run.routeId } : {}),
    ...(run.routeSourceKey ? { routeSourceKey: run.routeSourceKey } : {}),
    ...(run.providerId ? { providerId: run.providerId } : {}),
    status: run.status,
    durationMs: run.durationMs,
    errorMessage: run.errorMessage,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    origChars: body.origChars,
    truncated: body.truncated,
    body: body.text,
    touchedFiles: extractCompactTouchedFiles(run),
  };
}

export function projectManagedRun(
  run: ManagedHarnessRunRecord,
  opts?: { maxChars?: number; includeRaw?: boolean },
): ManagedHarnessRunRecord | CompactManagedRunView {
  if (opts?.includeRaw === true) return run;
  return projectCompactManagedRun(run, opts?.maxChars ?? DEFAULT_MCP_MAX_CHARS);
}

function projectCompactConversationRun(run: ManagedHarnessRunRecord): CompactConversationRunSummary {
  return {
    runId: run.runId,
    role: run.role,
    title: run.title,
    harness: run.harness,
    resolvedModel: run.resolvedModel,
    modelSource: run.modelSource,
    ...(run.modelResolutionKind ? { modelResolutionKind: run.modelResolutionKind } : {}),
    ...(run.routeId ? { routeId: run.routeId } : {}),
    status: run.status,
    durationMs: run.durationMs,
    errorMessage: run.errorMessage,
    outChars: readRunText(run).length,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
  };
}

function projectCompactMessage(msg: ChatMessageRecord, maxChars: number): CompactMessageView {
  const truncated = truncateMcpText(msg.content, maxChars);
  return {
    id: msg.id,
    rowId: msg.rowId,
    threadId: msg.threadId,
    senderKind: msg.senderKind,
    senderId: msg.senderId,
    createdAt: msg.createdAt,
    origChars: truncated.origChars,
    truncated: truncated.truncated,
    content: truncated.text,
  };
}

function filterRunsByStatus(
  runs: readonly ManagedHarnessRunRecord[],
  status?: ManagedHarnessRunStatus | 'all',
): ManagedHarnessRunRecord[] {
  if (!status || status === 'all') return [...runs];
  return runs.filter((r) => r.status === status);
}

export function projectConversationStatus(
  facade: DaemonServiceFacade,
  health: DaemonHealthSnapshot,
  conversationId: string,
  opts: StatusProjectionOptions,
): Record<string, unknown> {
  const conversation = facade.getConversation(conversationId) ?? null;
  const msgLimit = opts.messageLimit ?? 10;
  const maxChars = opts.maxChars ?? DEFAULT_MCP_MAX_CHARS;
  const rawMessages = conversation ? facade.listMessages({ conversationId, limit: msgLimit, latest: true }).slice(-msgLimit) : [];
  const rawRuns = filterRunsByStatus(facade.listManagedHarnesses(conversationId), opts.status);
  const includeRaw = opts.includeRaw === true;
  return {
    health,
    conversation,
    messages: includeRaw ? rawMessages : rawMessages.map((m) => projectCompactMessage(m, maxChars)),
    managedHarnesses: includeRaw ? rawRuns : rawRuns.map(projectCompactConversationRun),
    pendingPermissions: facade.listPendingPermissions(conversationId),
  };
}

function projectOverviewConversation(c: ConversationRecord, includeRaw: boolean): Record<string, unknown> {
  return {
    id: c.id,
    title: c.title,
    kind: c.kind,
    origin: c.meta?.origin ?? null,
    updatedAt: c.updatedAt,
    ...(includeRaw ? { meta: c.meta ?? null } : {}),
  };
}

export function projectCompactStatusOverview(
  facade: DaemonServiceFacade,
  health: DaemonHealthSnapshot,
  opts: StatusProjectionOptions,
): Record<string, unknown> {
  const limit = opts.limit ?? DEFAULT_OVERVIEW_LIMIT;
  const includeRaw = opts.includeRaw === true;
  const allConvs = facade.listConversations();
  const filteredConvs = opts.origin && opts.origin !== 'all'
    ? allConvs.filter((c) => c.meta?.origin === opts.origin)
    : allConvs;
  const filteredRuns = filterRunsByStatus(facade.listManagedHarnesses(), opts.status).slice(0, limit);
  return {
    health,
    conversations: filteredConvs.slice(0, limit).map((c) => projectOverviewConversation(c, includeRaw)),
    managedHarnesses: includeRaw ? filteredRuns : filteredRuns.map(projectCompactConversationRun),
  };
}
