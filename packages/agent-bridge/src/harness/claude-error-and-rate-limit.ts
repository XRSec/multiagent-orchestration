/**
 * Purpose: Claude Code error redaction, startup_failure_reason, CLI 429 unwrapping, login refusal, and rate_limit_event parsers.
 * Context: Extracted from claude-session-helpers.ts to keep modules <= 500 lines and centralize P1 error/rate-limit handling.
 * Exports/Usage: Export redactClaudeErrorText, extractTurnError, extractClaudeTurnFailure, resolveClaudeResultFailure, isClaudeStopReasonRefusal, isModelAccessDeniedError, unwrapClaude429Wrapper, parseClaudeRateLimitEvent, SESSION_LOGIN_REFUSALS.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = readString(value);
    if (text) return text;
  }
  return undefined;
}

const HTTP_ERROR_STATUS_KEYS = [
  'status', 'statusCode', 'status_code', 'httpStatus', 'http_status', 'api_error_status', 'apiErrorStatus',
] as const;

export const SESSION_LOGIN_REFUSALS: readonly RegExp[] = [
  /\bnot\s+logged\s+in\b/i,
  /\bplease\s+(?:run\s+\/login|log\s*in|sign\s*in)\b/i,
  /\blogin\s+required\b/i,
  /\binvalid\s+api\s+key\b/i,
  /\boauth\s+token\s+(?:has\s+)?expired\b/i,
  /\bauthentication[_\s]+(?:failed|error|required)\b/i,
  /\bsession_login_refusal\b/i,
  /\bdoes\s+not\s+have\s+access\s+to\s+claude\b/i,
  /\bsubscription\s+(?:required|expired|inactive)\b/i,
];

const MODEL_ACCESS_DENIAL_PATTERNS: readonly RegExp[] = [
  /\bnot\s+authorized\s+to\s+use\s+(?:this\s+|the\s+)?model\b/i,
  /\bunauthorized\s+to\s+(?:use|access)\s+(?:this\s+|the\s+)?model\b/i,
  /\bmodel\b[^.\n]{0,80}\bis\s+not\s+(?:enabled|available|allowed|authorized)\s+for\s+your\s+(?:account|organization|org|tier|workspace|plan)\b/i,
  /\bdo(?:es)?\s+not\s+have\s+access\s+to\s+(?:this\s+|the\s+)?(?:model\b|claude[-_][a-z0-9._-]+)/i,
  /\baccess\s+to\s+(?:this\s+|the\s+)?(?:model\s+)?claude[-_][a-z0-9._-]+\s+is\s+(?:denied|restricted|disabled|not\s+enabled)\b/i,
  /\bmodel[_\s]+access[_\s]+denied\b/i,
];

const HTTP_400_ACCESS_DENIAL_PATTERNS: readonly RegExp[] = [
  /\bdo(?:es)?\s+not\s+have\s+access\s+to\b/i,
  /\bnot\s+(?:authorized|enabled|allowed)\s+(?:to\s+use|for\s+your\s+(?:account|organization|org))\b/i,
];

const EXPLICIT_LOGIN_TOKEN_RE = /\b(?:not\s+logged\s+in|\/login|invalid\s+api\s+key|oauth\s+token)\b/i;

export function isClaudeStopReasonRefusal(frame: Record<string, unknown>): boolean {
  const stopReason = firstString(frame.stop_reason, frame.stopReason);
  return stopReason?.toLowerCase() === 'refusal';
}

export function redactClaudeErrorText(text: string): string {
  return text
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_REFRESH_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)?([^\s:/@"'<>]+):([^\s/@"'<>]+)@(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+(?::\d+)?)/gi,
      (full, scheme: string | undefined, user: string, pass: string, host: string) =>
        user === '[REDACTED]' && pass === '[REDACTED]' ? full : `${scheme ?? ''}[REDACTED]:[REDACTED]@${host}`,
    )
    .replace(
      /"(x-api-key|api_?key|auth_?token|access_?token|refresh_?token|id_?token|client_?secret|authorization)"(\s*:\s*)"[^"]*"/gi,
      '"$1"$2"[REDACTED]"',
    )
    .replace(
      /\b(x-api-key|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization)\b(\s*[:=]\s*)(?!Bearer\b|Basic\b)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/([?&](?:api_?key|key|token|access_token|auth)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
}

function readSafeHttpErrorStatus(src: Record<string, unknown> | undefined): number | undefined {
  if (!src) return undefined;
  for (const key of HTTP_ERROR_STATUS_KEYS) {
    const raw = src[key];
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599) return raw;
    if (typeof raw === 'string' && /^\s*(4\d{2}|5\d{2})\s*$/.test(raw)) return Number(raw.trim());
  }
  return undefined;
}

function hasAnchoredHttpStatus(text: string, status: number): boolean {
  const s = String(status);
  const anchored = [
    new RegExp(`(?:^|[\\s(\\[{,;])(?:api(?:\\s+error)?|http(?:\\/\\d+(?:\\.\\d+)?)?|status(?:[_ -]?code)?|http[_ -]?status|error[_ -]?code|api[_ -]?error[_ -]?status)\\s*[:=#/\\-]?\\s*${s}(?=$|[^0-9])`, 'i'),
    new RegExp(`["']?(?:status|statusCode|status_code|httpStatus|http_status|code|error_code|errorCode)["']?\\s*[:=]\\s*["']?${s}(?=$|[^0-9])`, 'i'),
    new RegExp(`^\\s*${s}(?:\\s*[:\\-–—]|\\s+(?:Bad|Unauthorized|Payment|Forbidden|Not|Unprocessable|Too|Rate|Internal|Service|Gateway|Overloaded)|$)`, 'i'),
  ];
  return anchored.some((re) => re.test(text));
}

export function extractStartupFailureReason(frame: Record<string, unknown>): string | undefined {
  const errObj = asRecord(frame.error);
  const raw = frame.startup_failure_reason ?? frame.startupFailureReason ?? errObj?.startup_failure_reason ?? errObj?.startupFailureReason;
  const direct = readString(raw);
  if (direct) return direct;
  const rec = asRecord(raw);
  return firstString(rec?.reason, rec?.code, rec?.type, rec?.message);
}

export interface UnwrappedClaude429 {
  readonly labels: readonly string[];
  readonly rateLimitType?: string;
  readonly isWeeklyBlocker: boolean;
  readonly resetsAt?: string | number;
  readonly message: string;
}

const CLI_429_WRAPPER_RE = /API Error:\s*Request rejected\s*\(429\)\s*·\s*(.+)$/is;

function normalizeRateLimitTypeToken(raw?: string): { rateLimitType?: string; isWeeklyBlocker: boolean } {
  if (!raw) return { isWeeklyBlocker: false };
  const lower = raw.trim().toLowerCase();
  if (/(?:^|[\s_-])(?:5-?hour|5h|five_hour)(?:$|[\s_-])/i.test(lower)) {
    return { rateLimitType: 'five_hour', isWeeklyBlocker: false };
  }
  if (/seven_day_opus/i.test(lower)) return { rateLimitType: 'seven_day_opus', isWeeklyBlocker: true };
  if (/seven_day_sonnet/i.test(lower)) return { rateLimitType: 'seven_day_sonnet', isWeeklyBlocker: true };
  if (/(?:seven_day|7-?day|7d|weekly)/i.test(lower)) return { rateLimitType: 'seven_day', isWeeklyBlocker: true };
  if (/model_scoped/i.test(lower)) return { rateLimitType: 'model_scoped', isWeeklyBlocker: false };
  if (/spend|overage/i.test(lower)) return { rateLimitType: 'spend', isWeeklyBlocker: false };
  return { isWeeklyBlocker: false };
}

function readResetsAtValue(frame?: Record<string, unknown>, labels: readonly string[] = []): string | number | undefined {
  const info = asRecord(frame?.rate_limit_info) ?? asRecord(frame?.rateLimitInfo);
  for (const src of [info, frame]) {
    if (!src) continue;
    const raw = src.resetsAt ?? src.resets_at;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  for (const label of labels) {
    const match = /\bresets(?:_?at|\s+at)?\s*[:=]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[^\s·,;]*|[^\s·,;]+)/i.exec(label);
    if (match?.[1] && !/^at$/i.test(match[1])) return match[1].trim();
  }
  return undefined;
}

export function unwrapClaude429Wrapper(text: string, frame?: Record<string, unknown>): UnwrappedClaude429 | undefined {
  const match = CLI_429_WRAPPER_RE.exec(text.trim());
  if (!match?.[1]) return undefined;
  const labels = match[1].split(/\s*·\s*/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
  if (labels.length === 0) return undefined;
  let rateLimitType: string | undefined;
  let isWeeklyBlocker = false;
  for (const label of labels) {
    const norm = normalizeRateLimitTypeToken(label);
    if (norm.rateLimitType && (norm.isWeeklyBlocker || !rateLimitType)) {
      rateLimitType = norm.rateLimitType;
      isWeeklyBlocker ||= norm.isWeeklyBlocker;
    }
  }
  const resetsAt = readResetsAtValue(frame, labels);
  const scopeTag = rateLimitType ? ` (${rateLimitType})` : '';
  const body = labels.join(' · ');
  const resetSuffix = resetsAt !== undefined && !body.includes(String(resetsAt)) ? ` (resetsAt: ${resetsAt})` : '';
  return { labels, rateLimitType, isWeeklyBlocker, resetsAt, message: `HTTP 429${scopeTag}: ${body}${resetSuffix}` };
}

function extractStructuredErrorFields(errObj: Record<string, unknown> | undefined) {
  if (!errObj) return {};
  const nested = asRecord(errObj.error);
  return {
    status: readSafeHttpErrorStatus(errObj) ?? readSafeHttpErrorStatus(nested),
    errorType: firstString(nested?.type, errObj.type, nested?.code, errObj.code),
    message: firstString(nested?.message, errObj.message, errObj.detail, errObj.details),
  };
}

function extractErrorsArrayInfo(rawErrors: unknown) {
  if (!Array.isArray(rawErrors)) return {};
  const parts: string[] = [];
  let status: number | undefined;
  let errorType: string | undefined;
  for (const item of rawErrors) {
    if (typeof item === 'string') {
      const text = readString(item);
      if (text) parts.push(text);
      continue;
    }
    const objFields = extractStructuredErrorFields(asRecord(item));
    status ??= objFields.status;
    errorType ||= objFields.errorType;
    if (objFields.message) parts.push(objFields.message);
  }
  return { text: parts.length > 0 ? parts.join('; ') : undefined, status, errorType };
}

function formatTurnError(rawCode: string, rawMessage: string, rawType?: string, status?: number): { code: string; message: string } {
  const safeCode = redactClaudeErrorText(rawCode);
  const safeMessage = redactClaudeErrorText(rawMessage);
  const safeType = rawType ? redactClaudeErrorText(rawType) : undefined;
  const includeType = safeType && !safeMessage.includes(safeType) ? safeType : undefined;
  if (status !== undefined && !hasAnchoredHttpStatus(safeMessage, status)) {
    const prefix = includeType ? `HTTP ${status} (${includeType})` : `HTTP ${status}`;
    return { code: safeCode, message: `${prefix}: ${safeMessage}` };
  }
  if (includeType && includeType !== safeCode) {
    return { code: safeCode, message: `${includeType}: ${safeMessage}` };
  }
  return { code: safeCode, message: safeMessage };
}

export function isModelAccessDeniedError(frame: Record<string, unknown>, message: string): boolean {
  const errObj = asRecord(frame.error);
  const errFields = extractStructuredErrorFields(errObj);
  const errsInfo = extractErrorsArrayInfo(frame.errors);
  const status = readSafeHttpErrorStatus(frame) ?? errFields.status ?? errsInfo.status;
  const rawType = firstString(frame.error_type, frame.errorType, errFields.errorType, errsInfo.errorType);
  const explicitCode = firstString(frame.error_code, frame.errorCode, errFields.errorType);
  if (explicitCode && /^model_access_denied$/i.test(explicitCode)) return true;
  if (MODEL_ACCESS_DENIAL_PATTERNS.some((pattern) => pattern.test(message))) return true;
  const has400 = status === 400 || hasAnchoredHttpStatus(message, 400);
  const hasInvalidReq = rawType === 'invalid_request_error' || /\binvalid_request_error\b/i.test(message);
  if (has400 && hasInvalidReq && !EXPLICIT_LOGIN_TOKEN_RE.test(message)) {
    return HTTP_400_ACCESS_DENIAL_PATTERNS.some((pattern) => pattern.test(message));
  }
  return false;
}

export function extractTurnError(frame: Record<string, unknown>): { code: string; message: string } {
  const errObj = asRecord(frame.error);
  const errFields = extractStructuredErrorFields(errObj);
  const errsInfo = extractErrorsArrayInfo(frame.errors);
  const startupFailureReason = extractStartupFailureReason(frame);
  const isRefusal = isClaudeStopReasonRefusal(frame);
  const status = readSafeHttpErrorStatus(frame) ?? errFields.status ?? errsInfo.status;
  const rawType = firstString(frame.error_type, frame.errorType, errFields.errorType, errsInfo.errorType);
  const explicitCode = firstString(frame.error_code, frame.errorCode, errFields.errorType);
  const subtype = readString(frame.subtype);
  const rawCode = isRefusal
    ? 'refusal'
    : (startupFailureReason && (!subtype || subtype === 'error_during_execution' || subtype === 'startup_failure')
        ? startupFailureReason
        : firstString(subtype, explicitCode)) ?? (status !== undefined ? `HTTP_${status}` : 'TURN_ERROR');
  const rawCandidate = firstString(frame.result, frame.error, errFields.message, errsInfo.text, frame.message)
    ?? startupFailureReason
    ?? (isRefusal ? 'Claude Code refused the request (stop_reason: refusal)' : 'Claude Code turn failed');
  const unwrapped429 = unwrapClaude429Wrapper(rawCandidate, frame);
  if (unwrapped429) {
    return { code: redactClaudeErrorText(rawCode), message: redactClaudeErrorText(unwrapped429.message) };
  }
  const formatted = formatTurnError(rawCode, rawCandidate, rawType, status);
  if (!isRefusal && isModelAccessDeniedError(frame, formatted.message)) {
    return { code: 'MODEL_ACCESS_DENIED', message: formatted.message };
  }
  return formatted;
}

export function isSessionLoginRefusalError(frame: Record<string, unknown>, message: string): boolean {
  const code = firstString(frame.error_code, frame.errorCode, frame.error_type, frame.errorType, asRecord(frame.error)?.type) ?? '';
  const combined = `${code}\n${message}`;
  return SESSION_LOGIN_REFUSALS.some((pattern) => pattern.test(combined));
}

export function extractClaudeTurnFailure(
  frame: Record<string, unknown>,
  options: { readonly sawAssistantEnvelope: boolean },
): { code: string; message: string; reauthRequired?: boolean } {
  const extracted = extractTurnError(frame);
  if (isClaudeStopReasonRefusal(frame)) {
    return { code: 'refusal', message: extracted.message };
  }
  if (extracted.code === 'MODEL_ACCESS_DENIED' || isModelAccessDeniedError(frame, extracted.message)) {
    return { code: 'MODEL_ACCESS_DENIED', message: extracted.message };
  }
  if (!options.sawAssistantEnvelope && isSessionLoginRefusalError(frame, extracted.message)) {
    return { code: 'SESSION_LOGIN_REFUSAL', message: extracted.message, reauthRequired: true };
  }
  return extracted;
}

export function resolveClaudeResultFailure(
  frame: Record<string, unknown>,
  options: { readonly sawAssistantEnvelope: boolean },
): { code: string; message: string; reauthRequired?: boolean } | undefined {
  if (frame.is_error !== true && !isClaudeStopReasonRefusal(frame)) return undefined;
  return extractClaudeTurnFailure(frame, options);
}

export interface ParsedClaudeRateLimitEvent {
  readonly status?: string;
  readonly rateLimitType?: string;
  readonly isWeeklyBlocker: boolean;
  readonly resetsAt?: string | number;
  readonly utilization?: number;
  readonly shouldEmitNotice: boolean;
  readonly message: string;
}

export function parseClaudeRateLimitEvent(frame: Record<string, unknown>): ParsedClaudeRateLimitEvent | undefined {
  if (frame.type !== 'rate_limit_event') return undefined;
  const info = asRecord(frame.rate_limit_info) ?? asRecord(frame.rateLimitInfo) ?? frame;
  const status = firstString(info.status, frame.status);
  const rawType = firstString(info.rateLimitType, info.rate_limit_type, info.limitType, info.window, frame.rateLimitType, frame.rate_limit_type);
  const normalized = normalizeRateLimitTypeToken(rawType);
  const effectiveType = normalized.rateLimitType ?? rawType?.trim().toLowerCase();
  const resetsAt = readResetsAtValue(frame);
  const utilization = typeof info.utilization === 'number' && Number.isFinite(info.utilization) ? info.utilization : undefined;
  const surpassed = typeof info.surpassedThreshold === 'number' && Number.isFinite(info.surpassedThreshold);
  const shouldEmitNotice = status !== 'allowed' || surpassed;
  const scopeLabel = effectiveType ?? 'rate_limit';
  const statusLabel = status ?? 'notice';
  const resetPart = resetsAt !== undefined ? ` (resetsAt: ${resetsAt})` : '';
  const utilPart = utilization !== undefined ? ` [${Math.round(utilization * 100)}%]` : '';
  return {
    ...(status ? { status } : {}),
    ...(effectiveType ? { rateLimitType: effectiveType } : {}),
    isWeeklyBlocker: normalized.isWeeklyBlocker,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(utilization !== undefined ? { utilization } : {}),
    shouldEmitNotice,
    message: `Rate limit ${statusLabel}: ${scopeLabel}${utilPart}${resetPart}`,
  };
}

export function toClaudeRateLimitNotice(frame: Record<string, unknown>): {
  readonly subtype: 'rate_limit';
  readonly message: string;
  readonly metadata: Record<string, unknown>;
} | undefined {
  const parsed = parseClaudeRateLimitEvent(frame);
  if (!parsed?.shouldEmitNotice) return undefined;
  return {
    subtype: 'rate_limit',
    message: parsed.message,
    metadata: {
      ...(parsed.status ? { status: parsed.status } : {}),
      ...(parsed.rateLimitType ? { rateLimitType: parsed.rateLimitType } : {}),
      isWeeklyBlocker: parsed.isWeeklyBlocker,
      ...(parsed.resetsAt !== undefined ? { resetsAt: parsed.resetsAt } : {}),
      ...(parsed.utilization !== undefined ? { utilization: parsed.utilization } : {}),
    },
  };
}
