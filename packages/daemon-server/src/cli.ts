/**
 * Purpose: Standalone non-interactive CLI runner for @multiagent/daemon-server.
 * Context: Launches the persistent MBot daemon HTTP/SSE server and detaches cleanly on SIGINT/SIGTERM without killing broker sessions.
 * Exports/Usage: Run `npm run start:daemon` (stable, no watch) or `npm run dev:daemon` (watch reload) from workspace root.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./index.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMbotDaemon, type MbotDaemon } from './index.ts';
import { resolveDefaultMbotStateDir } from './state-dir.ts';

interface CliConfig {
  help: boolean;
  host: string;
  port: number;
  workspaceRoot: string;
  stateDir: string;
  partnersRootDir: string;
  dbPath: string;
  killSessions: boolean;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALID_VALUE_FLAGS = new Set(['--host', '--port', '--db', '--workspace', '--state-dir', '--partners-dir']);

function printHelp(): void {
  process.stdout.write(
    'Usage: node src/cli.ts [--host <host>] [--port <0-65535>] [--db <path|:memory:>] [--workspace <dir>] [--state-dir <dir>] [--partners-dir <dir>] [--kill-sessions] [--help|-h]\n',
  );
}

function readArgValue(argv: readonly string[], index: number, flag: string, inline?: string): { value: string; nextIndex: number } {
  if (inline !== undefined) {
    if (inline.length === 0) throw new CliUsageError(`Missing value for ${flag}.`);
    return { value: inline, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) throw new CliUsageError(`Missing value for ${flag}.`);
  return { value: next, nextIndex: index + 1 };
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new CliUsageError(`Invalid --port value: ${raw}`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new CliUsageError(`Port out of range (0-65535): ${raw}`);
  return port;
}

function extractValidDiskPort(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  return raw >= 1024 && raw <= 65_535 ? raw : undefined;
}

function extractValidDiskHost(raw: unknown): string | undefined {
  return raw === '0.0.0.0' || raw === '127.0.0.1' ? raw : undefined;
}

function readRemoteAccessDiskConfig(stateDir: string): { listenPort?: number; bindHost?: string } {
  const filePath = path.join(stateDir, 'settings.json');
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { remoteAccess?: Record<string, unknown> };
    const remote = parsed?.remoteAccess;
    if (!remote || typeof remote !== 'object') return {};
    const listenPort = extractValidDiskPort(remote.listenPort);
    const bindHost = extractValidDiskHost(remote.bindHost);
    return {
      ...(listenPort !== undefined ? { listenPort } : {}),
      ...(bindHost !== undefined ? { bindHost } : {}),
    };
  } catch {
    return {};
  }
}

function upsertCliFlag(argv: readonly string[], flag: string, value: string): string[] {
  const next: string[] = [];
  let replaced = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flag) {
      next.push(flag, value);
      replaced = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (token.startsWith(`${flag}=`)) {
      next.push(`${flag}=${value}`);
      replaced = true;
      continue;
    }
    next.push(token);
  }
  if (!replaced) next.push(flag, value);
  return next;
}

export function applyLatestRemoteSettingsToArgv(rawArgv: readonly string[], stateDir: string): string[] {
  const latest = readRemoteAccessDiskConfig(stateDir);
  let next = [...rawArgv];
  if (latest.listenPort !== undefined) next = upsertCliFlag(next, '--port', String(latest.listenPort));
  if (latest.bindHost !== undefined) next = upsertCliFlag(next, '--host', latest.bindHost);
  return next;
}

interface ScannedCliTokens {
  readonly values: Map<string, string>;
  readonly help: boolean;
  readonly killSessions: boolean;
}

function scanCliTokens(argv: readonly string[]): ScannedCliTokens {
  const values = new Map<string, string>();
  let help = false;
  let killSessions = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') { help = true; continue; }
    if (token === '--kill-sessions') { killSessions = true; continue; }
    const eqIdx = token.indexOf('=');
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    if (!VALID_VALUE_FLAGS.has(flag)) throw new CliUsageError(`Unknown argument: ${token}`);
    const read = readArgValue(argv, i, flag, eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined);
    values.set(flag, read.value);
    i = read.nextIndex;
  }
  return { values, help, killSessions };
}

function resolveCliHostAndPort(
  values: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>,
  stateDir: string,
): { host: string; port: number } {
  const diskRemote = readRemoteAccessDiskConfig(stateDir);
  const host = values.get('--host') ?? env.MBOT_DAEMON_HOST ?? diskRemote.bindHost ?? '127.0.0.1';
  const fallbackPort = diskRemote.listenPort !== undefined ? String(diskRemote.listenPort) : '4310';
  const port = parsePort(values.get('--port') ?? env.MBOT_DAEMON_PORT ?? fallbackPort);
  return { host, port };
}

export function parseCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): CliConfig {
  const { values, help, killSessions } = scanCliTokens(argv);
  const workspaceRoot = path.resolve(values.get('--workspace') ?? process.cwd());
  const stateDir = path.resolve(values.get('--state-dir') ?? resolveDefaultMbotStateDir({ env }));
  const partnersRootDir = path.resolve(values.get('--partners-dir') ?? path.join(workspaceRoot, 'partners'));
  const rawDb = values.get('--db');
  const dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb ?? path.join(stateDir, 'daemon.sqlite'));
  const { host, port } = resolveCliHostAndPort(values, env, stateDir);
  return { help, host, port, workspaceRoot, stateDir, partnersRootDir, dbPath, killSessions };
}

export interface DaemonRespawnSpec {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
}

export function buildDaemonRespawnSpec(
  rawArgv: readonly string[],
  options?: { execPath?: string; execArgv?: readonly string[]; scriptPath?: string; cwd?: string },
): DaemonRespawnSpec {
  const command = options?.execPath ?? process.execPath;
  const execArgv = options?.execArgv ?? process.execArgv;
  const scriptPath = options?.scriptPath ?? fileURLToPath(import.meta.url);
  return {
    command,
    args: [...execArgv, scriptPath, ...rawArgv],
    cwd: options?.cwd ?? process.cwd(),
  };
}

const DEFAULT_RELOAD_STOP_TIMEOUT_MS = 3_000;

async function stopDaemonWithTimeout(daemon: MbotDaemon, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      daemon.stop({ killSessions: false }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createCliDaemonReloadHandler(
  daemonOrGetter: MbotDaemon | (() => MbotDaemon),
  rawArgv: readonly string[],
  deps?: { spawnFn?: typeof spawn; exitFn?: (code: number) => void; cwd?: string; stateDir?: string; stopTimeoutMs?: number },
): () => Promise<void> {
  let reloading = false;
  return async () => {
    if (reloading) return;
    reloading = true;
    const daemon = typeof daemonOrGetter === 'function' ? daemonOrGetter() : daemonOrGetter;
    await stopDaemonWithTimeout(daemon, deps?.stopTimeoutMs ?? DEFAULT_RELOAD_STOP_TIMEOUT_MS);
    const resolvedStateDir = deps?.stateDir ?? (() => { try { return parseCliArgs(rawArgv).stateDir; } catch { return ''; } })();
    const updatedArgv = resolvedStateDir ? applyLatestRemoteSettingsToArgv(rawArgv, resolvedStateDir) : [...rawArgv];
    const spec = buildDaemonRespawnSpec(updatedArgv, { cwd: deps?.cwd });
    const nextEnv = { ...process.env };
    const latestRemote = resolvedStateDir ? readRemoteAccessDiskConfig(resolvedStateDir) : {};
    if (latestRemote.listenPort !== undefined) nextEnv.MBOT_DAEMON_PORT = String(latestRemote.listenPort);
    if (latestRemote.bindHost !== undefined) nextEnv.MBOT_DAEMON_HOST = latestRemote.bindHost;
    const child = (deps?.spawnFn ?? spawn)(spec.command, spec.args, {
      cwd: spec.cwd,
      env: nextEnv,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    (deps?.exitFn ?? ((code) => process.exit(code)))(0);
  };
}

async function runCli(argv: readonly string[]): Promise<void> {
  const config = parseCliArgs(argv);
  if (config.help) {
    printHelp();
    return;
  }
  fs.mkdirSync(config.stateDir, { recursive: true });
  if (config.dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  }
  const workspaceWebUiDist = path.resolve(config.workspaceRoot, 'packages/web-ui/dist');
  const packageWebUiDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web-ui/dist');
  const webUiDistDir = fs.existsSync(workspaceWebUiDist) ? workspaceWebUiDist : packageWebUiDist;
  let daemon!: MbotDaemon;
  daemon = createMbotDaemon({
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    partnersRootDir: config.partnersRootDir,
    webUiDistDir,
    keepDaemonAlive: true,
    brokerMode: 'auto',
    onRestartDaemon: createCliDaemonReloadHandler(() => daemon, argv),
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 5_000);
    forceTimer.unref();
    void daemon.stop({ killSessions: config.killSessions }).then(
      () => { clearTimeout(forceTimer); process.exit(0); },
      (err: unknown) => {
        clearTimeout(forceTimer);
        process.stderr.write(`Shutdown error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const address = await daemon.start();
  process.stdout.write(`${JSON.stringify({ ok: true, ...address })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(err instanceof CliUsageError ? 2 : 1);
  });
}
