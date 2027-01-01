/**
 * Purpose: Lazy on-demand rebinding resolver for mbot-runtime MCP sessions after daemon hot restarts.
 * Context: Recompiles partner snapshots from SQLite scope records when live harnesses call tools/call with existing rt_* tokens.
 * Exports/Usage: Export createRuntimeMcpLazyResolver and RuntimeMcpLazyResolverDeps from './runtime-mcp-rebind.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/sqlite-store.ts, and ./partner-registry.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import type { McpSelfExecHostContext, MissingSessionResolver } from '@multiagent/agent-bridge';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveRuntimeExtraDirsForConversation } from '../projects/project-runtime-context.ts';
import { canonicalizePartnerId, type PartnerRegistryManager } from './partner-registry.ts';
import { deriveRuntimeSessionToken, type RuntimeMcpHost } from './runtime-mcp-host.ts';
import { resolveScopeCwd } from './session-lease-helper.ts';

export interface RuntimeMcpLazyResolverDeps {
  readonly store: DaemonSqliteStore;
  readonly registry: PartnerRegistryManager;
  readonly runtimeMcpHost: RuntimeMcpHost;
  readonly workspaceRoot: string;
  readonly mcpHostContext?: McpSelfExecHostContext;
}

export function resolveRuntimeMcpHostContext(deps: {
  readonly workspaceRoot: string;
  readonly mcpHostContext?: McpSelfExecHostContext;
}): McpSelfExecHostContext {
  const hostBinaryPath = deps.mcpHostContext?.hostBinaryPath ?? process.env.MBOT_HOST_BINARY_PATH?.trim();
  const daemonEntryPath =
    deps.mcpHostContext?.daemonEntryPath ?? path.resolve(import.meta.dirname, '..', 'cli.ts');
  const brokerCliPath =
    deps.mcpHostContext?.brokerCliPath ??
    path.resolve(deps.workspaceRoot, 'packages/agent-bridge/src/broker/cli.ts');
  return {
    execPath: deps.mcpHostContext?.execPath ?? process.execPath,
    ...(hostBinaryPath ? { hostBinaryPath } : {}),
    daemonEntryPath,
    brokerCliPath,
    ...(deps.mcpHostContext?.extraBlockedBinaries
      ? { extraBlockedBinaries: deps.mcpHostContext.extraBlockedBinaries }
      : {}),
  };
}

function resolvePartnerDir(registry: PartnerRegistryManager, partnerId: string): string | undefined {
  const canonicalId = canonicalizePartnerId(partnerId);
  return [registry.partnersRootDir, registry.statePartnersDir]
    .map((rootDir) => path.join(rootDir, canonicalId))
    .find((dir) => fs.existsSync(path.join(dir, 'manifest.json')));
}

export function createRuntimeMcpLazyResolver(deps: RuntimeMcpLazyResolverDeps): MissingSessionResolver {
  deps.runtimeMcpHost.stdioPool?.setHostContext?.(resolveRuntimeMcpHostContext(deps));
  return async (token: string) => {
    const trimmed = token.trim();
    if (!trimmed.startsWith('rt_')) return undefined;
    deps.runtimeMcpHost.stdioPool?.setHostContext?.(resolveRuntimeMcpHostContext(deps));
    const match = deps.store
      .listPartnerScopeSessions()
      .find((row) => deriveRuntimeSessionToken(row.conversationId, row.partnerId, row.threadId) === trimmed);
    if (!match) return undefined;

    const conv = deps.store.getConversation(match.conversationId);
    const workspaceRoot = resolveScopeCwd(conv?.cwd || deps.workspaceRoot);
    const stateDir = deps.registry.statePartnersDir ? path.dirname(deps.registry.statePartnersDir) : undefined;
    const extraDirs = resolveRuntimeExtraDirsForConversation(deps.store, conv, stateDir);
    try {
      const artifact = await deps.registry.compilePartner(match.partnerId, match.harness, workspaceRoot);
      const partnerDir = resolvePartnerDir(deps.registry, match.partnerId);
      const mbotControlEnabled = artifact.manifest?.mbotControlEnabled;
      const bound = await deps.runtimeMcpHost.bindSession({
        partnerId: match.partnerId,
        conversationId: match.conversationId,
        threadId: match.threadId ?? null,
        workspaceRoot,
        snapshot: artifact.snapshot,
        partnerDir,
        ...(extraDirs.length > 0 ? { extraDirs } : {}),
        ...(mbotControlEnabled !== undefined ? { mbotControlEnabled } : {}),
      });
      return bound.tools;
    } catch {
      return undefined;
    }
  };
}
