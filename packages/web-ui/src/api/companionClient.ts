/**
 * Purpose: Typed HTTP client, TTL presence cache, React presence hook, and pure formatting helpers for 1:1 Companion Distiller inspection.
 * Context: Calls GET /api/conversations/:id/companion and feeds SidebarSubagentTree, ConversationRouteBreadcrumbs, and CompanionSubagentView.
 * Exports/Usage: Export fetchConversationCompanion, cache helpers, useConversationCompanionPresence, and token/actor formatters.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { i18n } from '../i18n/index.ts';
import type {
  BlackboardDigestRecord,
  ConversationCompanionSnapshot,
  ConversationMeta,
  ConversationRecord,
} from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export const DEFAULT_COMPANION_TOKEN_WATERMARK = 80_000;
export const MAX_COMPANION_CACHE_ENTRIES = 32;
const DEFAULT_PRESENCE_CACHE_TTL_MS = 30_000;

interface CompanionCacheRecord {
  readonly snapshot: ConversationCompanionSnapshot;
  readonly fetchedAtMs: number;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

const companionCache = new Map<string, CompanionCacheRecord>();
const inflightRequests = new Map<string, Promise<ConversationCompanionSnapshot | null>>();
const cacheListeners = new Set<() => void>();

function notifyCompanionListeners(): void {
  for (const listener of cacheListeners) listener();
}

export function subscribeCompanionCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => { cacheListeners.delete(listener); };
}

function touchCompanionCacheLru(conversationId: string): CompanionCacheRecord | undefined {
  const hit = companionCache.get(conversationId);
  if (!hit) return undefined;
  companionCache.delete(conversationId);
  companionCache.set(conversationId, hit);
  return hit;
}

export function getCachedCompanionSnapshot(conversationId: string): ConversationCompanionSnapshot | null {
  return touchCompanionCacheLru(conversationId)?.snapshot ?? null;
}

export function setCachedCompanionSnapshot(conversationId: string, snapshot: ConversationCompanionSnapshot): void {
  if (companionCache.has(conversationId)) companionCache.delete(conversationId);
  companionCache.set(conversationId, { snapshot, fetchedAtMs: Date.now() });
  while (companionCache.size > MAX_COMPANION_CACHE_ENTRIES) {
    const oldest = companionCache.keys().next().value;
    if (oldest === undefined) break;
    companionCache.delete(oldest);
  }
  notifyCompanionListeners();
}

export function clearCompanionCache(conversationId?: string): void {
  if (conversationId) companionCache.delete(conversationId);
  else companionCache.clear();
  notifyCompanionListeners();
}

export function isCompanionAvailable(snapshot: ConversationCompanionSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  if (snapshot.distillMode === 'off' && !snapshot.session.daemonSessionId) return false;
  return Boolean(
    snapshot.active ||
      snapshot.entries.length > 0 ||
      snapshot.activeDigests.length > 0 ||
      snapshot.session.daemonSessionId,
  );
}

function isDisabledBySnapshot(snapshot: ConversationCompanionSnapshot | null | undefined): boolean {
  return Boolean(snapshot && snapshot.distillMode === 'off' && !snapshot.session.daemonSessionId);
}

function isRoutineOrEphemeralWithoutSession(
  meta: ConversationMeta | undefined,
  snapshot: ConversationCompanionSnapshot | null | undefined,
): boolean {
  if (!meta || snapshot?.session.daemonSessionId) return false;
  if (meta.distillMode === 'off') return true;
  if (meta.origin !== 'routine' && meta.ephemeral !== true) return false;
  return snapshot?.distillMode !== 'auto';
}

export function shouldIncludeCompanion(params: {
  readonly hasCompanion?: boolean;
  readonly companionSnapshot?: ConversationCompanionSnapshot | null;
  readonly conversation?: Pick<ConversationRecord, 'meta'> | null;
}): boolean {
  if (params.hasCompanion === false) return false;
  if (isDisabledBySnapshot(params.companionSnapshot)) return false;
  if (isRoutineOrEphemeralWithoutSession(params.conversation?.meta, params.companionSnapshot)) return false;
  return Boolean(params.hasCompanion) || isCompanionAvailable(params.companionSnapshot);
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

export async function fetchConversationCompanion(
  conversationId: string,
  options?: { baseUrl?: string; signal?: AbortSignal; fetch?: typeof globalThis.fetch },
): Promise<ConversationCompanionSnapshot> {
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const routePath = `/api/conversations/${encodeURIComponent(conversationId)}/companion`;
  const url = `${normalizeBaseUrl(options?.baseUrl)}${routePath}`;
  const response = await fetchFn(url, { method: 'GET', ...(options?.signal ? { signal: options.signal } : {}) });
  const parsed = await parseJsonSafe(response);
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<ConversationCompanionSnapshot>;
    if (env.ok) {
      setCachedCompanionSnapshot(conversationId, env.data);
      return env.data;
    }
    throw new DaemonApiError(
      response.status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${response.status})`,
    );
  }
  throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
}

export function loadConversationCompanionCached(
  conversationId: string,
  options?: { baseUrl?: string; force?: boolean; ttlMs?: number; fetch?: typeof globalThis.fetch },
): Promise<ConversationCompanionSnapshot | null> {
  const ttlMs = options?.ttlMs ?? DEFAULT_PRESENCE_CACHE_TTL_MS;
  const cached = touchCompanionCacheLru(conversationId);
  if (!options?.force && cached && Date.now() - cached.fetchedAtMs < ttlMs) {
    return Promise.resolve(cached.snapshot);
  }
  const existing = inflightRequests.get(conversationId);
  if (existing && !options?.force) return existing;

  const req = fetchConversationCompanion(conversationId, { baseUrl: options?.baseUrl, fetch: options?.fetch })
    .then((snap) => snap)
    .catch(() => cached?.snapshot ?? null)
    .finally(() => {
      if (inflightRequests.get(conversationId) === req) inflightRequests.delete(conversationId);
    });
  inflightRequests.set(conversationId, req);
  return req;
}

export function useConversationCompanionPresence(
  conversationId: string | null | undefined,
  options?: { baseUrl?: string; enabled?: boolean },
): ConversationCompanionSnapshot | null {
  const enabled = options?.enabled !== false;
  const snapshot = useSyncExternalStore(
    subscribeCompanionCache,
    () => (conversationId ? getCachedCompanionSnapshot(conversationId) : null),
    () => null,
  );
  useEffect(() => {
    if (!enabled || !conversationId) return;
    void loadConversationCompanionCached(conversationId, { baseUrl: options?.baseUrl });
  }, [enabled, conversationId, options?.baseUrl]);
  return snapshot;
}

export function formatCompanionTokensCompact(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (safe >= 1000) {
    const k = safe / 1000;
    return Number.isInteger(k) || k >= 10 ? `${Math.round(k)}K` : `${k.toFixed(1)}K`;
  }
  return String(safe);
}

export interface CompanionTokenProgress {
  readonly tokens: number;
  readonly watermark: number;
  readonly percent: number;
  readonly label: string;
  readonly isNearRollover: boolean;
}

export function computeCompanionTokenProgress(
  cumulativeTokens: number,
  tokenWatermark = DEFAULT_COMPANION_TOKEN_WATERMARK,
): CompanionTokenProgress {
  const tokens = Number.isFinite(cumulativeTokens) && cumulativeTokens > 0 ? Math.round(cumulativeTokens) : 0;
  const watermark = Number.isFinite(tokenWatermark) && tokenWatermark > 0
    ? Math.round(tokenWatermark)
    : DEFAULT_COMPANION_TOKEN_WATERMARK;
  const percent = Math.min(100, Math.round((tokens / watermark) * 100));
  return {
    tokens,
    watermark,
    percent,
    label: `${formatCompanionTokensCompact(tokens)} / ${formatCompanionTokensCompact(watermark)}`,
    isNearRollover: percent >= 80,
  };
}

export function formatCompanionActorLabel(actorId: string): string {
  const trimmed = actorId.trim();
  if (trimmed === 'user') return i18n.t('workspace:api.actorUser');
  if (trimmed.startsWith('partner:')) return trimmed.slice('partner:'.length) || i18n.t('workspace:api.actorPartner');
  if (trimmed.startsWith('system:')) return trimmed.slice('system:'.length) || i18n.t('workspace:api.actorSystem');
  return trimmed || i18n.t('workspace:api.actorUnknown');
}

export function resolveCompanionDigestScopeTag(digest: BlackboardDigestRecord): 'G' | 'W' | 'S' | 'U' {
  if (digest.keyId.startsWith('G-') || digest.scopeType === 'global') return 'G';
  if (digest.keyId.startsWith('W-') || digest.scopeType === 'workspace') return 'W';
  if (digest.keyId.startsWith('U-')) return 'U';
  return 'S';
}
