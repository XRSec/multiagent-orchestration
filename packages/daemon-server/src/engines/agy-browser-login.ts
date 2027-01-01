/**
 * Purpose: Native ACP browser OAuth login coordinator for Antigravity with 3-step isolation guard.
 * Context: Executes pre-probe -> sentinel + authenticate(oauth-personal) -> lstat + post-probe before registering account.
 * Exports/Usage: Export AgyBrowserLoginCoordinator, parseEmailFromAgyAuthLog, AgyLoginProbeFn, AgyLoginAuthFn.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-pool.ts, ./agy-token-import.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type {
  AgyBrowserLoginResult,
  AgyCancelBrowserLoginResult,
  AntigravityBrowserLoginStatus,
} from '../contracts.ts';
import type { AgyAccountPool } from './agy-account-pool.ts';
import { buildAgyUsageSpawnEnv } from './agy-account-usage.ts';
import {
  extractAgyTokenEmailCaseInsensitive,
  extractAgyValidationUrl,
  resolveActiveAgyTokenFile,
  type AgyCredentialSlot,
} from './agy-credential-slot.ts';
import { AntigravityTokenError, parseAntigravityImportToken } from './agy-token-import.ts';

const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
const PROBE_TIMEOUT_MS = 12_000;

export type AgyLoginProbeFn = (input: {
  binaryPath: string;
  geminiDir: string;
  cwd: string;
  signal?: AbortSignal;
}) => Promise<{ authenticated: boolean; error?: string }>;

export type AgyLoginAuthFn = (input: {
  binaryPath: string;
  geminiDir: string;
  logFilePath: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{ email?: string | null; subscriptionTier?: string | null }>;

export function parseEmailFromAgyAuthLog(logContent: string): string | null {
  if (!logContent) return null;
  const patterns = [
    /OAuth:\s*authenticated successfully as\s+([^\s"'<>]+@[^\s"'<>]+)/gi,
    /applyAuthResult:[^\n]*email=([^\s,"'<>]+@[^\s,"'<>]+)/gi,
  ];
  let matched: string | null = null;
  for (const re of patterns) {
    let m: RegExpExecArray | null = re.exec(logContent);
    while (m) {
      if (m[1]?.trim()) matched = m[1].trim();
      m = re.exec(logContent);
    }
  }
  return matched;
}

function readGoogleAccountsEmail(geminiDir: string): string | null {
  const filePath = path.join(geminiDir, 'google_accounts.json');
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { active?: unknown };
    return typeof parsed.active === 'string' && parsed.active.trim() ? parsed.active.trim() : null;
  } catch {
    return null;
  }
}

function readLogEmailSafe(logFilePath: string): string | null {
  if (!fs.existsSync(logFilePath)) return null;
  try {
    return parseEmailFromAgyAuthLog(fs.readFileSync(logFilePath, 'utf8'));
  } catch {
    return null;
  }
}

function sendRpc(child: ReturnType<typeof spawn>, id: number, method: string, params: unknown): void {
  if (!child.stdin || child.stdin.destroyed) return;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
}

function runDefaultAcpProbe(input: { binaryPath: string; geminiDir: string; cwd: string; signal?: AbortSignal }): Promise<{ authenticated: boolean; error?: string }> {
  const args = ['--settings', '{"useG1Credits":false}', 'acp', '--gemini-dir', input.geminiDir, '--app-data-dir', 'antigravity-cli', '--disable-telemetry'];
  const child = spawn(input.binaryPath, args, { cwd: input.cwd, env: buildAgyUsageSpawnEnv({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }), stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { authenticated: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      rl.close();
      if (!child.killed) child.kill('SIGTERM');
      resolve(res);
    };
    const onAbort = () => finish({ authenticated: false, error: 'Probe aborted' });
    input.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish({ authenticated: false, error: 'Probe timeout' }), PROBE_TIMEOUT_MS);
    child.once('exit', (code) => finish({ authenticated: false, error: `Exited ${String(code ?? 'null')}` }));
    rl.on('line', (line) => {
      let msg: { id?: number; error?: { message?: string }; result?: unknown };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      if (msg.error) { finish({ authenticated: false, error: msg.error.message }); return; }
      if (msg.id === 1) sendRpc(child, 2, 'session/list', {});
      else if (msg.id === 2) finish({ authenticated: true });
    });
    sendRpc(child, 1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

function buildBrowserAuthArgs(geminiDir: string, logFilePath: string): string[] {
  return [
    '--settings', '{"useG1Credits":false}', 'acp',
    '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli',
    '--disable-telemetry', '--log-file', logFilePath,
  ];
}

function appendValidationUrl(message: string, extraOutput: string): string {
  const validationUrl = extractAgyValidationUrl(`${message}\n${extraOutput}`);
  if (validationUrl && !message.includes(validationUrl)) {
    return `${message} (validation_url: ${validationUrl})`;
  }
  return message;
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

function runDefaultAcpBrowserAuth(input: {
  binaryPath: string;
  geminiDir: string;
  logFilePath: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ email?: string | null; subscriptionTier?: string | null }> {
  const child = spawn(input.binaryPath, buildBrowserAuthArgs(input.geminiDir, input.logFilePath), {
    cwd: input.cwd,
    env: buildAgyUsageSpawnEnv({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer | string) => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048); });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, out?: { email?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      rl.close();
      if (!child.killed) child.kill('SIGTERM');
      if (err) reject(err);
      else resolve(out ?? {});
    };
    const onAbort = () => finish(new AntigravityTokenError(499, 'AGY_LOGIN_CANCELLED', 'Browser login cancelled.'));
    if (input.signal.aborted) { onAbort(); return; }
    input.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new AntigravityTokenError(504, 'AGY_LOGIN_TIMEOUT', 'Antigravity browser login timed out.')), input.timeoutMs);
    child.once('exit', (code) => finish(new Error(appendValidationUrl(`AGY exited (${String(code ?? 'null')}) during browser login.`, stderrTail))));
    rl.on('line', (line) => {
      let msg: { id?: number; error?: { message?: string }; result?: Record<string, unknown> };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      if (msg.error) { finish(new Error(appendValidationUrl(msg.error.message ?? 'OAuth authentication failed.', stderrTail))); return; }
      if (msg.id === 1) sendRpc(child, 2, 'authenticate', { methodId: 'oauth-personal' });
      else if (msg.id === 2) finish(undefined, { email: typeof msg.result?.email === 'string' ? msg.result.email.trim() : null });
    });
    sendRpc(child, 1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

function sanitizeLoginError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/1\/\/[A-Za-z0-9_.-]+/g, '[redacted-token]').replace(/ya29\.[A-Za-z0-9_.-]+/g, '[redacted-token]');
}

export class AgyBrowserLoginCoordinator {
  readonly #workspaceRoot: string;
  readonly #pool: AgyAccountPool;
  readonly #getBinaryPath: () => string | null;
  readonly #runProbe: AgyLoginProbeFn;
  readonly #runAuth: AgyLoginAuthFn;
  #running = false;
  #startedAt: string | null = null;
  #stage: string | null = null;
  #lastError: string | null = null;
  #abortController: AbortController | null = null;
  #activeTmpRoot: string | null = null;

  constructor(options: {
    workspaceRoot: string;
    pool: AgyAccountPool;
    getBinaryPath: () => string | null;
    runProbe?: AgyLoginProbeFn;
    runAuthSession?: AgyLoginAuthFn;
  }) {
    this.#workspaceRoot = path.resolve(options.workspaceRoot);
    this.#pool = options.pool;
    this.#getBinaryPath = options.getBinaryPath;
    this.#runProbe = options.runProbe ?? runDefaultAcpProbe;
    this.#runAuth = options.runAuthSession ?? runDefaultAcpBrowserAuth;
  }

  getStatus(): AntigravityBrowserLoginStatus {
    return { running: this.#running, startedAt: this.#startedAt, stage: this.#stage, lastError: this.#lastError };
  }

  cancelLogin(): AgyCancelBrowserLoginResult {
    if (!this.#running) {
      return { cancelled: false, snapshot: this.#pool.getSnapshot(this.getStatus()) };
    }
    this.#abortController?.abort();
    if (this.#activeTmpRoot) {
      fs.rmSync(this.#activeTmpRoot, { recursive: true, force: true });
      this.#activeTmpRoot = null;
    }
    this.#running = false;
    this.#stage = null;
    this.#abortController = null;
    this.#lastError = 'Browser login cancelled.';
    return { cancelled: true, snapshot: this.#pool.getSnapshot(this.getStatus()) };
  }

  async startLogin(input?: { label?: string; timeoutMs?: number }): Promise<AgyBrowserLoginResult> {
    if (this.#running) {
      throw new AntigravityTokenError(409, 'AGY_LOGIN_IN_PROGRESS', 'Antigravity browser login is already in progress.');
    }
    const binaryPath = this.#getBinaryPath();
    if (!binaryPath) {
      throw new AntigravityTokenError(400, 'ENGINE_BINARY_NOT_FOUND', 'Antigravity binary (agy) not found.');
    }
    const ac = new AbortController();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-login-'));
    fs.chmodSync(tmpRoot, 0o700);
    this.#running = true;
    this.#startedAt = new Date().toISOString();
    this.#stage = 'pre-probe';
    this.#lastError = null;
    this.#abortController = ac;
    this.#activeTmpRoot = tmpRoot;

    try {
      const timeoutMs = input?.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
      return await this.executeThreeStepLogin({ binaryPath, tmpRoot, label: input?.label, timeoutMs, ac });
    } catch (err) {
      this.#lastError = sanitizeLoginError(err);
      if (err instanceof AntigravityTokenError) throw err;
      throw new AntigravityTokenError(400, 'AGY_BROWSER_LOGIN_FAILED', this.#lastError);
    } finally {
      if (this.#abortController === ac) {
        this.#running = false;
        this.#stage = null;
        this.#abortController = null;
        this.#activeTmpRoot = null;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  private async executeThreeStepLogin(ctx: {
    binaryPath: string;
    tmpRoot: string;
    label?: string;
    timeoutMs: number;
    ac: AbortController;
  }): Promise<AgyBrowserLoginResult> {
    const preGeminiDir = path.join(ctx.tmpRoot, 'pre-probe', '.gemini');
    fs.mkdirSync(preGeminiDir, { recursive: true, mode: 0o700 });
    const preProbe = await this.#runProbe({ binaryPath: ctx.binaryPath, geminiDir: preGeminiDir, cwd: this.#workspaceRoot, signal: ctx.ac.signal });
    if (preProbe.authenticated) {
      throw new AntigravityTokenError(500, 'AGY_ISOLATION_KEYRING_LEAK', 'Isolation pre-probe succeeded on an empty directory; aborting to protect host keyring.');
    }

    this.#stage = 'browser-oauth';
    const stagingGeminiDir = path.join(ctx.tmpRoot, 'staging', '.gemini');
    fs.mkdirSync(stagingGeminiDir, { recursive: true, mode: 0o700 });
    const sentinelPath = path.join(stagingGeminiDir, 'mbot-isolation-unverified');
    fs.writeFileSync(sentinelPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
    const logFilePath = path.join(ctx.tmpRoot, 'oauth-login.log');
    const authRes = await this.#runAuth({
      binaryPath: ctx.binaryPath, geminiDir: stagingGeminiDir, logFilePath, cwd: this.#workspaceRoot, timeoutMs: ctx.timeoutMs, signal: ctx.ac.signal,
    });

    this.#stage = 'post-verify';
    const resolved = resolveActiveAgyTokenFile(path.join(stagingGeminiDir, 'antigravity-cli'));
    if (!resolved.exists || !fs.lstatSync(resolved.tokenPath).isFile()) {
      throw new AntigravityTokenError(500, 'AGY_ISOLATION_TOKEN_MISSING', 'Browser OAuth completed without writing an isolated regular token file.');
    }
    const postGeminiDir = path.join(ctx.tmpRoot, 'post-probe', '.gemini');
    fs.mkdirSync(postGeminiDir, { recursive: true, mode: 0o700 });
    const postProbe = await this.#runProbe({ binaryPath: ctx.binaryPath, geminiDir: postGeminiDir, cwd: this.#workspaceRoot, signal: ctx.ac.signal });
    if (postProbe.authenticated) {
      throw new AntigravityTokenError(500, 'AGY_ISOLATION_KEYRING_LEAK', 'Isolation post-probe detected OS keyring contamination; aborting import.');
    }
    fs.rmSync(sentinelPath, { force: true });
    return this.registerStagedToken({
      stagingTokenPath: resolved.tokenPath,
      slot: resolved.slot,
      stagingGeminiDir,
      logFilePath,
      authRes,
      label: ctx.label,
    });
  }

  private registerStagedToken(input: {
    stagingTokenPath: string;
    slot: AgyCredentialSlot;
    stagingGeminiDir: string;
    logFilePath: string;
    authRes: { email?: string | null; subscriptionTier?: string | null };
    label?: string;
  }): AgyBrowserLoginResult {
    const rawText = fs.readFileSync(input.stagingTokenPath, 'utf8');
    const parsed = parseAntigravityImportToken(rawText);
    const email =
      input.authRes.email?.trim() ||
      readLogEmailSafe(input.logFilePath) ||
      parsed.normalized.id_token_email?.trim() ||
      extractAgyTokenEmailCaseInsensitive(parseJsonObjectSafe(rawText)) ||
      readGoogleAccountsEmail(input.stagingGeminiDir) ||
      null;
    const upserted = this.#pool.upsertImportedAccount(
      {
        token: parsed.normalized,
        emailOverride: email,
        label: input.label,
        subscriptionTier: input.authRes.subscriptionTier ?? null,
      },
      { slot: input.slot },
    );
    this.#running = false;
    this.#stage = null;
    return { account: upserted.account, action: upserted.action, snapshot: this.#pool.getSnapshot(this.getStatus()) };
  }
}
