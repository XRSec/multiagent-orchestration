/**
 * Purpose: Pure AGY ACP error, warning-frame unwrapping, and retryability classification helpers.
 * Context: Separates terminal session-lost, poisoned-media, unknown-model, aiplatform 403, transient 400/502 errors from auth failures.
 * Exports/Usage: Export unwrapAgyWarningFrame, extractAgyWarningFrames, isTerminalAgyNotFoundError, isNonAuthAgyAcpError, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ./acp-stdio-transport.ts, and ./agy-media-and-diagnostics.ts.
 */
import { AcpRpcError } from './acp-stdio-transport.ts';
import {
  ACP_MCP_SERVERS_REFUSAL_CODE,
  ACP_MCP_SETUP_FAILED_CODE,
  diagnoseAgyMcpError,
  extractAgyMcpDetails,
  isAgyMcpError,
  isAgyMcpServersRefusalError,
  isAgyMcpSetupFailedError,
  type AgyMcpErrorCode,
  type AgyMcpErrorDiagnosis,
} from './agy-mcp-errors.ts';
import {
  AGY_SESSION_POISONED_CODE,
  diagnoseAgyTransportErrorStorageFull,
  isAgyInlineMediaBudgetExceededError,
} from './agy-media-and-diagnostics.ts';

export {
  ACP_MCP_SERVERS_REFUSAL_CODE,
  ACP_MCP_SETUP_FAILED_CODE,
  diagnoseAgyMcpError,
  extractAgyMcpDetails,
  isAgyMcpError,
  isAgyMcpServersRefusalError,
  isAgyMcpSetupFailedError,
  type AgyMcpErrorCode,
  type AgyMcpErrorDiagnosis,
};

export const AGY_SESSION_NOT_FOUND_CODE = 'AGY_SESSION_NOT_FOUND';
export { AGY_SESSION_POISONED_CODE };
export const AGY_UNKNOWN_MODEL_KEY_CODE = 'AGY_UNKNOWN_MODEL_KEY';
export const AGY_AIPLATFORM_PERMISSION_DENIED_CODE = 'AGY_AIPLATFORM_PERMISSION_DENIED';
export const AGY_TRANSIENT_INVALID_ARGUMENT_CODE = 'AGY_TRANSIENT_INVALID_ARGUMENT';
export const AGY_QUOTA_EXCEEDED_CODE = 'AGY_QUOTA_EXCEEDED';

const STEP_KEY_RE = /^step-\d+$/i;
const STEP_PREFIX_RE = /^step-\d+\s*[:=-]?\s*/i;
const TERMINAL_404_CODES = new Set<string | number>([
  404, -32004, '404', 'AGY_SESSION_NOT_FOUND', 'SESSION_NOT_FOUND', 'HTTP_404', 'NOT_FOUND', 'ENOENT',
]);
const SESSION_NOT_FOUND_RE =
  /\b(?:http\s*)?404\b|session[\s_-]*not[\s_-]*found|unknown[\s_-]*session|stale[\s_-]*(?:external[\s_-]*)?session|session[\s_-]*(?:expired|gone|closed|deleted)|no\s+such\s+session/i;
const GENERIC_NOT_FOUND_RE = /\bnot\s+found\b/i;
const UNKNOWN_MODEL_KEY_RE = /unknown\s+model\s+key(?:\s+MODEL_PLACEHOLDER_[A-Za-z0-9_]+)?/i;
const MODEL_NOT_FOUND_RE = /\bmodel\s+not\s+found\b/i;
const AIPLATFORM_PREDICT_RE = /aiplatform\.endpoints\.predict/i;
const PERMISSION_DENIED_403_RE = /\b(?:http\s*)?403\b|permission[_\s-]*denied/i;
const VALIDATION_REQUIRED_RE = /\bVALIDATION_REQUIRED\b/i;
const API_KEY_ERR_RE = /\bAPI_KEY_[A-Z0-9_]*\b/i;
const INVALID_ARGUMENT_RE = /\bINVALID_ARGUMENT\b/i;
const INVALID_REQUEST_EXCL_RE = /\binvalid_request(?:_error)?\b|\bcontext_length_exceeded\b/i;
const TRANSIENT_STATUS_CODES = new Set<number>([429, 502, 503, 504]);
const TRANSIENT_NET_CODES = new Set<string>(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN']);
const TRANSIENT_HTTP_STATUS_TEXT_RE =
  /(?:^|[\s(\[:,=])(?:http(?:\/\d+(?:\.\d+)?)?[:\s-]*)?(429|502|503|504)(?=$|[\s)\].,:;!])/i;
const TRANSIENT_MSG_RE =
  /rate[\s_-]*limit|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+timeout|timed?\s*out|econnreset|etimedout/i;
const QUOTA_OR_RATE_LIMIT_RE =
  /\b429\b|http[_\s-]*429|resource[ _-]?exhausted|quota(?:[ _-]?(?:exceeded|exhausted|limit|reached))?|provider\.quota|usage[ _-]?(?:limit|reached)|your\s+usage\s+limit\s+has\s+been\s+reached|rate[ _-]?limit(?:ed)?|too\s+many\s+requests|ai\s+credits\s+balance(?:\s+is\s+too\s+low(?:\s+to\s+continue)?)?|insufficient\s+ai\s+credits|(?:your\s+organization(?:'s|s)?\s+)?prepaid\s+balance\s+is\s+insufficient|insufficient\s+prepaid\s+balance/i;
const NODE_MISSING_RE =
  /env:\s*node:\s*no\s+such\s+file\s+or\s+directory|spawn\s+node\s+enoent|\bnode(?:\.exe)?\s+(?:not\s+found|missing|was\s+not\s+found)/i;

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapWarningLines(raw: string): string | undefined {
  const withoutStep = raw.trim().replace(STEP_PREFIX_RE, '').trim();
  if (!withoutStep) return undefined;
  const warningLines = withoutStep
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('⚠'))
    .map((line) => line.replace(/^⚠\s*/, '').trim())
    .filter(Boolean);
  if (warningLines.length > 0) return warningLines.join('\n');
  if (STEP_PREFIX_RE.test(raw.trim())) return withoutStep;
  return undefined;
}

function extractFrameText(value: unknown, depth: number, out: string[], seen: Set<unknown>): void {
  if (value === null || value === undefined || depth > 5) return;
  if (typeof value === 'string') {
    const unwrapped = unwrapWarningLines(value);
    if (unwrapped) out.push(unwrapped);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) extractFrameText(item, depth + 1, out, seen);
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (STEP_KEY_RE.test(key)) {
      if (typeof val === 'string') {
        const cleaned = unwrapWarningLines(val) ?? val.trim();
        if (cleaned) out.push(cleaned);
      } else {
        extractFrameText(val, depth + 1, out, seen);
      }
      continue;
    }
    extractFrameText(val, depth + 1, out, seen);
  }
}

export function extractAgyWarningFrames(input: unknown): string[] {
  const out: string[] = [];
  extractFrameText(input, 0, out, new Set());
  return [...new Set(out)];
}

export function unwrapAgyWarningFrame(input: unknown): string | undefined {
  const frames = extractAgyWarningFrames(input);
  return frames.length > 0 ? frames.join('\n') : undefined;
}

interface AcpErrorMeta {
  readonly codes: Array<string | number>;
  readonly statuses: number[];
  readonly rpcCode?: number;
  readonly text: string;
}

function collectMetaRecursive(
  value: unknown,
  depth: number,
  seen: Set<unknown>,
  codes: Array<string | number>,
  statuses: number[],
  texts: string[],
): void {
  if (value === null || value === undefined || depth > 6) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) {
      texts.push(trimmed);
      const unwrapped = unwrapWarningLines(trimmed);
      if (unwrapped && unwrapped !== trimmed) texts.push(unwrapped);
    }
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectMetaRecursive(item, depth + 1, seen, codes, statuses, texts);
    return;
  }
  if (value instanceof Error) {
    const errMsg = value.message.trim();
    if (errMsg) {
      texts.push(errMsg);
      const unwrapped = unwrapWarningLines(errMsg);
      if (unwrapped && unwrapped !== errMsg) texts.push(unwrapped);
    }
    const errExtra = value as Error & { data?: unknown; cause?: unknown };
    if (errExtra.data !== undefined) collectMetaRecursive(errExtra.data, depth + 1, seen, codes, statuses, texts);
    if (errExtra.cause !== undefined) collectMetaRecursive(errExtra.cause, depth + 1, seen, codes, statuses, texts);
  }
  const rec = value as Record<string, unknown>;
  for (const key of ['code'] as const) {
    const c = rec[key];
    if (typeof c === 'string' || typeof c === 'number') codes.push(c);
  }
  for (const key of ['status', 'statusCode', 'httpStatus'] as const) {
    const s = rec[key];
    if (typeof s === 'number' && Number.isFinite(s)) statuses.push(s);
  }
  for (const val of Object.values(rec)) {
    collectMetaRecursive(val, depth + 1, seen, codes, statuses, texts);
  }
}

export function readAgyAcpErrorMeta(err: unknown): AcpErrorMeta {
  const codes: Array<string | number> = [];
  const statuses: number[] = [];
  const texts: string[] = [];
  const seen = new Set<unknown>();
  const rawObj = err as { rpcCode?: unknown; code?: unknown } | null;
  const rpcCode =
    err instanceof AcpRpcError
      ? err.code
      : typeof rawObj?.rpcCode === 'number'
        ? rawObj.rpcCode
        : typeof rawObj?.code === 'number'
          ? rawObj.code
          : undefined;
  if (err instanceof Error) {
    seen.add(err);
    if (err.message.trim()) {
      texts.push(err.message.trim());
      const unwrapped = unwrapWarningLines(err.message);
      if (unwrapped) texts.push(unwrapped);
    }
    const extra = err as Error & { code?: unknown; status?: unknown; statusCode?: unknown; httpStatus?: unknown; data?: unknown; cause?: unknown };
    if (typeof extra.code === 'string' || typeof extra.code === 'number') codes.push(extra.code);
    for (const s of [extra.status, extra.statusCode, extra.httpStatus]) {
      if (typeof s === 'number' && Number.isFinite(s)) statuses.push(s);
    }
    collectMetaRecursive(extra.data, 0, seen, codes, statuses, texts);
    if (extra.cause !== undefined) collectMetaRecursive(extra.cause, 1, seen, codes, statuses, texts);
    for (const val of Object.values(extra)) collectMetaRecursive(val, 1, seen, codes, statuses, texts);
  } else if (typeof err === 'string') {
    collectMetaRecursive(err, 0, seen, codes, statuses, texts);
  } else if (asObj(err)) {
    collectMetaRecursive(err, 0, seen, codes, statuses, texts);
  }
  return { codes, statuses, rpcCode, text: texts.join('\n') };
}

function isNodeRuntimeMissing(err: unknown, meta: AcpErrorMeta): boolean {
  const rec = asObj(err);
  if (rec?.code === 'ENOENT' && (rec.path === 'node' || rec.syscall === 'spawn node')) return true;
  return NODE_MISSING_RE.test(meta.text);
}

export function isAgyUnknownModelKeyError(err: unknown): boolean {
  const { text } = readAgyAcpErrorMeta(err);
  return text.length > 0 && UNKNOWN_MODEL_KEY_RE.test(text);
}

export function isAgyPoisonedSessionError(err: unknown): boolean {
  if (isAgyInlineMediaBudgetExceededError(err)) return true;
  const { text } = readAgyAcpErrorMeta(err);
  return isAgyInlineMediaBudgetExceededError(text);
}

export function isAgyAiplatformPermissionDeniedError(err: unknown): boolean {
  const meta = readAgyAcpErrorMeta(err);
  if (!AIPLATFORM_PREDICT_RE.test(meta.text)) return false;
  if (VALIDATION_REQUIRED_RE.test(meta.text) || API_KEY_ERR_RE.test(meta.text)) return false;
  return meta.statuses.includes(403) || meta.codes.includes(403) || meta.codes.includes('403') || PERMISSION_DENIED_403_RE.test(meta.text);
}

export function isTransientAgyInvalidArgumentError(err: unknown): boolean {
  const meta = readAgyAcpErrorMeta(err);
  if (!INVALID_ARGUMENT_RE.test(meta.text)) return false;
  if (INVALID_REQUEST_EXCL_RE.test(meta.text)) return false;
  return meta.statuses.includes(400) || meta.codes.includes(400) || meta.codes.includes('400') || /\b400\b/.test(meta.text);
}

export function extractTransientAgyHttpStatus(err: unknown): number | undefined {
  const meta = readAgyAcpErrorMeta(err);
  for (const s of meta.statuses) {
    if (TRANSIENT_STATUS_CODES.has(s)) return s;
  }
  for (const c of meta.codes) {
    const num = typeof c === 'number' ? c : /^\d+$/.test(c) ? Number(c) : Number.NaN;
    if (TRANSIENT_STATUS_CODES.has(num)) return num;
  }
  const match = TRANSIENT_HTTP_STATUS_TEXT_RE.exec(meta.text);
  if (match?.[1]) return Number(match[1]);
  return undefined;
}

export function isTerminalAgyNotFoundError(err: unknown): boolean {
  if (isAgyMcpError(err)) return false;
  const meta = readAgyAcpErrorMeta(err);
  if (isNodeRuntimeMissing(err, meta) || UNKNOWN_MODEL_KEY_RE.test(meta.text)) return false;
  if (meta.statuses.includes(404) || meta.codes.some((c) => TERMINAL_404_CODES.has(c))) return true;
  if (SESSION_NOT_FOUND_RE.test(meta.text)) return true;
  return GENERIC_NOT_FOUND_RE.test(meta.text) && !MODEL_NOT_FOUND_RE.test(meta.text);
}

export function isAgyQuotaOrRateLimitError(err: unknown): boolean {
  if (isAgyMcpError(err)) return false;
  const meta = readAgyAcpErrorMeta(err);
  if (isNodeRuntimeMissing(err, meta) || isTerminalAgyNotFoundError(err)) return false;
  if (isAgyPoisonedSessionError(err) || isAgyUnknownModelKeyError(err) || isAgyAiplatformPermissionDeniedError(err)) return false;
  if (meta.rpcCode === -32003) return true;
  if (meta.statuses.includes(429) || meta.codes.includes(429) || meta.codes.includes('429')) return true;
  if (extractTransientAgyHttpStatus(err) === 429) return true;
  return meta.text.length > 0 && QUOTA_OR_RATE_LIMIT_RE.test(meta.text);
}

export function isTransientAgyTransportOrStatusError(err: unknown): boolean {
  if (isAgyMcpError(err)) return false;
  const meta = readAgyAcpErrorMeta(err);
  if (isNodeRuntimeMissing(err, meta) || isTerminalAgyNotFoundError(err)) return false;
  if (isAgyPoisonedSessionError(err) || isAgyUnknownModelKeyError(err) || isAgyAiplatformPermissionDeniedError(err)) return false;
  if (isTransientAgyInvalidArgumentError(err)) return true;
  if (extractTransientAgyHttpStatus(err) !== undefined) return true;
  if (meta.codes.some((c) => typeof c === 'string' && TRANSIENT_NET_CODES.has(c))) return true;
  return TRANSIENT_MSG_RE.test(meta.text);
}

export function isNonAuthAgyAcpError(err: unknown): boolean {
  if (isAgyMcpError(err)) return true;
  if (diagnoseAgyTransportErrorStorageFull(err)) return true;
  if (isTerminalAgyNotFoundError(err)) return true;
  if (isAgyPoisonedSessionError(err)) return true;
  if (isAgyUnknownModelKeyError(err)) return true;
  if (isAgyAiplatformPermissionDeniedError(err)) return true;
  if (isAgyQuotaOrRateLimitError(err)) return true;
  if (isTransientAgyInvalidArgumentError(err)) return true;
  return extractTransientAgyHttpStatus(err) !== undefined;
}
