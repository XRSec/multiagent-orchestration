/**
 * Purpose: Native AGY 1.5.26+ mcp_config.json HTTP/SSE server loader and MCP deduplication helper.
 * Context: Prevents duplicate HTTP/SSE MCP connections while preserving mbot-runtime and all stdio entries.
 * Exports/Usage: Export NativeAgyHttpMcpServer, loadNativeAgyHttpMcpServers, dedupeAgyHttpMcpServers.
 * Prerequisites: Node >= 22.18.0 (node:fs, node:os, node:path, erasableSyntaxOnly TS) and ./agy-session-helpers.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prioritizeAgyMcpServers } from './agy-acp-capabilities.ts';
import { asRecord, type AcpMcpServerEntry } from './agy-session-helpers.ts';

export const MAX_MCP_CONFIG_BYTES = 512 * 1024;
const MBOT_RUNTIME_SERVER_NAME = 'mbot-runtime';

export interface NativeAgyHttpMcpServer {
  readonly name: string;
  readonly url: string;
}

export interface LoadNativeAgyMcpOptions {
  readonly geminiDir?: string;
  readonly homeDir?: string;
}

export interface DedupeAgyMcpOptions extends LoadNativeAgyMcpOptions {
  readonly nativeServers?: readonly NativeAgyHttpMcpServer[];
}

function normalizeServerName(name: string): string {
  return name.trim().toLowerCase();
}

export function normalizeMcpServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function resolveMcpConfigPath(options?: LoadNativeAgyMcpOptions): string | undefined {
  const geminiDir = options?.geminiDir?.trim();
  if (geminiDir) {
    return path.join(geminiDir, 'config', 'mcp_config.json');
  }
  const homeDir = options?.homeDir !== undefined ? options.homeDir.trim() : os.homedir().trim();
  if (!homeDir) return undefined;
  return path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isHttpMcpTransport(transport: string, url: string): boolean {
  if (transport === 'stdio') return false;
  return transport === 'http' || transport === 'sse' || /^https?:\/\//i.test(url);
}

function extractHttpEntryUrl(rec: Record<string, unknown>): string | undefined {
  if (rec.disabled === true) return undefined;
  const trimmed = readTrimmedString(rec.url ?? rec.httpUrl ?? rec.serverUrl);
  if (!trimmed) return undefined;
  const transport = readTrimmedString(rec.type).toLowerCase();
  return isHttpMcpTransport(transport, trimmed) ? trimmed : undefined;
}

function pushNativeServer(rawName: unknown, rawEntry: unknown, out: NativeAgyHttpMcpServer[]): void {
  const rec = asRecord(rawEntry);
  if (!rec) return;
  const name = readTrimmedString(rawName);
  const url = extractHttpEntryUrl(rec);
  if (name && url) out.push({ name, url });
}

function collectFromContainer(container: unknown, out: NativeAgyHttpMcpServer[]): void {
  if (Array.isArray(container)) {
    for (const item of container) pushNativeServer(asRecord(item)?.name, item, out);
    return;
  }
  const map = asRecord(container);
  if (!map) return;
  for (const [rawName, rawEntry] of Object.entries(map)) {
    pushNativeServer(rawName, rawEntry, out);
  }
}

export function loadNativeAgyHttpMcpServers(
  options?: LoadNativeAgyMcpOptions,
): NativeAgyHttpMcpServer[] {
  const configPath = resolveMcpConfigPath(options);
  if (!configPath) return [];
  let rawText: string;
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MCP_CONFIG_BYTES) return [];
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  const out: NativeAgyHttpMcpServer[] = [];
  if (Array.isArray(parsed)) {
    collectFromContainer(parsed, out);
    return out;
  }
  const root = asRecord(parsed);
  if (!root) return [];
  collectFromContainer(root.mcpServers ?? root.servers, out);
  return out;
}

export function dedupeAgyHttpMcpServers(
  entries: readonly AcpMcpServerEntry[],
  options?: DedupeAgyMcpOptions,
): AcpMcpServerEntry[] {
  const nativeServers = options?.nativeServers ?? loadNativeAgyHttpMcpServers(options);
  if (nativeServers.length === 0) return prioritizeAgyMcpServers(entries);

  const nativeNames = new Set<string>();
  const nativeUrls = new Set<string>();
  for (const server of nativeServers) {
    const normName = normalizeServerName(server.name);
    const normUrl = normalizeMcpServerUrl(server.url);
    if (normName) nativeNames.add(normName);
    if (normUrl) nativeUrls.add(normUrl);
  }

  return prioritizeAgyMcpServers(
    entries.filter((entry) => {
      if (entry.type !== 'http') return true;
      const normName = normalizeServerName(entry.name);
      if (normName === MBOT_RUNTIME_SERVER_NAME) return true;
      const normUrl = normalizeMcpServerUrl(entry.url);
      return !nativeNames.has(normName) && !(normUrl && nativeUrls.has(normUrl));
    }),
  );
}
