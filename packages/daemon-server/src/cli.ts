/**
 * Purpose: Standalone non-interactive CLI runner for @multiagent/daemon-server.
 * Context: Launches the persistent MBot daemon HTTP/SSE server and detaches cleanly on SIGINT/SIGTERM without killing broker sessions.
 * Exports/Usage: Run `npm run start:daemon` (stable, no watch) or `npm run dev:daemon` (watch reload) from workspace root.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./index.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMbotDaemon } from './index.ts';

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

export function parseCliArgs(argv: readonly string[]): CliConfig {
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
  const workspaceRoot = path.resolve(values.get('--workspace') ?? process.cwd());
  const stateDir = path.resolve(values.get('--state-dir') ?? path.join(workspaceRoot, '.mbot'));
  const partnersRootDir = path.resolve(values.get('--partners-dir') ?? path.join(workspaceRoot, 'partners'));
  const rawDb = values.get('--db');
  const dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb ?? path.join(stateDir, 'daemon.sqlite'));
  const host = values.get('--host') ?? process.env.MBOT_DAEMON_HOST ?? '127.0.0.1';
  const port = parsePort(values.get('--port') ?? process.env.MBOT_DAEMON_PORT ?? '4310');
  return { help, host, port, workspaceRoot, stateDir, partnersRootDir, dbPath, killSessions };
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
  const daemon = createMbotDaemon({
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    partnersRootDir: config.partnersRootDir,
    webUiDistDir,
    keepDaemonAlive: true,
    brokerMode: 'auto',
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
