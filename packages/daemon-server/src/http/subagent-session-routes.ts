/**
 * Purpose: HTTP REST route builder for live Claude CLI and Antigravity native subagent session inspection.
 * Context: Exposes POST /api/subagents/claude-session and POST /api/subagents/agy-session using disk correlation and live JSONL parsing.
 * Exports/Usage: Export buildSubagentSessionRoutes, ClaudeSubagentSessionRequestSchema, and AgySubagentSessionRequestSchema.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, and ../imports/*-subagent-resolver.ts.
 */
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { inspectBgTaskLog, resolveDefaultAllowedBgLogRoots } from '../imports/agy-bg-task-inspector.ts';
import { resolveAgySubagentSession } from '../imports/agy-subagent-resolver.ts';
import { resolveClaudeCliSubagentSession } from '../imports/claude-cli-subagent-resolver.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export const ClaudeSubagentSessionRequestSchema = z.object({
  cwd: z.string().optional(),
  sessionId: z.string().optional(),
  command: z.string().optional(),
  agentType: z.string().optional(),
  promptSnippet: z.string().optional(),
  startedAt: z.string().optional(),
});

export const AgySubagentSessionRequestSchema = z.object({
  conversationId: z.string().optional(),
  messageId: z.string().optional(),
  parentExternalSessionId: z.string().optional(),
  agyAccountId: z.string().optional(),
  roleLabel: z.string().optional(),
  promptSnippet: z.string().optional(),
  startedAt: z.string().optional(),
  toolCallId: z.string().optional(),
});

export const AgySubagentBatchItemSchema = z.object({
  conversationId: z.string().optional(),
  messageId: z.string().optional(),
  toolCallId: z.string().optional(),
  childConversationId: z.string().optional(),
  prompt: z.string().optional(),
  role: z.string().optional(),
  startedAt: z.string().optional(),
});

export const AgySubagentBatchStatusRequestSchema = z.object({
  items: z.array(AgySubagentBatchItemSchema).max(24),
});
export interface SubagentSessionRoutesOptions {
  readonly claudeProjectsDir?: string;
  readonly stateDir?: string;
  readonly agyRoots?: readonly string[];
}

interface FacadeInternals {
  store?: DaemonSqliteStore;
  engineService?: EngineService;
}

function readDefaultCwd(facade: DaemonServiceFacade): string | undefined {
  try {
    return facade.getSettings().defaultCwd;
  } catch {
    return undefined;
  }
}

function lookupAgySessionHints(
  facade: DaemonServiceFacade,
  conversationId: string | undefined,
): { externalSessionId?: string; agyAccountId?: string } {
  if (!conversationId?.trim()) return {};
  const store = (facade as FacadeInternals).store;
  const db = store?.database;
  if (!db) return {};
  try {
    const row = db.prepare(
      `SELECT external_session_id, agy_account_id
       FROM partner_thread_sessions
       WHERE conversation_id = ? AND harness = 'agy'
       ORDER BY updated_at DESC
       LIMIT 1`,
    ).get(conversationId.trim()) as { external_session_id?: string | null; agy_account_id?: string | null } | undefined;
    return {
      ...(typeof row?.external_session_id === 'string' && row.external_session_id.trim()
        ? { externalSessionId: row.external_session_id.trim() }
        : {}),
      ...(typeof row?.agy_account_id === 'string' && row.agy_account_id.trim()
        ? { agyAccountId: row.agy_account_id.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

function readAgyStateDir(facade: DaemonServiceFacade, options?: SubagentSessionRoutesOptions): string | undefined {
  const fromPool = (facade as FacadeInternals).engineService?.agyAccountPool?.stateDir;
  if (typeof fromPool === 'string' && fromPool.trim().length > 0) return fromPool.trim();
  return options?.stateDir;
}

function parseAgyRefFromMeta(metaJson?: string | null): { externalSessionId?: string; agyAccountId?: string } {
  if (!metaJson) return {};
  const meta = JSON.parse(metaJson) as { trajectoryRef?: { harness?: string; externalSessionId?: string; agyAccountId?: string } };
  const ref = meta?.trajectoryRef;
  if (ref?.harness !== 'agy') return {};
  const externalSessionId = typeof ref.externalSessionId === 'string' ? ref.externalSessionId.trim() : '';
  const agyAccountId = typeof ref.agyAccountId === 'string' ? ref.agyAccountId.trim() : '';
  return {
    ...(externalSessionId ? { externalSessionId } : {}),
    ...(agyAccountId ? { agyAccountId } : {}),
  };
}

function lookupMessageConversationAndSession(
  facade: DaemonServiceFacade,
  messageId?: string,
): { conversationId?: string; externalSessionId?: string; agyAccountId?: string } {
  const trimmedId = messageId?.trim();
  const db = trimmedId ? (facade as FacadeInternals).store?.database : undefined;
  if (!db || !trimmedId) return {};
  try {
    const row = db.prepare('SELECT conversation_id, meta_json FROM messages WHERE id = ? LIMIT 1').get(trimmedId) as
      | { conversation_id?: string | null; meta_json?: string | null }
      | undefined;
    if (!row) return {};
    const refHints = parseAgyRefFromMeta(row.meta_json);
    const convId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
    return {
      ...(convId ? { conversationId: convId } : {}),
      ...refHints,
    };
  } catch {
    return {};
  }
}

function listConversationAgyEpochSessionIds(facade: DaemonServiceFacade, conversationId?: string): string[] {
  const convId = conversationId?.trim();
  const db = convId ? (facade as FacadeInternals).store?.database : undefined;
  if (!db || !convId) return [];
  try {
    const rows = db.prepare(
      `SELECT DISTINCT external_session_id FROM session_epochs
       WHERE conversation_id = ? AND harness = 'agy' AND external_session_id IS NOT NULL AND external_session_id != ''
       ORDER BY epoch_no DESC LIMIT 24`,
    ).all(convId) as Array<{ external_session_id?: string | null }>;
    return rows.map((r) => (typeof r.external_session_id === 'string' ? r.external_session_id.trim() : '')).filter(Boolean);
  } catch {
    return [];
  }
}

type BatchStatusItemInput = z.infer<typeof AgySubagentBatchItemSchema>;

function formatBatchStatusEntry(
  item: BatchStatusItemInput,
  snap: ReturnType<typeof resolveAgySubagentSession>,
) {
  const childId = snap.childConversationId ?? item.childConversationId;
  return {
    ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
    ...(childId ? { childConversationId: childId } : {}),
    status: snap.status ?? 'pending',
    isLikelyRunning: Boolean(snap.isLikelyRunning),
    ...(snap.completedAt ? { completedAt: snap.completedAt } : {}),
    ...(snap.durationMs !== undefined ? { durationMs: snap.durationMs } : {}),
    toolCallCount: snap.toolCalls.length,
    ...(snap.activeBgTasks?.length ? { activeBgTasks: snap.activeBgTasks } : {}),
  };
}

function resolveSingleBatchItem(
  facade: DaemonServiceFacade,
  item: BatchStatusItemInput,
  getConvHints: (convId?: string) => { externalSessionId?: string; agyAccountId?: string },
  stateDir: string | undefined,
  agyRoots?: readonly string[],
) {
  const msgHints = item.messageId ? lookupMessageConversationAndSession(facade, item.messageId) : {};
  const convId = item.conversationId?.trim() || msgHints.conversationId;
  const convHints = getConvHints(convId);
  const snap = resolveAgySubagentSession({
    conversationId: convId,
    parentExternalSessionId: msgHints.externalSessionId || convHints.externalSessionId,
    agyAccountId: convHints.agyAccountId,
    roleLabel: item.role,
    promptSnippet: item.prompt,
    startedAt: item.startedAt,
    toolCallId: item.toolCallId,
    stateDir,
    ...(agyRoots ? { agyRoots } : {}),
  });
  return formatBatchStatusEntry(item, snap);
}

function resolveBatchAgyStatuses(
  facade: DaemonServiceFacade,
  items: readonly BatchStatusItemInput[],
  options?: SubagentSessionRoutesOptions,
) {
  const hintsCache = new Map<string, { externalSessionId?: string; agyAccountId?: string }>();
  const stateDir = readAgyStateDir(facade, options);
  const getConvHints = (convId?: string) => {
    const key = convId?.trim() ?? '';
    if (!key) return {};
    const existing = hintsCache.get(key);
    if (existing) return existing;
    const loaded = lookupMessageHintsSafe(facade, key);
    hintsCache.set(key, loaded);
    return loaded;
  };
  return items.map((item) => resolveSingleBatchItem(facade, item, getConvHints, stateDir, options?.agyRoots));
}

function lookupMessageHintsSafe(facade: DaemonServiceFacade, key: string) {
  return lookupAgySessionHints(facade, key);
}

function resolveAgySessionWithFallbacks(
  facade: DaemonServiceFacade,
  input: z.infer<typeof AgySubagentSessionRequestSchema>,
  options?: SubagentSessionRoutesOptions,
) {
  const msgHints = input.messageId ? lookupMessageConversationAndSession(facade, input.messageId) : {};
  const convId = input.conversationId?.trim() || msgHints.conversationId;
  const convHints = lookupAgySessionHints(facade, convId);
  const stateDir = readAgyStateDir(facade, options);
  const explicitParent = input.parentExternalSessionId?.trim() || undefined;
  const primaryParent = explicitParent || msgHints.externalSessionId || convHints.externalSessionId;
  const agyAccountId = input.agyAccountId?.trim() || msgHints.agyAccountId || convHints.agyAccountId;
  const baseReq = {
    ...input,
    conversationId: convId,
    agyAccountId,
    stateDir,
    ...(options?.agyRoots ? { agyRoots: options.agyRoots } : {}),
  };
  const first = resolveAgySubagentSession({ ...baseReq, parentExternalSessionId: primaryParent });
  if (first.available || explicitParent) return first;

  const tried = new Set<string>(primaryParent ? [primaryParent] : []);
  for (const epochExtId of listConversationAgyEpochSessionIds(facade, convId)) {
    if (tried.has(epochExtId)) continue;
    tried.add(epochExtId);
    const hit = resolveAgySubagentSession({ ...baseReq, parentExternalSessionId: epochExtId });
    if (hit.available) return hit;
  }
  return primaryParent ? resolveAgySubagentSession({ ...baseReq, parentExternalSessionId: undefined }) : first;
}

export function buildSubagentSessionRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: SubagentSessionRoutesOptions,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/subagents/claude-session', async ({ req, res }) => {
      const input = parseSchema(ClaudeSubagentSessionRequestSchema, await readJsonBody(req));
      const snapshot = resolveClaudeCliSubagentSession(input, {
        claudeProjectsDir: options?.claudeProjectsDir,
        stateDir: readAgyStateDir(facade, options),
        defaultCwd: readDefaultCwd(facade),
      });
      sendJson(res, 200, { ok: true, data: snapshot });
    }),
    route('POST', '/api/subagents/agy-session', async ({ req, res }) => {
      const input = parseSchema(AgySubagentSessionRequestSchema, await readJsonBody(req));
      const snapshot = resolveAgySessionWithFallbacks(facade, input, options);
      sendJson(res, 200, { ok: true, data: snapshot });
    }),
    route('POST', '/api/subagents/agy-status-batch', async ({ req, res }) => {
      const input = parseSchema(AgySubagentBatchStatusRequestSchema, await readJsonBody(req));
      const statuses = resolveBatchAgyStatuses(facade, input.items, options);
      sendJson(res, 200, { ok: true, data: { statuses } });
    }),
    route('GET', '/api/subagents/bg-task-log', ({ res, url }) => {
      const logPath = url.searchParams.get('path')?.trim() ?? '';
      if (!logPath) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_REQUEST', message: 'Missing path query parameter' } });
        return;
      }
      const rawThreshold = Number(url.searchParams.get('stallThresholdMs'));
      const stallThresholdMs = Number.isFinite(rawThreshold) && rawThreshold > 0 ? rawThreshold : undefined;
      const allowedRoots = [
        ...resolveDefaultAllowedBgLogRoots(readAgyStateDir(facade, options)),
        ...(options?.agyRoots ?? []),
      ];
      const inspection = inspectBgTaskLog(logPath, { allowedRoots, ...(stallThresholdMs ? { stallThresholdMs } : {}) });
      if (!inspection.available && inspection.reason === 'Path outside allowed log roots') {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_PATH', message: inspection.reason } });
        return;
      }
      sendJson(res, 200, { ok: true, data: inspection });
    }),
  ];
}
