/**
 * Purpose: JSONL transcript scanner and usage parser for Claude Code project transcript JSONL files.
 * Context: Extracts assistant message.usage (plus advisor iterations), skips <synthetic>, and deduplicates streaming chunks per messageId/requestId.
 * Exports/Usage: Export discoverClaudeUsageFiles, parseClaudeJsonlLine, and readClaudeJsonlUsage from './claude-usage-reader.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dt } from '../i18n/index.ts';
import type { RawUsageRecord, UsageRecordScope, UsageSourceFile, UsageSourceRoots } from './types.ts';

export const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

function toTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readCacheCreation1h(usage: Record<string, unknown>): number | undefined {
  const split = usage['cache_creation'];
  if (!split || typeof split !== 'object') return undefined;
  const tokens = toTokenCount((split as Record<string, unknown>)['ephemeral_1h_input_tokens']);
  return tokens > 0 ? tokens : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function parseSingleAdvisor(item: unknown, index: number, base: RawUsageRecord): RawUsageRecord | null {
  const advisor = asRecord(item);
  if (!advisor || advisor['type'] !== 'advisor_message') return null;
  const model = nonEmptyString(advisor['model']);
  if (!model || model === CLAUDE_SYNTHETIC_MODEL) return null;
  const cache1h = readCacheCreation1h(advisor);
  const speed = nonEmptyString(advisor['speed']) ?? base.speed;
  return {
    ...base,
    model,
    ...(speed ? { speed } : {}),
    inputTokens: toTokenCount(advisor['input_tokens']),
    cacheReadTokens: toTokenCount(advisor['cache_read_input_tokens']),
    cacheCreationTokens: toTokenCount(advisor['cache_creation_input_tokens']),
    ...(cache1h === undefined ? {} : { cacheCreation1hTokens: cache1h }),
    outputTokens: toTokenCount(advisor['output_tokens']),
    reportedCostUsd: null,
    dedupeKey: base.dedupeKey === null ? null : `${base.dedupeKey}:advisor:${index}`,
  };
}

function parseAdvisorIterations(usageRecord: Record<string, unknown>, base: RawUsageRecord): RawUsageRecord[] {
  const iterations = Array.isArray(usageRecord['iterations']) ? usageRecord['iterations'] : [];
  const results: RawUsageRecord[] = [];
  for (const [index, item] of iterations.entries()) {
    const parsed = parseSingleAdvisor(item, index, base);
    if (parsed) results.push(parsed);
  }
  return results;
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  if (!line.includes('"usage"')) return null;
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

function extractClaudeEnvelope(line: string): {
  readonly record: Record<string, unknown>;
  readonly msg: Record<string, unknown>;
  readonly usage: Record<string, unknown>;
  readonly timestampMs: number;
  readonly model: string;
} | null {
  const record = parseJsonObject(line);
  if (!record || record['type'] !== 'assistant') return null;
  const msg = asRecord(record['message']);
  if (!msg) return null;
  const usage = asRecord(msg['usage']);
  const timestampMs = parseTimestampMs(record['timestamp']);
  const model = nonEmptyString(msg['model']);
  if (!usage || timestampMs === null || !model || model === CLAUDE_SYNTHETIC_MODEL) return null;
  return { record, msg, usage, timestampMs, model };
}

interface ClaudeSubagentPathMeta {
  readonly parentSessionId: string;
  readonly subagentRoleHint: string;
}

function detectClaudeSubagentPath(filePath: string): ClaudeSubagentPathMeta | null {
  const dir = path.dirname(filePath);
  if (path.basename(dir) !== 'subagents') return null;
  const parentSessionId = path.basename(path.dirname(dir)).trim();
  if (!parentSessionId) return null;
  const stem = path.basename(filePath, '.jsonl').trim();
  const subagentRoleHint = stem || 'claude-subagent';
  return { parentSessionId, subagentRoleHint };
}

function buildClaudeSubagentFields(
  record: Record<string, unknown>,
  fallbackSessionId: string,
  subagentMeta?: ClaudeSubagentPathMeta | null,
): { readonly sessionId: string; readonly extras: Partial<RawUsageRecord> } {
  const rawSessionId = nonEmptyString(record['sessionId']) ?? fallbackSessionId;
  if (!subagentMeta) return { sessionId: rawSessionId, extras: {} };
  const sessionId =
    rawSessionId === subagentMeta.parentSessionId
      ? `${subagentMeta.parentSessionId}/subagents/${fallbackSessionId}`
      : rawSessionId;
  const subagentRoleHint =
    nonEmptyString(record['subagentType']) ?? nonEmptyString(record['agentName']) ?? subagentMeta.subagentRoleHint;
  return {
    sessionId,
    extras: { parentSessionId: subagentMeta.parentSessionId, isNativeSubagent: true, subagentRoleHint },
  };
}

export function parseClaudeJsonlLine(
  line: string,
  source: Pick<UsageSourceFile, 'scope' | 'accountId' | 'accountLabel'>,
  fallbackSessionId: string,
  subagentMeta?: ClaudeSubagentPathMeta | null,
): RawUsageRecord[] {
  const env = extractClaudeEnvelope(line);
  if (!env) return [];

  const messageId = nonEmptyString(env.msg['id']);
  const requestId = nonEmptyString(env.record['requestId']);
  const dedupeKey = messageId || requestId ? `claude:${messageId ?? ''}:${requestId ?? ''}` : null;
  const { sessionId, extras } = buildClaudeSubagentFields(env.record, fallbackSessionId, subagentMeta);
  const rawCost = env.record['costUSD'];
  const reportedCost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : null;
  const cache1h = readCacheCreation1h(env.usage);
  const speed = nonEmptyString(env.usage['speed']) ?? nonEmptyString(env.msg['speed']) ?? nonEmptyString(env.record['speed']);

  const primary: RawUsageRecord = {
    provider: 'claude-code',
    scope: source.scope,
    accountId: source.accountId,
    accountLabel: source.accountLabel,
    sessionId,
    ...extras,
    timestampMs: env.timestampMs,
    model: env.model,
    ...(speed ? { speed } : {}),
    inputTokens: toTokenCount(env.usage['input_tokens']),
    cacheReadTokens: toTokenCount(env.usage['cache_read_input_tokens']),
    cacheCreationTokens: toTokenCount(env.usage['cache_creation_input_tokens']),
    ...(cache1h === undefined ? {} : { cacheCreation1hTokens: cache1h }),
    outputTokens: toTokenCount(env.usage['output_tokens']),
    reasoningTokens: 0,
    reportedCostUsd: reportedCost,
    dedupeKey,
  };
  return [primary, ...parseAdvisorIterations(env.usage, primary)];
}

export function mergeDuplicateUsageRecord(held: RawUsageRecord, copy: RawUsageRecord): RawUsageRecord {
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const cache1h = Math.max(held.cacheCreation1hTokens ?? 0, copy.cacheCreation1hTokens ?? 0);
  const speed = copy.speed === 'fast' || held.speed === 'fast' ? 'fast' : (copy.speed ?? held.speed);
  return {
    ...held,
    ...(speed ? { speed } : {}),
    ...(cache1h > 0 ? { cacheCreation1hTokens: cache1h } : {}),
    inputTokens: Math.max(held.inputTokens, copy.inputTokens),
    cacheReadTokens: Math.max(held.cacheReadTokens, copy.cacheReadTokens),
    cacheCreationTokens: Math.max(held.cacheCreationTokens, copy.cacheCreationTokens),
    outputTokens: Math.max(held.outputTokens, copy.outputTokens),
    reasoningTokens: Math.max(held.reasoningTokens, copy.reasoningTokens),
    reportedCostUsd,
  };
}

export function readClaudeJsonlUsage(source: UsageSourceFile): RawUsageRecord[] | null {
  let content: string;
  try {
    content = fs.readFileSync(source.filePath, 'utf8');
  } catch {
    return null;
  }
  const fallbackSessionId = path.basename(source.filePath, '.jsonl');
  const subagentMeta = detectClaudeSubagentPath(source.filePath);
  const keyed = new Map<string, RawUsageRecord>();
  const unkeyed: RawUsageRecord[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const records = parseClaudeJsonlLine(line, source, fallbackSessionId, subagentMeta);
    for (const rec of records) {
      if (rec.dedupeKey === null) {
        unkeyed.push(rec);
        continue;
      }
      const existing = keyed.get(rec.dedupeKey);
      keyed.set(rec.dedupeKey, existing ? mergeDuplicateUsageRecord(existing, rec) : rec);
    }
  }
  return [...keyed.values(), ...unkeyed];
}

function walkJsonlFiles(
  rootDir: string,
  scope: UsageRecordScope,
  accountId: string,
  accountLabel: string,
  seenCanonical: Set<string>,
  out: UsageSourceFile[],
  depth = 0,
): void {
  if (depth > 5) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(fullPath, scope, accountId, accountLabel, seenCanonical, out, depth + 1);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    let canonical = fullPath;
    try {
      canonical = fs.realpathSync(fullPath);
    } catch {
      continue;
    }
    if (seenCanonical.has(canonical)) continue;
    seenCanonical.add(canonical);
    out.push({ provider: 'claude-code', scope, accountId, accountLabel, filePath: canonical });
  }
}

export function discoverClaudeUsageFiles(roots?: UsageSourceRoots): UsageSourceFile[] {
  const files: UsageSourceFile[] = [];
  const seenCanonical = new Set<string>();

  const managedDirs =
    roots?.claudeManagedDirs ??
    (roots?.stateDir ? [path.join(roots.stateDir, 'engines', 'claude', 'home', 'projects'), path.join(roots.stateDir, 'engines', 'claude')] : []);
  for (const dir of managedDirs) {
    walkJsonlFiles(dir, 'mbot', 'claude-mbot', 'Claude Code (MBot)', seenCanonical, files);
  }

  const claudeHome = process.env['CLAUDE_CONFIG_DIR']?.trim() || path.join(os.homedir(), '.claude');
  const globalProjectsDir = roots?.claudeGlobalProjectsDir ?? path.join(claudeHome, 'projects');
  walkJsonlFiles(globalProjectsDir, 'global', 'claude-local', dt('usage.claudeLocalLabel'), seenCanonical, files);
  return files;
}
