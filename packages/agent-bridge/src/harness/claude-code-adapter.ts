/**
 * Purpose: Claude Code HarnessAdapter driving isolated `claude -p --output-format stream-json` stdio sessions.
 * Context: Supports Main Agent vs Custom Partner modes, 4-tier permissions, binary/env overrides, and Ultracode co-preservation.
 * Exports/Usage: Export ClaudeCodeHarnessAdapter and ClaudeCodeHarnessAdapterOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, ../daemon/session-supervisor.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  buildHarnessLaunchCommand,
  type EffortLevel,
  type HarnessAdapter,
  type HarnessSessionHandle,
  type McpLifecycleManager,
  type OpenPartnerSessionRequest,
  type PermissionPolicy,
  type PreparedMcpGatewaySession,
} from '../contracts.ts';
import { SessionEventReplayLog } from '../daemon/session-supervisor.ts';
import { DefaultMcpLifecycleManager, McpToolResultBucket } from '../gateway/index.ts';
import {
  buildClaudeCodeSpawnArgs,
  createStdioClaudeTransport,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
} from './claude-code-stdio-transport.ts';
import {
  resolveClaudePermissionMode,
  resolveClaudePermissionPolicy,
} from './claude-session-helpers.ts';
import { ClaudeSessionHandle } from './claude-session-handle.ts';

export interface ClaudeCodeHarnessAdapterOptions {
  claudeCommand?: string;
  extraArgs?: string[];
  mcpLifecycleManager?: McpLifecycleManager;
  resultBucket?: McpToolResultBucket;
  transportFactory?: ClaudeStreamTransportFactory;
  defaultPermissionPolicy?: PermissionPolicy;
  maxReplayEvents?: number;
  openTransportSession?: (request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
}

interface ResolvedClaudeLaunch {
  spawnSpec: ClaudeSpawnSpec;
  ultracode: boolean;
  effortLevel?: EffortLevel;
}

function buildClaudeLaunch(
  request: OpenPartnerSessionRequest,
  preparedMcp: PreparedMcpGatewaySession,
  options: ClaudeCodeHarnessAdapterOptions,
): ResolvedClaudeLaunch {
  const { artifact } = request;
  const isMainAgent = Boolean(request.useDefaultAgent || request.sessionMode === 'main-agent' || artifact.useDefaultAgent);
  const useDefaultAgent = isMainAgent || (!artifact.systemPromptFile && !artifact.subagentSpec.systemPrompt.trim());
  const model = (request.modelOverride ?? artifact.harnessModel ?? artifact.manifest?.defaultModel)?.trim() || undefined;
  const effortLevel = request.effortLevel ?? artifact.manifest?.defaultEffort;
  const ultracode = Boolean(request.ultracode ?? artifact.manifest?.ultracode);
  const permissionMode = resolveClaudePermissionMode(request);
  const env = request.env || request.extraEnv ? { ...(request.env ?? {}), ...(request.extraEnv ?? {}) } : undefined;
  const args = buildClaudeCodeSpawnArgs({
    ...(isMainAgent
      ? {}
      : {
          systemPromptFile: artifact.systemPromptFile,
          systemPrompt: artifact.systemPromptFile ? undefined : artifact.subagentSpec.systemPrompt,
          allowedTools: artifact.snapshot.allowedNativeTools,
          pluginDirs: artifact.compiledPluginDir ? [artifact.compiledPluginDir] : [],
        }),
    ...(artifact.agentsRosterFile ? { agentsFile: artifact.agentsRosterFile } : {}),
    useDefaultAgent,
    sessionMode: request.sessionMode,
    mcpBindings: preparedMcp.activeBindings,
    model,
    resumeSessionId: request.resumeExternalSessionId,
    forkSession: Boolean(request.resumeExternalSessionId && request.forkSession),
    permissionMode,
    effortLevel,
    ultracode,
    extraArgs: options.extraArgs,
  });
  return {
    spawnSpec: {
      command: request.binaryPathOverride?.trim() || options.claudeCommand || 'claude',
      args,
      cwd: request.cwd,
      env,
    },
    ultracode,
    effortLevel,
  };
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly id = 'claude-code' as const;
  readonly #options: ClaudeCodeHarnessAdapterOptions;
  readonly #resultBucket?: McpToolResultBucket;
  readonly #mcpLifecycleManager: McpLifecycleManager;

  constructor(options: ClaudeCodeHarnessAdapterOptions = {}) {
    this.#options = options;
    if (options.mcpLifecycleManager) {
      this.#mcpLifecycleManager = options.mcpLifecycleManager;
      this.#resultBucket = options.resultBucket;
    } else {
      const bucket = options.resultBucket ?? new McpToolResultBucket();
      this.#resultBucket = bucket;
      this.#mcpLifecycleManager = new DefaultMcpLifecycleManager({ onMcpToolResult: (entry) => bucket.record(entry) });
    }
  }

  async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
    const { artifact } = request;
    if (artifact.harness !== 'claude-code') {
      throw new Error(`ClaudeCodeHarnessAdapter only supports harness "claude-code", received "${artifact.harness}"`);
    }
    if (artifact.snapshot.partnerId !== artifact.partnerId) {
      throw new Error(`Artifact partnerId mismatch: "${artifact.partnerId}" vs snapshot "${artifact.snapshot.partnerId}"`);
    }
    if (this.#options.openTransportSession) return this.#options.openTransportSession(request);

    const preparedMcp = await this.#mcpLifecycleManager.preparePartnerSession(artifact.snapshot, { warmupTimeoutMs: request.warmupTimeoutMs });
    const transportFactory = this.#options.transportFactory ?? createStdioClaudeTransport;
    let transport: ClaudeStreamTransport | undefined;
    try {
      const launch = buildClaudeLaunch(request, preparedMcp, this.#options);
      transport = await transportFactory(launch.spawnSpec);
      const launchCommand = buildHarnessLaunchCommand({
        command: launch.spawnSpec.command,
        args: launch.spawnSpec.args,
        cwd: launch.spawnSpec.cwd,
        pid: transport.pid,
        env: launch.spawnSpec.env,
      });
      return new ClaudeSessionHandle({
        sessionId: request.daemonSessionId ?? request.sessionId ?? randomUUID(),
        externalSessionId: request.forkSession ? undefined : request.resumeExternalSessionId,
        cwd: request.cwd,
        snapshot: artifact.snapshot,
        transport,
        preparedMcp,
        replayLog: new SessionEventReplayLog(request.replayBufferCapacity ?? this.#options.maxReplayEvents),
        allowedServerNames: preparedMcp.activeBindings.map((binding) => binding.name),
        resultBucket: this.#resultBucket,
        permissionPolicy: resolveClaudePermissionPolicy(request, this.#options.defaultPermissionPolicy),
        ultracode: launch.ultracode,
        effortLevel: launch.effortLevel,
        launchCommand,
      });
    } catch (err) {
      await transport?.close().catch(() => {});
      await preparedMcp.dispose().catch(() => {});
      throw err;
    }
  }
}
