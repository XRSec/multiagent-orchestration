/**
 * Purpose: Account identity and quota usage probe for the Antigravity (`agy`) engine.
 * Context: Executes `agy usage --json` with closed stdin and reads local non-secret account metadata (~/.gemini/google_accounts.json).
 * Exports/Usage: Export buildAgyUsageSpawnEnv, parseAgyUsageJson, probeAgyUsage, probeAgyAccountUsage, and readAgyLocalIdentity from './agy-account-usage.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { QuotaBucketStatus, QuotaGroupStatus } from '../contracts.ts';

const AGY_USAGE_TIMEOUT_MS = 15_000;

export interface AgyUsageProbeResult {
  readonly ok: boolean;
  readonly quotaGroups: readonly QuotaGroupStatus[];
  readonly error?: string;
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

function resolveRemainingPercent(raw: RawUsageBucket): number | undefined {
  const fraction = toFiniteNumber(raw.remaining_fraction ?? raw.remainingFraction);
  if (fraction !== undefined) {
    return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  }
  const percent = toFiniteNumber(raw.remaining_percent ?? raw.remainingPercent);
  if (percent !== undefined) {
    return Math.round(Math.max(0, Math.min(100, percent)));
  }
  return undefined;
}

function toQuotaBucket(raw: RawUsageBucket, groupSlug: string): QuotaBucketStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const windowVal = typeof raw.window === 'string' && raw.window.trim() ? raw.window.trim() : 'unknown';
  const parsedPercent = resolveRemainingPercent(raw);
  if (raw.disabled === true && parsedPercent === undefined) return undefined;

  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `${groupSlug}:${windowVal}`;
  const defaultLabel = windowVal === '5h' ? '5 小时限额' : windowVal === 'weekly' ? '每周限额' : windowVal;
  const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const label = rawLabel || rawName || defaultLabel;
  const resetRaw =
    typeof raw.reset_time === 'string'
      ? raw.reset_time.trim()
      : typeof raw.resetTime === 'string'
        ? raw.resetTime.trim()
        : '';
  return {
    id,
    label,
    window: windowVal,
    remainingPercent: parsedPercent ?? 0,
    resetTime: resetRaw || null,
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

function extractUsageEnvelope(trimmed: string): RawUsageEnvelope {
  try {
    const single: unknown = JSON.parse(trimmed);
    if (single && typeof single === 'object' && !Array.isArray(single)) {
      return unwrapEventObject(single as Record<string, unknown>)?.envelope ?? {};
    }
  } catch {
    // Fall through to line-delimited NDJSON parsing.
  }

  let parsedLines = 0;
  let resultEnv: RawUsageEnvelope | undefined;
  let commandResultEnv: RawUsageEnvelope | undefined;
  let legacyEnv: RawUsageEnvelope | undefined;

  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    try {
      const obj: unknown = JSON.parse(clean);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      parsedLines += 1;
      const unwrapped = unwrapEventObject(obj as Record<string, unknown>);
      if (!unwrapped) continue;
      if (unwrapped.kind === 'result') resultEnv = unwrapped.envelope;
      else if (unwrapped.kind === 'command_result') commandResultEnv = unwrapped.envelope;
      else legacyEnv = unwrapped.envelope;
    } catch {
      // Ignore non-JSON lines when other NDJSON events parse cleanly.
    }
  }

  if (parsedLines === 0) {
    throw new Error('Invalid agy usage JSON output');
  }
  return resultEnv ?? commandResultEnv ?? legacyEnv ?? {};
}

export function parseAgyUsageJson(rawStdout: string): QuotaGroupStatus[] {
  const trimmed = rawStdout.trim();
  if (!trimmed) return [];
  const parsed = extractUsageEnvelope(trimmed);
  if (parsed.status && parsed.status !== 'SUCCESS') {
    throw new Error(`agy usage returned status "${String(parsed.status)}"`);
  }
  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const result: QuotaGroupStatus[] = [];
  for (const rawGroup of groups as RawUsageGroup[]) {
    const rawName =
      typeof rawGroup?.name === 'string'
        ? rawGroup.name
        : typeof rawGroup?.groupName === 'string'
          ? rawGroup.groupName
          : '';
    const groupName = rawName.trim();
    if (!groupName) continue;
    const groupSlug = slugifyGroupName(groupName);
    const rawBuckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawUsageBucket[]) : [];
    const buckets = rawBuckets
      .map((bucket) => toQuotaBucket(bucket, groupSlug))
      .filter((b): b is QuotaBucketStatus => Boolean(b));
    result.push({ groupName, buckets });
  }
  return result;
}

export function buildAgyUsageSpawnEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = extraEnv ? { ...process.env, ...extraEnv } : { ...process.env };
  const homeVal = typeof env.HOME === 'string' ? env.HOME.trim() : '';
  if (homeVal) {
    env.HOME = path.resolve(homeVal);
  }
  if (process.platform === 'win32' && !env.AGY_CLI_DISABLE_AUTO_UPDATE) {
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
    const finish = (err?: Error, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out ?? '');
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`agy usage timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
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
): Promise<AgyUsageProbeResult> {
  if (!binaryPath) {
    return { ok: false, quotaGroups: [], error: 'agy binary not found.' };
  }
  try {
    const stdout = await spawnAgyUsage(binaryPath, extraEnv);
    return { ok: true, quotaGroups: parseAgyUsageJson(stdout) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, quotaGroups: [], error: msg };
  }
}

export const probeAgyAccountUsage = probeAgyUsage;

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
}): { email: string | null; subscriptionTier: string | null } {
  if (!options.useImportedTokenFile) {
    return { email: null, subscriptionTier: null };
  }
  let email: string | null = null;
  if (options.paths?.tokenFilePath) {
    const tokObj = readJsonSafe(options.paths.tokenFilePath);
    if (typeof tokObj?.id_token_email === 'string' && tokObj.id_token_email.trim()) {
      email = tokObj.id_token_email.trim();
    }
  }
  if (!email && options.paths?.googleAccountsPath) {
    const accObj = readJsonSafe(options.paths.googleAccountsPath);
    if (typeof accObj?.active === 'string' && accObj.active.trim()) {
      email = accObj.active.trim();
    }
  }
  return { email, subscriptionTier: options.cachedTier ?? null };
}
