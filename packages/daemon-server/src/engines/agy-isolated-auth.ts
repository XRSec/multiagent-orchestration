/**
 * Purpose: MBot-isolated Antigravity credential storage, env injection, and explicit local host import helpers.
 * Context: Prevents silent reads/mutations on host ~/.gemini or ~/.cc-switch while supporting explicit one-click import.
 * Exports/Usage: Export resolveIsolatedAgyAuthPaths, ensureIsolatedAgyDirs, buildIsolatedAgyExtraEnv, readHostAgyCredentialForImport, etc.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-usage.ts, and ./agy-token-import.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EngineRuntimeStatus, QuotaGroupStatus } from '../contracts.ts';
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

export interface HostAgyCredentialCandidate {
  readonly source: 'gemini-file' | 'cc-switch';
  readonly rawToken: string;
  readonly email: string | null;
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

export function ensureIsolatedAgyDirs(paths: IsolatedAgyAuthPaths): void {
  const tokenDir = path.dirname(paths.tokenFilePath);
  const accountsDir = path.dirname(paths.googleAccountsPath);
  for (const dir of [paths.baseDir, paths.homeDir, paths.geminiDir, tokenDir, accountsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

export function buildIsolatedAgyExtraEnv(paths: IsolatedAgyAuthPaths): Record<string, string> {
  return {
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    HOME: paths.homeDir,
  };
}

export function writeIsolatedGoogleAccountEmail(googleAccountsPath: string, email: string | null | undefined): void {
  const trimmed = email?.trim();
  if (!trimmed) return;
  fs.mkdirSync(path.dirname(googleAccountsPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${googleAccountsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ active: trimmed }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, googleAccountsPath);
}

export function clearIsolatedAgyAuthFiles(paths: IsolatedAgyAuthPaths): void {
  fs.rmSync(paths.tokenFilePath, { force: true });
  fs.rmSync(paths.googleAccountsPath, { force: true });
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | undefined {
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

function readHostGoogleActiveEmail(hostHomeDir: string): string | null {
  const accObj = readJsonObjectSafe(path.join(hostHomeDir, '.gemini', 'google_accounts.json'));
  return typeof accObj?.active === 'string' && accObj.active.trim() ? accObj.active.trim() : null;
}

function readHostGeminiTokenCandidate(hostHomeDir: string): HostAgyCredentialCandidate | null {
  const tokenPath = path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(tokenPath)) return null;
  try {
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = parseAntigravityImportToken(raw);
    const email = parsed.normalized.id_token_email?.trim() || readHostGoogleActiveEmail(hostHomeDir);
    return { source: 'gemini-file', rawToken: raw, email };
  } catch {
    return null;
  }
}

function extractCcSwitchEntryToken(entry: Record<string, unknown>, fallbackEmail: string | null): HostAgyCredentialCandidate | null {
  const nested = entry.token && typeof entry.token === 'object' && !Array.isArray(entry.token)
    ? (entry.token as Record<string, unknown>)
    : undefined;
  const refreshRaw = typeof nested?.refresh_token === 'string' ? nested.refresh_token : entry.refresh_token;
  if (typeof refreshRaw !== 'string' || !refreshRaw.trim()) return null;
  const email =
    (typeof entry.email === 'string' && entry.email.trim()) ||
    (typeof entry.id_token_email === 'string' && entry.id_token_email.trim()) ||
    fallbackEmail;
  const payload = {
    auth_method: typeof entry.auth_method === 'string' && entry.auth_method.trim() ? entry.auth_method.trim() : 'consumer',
    ...(email ? { id_token_email: email } : {}),
    token: {
      access_token: typeof (nested?.access_token ?? entry.access_token) === 'string' ? String(nested?.access_token ?? entry.access_token) : '',
      token_type: typeof (nested?.token_type ?? entry.token_type) === 'string' && String(nested?.token_type ?? entry.token_type).trim()
        ? String(nested?.token_type ?? entry.token_type).trim()
        : 'Bearer',
      refresh_token: refreshRaw.trim(),
      expiry: typeof (nested?.expiry ?? entry.expiry) === 'string' && String(nested?.expiry ?? entry.expiry).trim()
        ? String(nested?.expiry ?? entry.expiry).trim()
        : '1970-01-01T00:00:00Z',
    },
  };
  const rawToken = JSON.stringify(payload);
  parseAntigravityImportToken(rawToken);
  return { source: 'cc-switch', rawToken, email: email ?? null };
}

function collectCcSwitchEntries(rawAccounts: unknown, currentId: string | undefined): Record<string, unknown>[] {
  if (Array.isArray(rawAccounts)) {
    const objs = rawAccounts.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && !Array.isArray(a)));
    const active = currentId ? objs.find((a) => a.id === currentId) : undefined;
    return active ? [active, ...objs.filter((a) => a !== active)] : objs;
  }
  if (rawAccounts && typeof rawAccounts === 'object') {
    const map = rawAccounts as Record<string, unknown>;
    const ordered: Record<string, unknown>[] = [];
    if (currentId && map[currentId] && typeof map[currentId] === 'object' && !Array.isArray(map[currentId])) {
      ordered.push(map[currentId] as Record<string, unknown>);
    }
    for (const [key, val] of Object.entries(map)) {
      if (key !== currentId && val && typeof val === 'object' && !Array.isArray(val)) {
        ordered.push(val as Record<string, unknown>);
      }
    }
    return ordered;
  }
  return [];
}

function readHostCcSwitchCandidate(hostHomeDir: string): HostAgyCredentialCandidate | null {
  const ccObj = readJsonObjectSafe(path.join(hostHomeDir, '.cc-switch', 'agy_accounts.json'));
  if (!ccObj) return null;
  const currentId = typeof ccObj.current_account_id === 'string' ? ccObj.current_account_id : undefined;
  const fallbackEmail = readHostGoogleActiveEmail(hostHomeDir);
  for (const entry of collectCcSwitchEntries(ccObj.accounts, currentId)) {
    try {
      const candidate = extractCcSwitchEntryToken(entry, fallbackEmail);
      if (candidate) return candidate;
    } catch {
      // Skip malformed entries and continue searching.
    }
  }
  return null;
}

export function readHostAgyCredentialForImport(hostHomeDir: string): HostAgyCredentialCandidate {
  const fromGemini = readHostGeminiTokenCandidate(hostHomeDir);
  if (fromGemini) return fromGemini;
  const fromCcSwitch = readHostCcSwitchCandidate(hostHomeDir);
  if (fromCcSwitch) return fromCcSwitch;
  throw new AntigravityTokenError(
    404,
    'ANTIGRAVITY_LOCAL_TOKEN_NOT_FOUND',
    '未在本机检测到可导入的 Antigravity 登录凭证（~/.gemini/antigravity-cli/antigravity-oauth-token 或 ~/.cc-switch/agy_accounts.json）。请使用粘贴 Refresh Token / OAuth JSON 导入。',
  );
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
    ...(input.quotaStale !== undefined ? { quotaStale: input.quotaStale } : {}),
    ...(input.quotaError ? { quotaError: input.quotaError } : {}),
    ...(input.quotaUpdatedAt ? { quotaUpdatedAt: input.quotaUpdatedAt } : {}),
    checkedAt: new Date().toISOString(),
    ...(input.error ? { error: input.error } : {}),
  };
}
