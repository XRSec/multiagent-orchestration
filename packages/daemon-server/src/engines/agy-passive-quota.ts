/**
 * Purpose: Passive Antigravity 429/quota-exhausted error classifier and reset-hint cooldown parser.
 * Context: Enables AgyAccountPool and orchestrator error paths to cool down exhausted accounts without polling `agy usage`.
 * Exports/Usage: Export DEFAULT_PASSIVE_COOLDOWN_MS, ParsedAgyQuotaError, and parseAgyQuotaExhaustedError.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */

export const DEFAULT_PASSIVE_COOLDOWN_MS = 30 * 60_000;
export const MIN_PASSIVE_COOLDOWN_MS = 30_000;
export const MAX_PASSIVE_COOLDOWN_MS = 24 * 60 * 60_000;

export interface ParsedAgyQuotaError {
  readonly exhausted: boolean;
  readonly cooldownUntilIso?: string;
  readonly cooldownMs?: number;
  readonly reason?: string;
}

const QUOTA_EXHAUSTED_RE =
  /\b429\b|resource[ _-]?exhausted|quota[ _-]?(?:exceeded|exhausted|limit|reached)|usage[ _-]?(?:limit|reached)|your\s+usage\s+limit\s+has\s+been\s+reached|rate[ _-]?limit(?:ed)?|ai\s+credits\s+balance(?:\s+is\s+too\s+low(?:\s+to\s+continue)?)?|insufficient\s+ai\s+credits|(?:your\s+organization(?:'s|s)?\s+)?prepaid\s+balance\s+is\s+insufficient|insufficient\s+prepaid\s+balance/i;
const NON_QUOTA_POISONED_RE = /mediaresolve:\s*request\s+inline\s+media\s+budget\s+exceeded/i;
const INVALID_ARGUMENT_RE = /\bINVALID_ARGUMENT\b/i;
const STEP_PREFIX_RE = /^step-\d+\s*[:=-]?\s*/i;
const ISO_TIMESTAMP_RE = /20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)/g;
const DURATION_UNIT_PATTERN = 'ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d';
const COMPOUND_DURATION_SRC = `(?:\\d+(?:\\.\\d+)?\\s*(?:${DURATION_UNIT_PATTERN})(?![a-zA-Z])\\s*)+`;
const RETRY_AFTER_RE = new RegExp(`retry(?:[-_\\s]+after)?[:\\s]+(${COMPOUND_DURATION_SRC})`, 'i');
const RESET_IN_RE = new RegExp(`reset(?:s)?\\s+(?:in|after)\\s+(${COMPOUND_DURATION_SRC})`, 'i');
const DURATION_SEGMENT_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${DURATION_UNIT_PATTERN})(?![a-zA-Z])`, 'gi');

const UNIT_MS_MAP: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

function sanitizePassiveReason(text: string): string {
  return text
    .replace(/1\/\/[A-Za-z0-9_.-]+/g, '[redacted-token]')
    .replace(/ya29\.[A-Za-z0-9_.-]+/g, '[redacted-token]')
    .trim()
    .slice(0, 300);
}

function clampCooldownMs(rawMs: number): number {
  if (!Number.isFinite(rawMs)) return DEFAULT_PASSIVE_COOLDOWN_MS;
  return Math.min(MAX_PASSIVE_COOLDOWN_MS, Math.max(MIN_PASSIVE_COOLDOWN_MS, Math.round(rawMs)));
}

function parseIsoHintMs(text: string, nowMs: number): number | null {
  for (const match of text.matchAll(ISO_TIMESTAMP_RE)) {
    const parsed = Date.parse(match[0]);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return parsed - nowMs;
    }
  }
  return null;
}

function parseDurationHintMs(text: string, pattern: RegExp): number | null {
  const phrase = pattern.exec(text)?.[1];
  if (!phrase) return null;
  let totalMs = 0;
  let matchedAny = false;
  for (const seg of phrase.matchAll(DURATION_SEGMENT_RE)) {
    const amount = Number(seg[1]);
    const unitMs = UNIT_MS_MAP[(seg[2] ?? '').toLowerCase()];
    if (!Number.isFinite(amount) || amount < 0 || !unitMs) return null;
    totalMs += amount * unitMs;
    matchedAny = true;
  }
  return matchedAny && Number.isFinite(totalMs) && totalMs > 0 ? totalMs : null;
}

function resolveCooldownMs(text: string, nowMs: number): number {
  const isoMs = parseIsoHintMs(text, nowMs);
  if (isoMs !== null) return clampCooldownMs(isoMs);
  const retryMs = parseDurationHintMs(text, RETRY_AFTER_RE);
  if (retryMs !== null) return clampCooldownMs(retryMs);
  const resetMs = parseDurationHintMs(text, RESET_IN_RE);
  if (resetMs !== null) return clampCooldownMs(resetMs);
  return DEFAULT_PASSIVE_COOLDOWN_MS;
}

function unwrapQuotaWarningFrame(text: string): string {
  const withoutStep = text.trim().replace(STEP_PREFIX_RE, '').trim();
  const warningLines = withoutStep
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('⚠'))
    .map((line) => line.replace(/^⚠\s*/, '').trim())
    .filter(Boolean);
  return warningLines.length > 0 ? warningLines.join('\n') : withoutStep;
}

function isNonQuotaAgyError(text: string): boolean {
  if (NON_QUOTA_POISONED_RE.test(text)) return true;
  if (INVALID_ARGUMENT_RE.test(text) && /\b400\b/.test(text) && !QUOTA_EXHAUSTED_RE.test(text)) return true;
  return false;
}

export function parseAgyQuotaExhaustedError(errorText: string, nowMs = Date.now()): ParsedAgyQuotaError {
  const trimmed = errorText.trim();
  if (!trimmed) return { exhausted: false };
  const unwrapped = unwrapQuotaWarningFrame(trimmed);
  if (isNonQuotaAgyError(unwrapped) || !QUOTA_EXHAUSTED_RE.test(unwrapped)) {
    return { exhausted: false };
  }
  const cooldownMs = resolveCooldownMs(unwrapped, nowMs);
  return {
    exhausted: true,
    cooldownMs,
    cooldownUntilIso: new Date(nowMs + cooldownMs).toISOString(),
    reason: sanitizePassiveReason(unwrapped),
  };
}
