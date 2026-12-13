/**
 * Purpose: Typed HTTP REST client for Track T104/T141 unified media store (/api/media/images, blobs, scan-icons, import-url).
 * Context: Supports loopback cookie-auth and remote Bearer-auth headers for shared Partner and Group avatars.
 * Exports/Usage: Export listMediaImages, uploadMediaImage, deleteMediaImage, scanMediaIcons, importMediaFromUrl, fetchMediaBlob, and MediaClientOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./fetchWithTimeout.ts, ./remoteServerTransport.ts, ../types/index.ts.
 */
import type {
  DeleteMediaImageResult,
  ImportMediaFromUrlInput,
  ImportMediaFromUrlResult,
  ManagedMediaImageRecord,
  ScanMediaIconsInput,
  ScanMediaIconsResult,
  UploadMediaImageInput,
  UploadMediaImageResult,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface MediaClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly authHeader?: string | null;
  readonly timeoutMs?: number;
}

type MediaEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } };

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed media JSON.');
  }
}

function buildMediaHeaders(method: string, options?: MediaClientOptions, hasJsonBody = false): Headers {
  const headers = new Headers();
  if (method !== 'GET') {
    headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (hasJsonBody) headers.set('Content-Type', 'application/json');
  if (options?.authHeader) headers.set('Authorization', options.authHeader);
  return applyActiveServerAuthHeader(headers, normalizeBaseUrl(options?.baseUrl));
}

function unwrapMediaEnvelope<T>(response: Response, parsed: unknown, routePath: string): T {
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as MediaEnvelope<T>;
    if (env.ok) return env.data;
    throw new DaemonApiError(
      response.status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${response.status})`,
    );
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

async function requestMediaEnvelope<T>(
  method: 'GET' | 'POST' | 'DELETE',
  routePath: string,
  options?: MediaClientOptions,
  body?: unknown,
): Promise<T> {
  const baseUrl = normalizeBaseUrl(options?.baseUrl);
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const response = await fetchWithTimeout(fetchFn, `${baseUrl}${routePath}`, {
    method,
    credentials: 'include',
    headers: buildMediaHeaders(method, options, body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return unwrapMediaEnvelope<T>(response, await parseJsonSafe(response), routePath);
}

export async function listMediaImages(options?: MediaClientOptions): Promise<ManagedMediaImageRecord[]> {
  const data = await requestMediaEnvelope<{ readonly images?: readonly ManagedMediaImageRecord[] }>(
    'GET',
    '/api/media/images',
    options,
  );
  return Array.isArray(data?.images) ? [...data.images] : [];
}

export function uploadMediaImage(
  input: UploadMediaImageInput,
  options?: MediaClientOptions,
): Promise<UploadMediaImageResult> {
  return requestMediaEnvelope<UploadMediaImageResult>('POST', '/api/media/images', options, input);
}

export function deleteMediaImage(
  hash: string,
  options?: MediaClientOptions,
): Promise<DeleteMediaImageResult> {
  return requestMediaEnvelope<DeleteMediaImageResult>(
    'DELETE',
    `/api/media/images/${encodeURIComponent(hash)}`,
    options,
  );
}

export function scanMediaIcons(
  input: ScanMediaIconsInput,
  options?: MediaClientOptions,
): Promise<ScanMediaIconsResult> {
  return requestMediaEnvelope<ScanMediaIconsResult>('POST', '/api/media/scan-icons', options, input);
}

export function importMediaFromUrl(
  input: ImportMediaFromUrlInput,
  options?: MediaClientOptions,
): Promise<ImportMediaFromUrlResult> {
  return requestMediaEnvelope<ImportMediaFromUrlResult>('POST', '/api/media/import-url', options, input);
}

export async function fetchMediaBlob(
  httpPath: string,
  options?: MediaClientOptions,
): Promise<Blob> {
  const baseUrl = normalizeBaseUrl(options?.baseUrl);
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const response = await fetchWithTimeout(fetchFn, `${baseUrl}${httpPath}`, {
    method: 'GET',
    credentials: 'include',
    headers: buildMediaHeaders('GET', options, false),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'MEDIA_FETCH_FAILED', `HTTP ${response.status} on ${httpPath}`);
  }
  return response.blob();
}
