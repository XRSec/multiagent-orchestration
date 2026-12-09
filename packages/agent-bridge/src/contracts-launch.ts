/**
 * Purpose: Real harness process launch command capture, shell-quoting, and secret-redacting env helpers.
 * Context: Provides HarnessLaunchCommand contract and pure formatters shared across adapters, broker, daemon, and UI.
 * Exports/Usage: Export HarnessLaunchCommand, formatShellCommand, redactEnvForLaunch, and buildHarnessLaunchCommand.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax compatible).
 */

export interface HarnessLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly displayCommand: string;
  readonly cwd: string;
  readonly pid?: number;
  readonly envKeys?: readonly string[];
  readonly capturedAt: string;
}

export interface BuildHarnessLaunchCommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly pid?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly capturedAt?: string;
}

const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SECRET_ENV_KEY_RE = /(KEY|TOKEN|SECRET|AUTH|PASS|COOKIE|CREDENTIAL|SIGNATURE|PRIVATE)/i;
const SAFE_ENV_VALUE_ALLOWLIST = new Set([
  'ANTHROPIC_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'OPENAI_BASE_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'CLAUDE_CONFIG_DIR',
  'NODE_ENV',
  'MBOT_WORKSPACE',
  'MBOT_STATE_DIR',
]);
const SECRET_VALUE_RE =
  /(^bearer\s+|\bsk-[a-z0-9_-]{8,}|\bgh[pousr]_[a-z0-9]{10,}|\bxox[bpas]-[a-z0-9-]+|\beyJ[A-Za-z0-9_-]{10,}\.|[\r\n])/i;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s?#]+)@/gi;
const URL_SENSITIVE_QUERY_RE =
  /[?&][^=&#]*(?:key|token|secret|auth|pass|cookie|credential|signature|private)[^=&#]*=/i;

function quoteShellToken(token: string): string {
  if (token.length > 0 && SAFE_SHELL_TOKEN_RE.test(token)) {
    return token;
  }
  return `'${token.replace(/'/g, "'\\''")}'`;
}

export function formatShellCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteShellToken).join(' ');
}

function sanitizeSafeEnvValue(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || SECRET_VALUE_RE.test(trimmed)) {
    return undefined;
  }
  const stripped = trimmed.replace(URL_USERINFO_RE, '$1');
  if (URL_SENSITIVE_QUERY_RE.test(stripped) || SECRET_VALUE_RE.test(stripped)) {
    return undefined;
  }
  return stripped;
}

export function redactEnvForLaunch(
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  if (!env) return [];
  const entries: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_ENV_KEY_RE.test(key) || !SAFE_ENV_VALUE_ALLOWLIST.has(key)) {
      entries.push(key);
      continue;
    }
    const sanitized = sanitizeSafeEnvValue(value);
    entries.push(sanitized !== undefined ? `${key}=${sanitized}` : key);
  }
  return entries.sort();
}

export function buildHarnessLaunchCommand(
  input: BuildHarnessLaunchCommandInput,
): HarnessLaunchCommand {
  const args = [...input.args];
  const envKeys = input.env ? redactEnvForLaunch(input.env) : undefined;
  return {
    command: input.command,
    args,
    displayCommand: formatShellCommand(input.command, args),
    cwd: input.cwd,
    ...(typeof input.pid === 'number' && Number.isFinite(input.pid) ? { pid: input.pid } : {}),
    ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}
