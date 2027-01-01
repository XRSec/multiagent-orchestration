/**
 * Purpose: Pure helpers for Antigravity CLI 1.5.28+/1.5.30+ dual-slot credentials, semver checks, validation URLs, and cooldown recovery.
 * Context: Coordinates legacy vs unified OAuth token slots safely (t3code#60713 ordering) and guards cooldown clearing on usage recovery.
 * Exports/Usage: Export slot constants, resolveActiveAgyTokenFile, writeSlottedAgyTokenAtomic, clearAllAgyTokenFiles, semver & cooldown helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./agy-account-usage.ts (type-only).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgyUsageProbeResult } from './agy-account-usage.ts';

export const AGY_LEGACY_TOKEN_FILENAME = 'antigravity-oauth-token';
export const AGY_UNIFIED_TOKEN_FILENAME = 'antigravity-oauth-token-unified';
export const AGY_UNIFIED_SESSION_FLAG_FILENAME = 'antigravity-oauth-token-unified-session';
export const AGY_COOLDOWN_RECOVERY_MIN_PERCENT = 5;

export type AgyCredentialSlot = 'unified' | 'legacy';

export interface ResolvedAgyTokenFile {
  readonly slot: AgyCredentialSlot;
  readonly tokenPath: string;
  readonly flagPath: string;
  readonly exists: boolean;
}

export interface AgySemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const VALIDATION_URL_JSON_RE = /"validation_url"\s*:\s*"(https?:\/\/[^"\s<>]+)"/i;
const VALIDATION_URL_TEXT_RE = /\bvalidation_url\s*[:=]\s*["']?(https?:\/\/[^\s"'<>]+)["']?/i;
const GOOGLE_SIGNIN_CONTINUE_RE = /https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue[^\s"'<>]*/i;

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  if (typeof env[targetKey] === 'string') return env[targetKey];
  const lowerTarget = targetKey.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lowerTarget && typeof env[key] === 'string') {
      return env[key];
    }
  }
  return undefined;
}

export function isAgyUnifiedLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readEnvCaseInsensitive(env, 'AGY_UNIFIED_LOGIN');
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

const AGY_AUTH_FAILURE_RE = /\b(?:not logged in|unauthenticated|auth[-_\s]?required|authentication\s+required|invalid_grant|login\s+required|token\s+expired|http[_\s:-]*401|unauthorized)\b/i;

export function isAgyAuthFailureError(error?: string | null): boolean {
  return Boolean(error && AGY_AUTH_FAILURE_RE.test(error));
}

export function resolveActiveAgyTokenFile(
  cliDir: string,
  env: NodeJS.ProcessEnv = process.env,
  agyVersion?: string | AgySemver | null,
): ResolvedAgyTokenFile {
  const unifiedPath = path.join(cliDir, AGY_UNIFIED_TOKEN_FILENAME);
  const flagPath = path.join(cliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME);
  const legacyPath = path.join(cliDir, AGY_LEGACY_TOKEN_FILENAME);
  const parsedVersion = typeof agyVersion === 'string' || agyVersion == null ? parseAgySemver(agyVersion) : agyVersion;
  const versionAllowsUnified = !parsedVersion || agySupportsUnifiedSlot(parsedVersion);
  if (versionAllowsUnified && isAgyUnifiedLoginEnabled(env) && fs.existsSync(unifiedPath)) {
    return { slot: 'unified', tokenPath: unifiedPath, flagPath, exists: true };
  }
  return { slot: 'legacy', tokenPath: legacyPath, flagPath, exists: fs.existsSync(legacyPath) };
}

function writeFileAtomic0600(targetPath: string, content: string): void {
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const tmpPath = `${targetPath}.tmp.${unique}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, targetPath);
}

export function writeSlottedAgyTokenAtomic(cliDir: string, serializedJson: string, slot: AgyCredentialSlot): string {
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cliDir, 0o700);
  const unifiedPath = path.join(cliDir, AGY_UNIFIED_TOKEN_FILENAME);
  const flagPath = path.join(cliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME);
  const legacyPath = path.join(cliDir, AGY_LEGACY_TOKEN_FILENAME);

  if (slot === 'unified') {
    writeFileAtomic0600(unifiedPath, serializedJson);
    writeFileAtomic0600(flagPath, '');
    fs.rmSync(legacyPath, { force: true });
    return unifiedPath;
  }

  writeFileAtomic0600(legacyPath, serializedJson);
  fs.rmSync(flagPath, { force: true });
  fs.rmSync(unifiedPath, { force: true });
  return legacyPath;
}

export function clearAllAgyTokenFiles(cliDir: string): void {
  fs.rmSync(path.join(cliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME), { force: true });
  fs.rmSync(path.join(cliDir, AGY_UNIFIED_TOKEN_FILENAME), { force: true });
  fs.rmSync(path.join(cliDir, AGY_LEGACY_TOKEN_FILENAME), { force: true });
}

export function extractAgyTokenEmailCaseInsensitive(rawObj: Record<string, unknown> | undefined): string | null {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return null;
  let matched: string | null = null;
  for (const [key, value] of Object.entries(rawObj)) {
    if (key.toLowerCase() === 'id_token_email' && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) matched = trimmed;
    }
  }
  return matched;
}

export function parseAgySemver(raw: string | null | undefined): AgySemver | null {
  if (typeof raw !== 'string') return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return { major, minor, patch };
}

function isVersionAtLeast(
  version: string | AgySemver | null | undefined,
  minMajor: number,
  minMinor: number,
  minPatch: number,
): boolean {
  const parsed = typeof version === 'string' || version == null ? parseAgySemver(version) : version;
  if (!parsed) return false;
  if (parsed.major !== minMajor) return parsed.major > minMajor;
  if (parsed.minor !== minMinor) return parsed.minor > minMinor;
  return parsed.patch >= minPatch;
}

export function agySupportsTopLevelLogin(version: string | AgySemver | null | undefined): boolean {
  return isVersionAtLeast(version, 1, 5, 28);
}

export function agySupportsUnifiedSlot(version: string | AgySemver | null | undefined): boolean {
  return isVersionAtLeast(version, 1, 5, 30);
}

function cleanExtractedUrl(rawUrl: string): string | null {
  const decoded = rawUrl.replace(/\\u0026/gi, '&').replace(/[.,;!?)\]]+$/, '').trim();
  return decoded || null;
}

export function extractAgyValidationUrl(output: string): string | null {
  if (!output) return null;
  const jsonMatch = VALIDATION_URL_JSON_RE.exec(output);
  if (jsonMatch?.[1]) return cleanExtractedUrl(jsonMatch[1]);
  const textMatch = VALIDATION_URL_TEXT_RE.exec(output);
  if (textMatch?.[1]) return cleanExtractedUrl(textMatch[1]);
  const googleMatch = GOOGLE_SIGNIN_CONTINUE_RE.exec(output);
  if (googleMatch?.[0]) return cleanExtractedUrl(googleMatch[0]);
  return null;
}

function collectProbePercents(probe: AgyUsageProbeResult): { gemini: number[]; all: number[] } {
  const gemini: number[] = [];
  const all: number[] = [];
  for (const group of probe.quotaGroups) {
    for (const bucket of group.buckets) {
      if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.remainingPercent)) continue;
      all.push(bucket.remainingPercent);
      if ((bucket.pool ?? group.pool) === 'gemini') gemini.push(bucket.remainingPercent);
    }
  }
  return { gemini, all };
}

export function shouldAutoClearAgyCooldown(
  probe: AgyUsageProbeResult,
  existing: { readonly cooldownUntil?: string | null; readonly quotaUpdatedAt?: string | null } | null | undefined,
  probeStartedAtMs?: number,
  nowMs?: number,
): boolean {
  if (!probe.ok) return false;
  if (!existing?.cooldownUntil) return true;
  const effectiveNow = nowMs ?? Date.now();
  const cooldownMs = Date.parse(existing.cooldownUntil);
  if (Number.isFinite(cooldownMs) && effectiveNow >= cooldownMs) return true;
  if (probeStartedAtMs !== undefined && existing.quotaUpdatedAt) {
    const updatedMs = Date.parse(existing.quotaUpdatedAt);
    if (Number.isFinite(updatedMs) && probeStartedAtMs < updatedMs) return false;
  }
  if (probe.quotaGroups.length === 0) return true;
  const { gemini, all } = collectProbePercents(probe);
  if (all.length === 0) return true;
  const relevant = gemini.length > 0 ? gemini : all;
  return relevant.some((pct) => pct >= AGY_COOLDOWN_RECOVERY_MIN_PERCENT);
}
