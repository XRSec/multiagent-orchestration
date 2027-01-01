/**
 * Purpose: MBot-isolated Antigravity credential storage, per-account dir helpers, and explicit local host import helpers.
 * Context: Prevents silent reads/mutations on host ~/.gemini while supporting explicit local ~/.gemini import and isolated multi-account storage.
 * Exports/Usage: Export resolveIsolatedAgyAuthPaths, resolveAccountAgyAuthPaths, readAllHostAgyCredentialsForImport, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-usage.ts, and ./agy-token-import.ts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgyAccountMetadataRecord, EngineRuntimeStatus, QuotaGroupStatus, StoredAntigravityToken } from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import { probeAgyUsage, readAgyLocalIdentity, type AgyIdentityPaths, type AgyUsageProbeResult } from './agy-account-usage.ts';
import {
  clearAllAgyTokenFiles,
  extractAgyTokenEmailCaseInsensitive,
  isAgyAuthFailureError,
  resolveActiveAgyTokenFile,
  writeSlottedAgyTokenAtomic,
  type AgyCredentialSlot,
} from './agy-credential-slot.ts';
import { AntigravityTokenError, parseAntigravityImportToken } from './agy-token-import.ts';
import type { ResolvedBinaryInfo } from './binary-resolver.ts';
import type { LastKnownAgyQuota } from './claude-relay-usage.ts';

export interface IsolatedAgyAuthPaths {
  readonly baseDir: string;
  readonly homeDir: string;
  readonly geminiDir: string;
  readonly tokenFilePath: string;
  readonly googleAccountsPath: string;
}

export interface AgyAccountAuthPaths {
  readonly accountDir: string;
  readonly geminiDir: string;
  readonly appDataDir: 'antigravity-cli';
  readonly tokenPath: string;
  readonly googleAccountsPath: string;
}

export interface AgyAccountAcpIsolation {
  readonly geminiDir: string;
  readonly appDataDir: 'antigravity-cli';
  readonly extraEnv: Record<string, string>;
}

export interface HostAgyCredentialCandidate {
  readonly source: 'gemini-file' | 'cc-switch';
  readonly rawToken: string;
  readonly email: string | null;
}

export interface HostAgyAccountCandidate {
  readonly token: StoredAntigravityToken;
  readonly rawToken: string;
  readonly email: string | null;
  readonly label: string | null;
  readonly source: 'cc-switch' | 'gemini-cli';
  readonly fingerprint: string;
}

export interface LegacyAgyHomeMigrationResult {
  readonly accountId: string;
  readonly email: string | null;
  readonly fingerprint: string;
  readonly label: string;
}

const SAFE_ACCOUNT_ID = /^[a-zA-Z0-9._-]+$/;

function assertSafeAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_ACCOUNT_ID.test(trimmed)) {
    throw new Error(`Invalid Antigravity accountId: ${accountId}`);
  }
  return trimmed;
}

export function resolveIsolatedAgyAuthPaths(stateDir: string, override?: AgyIdentityPaths): IsolatedAgyAuthPaths {
  const baseDir = path.join(path.resolve(stateDir), 'engines', 'antigravity');
  const homeDir = path.join(baseDir, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  return {
    baseDir,
    homeDir,
    geminiDir,
    tokenFilePath: override?.tokenFilePath ?? path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    googleAccountsPath: override?.googleAccountsPath ?? path.join(geminiDir, 'google_accounts.json'),
  };
}

export function resolveAccountAgyAuthPaths(stateDir: string, accountId: string): AgyAccountAuthPaths {
  const safeId = assertSafeAccountId(accountId);
  const accountDir = path.join(path.resolve(stateDir), 'engines', 'antigravity', 'accounts', safeId);
  const geminiDir = path.join(accountDir, '.gemini');
  return {
    accountDir,
    geminiDir,
    appDataDir: 'antigravity-cli',
    tokenPath: path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    googleAccountsPath: path.join(geminiDir, 'google_accounts.json'),
  };
}

export function computeAgyAccountFingerprint(email: string | null | undefined, refreshToken?: string): string {
  const cleanEmail = email?.trim().toLowerCase();
  if (cleanEmail) {
    return createHash('sha256').update(`antigravity-google:${cleanEmail}`).digest('hex').slice(0, 32);
  }
  const cleanRefresh = refreshToken?.trim();
  if (cleanRefresh) {
    return createHash('sha256').update(`antigravity-token:${cleanRefresh}`).digest('hex').slice(0, 32);
  }
  throw new Error('Cannot compute Antigravity account fingerprint without email or refreshToken.');
}

function ensureDir0700(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

export function ensureIsolatedAgyDirs(paths: IsolatedAgyAuthPaths): void {
  const dirs = [paths.baseDir, paths.homeDir, paths.geminiDir, path.dirname(paths.tokenFilePath), path.dirname(paths.googleAccountsPath)];
  for (const dir of dirs) ensureDir0700(dir);
}

export function writeIsolatedGoogleAccountEmail(googleAccountsPath: string, email: string | null | undefined): void {
  const trimmed = email?.trim();
  if (!trimmed) return;
  ensureDir0700(path.dirname(googleAccountsPath));
  const tmpPath = `${googleAccountsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ active: trimmed }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, googleAccountsPath);
}

export function writeAccountAgyTokenAtomic(
  paths: AgyAccountAuthPaths,
  token: StoredAntigravityToken,
  slot: AgyCredentialSlot = 'legacy',
): void {
  for (const dir of [paths.accountDir, paths.geminiDir, path.dirname(paths.tokenPath)]) {
    ensureDir0700(dir);
  }
  writeSlottedAgyTokenAtomic(path.dirname(paths.tokenPath), `${JSON.stringify(token, null, 2)}\n`, slot);
  if (token.id_token_email?.trim()) {
    writeIsolatedGoogleAccountEmail(paths.googleAccountsPath, token.id_token_email);
  }
}

export function removeAccountAgyDir(stateDir: string, accountId: string): void {
  const safeId = assertSafeAccountId(accountId);
  const accountsRoot = path.resolve(stateDir, 'engines', 'antigravity', 'accounts');
  const targetDir = path.resolve(accountsRoot, safeId);
  if (!targetDir.startsWith(`${accountsRoot}${path.sep}`)) {
    throw new Error(`Refusing to remove directory outside accounts root: ${targetDir}`);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

export function buildIsolatedAgyExtraEnv(paths: IsolatedAgyAuthPaths): Record<string, string> {
  return { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HOME: paths.homeDir };
}

export function buildAgyAccountCliEnv(accountDir: string): Record<string, string> {
  return { HOME: accountDir, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}

export function buildAgyAccountAcpIsolation(paths: AgyAccountAuthPaths): AgyAccountAcpIsolation {
  return { geminiDir: paths.geminiDir, appDataDir: paths.appDataDir, extraEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } };
}

export function clearIsolatedAgyAuthFiles(paths: IsolatedAgyAuthPaths): void {
  clearAllAgyTokenFiles(path.dirname(paths.tokenFilePath));
  fs.rmSync(paths.tokenFilePath, { force: true });
  fs.rmSync(paths.googleAccountsPath, { force: true });
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function pickStr(...vals: unknown[]): string | null {
  for (const val of vals) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function readHostGoogleActiveEmail(geminiDir: string): string | null {
  const accObj = readJsonObjectSafe(path.join(geminiDir, 'google_accounts.json'));
  return pickStr(accObj?.active);
}

function readHostGeminiCandidate(hostHomeDir: string): HostAgyAccountCandidate | null {
  const geminiDir = path.join(hostHomeDir, '.gemini');
  const resolved = resolveActiveAgyTokenFile(path.join(geminiDir, 'antigravity-cli'));
  if (!resolved.exists) return null;
  try {
    const raw = fs.readFileSync(resolved.tokenPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = parseAntigravityImportToken(raw);
    const email =
      parsed.normalized.id_token_email?.trim() ||
      extractAgyTokenEmailCaseInsensitive(readJsonObjectSafe(resolved.tokenPath)) ||
      readHostGoogleActiveEmail(geminiDir);
    const token: StoredAntigravityToken = email && !parsed.normalized.id_token_email
      ? { ...parsed.normalized, id_token_email: email }
      : parsed.normalized;
    return {
      token,
      rawToken: raw,
      email,
      label: email,
      source: 'gemini-cli',
      fingerprint: computeAgyAccountFingerprint(email, token.token.refresh_token),
    };
  } catch {
    return null;
  }
}

export function readAllHostAgyCredentialsForImport(hostHomeDir = os.homedir()): HostAgyAccountCandidate[] {
  const fromGemini = readHostGeminiCandidate(hostHomeDir);
  return fromGemini ? [fromGemini] : [];
}

export function readHostAgyCredentialForImport(hostHomeDir: string): HostAgyCredentialCandidate {
  const fromGemini = readHostGeminiCandidate(hostHomeDir);
  if (fromGemini) return { source: 'gemini-file', rawToken: fromGemini.rawToken, email: fromGemini.email };
  throw new AntigravityTokenError(
    404,
    'ANTIGRAVITY_LOCAL_TOKEN_NOT_FOUND',
    dt('engines.agyLocalTokenNotFound'),
  );
}

export function migrateLegacyAgyHomeIfNeeded(stateDir: string): LegacyAgyHomeMigrationResult | null {
  const legacyPaths = resolveIsolatedAgyAuthPaths(stateDir);
  const resolved = resolveActiveAgyTokenFile(path.dirname(legacyPaths.tokenFilePath));
  if (!resolved.exists) return null;
  try {
    const raw = fs.readFileSync(resolved.tokenPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = parseAntigravityImportToken(raw);
    const email =
      parsed.normalized.id_token_email?.trim() ||
      extractAgyTokenEmailCaseInsensitive(readJsonObjectSafe(resolved.tokenPath)) ||
      readHostGoogleActiveEmail(legacyPaths.geminiDir);
    const token: StoredAntigravityToken = email && !parsed.normalized.id_token_email
      ? { ...parsed.normalized, id_token_email: email }
      : parsed.normalized;
    const fingerprint = computeAgyAccountFingerprint(email, token.token.refresh_token);
    const accountId = `agy-${fingerprint.slice(0, 12)}`;
    const accountPaths = resolveAccountAgyAuthPaths(stateDir, accountId);
    writeAccountAgyTokenAtomic(accountPaths, token, resolved.slot);
    return { accountId, email: email ?? null, fingerprint, label: email ?? 'Antigravity Account' };
  } catch {
    return null;
  }
}

function buildOptionalQuotaFields(input: { quotaStale?: boolean; quotaUpdatedAt?: string; quotaError?: string; error?: string }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input.quotaStale !== undefined) out.quotaStale = input.quotaStale;
  if (input.quotaError) out.quotaError = input.quotaError;
  if (input.quotaUpdatedAt) out.quotaUpdatedAt = input.quotaUpdatedAt;
  if (input.error) out.error = input.error;
  return out;
}

export function composeIsolatedAgyStatus(input: {
  bin: ResolvedBinaryInfo;
  version: string | null;
  identity: { email: string | null; subscriptionTier: string | null };
  disabledModelIds: readonly string[];
  fallbackQuota?: { email?: string | null; subscriptionTier?: string | null };
  loggedIn: boolean;
  identityUnconfirmed?: boolean;
  quotaGroups: readonly QuotaGroupStatus[];
  quotaStale?: boolean;
  quotaUpdatedAt?: string;
  quotaError?: string;
  error?: string;
}): EngineRuntimeStatus {
  const fallback = input.loggedIn ? input.fallbackQuota : undefined;
  return {
    engine: 'agy',
    binaryPath: input.bin.binaryPath,
    customPath: input.bin.customPath,
    isCustomPath: input.bin.isCustomPath,
    installed: input.bin.installed,
    version: input.version,
    loggedIn: input.loggedIn,
    ...(input.identityUnconfirmed ? { identityUnconfirmed: true } : {}),
    authSource: !input.loggedIn ? 'unauthenticated' : 'imported-token',
    email: input.identity.email ?? fallback?.email ?? null,
    subscriptionTier: input.identity.subscriptionTier ?? fallback?.subscriptionTier ?? null,
    quotaGroups: input.quotaGroups,
    disabledModelIds: [...input.disabledModelIds],
    ...buildOptionalQuotaFields(input),
    checkedAt: new Date().toISOString(),
  };
}

type AgyStatusProbeInput = {
  bin: ResolvedBinaryInfo;
  version: string | null;
  identity: { email: string | null; subscriptionTier: string | null };
  disabledModelIds: readonly string[];
  lastKnownQuota?: LastKnownAgyQuota;
  usageProbe: AgyUsageProbeResult;
};

function buildSuccessfulProbeResult(input: AgyStatusProbeInput, now: string): { status: EngineRuntimeStatus; nextLastKnownQuota?: LastKnownAgyQuota } {
  const base = { bin: input.bin, version: input.version, identity: input.identity, disabledModelIds: input.disabledModelIds };
  const nextQuota: LastKnownAgyQuota | undefined =
    input.usageProbe.quotaGroups.length > 0
      ? {
          quotaGroups: input.usageProbe.quotaGroups,
          email: input.identity.email,
          subscriptionTier: input.identity.subscriptionTier,
          binaryPath: input.bin.binaryPath,
          updatedAt: now,
        }
      : input.lastKnownQuota;
  return {
    nextLastKnownQuota: nextQuota,
    status: composeIsolatedAgyStatus({
      ...base, fallbackQuota: nextQuota, loggedIn: true, quotaGroups: input.usageProbe.quotaGroups, quotaStale: false, quotaUpdatedAt: now,
    }),
  };
}

export function resolveAgyStatusFromProbe(
  input: AgyStatusProbeInput,
): { status: EngineRuntimeStatus; nextLastKnownQuota?: LastKnownAgyQuota } {
  if (input.usageProbe.ok) {
    return buildSuccessfulProbeResult(input, new Date().toISOString());
  }
  const base = { bin: input.bin, version: input.version, identity: input.identity, disabledModelIds: input.disabledModelIds };
  const fallback = input.lastKnownQuota;
  if (fallback && fallback.quotaGroups.length > 0) {
    const loggedIn = Boolean(input.bin.installed && (input.identity.email || fallback.email || fallback.quotaGroups.length > 0));
    return {
      nextLastKnownQuota: fallback,
      status: composeIsolatedAgyStatus({
        ...base, fallbackQuota: fallback, loggedIn,
        identityUnconfirmed: loggedIn && !input.identity.email && !fallback.email,
        quotaGroups: fallback.quotaGroups, quotaStale: true, quotaUpdatedAt: fallback.updatedAt, quotaError: input.usageProbe.error,
      }),
    };
  }
  if (!isAgyAuthFailureError(input.usageProbe.error)) {
    return {
      nextLastKnownQuota: input.lastKnownQuota,
      status: composeIsolatedAgyStatus({
        ...base, loggedIn: true, identityUnconfirmed: !input.identity.email,
        quotaGroups: [], quotaStale: true, quotaError: input.usageProbe.error,
      }),
    };
  }
  return {
    nextLastKnownQuota: input.lastKnownQuota,
    status: composeIsolatedAgyStatus({ ...base, loggedIn: false, quotaGroups: [], error: input.usageProbe.error }),
  };
}

function sanitizeLastKnownQuota(bin: ResolvedBinaryInfo, lastKnownQuota?: LastKnownAgyQuota): LastKnownAgyQuota | undefined {
  if (!bin.installed || !bin.binaryPath) return undefined;
  if (lastKnownQuota?.binaryPath !== undefined && lastKnownQuota.binaryPath !== bin.binaryPath) return undefined;
  return lastKnownQuota;
}

function resolveAgyRuntimeSource(input: {
  stateDir: string;
  version: string | null;
  isolatedPaths: IsolatedAgyAuthPaths;
  useImportedTokenFile: boolean;
  selectedPoolAccount: AgyAccountMetadataRecord | null;
  cachedTier: string | null;
}, quota?: LastKnownAgyQuota) {
  const account = input.selectedPoolAccount;
  if (account) {
    return {
      identity: { email: account.email, subscriptionTier: account.subscriptionTier ?? input.cachedTier },
      extraEnv: buildAgyAccountCliEnv(resolveAccountAgyAuthPaths(input.stateDir, account.id).accountDir),
      cachedGroups: quota?.quotaGroups ?? account.quotaGroups,
      cachedAt: quota?.updatedAt ?? account.quotaUpdatedAt ?? undefined,
    };
  }
  const hasIsolatedToken =
    fs.existsSync(input.isolatedPaths.tokenFilePath) ||
    resolveActiveAgyTokenFile(path.dirname(input.isolatedPaths.tokenFilePath), undefined, input.version).exists;
  if (input.useImportedTokenFile && hasIsolatedToken) {
    return {
      identity: readAgyLocalIdentity({ useImportedTokenFile: true, cachedTier: input.cachedTier, paths: input.isolatedPaths, agyVersion: input.version }),
      extraEnv: buildIsolatedAgyExtraEnv(input.isolatedPaths),
      cachedGroups: quota?.quotaGroups ?? [],
      cachedAt: quota?.updatedAt,
    };
  }
  return null;
}

export async function buildAgyRuntimeStatus(input: {
  bin: ResolvedBinaryInfo;
  version: string | null;
  stateDir: string;
  isolatedPaths: IsolatedAgyAuthPaths;
  useImportedTokenFile: boolean;
  disabledModelIds: readonly string[];
  selectedPoolAccount: AgyAccountMetadataRecord | null;
  cachedTier: string | null;
  lastKnownQuota?: LastKnownAgyQuota;
  probeUsage: boolean;
  probeAgyUsageFn?: (binaryPath: string | null, extraEnv?: Record<string, string>) => Promise<AgyUsageProbeResult>;
}): Promise<{ status: EngineRuntimeStatus; nextLastKnownQuota?: LastKnownAgyQuota }> {
  let quota = sanitizeLastKnownQuota(input.bin, input.lastKnownQuota);
  const base = { bin: input.bin, version: input.version, disabledModelIds: input.disabledModelIds, fallbackQuota: quota };
  if (!input.bin.installed) {
    const error = input.bin.isCustomPath ? `Custom path not executable: ${input.bin.customPath}` : undefined;
    return { nextLastKnownQuota: quota, status: composeIsolatedAgyStatus({ ...base, identity: { email: null, subscriptionTier: null }, loggedIn: false, quotaGroups: [], error }) };
  }
  const source = resolveAgyRuntimeSource(input, quota);
  if (!source) {
    if (!input.useImportedTokenFile) quota = undefined;
    return { nextLastKnownQuota: quota, status: composeIsolatedAgyStatus({ ...base, identity: { email: null, subscriptionTier: null }, loggedIn: false, quotaGroups: [] }) };
  }
  if (!input.probeUsage) {
    return { nextLastKnownQuota: quota, status: composeIsolatedAgyStatus({ ...base, identity: source.identity, loggedIn: true, quotaGroups: source.cachedGroups, quotaUpdatedAt: source.cachedAt }) };
  }
  const usageProbe = await (input.probeAgyUsageFn ? input.probeAgyUsageFn(input.bin.binaryPath, source.extraEnv) : probeAgyUsage(input.bin.binaryPath, source.extraEnv));
  return resolveAgyStatusFromProbe({ bin: input.bin, version: input.version, identity: source.identity, disabledModelIds: input.disabledModelIds, lastKnownQuota: quota, usageProbe });
}
