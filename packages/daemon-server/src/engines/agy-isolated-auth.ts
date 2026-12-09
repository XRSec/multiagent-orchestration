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
import type { EngineRuntimeStatus, QuotaGroupStatus, StoredAntigravityToken } from '../contracts.ts';
import type { AgyIdentityPaths } from './agy-account-usage.ts';
import { AntigravityTokenError, parseAntigravityImportToken } from './agy-token-import.ts';
import type { ResolvedBinaryInfo } from './binary-resolver.ts';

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

export function writeAccountAgyTokenAtomic(paths: AgyAccountAuthPaths, token: StoredAntigravityToken): void {
  for (const dir of [paths.accountDir, paths.geminiDir, path.dirname(paths.tokenPath)]) {
    ensureDir0700(dir);
  }
  const tmpPath = `${paths.tokenPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(token, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, paths.tokenPath);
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
  return { HOME: accountDir, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
}

export function buildAgyAccountAcpIsolation(paths: AgyAccountAuthPaths): AgyAccountAcpIsolation {
  return { geminiDir: paths.geminiDir, appDataDir: paths.appDataDir, extraEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } };
}

export function clearIsolatedAgyAuthFiles(paths: IsolatedAgyAuthPaths): void {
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
  const tokenPath = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(tokenPath)) return null;
  try {
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = parseAntigravityImportToken(raw);
    const email = parsed.normalized.id_token_email?.trim() || readHostGoogleActiveEmail(geminiDir);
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
    '未在本机检测到可导入的 Antigravity 登录凭证（~/.gemini/antigravity-cli/antigravity-oauth-token）。请使用浏览器登录或粘贴 Refresh Token / OAuth JSON 导入。',
  );
}

export function migrateLegacyAgyHomeIfNeeded(stateDir: string): LegacyAgyHomeMigrationResult | null {
  const legacyPaths = resolveIsolatedAgyAuthPaths(stateDir);
  if (!fs.existsSync(legacyPaths.tokenFilePath)) return null;
  try {
    const raw = fs.readFileSync(legacyPaths.tokenFilePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = parseAntigravityImportToken(raw);
    const email = parsed.normalized.id_token_email?.trim() || readHostGoogleActiveEmail(legacyPaths.geminiDir);
    const token: StoredAntigravityToken = email && !parsed.normalized.id_token_email
      ? { ...parsed.normalized, id_token_email: email }
      : parsed.normalized;
    const fingerprint = computeAgyAccountFingerprint(email, token.token.refresh_token);
    const accountId = `agy-${fingerprint.slice(0, 12)}`;
    const accountPaths = resolveAccountAgyAuthPaths(stateDir, accountId);
    writeAccountAgyTokenAtomic(accountPaths, token);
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
    authSource: !input.loggedIn ? 'unauthenticated' : 'imported-token',
    email: input.identity.email ?? fallback?.email ?? null,
    subscriptionTier: input.identity.subscriptionTier ?? fallback?.subscriptionTier ?? null,
    quotaGroups: input.quotaGroups,
    disabledModelIds: [...input.disabledModelIds],
    ...buildOptionalQuotaFields(input),
    checkedAt: new Date().toISOString(),
  };
}
