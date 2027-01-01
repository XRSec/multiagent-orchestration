/**
 * Purpose: Claude Code HarnessAdapter driving isolated `claude -p --output-format stream-json` stdio sessions.
 * Context: Supports Main Agent vs Custom Partner modes, 4-tier permissions, binary/env overrides, and Ultracode co-preservation.
 * Exports/Usage: Export ClaudeCodeHarnessAdapter and ClaudeCodeHarnessAdapterOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ../gateway/index.ts, ../daemon/session-supervisor.ts.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  buildHarnessLaunchCommand,
  type EffortLevel,
  type HarnessAdapter,
  type HarnessSessionHandle,
  type McpLifecycleManager,
  type OpenPartnerSessionRequest,
  type PermissionPolicy,
  type PreparedMcpGatewaySession,
  type UserQuestionPolicy,
} from '../contracts.ts';
import { SessionEventReplayLog } from '../daemon/session-supervisor.ts';
import { DefaultMcpLifecycleManager, McpToolResultBucket } from '../gateway/index.ts';
import {
  buildClaudeCodeSpawnArgs,
  createStdioClaudeTransport,
  stripAnthropicLogFromEnv,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
} from './claude-code-stdio-transport.ts';
import {
  resolveClaudePermissionMode,
  resolveClaudePermissionPolicy,
} from './claude-session-helpers.ts';
import { ClaudeSessionHandle } from './claude-session-handle.ts';
import { migrateLegacyClaudeSessionIfNeeded } from './claude-session-migration.ts';
import { clearClaudeMcpNeedsAuthCache } from './agy-media-and-diagnostics.ts';

import type { ClaudeStallOptions } from './claude-turn-lifecycle.ts';

export interface ClaudeCodeHarnessAdapterOptions extends ClaudeStallOptions {
  claudeCommand?: string;
  extraArgs?: string[];
  mcpLifecycleManager?: McpLifecycleManager;
  resultBucket?: McpToolResultBucket;
  transportFactory?: ClaudeStreamTransportFactory;
  defaultPermissionPolicy?: PermissionPolicy;
  defaultUserQuestionPolicy?: UserQuestionPolicy;
  maxReplayEvents?: number;
  releaseOnNetworkChange?: boolean;
  getNetworkFingerprint?: () => string;
  openTransportSession?: (request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
}

interface ResolvedClaudeLaunch {
  spawnSpec: ClaudeSpawnSpec;
  ultracode: boolean;
  fastMode: boolean;
  effortLevel?: EffortLevel;
}

function resolveLaunchAgentFields(
  request: OpenPartnerSessionRequest,
  isMainAgent: boolean,
): Record<string, unknown> {
  const { artifact } = request;
  const baseFields = isMainAgent
    ? {}
    : {
        systemPromptFile: artifact.systemPromptFile,
        systemPrompt: artifact.systemPromptFile ? undefined : artifact.subagentSpec.systemPrompt,
        allowedTools: artifact.snapshot.allowedNativeTools,
        pluginDirs: artifact.compiledPluginDir ? [artifact.compiledPluginDir] : [],
      };
  return {
    ...baseFields,
    ...(artifact.agentsRosterFile ? { agentsFile: artifact.agentsRosterFile } : {}),
  };
}

function mergeLaunchEnv(
  baseEnv?: Record<string, string>,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  if (!baseEnv && !extraEnv) return undefined;
  return stripAnthropicLogFromEnv({ ...(baseEnv ?? {}), ...(extraEnv ?? {}) });
}

function validateSessionArtifact(artifact: OpenPartnerSessionRequest['artifact']): void {
  if (artifact.harness !== 'claude-code') {
    throw new Error(`ClaudeCodeHarnessAdapter only supports harness "claude-code", received "${artifact.harness}"`);
  }
  if (artifact.snapshot.partnerId !== artifact.partnerId) {
    throw new Error(`Artifact partnerId mismatch: "${artifact.partnerId}" vs snapshot "${artifact.snapshot.partnerId}"`);
  }
}

function explicitClaudeModel(rawModel?: string): string | undefined {
  const model = rawModel?.trim();
  return model?.toLowerCase() === 'inherit' ? undefined : model || undefined;
}

function resolveLaunchRuntimeConfig(request: OpenPartnerSessionRequest): {
  model?: string;
  effortLevel?: EffortLevel;
  ultracode: boolean;
  fastMode: boolean;
  env?: Record<string, string>;
} {
  const { manifest, harnessModel } = request.artifact;
  const rawModel = request.modelOverride ?? harnessModel ?? manifest?.defaultModel;
  const model = explicitClaudeModel(rawModel);
  const effortLevel = request.effortLevel ?? manifest?.defaultEffort;
  const ultracode = Boolean(request.ultracode ?? manifest?.ultracode);
  const fastMode = Boolean(request.fastMode ?? manifest?.fastMode);
  return { model, effortLevel, ultracode, fastMode, env: mergeLaunchEnv(request.env, request.extraEnv) };
}

function resolveClaudeConfigDirFromEnv(env?: Readonly<Record<string, string>>): {
  readonly configDir: string;
  readonly isHostDefault: boolean;
} {
  const hostDefault = path.resolve(os.homedir(), '.claude');
  const configDir = env?.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || hostDefault;
  return {
    configDir,
    isHostDefault: path.resolve(configDir) === hostDefault,
  };
}

function buildClaudeLaunch(
  request: OpenPartnerSessionRequest,
  preparedMcp: PreparedMcpGatewaySession,
  options: ClaudeCodeHarnessAdapterOptions,
): ResolvedClaudeLaunch {
  const { artifact } = request;
  const isMainAgent = Boolean(request.useDefaultAgent || request.sessionMode === 'main-agent' || artifact.useDefaultAgent);
  const useDefaultAgent = isMainAgent || (!artifact.systemPromptFile && !artifact.subagentSpec.systemPrompt.trim());
  const { model, effortLevel, ultracode, fastMode, env } = resolveLaunchRuntimeConfig(request);
  const { isHostDefault } = resolveClaudeConfigDirFromEnv(env);
  const args = buildClaudeCodeSpawnArgs({
    ...resolveLaunchAgentFields(request, isMainAgent),
    useDefaultAgent,
    sessionMode: request.sessionMode,
    mcpBindings: preparedMcp.activeBindings,
    addDirs: artifact.addDirs,
    model,
    resumeSessionId: request.resumeExternalSessionId,
    forkSession: Boolean(request.resumeExternalSessionId && request.forkSession),
    forkExternalSessionId: request.forkExternalSessionId,
    sessionName: request.sessionName,
    permissionMode: resolveClaudePermissionMode(request),
    effortLevel,
    ultracode,
    fastMode,
    // Keep hooks enabled inside isolated CLAUDE_CONFIG_DIR so MBot plugins work; only block hooks if falling back to host ~/.claude.
    disableAllHooks: isHostDefault,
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
    fastMode,
    effortLevel,
  };
}

function resolveClaudeConfigDir(launch: ResolvedClaudeLaunch): string {
  return resolveClaudeConfigDirFromEnv(launch.spawnSpec.env).configDir;
}

function cleanupStaleClaudeMcpAuthCache(
  claudeConfigDir: string,
  preparedMcp: PreparedMcpGatewaySession,
): void {
  if (preparedMcp.activeBindings.length === 0) return;
  clearClaudeMcpNeedsAuthCache(
    claudeConfigDir,
    preparedMcp.activeBindings.map((binding) => binding.name),
  );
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
    validateSessionArtifact(artifact);
    if (this.#options.openTransportSession) return this.#options.openTransportSession(request);

    const preparedMcp = await this.#mcpLifecycleManager.preparePartnerSession(artifact.snapshot, { warmupTimeoutMs: request.warmupTimeoutMs });
    const transportFactory = this.#options.transportFactory ?? createStdioClaudeTransport;
    let transport: ClaudeStreamTransport | undefined;
    try {
      const launch = buildClaudeLaunch(request, preparedMcp, this.#options);
      const claudeConfigDir = resolveClaudeConfigDir(launch);
      cleanupStaleClaudeMcpAuthCache(claudeConfigDir, preparedMcp);
      if (request.resumeExternalSessionId?.trim()) {
        migrateLegacyClaudeSessionIfNeeded({
          claudeConfigDir,
          cwd: launch.spawnSpec.cwd,
          sessionId: request.resumeExternalSessionId,
          forkSession: Boolean(request.forkSession),
          preferTargetCwdDir: true,
        });
      }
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
        externalSessionId: request.forkSession ? request.forkExternalSessionId : request.resumeExternalSessionId,
        turnStallMs: this.#options.turnStallMs, turnStallSliceMs: this.#options.turnStallSliceMs,
        turnStallSuspendGapMs: this.#options.turnStallSuspendGapMs, turnStallClock: this.#options.turnStallClock,
        cwd: request.cwd,
        snapshot: artifact.snapshot,
        transport,
        preparedMcp,
        replayLog: new SessionEventReplayLog(request.replayBufferCapacity ?? this.#options.maxReplayEvents),
        allowedServerNames: preparedMcp.activeBindings.map((binding) => binding.name),
        resultBucket: this.#resultBucket,
        permissionPolicy: resolveClaudePermissionPolicy(request, this.#options.defaultPermissionPolicy),
        userQuestionPolicy: request.userQuestionPolicy ?? this.#options.defaultUserQuestionPolicy,
        ultracode: launch.ultracode,
        fastMode: launch.fastMode,
        effortLevel: launch.effortLevel,
        releaseOnNetworkChange: this.#options.releaseOnNetworkChange,
        getNetworkFingerprint: this.#options.getNetworkFingerprint,
        launchCommand,
      });
    } catch (err) {
      await transport?.close().catch(() => {});
      await preparedMcp.dispose().catch(() => {});
      throw err;
    }
  }
}
