/**
 * Purpose: Typed HTTP REST client for @multiagent/daemon-server API routes, imports, and partner soul lookups.
 * Context: Unwraps { ok: true, data } envelopes, normalizes Phase 4A/4B payloads, and maps errors to DaemonApiError.
 * Exports/Usage: Export DaemonApiError, DaemonApiClient, ConnectedDaemonClient, normalizeBaseUrl, and createDaemonClient.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) or modern browser fetch; ../types/index.ts.
 */
import type {
  ChatMessageRecord,
  ConversationDetailRecord,
  ConversationRecord,
  CreateConversationInput,
  CreateRoutineInput,
  CreateTaskHandoffInput,
  CreateThreadInput,
  DaemonHealthSnapshot,
  ExecuteImportInput,
  ExecuteImportRequest,
  ExecuteImportResult,
  HarnessId,
  ImageAttachment,
  ImportCandidateSummary,
  ImportScanResult,
  MessageDispatchResult,
  MessagePageResult,
  PartnerDetailRecord,
  PartnerSoulResponse,
  PermissionRespondInput,
  PermissionTicketRecord,
  PostConversationMessageInput,
  RegisteredPartnerRecord,
  RoutineRecord,
  RoutineTriggerResult,
  SessionTrajectoryResponse,
  SingleExecuteImportResult,
  SteerSessionResult,
  TaskHandoffRecord,
  TopicThreadRecord,
  UpdateRoutineInput,
  UpdateWorkbenchSettingsInput,
  UpsertPartnerInput,
  WorkbenchSettings,
} from '../types/index.ts';
import { normalizeWorkbenchSettings } from '../types/index.ts';
import {
  classifyImportSource,
  normalizeExecuteImportResult,
  normalizeImportScanResult,
  normalizePartnerSoulResponse,
  toImportCandidateSummary,
} from './importNormalizers.ts';
import {
  buildPhase6Methods,
  type Phase6DaemonClientMethods,
  type Phase6OptionalClientMethods,
} from './daemonClientPhase6.ts';
import { buildPhase7Methods, type Phase7DaemonClientMethods, type Phase7OptionalClientMethods } from './daemonClientPhase7.ts';
import { buildWorkflowClientMethods, type WorkflowDaemonClientMethods, type WorkflowOptionalClientMethods } from './daemonClientWorkflow.ts';
import { DEFAULT_HEALTH_TIMEOUT_MS, fetchWithTimeout, type RequestTimeoutOptions } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export const HUMAN_CALLER_HEADERS = {
  'X-MBot-Caller-Kind': 'human',
  'X-MBot-Caller-Id': 'user',
} as const;

const MUTATION_HTTP_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export class DaemonApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'DaemonApiError';
    this.status = status;
    this.code = code;
  }
}

export interface DaemonClientOptions {
  fetch?: typeof globalThis.fetch;
}

export interface DaemonApiClient extends Phase6OptionalClientMethods, Phase7OptionalClientMethods, WorkflowOptionalClientMethods {
  readonly baseUrl: string;
  buildEventsUrl(afterSeq?: number, conversationId?: string): string;
  getHealth(options?: RequestTimeoutOptions): Promise<DaemonHealthSnapshot>;
  listPartners(): Promise<RegisteredPartnerRecord[]>;
  reloadPartners(): Promise<RegisteredPartnerRecord[]>;
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord>;
  listConversations(): Promise<ConversationRecord[]>;
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  getConversation(conversationId: string): Promise<ConversationDetailRecord>;
  listThreads(conversationId: string): Promise<TopicThreadRecord[]>;
  createThread(input: CreateThreadInput): Promise<TopicThreadRecord>;
  listMessages(input: {
    conversationId: string; threadId?: string | null; afterRowId?: number; beforeRowId?: number; latest?: boolean; limit?: number; signal?: AbortSignal;
  }): Promise<ChatMessageRecord[]>;
  listMessagesPage?(input: {
    conversationId: string; threadId?: string | null; afterRowId?: number; beforeRowId?: number; latest?: boolean; limit?: number; signal?: AbortSignal;
  }): Promise<MessagePageResult>;
  fetchMessageTrajectory?(messageId: string): Promise<SessionTrajectoryResponse>;
  fetchSessionTrajectory?(harness: string, externalSessionId: string): Promise<SessionTrajectoryResponse>;
  postMessage(input: PostConversationMessageInput): Promise<{
    userMessage: ChatMessageRecord;
    dispatches: MessageDispatchResult[];
  }>;
  steerSession(
    daemonSessionId: string,
    text: string,
    attachments?: readonly ImageAttachment[],
  ): Promise<SteerSessionResult>;
  abortSession(daemonSessionId: string): Promise<{ aborted: true }>;
  listPendingPermissions(conversationId?: string): Promise<PermissionTicketRecord[]>;
  respondPermission(requestId: string, input: PermissionRespondInput): Promise<PermissionTicketRecord>;
  createTaskHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord>;
  listTaskHandoffs(conversationId: string): Promise<TaskHandoffRecord[]>;
  listRoutines(): Promise<RoutineRecord[]>;
  createRoutine(input: CreateRoutineInput): Promise<RoutineRecord>;
  updateRoutine(routineId: string, patch: UpdateRoutineInput): Promise<RoutineRecord>;
  deleteRoutine(routineId: string): Promise<{ deleted: boolean }>;
  triggerRoutineNow(routineId: string): Promise<RoutineTriggerResult>;
  scanImports(): Promise<ImportCandidateSummary[]>;
  executeImport(input: ExecuteImportRequest): Promise<SingleExecuteImportResult>;
  scanImportCatalog?(): Promise<ImportScanResult>;
  executeImports?(input: ExecuteImportInput): Promise<ExecuteImportResult>;
  getPartnerSoul?(partnerId: string): Promise<PartnerSoulResponse>;
  getSettings?(): Promise<WorkbenchSettings>;
  updateSettings?(input: UpdateWorkbenchSettingsInput): Promise<WorkbenchSettings>;
  getPartnerDetail?(partnerId: string): Promise<PartnerDetailRecord>;
  createPartner?(input: UpsertPartnerInput): Promise<PartnerDetailRecord>;
  updatePartner?(partnerId: string, input: UpsertPartnerInput): Promise<PartnerDetailRecord>;
  deletePartner?(partnerId: string): Promise<{ deleted?: boolean; partnerId?: string; deletedId?: string }>;
}

export type ConnectedDaemonClient = DaemonApiClient &
  Phase6DaemonClientMethods &
  Phase7DaemonClientMethods &
  WorkflowDaemonClientMethods & {
    listMessagesPage(input: {
      conversationId: string;
      threadId?: string | null;
      afterRowId?: number;
      beforeRowId?: number;
      latest?: boolean;
      limit?: number;
    }): Promise<MessagePageResult>;
    fetchMessageTrajectory(messageId: string): Promise<SessionTrajectoryResponse>;
    fetchSessionTrajectory(harness: string, externalSessionId: string): Promise<SessionTrajectoryResponse>;
    scanImportCatalog(): Promise<ImportScanResult>;
    executeImports(input: ExecuteImportInput): Promise<ExecuteImportResult>;
    getPartnerSoul(partnerId: string): Promise<PartnerSoulResponse>;
    getSettings(): Promise<WorkbenchSettings>;
    updateSettings(input: UpdateWorkbenchSettingsInput): Promise<WorkbenchSettings>;
    getPartnerDetail(partnerId: string): Promise<PartnerDetailRecord>;
    createPartner(input: UpsertPartnerInput): Promise<PartnerDetailRecord>;
    updatePartner(partnerId: string, input: UpsertPartnerInput): Promise<PartnerDetailRecord>;
    deletePartner(partnerId: string): Promise<{ deleted?: boolean; partnerId?: string; deletedId?: string }>;
  };

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

export function normalizeBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl ?? '').trim();
  return trimmed.replace(/\/+$/, '');
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

function buildRequestHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (MUTATION_HTTP_METHODS.has(method)) {
    if (!headers.has('X-MBot-Caller-Kind')) headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    if (!headers.has('X-MBot-Caller-Id')) headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (init?.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return headers;
}

async function requestJson<T>(
  fetchFn: typeof globalThis.fetch,
  baseUrl: string,
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const headers = applyActiveServerAuthHeader(buildRequestHeaders(init), baseUrl);
  const response = await fetchWithTimeout(fetchFn, `${baseUrl}${path}`, {
    ...init,
    credentials: init?.credentials ?? 'include',
    headers,
  });
  const parsed = (await parseJsonSafe(response)) as ApiEnvelope<T> | null;
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    if (parsed.ok) return parsed.data;
    throw new DaemonApiError(response.status, parsed.error?.code ?? 'DAEMON_ERROR', parsed.error?.message ?? `Request failed (${response.status})`);
  }
  if (!response.ok) throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${path}`);
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${path}`);
}

interface ListMessagesQueryInput {
  threadId?: string | null;
  afterRowId?: number;
  beforeRowId?: number;
  latest?: boolean;
  limit?: number;
  signal?: AbortSignal;
}

function buildMessagesQuery(input: ListMessagesQueryInput): string {
  const params = new URLSearchParams();
  if (input.threadId) params.set('threadId', input.threadId);
  if (input.afterRowId !== undefined) params.set('afterRowId', String(input.afterRowId));
  if (input.beforeRowId !== undefined) params.set('beforeRowId', String(input.beforeRowId));
  if (input.latest) params.set('latest', '1');
  if (input.limit !== undefined) params.set('limit', String(input.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

const pickRowId = (val: unknown, fallback?: ChatMessageRecord): number | null =>
  typeof val === 'number' ? val : (fallback?.rowId ?? null);

function normalizeMessagePage(raw: unknown, requestedLimit?: number): MessagePageResult {
  if (Array.isArray(raw)) {
    const messages = raw as ChatMessageRecord[];
    return {
      messages,
      hasMore: requestedLimit !== undefined && messages.length >= requestedLimit,
      oldestRowId: messages[0]?.rowId ?? null,
      newestRowId: messages[messages.length - 1]?.rowId ?? null,
    };
  }
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const messages = Array.isArray(rec.messages) ? (rec.messages as ChatMessageRecord[]) : [];
  return {
    messages,
    hasMore: Boolean(rec.hasMore),
    oldestRowId: pickRowId(rec.oldestRowId, messages[0]),
    newestRowId: pickRowId(rec.newestRowId, messages[messages.length - 1]),
  };
}

function extractBatchCandidateRefs(
  input: ExecuteImportInput,
): Array<{ key: string; source: string; externalId: string }> {
  if (input.candidates && input.candidates.length > 0) {
    return input.candidates.map((c) => {
      const info = classifyImportSource(c.source);
      return {
        key: c.key || `${info.canonicalSource}::${c.externalId}`,
        source: c.source,
        externalId: c.externalId,
      };
    });
  }
  if (input.keys && input.keys.length > 0) {
    return input.keys.map((key) => {
      const sep = key.indexOf('::');
      const rawSource = sep > 0 ? key.slice(0, sep) : 'antigravity';
      const externalId = sep > 0 ? key.slice(sep + 2) : key;
      return { key, source: rawSource, externalId };
    });
  }
  return (input.externalIds ?? []).map((externalId) => ({
    key: `antigravity::${externalId}`,
    source: 'antigravity',
    externalId,
  }));
}

function toValidImportSource(rawSource: string): ExecuteImportRequest['source'] {
  const key = rawSource.trim().toLowerCase();
  if (key === 'claude' || key === 'claude-code' || key === 'antigravity-cli') return key;
  return 'antigravity';
}

async function runResilientBatchImport(
  send: <T>(method: 'POST', path: string, body?: unknown) => Promise<T>,
  input: ExecuteImportInput,
): Promise<ExecuteImportResult> {
  const refs = extractBatchCandidateRefs(input);
  if (refs.length === 0) return { importedConversationIds: [], items: [] };

  const mergedIds: string[] = [];
  const mergedItems: ExecuteImportResult['items'] = [];
  for (const ref of refs) {
    const raw = await send<unknown>('POST', '/api/imports/execute', {
      source: toValidImportSource(ref.source),
      externalId: ref.externalId,
      ...(input.forceReimport ? { forceReimport: true } : {}),
    });
    const norm = normalizeExecuteImportResult(raw, ref);
    for (const id of norm.importedConversationIds) {
      if (!mergedIds.includes(id)) mergedIds.push(id);
    }
    mergedItems.push(...norm.items);
  }
  return { importedConversationIds: mergedIds, items: mergedItems };
}

const isNotFoundDaemonError = (err: unknown): boolean => err instanceof DaemonApiError && err.status === 404;

async function fetchDefaultPartnerSoul(get: <T>(path: string) => Promise<T>, partnerId: string): Promise<PartnerSoulResponse> {
  try {
    const list = await get<RegisteredPartnerRecord[]>('/api/partners');
    const found = Array.isArray(list) ? list.find((p) => p.partnerId === partnerId) : undefined;
    if (found) return normalizePartnerSoulResponse(partnerId, found);
  } catch (err) {
    if (!isNotFoundDaemonError(err)) throw err;
  }
  return { partnerId, content: '' };
}

async function fetchPartnerSoulGracefully(get: <T>(path: string) => Promise<T>, partnerId: string): Promise<PartnerSoulResponse> {
  if (partnerId === 'default-agy' || partnerId === 'default-claude') return fetchDefaultPartnerSoul(get, partnerId);
  try {
    const detail = await get<PartnerDetailRecord>(`/api/partners/${encodeURIComponent(partnerId)}/detail`);
    if (detail && typeof detail.soulMarkdown === 'string') return { partnerId: detail.id || partnerId, content: detail.soulMarkdown };
  } catch (err) {
    if (!isNotFoundDaemonError(err)) throw err;
  }
  return { partnerId, content: '' };
}

type GetRequest = <T>(path: string, options?: RequestTimeoutOptions) => Promise<T>;
type SendRequest = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

function buildSettingsAndPartnerCrudMethods(get: GetRequest, send: SendRequest) {
  return {
    getSettings: async () => normalizeWorkbenchSettings(await get<unknown>('/api/settings')),
    updateSettings: async (input: UpdateWorkbenchSettingsInput) =>
      normalizeWorkbenchSettings(await send<unknown>('PUT', '/api/settings', input)),
    getPartnerDetail: (partnerId: string) =>
      get<PartnerDetailRecord>(`/api/partners/${encodeURIComponent(partnerId)}/detail`),
    createPartner: (input: UpsertPartnerInput) => send<PartnerDetailRecord>('POST', '/api/partners', input),
    updatePartner: (partnerId: string, input: UpsertPartnerInput) =>
      send<PartnerDetailRecord>('PUT', `/api/partners/${encodeURIComponent(partnerId)}`, input),
    deletePartner: (partnerId: string) =>
      send<{ deleted?: boolean; partnerId?: string; deletedId?: string }>('DELETE', `/api/partners/${encodeURIComponent(partnerId)}`),
  };
}

const MAX_TRAJECTORY_CACHE_ENTRIES = 24;

function buildTrajectoryMethods(get: GetRequest, cache: Map<string, SessionTrajectoryResponse>) {
  const fetchCached = async (key: string, path: string): Promise<SessionTrajectoryResponse> => {
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
    const res = await get<SessionTrajectoryResponse>(path);
    if (cache.has(key)) cache.delete(key);
    cache.set(key, res);
    while (cache.size > MAX_TRAJECTORY_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return res;
  };
  return {
    fetchMessageTrajectory: (messageId: string) => fetchCached(`msg:${messageId}`, `/api/messages/${encodeURIComponent(messageId)}/trajectory`),
    fetchSessionTrajectory: (harness: string, externalSessionId: string) =>
      fetchCached(`sess:${harness}:${externalSessionId}`, `/api/sessions/trajectory?${new URLSearchParams({ harness, externalSessionId }).toString()}`),
  };
}

function buildConversationMethods(get: GetRequest, send: SendRequest) {
  return {
    getHealth: (options?: RequestTimeoutOptions) =>
      get<DaemonHealthSnapshot>('/api/health', {
        timeoutMs: options?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
        signal: options?.signal,
      }),
    listPartners: () => get<RegisteredPartnerRecord[]>('/api/partners'),
    reloadPartners: () => send<RegisteredPartnerRecord[]>('POST', '/api/partners/reload'),
    setPartnerDefaultHarness: (partnerId: string, harness: HarnessId) =>
      send<RegisteredPartnerRecord>('PATCH', `/api/partners/${encodeURIComponent(partnerId)}/harness`, { harness }),
    listConversations: () => get<ConversationRecord[]>('/api/conversations'),
    createConversation: (input: CreateConversationInput) => send<ConversationRecord>('POST', '/api/conversations', input),
    getConversation: (id: string) => get<ConversationDetailRecord>(`/api/conversations/${encodeURIComponent(id)}`),
    listThreads: (id: string) => get<TopicThreadRecord[]>(`/api/conversations/${encodeURIComponent(id)}/threads`),
    createThread: (input: CreateThreadInput) =>
      send<TopicThreadRecord>('POST', `/api/conversations/${encodeURIComponent(input.conversationId)}/threads`, input),
    listMessages: async (input: ListMessagesQueryInput & { conversationId: string }) => {
      const raw = await get<unknown>(
        `/api/conversations/${encodeURIComponent(input.conversationId)}/messages${buildMessagesQuery(input)}`,
        { signal: input.signal },
      );
      return normalizeMessagePage(raw, input.limit).messages;
    },
    listMessagesPage: async (input: ListMessagesQueryInput & { conversationId: string }) => {
      const raw = await get<unknown>(
        `/api/conversations/${encodeURIComponent(input.conversationId)}/messages${buildMessagesQuery(input)}`,
        { signal: input.signal },
      );
      return normalizeMessagePage(raw, input.limit);
    },
    postMessage: (input: PostConversationMessageInput) =>
      send<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
        'POST',
        `/api/conversations/${encodeURIComponent(input.conversationId)}/messages`,
        input,
      ),
  };
}

function buildSessionRoutineImportMethods(get: GetRequest, send: SendRequest) {
  return {
    steerSession: (
      daemonSessionId: string,
      text: string,
      attachments?: readonly ImageAttachment[],
    ) =>
      send<SteerSessionResult>(
        'POST',
        `/api/sessions/${encodeURIComponent(daemonSessionId)}/steer`,
        attachments && attachments.length > 0 ? { text, attachments } : { text },
      ),
    abortSession: (daemonSessionId: string) =>
      send<{ aborted: true }>('POST', `/api/sessions/${encodeURIComponent(daemonSessionId)}/abort`),
    listPendingPermissions: (conversationId?: string) => {
      const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return get<PermissionTicketRecord[]>(`/api/permissions/pending${qs}`);
    },
    respondPermission: (requestId: string, input: PermissionRespondInput) =>
      send<PermissionTicketRecord>('POST', `/api/permissions/${encodeURIComponent(requestId)}/respond`, input),
    createTaskHandoff: (input: CreateTaskHandoffInput) => send<TaskHandoffRecord>('POST', '/api/handoffs', input),
    listTaskHandoffs: (id: string) => get<TaskHandoffRecord[]>(`/api/conversations/${encodeURIComponent(id)}/handoffs`),
    listRoutines: () => get<RoutineRecord[]>('/api/routines'),
    createRoutine: (input: CreateRoutineInput) => send<RoutineRecord>('POST', '/api/routines', input),
    updateRoutine: (routineId: string, patch: UpdateRoutineInput) =>
      send<RoutineRecord>('PATCH', `/api/routines/${encodeURIComponent(routineId)}`, patch),
    deleteRoutine: (routineId: string) =>
      send<{ deleted: boolean }>('DELETE', `/api/routines/${encodeURIComponent(routineId)}`),
    triggerRoutineNow: (routineId: string) =>
      send<RoutineTriggerResult>('POST', `/api/routines/${encodeURIComponent(routineId)}/run`),
    scanImports: async () => {
      const raw = await get<unknown>('/api/imports/scan');
      return Array.isArray(raw) ? (raw as ImportCandidateSummary[]) : normalizeImportScanResult(raw).candidates.map(toImportCandidateSummary);
    },
    scanImportCatalog: async () => normalizeImportScanResult(await get<unknown>('/api/imports/scan')),
    executeImport: (input: ExecuteImportRequest) => send<SingleExecuteImportResult>('POST', '/api/imports/execute', input),
    executeImports: (input: ExecuteImportInput) => runResilientBatchImport(send, input),
    getPartnerSoul: (partnerId: string) => fetchPartnerSoulGracefully(get, partnerId),
  };
}

export function createDaemonClient(baseUrl?: string, options?: DaemonClientOptions): ConnectedDaemonClient {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const fetchFn = options?.fetch ?? globalThis.fetch.bind(globalThis);
  const get: GetRequest = <T>(path: string, reqOpts?: RequestTimeoutOptions) =>
    requestJson<T>(fetchFn, normalizedBase, path, { method: 'GET', ...reqOpts });
  const send: SendRequest = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
    requestJson<T>(fetchFn, normalizedBase, path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const trajectoryCache = new Map<string, SessionTrajectoryResponse>();

  return {
    baseUrl: normalizedBase,
    buildEventsUrl(afterSeq?: number, conversationId?: string) {
      const params = new URLSearchParams();
      if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq));
      if (conversationId) params.set('conversationId', conversationId);
      const qs = params.toString();
      return `${normalizedBase}/api/events${qs ? `?${qs}` : ''}`;
    },
    ...buildConversationMethods(get, send),
    ...buildTrajectoryMethods(get, trajectoryCache),
    ...buildSessionRoutineImportMethods(get, send),
    ...buildSettingsAndPartnerCrudMethods(get, send),
    ...buildPhase6Methods(get, send),
    ...buildPhase7Methods(get, send),
    ...buildWorkflowClientMethods(get, send),
  };
}
