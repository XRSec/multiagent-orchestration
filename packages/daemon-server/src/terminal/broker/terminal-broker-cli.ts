/**
 * Purpose: Standalone detached CLI entrypoint for the terminal-worker broker daemon.
 * Context: Runs independently from daemon-server so daemon hot restarts and upgrades never kill active PTYs.
 * Exports/Usage: Run `node packages/daemon-server/src/terminal/broker/terminal-broker-cli.ts --state-dir .mbot`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:path, node:url, ./terminal-broker-server.ts.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TerminalBrokerServer } from './terminal-broker-server.ts';

interface TerminalBrokerCliArgs {
  readonly stateDir: string;
}

function parseCliArgs(argv: readonly string[]): TerminalBrokerCliArgs {
  let stateDir = path.join(process.cwd(), '.mbot');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--state-dir' && argv[i + 1]) {
      stateDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { stateDir };
}

function createShutdownHandler(server: TerminalBrokerServer): () => void {
  let shuttingDown = false;
  return (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(1), 5_000);
    forceTimer.unref();
    void server.shutdown({ killSessions: true }).then(
      () => {
        clearTimeout(forceTimer);
        process.exit(0);
      },
      (err: unknown) => {
        clearTimeout(forceTimer);
        process.stderr.write(`terminal-broker shutdown error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
}

export async function runTerminalBrokerCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv);
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  const server = new TerminalBrokerServer({
    stateDir: args.stateDir,
    onStopped: () => resolveStopped?.(),
  });

  const ignoreSighup = () => {};
  const shutdown = createShutdownHandler(server);
  process.on('SIGHUP', ignoreSighup);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  try {
    await server.start();
    await stoppedPromise;
  } finally {
    process.off('SIGHUP', ignoreSighup);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runTerminalBrokerCli().catch((err) => {
    process.stderr.write(`terminal-broker fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
