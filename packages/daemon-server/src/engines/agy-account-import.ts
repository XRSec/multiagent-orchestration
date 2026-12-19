/**
 * Purpose: Batch token/JSON and local host (~/.gemini) importer for Antigravity multi-account pool.
 * Context: Splits multi-token inputs, writes isolated 0o600 credentials with rollback, and verifies via --gemini-dir ACP.
 * Exports/Usage: Export splitRawAntigravityTokenBatch, importAntigravityTokenBatch, importLocalAntigravityAccounts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-pool.ts, ./agy-isolated-auth.ts, ./agy-token-import.ts.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type {
  AgyAccountMetadataRecord, AntigravityBrowserLoginStatus, ImportAgyAccountItemResult,
  ImportAgyBatchResult, StoredAntigravityToken,
} from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import { resolveSyncedAgyPlanAndWeights } from './agy-account-allocation.ts';
import type { AgyAccountPool } from './agy-account-pool.ts';
import {
  buildAgyAccountAcpIsolation, computeAgyAccountFingerprint, readAllHostAgyCredentialsForImport,
  removeAccountAgyDir, resolveAccountAgyAuthPaths, writeAccountAgyTokenAtomic, writeIsolatedGoogleAccountEmail,
} from './agy-isolated-auth.ts';
import { AntigravityTokenError, parseAntigravityImportToken, type VerifyAntigravityTokenFn } from './agy-token-import.ts';

export const AGY_ACP_VERIFY_TIMEOUT_MS = 30_000;

export function splitRawAntigravityTokenBatch(rawInput: string): string[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((i) => (typeof i === 'string' ? i.trim() : i && typeof i === 'object' ? JSON.stringify(i) : '')).filter(Boolean);
      }
    } catch { /* Fall through to line splitting. */ }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return [trimmed];
    } catch { /* Multi-line JSON objects fall through to line splitting. */ }
  }
  return trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('#'));
}

function extractTierFromResult(result: Record<string, unknown> | undefined): string | null {
  const tier = ((result?._meta as Record<string, unknown> | undefined)?.antigravity as Record<string, unknown> | undefined)?.tier as { name?: unknown; id?: unknown } | undefined;
  if (typeof tier?.name === 'string' && tier.name.trim()) return tier.name.trim();
  return typeof tier?.id === 'string' && tier.id.trim() ? tier.id.trim() : null;
}

export async function verifyAccountAgyTokenViaAcp(input: {
  binaryPath: string;
  geminiDir: string;
  cwd: string;
  extraEnv?: Record<string, string>;
}): Promise<{ subscriptionTier?: string | null }> {
  const logFile = path.join(os.tmpdir(), `mbot-agy-acct-verify-${process.pid}-${Date.now()}.log`);
  const args = ['--settings', '{"useG1Credits":false}', 'acp', '--gemini-dir', input.geminiDir, '--app-data-dir', 'antigravity-cli', '--disable-telemetry', '--log-file', logFile];
  const child = spawn(input.binaryPath, args, { cwd: input.cwd, env: { ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', ...(input.extraEnv ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try { return await runZeroTurnVerifyHandshake(child, rl, input.cwd); }
  finally { rl.close(); if (!child.killed) child.kill('SIGTERM'); fs.rmSync(logFile, { force: true }); }
}

function runZeroTurnVerifyHandshake(child: ReturnType<typeof spawn>, rl: ReturnType<typeof createInterface>, cwd: string): Promise<{ subscriptionTier?: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('AGY ACP token verification timed out.')), AGY_ACP_VERIFY_TIMEOUT_MS);
    const finish = (fn: () => void) => { clearTimeout(timer); fn(); };
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer | string) => { stderrTail = (stderrTail + d.toString()).slice(-1024); });
    child.once('exit', (code) => finish(() => reject(new Error(`AGY exited (${code ?? 'null'}) during verification: ${stderrTail}`))));
    rl.on('line', (line) => {
      let msg: { id?: number; error?: { message?: string; code?: number }; result?: Record<string, unknown> };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      if (msg.error) { finish(() => reject(new Error(`AGY auth verification failed (${msg.error?.code ?? -32000}): ${msg.error?.message ?? 'Unauthorized'}`))); return; }
      if (msg.id === 1) child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })}\n`);
      else if (msg.id === 2) {
        if (typeof msg.result?.sessionId !== 'string') finish(() => reject(new Error('AGY session/new did not return a valid sessionId.')));
        else finish(() => resolve({ subscriptionTier: extractTierFromResult(msg.result) }));
      }
    });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
  });
}

function readPersistedTokenEmail(tokenPath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8')) as { id_token_email?: unknown; email?: unknown };
    const raw = parsed.id_token_email ?? parsed.email;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function extractInlineJsonLabel(rawItem: string): string | undefined {
  if (!rawItem.trim().startsWith('{')) return undefined;
  try {
    const obj = JSON.parse(rawItem) as { label?: unknown; name?: unknown };
    const raw = obj.label ?? obj.name;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeImportError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/1\/\/[A-Za-z0-9_.-]+/g, '[redacted-token]').replace(/ya29\.[A-Za-z0-9_.-]+/g, '[redacted-token]');
}

interface SnapshotBackup { readonly existed: boolean; readonly tokenBytes: Buffer | null; readonly accountsBytes: Buffer | null; }

function captureBackup(tokenPath: string, googleAccountsPath: string): SnapshotBackup {
  return {
    existed: fs.existsSync(tokenPath),
    tokenBytes: fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath) : null,
    accountsBytes: fs.existsSync(googleAccountsPath) ? fs.readFileSync(googleAccountsPath) : null,
  };
}

function restoreBackup(stateDir: string, accountId: string, tokenPath: string, googleAccountsPath: string, backup: SnapshotBackup, isNew: boolean): void {
  if (backup.existed && backup.tokenBytes !== null) {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, backup.tokenBytes, { mode: 0o600 });
    fs.chmodSync(tokenPath, 0o600);
    if (backup.accountsBytes !== null) { fs.writeFileSync(googleAccountsPath, backup.accountsBytes, { mode: 0o600 }); fs.chmodSync(googleAccountsPath, 0o600); }
    return;
  }
  if (isNew) { removeAccountAgyDir(stateDir, accountId); return; }
  fs.rmSync(tokenPath, { force: true });
}

async function importSingleCandidate(
  pool: AgyAccountPool,
  candidate: { token: StoredAntigravityToken; email: string | null; label?: string | null; source: string },
  opts: { binaryPath: string | null; cwd: string; skipVerify?: boolean; verifyFn?: VerifyAntigravityTokenFn },
): Promise<ImportAgyAccountItemResult> {
  const fingerprint = computeAgyAccountFingerprint(candidate.email, candidate.token.token.refresh_token);
  const existing = pool.findByFingerprint(fingerprint);
  const accountId = existing?.id ?? `agy-${randomUUID().slice(0, 8)}`;
  const paths = resolveAccountAgyAuthPaths(pool.stateDir, accountId);
  const backup = captureBackup(paths.tokenPath, paths.googleAccountsPath);
  const isolation = buildAgyAccountAcpIsolation(paths);
  writeAccountAgyTokenAtomic(paths, candidate.token);
  try {
    let subscriptionTier: string | null = null;
    if (!opts.skipVerify) {
      if (!opts.binaryPath) throw new AntigravityTokenError(400, 'ENGINE_BINARY_NOT_FOUND', 'Cannot verify Antigravity token: agy binary not found.');
      const verified = opts.verifyFn
        ? await opts.verifyFn({ binaryPath: opts.binaryPath, tokenFilePath: paths.tokenPath, cwd: opts.cwd, extraEnv: isolation.extraEnv })
        : await verifyAccountAgyTokenViaAcp({ binaryPath: opts.binaryPath, geminiDir: paths.geminiDir, cwd: opts.cwd, extraEnv: isolation.extraEnv });
      subscriptionTier = verified.subscriptionTier ?? null;
    }
    const diskEmail = readPersistedTokenEmail(paths.tokenPath);
    const resolvedEmail = candidate.email?.trim() || diskEmail || null;
    if (resolvedEmail) writeIsolatedGoogleAccountEmail(paths.googleAccountsPath, resolvedEmail);
    const upserted = pool.upsertImportedAccount({ token: candidate.token, emailOverride: resolvedEmail, label: candidate.label, subscriptionTier, accountId }, { skipWrite: true });
    return { ok: true, account: upserted.account, action: upserted.action, email: upserted.account.email, source: candidate.source };
  } catch (err) {
    restoreBackup(pool.stateDir, accountId, paths.tokenPath, paths.googleAccountsPath, backup, !existing);
    return { ok: false, email: candidate.email, source: candidate.source, error: sanitizeImportError(err) };
  }
}

function summarizeBatchResults(pool: AgyAccountPool, results: readonly ImportAgyAccountItemResult[], browserLogin?: AntigravityBrowserLoginStatus): ImportAgyBatchResult {
  const createdCount = results.filter((r) => r.ok && r.action === 'created').length;
  const updatedCount = results.filter((r) => r.ok && r.action === 'updated').length;
  const failedCount = results.filter((r) => !r.ok).length;
  return { importedCount: createdCount + updatedCount, createdCount, updatedCount, failedCount, results, snapshot: pool.getSnapshot(browserLogin) };
}

export async function importAntigravityTokenBatch(
  pool: AgyAccountPool,
  options: { rawTokens: string; label?: string; binaryPath: string | null; cwd: string; skipVerify?: boolean; verifyFn?: VerifyAntigravityTokenFn; browserLogin?: AntigravityBrowserLoginStatus },
): Promise<ImportAgyBatchResult> {
  const items = splitRawAntigravityTokenBatch(options.rawTokens);
  if (items.length === 0) throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'No Antigravity tokens provided.');
  const results: ImportAgyAccountItemResult[] = [];
  for (const rawItem of items) {
    let parsedToken: StoredAntigravityToken;
    try { parsedToken = parseAntigravityImportToken(rawItem).normalized; }
    catch (err) { results.push({ ok: false, email: null, source: 'token', error: sanitizeImportError(err) }); continue; }
    const email = parsedToken.id_token_email?.trim() || null;
    const itemLabel = (items.length === 1 ? options.label?.trim() : undefined) || extractInlineJsonLabel(rawItem);
    results.push(await importSingleCandidate(pool, { token: parsedToken, email, label: itemLabel, source: 'token' }, options));
  }
  return summarizeBatchResults(pool, results, options.browserLogin);
}

export async function importLocalAntigravityAccounts(
  pool: AgyAccountPool,
  options: { hostHomeDir?: string; binaryPath: string | null; cwd: string; skipVerify?: boolean; verifyFn?: VerifyAntigravityTokenFn; browserLogin?: AntigravityBrowserLoginStatus },
): Promise<ImportAgyBatchResult> {
  const candidates = readAllHostAgyCredentialsForImport(options.hostHomeDir);
  if (candidates.length === 0) {
    throw new AntigravityTokenError(404, 'ANTIGRAVITY_LOCAL_TOKEN_NOT_FOUND', dt('engines.agyLocalTokenNotFound'));
  }
  const results: ImportAgyAccountItemResult[] = [];
  for (const c of candidates) {
    results.push(await importSingleCandidate(pool, { token: c.token, email: c.email, label: c.label, source: c.source }, options));
  }
  return summarizeBatchResults(pool, results, options.browserLogin);
}

const PLACEHOLDER_LABEL_RE = /^Account [0-9a-f]{4}$/i;

export function isPlaceholderAgyLabel(label: string): boolean {
  return PLACEHOLDER_LABEL_RE.test(label);
}

function resolveUpsertedLabel(
  inputLabel: string | null | undefined,
  existingLabelRaw: string | undefined,
  id: string,
  email: string | null,
): string {
  const trimmedInput = inputLabel?.trim();
  if (trimmedInput) return trimmedInput;
  const existingLabel = existingLabelRaw?.trim() ?? '';
  const isStalePlaceholder = Boolean(email && isPlaceholderAgyLabel(existingLabel));
  if (existingLabel && !isStalePlaceholder) return existingLabel;
  return email || `Account ${id.slice(-4)}`;
}

function resolveUpsertedStateFields(
  existing: AgyAccountMetadataRecord | null,
  now: string,
): Pick<
  AgyAccountMetadataRecord,
  'paused' | 'weight' | 'concurrencyLimit' | 'quotaGroups' | 'quotaUpdatedAt' | 'createdAt'
> {
  return {
    paused: existing?.paused ?? false,
    weight: existing?.weight ?? 1,
    concurrencyLimit: existing?.concurrencyLimit ?? null,
    quotaGroups: existing?.quotaGroups ?? [],
    quotaUpdatedAt: existing?.quotaUpdatedAt ?? null,
    createdAt: existing?.createdAt ?? now,
  };
}

export function buildUpsertedAccountRecord(
  input: { label?: string | null; subscriptionTier?: string | null },
  existing: AgyAccountMetadataRecord | null,
  id: string,
  email: string | null,
  fingerprint: string,
): AgyAccountMetadataRecord {
  const now = new Date().toISOString();
  const synced = resolveSyncedAgyPlanAndWeights(existing, input.subscriptionTier);
  return {
    id,
    label: resolveUpsertedLabel(input.label, existing?.label, id, email),
    email: email ?? existing?.email ?? null,
    fingerprint,
    subscriptionTier: synced.subscriptionTier,
    plan: synced.plan,
    ...(synced.modelWeights ? { modelWeights: synced.modelWeights } : {}),
    ...resolveUpsertedStateFields(existing, now),
    verificationRequired: false,
    verificationUrl: null,
    cooldownUntil: null,
    lastError: null,
    updatedAt: now,
  };
}
