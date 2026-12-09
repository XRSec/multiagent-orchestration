/**
 * Purpose: Standalone detached CLI entrypoint for SessionRunnerBroker.
 * Context: Runs independently from daemon-server so API hot restarts never kill active agy/claude child processes.
 * Exports/Usage: Run `node packages/agent-bridge/src/broker/cli.ts --state-dir .mbot`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../index.ts, and ./broker-server.ts.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPartnerBridgeRuntime } from '../index.ts';
import { SessionRunnerBrokerServer } from './broker-server.ts';

interface BrokerCliArgs {
  stateDir: string;
  agyCommand?: string;
  claudeCommand?: string;
}

function parseCliArgs(argv: readonly string[]): BrokerCliArgs {
  let stateDir = path.join(process.cwd(), '.mbot');
  let agyCommand = process.env.MBOT_AGY_COMMAND;
  let claudeCommand = process.env.MBOT_CLAUDE_COMMAND;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--state-dir' && next) {
      stateDir = path.resolve(next);
      i += 1;
    } else if (arg === '--agy-command' && next) {
      agyCommand = next;
      i += 1;
    } else if (arg === '--claude-command' && next) {
      claudeCommand = next;
      i += 1;
    }
  }
  return { stateDir, agyCommand, claudeCommand };
}

function createBrokerShutdownHandler(server: SessionRunnerBrokerServer): () => void {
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
        process.stderr.write(`mbot-broker shutdown error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
}

export async function runBrokerCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv);
  const runtime = createPartnerBridgeRuntime({
    agyCommand: args.agyCommand,
    claudeCommand: args.claudeCommand,
  });

  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  const server = new SessionRunnerBrokerServer({
    stateDir: args.stateDir,
    adapters: {
      agy: runtime.agyAdapter,
      'claude-code': runtime.claudeCodeAdapter,
    },
    onStopped: () => resolveStopped?.(),
  });

  const ignoreSighup = () => {};
  const shutdown = createBrokerShutdownHandler(server);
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
  runBrokerCli().catch((err) => {
    process.stderr.write(`mbot-broker fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
