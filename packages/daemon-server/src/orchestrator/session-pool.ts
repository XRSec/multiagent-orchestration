/**
 * Purpose: Broker-aware isolated scope session pool and turn/FIFO event bridge.
 * Context: Manages isolated partner sessions, detached broker delegation/reattach, and Orca FIFO drain loops.
 * Exports/Usage: Export PartnerSessionPool and related option/result types from './session-pool.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ../db/*.
 */
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type DaemonSessionSupervisor, type PartnerDeliveryTarget, type PartnerOrchestrationHub, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact, DelegationReceipt, HarnessAdapter, HarnessId, HarnessSessionHandle,
  ImageAttachment, MessageDeliveryMode, ModelTier, NormalizedTurnEvent, OpenPartnerSessionRequest,
  PermissionPolicy, SessionLeasePolicy, SessionRuntimeConfigPatch, SteerFallbackReason,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../blackboard/index.ts';
import { CapabilityRegistryService } from '../capabilities/index.ts';
import type { DaemonStopOptions, PermissionTicketRecord, RegisteredPartnerRecord } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { findNextRouteFailoverTarget, resolveScopeRuntimeModelAndEnv } from '../engines/model-harness-router.ts';
import type { ResolvedSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import { SmartRouteStore } from '../engines/smart-route-store.ts';
import { DaemonImportStore } from '../db/import-store.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { connectBrokerClient, reconcileBrokerSessions, type ReconciledSessionRegistration } from './broker-reconciler.ts';
import { resolvePoolRuntimeTransport, respondScopePermissionTicket, type PartnerSessionPoolOptions } from './conversation-runtime-helpers.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import { PartnerRegistryManager } from './partner-registry.ts';
import { deriveRuntimeSessionToken, RuntimeMcpHost } from './runtime-mcp-host.ts';
import { createRuntimeMcpLazyResolver } from './runtime-mcp-rebind.ts';
import {
  buildTurnRouteAttemptState, clearPersistedScopeExternalSession, createScopeTurnEventHandler,
  emitTurnErrorAndPersist, executeScopeRouteFailover, getTurnRouteAttemptState, setTurnRouteAttemptState,
  settleScopeHandoffs, type ChatMessageAppender, type CrossHarnessSwitchHandler, type DispatchScopeInput,
  type EnsureScopeSessionInput, type FailoverPromptAssembler, type PooledScopeSession,
  type ScopeTurnTarget, type StreamEmitter, type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import {
  closeIdleScopeSessionIfStillIdle, collectPrimaryIdleCandidates, invalidateDependentScopeSessions,
  isPooledSessionIdle, openAndPersistScopeSession, runDrainedQueuedTurn, syncAgyTierForScope, touchScopeIdleMeta,
  updateConversationSessionsConfig, type PrimaryIdleCandidate, type ScopeIdleMeta,
} from './scope-session-lifecycle.ts';
import { evaluatePartnerSessionLease, toLeaseCheckSessionInfo } from './session-lease-helper.ts';
import { buildActiveTurnSnapshots, createActiveTurnTracker, type ActiveTurnTracker, type TurnCompletionResult, type TurnWaiter } from './turn-trajectory.ts';

export type { ChatMessageAppender, DispatchScopeInput, EnsureScopeSessionInput, PartnerSessionPoolOptions, PooledScopeSession, PrimaryIdleCandidate, StreamEmitter, TurnCompletionResult };

export type AgyModelTierSyncHook = (input: { conversationId: string; partnerId: string; modelId: string; previousTier: ModelTier; desiredTier: ModelTier }) => void | Promise<void>;

interface QueuedTurnMeta { handoffId?: string; waiters: TurnWaiter[]; routeState?: TurnRouteAttemptState; }

export class PartnerSessionPool {
  readonly #store: DaemonSqliteStore;
  readonly #importStore: DaemonImportStore;
  readonly #registry: PartnerRegistryManager;
  readonly #capabilityRegistry: CapabilityRegistryService;
  readonly #blackboardStore: GroupBlackboardStore;
  readonly #runtimeMcpHost: RuntimeMcpHost;
  readonly #smartRouteStore: SmartRouteStore;
  readonly #sessionLeasePolicy?: Partial<SessionLeasePolicy>;
  readonly #stateDir: string;
  readonly #adapters: Partial<Record<HarnessId, HarnessAdapter>>;
  readonly #daemon: DaemonSessionSupervisor;
  readonly #orchestration: PartnerOrchestrationHub;
  readonly #brokerMode: 'auto' | 'in-process';
  readonly #brokerCliPath?: string;
  readonly #brokerEnv?: Record<string, string>;
  readonly #emitStreamEvent: StreamEmitter;
  readonly #appendChatMessage: ChatMessageAppender;
  readonly #handledErrorTurnIds = new Set<string>();
  readonly #handleEvent: (target: PooledScopeSession, event: NormalizedTurnEvent) => void;
  readonly #sessions = new Map<string, PooledScopeSession>();
  readonly #idleMeta = new Map<string, ScopeIdleMeta>();
  readonly #daemonIdToScopeKey = new Map<string, string>();
  readonly #queuedMetaByMsgId = new Map<string, QueuedTurnMeta>();
  readonly #activeRouteTargets = new Map<string, { routeModelId: string; target: ResolvedSmartRouteTarget }>();
  #idleClock: () => number = () => performance.now();
  readonly #hooks: {
    onTurnCompleted?: PartnerSessionPoolOptions['onTurnCompleted'];
    launchSpecResolver?: (input: { conversationId: string; partnerId: string; harness: HarnessId }) => SessionLaunchSpec | undefined;
    crossHarnessSwitchHandler?: CrossHarnessSwitchHandler;
    failoverPromptAssembler?: FailoverPromptAssembler;
    onSyncAgyModelTier?: AgyModelTierSyncHook;
  };
  #permissionPolicy?: PermissionPolicy;
  #brokerClient?: SessionRunnerBrokerClient;
  #brokerConnectPromise?: Promise<SessionRunnerBrokerClient>;
  #engineService?: EngineService;

  constructor(options: PartnerSessionPoolOptions) {
    this.#store = options.store;
    this.#engineService = options.engineService;
    this.#importStore = options.importStore ?? new DaemonImportStore(options.store);
    this.#stateDir = path.resolve(options.stateDir ?? path.join(options.workspaceRoot, '.mbot'));
    this.#smartRouteStore = new SmartRouteStore(this.#stateDir);
    this.#capabilityRegistry = options.capabilityRegistry ?? new CapabilityRegistryService(this.#stateDir);
    this.#blackboardStore = options.blackboardStore ?? new GroupBlackboardStore(options.store.db, { mbotDir: this.#stateDir });
    this.#sessionLeasePolicy = options.sessionLeasePolicy;
    this.#hooks = { onTurnCompleted: options.onTurnCompleted };
    this.#runtimeMcpHost = new RuntimeMcpHost({ capabilityRegistry: this.#capabilityRegistry, blackboardStore: this.#blackboardStore });
    this.#registry = new PartnerRegistryManager({
      store: options.store, importStore: this.#importStore, partnersRootDir: options.partnersRootDir,
      stateDir: this.#stateDir, workspaceRoot: options.workspaceRoot, compiledRootDir: options.compiledRootDir,
      sharedSkillsRootDir: options.sharedSkillsRootDir, sharedMcpPool: options.sharedMcpPool,
      capabilityRegistry: this.#capabilityRegistry, registerAgentsJson: options.registerAgentsJson, customAgentsJsonPath: options.customAgentsJsonPath,
    });
    this.#runtimeMcpHost.setLazySessionResolver(createRuntimeMcpLazyResolver({ store: this.#store, registry: this.#registry, runtimeMcpHost: this.#runtimeMcpHost, workspaceRoot: options.workspaceRoot }));
    this.#brokerClient = options.brokerClient;
    this.#brokerCliPath = options.brokerCliPath;
    this.#brokerEnv = options.brokerEnv;
    this.#brokerMode = options.brokerClient ? 'auto' : (options.brokerMode ?? (options.adapters || options.daemon ? 'in-process' : 'auto'));
    this.#permissionPolicy = options.permissionPolicy;
    this.#emitStreamEvent = options.emitStreamEvent;
    this.#appendChatMessage = options.appendChatMessage;
    this.#handleEvent = createScopeTurnEventHandler({
      store: options.store, emitStreamEvent: options.emitStreamEvent, appendChatMessage: options.appendChatMessage,
      handledErrorTurnIds: this.#handledErrorTurnIds,
      canFailoverTurnError: (target, settled, err) => Boolean(this.findFailoverForTracker(target, settled, err.code, err.message)),
      onTurnSettled: (target, settled, outcome) => this.onTurnSettled(target as PooledScopeSession, settled, outcome),
    });
    const transport = resolvePoolRuntimeTransport(this.#brokerMode, options);
    this.#adapters = transport.adapters;
    this.#daemon = transport.daemon;
    this.#orchestration = transport.orchestration;
  }

  get activeSessionCount(): number {
    let count = 0; for (const s of this.#sessions.values()) if (s.handle.getState().state !== 'closed') count += 1; return count;
  }
  get orchestration(): PartnerOrchestrationHub { return this.#orchestration; }
  get daemon(): DaemonSessionSupervisor { return this.#daemon; }
  get isBrokerBacked(): boolean { return this.#brokerMode === 'auto' || this.#brokerClient !== undefined; }
  get stateDir(): string { return this.#stateDir; }
  get importStore(): DaemonImportStore { return this.#importStore; }
  get brokerClient(): SessionRunnerBrokerClient | undefined { return this.#brokerClient; }
  get registry(): PartnerRegistryManager { return this.#registry; }
  get capabilityRegistry(): CapabilityRegistryService { return this.#capabilityRegistry; }
  get blackboardStore(): GroupBlackboardStore { return this.#blackboardStore; }
  get smartRouteStore(): SmartRouteStore { return this.#smartRouteStore; }
  get runtimeMcpHost(): RuntimeMcpHost { return this.#runtimeMcpHost; }
  get permissionPolicy(): PermissionPolicy | undefined { return this.#permissionPolicy; }

  setOnTurnCompleted(cb: PartnerSessionPoolOptions['onTurnCompleted']): void { this.#hooks.onTurnCompleted = cb; }
  setPermissionPolicy(policy: PermissionPolicy): void { this.#permissionPolicy = policy; }
  setEngineService(engineService: EngineService): void { this.#engineService = engineService; }
  setCrossHarnessSwitchHandler(cb: CrossHarnessSwitchHandler): void { this.#hooks.crossHarnessSwitchHandler = cb; }
  setFailoverPromptAssembler(cb: FailoverPromptAssembler): void { this.#hooks.failoverPromptAssembler = cb; }
  setOnSyncAgyModelTier(cb: AgyModelTierSyncHook): void { this.#hooks.onSyncAgyModelTier = cb; }
  setLaunchSpecResolver(resolver: (input: { conversationId: string; partnerId: string; harness: HarnessId }) => SessionLaunchSpec | undefined): void { this.#hooks.launchSpecResolver = resolver; }
  reloadPartners(): Promise<RegisteredPartnerRecord[]> { return this.#registry.reloadPartners(); }
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord> { return this.#registry.setPartnerDefaultHarness(partnerId, harness); }
  compilePartner(partnerId: string, harness: HarnessId, targetWorkspaceRoot?: string): Promise<CompiledPartnerArtifact> { return this.#registry.compilePartner(partnerId, harness, targetWorkspaceRoot); }

  getActiveRouteHarness(conversationId: string, threadId: string | null, partnerId: string, modelOverride?: string): HarnessId | undefined {
    const active = this.#activeRouteTargets.get(buildScopeKey(conversationId, threadId, partnerId));
    return active && active.routeModelId === modelOverride ? active.target.engine : undefined;
  }

  clearScopeExternalSessionBinding(conversationId: string, partnerId: string, nextHarness: HarnessId, threadId?: string | null): void {
    clearPersistedScopeExternalSession(this.#store, conversationId, partnerId, nextHarness, threadId);
    const prefix = `${conversationId}::`;
    for (const key of [...this.#activeRouteTargets.keys()]) if (key.startsWith(prefix)) this.#activeRouteTargets.delete(key);
  }

  async closeConversationSessions(conversationId: string): Promise<void> {
    for (const [scopeKey, pooled] of [...this.#sessions.entries()]) if (pooled.conversationId === conversationId) await this.closeScopeSession(scopeKey);
  }

  hasMismatchedSessionHarness(conversationId: string, targetHarness: HarnessId): boolean {
    for (const p of this.#sessions.values()) if (p.conversationId === conversationId && p.handle.getState().state !== 'closed' && p.harness !== targetHarness) return true;
    return false;
  }

  setIdleClock(now: () => number): void { this.#idleClock = now; }
  listIdleReleaseCandidates(nowMs = this.#idleClock()): PrimaryIdleCandidate[] {
    return collectPrimaryIdleCandidates({ sessions: this.#sessions.values(), idleMeta: this.#idleMeta, store: this.#store, nowMs });
  }
  listLiveDaemonSessionIds(): string[] {
    return [...this.#sessions.values()].filter((s) => s.handle.getState().state !== 'closed').map((s) => s.handle.sessionId);
  }
  closeIdleScopeSession(scopeKey: string, expectedTurnGeneration: number): Promise<boolean> {
    return closeIdleScopeSessionIfStillIdle({
      sessions: this.#sessions, idleMeta: this.#idleMeta, orchestration: this.#orchestration,
      scopeKey, expectedTurnGeneration, closeScopeSession: (k) => this.closeScopeSession(k),
    });
  }
  listActiveTurnSnapshots(conversationId?: string) { return buildActiveTurnSnapshots(this.#sessions.values(), conversationId); }
  listConversationSessions(conversationId: string): readonly PooledScopeSession[] { return [...this.#sessions.values()].filter((s) => s.conversationId === conversationId && s.handle.getState().state !== 'closed'); }
  drainScopeIfIdle(scopeKey: string): boolean {
    const pooled = this.#sessions.get(scopeKey);
    if (!pooled || !isPooledSessionIdle(pooled)) return false;
    this.scheduleNextQueuedDrain(pooled);
    return true;
  }

  updateConversationRuntimeConfig(
    conversationId: string, patch: SessionRuntimeConfigPatch, resetSessions = false, targetHarness?: HarnessId,
  ): Promise<void> {
    return updateConversationSessionsConfig({
      sessions: this.#sessions, activeRouteTargets: this.#activeRouteTargets, conversationId, patch, resetSessions, targetHarness,
      closeScopeSession: (k) => this.closeScopeSession(k),
    });
  }

  async invalidatePartnerCache(partnerId: string, closeAllForPartner = false): Promise<void> {
    this.#registry.invalidatePartner(partnerId);
    for (const [k, p] of [...this.#sessions.entries()]) if (p.partnerId === partnerId && (closeAllForPartner || isPooledSessionIdle(p))) await this.closeScopeSession(k);
  }

  invalidateIdleDependents(changedPartnerId: string): Promise<void> {
    return invalidateDependentScopeSessions({
      sessions: this.#sessions, registry: this.#registry, changedPartnerId, closeScopeSession: (k) => this.closeScopeSession(k),
    });
  }

  async ensureBrokerClient(): Promise<SessionRunnerBrokerClient> {
    if (this.#brokerClient) return this.#brokerClient;
    if (!this.#brokerConnectPromise) {
      this.#brokerConnectPromise = connectBrokerClient({ stateDir: this.#stateDir, brokerCliPath: this.#brokerCliPath, brokerEnv: this.#brokerEnv })
        .then((client) => { this.#brokerClient = client; return client; })
        .finally(() => { this.#brokerConnectPromise = undefined; });
    }
    return this.#brokerConnectPromise;
  }

  async reconcileBrokerSessions(): Promise<number> {
    if (!this.isBrokerBacked) return 0;
    const client = await this.ensureBrokerClient();
    return reconcileBrokerSessions({
      brokerClient: client, store: this.#store, importStore: this.#importStore,
      hasActiveScope: (scopeKey) => this.#sessions.has(scopeKey),
      registerSession: (reg, lastSeq) => this.attachReconciledSession(reg, lastSeq),
      emitStreamEvent: this.#emitStreamEvent,
    });
  }

  private registerPooledSession(session: Omit<PooledScopeSession, 'unsubscribe'>, afterSeq?: number): PooledScopeSession {
    const pooled: PooledScopeSession = { ...session, unsubscribe: () => {} };
    this.#sessions.set(pooled.scopeKey, pooled);
    this.#daemonIdToScopeKey.set(pooled.handle.sessionId, pooled.scopeKey);
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock());
    pooled.unsubscribe = pooled.handle.subscribe((ev) => this.#handleEvent(pooled, ev), afterSeq !== undefined ? { afterSeq } : undefined);
    return pooled;
  }

  private attachReconciledSession(reg: ReconciledSessionRegistration, lastPersistedSeq: number): void {
    this.registerPooledSession({
      scopeKey: reg.scopeKey, conversationId: reg.conversationId, threadId: reg.threadId, partnerId: reg.partnerId,
      harness: reg.harness, cwd: reg.cwd, permissionPolicy: this.#permissionPolicy, handle: reg.handle, activeTurn: reg.activeTurn, draining: false,
      runtimeMcpToken: deriveRuntimeSessionToken(reg.conversationId, reg.partnerId),
    }, lastPersistedSeq);
  }

  async ensureScopeSession(input: EnsureScopeSessionInput): Promise<PooledScopeSession> {
    const effectiveCwd = path.resolve(input.cwd);
    const scopeKey = buildScopeKey(input.conversationId, input.threadId, input.partnerId);
    const cached = this.#sessions.get(scopeKey);
    const launchSpec = input.launchOverride ?? this.#hooks.launchSpecResolver?.(input);
    const rawArtifact = launchSpec?.artifact ?? (await this.compilePartner(input.partnerId, input.harness, effectiveCwd));
    const convConfig = this.#store.getConversationRuntimeConfig(input.conversationId);
    const partnerRecord = this.#store.getPartner(input.partnerId);
    const rawModel = convConfig?.modelOverride ?? launchSpec?.modelOverride ?? partnerRecord?.defaultModel ?? rawArtifact.harnessModel;
    const { effectiveModel, providerId, routeTarget, effectiveConvConfig, extraEnv } = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: rawModel, harness: input.harness, smartRoutes: this.#smartRouteStore.listRoutes(),
      activeRoute: this.#activeRouteTargets.get(scopeKey), convConfig, engineService: this.#engineService,
    });
    if (routeTarget && rawModel) this.#activeRouteTargets.set(scopeKey, { routeModelId: rawModel, target: routeTarget });
    const syncedArtifact = input.harness === 'agy'
      ? await syncAgyTierForScope({ input, artifact: rawArtifact, modelId: effectiveModel, runtimeAgyDir: this.#registry.runtimeAgyDir, onSyncAgyModelTier: this.#hooks.onSyncAgyModelTier })
      : rawArtifact;
    const persisted = this.#store.getPartnerScopeSession(input.conversationId, input.threadId, input.partnerId);
    const lease = evaluatePartnerSessionLease({
      blackboardStore: this.#blackboardStore, conversationId: input.conversationId, partnerId: input.partnerId,
      cached: toLeaseCheckSessionInfo(cached), persisted, currentRuntimeEpochSha256: syncedArtifact.snapshot.runtimeEpochSha256,
      harness: input.harness, effectiveCwd, permissionPolicy: this.#permissionPolicy, modelOverride: effectiveModel, leasePolicy: this.#sessionLeasePolicy,
    });
    const forceFreshInput = Boolean(input.forceFresh || input.launchOverride?.forceFresh);
    if (!forceFreshInput && cached?.providerId === providerId && lease.action === 'reuse_hot_lease' && cached) return cached;
    if (cached) await this.closeScopeSession(scopeKey);
    const { handle, runtimeMcpToken } = await openAndPersistScopeSession({
      input, scopeKey, effectiveCwd, syncedArtifact, launchSpec, persisted, lease, forceFreshInput,
      permissionPolicy: this.#permissionPolicy, effectiveConvConfig, routeEffortLevel: routeTarget?.effortLevel,
      partnerRecord, binaryPathOverride: this.#engineService?.getBinaryPathOverride(input.harness), extraEnv,
      registry: this.#registry, runtimeMcpHost: this.#runtimeMcpHost, blackboardStore: this.#blackboardStore,
      store: this.#store, openHandle: (h, req) => this.openHandle(h, req),
    });
    return this.registerPooledSession({
      scopeKey, conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
      harness: input.harness, cwd: input.cwd, permissionPolicy: this.#permissionPolicy, modelOverride: effectiveModel, providerId,
      handle, activeTurn: null, draining: false, runtimeMcpToken,
    });
  }

  private async openHandle(harness: HarnessId, request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
    if (this.isBrokerBacked) return (await this.ensureBrokerClient()).openSession(request);
    const adapter = this.#adapters[harness];
    if (!adapter) throw new Error(`No HarnessAdapter registered for harness "${harness}".`);
    return this.#daemon.openManagedSession(adapter, request);
  }

  async dispatchToScope(input: DispatchScopeInput): Promise<DelegationReceipt> {
    const pooled = await this.ensureScopeSession(input);
    const routeState = this.createTurnRouteState(pooled, input);
    const receipt = await this.#orchestration.sendMessage({
      provenance: input.provenance, recipientId: pooled.scopeKey, text: input.promptText, attachments: input.attachments,
      deliveryMode: input.deliveryMode, target: this.createDeliveryTarget(pooled, input.handoffId, undefined, routeState), targetIsLead: input.targetIsLead,
    });
    if (receipt.wakeKind === 'queued' && receipt.queuedMessageId) this.recordQueuedMeta(receipt.queuedMessageId, input.handoffId, undefined, routeState);
    else if (input.handoffId && receipt.wakeKind === 'steered' && pooled.activeTurn) pooled.activeTurn.handoffIds.push(input.handoffId);
    return receipt;
  }

  async dispatchAndWait(input: Omit<DispatchScopeInput, 'deliveryMode'> & { deliveryMode?: MessageDeliveryMode }): Promise<TurnCompletionResult> {
    const pooled = await this.ensureScopeSession(input);
    const routeState = this.createTurnRouteState(pooled, { ...input, deliveryMode: input.deliveryMode ?? 'queue' });
    let resolveTurn!: (r: TurnCompletionResult) => void;
    let rejectTurn!: (e: Error) => void;
    const promise = new Promise<TurnCompletionResult>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
    const waiter: TurnWaiter = { resolve: resolveTurn, reject: rejectTurn };
    const receipt = await this.#orchestration.sendMessage({
      provenance: input.provenance, recipientId: pooled.scopeKey, text: input.promptText, attachments: input.attachments,
      deliveryMode: input.deliveryMode ?? 'queue', target: this.createDeliveryTarget(pooled, input.handoffId, waiter, routeState), targetIsLead: input.targetIsLead,
    });
    if (receipt.wakeKind === 'queued' && receipt.queuedMessageId) this.recordQueuedMeta(receipt.queuedMessageId, input.handoffId, waiter, routeState);
    else if (receipt.wakeKind === 'steered' && pooled.activeTurn) pooled.activeTurn.waiters.push(waiter);
    return promise;
  }

  private recordQueuedMeta(msgId: string, handoffId?: string, waiter?: TurnWaiter, routeState?: TurnRouteAttemptState): void {
    const entry = this.#queuedMetaByMsgId.get(msgId) ?? { waiters: [] };
    if (handoffId) entry.handoffId = handoffId;
    if (waiter) entry.waiters.push(waiter);
    if (routeState) entry.routeState = routeState;
    this.#queuedMetaByMsgId.set(msgId, entry);
  }

  async steerSession(daemonSessionId: string, text: string, attachments?: readonly ImageAttachment[]): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    const pooled = this.requirePooledByDaemonId(daemonSessionId);
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock());
    const hasAttachments = Boolean(attachments && attachments.length > 0);
    const result = await pooled.handle.steer(hasAttachments ? { text, attachments } : { text });
    if (result.outcome === 'fallback_queued') {
      await this.#orchestration.sendMessage({
        provenance: { callerId: 'operator', callerKind: 'lead', attested: true }, recipientId: pooled.scopeKey,
        text, ...(hasAttachments ? { attachments } : {}), deliveryMode: 'queue', target: this.createDeliveryTarget(pooled),
      });
    }
    return result;
  }

  async abortSession(daemonSessionId: string): Promise<void> { await this.requirePooledByDaemonId(daemonSessionId).handle.abort(); }

  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean }): Promise<PermissionTicketRecord> {
    return respondScopePermissionTicket({
      store: this.#store, daemon: this.#daemon, emitStreamEvent: this.#emitStreamEvent, requestId, input,
      getPooledByDaemonId: (id) => { const k = this.#daemonIdToScopeKey.get(id); return k ? this.#sessions.get(k) : undefined; },
    });
  }

  async closeScopeSession(scopeKey: string): Promise<void> {
    const pooled = this.#sessions.get(scopeKey);
    if (!pooled) return;
    this.#sessions.delete(scopeKey);
    this.#idleMeta.delete(scopeKey);
    this.#daemonIdToScopeKey.delete(pooled.handle.sessionId);
    pooled.unsubscribe();
    if (pooled.runtimeMcpToken) await this.#runtimeMcpHost.unbindSession(pooled.runtimeMcpToken);
    if (this.isBrokerBacked) await pooled.handle.close();
    else await this.#daemon.closeSession(pooled.handle.sessionId);
  }

  async closeAll(options?: DaemonStopOptions): Promise<void> {
    for (const pooled of this.#sessions.values()) pooled.unsubscribe();
    this.#sessions.clear();
    this.#idleMeta.clear();
    this.#daemonIdToScopeKey.clear();
    await this.#runtimeMcpHost.close();
    if (this.#brokerClient) {
      const client = this.#brokerClient;
      this.#brokerClient = undefined;
      if (options?.killSessions === true) await client.shutdownBroker({ killSessions: true });
      else await client.closeClientOnly();
      return;
    }
    if (options?.killSessions === true || options?.shutdownSessions !== false) await this.#daemon.shutdownAll();
  }

  private requirePooledByDaemonId(daemonSessionId: string): PooledScopeSession {
    const scopeKey = this.#daemonIdToScopeKey.get(daemonSessionId);
    const pooled = scopeKey ? this.#sessions.get(scopeKey) : undefined;
    if (!pooled) throw new Error(`Daemon session not found: ${daemonSessionId}`);
    return pooled;
  }

  private createTurnRouteState(pooled: PooledScopeSession, input: DispatchScopeInput): TurnRouteAttemptState | undefined {
    const routeModelId = input.routeModelId ?? this.#store.getConversationRuntimeConfig(input.conversationId)?.modelOverride;
    const active = this.#activeRouteTargets.get(pooled.scopeKey);
    return buildTurnRouteAttemptState({
      routeModelId, promptText: input.promptText, rawPromptText: input.rawPromptText,
      perceivedIntent: input.perceivedIntent, companionBrief: input.companionBrief, attachments: input.attachments,
      currentSourceKey: active && active.routeModelId === routeModelId ? active.target.sourceKey : undefined,
    });
  }

  private createDeliveryTarget(pooled: PooledScopeSession, handoffId?: string, waiter?: TurnWaiter, routeState?: TurnRouteAttemptState): PartnerDeliveryTarget {
    return {
      isBusy: () => pooled.activeTurn !== null || pooled.draining || pooled.handle.getState().state === 'running',
      resumeWithPrompt: async (text: string, attachments?: readonly ImageAttachment[]) =>
        this.startBackgroundTurn(pooled, text, handoffId ? [handoffId] : [], waiter ? [waiter] : [], attachments, routeState),
      steerActiveTurn: (text: string, attachments?: readonly ImageAttachment[]) =>
        pooled.handle.steer(attachments && attachments.length > 0 ? { text, attachments } : { text }),
      requestSafeStop: async () => {
        if (pooled.activeTurn === null && pooled.handle.getState().state !== 'running') return 'no-active-turn';
        await pooled.handle.abort();
        return 'requested';
      },
    };
  }

  private startBackgroundTurn(
    pooled: PooledScopeSession, text: string, handoffIds: string[], waiters: TurnWaiter[],
    attachments?: readonly ImageAttachment[], routeState?: TurnRouteAttemptState,
  ): void {
    const tracker = createActiveTurnTracker({ handoffIds, waiters });
    if (routeState) setTurnRouteAttemptState(tracker, routeState);
    pooled.activeTurn = tracker;
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock(), true);
    void pooled.handle.sendPrompt({ text, ...(attachments && attachments.length > 0 ? { attachments } : {}) }).then(
      (res) => { if (pooled.activeTurn === tracker) tracker.turnId = res.turnId; },
      (err: unknown) => this.handleSendPromptError(pooled, tracker, err),
    );
  }

  private handleSendPromptError(pooled: PooledScopeSession, tracker: ActiveTurnTracker, err: unknown): void {
    if (pooled.activeTurn !== tracker || this.#sessions.get(pooled.scopeKey) !== pooled) return;
    pooled.activeTurn = null;
    const msg = err instanceof Error ? err.message : String(err);
    const failover = this.findFailoverForTracker(pooled, tracker, 'PROMPT_DISPATCH_FAILED', msg);
    if (failover) { void this.executeRouteFailover(pooled, tracker, failover); return; }
    emitTurnErrorAndPersist({ emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage, target: pooled, turnId: tracker.turnId, code: 'PROMPT_DISPATCH_FAILED', message: msg, handledErrorTurnIds: this.#handledErrorTurnIds });
    this.onTurnSettled(pooled, tracker, { kind: 'error', summary: `[PROMPT_DISPATCH_FAILED] ${msg}` });
  }

  private findFailoverForTracker(_target: Pick<ScopeTurnTarget, 'scopeKey'>, settled: ActiveTurnTracker | null, code: string, message: string): { state: TurnRouteAttemptState; nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget } | null {
    const state = getTurnRouteAttemptState(settled);
    const match = findNextRouteFailoverTarget(state, this.#smartRouteStore.listRoutes(), { code, message });
    return state && match ? { state, ...match } : null;
  }

  private async executeRouteFailover(pooled: PooledScopeSession, settled: ActiveTurnTracker, failover: { state: TurnRouteAttemptState; nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget }): Promise<void> {
    await executeScopeRouteFailover({
      store: this.#store, pooled, settled, failover, activeRouteTargets: this.#activeRouteTargets,
      handledErrorTurnIds: this.#handledErrorTurnIds, emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage,
      crossHarnessSwitchHandler: this.#hooks.crossHarnessSwitchHandler, failoverPromptAssembler: this.#hooks.failoverPromptAssembler,
      closeScopeSession: (k) => this.closeScopeSession(k), ensureScopeSession: (i) => this.ensureScopeSession(i),
      startBackgroundTurn: (p, txt, hIds, w, att, rs) => this.startBackgroundTurn(p, txt, hIds, w, att, rs),
      failSettledTurn: (s, msg) => this.failSettledTurn(s, msg), scheduleNextQueuedDrain: (p) => this.scheduleNextQueuedDrain(p),
    });
  }

  private failSettledTurn(settled: ActiveTurnTracker, summary: string): void {
    settleScopeHandoffs(this.#store, this.#emitStreamEvent, settled.handoffIds, 'failed', summary);
    const err = new Error(summary);
    for (const w of settled.waiters) w.reject(err);
  }

  private onTurnSettled(
    pooled: PooledScopeSession, settled: ActiveTurnTracker | null,
    outcome: { kind: 'completed'; replyText: string; suppressedNoReply: boolean } | { kind: 'error'; summary: string; code?: string; message?: string; failoverHandled?: boolean },
  ): void {
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock());
    if (settled) {
      if (outcome.kind === 'completed') {
        this.#hooks.onTurnCompleted?.({ conversationId: pooled.conversationId, partnerId: pooled.partnerId, harness: pooled.harness, settled, replyText: outcome.replyText, suppressedNoReply: outcome.suppressedNoReply });
        settleScopeHandoffs(this.#store, this.#emitStreamEvent, settled.handoffIds, 'completed', outcome.suppressedNoReply ? 'NO_REPLY' : outcome.replyText.trim());
        for (const w of settled.waiters) w.resolve({ replyText: outcome.replyText, suppressedNoReply: outcome.suppressedNoReply });
      } else if (outcome.failoverHandled) {
        const failover = this.findFailoverForTracker(pooled, settled, outcome.code ?? '', outcome.message ?? outcome.summary);
        if (failover) { void this.executeRouteFailover(pooled, settled, failover); return; }
        this.failSettledTurn(settled, outcome.summary);
      } else this.failSettledTurn(settled, outcome.summary);
    }
    this.scheduleNextQueuedDrain(pooled);
  }

  private scheduleNextQueuedDrain(pooled: PooledScopeSession): void {
    const drained = this.#orchestration.drainNextForRecipient(pooled.scopeKey);
    if (!drained) return;
    pooled.draining = true;
    const meta = this.#queuedMetaByMsgId.get(drained.message.messageId);
    this.#queuedMetaByMsgId.delete(drained.message.messageId);
    queueMicrotask(() => {
      runDrainedQueuedTurn({
        pooled, formattedText: drained.formattedText, attachments: drained.message.attachments, meta,
        store: this.#store, emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage,
        startBackgroundTurn: (p, txt, hIds, w, att, rs) => this.startBackgroundTurn(p, txt, hIds, w, att, rs),
      });
    });
  }
}
