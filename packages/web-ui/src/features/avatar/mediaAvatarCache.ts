/**
 * Purpose: Authenticated media blob URL resolver and bounded ObjectURL cache for mbot-media:// avatar images.
 * Context: Uses direct HTTP URLs on loopback/cookie-auth and authenticated fetch + URL.createObjectURL when remote Bearer auth is active.
 * Exports/Usage: Export mediaUriToHttpPath, shouldUseAuthenticatedBlobFetch, fetchAuthenticatedMediaUrl, clearMediaAvatarCache, and useResolvedMediaUrl.
 * Prerequisites: React 19, ../../api/daemonClient.ts, ../../api/mediaClient.ts, ../../store/daemonStore.ts, ../../store/serverProfilesStore.ts, ./avatarValue.ts.
 */
import { useEffect, useState } from 'react';
import { normalizeBaseUrl } from '../../api/daemonClient.ts';
import { fetchMediaBlob } from '../../api/mediaClient.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { getActiveServerAuthHeader } from '../../store/serverProfilesStore.ts';
import { MEDIA_BLOB_URI_RE } from './avatarValue.ts';

interface CachedObjectUrlEntry {
  readonly objectUrl: string;
}

const MAX_CACHE_ENTRIES = 128;
const objectUrlCache = new Map<string, CachedObjectUrlEntry>();
const inflightRequests = new Map<string, Promise<string>>();

export function mediaUriToHttpPath(uri: string | null | undefined): string | null {
  if (typeof uri !== 'string') return null;
  const match = MEDIA_BLOB_URI_RE.exec(uri.trim());
  return match ? `/api/media/blobs/${match[1]}` : null;
}

export function shouldUseAuthenticatedBlobFetch(baseUrl: string, authHeader?: string | null): boolean {
  const effectiveAuth = authHeader !== undefined ? authHeader : getActiveServerAuthHeader(normalizeBaseUrl(baseUrl));
  return Boolean(effectiveAuth && effectiveAuth.trim().length > 0);
}

function buildCacheKey(baseUrl: string, httpPath: string, authHeader: string): string {
  return `${baseUrl}::${httpPath}::${authHeader}`;
}

function touchCacheEntry(key: string, objectUrl: string): void {
  if (objectUrlCache.has(key)) objectUrlCache.delete(key);
  objectUrlCache.set(key, { objectUrl });
  while (objectUrlCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = objectUrlCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = objectUrlCache.get(oldestKey);
    objectUrlCache.delete(oldestKey);
    if (evicted && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(evicted.objectUrl);
    }
  }
}

export function clearMediaAvatarCache(): void {
  for (const entry of objectUrlCache.values()) {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.objectUrl);
    }
  }
  objectUrlCache.clear();
  inflightRequests.clear();
}

export function resolveDirectMediaUrl(httpPath: string, baseUrl?: string): string {
  return `${normalizeBaseUrl(baseUrl)}${httpPath}`;
}

export async function fetchAuthenticatedMediaUrl(
  httpPath: string,
  options?: {
    readonly baseUrl?: string;
    readonly authHeader?: string | null;
    readonly fetch?: typeof globalThis.fetch;
  },
): Promise<string> {
  const baseUrl = normalizeBaseUrl(options?.baseUrl);
  const authHeader = options?.authHeader !== undefined
    ? (options.authHeader ?? '')
    : (getActiveServerAuthHeader(baseUrl) ?? '');
  const key = buildCacheKey(baseUrl, httpPath, authHeader);

  const cached = objectUrlCache.get(key);
  if (cached) {
    touchCacheEntry(key, cached.objectUrl);
    return cached.objectUrl;
  }

  const inflight = inflightRequests.get(key);
  if (inflight) return inflight;

  const task = fetchMediaBlob(httpPath, {
    baseUrl,
    authHeader: authHeader || null,
    fetch: options?.fetch,
  })
    .then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      touchCacheEntry(key, objectUrl);
      return objectUrl;
    })
    .finally(() => {
      inflightRequests.delete(key);
    });

  inflightRequests.set(key, task);
  return task;
}

export interface ResolvedMediaUrlState {
  readonly src: string | null;
  readonly loading: boolean;
  readonly error: boolean;
}

export function resolveInitialMediaUrlState(
  uri: string | null | undefined,
  baseUrl: string,
): { readonly immediateSrc: string | null; readonly httpPath: string | null; readonly needsAuthFetch: boolean } {
  const httpPath = mediaUriToHttpPath(uri);
  if (!httpPath) return { immediateSrc: null, httpPath: null, needsAuthFetch: false };
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const needsAuthFetch = shouldUseAuthenticatedBlobFetch(normalizedBase);
  if (!needsAuthFetch) {
    return { immediateSrc: resolveDirectMediaUrl(httpPath, normalizedBase), httpPath, needsAuthFetch: false };
  }
  const authHeader = getActiveServerAuthHeader(normalizedBase) ?? '';
  const cached = objectUrlCache.get(buildCacheKey(normalizedBase, httpPath, authHeader));
  return { immediateSrc: cached?.objectUrl ?? null, httpPath, needsAuthFetch: true };
}

export function useResolvedMediaUrl(
  uri: string | null | undefined,
  options?: { readonly baseUrl?: string },
): ResolvedMediaUrlState {
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const effectiveBase = normalizeBaseUrl(options?.baseUrl ?? storeBaseUrl);
  const initial = resolveInitialMediaUrlState(uri, effectiveBase);

  const [asyncResult, setAsyncResult] = useState<{ readonly key: string; readonly src: string | null; readonly error: boolean } | null>(null);
  const asyncKey = initial.httpPath ? `${effectiveBase}::${initial.httpPath}` : '';

  useEffect(() => {
    if (!initial.needsAuthFetch || !initial.httpPath || initial.immediateSrc) return;
    let cancelled = false;
    void fetchAuthenticatedMediaUrl(initial.httpPath, { baseUrl: effectiveBase })
      .then((objectUrl) => {
        if (!cancelled) setAsyncResult({ key: asyncKey, src: objectUrl, error: false });
      })
      .catch(() => {
        if (!cancelled) setAsyncResult({ key: asyncKey, src: null, error: true });
      });
    return () => {
      cancelled = true;
    };
  }, [initial.needsAuthFetch, initial.httpPath, initial.immediateSrc, effectiveBase, asyncKey]);

  if (!initial.httpPath) return { src: null, loading: false, error: false };
  if (initial.immediateSrc) return { src: initial.immediateSrc, loading: false, error: false };
  if (asyncResult && asyncResult.key === asyncKey) {
    return { src: asyncResult.src, loading: false, error: asyncResult.error };
  }
  return { src: null, loading: true, error: false };
}
