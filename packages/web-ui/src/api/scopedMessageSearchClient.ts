/**
 * Purpose: Typed REST client and paginated fallback for scoped full-history in-conversation literal/CJK search.
 * Context: Calls GET /api/conversations/:id/messages?q=... so Cmd/Ctrl+F searches unloaded history while honoring scoped invite auth.
 * Exports/Usage: Export ScopedMessageSearchMatch, ScopedMessageSearchResult, SearchScopedMessagesOptions, and searchScopedConversationMessages.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./remoteServerTransport.ts, ../types/index.ts.
 */
import type { ChatMessageRecord, MessagePageResult } from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl, type DaemonApiClient } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface ScopedMessageSearchMatch {
  readonly messageId: string;
  readonly rowId: number;
  readonly streamSeq: number;
  readonly occurrenceCount: number;
}

export interface ScopedMessageSearchResult {
  readonly query: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly matches: readonly ScopedMessageSearchMatch[];
  readonly totalOccurrences: number;
}

export interface SearchScopedMessagesOptions {
  readonly baseUrl?: string;
  readonly client?: Pick<DaemonApiClient, 'baseUrl' | 'listMessages' | 'listMessagesPage'>;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly query: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof globalThis.fetch;
}

interface ScopedSearchEnvelope {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const MAX_FALLBACK_PAGES = 60;
const FALLBACK_PAGE_LIMIT = 200;

function countLiteralOccurrences(haystackLower: string, needleLower: string): number {
  let count = 0;
  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

function isHiddenMessage(msg: ChatMessageRecord): boolean {
  if (msg.meta?.queuedPending === true) return true;
  if (msg.meta?.kind === 'turn_error') return false;
  if (msg.senderKind !== 'partner') return false;
  const trimmed = msg.content.trim();
  if (trimmed === 'NO_REPLY') {
    const traj = msg.meta?.trajectory as { readonly toolCalls?: unknown[] } | undefined;
    return !Array.isArray(traj?.toolCalls) || traj.toolCalls.length === 0;
  }
  return trimmed.length === 0;
}

function filterAndRankScopedMessages(
  messages: readonly ChatMessageRecord[],
  conversationId: string,
  threadId: string | null,
  query: string,
): ScopedMessageSearchResult {
  const trimmed = query.trim();
  if (!trimmed) return { query: '', conversationId, threadId, matches: [], totalOccurrences: 0 };
  const needleLower = trimmed.toLowerCase();
  const byId = new Map<string, ChatMessageRecord>();
  for (const msg of messages) {
    if (msg.conversationId !== conversationId || (msg.threadId ?? null) !== threadId) continue;
    byId.set(msg.id, msg);
  }
  const sorted = Array.from(byId.values()).sort((a, b) => (a.rowId !== b.rowId ? a.rowId - b.rowId : a.streamSeq - b.streamSeq));
  const matches: ScopedMessageSearchMatch[] = [];
  let totalOccurrences = 0;
  for (const msg of sorted) {
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content || isHiddenMessage(msg)) continue;
    const occurrenceCount = countLiteralOccurrences(content.toLowerCase(), needleLower);
    if (occurrenceCount > 0) {
      matches.push({ messageId: msg.id, rowId: msg.rowId, streamSeq: msg.streamSeq, occurrenceCount });
      totalOccurrences += occurrenceCount;
    }
  }
  return { query: trimmed, conversationId, threadId, matches, totalOccurrences };
}

function parseScopedSearchPayload(
  raw: unknown,
  conversationId: string,
  threadId: string | null,
): ScopedMessageSearchResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.matches)) return null;
  if (typeof rec.conversationId === 'string' && rec.conversationId !== conversationId) return null;
  if ((typeof rec.threadId === 'string' ? rec.threadId : null) !== threadId) return null;
  const matches: ScopedMessageSearchMatch[] = [];
  let totalOccurrences = 0;
  for (const item of rec.matches) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.messageId !== 'string' || typeof row.rowId !== 'number') continue;
    const occ = typeof row.occurrenceCount === 'number' && row.occurrenceCount > 0 ? Math.trunc(row.occurrenceCount) : 1;
    matches.push({
      messageId: row.messageId,
      rowId: row.rowId,
      streamSeq: typeof row.streamSeq === 'number' ? row.streamSeq : row.rowId,
      occurrenceCount: occ,
    });
    totalOccurrences += occ;
  }
  return {
    query: typeof rec.query === 'string' ? rec.query : '',
    conversationId,
    threadId,
    matches,
    totalOccurrences: typeof rec.totalOccurrences === 'number' ? rec.totalOccurrences : totalOccurrences,
  };
}

async function fetchLegacyPage(
  client: Pick<DaemonApiClient, 'listMessages' | 'listMessagesPage'>,
  input: { conversationId: string; threadId: string | null; beforeRowId?: number; latest?: boolean; limit: number; signal?: AbortSignal },
): Promise<MessagePageResult> {
  if (client.listMessagesPage) return client.listMessagesPage(input);
  const messages = await client.listMessages(input);
  return {
    messages,
    hasMore: messages.length >= input.limit,
    oldestRowId: messages[0]?.rowId ?? null,
    newestRowId: messages[messages.length - 1]?.rowId ?? null,
  };
}

async function paginateScopedMessagesFallback(
  client: Pick<DaemonApiClient, 'listMessages' | 'listMessagesPage'>,
  conversationId: string,
  threadId: string | null,
  query: string,
  signal?: AbortSignal,
): Promise<ScopedMessageSearchResult> {
  const collected: ChatMessageRecord[] = [];
  let beforeRowId: number | undefined;
  for (let i = 0; i < MAX_FALLBACK_PAGES; i += 1) {
    if (signal?.aborted) break;
    const page = await fetchLegacyPage(client, {
      conversationId,
      threadId,
      ...(beforeRowId !== undefined ? { beforeRowId } : { latest: true }),
      limit: FALLBACK_PAGE_LIMIT,
      signal,
    });
    if (page.messages.length === 0) break;
    collected.push(...page.messages);
    const nextCursor = page.oldestRowId ?? page.messages[0]?.rowId ?? null;
    if (!page.hasMore || nextCursor === null || (beforeRowId !== undefined && nextCursor >= beforeRowId)) break;
    beforeRowId = nextCursor;
  }
  return filterAndRankScopedMessages(collected, conversationId, threadId, query);
}

function parseEnvelopeJson(text: string, status: number): ScopedSearchEnvelope | null {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as ScopedSearchEnvelope;
  } catch {
    throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed scoped search JSON.');
  }
}

export async function searchScopedConversationMessages(
  options: SearchScopedMessagesOptions,
): Promise<ScopedMessageSearchResult> {
  const threadId = options.threadId ?? null;
  const trimmed = options.query.trim();
  if (!trimmed) {
    return { query: '', conversationId: options.conversationId, threadId, matches: [], totalOccurrences: 0 };
  }
  const base = normalizeBaseUrl(options.baseUrl ?? options.client?.baseUrl);
  const params = new URLSearchParams({ q: trimmed });
  if (threadId) params.set('threadId', threadId);
  const fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const headers = applyActiveServerAuthHeader(new Headers(), base);
  const path = `/api/conversations/${encodeURIComponent(options.conversationId)}/messages?${params.toString()}`;
  const response = await fetcher(`${base}${path}`, {
    method: 'GET',
    credentials: 'include',
    headers,
    signal: options.signal,
  });
  const parsed = parseEnvelopeJson(await response.text(), response.status);
  if (!response.ok || parsed?.ok !== true) {
    throw new DaemonApiError(
      response.status,
      parsed?.error?.code ?? 'SCOPED_SEARCH_ERROR',
      parsed?.error?.message ?? `HTTP ${response.status} on ${path}`,
    );
  }
  const structured = parseScopedSearchPayload(parsed.data, options.conversationId, threadId);
  if (structured) return structured;
  if (options.client) {
    return paginateScopedMessagesFallback(options.client, options.conversationId, threadId, trimmed, options.signal);
  }
  const fallbackList = Array.isArray(parsed.data)
    ? (parsed.data as ChatMessageRecord[])
    : Array.isArray((parsed.data as { messages?: unknown } | undefined)?.messages)
      ? ((parsed.data as { messages: ChatMessageRecord[] }).messages)
      : [];
  return filterAndRankScopedMessages(fallbackList, options.conversationId, threadId, trimmed);
}
