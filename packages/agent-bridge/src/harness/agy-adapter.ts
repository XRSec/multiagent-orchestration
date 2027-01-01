/**
 * Purpose: Antigravity (AGY) HarnessAdapter implementing pure --agent and main-agent ACP sessions.
 * Context: Prepares allowlisted MCP bindings, manages ACP initialize/new/resume/load/fork, and delegates turns to AgySessionHandle.
 * Exports/Usage: Export AgyHarnessAdapter, AgyHarnessAdapterOptions, defaultNormalizeToolFrame, ToolNotificationNormalizer.
 * Prerequisites: Depends on ../contracts.ts, ../gateway/index.ts, ../daemon/session-supervisor.ts, and ./agy-*.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  buildHarnessLaunchCommand,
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
  AcpRpcError,
  createStdioAcpTransport,
  type AcpTransport,
  type AcpTransportFactory,
} from './acp-stdio-transport.ts';
import {
  parseAcpMcpCapabilities,
  prepareAgyMcpServers,
} from './agy-acp-capabilities.ts';
import {
  detectAgyModelFallback,
  extractResolvedModelId,
  forkAgyAcpSessionWithMeta,
  parseAgyForkCapabilities,
} from './agy-acp-fork.ts';
import {
  AgyAuthError,
  isTransientAgyAuthRaceError,
  resolveAgyAuthMethodId,
  toAgyAuthError,
} from './agy-auth-errors.ts';
import { dedupeAgyHttpMcpServers } from './agy-mcp-dedupe.ts';
import {
  classifyAcpConfigRpcFailure,
  verifyAppliedConfigOption,
  type AgyConfigDiagnostic,
} from './agy-compaction-budget.ts';
import { AgySessionHandle } from './agy-session-handle.ts';
import {
  buildAgySpawnSpec,
  createSessionToolNormalizer,
  defaultNormalizeToolFrame,
  parseAcpConfigOptions,
  resolveAgyPermissionMode,
  resolveAgyPermissionPolicy,
  serializeAcpMcpServers,
  syncAgySessionConfig,
  type AcpMcpServerEntry,
  type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';

export { defaultNormalizeToolFrame, type ToolNotificationNormalizer };

export interface AgyHarnessAdapterOptions {
  agyCommand?: string;
  extraArgs?: string[];
  mcpLifecycleManager?: McpLifecycleManager;
  transportFactory?: AcpTransportFactory;
  normalizeToolFrame?: ToolNotificationNormalizer;
  defaultPermissionPolicy?: PermissionPolicy;
  defaultUserQuestionPolicy?: UserQuestionPolicy;
  maxReplayEvents?: number;
  readonly authRetryDelaysMs?: readonly number[];
  readonly authMethodId?: string;
  readonly onConfigDiagnostic?: (diag: AgyConfigDiagnostic) => void;
}

const DEFAULT_AUTH_RETRY_DELAYS_MS = [200, 400, 800, 1_200] as const;

function assertValidAgySessionRequest(request: OpenPartnerSessionRequest): void {
  const { artifact } = request;
  if (artifact.harness !== 'agy') throw new Error(`AgyHarnessAdapter only supports harness "agy", received "${artifact.harness}"`);
  if (artifact.snapshot.partnerId !== artifact.partnerId) {
    throw new Error(`Artifact partnerId mismatch: "${artifact.partnerId}" vs snapshot "${artifact.snapshot.partnerId}"`);
  }
}

function resolveRequestedModelId(request: OpenPartnerSessionRequest): string | undefined {
  return (request.modelOverride ?? request.artifact.harnessModel ?? request.artifact.manifest?.defaultModel)?.trim() || undefined;
}

export class AgyHarnessAdapter implements HarnessAdapter {
  readonly id = 'agy' as const;
  readonly #options: AgyHarnessAdapterOptions;
  readonly #defaultResultBucket?: McpToolResultBucket;
  readonly #mcpLifecycleManager: McpLifecycleManager;

  constructor(options: AgyHarnessAdapterOptions = {}) {
    this.#options = options;
    if (options.mcpLifecycleManager) {
      this.#mcpLifecycleManager = options.mcpLifecycleManager;
    } else {
      const bucket = new McpToolResultBucket();
      this.#defaultResultBucket = bucket;
      this.#mcpLifecycleManager = new DefaultMcpLifecycleManager({ onMcpToolResult: (entry) => bucket.record(entry) });
    }
  }

  async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
    assertValidAgySessionRequest(request);
    const preparedMcp = await this.#mcpLifecycleManager.preparePartnerSession(
      request.artifact.snapshot,
      { warmupTimeoutMs: request.warmupTimeoutMs },
    );
    const transportFactory = this.#options.transportFactory ?? createStdioAcpTransport;
    let transport: AcpTransport | undefined;
    try {
      const spawnSpec = buildAgySpawnSpec(request, this.#options);
      transport = await transportFactory(spawnSpec);
      return await this.#initializeAndAttachHandle(request, preparedMcp, spawnSpec, transport);
    } catch (err) {
      await transport?.close().catch(() => {});
      await preparedMcp.dispose().catch(() => {});
      throw toAgyAuthError(err);
    }
  }

  async #initializeAndAttachHandle(
    request: OpenPartnerSessionRequest,
    preparedMcp: PreparedMcpGatewaySession,
    spawnSpec: ReturnType<typeof buildAgySpawnSpec>,
    transport: AcpTransport,
  ): Promise<AgySessionHandle> {
    const launchCommand = buildHarnessLaunchCommand({
      command: spawnSpec.command, args: spawnSpec.args, cwd: spawnSpec.cwd, pid: transport.pid, env: spawnSpec.env,
    });
    const initRes = await transport.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true, elicitation: { form: {} } },
    });
    const resolvedAuthMethodId = resolveAgyAuthMethodId(initRes, this.#options.authMethodId);
    if (this.#options.authMethodId && resolvedAuthMethodId) {
      await transport.request('authenticate', { methodId: resolvedAuthMethodId });
    }
    const forkCapabilities = parseAgyForkCapabilities(initRes);
    const mcpCapabilities = parseAcpMcpCapabilities(initRes);
    const allowedServerNames = preparedMcp.activeBindings.map((binding) => binding.name);
    const dedupedServers = dedupeAgyHttpMcpServers(serializeAcpMcpServers(preparedMcp.activeBindings), {
      geminiDir: request.geminiDir,
      homeDir: request.env?.HOME ?? request.extraEnv?.HOME,
    });
    const mcpServers = prepareAgyMcpServers(dedupedServers, mcpCapabilities);
    const requestedModelId = resolveRequestedModelId(request);
    const handle = new AgySessionHandle({
      sessionId: request.daemonSessionId ?? request.sessionId ?? randomUUID(),
      externalSessionId: request.resumeExternalSessionId ?? '',
      cwd: request.cwd, snapshot: request.artifact.snapshot, transport, preparedMcp,
      replayLog: new SessionEventReplayLog(request.replayBufferCapacity ?? this.#options.maxReplayEvents),
      allowedServerNames, mcpServers, requestedModelId, forkCapabilities,
      normalizeToolFrame: this.#options.normalizeToolFrame ?? createSessionToolNormalizer(allowedServerNames, this.#defaultResultBucket),
      permissionPolicy: resolveAgyPermissionPolicy(request, this.#options.defaultPermissionPolicy),
      userQuestionPolicy: request.userQuestionPolicy ?? this.#options.defaultUserQuestionPolicy,
      launchCommand,
      spawnEnv: spawnSpec.env,
      onConfigDiagnostic: this.#options.onConfigDiagnostic,
    });
    await this.#attachExternalSession(handle, transport, request, mcpServers, requestedModelId, resolvedAuthMethodId);
    return handle;
  }

  async #requestWithAuthRetry<T>(
    transport: AcpTransport,
    method: string,
    params: unknown,
    authMethodId?: string,
  ): Promise<T> {
    const delays = this.#options.authRetryDelaysMs ?? DEFAULT_AUTH_RETRY_DELAYS_MS;
    let authAttempted = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await transport.request<T>(method, params);
      } catch (err) {
        if (!isTransientAgyAuthRaceError(err) || attempt >= delays.length) throw toAgyAuthError(err);
        if (authMethodId && !authAttempted) {
          authAttempted = true;
          await transport.request('authenticate', { methodId: authMethodId }).catch(() => {});
        }
        const delayMs = delays[attempt] ?? 0;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async #attachExternalSession(
    handle: AgySessionHandle,
    transport: AcpTransport,
    request: OpenPartnerSessionRequest,
    mcpServers: AcpMcpServerEntry[],
    requestedModelId?: string,
    authMethodId?: string,
  ): Promise<void> {
    if (request.resumeExternalSessionId && request.forkSession) {
      const { result, configOptions } = await forkAgyAcpSessionWithMeta({
        transport, sourceExternalSessionId: request.resumeExternalSessionId, cwd: request.cwd, mcpServers,
        forkAtMessageId: request.forkAtMessageId, requestedModelId, forkCapabilities: handle.forkCapabilities,
        requestFn: (method, params) => this.#requestWithAuthRetry(transport, method, params, authMethodId),
      });
      handle.externalSessionId = result.externalSessionId;
      handle.setConfigOptions(configOptions);
      if (result.modelFallbackNotice) handle.setModelFallbackNotice(result.modelFallbackNotice);
    } else if (request.resumeExternalSessionId) {
      await this.#resumeOrLoadExternalSession(handle, transport, request.resumeExternalSessionId, request.cwd, mcpServers, requestedModelId, authMethodId);
    } else {
      const res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown }>(transport, 'session/new', { cwd: request.cwd, mcpServers }, authMethodId);
      if (!res?.sessionId) throw new Error('ACP session/new response did not include a valid sessionId');
      handle.externalSessionId = res.sessionId;
      handle.setConfigOptions(parseAcpConfigOptions(res.configOptions));
      const fallback = detectAgyModelFallback(requestedModelId, res);
      if (fallback) handle.setModelFallbackNotice(fallback);
    }
    await this.#applyPostAttachConfig(handle, transport, request, requestedModelId, authMethodId);
  }

  #applyResolvedModelResult(
    handle: AgySessionHandle,
    requestedModelId: string,
    method: 'session/set_config_option' | 'session/set_model',
    rpcResult: unknown,
    configId?: string,
  ): void {
    if (rpcResult && typeof rpcResult === 'object' && Array.isArray((rpcResult as { configOptions?: unknown }).configOptions)) {
      handle.setConfigOptions(parseAcpConfigOptions((rpcResult as { configOptions?: unknown }).configOptions));
    }
    const nextNotice = extractResolvedModelId(rpcResult)
      ? detectAgyModelFallback(requestedModelId, rpcResult)
      : undefined;
    handle.setModelFallbackNotice(nextNotice);
    const mismatch = verifyAppliedConfigOption({
      setting: 'model', method, requestedValue: requestedModelId, configId, rpcResult,
    });
    if (mismatch) handle.recordConfigDiagnostics([mismatch]);
  }

  async #bindRequestedModel(
    handle: AgySessionHandle,
    transport: AcpTransport,
    requestedModelId: string,
    authMethodId?: string,
  ): Promise<void> {
    const modelOpt = handle.configOptions.find((opt) => opt.category === 'model' || opt.id === 'model');
    const resolvedModelConfigId = modelOpt?.id ?? 'model';
    try {
      const setConfigRes = await this.#requestWithAuthRetry(transport, 'session/set_config_option', {
        sessionId: handle.externalSessionId, configId: resolvedModelConfigId, value: requestedModelId,
      }, authMethodId);
      this.#applyResolvedModelResult(handle, requestedModelId, 'session/set_config_option', setConfigRes, resolvedModelConfigId);
      return;
    } catch (err) {
      if (err instanceof AgyAuthError) throw err;
      const diag = classifyAcpConfigRpcFailure({
        err, method: 'session/set_config_option', setting: 'model',
        requestedValue: requestedModelId, configId: resolvedModelConfigId,
      });
      handle.recordConfigDiagnostics([diag]);
    }
    try {
      const setModelRes = await this.#requestWithAuthRetry(transport, 'session/set_model', {
        sessionId: handle.externalSessionId, modelId: requestedModelId,
      }, authMethodId);
      this.#applyResolvedModelResult(handle, requestedModelId, 'session/set_model', setModelRes);
    } catch (err) {
      if (err instanceof AgyAuthError) throw err;
      const diag = classifyAcpConfigRpcFailure({
        err, method: 'session/set_model', setting: 'model', requestedValue: requestedModelId,
      });
      handle.recordConfigDiagnostics([diag]);
    }
  }

  async #applyPostAttachConfig(
    handle: AgySessionHandle,
    transport: AcpTransport,
    request: OpenPartnerSessionRequest,
    requestedModelId?: string,
    authMethodId?: string,
  ): Promise<void> {
    if (requestedModelId) {
      await this.#bindRequestedModel(handle, transport, requestedModelId, authMethodId);
    }
    const permissionMode = resolveAgyPermissionMode(request);
    const rawEffort = request.effortLevel ?? request.artifact.manifest?.defaultEffort;
    const effortLevel = rawEffort === 'default' ? undefined : rawEffort;
    if (permissionMode !== undefined || effortLevel !== undefined) {
      const outcome = await syncAgySessionConfig({
        transport, sessionId: handle.externalSessionId, configOptions: handle.configOptions,
        patch: { ...(permissionMode !== undefined ? { permissionMode } : {}), ...(effortLevel !== undefined ? { effortLevel } : {}) },
        onDiagnostic: this.#options.onConfigDiagnostic,
      });
      if (outcome.configOptions) handle.setConfigOptions(outcome.configOptions);
      if (outcome.diagnostics.length > 0) handle.recordConfigDiagnostics(outcome.diagnostics, true);
    }
  }

  async #resumeOrLoadExternalSession(
    handle: AgySessionHandle,
    transport: AcpTransport,
    externalSessionId: string,
    cwd: string,
    mcpServers: AcpMcpServerEntry[],
    requestedModelId?: string,
    authMethodId?: string,
  ): Promise<void> {
    handle.setLoadingReplay(true);
    try {
      let res: { sessionId?: string; configOptions?: unknown } | undefined;
      try {
        res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown } | undefined>(transport, 'session/resume', { sessionId: externalSessionId, cwd, mcpServers }, authMethodId);
      } catch (err) {
        if (!(err instanceof AcpRpcError) || err instanceof AgyAuthError) throw err;
        res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown } | undefined>(transport, 'session/load', { sessionId: externalSessionId, cwd, mcpServers }, authMethodId);
      }
      handle.externalSessionId = res?.sessionId ?? externalSessionId;
      handle.setConfigOptions(parseAcpConfigOptions(res?.configOptions));
      const fallback = detectAgyModelFallback(requestedModelId, res);
      if (fallback) handle.setModelFallbackNotice(fallback);
    } finally {
      handle.setLoadingReplay(false);
    }
  }
}
