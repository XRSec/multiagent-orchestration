/**
 * Purpose: Normalizes inconsistent agy ACP tool frames and backfills out-of-band MCP outputs.
 * Context: Unifies session/new (call_mcp_tool) and session/load (mcp_<server>_<tool>) formats with allowlist enforcement.
 * Exports/Usage: Export RawAcpToolFrame, canonicalizeJson, detectToolOutputFailure, McpToolResultBucket, and AgyToolEventNormalizer.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import type { NormalizedToolCall } from '../contracts.ts';

const DEFAULT_MAX_CACHED_CALLS = 2_000;
const DEFAULT_MAX_BUCKET_ENTRIES = 1_000;
const ACP_PLAN_TOOL_CALL_ID = 'acp:plan';
const SUBAGENT_DISPATCH_TOOL_NAMES = new Set(['invoke_subagent', 'spawn_agent', 'agent', 'task']);
const SOFT_TOOL_ERROR_PREFIX_RE =
  /^(?:Encountered error in step execution:|(?:Error:\s*)?(?:mbot_codemode|codemode) execution timed out\b)/i;

function isTerminalToolStatus(status: NormalizedToolCall['status']): boolean {
  return status === 'completed' || status === 'failed';
}

function cloneCachedCall(call: NormalizedToolCall): NormalizedToolCall {
  return { ...call, arguments: { ...call.arguments } };
}

function isNonEmptyFieldValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'number') return !Number.isNaN(val);
  return true;
}

function hasNonEmptyErrorValue(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  if (typeof err === 'string') return err.trim().length > 0;
  if (typeof err !== 'object') return Boolean(err);
  if (Array.isArray(err)) return err.length > 0;
  const rec = err as Record<string, unknown>;
  return Object.keys(rec).some((key) => isNonEmptyFieldValue(rec[key]));
}

function tryParseJsonPayload(trimmed: string): unknown | undefined {
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isFailureString(raw: string, depth: number): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (SOFT_TOOL_ERROR_PREFIX_RE.test(trimmed)) return true;
  const parsed = tryParseJsonPayload(trimmed);
  return parsed !== undefined ? isFailureOutputPayload(parsed, depth + 1) : false;
}

function isFailureOutputPayload(output: unknown, depth = 0): boolean {
  if (output === undefined || output === null || depth > 5) return false;
  if (typeof output === 'string') return isFailureString(output, depth);
  if (Array.isArray(output)) return output.some((item) => isFailureOutputPayload(item, depth + 1));
  if (typeof output !== 'object') return false;
  const rec = output as Record<string, unknown>;
  if (rec.isError === true || rec.is_error === true) return true;
  if (rec.content !== undefined && isFailureOutputPayload(rec.content, depth + 1)) return true;
  return typeof rec.text === 'string' && isFailureOutputPayload(rec.text, depth + 1);
}

export function detectToolOutputFailure(
  output: unknown,
  rawStep?: { status?: string; error?: unknown },
): boolean {
  const upperStatus = typeof rawStep?.status === 'string' ? rawStep.status.trim().toUpperCase() : '';
  if (upperStatus === 'ERROR' || upperStatus === 'FAILED') return true;
  if (hasNonEmptyErrorValue(rawStep?.error)) return true;
  return isFailureOutputPayload(output);
}

export interface RawAcpToolFrame {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  error?: unknown;
  rawInput?: unknown;
  input?: unknown;
  arguments?: unknown;
  args?: unknown;
  _meta?: unknown;
  toolSummary?: unknown;
  toolAction?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  output?: unknown;
}

export interface UnallowedMcpCallInfo {
  toolCallId: string;
  serverName: string;
  toolName: string;
}

export interface AgyToolEventNormalizerOptions {
  allowedServerNames: readonly string[];
  resultBucket?: McpToolResultBucket;
  strictAllowlist?: boolean;
  maxCachedCalls?: number;
  onUnallowedServer?: (info: UnallowedMcpCallInfo) => void;
}

interface ParsedToolIdentity {
  kind: 'mcp' | 'native';
  canonicalName: string;
  serverName?: string;
  toolName: string;
  summary?: string;
  arguments: Record<string, unknown>;
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalizeValue(entry);
    }
    return sorted;
  }
  return value;
}

export function canonicalizeJson(value: unknown): string {
  return value === undefined ? 'null' : JSON.stringify(canonicalizeValue(value));
}

function buildBucketKey(serverName: string, toolName: string, args: Record<string, unknown>): string {
  return `${serverName}\0${toolName}\0${canonicalizeJson(args)}`;
}

export class McpToolResultBucket {
  private readonly maxEntries: number;
  private readonly queues = new Map<string, unknown[]>();
  private totalCount = 0;

  constructor(maxEntries = DEFAULT_MAX_BUCKET_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.totalCount;
  }

  record(entry: { serverName: string; toolName: string; args: Record<string, unknown>; result: unknown }): void {
    const key = buildBucketKey(entry.serverName, entry.toolName, entry.args);
    let queue = this.queues.get(key);
    if (!queue) {
      queue = [];
      this.queues.set(key, queue);
    }
    queue.push(entry.result);
    this.totalCount += 1;
    while (this.totalCount > this.maxEntries) {
      const oldestKey = this.queues.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestQueue = this.queues.get(oldestKey);
      if (!oldestQueue || oldestQueue.length === 0) {
        this.queues.delete(oldestKey);
        continue;
      }
      oldestQueue.shift();
      this.totalCount -= 1;
      if (oldestQueue.length === 0) this.queues.delete(oldestKey);
    }
  }

  consume(serverName: string, toolName: string, args: Record<string, unknown>): unknown | undefined {
    const key = buildBucketKey(serverName, toolName, args);
    const queue = this.queues.get(key);
    if (!queue || queue.length === 0) return undefined;
    const result = queue.shift();
    this.totalCount -= 1;
    if (queue.length === 0) this.queues.delete(key);
    return result;
  }

  peek(serverName: string, toolName: string, args: Record<string, unknown>): unknown | undefined {
    const queue = this.queues.get(buildBucketKey(serverName, toolName, args));
    return queue && queue.length > 0 ? queue[0] : undefined;
  }

  clear(): void {
    this.queues.clear();
    this.totalCount = 0;
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {};
    } catch {
      return { raw: value };
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function extractSummaryText(args: Record<string, unknown>): string | undefined {
  for (const key of ['toolSummary', 'tool_summary', 'toolAction', 'tool_action', 'description', 'Description'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function stripToolPrefix(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('default_api:')) return s.slice('default_api:'.length).trim();
  if (s.startsWith('Run ')) return s.slice('Run '.length).trim();
  return s;
}

function extractFrameFallbackSummary(frame: RawAcpToolFrame, resolvedToolName?: string): string | undefined {
  const top = extractSummaryText(frame as unknown as Record<string, unknown>);
  if (top) return top;
  if (frame._meta && typeof frame._meta === 'object' && !Array.isArray(frame._meta)) {
    const metaSummary = extractSummaryText(frame._meta as Record<string, unknown>);
    if (metaSummary) return metaSummary;
  }
  const title = typeof frame.title === 'string' ? frame.title.trim() : '';
  if (!title) return undefined;
  const cleanTitle = stripToolPrefix(title).toLowerCase();
  const cleanTool = (resolvedToolName ?? '').trim().toLowerCase();
  return cleanTitle && cleanTitle !== cleanTool && cleanTitle !== 'unknown' ? title : undefined;
}

function stripToolSummary(args: Record<string, unknown>): Record<string, unknown> {
  if (!('toolSummary' in args)) return args;
  const copy = { ...args };
  delete copy.toolSummary;
  return copy;
}

function normalizeStatus(rawStatus: string | undefined, fallback: NormalizedToolCall['status']): NormalizedToolCall['status'] {
  if (!rawStatus) return fallback;
  const lower = rawStatus.trim().toLowerCase();
  if (lower === 'pending') return 'pending';
  if (lower === 'running' || lower === 'in_progress' || lower === 'started') return 'running';
  if (lower === 'completed' || lower === 'succeeded' || lower === 'done' || lower === 'success') return 'completed';
  if (lower === 'failed' || lower === 'error' || lower === 'cancelled' || lower === 'canceled') return 'failed';
  return fallback;
}

function hasMeaningfulOutput(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function extractFrameOutput(frame: RawAcpToolFrame): unknown | undefined {
  if (hasMeaningfulOutput(frame.rawOutput)) return frame.rawOutput;
  if (hasMeaningfulOutput(frame.output)) return frame.output;
  if (hasMeaningfulOutput(frame.content)) return frame.content;
  return undefined;
}

function extractFallbackMcpParts(rawName: string): { serverName: string; toolName: string } {
  if (rawName.startsWith('mcp__')) {
    const rest = rawName.slice(5);
    const sepIndex = rest.indexOf('__');
    if (sepIndex > 0) return { serverName: rest.slice(0, sepIndex), toolName: rest.slice(sepIndex + 2) || 'unknown' };
  }
  const afterPrefix = rawName.slice(4);
  const underscoreIdx = afterPrefix.indexOf('_');
  return underscoreIdx > 0
    ? { serverName: afterPrefix.slice(0, underscoreIdx), toolName: afterPrefix.slice(underscoreIdx + 1) || 'unknown' }
    : { serverName: afterPrefix || 'unknown', toolName: 'unknown' };
}

export class AgyToolEventNormalizer {
  private readonly allowedSet: Set<string>;
  private readonly sortedServers: Array<{ raw: string; prefix: string }>;
  private readonly resultBucket?: McpToolResultBucket;
  private readonly strictAllowlist: boolean;
  private readonly maxCachedCalls: number;
  private readonly onUnallowedServer?: (info: UnallowedMcpCallInfo) => void;
  private readonly callCache = new Map<string, NormalizedToolCall>();
  private readonly settledCalls = new Map<string, NormalizedToolCall>();
  private readonly unallowedCalls = new Map<string, UnallowedMcpCallInfo>();

  constructor(options: AgyToolEventNormalizerOptions) {
    this.allowedSet = new Set(options.allowedServerNames);
    this.sortedServers = [...this.allowedSet]
      .map((raw) => ({ raw, prefix: `mcp_${raw.replace(/[^a-zA-Z0-9_]/g, '_')}_` }))
      .sort((a, b) => b.prefix.length - a.prefix.length || b.raw.length - a.raw.length);
    this.resultBucket = options.resultBucket;
    this.strictAllowlist = options.strictAllowlist ?? false;
    this.maxCachedCalls = Math.max(1, options.maxCachedCalls ?? DEFAULT_MAX_CACHED_CALLS);
    this.onUnallowedServer = options.onUnallowedServer;
  }

  isAllowedServer(serverName: string): boolean {
    return this.allowedSet.has(serverName);
  }

  isCallAllowed(toolCallId: string): boolean {
    return !this.unallowedCalls.has(toolCallId);
  }

  getUnallowedCalls(): UnallowedMcpCallInfo[] {
    return [...this.unallowedCalls.values()];
  }

  normalize(frame: RawAcpToolFrame): NormalizedToolCall {
    const settled = frame.toolCallId !== ACP_PLAN_TOOL_CALL_ID ? this.settledCalls.get(frame.toolCallId) : undefined;
    if (settled) {
      this.touchSettled(settled);
      const incomingStatus = normalizeStatus(frame.status, settled.status);
      const canEnrichSubagentCompletion =
        SUBAGENT_DISPATCH_TOOL_NAMES.has(settled.toolName.toLowerCase()) &&
        incomingStatus === settled.status &&
        hasMeaningfulOutput(extractFrameOutput(frame));
      if (!canEnrichSubagentCompletion) {
        return cloneCachedCall(settled);
      }
    }
    const existing = this.callCache.get(frame.toolCallId) ?? settled;
    const hasExplicitName = typeof frame.name === 'string' && frame.name.trim().length > 0;
    const rawName = (hasExplicitName ? frame.name! : existing && existing.toolName !== 'unknown' ? '' : (frame.title ?? '')).trim();
    const rawInput = frame.rawInput ?? frame.input ?? frame.arguments ?? frame.args;
    const identity = this.resolveIdentity(frame.toolCallId, rawName, rawInput, existing);
    const resolvedSummary = identity.summary ?? extractFrameFallbackSummary(frame, identity.toolName) ?? existing?.summary;
    let status = normalizeStatus(frame.status, existing?.status ?? 'pending');
    let output = extractFrameOutput(frame) ?? existing?.output;

    if (
      output === undefined &&
      (status === 'completed' || status === 'failed') &&
      identity.kind === 'mcp' &&
      identity.serverName &&
      this.resultBucket
    ) {
      output = this.resultBucket.consume(identity.serverName, identity.toolName, identity.arguments);
    }

    if (status === 'completed' && detectToolOutputFailure(output, frame)) {
      status = 'failed';
    }

    const normalized: NormalizedToolCall = {
      toolCallId: frame.toolCallId,
      canonicalName: identity.canonicalName,
      kind: identity.kind,
      ...(identity.serverName ? { serverName: identity.serverName } : {}),
      toolName: identity.toolName,
      ...(resolvedSummary ? { summary: resolvedSummary } : {}),
      arguments: identity.arguments,
      status,
      ...(output !== undefined ? { output } : {}),
    };
    this.cacheCall(normalized);
    if (normalized.toolCallId !== ACP_PLAN_TOOL_CALL_ID && isTerminalToolStatus(normalized.status)) {
      this.touchSettled(normalized);
    }
    return normalized;
  }

  private resolveMcpCallIdentity(
    toolCallId: string,
    rawName: string,
    rawInput: unknown,
    inputObj: Record<string, unknown>,
    existing: NormalizedToolCall | undefined,
  ): ParsedToolIdentity {
    if (rawName === 'call_mcp_tool') {
      const serverName = String(inputObj.ServerName ?? inputObj.serverName ?? existing?.serverName ?? 'unknown');
      const toolName = String(inputObj.ToolName ?? inputObj.toolName ?? existing?.toolName ?? 'unknown');
      const rawArgs = inputObj.Arguments ?? inputObj.arguments;
      const rawArgsRec = rawArgs !== undefined ? toRecord(rawArgs) : undefined;
      const summary = (rawArgsRec ? extractSummaryText(rawArgsRec) : undefined) ?? extractSummaryText(inputObj) ?? existing?.summary;
      const strippedArgs = rawArgsRec !== undefined ? stripToolSummary(rawArgsRec) : undefined;
      const args = strippedArgs && Object.keys(strippedArgs).length > 0 ? strippedArgs : (existing?.arguments ?? {});
      this.enforceAllowlist(toolCallId, serverName, toolName);
      return { kind: 'mcp', canonicalName: `mcp__${serverName}__${toolName}`, serverName, toolName, ...(summary ? { summary } : {}), arguments: args };
    }
    const matched = this.sortedServers.find((entry) => rawName.startsWith(entry.prefix));
    const { serverName, toolName } = matched
      ? { serverName: matched.raw, toolName: rawName.slice(matched.prefix.length) || 'unknown' }
      : extractFallbackMcpParts(rawName);
    this.enforceAllowlist(toolCallId, serverName, toolName);
    const summary = (rawInput !== undefined ? extractSummaryText(inputObj) : undefined) ?? existing?.summary;
    const strippedObj = rawInput !== undefined ? stripToolSummary(inputObj) : undefined;
    const args = strippedObj && Object.keys(strippedObj).length > 0 ? strippedObj : (existing?.arguments ?? {});
    return { kind: 'mcp', canonicalName: `mcp__${serverName}__${toolName}`, serverName, toolName, ...(summary ? { summary } : {}), arguments: args };
  }

  private resolveIdentity(
    toolCallId: string,
    rawName: string,
    rawInput: unknown,
    existing: NormalizedToolCall | undefined,
  ): ParsedToolIdentity {
    if (!rawName || (existing && rawName === 'call_mcp_tool' && rawInput === undefined)) {
      const rawRec = toRecord(rawInput);
      const summary = extractSummaryText(rawRec) ?? existing?.summary;
      const parsedArgs = existing?.kind === 'mcp' ? stripToolSummary(rawRec) : rawRec;
      if (!existing) return { kind: 'native', canonicalName: 'unknown', toolName: 'unknown', ...(summary ? { summary } : {}), arguments: parsedArgs };
      return {
        kind: existing.kind,
        canonicalName: existing.canonicalName,
        serverName: existing.serverName,
        toolName: existing.toolName,
        ...(summary ? { summary } : {}),
        arguments: Object.keys(parsedArgs).length > 0 ? parsedArgs : existing.arguments,
      };
    }
    const inputObj = toRecord(rawInput);
    if (rawName === 'call_mcp_tool' || rawName.startsWith('mcp_')) {
      return this.resolveMcpCallIdentity(toolCallId, rawName, rawInput, inputObj, existing);
    }
    const toolName = stripToolPrefix(rawName) || 'unknown';
    const summary = (rawInput !== undefined ? extractSummaryText(inputObj) : undefined) ?? existing?.summary;
    const args = rawInput !== undefined && Object.keys(inputObj).length > 0 ? inputObj : (existing?.arguments ?? {});
    return { kind: 'native', canonicalName: toolName, toolName, ...(summary ? { summary } : {}), arguments: args };
  }

  private enforceAllowlist(toolCallId: string, serverName: string, toolName: string): void {
    if (this.isAllowedServer(serverName)) return;
    const info: UnallowedMcpCallInfo = { toolCallId, serverName, toolName };
    this.unallowedCalls.set(toolCallId, info);
    this.onUnallowedServer?.(info);
    if (this.strictAllowlist) {
      throw createCodedError('MCP_SERVER_NOT_ALLOWED', `MCP server "${serverName}" is not in partner allowlist`);
    }
  }

  private cacheCall(call: NormalizedToolCall): void {
    this.callCache.delete(call.toolCallId);
    this.callCache.set(call.toolCallId, call);
    while (this.callCache.size > this.maxCachedCalls) {
      const oldestKey = this.callCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.callCache.delete(oldestKey);
    }
  }

  private touchSettled(call: NormalizedToolCall): void {
    this.settledCalls.delete(call.toolCallId);
    this.settledCalls.set(call.toolCallId, call);
    while (this.settledCalls.size > this.maxCachedCalls) {
      const oldestKey = this.settledCalls.keys().next().value;
      if (oldestKey === undefined) break;
      this.settledCalls.delete(oldestKey);
    }
  }
}
