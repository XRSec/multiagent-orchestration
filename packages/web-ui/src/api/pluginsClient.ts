/**
 * Purpose: Lightweight HTTP client for Track T68 local plugin discovery and one-click MBot import endpoints.
 * Context: Used by CapabilitiesPluginsSection to scan host plugins and import Skills/MCP servers with optional partner grants.
 * Exports/Usage: Export fetchDiscoveredPlugins and importDiscoveredPlugin from './pluginsClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  DiscoveredPluginsSnapshot,
  ImportPluginInput,
  ImportPluginResult,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';

interface PluginApiEnvelope<T> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: { readonly code?: string; readonly message?: string };
}

function resolveFetch(fetchImpl?: typeof globalThis.fetch): typeof globalThis.fetch {
  return fetchImpl ?? globalThis.fetch.bind(globalThis);
}

function parsePluginEnvelope<T>(
  text: string,
  status: number,
  ok: boolean,
  routePath: string,
): T {
  let parsed: PluginApiEnvelope<T> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as PluginApiEnvelope<T>;
    } catch {
      throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed plugin JSON.');
    }
  }
  if (ok && parsed?.ok === true && parsed.data !== undefined) return parsed.data;
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${status} on ${routePath}`;
  throw new DaemonApiError(status, code, message);
}

async function requestPluginJson<T>(
  baseUrl: string,
  routePath: string,
  options?: {
    readonly method?: 'GET' | 'POST';
    readonly body?: unknown;
    readonly fetchImpl?: typeof globalThis.fetch;
  },
): Promise<T> {
  const method = options?.method ?? 'GET';
  const headers: Record<string, string> = method === 'GET' ? {} : { ...HUMAN_CALLER_HEADERS };
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await resolveFetch(options?.fetchImpl)(`${normalizeBaseUrl(baseUrl)}${routePath}`, {
    method,
    credentials: 'include',
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return parsePluginEnvelope<T>(await response.text(), response.status, response.ok, routePath);
}

export function fetchDiscoveredPlugins(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<DiscoveredPluginsSnapshot> {
  return requestPluginJson<DiscoveredPluginsSnapshot>(baseUrl, '/api/capabilities/plugins', {
    method: 'GET',
    fetchImpl,
  });
}

export function importDiscoveredPlugin(
  baseUrl: string,
  input: ImportPluginInput,
  fetchImpl?: typeof globalThis.fetch,
): Promise<ImportPluginResult> {
  return requestPluginJson<ImportPluginResult>(baseUrl, '/api/capabilities/plugins/import', {
    method: 'POST',
    body: input,
    fetchImpl,
  });
}
