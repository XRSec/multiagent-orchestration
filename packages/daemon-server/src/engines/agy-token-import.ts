/**
 * Purpose: Pure Antigravity OAuth token parser/auto-completer and transactional import with lossless rollback.
 * Context: Accepts full JSON or bare refresh_token, writes 0o600 atomically, and verifies via zero-turn ACP handshake.
 * Exports/Usage: Export parseAntigravityImportToken, importAntigravityTokenWithRollback, verifyAntigravityTokenViaAcp.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ParsedAntigravityImportToken, StoredAntigravityToken } from '../contracts.ts';

const MAX_TOKEN_BYTES = 32 * 1024;
const PRINTABLE_ASCII_NO_SPACE = /^[\x21-\x7e]+$/;
const DEFAULT_EXPIRY = '1970-01-01T00:00:00Z';

export class AntigravityTokenError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AntigravityTokenError';
    this.status = status;
    this.code = code;
  }
}

export type VerifyAntigravityTokenFn = (input: {
  binaryPath: string;
  tokenFilePath: string;
  cwd: string;
  extraEnv?: Record<string, string>;
}) => Promise<{ subscriptionTier?: string | null }>;

export function maskSecretToken(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 5)}***${trimmed.slice(-4)}`;
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function assertValidRefreshToken(raw: string): string {
  const token = stripOuterQuotes(raw);
  if (!token || Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Refresh token must be non-empty and <= 32 KiB.');
  }
  if (!PRINTABLE_ASCII_NO_SPACE.test(token) || token.startsWith('{') || token.startsWith('[')) {
    throw new AntigravityTokenError(
      400,
      'ANTIGRAVITY_TOKEN_INVALID',
      'Refresh token must be printable ASCII without whitespace or malformed JSON.',
    );
  }
  if (token === 'null' || token === 'undefined') {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Refresh token value is invalid.');
  }
  return token;
}

function parseJsonTokenObject(trimmed: string): ParsedAntigravityImportToken {
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(trimmed);
  } catch {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Antigravity token JSON is malformed.');
  }
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Antigravity token JSON must be an object.');
  }
  const obj = rawObj as Record<string, unknown>;
  const nested =
    obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token)
      ? (obj.token as Record<string, unknown>)
      : undefined;
  const rawRefresh = nested ? nested.refresh_token : obj.refresh_token;
  if (typeof rawRefresh !== 'string') {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Antigravity token JSON is missing refresh_token.');
  }
  const refreshToken = assertValidRefreshToken(rawRefresh);
  const authMethod = typeof obj.auth_method === 'string' && obj.auth_method.trim() ? obj.auth_method.trim() : 'consumer';
  const accessToken = typeof (nested?.access_token ?? obj.access_token) === 'string'
    ? String(nested?.access_token ?? obj.access_token)
    : '';
  const tokenType = typeof (nested?.token_type ?? obj.token_type) === 'string' && String(nested?.token_type ?? obj.token_type).trim()
    ? String(nested?.token_type ?? obj.token_type).trim()
    : 'Bearer';
  const expiryRaw = nested?.expiry ?? obj.expiry;
  const expiry = typeof expiryRaw === 'string' && expiryRaw.trim() ? expiryRaw.trim() : DEFAULT_EXPIRY;
  const rawEmail = obj.id_token_email ?? obj.email ?? nested?.id_token_email ?? nested?.email;
  const email = typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim() : undefined;
  const wasAutoCompleted = !nested || typeof obj.auth_method !== 'string' || typeof nested.access_token !== 'string' || typeof nested.expiry !== 'string';
  const normalized: StoredAntigravityToken = {
    auth_method: authMethod,
    ...(email ? { id_token_email: email } : {}),
    token: { access_token: accessToken, token_type: tokenType, refresh_token: refreshToken, expiry },
  };
  return { normalized, wasAutoCompleted };
}

export function parseAntigravityImportToken(raw: string): ParsedAntigravityImportToken {
  if (typeof raw !== 'string') {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Token payload must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_TOKEN_BYTES) {
    throw new AntigravityTokenError(400, 'ANTIGRAVITY_TOKEN_INVALID', 'Token payload must be non-empty and <= 32 KiB.');
  }
  if (trimmed.startsWith('{')) return parseJsonTokenObject(trimmed);
  const refreshToken = assertValidRefreshToken(trimmed);
  return {
    wasAutoCompleted: true,
    normalized: {
      auth_method: 'consumer',
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: refreshToken,
        expiry: DEFAULT_EXPIRY,
      },
    },
  };
}

function writeTokenAtomic(tokenFilePath: string, token: StoredAntigravityToken): void {
  const dir = path.dirname(tokenFilePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${tokenFilePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(token, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, tokenFilePath);
}

function extractTierFromSessionNew(result: Record<string, unknown> | undefined): string | null {
  const meta = result?._meta as Record<string, unknown> | undefined;
  const agyMeta = meta?.antigravity as Record<string, unknown> | undefined;
  const tier = agyMeta?.tier as Record<string, unknown> | undefined;
  return typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim() : null;
}

export async function verifyAntigravityTokenViaAcp(input: {
  binaryPath: string;
  cwd: string;
  extraEnv?: Record<string, string>;
}): Promise<{ subscriptionTier?: string | null }> {
  const logFile = path.join(os.tmpdir(), `mbot-agy-verify-${process.pid}-${Date.now()}.log`);
  const args = ['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry', '--log-file', logFile];
  const child = spawn(input.binaryPath, args, {
    cwd: input.cwd,
    env: { ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', ...(input.extraEnv ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    return await runAcpHandshake(child, rl, input.cwd);
  } finally {
    rl.close();
    if (!child.killed) child.kill('SIGTERM');
    fs.rmSync(logFile, { force: true });
  }
}

function runAcpHandshake(
  child: ReturnType<typeof spawn>,
  rl: ReturnType<typeof createInterface>,
  cwd: string,
): Promise<{ subscriptionTier?: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('AGY ACP token verification timed out.')), 12_000);
    const finish = (fn: () => void) => { clearTimeout(timer); fn(); };
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer | string) => { stderrTail = (stderrTail + d.toString()).slice(-1024); });
    child.once('exit', (code) => {
      finish(() => reject(new Error(`AGY exited (${code ?? 'null'}) during verification: ${stderrTail}`)));
    });
    rl.on('line', (line) => {
      let msg: { id?: number; error?: { message?: string; code?: number }; result?: Record<string, unknown> };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      if (msg.error) {
        finish(() => reject(new Error(`AGY auth verification failed (${msg.error?.code ?? -32000}): ${msg.error?.message ?? 'Unauthorized'}`)));
        return;
      }
      if (msg.id === 1) {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })}\n`);
      } else if (msg.id === 2) {
        if (typeof msg.result?.sessionId !== 'string') {
          finish(() => reject(new Error('AGY session/new did not return a valid sessionId.')));
          return;
        }
        finish(() => resolve({ subscriptionTier: extractTierFromSessionNew(msg.result) }));
      }
    });
    child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
    );
  });
}

export async function importAntigravityTokenWithRollback(input: {
  rawToken: string;
  tokenFilePath: string;
  binaryPath: string | null;
  cwd: string;
  extraEnv?: Record<string, string>;
  skipLiveVerify?: boolean;
  verifyFn?: VerifyAntigravityTokenFn;
}): Promise<{
  parsed: ParsedAntigravityImportToken;
  subscriptionTier?: string | null;
}> {
  const parsed = parseAntigravityImportToken(input.rawToken);
  const hadPrevious = fs.existsSync(input.tokenFilePath);
  const previousContent = hadPrevious ? fs.readFileSync(input.tokenFilePath) : null;
  const previousMode = hadPrevious ? fs.statSync(input.tokenFilePath).mode & 0o777 : 0o600;

  writeTokenAtomic(input.tokenFilePath, parsed.normalized);
  try {
    if (input.skipLiveVerify) return { parsed };
    if (!input.binaryPath) {
      throw new AntigravityTokenError(400, 'ENGINE_BINARY_NOT_FOUND', 'Cannot verify Antigravity token: agy binary not found.');
    }
    const verify = input.verifyFn ?? ((args) => verifyAntigravityTokenViaAcp(args));
    const verified = await verify({
      binaryPath: input.binaryPath,
      tokenFilePath: input.tokenFilePath,
      cwd: input.cwd,
      extraEnv: input.extraEnv,
    });
    return { parsed, subscriptionTier: verified.subscriptionTier };
  } catch (error) {
    if (hadPrevious && previousContent !== null) {
      const dir = path.dirname(input.tokenFilePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(input.tokenFilePath, previousContent, { mode: previousMode });
      fs.chmodSync(input.tokenFilePath, previousMode);
    } else {
      fs.rmSync(input.tokenFilePath, { force: true });
    }
    if (error instanceof AntigravityTokenError) throw error;
    throw new AntigravityTokenError(
      400,
      'ANTIGRAVITY_TOKEN_VERIFICATION_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
}
