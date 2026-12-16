/**
 * Purpose: Structured AGY ACP authentication diagnostics, secret sanitization, and transient race classification.
 * Context: Distinguishes transient startup -32000 auth races from genuine invalid_rapt/invalid_grant/ADC re-auth errors.
 * Exports/Usage: Export AgyAuthError, extractAgyAuthDiagnostics, isTransientAgyAuthRaceError, sanitizeAgyAuthText, toAgyAuthError.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./acp-stdio-transport.ts.
 */
import type { AgyAuthErrorDiagnostics, AgyReauthKind } from '../contracts.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';
import type { DistributiveEventPayload } from './agy-session-helpers.ts';

const REAUTH_CODE_BY_KIND: Record<AgyReauthKind, string> = {
  invalid_rapt: 'AGY_AUTH_INVALID_RAPT',
  invalid_grant: 'AGY_AUTH_INVALID_GRANT',
  adc_missing: 'AGY_AUTH_ADC_MISSING',
  token_expired: 'AGY_AUTH_TOKEN_EXPIRED',
  auth_rejected: 'AGY_AUTH_REJECTED',
};

const INVALID_RAPT_PATTERN = /invalid_rapt|rapt_required|invalid\s+rapt|rapt\s+required/i;
const INVALID_GRANT_PATTERN =
  /invalid_grant|token\s+has\s+been\s+expired\s+or\s+revoked|revoked\s+refresh\s+token|refresh\s+token\s+(?:has\s+)?(?:expired|been\s+revoked|revoked)|refresh_token_revoked/i;
const ADC_MISSING_PATTERN =
  /adc_missing|application\s+default\s+credentials|could\s+not\s+load\s+(?:the\s+)?default\s+credentials|default\s+credentials\s+were\s+not\s+found|google_application_credentials/i;
const TOKEN_EXPIRED_PATTERN =
  /token_expired|token\s+(?:has\s+)?expired|expired\s+(?:oauth\s+|id\s+|access\s+)?token|(?:oauth|id|access)\s+token\s+expired/i;
const AUTH_SIGNAL_PATTERN =
  /authentication\s+required|auth_rejected|unauthenticated|unauthorized|invalid_client|access_denied|reauth/i;
const EXPLICIT_REJECT_PATTERN = /auth_rejected|invalid_client|access_denied|unauthorized/i;
const TRANSIENT_AUTH_RACE_PATTERN = /authentication\s+required/i;
const VERIFICATION_URL_PATTERN = /https:\/\/[^\s"'<>]+/i;
const ENV_NODE_MISSING_PATTERN = /env:\s*node:\s*no\s+such\s+file\s+or\s+directory/i;
const SPAWN_NODE_MISSING_PATTERN =
  /(?:spawn\s+node\s+enoent|\benoent\b[^.\n]*\bnode\b|\bnode\b[^.\n]*\benoent\b|'node'\s+is\s+not\s+recognized|\bnode(?:\.exe)?\s+(?:not\s+found|missing|was\s+not\s+found))/i;

export const AGY_MISSING_NODE_CODE = 'AGY_NODE_NOT_FOUND';

export class AgyAuthError extends Error {
  readonly code: string;
  readonly rpcCode?: number;
  readonly reauthRequired: boolean;
  readonly reauthKind: AgyReauthKind;
  readonly diagnostics: AgyAuthErrorDiagnostics;

  constructor(diagnostics: AgyAuthErrorDiagnostics, cause?: unknown) {
    super(diagnostics.message);
    this.name = 'AgyAuthError';
    this.code = diagnostics.code;
    this.rpcCode = diagnostics.rpcCode;
    this.reauthRequired = diagnostics.requiresReauth;
    this.reauthKind = diagnostics.reauthKind;
    this.diagnostics = diagnostics;
    if (cause !== undefined) this.cause = cause;
  }
}

export function sanitizeAgyAuthText(text: string): string {
  return text
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_REFRESH_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1$2[REDACTED]',
    );
}

interface ScannedAuthData {
  readonly texts: string[];
  reason?: string;
  verificationUrl?: string;
  explicitReauth?: boolean;
}

function asObjRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function scanObjectChildren(value: object, out: ScannedAuthData, seen: Set<unknown>, depth: number): void {
  const children = Array.isArray(value) ? value : Object.values(value);
  if (!Array.isArray(value)) captureStructuredHints(value as Record<string, unknown>, out);
  for (const child of children) {
    scanDataRecursive(child, out, seen, depth + 1);
  }
}

function scanDataRecursive(value: unknown, out: ScannedAuthData, seen: Set<unknown>, depth: number): void {
  if (value === null || value === undefined || depth > 6) return;
  const text = readNonEmptyString(value);
  if (text) {
    out.texts.push(text);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  scanObjectChildren(value, out, seen, depth);
}

function resolveVerificationUrlHint(rec: Record<string, unknown>): string | undefined {
  const url = readNonEmptyString(rec.verificationUrl ?? rec.verification_url ?? rec.url);
  return url ? sanitizeAgyAuthText(url) : undefined;
}

function captureStructuredHints(rec: Record<string, unknown>, out: ScannedAuthData): void {
  const priorityTexts = [
    readNonEmptyString(rec.detail),
    readNonEmptyString(rec.details),
    readNonEmptyString(rec.error_description),
    readNonEmptyString(rec.description),
    readNonEmptyString(rec.message),
    readNonEmptyString(rec.hint),
    readNonEmptyString(rec.reason),
    readNonEmptyString(rec.error),
    readNonEmptyString(rec.status),
  ];
  for (const text of priorityTexts) {
    if (text && !out.texts.includes(text)) out.texts.unshift(text);
  }
  out.reason ??=
    readNonEmptyString(rec.reason) ??
    readNonEmptyString(rec.error) ??
    readNonEmptyString(rec.code);
  out.verificationUrl ??= resolveVerificationUrlHint(rec);
  if (rec.requiresReauth === true || rec.reauthRequired === true) {
    out.explicitReauth = true;
  }
}

function classifyReauthKind(combinedText: string): AgyReauthKind | undefined {
  if (INVALID_RAPT_PATTERN.test(combinedText)) return 'invalid_rapt';
  if (INVALID_GRANT_PATTERN.test(combinedText)) return 'invalid_grant';
  if (ADC_MISSING_PATTERN.test(combinedText)) return 'adc_missing';
  if (TOKEN_EXPIRED_PATTERN.test(combinedText)) return 'token_expired';
  if (AUTH_SIGNAL_PATTERN.test(combinedText)) return 'auth_rejected';
  return undefined;
}

function extractVerificationUrl(scanned: ScannedAuthData, rawMessage: string): string | undefined {
  if (scanned.verificationUrl) return scanned.verificationUrl;
  for (const candidate of [rawMessage, ...scanned.texts]) {
    const match = VERIFICATION_URL_PATTERN.exec(candidate);
    if (match?.[0]) return sanitizeAgyAuthText(match[0]);
  }
  return undefined;
}

function buildDiagnosticMessage(rawMessage: string, scanned: ScannedAuthData): string {
  const base = sanitizeAgyAuthText(rawMessage.trim()) || 'Authentication required';
  const extraParts: string[] = [];
  for (const text of scanned.texts) {
    const clean = sanitizeAgyAuthText(text);
    if (!clean || base.includes(clean) || extraParts.includes(clean)) continue;
    if (clean.startsWith('http://') || clean.startsWith('https://')) continue;
    extraParts.push(clean);
    if (extraParts.length >= 3) break;
  }
  return extraParts.length > 0 ? `${base} (${extraParts.join('; ')})` : base;
}

export function isMissingNodeError(err: unknown): boolean {
  const { message, data } = extractRawErrorFields(err);
  const scanned: ScannedAuthData = { texts: [] };
  scanDataRecursive(data, scanned, new Set(), 0);
  const extra = err && typeof err === 'object' ? (err as { code?: unknown; path?: unknown; syscall?: unknown }) : {};
  const errCode = typeof extra.code === 'string' ? extra.code : undefined;
  const errPath = typeof extra.path === 'string' ? extra.path : undefined;
  const errSyscall = typeof extra.syscall === 'string' ? extra.syscall : undefined;
  const combined = [message, ...scanned.texts, errPath ?? '', errSyscall ?? ''].filter(Boolean).join('\n');
  if (ENV_NODE_MISSING_PATTERN.test(combined) || SPAWN_NODE_MISSING_PATTERN.test(combined)) return true;
  return errCode === 'ENOENT' && (errPath === 'node' || errSyscall === 'spawn node' || /\bnode(?:\.exe)?\b/i.test(combined));
}

export function formatMissingNodeDiagnostic(err: unknown): string {
  const { message, data } = extractRawErrorFields(err);
  const scanned: ScannedAuthData = { texts: [] };
  scanDataRecursive(data, scanned, new Set(), 0);
  const detail = buildDiagnosticMessage(message, scanned);
  return `Node.js runtime not found in PATH (${detail}). Install Node.js (>= 22.18) or add node to PATH; this is not an API key or login failure.`;
}

function extractRawErrorFields(err: unknown): { rpcCode?: number; message: string; data?: unknown } {
  if (err instanceof AcpRpcError) {
    return { rpcCode: err.code, message: err.message, data: err.data };
  }
  const rec = asObjRecord(err);
  if (err instanceof Error) {
    const extra = err as Error & { code?: unknown; data?: unknown; cause?: unknown };
    const causeData = extra.data ?? (extra.cause ? extractRawErrorFields(extra.cause).data : undefined);
    return {
      rpcCode: typeof extra.code === 'number' ? extra.code : undefined,
      message: err.message,
      data: causeData,
    };
  }
  if (rec) {
    return {
      rpcCode: typeof rec.code === 'number' ? rec.code : undefined,
      message: typeof rec.message === 'string' ? rec.message : '',
      data: rec.data,
    };
  }
  return { message: typeof err === 'string' ? err : String(err ?? '') };
}

export function extractAgyAuthDiagnostics(err: unknown): AgyAuthErrorDiagnostics | undefined {
  if (err instanceof AgyAuthError) return err.diagnostics;
  if (isMissingNodeError(err)) return undefined;
  const { rpcCode, message, data } = extractRawErrorFields(err);
  const scanned: ScannedAuthData = { texts: [] };
  scanDataRecursive(data, scanned, new Set(), 0);
  const combinedText = [message, ...scanned.texts].filter(Boolean).join('\n');
  const classified = classifyReauthKind(combinedText);
  const reauthKind = classified ?? (rpcCode === -32000 ? 'auth_rejected' : undefined);
  if (!reauthKind) return undefined;
  const verificationUrl = extractVerificationUrl(scanned, message);
  const reason = sanitizeAgyAuthText(scanned.reason ?? reauthKind);
  return {
    code: REAUTH_CODE_BY_KIND[reauthKind],
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    reason,
    requiresReauth: true,
    reauthKind,
    message: buildDiagnosticMessage(message, scanned),
    ...(verificationUrl ? { verificationUrl } : {}),
  };
}

export function isTransientAgyAuthRaceError(err: unknown): boolean {
  if (isMissingNodeError(err)) return false;
  if (err instanceof AgyAuthError && err.reauthKind !== 'auth_rejected') return false;
  const diag = extractAgyAuthDiagnostics(err);
  if (!diag || diag.reauthKind !== 'auth_rejected') return false;
  const { rpcCode, message, data } = extractRawErrorFields(err);
  const scanned: ScannedAuthData = { texts: [] };
  scanDataRecursive(data, scanned, new Set(), 0);
  if (scanned.explicitReauth || EXPLICIT_REJECT_PATTERN.test(scanned.texts.join('\n'))) {
    return false;
  }
  return rpcCode === -32000 || TRANSIENT_AUTH_RACE_PATTERN.test(message);
}

export function toAgyAuthError(err: unknown): Error {
  if (err instanceof AgyAuthError) return err;
  if (isMissingNodeError(err)) {
    return Object.assign(new Error(formatMissingNodeDiagnostic(err), { cause: err }), {
      code: AGY_MISSING_NODE_CODE,
      missingNode: true,
    });
  }
  const diagnostics = extractAgyAuthDiagnostics(err);
  if (diagnostics) return new AgyAuthError(diagnostics, err);
  return err instanceof Error ? err : new Error(String(err));
}

export function buildAgyTurnErrorPayload(
  turnId: string,
  err: Error,
): Extract<DistributiveEventPayload, { kind: 'turn_error' }> {
  if (isMissingNodeError(err)) {
    return { turnId, kind: 'turn_error', code: AGY_MISSING_NODE_CODE, message: formatMissingNodeDiagnostic(err) };
  }
  const authDiagnostics = extractAgyAuthDiagnostics(err);
  if (authDiagnostics) {
    return {
      turnId,
      kind: 'turn_error',
      code: authDiagnostics.code,
      message: authDiagnostics.message,
      reauthRequired: authDiagnostics.requiresReauth,
      reauthKind: authDiagnostics.reauthKind,
      authDiagnostics,
    };
  }
  const coded = (err as { code?: unknown }).code;
  const code =
    err instanceof AcpRpcError
      ? String(err.code)
      : typeof coded === 'string' && coded.trim()
        ? coded.trim()
        : 'PROMPT_FAILED';
  const { data } = extractRawErrorFields(err);
  const scanned: ScannedAuthData = { texts: [] };
  scanDataRecursive(data, scanned, new Set(), 0);
  const message = scanned.texts.length > 0 ? buildDiagnosticMessage(err.message, scanned) : sanitizeAgyAuthText(err.message);
  return { turnId, kind: 'turn_error', code, message };
}
