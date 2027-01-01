/**
 * Purpose: Structured AGY ACP MCP startup (-32603) and mcpServers payload refusal (-32602/-32603) diagnostics.
 * Context: Prevents MCP initialization or payload refusal errors from triggering transient retries, 404 session-loss, or auth cooldowns.
 * Exports/Usage: Export ACP_MCP_SETUP_FAILED_CODE, ACP_MCP_SERVERS_REFUSAL_CODE, diagnoseAgyMcpError, isAgyMcpError, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ./acp-stdio-transport.ts.
 */
import { AcpRpcError } from './acp-stdio-transport.ts';

export const ACP_MCP_SETUP_FAILED_CODE = 'ACP_MCP_SETUP_FAILED';
export const ACP_MCP_SERVERS_REFUSAL_CODE = 'ACP_MCP_SERVERS_REFUSAL';

export type AgyMcpErrorCode = typeof ACP_MCP_SETUP_FAILED_CODE | typeof ACP_MCP_SERVERS_REFUSAL_CODE;

export interface AgyMcpErrorDiagnosis {
  readonly code: AgyMcpErrorCode;
  readonly rpcCode?: number;
  readonly message: string;
  readonly details: readonly string[];
  readonly serverNames?: readonly string[];
}

const STEP_PREFIX_RE = /^step-\d+\s*[:=-]?\s*/i;
const MCP_MENTION_RE = /\bmcp(?:[_ -]?servers?)?\b|\b(?:stdio|http|sse)\s+mcp\b|\bmcpServers\b/i;
const MCP_SERVERS_FIELD_RE = /\bmcp[_ -]?servers\b/i;
const MCP_REFUSAL_RE =
  /refus(?:e|ed|ing|al)|reject(?:ed|ing)?|invalid(?:\s+params?)?|unsupported|not\s+supported|disallowed|unexpected|malformed|schema|validation|unknown\s+field|cannot\s+parse|failed\s+to\s+parse|must\s+be\b/i;
const MCP_SERVER_INIT_FAILURE_RE =
  /\b(?:start(?:up|ing)?|init(?:ializ(?:e|ing|ation))?|setup|config(?:ur(?:e|ation))?|transport|spawn(?:ing|ed)?|exec(?:utable)?|handshake|connect(?:ion|ing)?|launch(?:ing)?|boot(?:ing)?|open(?:ing)?|load(?:ing)?|warm[\s-]?up|timeout|timed?\s*out|closed|crashed|exited|failed|error|enoent|eacces|econnrefused|unreachable|unavailable)\b/i;
const MCP_TEXT_ERROR_RE =
  /(?:\bmcp(?:[_ -]?servers?)?\b[^.\n]{0,80}\b(?:start(?:up|ing)?|init(?:ializ(?:e|ing|ation))?|setup|config(?:uration)?|transport|spawn(?:ing|ed)?|exec(?:utable)?|handshake|connect(?:ion|ing)?|launch(?:ing)?|boot(?:ing)?|open(?:ing)?|load(?:ing)?|warm[\s-]?up|timeout|timed?\s*out|closed|crashed|exited|failed|error|enoent|eacces|econnrefused|unreachable|unavailable)\b|\b(?:start(?:up|ing)?|init(?:ializ(?:e|ing|ation))?|setup|config(?:ure|uration)?|spawn(?:ing|ed)?|launch(?:ing)?|connect(?:ing)?\s+to|load(?:ing)?|invalid|failed(?:\s+to)?)\b[^.\n]{0,80}\bmcp(?:[_ -]?servers?)?\b|\b(?:stdio|http|sse)\s+mcp\b|\bmcpServers\b)/i;
const SERVER_NAME_PATTERNS = [
  /mcp\s+server\s+["']([^"']+)["']/gi,
  /server\s+["']([^"']+)["']/gi,
  /mcpServers\[["']?([^"'\]]+)["']?\]/gi,
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function sanitizeMcpText(text: string): string {
  return text
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_REFRESH_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
}

function unwrapWarningText(raw: string): string {
  const withoutStep = raw.trim().replace(STEP_PREFIX_RE, '').trim();
  const warnings = withoutStep
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('⚠'))
    .map((line) => line.replace(/^⚠\s*/, '').trim())
    .filter(Boolean);
  return warnings.length > 0 ? warnings.join('\n') : withoutStep;
}

interface ExtractedMcpFields {
  readonly rpcCode?: number;
  readonly stringCode?: string;
  readonly message: string;
  readonly details: string[];
  readonly serverNames: string[];
  readonly hasMcpDataKey: boolean;
}

const PRIORITY_DETAIL_KEYS = [
  'details', 'detail', 'errors', 'error', 'reason', 'message', 'peerMessage', 'peer_message',
  'mcpServers', 'mcp_servers', 'mcp', 'servers', 'server', 'serverName', 'server_name',
] as const;

const SERVER_NAME_KEYS = new Set(['server', 'serverName', 'server_name', 'mcpServer', 'mcp_server']);
const MCP_HINT_KEYS = new Set(['mcp', 'mcpServer', 'mcp_server', 'mcpServers', 'mcp_servers']);

function addUnique(list: string[], value: string | undefined): void {
  if (!value) return;
  const clean = sanitizeMcpText(unwrapWarningText(value)).trim();
  if (clean && !list.includes(clean)) list.push(clean);
}

function collectNamesFromText(text: string, out: string[]): void {
  for (const pattern of SERVER_NAME_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1]?.trim();
      if (name && !out.includes(name)) out.push(name);
    }
  }
}

function scanMcpData(
  value: unknown,
  depth: number,
  seen: Set<unknown>,
  details: string[],
  serverNames: string[],
  state: { hasMcpDataKey: boolean },
  parentKey?: string,
): void {
  if (value === null || value === undefined || depth > 6) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (parentKey && SERVER_NAME_KEYS.has(parentKey)) {
      if (!serverNames.includes(trimmed)) serverNames.push(trimmed);
      return;
    }
    const formatted = parentKey === 'mcpServers' || parentKey === 'mcp_servers' ? `${parentKey}: ${trimmed}` : trimmed;
    addUnique(details, formatted);
    collectNamesFromText(trimmed, serverNames);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) scanMcpData(item, depth + 1, seen, details, serverNames, state, parentKey);
    return;
  }
  if (value instanceof Error) {
    addUnique(details, value.message);
    const extra = value as Error & { data?: unknown; cause?: unknown };
    if (extra.data !== undefined) scanMcpData(extra.data, depth + 1, seen, details, serverNames, state);
    if (extra.cause !== undefined) scanMcpData(extra.cause, depth + 1, seen, details, serverNames, state);
  }
  const rec = value as Record<string, unknown>;
  for (const key of PRIORITY_DETAIL_KEYS) {
    if (!(key in rec)) continue;
    if (MCP_HINT_KEYS.has(key)) state.hasMcpDataKey = true;
    scanMcpData(rec[key], depth + 1, seen, details, serverNames, state, key);
  }
  for (const [key, val] of Object.entries(rec)) {
    if (MCP_HINT_KEYS.has(key)) state.hasMcpDataKey = true;
    if ((PRIORITY_DETAIL_KEYS as readonly string[]).includes(key)) continue;
    if (parentKey === 'mcpServers' || parentKey === 'mcp_servers' || parentKey === 'servers') {
      if (key && !serverNames.includes(key)) serverNames.push(key);
      if (typeof val === 'string') {
        addUnique(details, `${key}: ${val}`);
        continue;
      }
    }
    scanMcpData(val, depth + 1, seen, details, serverNames, state, key);
  }
}

function extractMcpFields(err: unknown): ExtractedMcpFields {
  const details: string[] = [];
  const serverNames: string[] = [];
  const state = { hasMcpDataKey: false };
  const seen = new Set<unknown>();
  let rpcCode: number | undefined;
  let stringCode: string | undefined;
  let message = '';

  if (err instanceof AcpRpcError) {
    rpcCode = err.code;
    message = err.message;
    scanMcpData(err.data, 0, seen, details, serverNames, state);
  } else if (err instanceof Error) {
    const extra = err as Error & { code?: unknown; rpcCode?: unknown; data?: unknown; rpcData?: unknown; cause?: unknown };
    rpcCode = typeof extra.rpcCode === 'number' ? extra.rpcCode : typeof extra.code === 'number' ? extra.code : undefined;
    stringCode = typeof extra.code === 'string' ? extra.code.trim() || undefined : undefined;
    message = err.message;
    if (extra.data !== undefined) scanMcpData(extra.data, 0, seen, details, serverNames, state);
    if (extra.rpcData !== undefined) scanMcpData(extra.rpcData, 0, seen, details, serverNames, state);
    if (extra.cause !== undefined) {
      const nested = extractMcpFields(extra.cause);
      rpcCode ??= nested.rpcCode;
      stringCode ??= nested.stringCode;
      if (nested.message && nested.message !== message) addUnique(details, nested.message);
      for (const d of nested.details) addUnique(details, d);
      for (const s of nested.serverNames) if (!serverNames.includes(s)) serverNames.push(s);
      if (nested.hasMcpDataKey) state.hasMcpDataKey = true;
    }
  } else if (typeof err === 'string') {
    message = err;
  } else {
    const rec = asRecord(err);
    if (rec) {
      rpcCode = typeof rec.rpcCode === 'number' ? rec.rpcCode : typeof rec.code === 'number' ? rec.code : undefined;
      stringCode = typeof rec.code === 'string' ? rec.code.trim() || undefined : undefined;
      message = readStr(rec.message) ?? '';
      const payload = rec.rpcData ?? rec.data ?? rec;
      scanMcpData(payload, 0, seen, details, serverNames, state);
    }
  }
  collectNamesFromText(message, serverNames);
  const cleanMessage = sanitizeMcpText(unwrapWarningText(message)).trim();
  const filteredDetails = details.filter((d) => d !== cleanMessage);
  return { rpcCode, stringCode, message: cleanMessage, details: filteredDetails, serverNames, hasMcpDataKey: state.hasMcpDataKey };
}

function buildDiagnosticMessage(
  code: AgyMcpErrorCode,
  rawMessage: string,
  details: readonly string[],
  serverNames: readonly string[],
): string {
  const prefix = code === ACP_MCP_SERVERS_REFUSAL_CODE ? 'ACP mcpServers payload refused' : 'ACP MCP server setup failed';
  const base = rawMessage || prefix;
  const extra = details.filter((d) => !base.toLowerCase().includes(d.toLowerCase())).slice(0, 3);
  const joined = extra.length > 0 ? `${base}: ${extra.join('; ')}` : base;
  const serverHint = serverNames.length > 0 && !serverNames.some((s) => joined.includes(s))
    ? ` [servers: ${serverNames.join(', ')}]`
    : '';
  if (code === ACP_MCP_SERVERS_REFUSAL_CODE && !/mcp[_ -]?servers/i.test(joined)) {
    return `${prefix}: ${joined}${serverHint}`;
  }
  return `${joined}${serverHint}`;
}

function classifyMcpCode(fields: ExtractedMcpFields): AgyMcpErrorCode | undefined {
  if (fields.stringCode === ACP_MCP_SERVERS_REFUSAL_CODE) return ACP_MCP_SERVERS_REFUSAL_CODE;
  if (fields.stringCode === ACP_MCP_SETUP_FAILED_CODE) return ACP_MCP_SETUP_FAILED_CODE;
  const combined = [fields.message, ...fields.details].filter(Boolean).join('\n');
  if (!combined && !fields.hasMcpDataKey) return undefined;

  const mentionsMcpServers = MCP_SERVERS_FIELD_RE.test(combined);
  const mentionsMcp = fields.hasMcpDataKey || MCP_MENTION_RE.test(combined);
  if (fields.rpcCode === -32602 && mentionsMcp) {
    return ACP_MCP_SERVERS_REFUSAL_CODE;
  }
  if (mentionsMcpServers && MCP_REFUSAL_RE.test(combined) && !MCP_SERVER_INIT_FAILURE_RE.test(combined)) {
    return ACP_MCP_SERVERS_REFUSAL_CODE;
  }
  if (fields.rpcCode === -32603 && mentionsMcp) {
    if (mentionsMcpServers && MCP_REFUSAL_RE.test(combined) && !/\bspawn\b|\benoent\b|\btimeout\b|\btimed?\s*out\b|\beconnrefused\b/i.test(combined)) {
      return ACP_MCP_SERVERS_REFUSAL_CODE;
    }
    return ACP_MCP_SETUP_FAILED_CODE;
  }
  if (MCP_TEXT_ERROR_RE.test(combined)) {
    return ACP_MCP_SETUP_FAILED_CODE;
  }
  return undefined;
}

export function diagnoseAgyMcpError(err: unknown): AgyMcpErrorDiagnosis | undefined {
  if (err === null || err === undefined) return undefined;
  const fields = extractMcpFields(err);
  const code = classifyMcpCode(fields);
  if (!code) return undefined;
  return {
    code,
    ...(fields.rpcCode !== undefined ? { rpcCode: fields.rpcCode } : {}),
    message: buildDiagnosticMessage(code, fields.message, fields.details, fields.serverNames),
    details: fields.details,
    ...(fields.serverNames.length > 0 ? { serverNames: fields.serverNames } : {}),
  };
}

export function isAgyMcpSetupFailedError(err: unknown): boolean {
  return diagnoseAgyMcpError(err)?.code === ACP_MCP_SETUP_FAILED_CODE;
}

export function isAgyMcpServersRefusalError(err: unknown): boolean {
  return diagnoseAgyMcpError(err)?.code === ACP_MCP_SERVERS_REFUSAL_CODE;
}

export function isAgyMcpError(err: unknown): boolean {
  return diagnoseAgyMcpError(err) !== undefined;
}

export function extractAgyMcpDetails(err: unknown): string[] {
  return [...(diagnoseAgyMcpError(err)?.details ?? [])];
}
