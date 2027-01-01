/**
 * Purpose: Headless Antigravity CLI 1.5.28 login (`--no-browser`, `--status`) and isolated `agy logout` coordinator.
 * Context: Uses strict `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and 0o700 isolated HOME directories to prevent host keyring leaks.
 * Exports/Usage: Export AgyHeadlessLoginCoordinator, checkAgyCliLoginStatus, runAgyCliLogout, and DI types from './agy-cli-login.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-pool.ts, ./agy-account-usage.ts, ./agy-token-import.ts.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgyHeadlessLoginCompleteResult, AgyHeadlessLoginStartResult, AntigravityAccountsSnapshot,
  AntigravityBrowserLoginStatus, AntigravityHeadlessLoginStatus,
} from '../contracts.ts';
import type { AgyAccountPool } from './agy-account-pool.ts';
import { buildAgyUsageSpawnEnv } from './agy-account-usage.ts';
import {
  agySupportsTopLevelLogin,
  clearAllAgyTokenFiles,
  extractAgyTokenEmailCaseInsensitive,
  extractAgyValidationUrl,
  parseAgySemver,
  resolveActiveAgyTokenFile,
} from './agy-credential-slot.ts';
import { AntigravityTokenError, parseAntigravityImportToken } from './agy-token-import.ts';

const DEFAULT_HEADLESS_TIMEOUT_MS = 300_000;
const STARTUP_URL_TIMEOUT_MS = 30_000;
const EXCHANGE_TIMEOUT_MS = 60_000;
const CLI_STATUS_TIMEOUT_MS = 10_000;
const CLI_LOGOUT_TIMEOUT_MS = 10_000;
const URL_SETTLE_DELAY_MS = 30;
const HTTPS_URL_RE = /(https:\/\/[^\s"'<>]+)/;

export type AgyHeadlessSpawnFn = (binaryPath: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
export type AgyCliLoginStatusFn = (binaryPath: string, extraEnv: Record<string, string>) => Promise<boolean>;
export type AgyCliLogoutFn = (options: { binaryPath: string | null; accountDir: string; tokenPath: string; googleAccountsPath: string }) => Promise<void>;

export interface AgyHeadlessLoginCoordinatorOptions {
  readonly workspaceRoot: string;
  readonly pool: AgyAccountPool;
  readonly getBinaryPath: () => string | null;
  readonly getVersion?: () => Promise<string | null> | string | null;
  readonly getBrowserLoginStatus?: () => AntigravityBrowserLoginStatus;
  readonly spawnFn?: AgyHeadlessSpawnFn;
  readonly checkStatusFn?: AgyCliLoginStatusFn;
  readonly runLogoutFn?: AgyCliLogoutFn;
}

interface ChildExitSummary { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly output: string; }

interface ActiveHeadlessSession {
  readonly sessionId: string;
  readonly child: ChildProcess;
  readonly tmpRoot: string;
  readonly binaryPath: string;
  readonly label?: string;
  readonly startedAt: string;
  readonly timeoutMs: number;
  authUrl: string | null;
  stage: 'starting' | 'awaiting-code' | 'exchanging' | 'verifying';
  settledByAbort: boolean;
  abortReason: string | null;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  readonly exitPromise: Promise<ChildExitSummary>;
}

function defaultSpawnFn(binaryPath: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  return spawn(binaryPath, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
}

function sanitizeCliError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/1\/\/[A-Za-z0-9_.-]+/g, '[redacted-token]').replace(/ya29\.[A-Za-z0-9_.-]+/g, '[redacted-token]').trim();
}

function formatHeadlessLoginFailure(prefix: string, rawOutput: string, fallback: string): string {
  const detail = sanitizeCliError(rawOutput) || fallback;
  const validationUrl = extractAgyValidationUrl(rawOutput);
  if (validationUrl && !detail.includes(validationUrl)) {
    return `${prefix}: ${detail} (validation_url: ${validationUrl})`;
  }
  return `${prefix}: ${detail}`;
}

function parseJsonObjectSafe(rawText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readGoogleAccountsEmail(geminiDir: string): string | null {
  const filePath = path.join(geminiDir, 'google_accounts.json');
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { active?: unknown };
    return typeof parsed.active === 'string' && parsed.active.trim() ? parsed.active.trim() : null;
  } catch { return null; }
}

function extractOAuthUrlFromBuffer(buffer: string): { url: string; terminated: boolean } | null {
  const match = HTTPS_URL_RE.exec(buffer);
  if (!match || !match[1]) return null;
  const endIdx = match.index + match[1].length;
  return { url: match[1].replace(/[.,;)\]]+$/, ''), terminated: endIdx < buffer.length && /\s/.test(buffer[endIdx]) };
}

function runStatusSpawn(binaryPath: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(binaryPath, [...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let settled = false;
    const finish = (code: number | null) => { if (settled) return; settled = true; clearTimeout(timer); resolve(code); };
    const timer = setTimeout(() => { if (!child.killed) child.kill('SIGTERM'); finish(null); }, timeoutMs);
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

export async function checkAgyCliLoginStatus(binaryPath: string, extraEnv: Record<string, string>): Promise<boolean> {
  const env = buildAgyUsageSpawnEnv({ ...extraEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
  return (await runStatusSpawn(binaryPath, ['login', '--status'], env, CLI_STATUS_TIMEOUT_MS)) === 0;
}

export async function runAgyCliLogout(options: {
  binaryPath: string | null; accountDir: string; tokenPath: string; googleAccountsPath: string;
}): Promise<void> {
  try {
    if (options.binaryPath) {
      const env = buildAgyUsageSpawnEnv({ HOME: path.resolve(options.accountDir), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
      await runStatusSpawn(options.binaryPath, ['logout'], env, CLI_LOGOUT_TIMEOUT_MS);
    }
  } finally {
    clearAllAgyTokenFiles(path.dirname(options.tokenPath));
    fs.rmSync(options.tokenPath, { force: true });
    fs.rmSync(options.googleAccountsPath, { force: true });
  }
}

export class AgyHeadlessLoginCoordinator {
  readonly #workspaceRoot: string;
  readonly #pool: AgyAccountPool;
  readonly #getBinaryPath: () => string | null;
  readonly #getVersion?: () => Promise<string | null> | string | null;
  readonly #getBrowserLoginStatus?: () => AntigravityBrowserLoginStatus;
  readonly #spawnFn: AgyHeadlessSpawnFn;
  readonly #checkStatusFn: AgyCliLoginStatusFn;
  readonly #runLogoutFn: AgyCliLogoutFn;
  #active: ActiveHeadlessSession | null = null;
  #lastError: string | null = null;

  constructor(options: AgyHeadlessLoginCoordinatorOptions) {
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#pool = options.pool;
    this.#getBinaryPath = options.getBinaryPath;
    this.#getVersion = options.getVersion;
    this.#getBrowserLoginStatus = options.getBrowserLoginStatus;
    this.#spawnFn = options.spawnFn ?? defaultSpawnFn;
    this.#checkStatusFn = options.checkStatusFn ?? checkAgyCliLoginStatus;
    this.#runLogoutFn = options.runLogoutFn ?? runAgyCliLogout;
  }

  getStatus(): AntigravityHeadlessLoginStatus {
    const active = this.#active;
    return {
      running: Boolean(active), sessionId: active?.sessionId ?? null, authUrl: active?.authUrl ?? null,
      startedAt: active?.startedAt ?? null, stage: active?.stage ?? null, lastError: this.#lastError,
    };
  }

  async logoutAccount(options: { binaryPath: string | null; accountDir: string; tokenPath: string; googleAccountsPath: string }): Promise<void> {
    await this.#runLogoutFn(options);
  }

  private buildSnapshot(): AntigravityAccountsSnapshot {
    return this.#pool.getSnapshot(this.#getBrowserLoginStatus?.(), undefined, this.getStatus());
  }

  private cleanupSession(session: ActiveHeadlessSession, lastError: string | null): void {
    if (session.timeoutHandle) { clearTimeout(session.timeoutHandle); session.timeoutHandle = null; }
    if (this.#active === session) this.#active = null;
    this.#lastError = lastError;
    if (!session.child.killed) session.child.kill('SIGTERM');
    fs.rmSync(session.tmpRoot, { recursive: true, force: true });
  }

  private armIdleTimeout(session: ActiveHeadlessSession): void {
    if (session.timeoutHandle) clearTimeout(session.timeoutHandle);
    session.timeoutHandle = setTimeout(() => {
      session.settledByAbort = true;
      session.abortReason = 'Antigravity headless login timed out waiting for code.';
      this.cleanupSession(session, session.abortReason);
    }, session.timeoutMs);
  }

  private captureAuthUrl(session: ActiveHeadlessSession, outputChunks: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err?: Error, url?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        if (settleTimer) clearTimeout(settleTimer);
        session.child.stdout?.off('data', inspectBuffer);
        session.child.stderr?.off('data', inspectBuffer);
        if (err) reject(err); else resolve(url!);
      };
      const inspectBuffer = () => {
        const extracted = extractOAuthUrlFromBuffer(outputChunks.join(''));
        if (!extracted) return;
        if (extracted.terminated) { finish(undefined, extracted.url); return; }
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => finish(undefined, extracted.url), URL_SETTLE_DELAY_MS);
      };
      const startupTimer = setTimeout(() => {
        finish(new AntigravityTokenError(504, 'AGY_HEADLESS_LOGIN_TIMEOUT', 'Timed out waiting for Antigravity OAuth URL.'));
      }, Math.min(session.timeoutMs, STARTUP_URL_TIMEOUT_MS));
      session.child.stdout?.on('data', inspectBuffer);
      session.child.stderr?.on('data', inspectBuffer);
      void session.exitPromise.then((exit) => {
        const message = formatHeadlessLoginFailure(
          'Antigravity headless login exited early',
          exit.output,
          `Exited (${String(exit.code ?? exit.signal ?? 'null')})`,
        );
        finish(new AntigravityTokenError(400, 'AGY_HEADLESS_LOGIN_FAILED', message));
      });
      inspectBuffer();
    });
  }

  private createSession(binaryPath: string, input?: { label?: string; timeoutMs?: number }) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-headless-'));
    fs.chmodSync(tmpRoot, 0o700);
    const child = this.#spawnFn(binaryPath, ['login', '--no-browser'], {
      cwd: this.#workspaceRoot,
      env: buildAgyUsageSpawnEnv({ HOME: tmpRoot, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
    });
    child.stdin?.on('error', () => {});
    const outputChunks: string[] = [];
    const exitPromise = new Promise<ChildExitSummary>((resolve) => {
      child.stdout?.on('data', (chunk: Buffer | string) => outputChunks.push(chunk.toString('utf8')));
      child.stderr?.on('data', (chunk: Buffer | string) => outputChunks.push(chunk.toString('utf8')));
      child.once('error', (err) => resolve({ code: null, signal: null, output: `${outputChunks.join('')}\n${err.message}` }));
      child.once('close', (code, signal) => resolve({ code, signal, output: outputChunks.join('') }));
    });
    const session: ActiveHeadlessSession = {
      sessionId: `headless_${randomUUID().slice(0, 12)}`, child, tmpRoot, binaryPath,
      label: input?.label?.trim() || undefined, startedAt: new Date().toISOString(),
      timeoutMs: input?.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS, authUrl: null,
      stage: 'starting', settledByAbort: false, abortReason: null, timeoutHandle: null, exitPromise,
    };
    return { session, outputChunks };
  }

  async startLogin(input?: { label?: string; timeoutMs?: number }): Promise<AgyHeadlessLoginStartResult> {
    if (this.#active) throw new AntigravityTokenError(409, 'AGY_HEADLESS_LOGIN_IN_PROGRESS', 'Antigravity headless login is already in progress.');
    const binaryPath = this.#getBinaryPath();
    if (!binaryPath) throw new AntigravityTokenError(400, 'ENGINE_BINARY_NOT_FOUND', 'Antigravity binary (agy) not found.');
    const version = this.#getVersion ? await this.#getVersion() : null;
    if (parseAgySemver(version) && !agySupportsTopLevelLogin(version)) {
      throw new AntigravityTokenError(400, 'AGY_HEADLESS_LOGIN_UNSUPPORTED_VERSION', `Antigravity CLI ${version} does not support top-level "agy login --no-browser"; upgrade to >= 1.5.28.`);
    }
    const { session, outputChunks } = this.createSession(binaryPath, input);
    this.#active = session;
    this.#lastError = null;
    try {
      const authUrl = await this.captureAuthUrl(session, outputChunks);
      if (this.#active !== session || session.settledByAbort) {
        throw new AntigravityTokenError(499, 'AGY_LOGIN_CANCELLED', session.abortReason ?? 'Headless login cancelled.');
      }
      session.authUrl = authUrl;
      session.stage = 'awaiting-code';
      this.armIdleTimeout(session);
      return { sessionId: session.sessionId, authUrl, status: this.getStatus(), snapshot: this.buildSnapshot() };
    } catch (err) {
      const msg = sanitizeCliError(err);
      this.cleanupSession(session, msg);
      if (err instanceof AntigravityTokenError) throw err;
      throw new AntigravityTokenError(400, 'AGY_HEADLESS_LOGIN_FAILED', msg);
    }
  }

  private validateSubmitRequest(input: { sessionId?: string; code: string }): { session: ActiveHeadlessSession; code: string } {
    const session = this.#active;
    if (!session || session.stage !== 'awaiting-code') {
      throw new AntigravityTokenError(409, 'AGY_HEADLESS_LOGIN_NOT_ACTIVE', 'No active headless Antigravity login is awaiting a code.');
    }
    if (input.sessionId && input.sessionId.trim() !== session.sessionId) {
      throw new AntigravityTokenError(409, 'AGY_HEADLESS_SESSION_MISMATCH', 'Headless login sessionId does not match the active session.');
    }
    const code = input.code.trim();
    if (!code) throw new AntigravityTokenError(400, 'AGY_HEADLESS_CODE_REQUIRED', 'Authorization code is required.');
    return { session, code };
  }

  private async awaitCodeExchange(session: ActiveHeadlessSession, code: string): Promise<void> {
    if (!session.child.stdin || session.child.stdin.destroyed) {
      throw new AntigravityTokenError(500, 'AGY_HEADLESS_STDIN_CLOSED', 'Headless login process stdin is closed.');
    }
    if (session.timeoutHandle) clearTimeout(session.timeoutHandle);
    const exchangeTimer = setTimeout(() => {
      session.settledByAbort = true;
      session.abortReason = 'Timed out exchanging Antigravity authorization code.';
      if (!session.child.killed) session.child.kill('SIGTERM');
    }, Math.min(session.timeoutMs, EXCHANGE_TIMEOUT_MS));
    try {
      session.child.stdin.write(`${code}\n`);
      const exit = await session.exitPromise;
      if (session.settledByAbort) throw new AntigravityTokenError(504, 'AGY_HEADLESS_LOGIN_TIMEOUT', session.abortReason ?? 'Headless login aborted.');
      if (exit.code !== 0) {
        const message = formatHeadlessLoginFailure(
          'Antigravity headless login failed',
          exit.output,
          `exit code ${String(exit.code ?? exit.signal ?? 'null')}`,
        );
        throw new AntigravityTokenError(400, 'AGY_HEADLESS_LOGIN_FAILED', message);
      }
    } finally { clearTimeout(exchangeTimer); }
  }

  async submitCode(input: { sessionId?: string; code: string }): Promise<AgyHeadlessLoginCompleteResult> {
    const { session, code } = this.validateSubmitRequest(input);
    session.stage = 'exchanging';
    try {
      await this.awaitCodeExchange(session, code);
      session.stage = 'verifying';
      const geminiDir = path.join(session.tmpRoot, '.gemini');
      const resolved = resolveActiveAgyTokenFile(path.join(geminiDir, 'antigravity-cli'));
      if (!resolved.exists || !fs.lstatSync(resolved.tokenPath).isFile()) {
        throw new AntigravityTokenError(500, 'AGY_ISOLATION_TOKEN_MISSING', 'Headless login completed without writing an isolated regular token file.');
      }
      const statusOk = await this.#checkStatusFn(session.binaryPath, { HOME: session.tmpRoot, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
      if (!statusOk) throw new AntigravityTokenError(400, 'AGY_HEADLESS_STATUS_FAILED', 'Antigravity CLI login --status reported unauthenticated after code exchange.');
      const rawText = fs.readFileSync(resolved.tokenPath, 'utf8');
      const parsed = parseAntigravityImportToken(rawText);
      const email =
        parsed.normalized.id_token_email?.trim() ||
        extractAgyTokenEmailCaseInsensitive(parseJsonObjectSafe(rawText)) ||
        readGoogleAccountsEmail(geminiDir) ||
        null;
      const upserted = this.#pool.upsertImportedAccount(
        { token: parsed.normalized, emailOverride: email, label: session.label },
        { slot: resolved.slot },
      );
      this.cleanupSession(session, null);
      return { account: upserted.account, action: upserted.action, snapshot: this.buildSnapshot() };
    } catch (err) {
      const lastError = sanitizeCliError(err);
      this.cleanupSession(session, lastError);
      if (err instanceof AntigravityTokenError) throw err;
      throw new AntigravityTokenError(400, 'AGY_HEADLESS_LOGIN_FAILED', lastError);
    }
  }

  cancelLogin(): { cancelled: boolean; snapshot: AntigravityAccountsSnapshot } {
    const session = this.#active;
    if (!session) return { cancelled: false, snapshot: this.buildSnapshot() };
    session.settledByAbort = true;
    session.abortReason = 'Headless login cancelled.';
    this.cleanupSession(session, session.abortReason);
    return { cancelled: true, snapshot: this.buildSnapshot() };
  }
}
