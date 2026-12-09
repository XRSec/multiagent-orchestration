/**
 * Purpose: Pure parsing and redaction helpers for local plugin manifests, MCP specs, and Claude plugin metadata.
 * Context: Keeps ./plugin-discovery.ts modular, under 500 lines, and every function within CC <= 10 and <= 50 lines.
 * Exports/Usage: Export JSON/ID helpers, MCP spec normalizers, and Claude installed_plugins parsers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { McpServerSpecSchema, type McpServerSpec } from '@multiagent/agent-bridge/contracts';

export interface RawClaudeEntry {
  readonly rawKey: string;
  readonly installPath: string;
  readonly version?: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SENSITIVE_ARG_RE = /(?:token|secret|key|password|passwd|auth|bearer|credential)=|\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{10,})/i;
const SENSITIVE_FLAG_RE = /^--?(?:token|api-?key|secret|password|auth)$/i;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isSafeId(candidate: string): boolean {
  return SAFE_ID_RE.test(candidate) && !candidate.includes('..');
}

export function sanitizeId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (isSafeId(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 128);
  return isSafeId(cleaned) ? cleaned : undefined;
}

export function isDir(dirPath: string): boolean {
  try { return fs.statSync(dirPath).isDirectory(); } catch { return false; }
}

export function isFile(filePath: string): boolean {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

export function readJsonUnknown(filePath: string): unknown {
  if (!isFile(filePath)) return undefined;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown; } catch { return undefined; }
}

export function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  const parsed = readJsonUnknown(filePath);
  return isPlainObject(parsed) ? parsed : undefined;
}

export function readTrimmedString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readPluginManifest(installPath: string): Record<string, unknown> {
  return (
    readJsonObject(path.join(installPath, 'plugin.json')) ??
    readJsonObject(path.join(installPath, '.claude-plugin', 'plugin.json')) ??
    {}
  );
}

export function sanitizeUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.replace(/\/\/[^/@]+@/, '//').split(/[?#]/)[0] ?? '';
  }
}

function redactArgValue(arg: string): string {
  if (!SENSITIVE_ARG_RE.test(arg)) return arg;
  return arg.replace(/=.*/, '=***').replace(/\b(?:sk-|ghp_|glpat-|xox[baprs]-|AIza)\S+/gi, '***');
}

export function sanitizeStdioForDisplay(command: string, args?: readonly string[]): string {
  if (!args || args.length === 0) return command;
  const safeArgs: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      safeArgs.push('***');
      redactNext = false;
      continue;
    }
    if (SENSITIVE_FLAG_RE.test(arg)) {
      safeArgs.push(arg);
      redactNext = true;
      continue;
    }
    safeArgs.push(redactArgValue(arg));
  }
  return [command, ...safeArgs].join(' ');
}

function unwrapSpecCandidate(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) return undefined;
  return isPlainObject(raw.spec) ? raw.spec : raw;
}

function inferMcpSpecNormalization(candidate: Record<string, unknown>): {
  normalized: Record<string, unknown>;
  displayType: 'stdio' | 'http' | 'sse';
} {
  const rawType = typeof candidate.type === 'string' ? candidate.type : undefined;
  if (rawType === 'sse' && typeof candidate.url === 'string') {
    return { normalized: { ...candidate, type: 'http' }, displayType: 'sse' };
  }
  if (rawType) {
    return { normalized: candidate, displayType: rawType === 'http' ? 'http' : 'stdio' };
  }
  if (typeof candidate.url === 'string') return { normalized: { ...candidate, type: 'http' }, displayType: 'http' };
  if (typeof candidate.command === 'string') return { normalized: { ...candidate, type: 'stdio' }, displayType: 'stdio' };
  return { normalized: candidate, displayType: 'stdio' };
}

export function normalizePluginMcpSpec(
  raw: unknown,
): { spec: McpServerSpec; displayType: 'stdio' | 'http' | 'sse' } | undefined {
  const candidate = unwrapSpecCandidate(raw);
  if (!candidate) return undefined;
  const { normalized, displayType } = inferMcpSpecNormalization(candidate);
  const parsed = McpServerSpecSchema.safeParse(normalized);
  return parsed.success ? { spec: parsed.data, displayType } : undefined;
}

export function extractMcpServerMap(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isPlainObject(obj.mcpServers)) return obj.mcpServers;
  if (isPlainObject(obj.servers)) return obj.servers;
  return undefined;
}

function parseClaudeEntryItem(item: unknown, fallbackKey?: string): RawClaudeEntry | undefined {
  if (!isPlainObject(item) || typeof item.installPath !== 'string') return undefined;
  const rawKey = fallbackKey ?? String(item.id ?? item.name ?? path.basename(item.installPath));
  const version = typeof item.version === 'string' ? item.version : undefined;
  return { rawKey, installPath: item.installPath, version };
}

export function extractClaudeEntries(raw: unknown): RawClaudeEntry[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => parseClaudeEntryItem(item)).filter((e): e is RawClaudeEntry => Boolean(e));
  }
  if (!isPlainObject(raw)) return [];
  const mapSource = isPlainObject(raw.plugins) ? raw.plugins : raw;
  const out: RawClaudeEntry[] = [];
  for (const [key, val] of Object.entries(mapSource)) {
    const items = Array.isArray(val) ? val : [val];
    for (const item of items) {
      const parsed = parseClaudeEntryItem(item, key);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

export function readClaudeEnabledMap(settingsPath: string): Record<string, unknown> {
  const settings = readJsonObject(settingsPath);
  if (!settings || !isPlainObject(settings.enabledPlugins)) return {};
  return settings.enabledPlugins;
}
