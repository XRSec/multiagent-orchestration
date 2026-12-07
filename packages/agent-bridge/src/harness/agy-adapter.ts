/**
 * Purpose: Antigravity (AGY) HarnessAdapter implementing pure --agent and main-agent ACP sessions.
 * Context: Prepares allowlisted MCP bindings, manages ACP initialize/new/resume/load/prompt/steer/configure, and normalizes events.
 * Exports/Usage: Export AgyHarnessAdapter, AgyHarnessAdapterOptions, defaultNormalizeToolFrame, ToolNotificationNormalizer.
 * Prerequisites: Depends on ../contracts.ts, ../gateway/index.ts, ../daemon/session-supervisor.ts, and ./acp-*.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  buildHarnessLaunchCommand,
  type DaemonSessionStateSnapshot,
  type HarnessAdapter,
  type HarnessLaunchCommand,
  type HarnessSessionHandle,
  type ImageAttachment,
  type McpLifecycleManager,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
  type PartnerRuntimeSnapshot,
  type PermissionPolicy,
  type PreparedMcpGatewaySession,
  type RuntimeMcpBinding,
  type SessionRunState,
  type SessionRuntimeConfigPatch,
  type SteerFallbackReason,
} from '../contracts.ts';
import { SessionEventReplayLog, type NormalizedTurnEventInput } from '../daemon/session-supervisor.ts';
import { DefaultMcpLifecycleManager, McpToolResultBucket } from '../gateway/index.ts';
import { AcpPermissionGate } from './acp-permission-gate.ts';
import {
  AcpRpcError,
  buildAgyAcpSpawnArgs,
  createStdioAcpTransport,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
} from './acp-stdio-transport.ts';
import {
  asRecord,
  buildAcpPromptBlocks,
  createSessionToolNormalizer,
  defaultNormalizeToolFrame,
  isAuthRequiredRpcError,
  parseAcpConfigOptions,
  resolveAgyPermissionMode,
  resolveAgyPermissionPolicy,
  serializeAcpMcpServers,
  syncAgySessionConfig,
  type AcpConfigOption,
  type AcpMcpServerEntry,
  type DistributiveEventPayload,
  type ToolNotificationNormalizer,
} from './agy-session-helpers.ts';
import { AgySubagentTracker } from './agy-subagent-tracker.ts';

export { defaultNormalizeToolFrame, type ToolNotificationNormalizer };

export interface AgyHarnessAdapterOptions {
  agyCommand?: string;
  extraArgs?: string[];
  mcpLifecycleManager?: McpLifecycleManager;
  transportFactory?: AcpTransportFactory;
  normalizeToolFrame?: ToolNotificationNormalizer;
  defaultPermissionPolicy?: PermissionPolicy;
  maxReplayEvents?: number;
  readonly authRetryDelaysMs?: readonly number[];
}

const DEFAULT_AUTH_RETRY_DELAYS_MS = [200, 400, 800, 1_200] as const;

interface AgySessionInit {
  sessionId: string;
  externalSessionId: string;
  cwd: string;
  snapshot: PartnerRuntimeSnapshot;
  transport: AcpTransport;
  preparedMcp: PreparedMcpGatewaySession;
  replayLog: SessionEventReplayLog;
  allowedServerNames: string[];
  normalizeToolFrame: ToolNotificationNormalizer;
  permissionPolicy: PermissionPolicy;
  launchCommand?: HarnessLaunchCommand;
}

function buildAgySpawnSpec(
  request: OpenPartnerSessionRequest,
  options: AgyHarnessAdapterOptions,
): AcpSpawnSpec {
  const { artifact } = request;
  const isMainAgent = Boolean(request.useDefaultAgent || request.sessionMode === 'main-agent' || artifact.useDefaultAgent);
  const model = (request.modelOverride ?? artifact.harnessModel ?? artifact.manifest?.defaultModel)?.trim() || undefined;
  const env = request.env || request.extraEnv ? { ...(request.env ?? {}), ...(request.extraEnv ?? {}) } : undefined;
  return {
    command: request.binaryPathOverride?.trim() || options.agyCommand || 'agy',
    args: buildAgyAcpSpawnArgs(artifact.partnerId, {
      model,
      appDataDir: request.appDataDir?.trim() || undefined,
      useDefaultAgent: isMainAgent,
      sessionMode: request.sessionMode,
      addDirs: artifact.addDirs,
      extraArgs: options.extraArgs,
    }),
    cwd: request.cwd,
    env,
  };
}

class AgySessionHandle implements HarnessSessionHandle {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly harness = 'agy' as const;
  readonly snapshot: PartnerRuntimeSnapshot;
  readonly launchCommand?: HarnessLaunchCommand;
  externalSessionId: string;
  #configOptions: AcpConfigOption[] = [];
  #state: SessionRunState = 'idle';
  #activeTurnId?: string;
  #pendingPromptCount = 0;
  #latestStopReason = 'end_turn';
  #turnError?: Error;
  #turnResolve?: () => void;
  #turnReject?: (err: Error) => void;
  #updatedAt: string;
  #isLoadingReplay = false;
  #closePromise?: Promise<void>;
  readonly #cwd: string;
  readonly #transport: AcpTransport;
  readonly #preparedMcp: PreparedMcpGatewaySession;
  readonly #replayLog: SessionEventReplayLog;
  readonly #allowedServerNames: string[];
  readonly #normalizeToolFrame: ToolNotificationNormalizer;
  readonly #permissionGate: AcpPermissionGate;
  readonly #subagentTracker = new AgySubagentTracker();
  readonly #unsubscribeTransport: () => void;

  constructor(init: AgySessionInit) {
    this.sessionId = init.sessionId;
    this.externalSessionId = init.externalSessionId;
    this.partnerId = init.snapshot.partnerId;
    this.snapshot = init.snapshot;
    this.launchCommand = init.launchCommand;
    this.#cwd = init.cwd;
    this.#transport = init.transport;
    this.#preparedMcp = init.preparedMcp;
    this.#replayLog = init.replayLog;
    this.#allowedServerNames = init.allowedServerNames;
    this.#normalizeToolFrame = init.normalizeToolFrame;
    this.#updatedAt = new Date().toISOString();
    this.#permissionGate = new AcpPermissionGate({
      policy: init.permissionPolicy,
      emitEvent: (payload) => {
        this.#updatedAt = new Date().toISOString();
        this.#emit({ ...payload, turnId: this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session') });
      },
    });
    this.#transport.onServerRequest((method, params) => this.#permissionGate.handleServerRequest(method, params));
    this.#unsubscribeTransport = this.#transport.onNotification((method, params) => this.#handleNotification(method, params));
  }

  setLoadingReplay(active: boolean): void {
    this.#isLoadingReplay = active;
  }

  setConfigOptions(options: AcpConfigOption[]): void {
    this.#configOptions = options;
  }

  get configOptions(): readonly AcpConfigOption[] {
    return this.#configOptions;
  }

  getState(): DaemonSessionStateSnapshot {
    return {
      sessionId: this.sessionId,
      partnerId: this.partnerId,
      harness: this.harness,
      cwd: this.#cwd,
      state: this.#state,
      ...(this.#activeTurnId !== undefined ? { activeTurnId: this.#activeTurnId } : {}),
      latestSeq: this.#replayLog.latestSeq,
      runtimeEpochSha256: this.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: this.#updatedAt,
    };
  }

  async sendPrompt(input: {
    turnId?: string;
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ turnId: string }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot send prompt to closed session "${this.sessionId}"`);
    if (this.#state === 'running' || this.#pendingPromptCount > 0) throw new Error(`Session "${this.sessionId}" already has an active turn`);
    const turnId = input.turnId ?? randomUUID();
    this.#state = 'running';
    this.#activeTurnId = turnId;
    this.#pendingPromptCount = 1;
    this.#latestStopReason = 'end_turn';
    this.#turnError = undefined;
    this.#updatedAt = new Date().toISOString();
    this.#emit({ turnId, kind: 'turn_started', promptText: input.text });

    const turnDone = new Promise<void>((resolve, reject) => {
      this.#turnResolve = resolve;
      this.#turnReject = reject;
    });
    const prompt = buildAcpPromptBlocks(input.text, input.attachments);
    this.#transport
      .request<{ stopReason?: string }>('session/prompt', { sessionId: this.externalSessionId, prompt })
      .then((res) => this.#onPromptSuccess(turnId, res), (err) => this.#onPromptFailure(turnId, err));

    await turnDone;
    return { turnId };
  }

  async steer(input: {
    text: string;
    attachments?: readonly ImageAttachment[];
  }): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot steer closed session "${this.sessionId}"`);
    const turnId = this.#activeTurnId ?? 'session';
    if (this.#state !== 'running' || this.#pendingPromptCount === 0) {
      const reason: SteerFallbackReason = 'INPUT_BOUNDARY_BUSY';
      this.#emit({ turnId, kind: 'steer_applied', text: input.text, outcome: 'fallback_queued', reason });
      return { outcome: 'fallback_queued', reason };
    }
    return this.#dispatchConcurrentSteer(turnId, input.text, input.attachments);
  }

  async respondPermission(input: { requestId: string; optionId?: string; cancelled?: boolean }): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) throw new Error(`Cannot respond to permission on closed session "${this.sessionId}"`);
    this.#permissionGate.respondPermission(input);
  }

  async updateSessionConfig(patch: SessionRuntimeConfigPatch): Promise<void> {
    if (this.#state === 'closed' || this.#closePromise) {
      throw new Error(`Cannot update config on closed session "${this.sessionId}"`);
    }
    if (patch.permissionMode !== undefined) {
      this.#permissionGate.setPolicy(patch.permissionMode === 'bypass' ? 'auto-allow' : 'ask');
    }
    this.#updatedAt = new Date().toISOString();
    await syncAgySessionConfig({
      transport: this.#transport,
      sessionId: this.externalSessionId,
      configOptions: this.#configOptions,
      patch,
    });
  }

  async abort(): Promise<void> {
    if (this.#state !== 'running') return;
    await this.#transport.notify('session/cancel', { sessionId: this.externalSessionId });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = 'closed';
    this.#activeTurnId = undefined;
    this.#updatedAt = new Date().toISOString();
    this.#unsubscribeTransport();
    this.#permissionGate.cancelAllPending();
    this.#replayLog.clearListeners();
    this.#closePromise = Promise.allSettled([this.#transport.close(), this.#preparedMcp.dispose()]).then(() => undefined);
    return this.#closePromise;
  }

  subscribe(listener: (event: NormalizedTurnEvent) => void, options?: { afterSeq?: number }): () => void {
    return this.#replayLog.subscribe(listener, options);
  }

  async #dispatchConcurrentSteer(
    turnId: string,
    text: string,
    attachments?: readonly ImageAttachment[],
  ): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    this.#pendingPromptCount += 1;
    let immediateSettled = false;
    let immediateError: unknown;
    let steerPromise: Promise<{ stopReason?: string }>;
    try {
      const prompt = buildAcpPromptBlocks(text, attachments);
      steerPromise = this.#transport.request<{ stopReason?: string }>('session/prompt', { sessionId: this.externalSessionId, prompt });
    } catch {
      this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
      this.#emit({ turnId, kind: 'steer_applied', text, outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
      return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
    }

    void steerPromise.then(
      (res) => { immediateSettled = true; this.#onPromptSuccess(turnId, res); },
      (err) => {
        if (!immediateSettled) {
          immediateError = err;
          this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
          if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId);
          return;
        }
        this.#onPromptFailure(turnId, err);
      },
    );
    await Promise.resolve();
    immediateSettled = true;
    if (immediateError !== undefined) {
      this.#emit({ turnId, kind: 'steer_applied', text, outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
      return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
    }
    this.#emit({ turnId, kind: 'steer_applied', text, outcome: 'injected' });
    return { outcome: 'injected' };
  }

  #onPromptSuccess(turnId: string, res: { stopReason?: string } | undefined): void {
    if (res?.stopReason) this.#latestStopReason = res.stopReason;
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId);
  }

  #onPromptFailure(turnId: string, err: unknown): void {
    if (!this.#turnError) this.#turnError = err instanceof Error ? err : new Error(String(err));
    this.#pendingPromptCount = Math.max(0, this.#pendingPromptCount - 1);
    if (this.#pendingPromptCount === 0) this.#finalizeTurn(turnId);
  }

  #finalizeTurn(turnId: string): void {
    const resolve = this.#turnResolve;
    const reject = this.#turnReject;
    this.#turnResolve = undefined;
    this.#turnReject = undefined;
    const err = this.#turnError;
    this.#turnError = undefined;
    if (this.#closePromise) {
      if (err) reject?.(err); else resolve?.();
      return;
    }
    this.#activeTurnId = undefined;
    this.#updatedAt = new Date().toISOString();
    if (err) {
      this.#state = 'errored';
      this.#emit({ turnId, kind: 'turn_error', code: err instanceof AcpRpcError ? String(err.code) : 'PROMPT_FAILED', message: err.message });
      reject?.(err);
      return;
    }
    this.#state = 'idle';
    this.#emit({ turnId, kind: 'turn_completed', stopReason: this.#latestStopReason });
    resolve?.();
  }

  #emit(payload: DistributiveEventPayload): void {
    this.#replayLog.append({
      ...payload, sessionId: this.sessionId, partnerId: this.partnerId,
      timestamp: new Date().toISOString(), ...(this.#isLoadingReplay ? { isReplay: true } : {}),
    } as NormalizedTurnEventInput);
  }

  #handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const raw = asRecord(params);
    if (!raw) return;
    const now = new Date().toISOString();
    const payload = this.#subagentTracker.processNotification({
      raw,
      update: asRecord(raw.update) ?? raw,
      externalSessionId: this.externalSessionId,
      allowedServerNames: this.#allowedServerNames,
      normalizeToolFrame: this.#normalizeToolFrame,
      now,
    });
    if (!payload) return;
    this.#updatedAt = now;
    this.#emit({ ...payload, turnId: this.#activeTurnId ?? (this.#isLoadingReplay ? 'replay' : 'session') });
  }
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
    const { artifact } = request;
    if (artifact.harness !== 'agy') throw new Error(`AgyHarnessAdapter only supports harness "agy", received "${artifact.harness}"`);
    if (artifact.snapshot.partnerId !== artifact.partnerId) {
      throw new Error(`Artifact partnerId mismatch: "${artifact.partnerId}" vs snapshot "${artifact.snapshot.partnerId}"`);
    }

    const preparedMcp = await this.#mcpLifecycleManager.preparePartnerSession(artifact.snapshot, { warmupTimeoutMs: request.warmupTimeoutMs });
    const transportFactory = this.#options.transportFactory ?? createStdioAcpTransport;
    let transport: AcpTransport | undefined;
    try {
      const spawnSpec = buildAgySpawnSpec(request, this.#options);
      transport = await transportFactory(spawnSpec);
      const launchCommand = buildHarnessLaunchCommand({
        command: spawnSpec.command, args: spawnSpec.args, cwd: spawnSpec.cwd, pid: transport.pid, env: spawnSpec.env,
      });
      await transport.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } });
      const allowedServerNames = preparedMcp.activeBindings.map((binding) => binding.name);
      const handle = new AgySessionHandle({
        sessionId: request.daemonSessionId ?? request.sessionId ?? randomUUID(),
        externalSessionId: request.resumeExternalSessionId ?? '',
        cwd: request.cwd, snapshot: artifact.snapshot, transport, preparedMcp,
        replayLog: new SessionEventReplayLog(request.replayBufferCapacity ?? this.#options.maxReplayEvents),
        allowedServerNames,
        normalizeToolFrame: this.#options.normalizeToolFrame ?? createSessionToolNormalizer(allowedServerNames, this.#defaultResultBucket),
        permissionPolicy: resolveAgyPermissionPolicy(request, this.#options.defaultPermissionPolicy),
        launchCommand,
      });
      await this.#attachExternalSession(handle, transport, request, preparedMcp.activeBindings);
      return handle;
    } catch (err) {
      await transport?.close().catch(() => {});
      await preparedMcp.dispose().catch(() => {});
      throw err;
    }
  }

  async #requestWithAuthRetry<T>(transport: AcpTransport, method: string, params: unknown): Promise<T> {
    const delays = this.#options.authRetryDelaysMs ?? DEFAULT_AUTH_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await transport.request<T>(method, params);
      } catch (err) {
        if (!isAuthRequiredRpcError(err) || attempt >= delays.length) throw err;
        const delayMs = delays[attempt] ?? 0;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async #attachExternalSession(
    handle: AgySessionHandle,
    transport: AcpTransport,
    request: OpenPartnerSessionRequest,
    activeBindings: readonly RuntimeMcpBinding[],
  ): Promise<void> {
    const mcpServers = serializeAcpMcpServers(activeBindings);
    if (request.resumeExternalSessionId) {
      await this.#resumeOrLoadExternalSession(handle, transport, request.resumeExternalSessionId, request.cwd, mcpServers);
    } else {
      const res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown }>(transport, 'session/new', { cwd: request.cwd, mcpServers });
      if (!res?.sessionId) throw new Error('ACP session/new response did not include a valid sessionId');
      handle.externalSessionId = res.sessionId;
      handle.setConfigOptions(parseAcpConfigOptions(res.configOptions));
    }
    const modelId = (request.modelOverride ?? request.artifact.harnessModel ?? request.artifact.manifest?.defaultModel)?.trim();
    if (modelId) {
      await this.#requestWithAuthRetry(transport, 'session/set_model', { sessionId: handle.externalSessionId, modelId }).catch(() => {});
    }
    const permissionMode = resolveAgyPermissionMode(request);
    const effortLevel = request.effortLevel ?? request.artifact.manifest?.defaultEffort;
    if (permissionMode !== undefined || effortLevel !== undefined) {
      await syncAgySessionConfig({
        transport,
        sessionId: handle.externalSessionId,
        configOptions: handle.configOptions,
        patch: {
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(effortLevel !== undefined ? { effortLevel } : {}),
        },
      });
    }
  }

  async #resumeOrLoadExternalSession(
    handle: AgySessionHandle,
    transport: AcpTransport,
    externalSessionId: string,
    cwd: string,
    mcpServers: AcpMcpServerEntry[],
  ): Promise<void> {
    handle.setLoadingReplay(true);
    try {
      let res: { sessionId?: string; configOptions?: unknown } | undefined;
      try {
        res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown } | undefined>(transport, 'session/resume', { sessionId: externalSessionId, cwd, mcpServers });
      } catch (err) {
        if (!(err instanceof AcpRpcError) || isAuthRequiredRpcError(err)) throw err;
        res = await this.#requestWithAuthRetry<{ sessionId?: string; configOptions?: unknown } | undefined>(transport, 'session/load', { sessionId: externalSessionId, cwd, mcpServers });
      }
      handle.externalSessionId = res?.sessionId ?? externalSessionId;
      handle.setConfigOptions(parseAcpConfigOptions(res?.configOptions));
    } finally {
      handle.setLoadingReplay(false);
    }
  }
}
