/**
 * Purpose: Top-level barrel and daemon bootstrap factory for @multiagent/daemon-server.
 * Context: Exposes persistence, orchestration, scheduler, imports, and loopback HTTP/SSE subsystems plus createMbotDaemon.
 * Exports/Usage: Import { createMbotDaemon, MbotDaemonService, ... } from '@multiagent/daemon-server'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge.
 */
export * from './contracts.ts';
export * from './contracts-terminal.ts';
export * from './db/index.ts';
export * from './terminal/pty-manager.ts';
export * from './terminal/shell-resolver.ts';
export * from './terminal/output-coalescer.ts';
export * from './engines/index.ts';
export * from './imports/index.ts';
export * from './orchestrator/index.ts';
export * from './scheduler/index.ts';
export * from './settings/settings-store.ts';
export * from './state-dir.ts';
export * from './usage/index.ts';
export * from './http/index.ts';

import path from 'node:path';
import type { DaemonStopOptions } from './contracts.ts';
import {
  createDaemonHttpServer,
  type DaemonHttpServer,
  type DaemonHttpServerAddress,
} from './http/index.ts';
import {
  MbotDaemonService,
  type MbotDaemonServiceOptions,
} from './orchestrator/index.ts';

export interface MbotDaemonOptions extends MbotDaemonServiceOptions {
  host?: string;
  port?: number;
  sseKeepaliveMs?: number;
  webUiDistDir?: string | false;
  onRestartDaemon?: () => Promise<void> | void;
}

export interface MbotDaemon {
  readonly service: MbotDaemonService;
  readonly httpServer: DaemonHttpServer;
  start(): Promise<DaemonHttpServerAddress>;
  stop(options?: DaemonStopOptions): Promise<void>;
}

interface DaemonRuntimeEnvState {
  managedDaemonPortEnv: boolean;
}

async function startMbotDaemonLifecycle(
  service: MbotDaemonService,
  httpServer: DaemonHttpServer,
  options: MbotDaemonOptions,
  envState: DaemonRuntimeEnvState,
): Promise<DaemonHttpServerAddress> {
  await service.reloadPartners();
  await service.seedBundledGroups();
  service.seedMemoryCurationRoutines();
  const addr = await httpServer.start();
  if (!process.env.MBOT_DAEMON_PORT && addr.port > 0) {
    process.env.MBOT_DAEMON_PORT = String(addr.port);
    envState.managedDaemonPortEnv = true;
  }
  service.sessionPool.runtimeMcpHost.attachExternalBaseUrl(`${addr.baseUrl}/mcp/runtime`);
  try {
    await service.reconcileBrokerSessions();
    if (options.autoStartScheduler !== false) service.startScheduler(options.tickIntervalMs);
    return addr;
  } catch (error) {
    service.stopScheduler();
    if (envState.managedDaemonPortEnv) {
      delete process.env.MBOT_DAEMON_PORT;
      envState.managedDaemonPortEnv = false;
    }
    await httpServer.stop().catch(() => {});
    throw error;
  }
}

async function stopMbotDaemonLifecycle(
  service: MbotDaemonService,
  httpServer: DaemonHttpServer,
  envState: DaemonRuntimeEnvState,
  stopOptions?: DaemonStopOptions,
): Promise<void> {
  await httpServer.stop();
  if (envState.managedDaemonPortEnv) {
    delete process.env.MBOT_DAEMON_PORT;
    envState.managedDaemonPortEnv = false;
  }
  if (service.isBrokerBacked) {
    await service.close({ killSessions: stopOptions?.killSessions === true });
    return;
  }
  if (stopOptions?.killSessions === true || stopOptions?.shutdownSessions !== false) {
    await service.close({ killSessions: true });
  }
}

export function createMbotDaemon(options: MbotDaemonOptions): MbotDaemon {
  const service = new MbotDaemonService({ ...options, autoStartScheduler: false });
  const httpServer = createDaemonHttpServer(service, {
    host: options.host,
    port: options.port,
    stateDir: options.stateDir,
    keepaliveMs: options.sseKeepaliveMs,
    closeFacadeOnStop: false,
    onRestartDaemon: options.onRestartDaemon,
    webUiDistDir:
      options.webUiDistDir !== undefined
        ? options.webUiDistDir
        : path.resolve(options.workspaceRoot, 'packages/web-ui/dist'),
  });
  const envState: DaemonRuntimeEnvState = { managedDaemonPortEnv: false };
  return {
    service,
    httpServer,
    start: () => startMbotDaemonLifecycle(service, httpServer, options, envState),
    stop: (stopOptions) => stopMbotDaemonLifecycle(service, httpServer, envState, stopOptions),
  };
}
