/**
 * Purpose: Account identity and quota usage probe for the Antigravity (`agy`) engine.
 * Context: Executes `agy usage --json` with closed stdin and reads local non-secret account metadata (~/.gemini/google_accounts.json).
 * Exports/Usage: Export buildAgyUsageSpawnEnv, parseAgyUsageJson, probeAgyUsage, probeAgyAccountUsage, and readAgyLocalIdentity from './agy-account-usage.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgyAccountMetadataRecord,
  AgyAccountPlan,
  AgyModelWeights,
  QuotaBucketStatus,
  QuotaGroupStatus,
  QuotaPoolKind,
} from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import { resolveSyncedAgyPlanAndWeights } from './agy-account-allocation.ts';
import {
  AGY_LEGACY_TOKEN_FILENAME,
  extractAgyTokenEmailCaseInsensitive,
  extractAgyValidationUrl,
  resolveActiveAgyTokenFile,
  shouldAutoClearAgyCooldown,
} from './agy-credential-slot.ts';

export const AGY_USAGE_TIMEOUT_MS = 45_000;
const AGY_USAGE_SIGKILL_GRACE_MS = 2_000;
const ACCESS_DENIED_ERR_RE =
  /\b(?:http\s*)?403\b|access[_\s-]*denied|permission[_\s-]*denied|user_model_access_denied/i;
const USAGE_VERIFICATION_RE =
  /\(#3501\)|\b3501\b|verify your account|verification|validation_required|invalid_rapt|validation_url|subscription_required|not eligible for antigravity/i;
const MANAGED_QUOTA_DESC_RE =
  /contact\s+your\s+administrator|administrator\s+for\s+usage\s+details|managed\s+by\s+your\s+organization/i;

export interface AgyUsageProbeResult {
  readonly ok: boolean;
  readonly quotaGroups: readonly QuotaGroupStatus[];
  readonly subscriptionTier?: string | null;
  readonly managedQuotaNote?: string | null;
  readonly error?: string;
  readonly accessDenied?: boolean;
  readonly errorKind?: 'access_denied' | 'probe_failed';
}

export function isAgyUsageAccessDeniedError(errOrText: unknown): boolean {
  const text = errOrText instanceof Error ? errOrText.message : typeof errOrText === 'string' ? errOrText : '';
  return text.length > 0 && ACCESS_DENIED_ERR_RE.test(text);
}

export interface AgyIdentityPaths {
  readonly googleAccountsPath?: string;
  readonly tokenFilePath?: string;
  readonly ccSwitchAgyAccountsPath?: string;
}

interface RawUsageBucket {
  id?: unknown;
  name?: unknown;
  label?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  remainingFraction?: unknown;
  remaining_percent?: unknown;
  remainingPercent?: unknown;
  reset_time?: unknown;
  resetTime?: unknown;
  disabled?: unknown;
}

interface RawUsageGroup {
  name?: unknown;
  groupName?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface RawUsageEnvelope {
  status?: unknown;
  error?: unknown;
  message?: unknown;
  command?: { data?: { groups?: unknown } };
}

function slugifyGroupName(groupName: string): string {
  const slug = groupName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'group';
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const POOL_SORT_ORDER: Readonly<Record<QuotaPoolKind, number>> = {
  gemini: 0,
  '3p': 1,
  other: 2,
};

const AGY_POOL_3P_RE = /claude|gpt|(?:^|[^a-z0-9])o[134](?:-|$)|\b3p\b|anthropic|openai/i;
const AGY_POOL_GEMINI_RE = /gemini|gemma|^tab_|neon|carbon|argon|helium|hydrogen|flash/i;

export function classifyAgyQuotaPool(groupName: string): QuotaPoolKind {
  if (AGY_POOL_3P_RE.test(groupName)) return '3p';
  if (AGY_POOL_GEMINI_RE.test(groupName)) return 'gemini';
  return 'other';
}

function normalizePositiveEpochNumber(num: number): string | null {
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num < 1e12 ? num * 1_000 : num;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() > 1970 ? date.toISOString() : null;
}

export function normalizeAgyResetTime(raw: unknown): string | null {
  if (typeof raw === 'number') return normalizePositiveEpochNumber(raw);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    return normalizePositiveEpochNumber(Number(trimmed));
  }
  if (/^0{1,4}-0?1-0?1(?:[T\s]|$)/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (new Date(ms).getUTCFullYear() <= 1970) return null;
  return trimmed;
}

function resolveRemainingPercent(raw: RawUsageBucket): number | null {
  const fraction = toFiniteNumber(raw.remaining_fraction ?? raw.remainingFraction);
  if (fraction !== undefined) {
    return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  }
  const percent = toFiniteNumber(raw.remaining_percent ?? raw.remainingPercent);
  if (percent !== undefined) {
    return Math.round(Math.max(0, Math.min(100, percent)));
  }
  return null;
}

function resolveCanonicalBucketId(
  rawId: unknown,
  groupSlug: string,
  pool: QuotaPoolKind,
  windowVal: string,
): string {
  if (typeof rawId === 'string' && rawId.trim()) return rawId.trim();
  if ((pool === 'gemini' || pool === '3p') && (windowVal === 'weekly' || windowVal === '5h')) {
    return `${pool}-${windowVal}`;
  }
  return `${groupSlug}:${windowVal}`;
}

function resolveQuotaBucketLabel(raw: RawUsageBucket, windowVal: string): string {
  const defaultLabel =
    windowVal === '5h'
      ? dt('engines.quotaWindow5h')
      : windowVal === 'weekly'
        ? dt('engines.quotaWindowWeekly')
        : windowVal;
  const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  return rawLabel || rawName || defaultLabel;
}

function toQuotaBucket(raw: RawUsageBucket, groupSlug: string, pool: QuotaPoolKind): QuotaBucketStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const windowVal = typeof raw.window === 'string' && raw.window.trim() ? raw.window.trim() : 'unknown';
  const parsedPercent = resolveRemainingPercent(raw);
  if (raw.disabled === true && parsedPercent === null) return undefined;

  return {
    id: resolveCanonicalBucketId(raw.id, groupSlug, pool, windowVal),
    label: resolveQuotaBucketLabel(raw, windowVal),
    window: windowVal,
    remainingPercent: parsedPercent,
    resetTime: normalizeAgyResetTime(raw.reset_time ?? raw.resetTime),
    pool,
  };
}

function unwrapEventObject(obj: Record<string, unknown>): {
  kind: 'result' | 'command_result' | 'legacy';
  envelope: RawUsageEnvelope;
} | undefined {
  if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
    return { kind: 'result', envelope: obj.result as RawUsageEnvelope };
  }
  if (obj.event === 'command_result' && obj.command && typeof obj.command === 'object') {
    return { kind: 'command_result', envelope: { command: obj.command as RawUsageEnvelope['command'] } };
  }
  if ('command' in obj || 'status' in obj) {
    return { kind: 'legacy', envelope: obj as RawUsageEnvelope };
  }
  return undefined;
}

function parseSingleUsageEnvelope(trimmed: string): RawUsageEnvelope | undefined {
  try {
    const single: unknown = JSON.parse(trimmed);
    if (single && typeof single === 'object' && !Array.isArray(single)) {
      return unwrapEventObject(single as Record<string, unknown>)?.envelope ?? {};
    }
  } catch {
    // Fall through to line-delimited NDJSON parsing.
  }
  return undefined;
}

function parseNdjsonEventLine(line: string) {
  try {
    const obj: unknown = JSON.parse(line);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { parsed: false as const };
    return { parsed: true as const, unwrapped: unwrapEventObject(obj as Record<string, unknown>) };
  } catch {
    // Ignore non-JSON lines when other NDJSON events parse cleanly.
    return { parsed: false as const };
  }
}

function extractNdjsonUsageEnvelope(trimmed: string): RawUsageEnvelope {
  let parsedLines = 0;
  const byKind: Partial<Record<'result' | 'command_result' | 'legacy', RawUsageEnvelope>> = {};

  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const res = parseNdjsonEventLine(clean);
    if (!res.parsed) continue;
    parsedLines += 1;
    if (res.unwrapped) byKind[res.unwrapped.kind] = res.unwrapped.envelope;
  }

  if (parsedLines === 0) {
    throw new Error('Invalid agy usage JSON output');
  }
  return byKind.result ?? byKind.command_result ?? byKind.legacy ?? {};
}

function extractUsageEnvelope(trimmed: string): RawUsageEnvelope {
  return parseSingleUsageEnvelope(trimmed) ?? extractNdjsonUsageEnvelope(trimmed);
}

type QuotaGroupWithDescription = QuotaGroupStatus & { readonly description?: string };

export function extractManagedAgyQuotaNote(quotaGroups: readonly QuotaGroupStatus[]): string | null {
  const notes: string[] = [];
  for (const group of quotaGroups) {
    const desc = (group as QuotaGroupWithDescription).description;
    if (group.buckets.length === 0 && typeof desc === 'string' && desc.trim()) {
      notes.push(desc.trim());
    }
  }
  return notes.length > 0 ? notes.join('; ') : null;
}

function parseUsageGroupEntry(rawGroup: RawUsageGroup): QuotaGroupWithDescription | undefined {
  const rawName =
    typeof rawGroup?.name === 'string'
      ? rawGroup.name
      : typeof rawGroup?.groupName === 'string'
        ? rawGroup.groupName
        : '';
  const groupName = rawName.trim();
  if (!groupName) return undefined;
  const groupSlug = slugifyGroupName(groupName);
  const pool = classifyAgyQuotaPool(groupName);
  const rawBuckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawUsageBucket[]) : [];
  const buckets = rawBuckets
    .map((bucket) => toQuotaBucket(bucket, groupSlug, pool))
    .filter((b): b is QuotaBucketStatus => Boolean(b));
  const description = typeof rawGroup.description === 'string' && rawGroup.description.trim() ? rawGroup.description.trim() : undefined;
  return { groupName, pool, buckets, ...(description ? { description } : {}) };
}

export function parseAgyUsageJson(rawStdout: string): QuotaGroupStatus[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  const parsed = extractUsageEnvelope(trimmed);
  const groups = parsed.command?.data?.groups;
  const result: QuotaGroupWithDescription[] = Array.isArray(groups)
    ? (groups as RawUsageGroup[]).map(parseUsageGroupEntry).filter((g): g is QuotaGroupWithDescription => Boolean(g))
    : [];
  const hasManagedNote = result.some((g) => g.buckets.length === 0 && Boolean(g.description));
  if (parsed.status && parsed.status !== 'SUCCESS' && !hasManagedNote) {
    const extra = typeof parsed.message === 'string' ? parsed.message : typeof parsed.error === 'string' ? parsed.error : '';
    const suffix = extra.trim() ? `: ${extra.trim()}` : '';
    throw new Error(`agy usage returned status "${String(parsed.status)}"${suffix}`);
  }
  result.sort((a, b) => POOL_SORT_ORDER[a.pool ?? 'other'] - POOL_SORT_ORDER[b.pool ?? 'other']);
  return result;
}

export function buildAgyUsageSpawnEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = extraEnv ? { ...process.env, ...extraEnv } : { ...process.env };
  const homeVal = typeof env.HOME === 'string' ? env.HOME.trim() : '';
  if (homeVal) {
    env.HOME = path.resolve(homeVal);
  }
  if (!env.AGY_CLI_DISABLE_AUTO_UPDATE) {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  return env;
}

function spawnAgyUsage(
  binaryPath: string,
  extraEnv?: Record<string, string>,
  timeoutMs = AGY_USAGE_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, ['usage', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildAgyUsageSpawnEnv(extraEnv),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = () => {
      if (killTimer === undefined) return;
      clearTimeout(killTimer);
      killTimer = undefined;
    };
    const finish = (err?: Error, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out ?? '');
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, AGY_USAGE_SIGKILL_GRACE_MS);
      killTimer.unref?.();
      finish(new Error(`agy usage timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => { clearKillTimer(); finish(err); });
    child.on('exit', clearKillTimer);
    child.on('close', (code, signal) => {
      clearKillTimer();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code === 0) return finish(undefined, stdout);
      const detail = stderr || (signal ? `signal ${signal}` : `exit code ${String(code)}`);
      finish(new Error(`Command failed: ${binaryPath} usage --json (${detail})`));
    });
  });
}

export async function probeAgyUsage(
  binaryPath: string | null,
  extraEnv?: Record<string, string>,
  optionsOrTimeoutMs?: number | { readonly timeoutMs?: number },
): Promise<AgyUsageProbeResult> {
  if (!binaryPath) {
    return { ok: false, quotaGroups: [], error: 'agy binary not found.' };
  }
  const timeoutMs =
    typeof optionsOrTimeoutMs === 'number'
      ? optionsOrTimeoutMs
      : (optionsOrTimeoutMs?.timeoutMs ?? AGY_USAGE_TIMEOUT_MS);
  try {
    const stdout = await spawnAgyUsage(binaryPath, extraEnv, timeoutMs);
    const quotaGroups = parseAgyUsageJson(stdout);
    const managedQuotaNote = extractManagedAgyQuotaNote(quotaGroups);
    return { ok: true, quotaGroups, ...(managedQuotaNote ? { managedQuotaNote } : {}) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const accessDenied = isAgyUsageAccessDeniedError(msg);
    if (!accessDenied && !USAGE_VERIFICATION_RE.test(msg) && MANAGED_QUOTA_DESC_RE.test(msg)) {
      const noteGroup: QuotaGroupWithDescription = { groupName: 'Managed Account', pool: 'other', buckets: [], description: msg };
      return { ok: true, quotaGroups: [noteGroup], managedQuotaNote: msg };
    }
    return {
      ok: false,
      quotaGroups: [],
      error: msg,
      ...(accessDenied ? { accessDenied: true, errorKind: 'access_denied' as const } : {}),
    };
  }
}

export const probeAgyAccountUsage = probeAgyUsage;

function extractUsageVerifyUrl(message: string): string | null {
  const validationUrl = extractAgyValidationUrl(message);
  if (validationUrl) return validationUrl;
  const m = /https?:\/\/[^\s"'<>]+/i.exec(message);
  return m ? m[0].replace(/[.,;!?)]+$/, '') || null : null;
}

export function buildUsageProbeAccountPatch(
  probe: AgyUsageProbeResult,
  existing?: Partial<Pick<AgyAccountMetadataRecord, 'subscriptionTier' | 'plan' | 'modelWeights' | 'cooldownUntil' | 'quotaUpdatedAt'>> | null,
  options?: { readonly probeStartedAtMs?: number; readonly nowMs?: number },
): {
  quotaGroups?: readonly QuotaGroupStatus[];
  quotaUpdatedAt?: string;
  subscriptionTier?: string | null;
  plan?: AgyAccountPlan;
  modelWeights?: AgyModelWeights;
  verificationRequired?: boolean;
  verificationUrl?: string | null;
  cooldownUntil?: string | null;
  lastError: string | null;
} {
  if (probe.ok) {
    const syncInput = existing
      ? { subscriptionTier: existing.subscriptionTier ?? null, plan: existing.plan, modelWeights: existing.modelWeights }
      : existing;
    const synced = probe.subscriptionTier?.trim()
      ? resolveSyncedAgyPlanAndWeights(syncInput, probe.subscriptionTier)
      : null;
    const clearCooldown = shouldAutoClearAgyCooldown(probe, existing, options?.probeStartedAtMs, options?.nowMs);
    return {
      quotaGroups: probe.quotaGroups,
      quotaUpdatedAt: new Date(options?.nowMs ?? Date.now()).toISOString(),
      ...(synced ? { subscriptionTier: synced.subscriptionTier, plan: synced.plan, ...(synced.modelWeights ? { modelWeights: synced.modelWeights } : {}) } : {}),
      verificationRequired: false,
      verificationUrl: null,
      ...(clearCooldown ? { cooldownUntil: null } : {}),
      lastError: null,
    };
  }
  const errText = probe.error ?? 'Antigravity usage probe failed.';
  if (USAGE_VERIFICATION_RE.test(errText)) {
    return { verificationRequired: true, verificationUrl: extractUsageVerifyUrl(errText), lastError: errText };
  }
  return { lastError: errText };
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readAgyLocalIdentity(options: {
  useImportedTokenFile: boolean;
  cachedTier?: string | null;
  paths?: AgyIdentityPaths;
  agyVersion?: string | null;
}): { email: string | null; subscriptionTier: string | null } {
  if (!options.useImportedTokenFile) {
    return { email: null, subscriptionTier: null };
  }
  let email: string | null = null;
  if (options.paths?.tokenFilePath) {
    const rawPath = options.paths.tokenFilePath;
    const resolved = resolveActiveAgyTokenFile(path.dirname(rawPath), undefined, options.agyVersion);
    const targetPath =
      fs.existsSync(rawPath) && path.basename(rawPath) !== AGY_LEGACY_TOKEN_FILENAME
        ? rawPath
        : resolved.exists
          ? resolved.tokenPath
          : rawPath;
    email = extractAgyTokenEmailCaseInsensitive(readJsonSafe(targetPath));
  }
  if (!email && options.paths?.googleAccountsPath) {
    const accObj = readJsonSafe(options.paths.googleAccountsPath);
    if (typeof accObj?.active === 'string' && accObj.active.trim()) {
      email = accObj.active.trim();
    }
  }
  return { email, subscriptionTier: options.cachedTier ?? null };
}
