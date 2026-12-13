/**
 * Purpose: Broker-aware isolated scope session pool and turn/FIFO event bridge.
 * Context: Manages isolated partner sessions, detached broker delegation/reattach, and Orca FIFO drain loops.
 * Exports/Usage: Export PartnerSessionPool and related option/result types from './session-pool.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, and ../db/*.
 */
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type DaemonSessionSupervisor, type PartnerDeliveryTarget, type PartnerOrchestrationHub, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { AgyAuthErrorDiagnostics, AgyReauthKind, CompiledPartnerArtifact, DelegationReceipt, HarnessAdapter, HarnessId, HarnessSessionHandle, ImageAttachment, MessageDeliveryMode, ModelTier, NormalizedTurnEvent, OpenPartnerSessionRequest, PermissionPolicy, SessionLeasePolicy, SessionRuntimeConfigPatch, SteerFallbackReason } from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../blackboard/index.ts';
import { CapabilityRegistryService } from '../capabilities/index.ts';
import type { DaemonStopOptions, PermissionTicketRecord, RegisteredPartnerRecord } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceAvailabilityChecker, findNextRouteFailoverTarget } from '../engines/model-harness-router.ts';
import type { ResolvedSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import { SmartRouteStore } from '../engines/smart-route-store.ts';
import { DaemonImportStore } from '../db/import-store.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { canAttemptAgyAccountFailover, recordAgyTurnDispatchMeta, recordPassiveAgyAccountFailure, recordPassiveAgySettledOutcome, tryScheduleAgyAccountFailover } from './agy-account-failover.ts';
import { resolveSendPromptErrorDetails, retirePooledAgyAccountSessions } from './agy-session-retirement.ts';
import { connectBrokerClient, reconcileBrokerSessions, type ReconciledSessionRegistration } from './broker-reconciler.ts';
import { resolvePoolRuntimeTransport, respondScopePermissionTicket, type PartnerSessionPoolOptions } from './conversation-runtime-helpers.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import { persistInterruptedTurnIfNeeded, type TurnInterruptReason } from './interrupted-turn-helper.ts';
import { PartnerRegistryManager } from './partner-registry.ts';
import { deriveRuntimeSessionToken, RuntimeMcpHost } from './runtime-mcp-host.ts';
import { createRuntimeMcpLazyResolver } from './runtime-mcp-rebind.ts';
import {
  buildTurnRouteAttemptState, clearPersistedScopeExternalSession, createScopeTurnEventHandler, emitTurnErrorAndPersist, executeScopeRouteFailover, getTurnRouteAttemptState, setTurnRouteAttemptState, settleScopeHandoffs,
  type ChatMessageAppender, type CrossHarnessSwitchHandler, type DispatchScopeInput, type EnsureScopeSessionInput, type FailoverPromptAssembler, type PooledScopeSession, type ScopeTurnTarget, type StreamEmitter, type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import {
  bindPooledAgyLease, closeIdleScopeSessionIfStillIdle, collectPrimaryIdleCandidates, disposeAllPooledSessions, disposePooledSession, ensureOrOpenScopeSession, invalidateDependentScopeSessions, isPooledSessionIdle, runDrainedQueuedTurn, touchScopeIdleMeta, updateConversationSessionsConfig,
  type PrimaryIdleCandidate, type ScopeIdleMeta,
} from './scope-session-lifecycle.ts';
import { buildActiveTurnSnapshots, createActiveTurnTracker, type ActiveTurnTracker, type TurnCompletionResult, type TurnWaiter } from './turn-trajectory.ts';

export type { ChatMessageAppender, DispatchScopeInput, EnsureScopeSessionInput, PartnerSessionPoolOptions, PooledScopeSession, PrimaryIdleCandidate, StreamEmitter, TurnCompletionResult, TurnInterruptReason };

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
    onScopeIdleAfterSettle?: (pooled: PooledScopeSession) => void | Promise<void>;
    onDispatchTurnSettled?: (input: { conversationId: string; threadId: string | null; partnerId: string; outcome: 'completed' | 'error'; summary: string }) => void;
  };
  #permissionPolicy?: PermissionPolicy;
  #brokerClient?: SessionRunnerBrokerClient;
  #brokerConnectPromise?: Promise<SessionRunnerBrokerClient>;
  #engineService?: EngineService;
  readonly #enforceClaudeAvailability: boolean; readonly #defaultStartupModelProvider?: () => string | null | undefined;
  #closed = false;

  constructor(options: PartnerSessionPoolOptions) {
    this.#store = options.store;
    this.#engineService = options.engineService;
    this.#enforceClaudeAvailability = options.enforceClaudeAvailability ?? true; this.#defaultStartupModelProvider = options.defaultStartupModelProvider;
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
      stateDir: this.#stateDir, handledErrorTurnIds: this.#handledErrorTurnIds,
      canFailoverTurnError: (target, settled, err) =>
        Boolean(this.findFailoverForTracker(target, settled, err.code, err.message)) ||
        canAttemptAgyAccountFailover(target as PooledScopeSession, settled, `${err.code} ${err.message}`, this.#engineService),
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
  get engineService(): EngineService | undefined { return this.#engineService; }
  get enforceClaudeAvailability(): boolean { return this.#enforceClaudeAvailability; }
  get routeSourceAvailabilityCheck() { return createEngineRouteSourceAvailabilityChecker(this.#engineService); }

  setOnTurnCompleted(cb: PartnerSessionPoolOptions['onTurnCompleted']): void { this.#hooks.onTurnCompleted = cb; }
  setPermissionPolicy(policy: PermissionPolicy): void { this.#permissionPolicy = policy; }
  setEngineService(engineService: EngineService): void { this.#engineService = engineService; }
  setCrossHarnessSwitchHandler(cb: CrossHarnessSwitchHandler): void { this.#hooks.crossHarnessSwitchHandler = cb; }
  setFailoverPromptAssembler(cb: FailoverPromptAssembler): void { this.#hooks.failoverPromptAssembler = cb; }
  setOnSyncAgyModelTier(cb: AgyModelTierSyncHook): void { this.#hooks.onSyncAgyModelTier = cb; }
  setOnScopeIdleAfterSettle(cb: (pooled: PooledScopeSession) => void | Promise<void>): void { this.#hooks.onScopeIdleAfterSettle = cb; }
  setOnDispatchTurnSettled(cb: (input: { conversationId: string; threadId: string | null; partnerId: string; outcome: 'completed' | 'error'; summary: string }) => void): void { this.#hooks.onDispatchTurnSettled = cb; }
  setLaunchSpecResolver(resolver: (input: { conversationId: string; partnerId: string; harness: HarnessId }) => SessionLaunchSpec | undefined): void { this.#hooks.launchSpecResolver = resolver; }
  reloadPartners(): Promise<RegisteredPartnerRecord[]> { return this.#registry.reloadPartners(); }
  setPartnerDefaultHarness(partnerId: string, harness: HarnessId): Promise<RegisteredPartnerRecord> { return this.#registry.setPartnerDefaultHarness(partnerId, harness); }
  compilePartner(partnerId: string, harness: HarnessId, targetWorkspaceRoot?: string): Promise<CompiledPartnerArtifact> { return this.#registry.compilePartner(partnerId, harness, targetWorkspaceRoot); }

  getActiveRouteHarness(conversationId: string, threadId: string | null, partnerId: string, modelOverride?: string): HarnessId | undefined {
    const active = this.#activeRouteTargets.get(buildScopeKey(conversationId, threadId, partnerId));
    if (!active || active.routeModelId !== modelOverride) return undefined;
    return !this.routeSourceAvailabilityCheck || this.routeSourceAvailabilityCheck(active.target) ? active.target.engine : undefined;
  }

  clearScopeExternalSessionBinding(conversationId: string, partnerId: string, nextHarness: HarnessId, threadId?: string | null): void {
    clearPersistedScopeExternalSession(this.#store, conversationId, partnerId, nextHarness, threadId);
    const prefix = `${conversationId}::`;
    for (const key of [...this.#activeRouteTargets.keys()]) if (key.startsWith(prefix)) this.#activeRouteTargets.delete(key);
  }

  async closeConversationSessions(conversationId: string, reason: TurnInterruptReason = 'session_closed'): Promise<void> {
    for (const [scopeKey, pooled] of [...this.#sessions.entries()]) if (pooled.conversationId === conversationId) await this.closeScopeSession(scopeKey, reason);
  }
  async closeIdleSessionsByExternalId(externalSessionId: string, excludeScopeKey?: string): Promise<void> {
    const trimmed = externalSessionId.trim(); if (!trimmed) return;
    for (const [key, pooled] of [...this.#sessions.entries()]) {
      if (key !== excludeScopeKey && pooled.handle.externalSessionId === trimmed && isPooledSessionIdle(pooled)) await this.closeScopeSession(key);
    }
  }

  retireAgyAccountSessions(accountId: string): Promise<number> { return retirePooledAgyAccountSessions({ sessions: this.#sessions, closeScopeSession: (k) => this.closeScopeSession(k) }, accountId); }
  hasMismatchedSessionHarness(conversationId: string, targetHarness: HarnessId): boolean {
    for (const p of this.#sessions.values()) if (p.conversationId === conversationId && p.handle.getState().state !== 'closed' && p.harness !== targetHarness) return true;
    return false;
  }

  setIdleClock(now: () => number): void { this.#idleClock = now; }
  listIdleReleaseCandidates(nowMs = this.#idleClock()): PrimaryIdleCandidate[] {
    return collectPrimaryIdleCandidates({ sessions: this.#sessions.values(), idleMeta: this.#idleMeta, store: this.#store, nowMs });
  }
  listLiveDaemonSessionIds(): string[] { return [...this.#sessions.values()].filter((s) => s.handle.getState().state !== 'closed').map((s) => s.handle.sessionId); }
  closeIdleScopeSession(scopeKey: string, expectedTurnGeneration: number): Promise<boolean> {
    return closeIdleScopeSessionIfStillIdle({ sessions: this.#sessions, idleMeta: this.#idleMeta, orchestration: this.#orchestration, scopeKey, expectedTurnGeneration, closeScopeSession: (k) => this.closeScopeSession(k) });
  }
  listActiveTurnSnapshots(conversationId?: string) { return buildActiveTurnSnapshots(this.#sessions.values(), conversationId); }
  getBusyScopeDaemonSessionId(conversationId: string, threadId: string | null, partnerId: string): string | undefined { const p = this.#sessions.get(buildScopeKey(conversationId, threadId, partnerId)); return p && !isPooledSessionIdle(p) ? p.handle.sessionId : undefined; }
  listConversationSessions(conversationId: string): readonly PooledScopeSession[] { return [...this.#sessions.values()].filter((s) => s.conversationId === conversationId && s.handle.getState().state !== 'closed'); }
  drainScopeIfIdle(scopeKey: string): boolean { const p = this.#sessions.get(scopeKey); if (!p || !isPooledSessionIdle(p)) return false; this.scheduleNextQueuedDrain(p); return true; }
  updateConversationRuntimeConfig(conversationId: string, patch: SessionRuntimeConfigPatch, resetSessions = false, targetHarness?: HarnessId): Promise<void> {
    return updateConversationSessionsConfig({ sessions: this.#sessions, activeRouteTargets: this.#activeRouteTargets, conversationId, patch, resetSessions, targetHarness, closeScopeSession: (k) => this.closeScopeSession(k) });
  }
  async invalidatePartnerCache(partnerId: string, closeAllForPartner = false): Promise<void> {
    this.#registry.invalidatePartner(partnerId);
    for (const [k, p] of [...this.#sessions.entries()]) if (p.partnerId === partnerId && (closeAllForPartner || isPooledSessionIdle(p))) await this.closeScopeSession(k);
  }
  invalidateIdleDependents(changedPartnerId: string): Promise<void> {
    return invalidateDependentScopeSessions({ sessions: this.#sessions, registry: this.#registry, changedPartnerId, closeScopeSession: (k) => this.closeScopeSession(k) });
  }

  async ensureBrokerClient(): Promise<SessionRunnerBrokerClient> {
    if (this.#closed) throw new Error('PartnerSessionPool is closed.');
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
      emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage, stateDir: this.#stateDir,
    });
  }

  private registerPooledSession(session: Omit<PooledScopeSession, 'unsubscribe'>, afterSeq?: number, releaseAgyLease?: () => void): PooledScopeSession {
    const pooled: PooledScopeSession = { ...session, unsubscribe: () => {} };
    bindPooledAgyLease(pooled, releaseAgyLease);
    this.#sessions.set(pooled.scopeKey, pooled);
    this.#daemonIdToScopeKey.set(pooled.handle.sessionId, pooled.scopeKey);
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock());
    pooled.unsubscribe = pooled.handle.subscribe((ev) => this.#handleEvent(pooled, ev), afterSeq !== undefined ? { afterSeq } : undefined);
    return pooled;
  }

  private attachReconciledSession(reg: ReconciledSessionRegistration, lastPersistedSeq: number): void {
    const releaseAgyLease = reg.harness === 'agy' && reg.agyAccountId ? this.#engineService?.agyAccountPool.acquireLease(reg.agyAccountId) : undefined;
    this.registerPooledSession({
      scopeKey: reg.scopeKey, conversationId: reg.conversationId, threadId: reg.threadId, partnerId: reg.partnerId,
      harness: reg.harness, cwd: reg.cwd, permissionPolicy: this.#permissionPolicy, agyAccountId: reg.agyAccountId,
      handle: reg.handle, activeTurn: reg.activeTurn, draining: false,
      runtimeMcpToken: deriveRuntimeSessionToken(reg.conversationId, reg.partnerId),
    }, lastPersistedSeq, releaseAgyLease);
  }

  ensureScopeSession(input: EnsureScopeSessionInput): Promise<PooledScopeSession> {
    return ensureOrOpenScopeSession({
      input, scopeKey: buildScopeKey(input.conversationId, input.threadId, input.partnerId),
      sessions: this.#sessions, activeRouteTargets: this.#activeRouteTargets, smartRouteStore: this.#smartRouteStore,
      registry: this.#registry, runtimeMcpHost: this.#runtimeMcpHost, blackboardStore: this.#blackboardStore, store: this.#store,
      engineService: this.#engineService, enforceClaudeAvailability: this.#enforceClaudeAvailability, permissionPolicy: this.#permissionPolicy, sessionLeasePolicy: this.#sessionLeasePolicy, defaultStartupModel: this.#defaultStartupModelProvider?.(),
      launchSpec: input.launchOverride ? { ...this.#hooks.launchSpecResolver?.(input), ...input.launchOverride } : this.#hooks.launchSpecResolver?.(input), onSyncAgyModelTier: this.#hooks.onSyncAgyModelTier,
      compilePartner: (p, h, cwd) => this.compilePartner(p, h, cwd), openHandle: (h, req) => this.openHandle(h, req),
      closeScopeSession: (k) => this.closeScopeSession(k), registerPooledSession: (s, seq, rel) => this.registerPooledSession(s, seq, rel),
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
      deliveryMode: input.deliveryMode, target: this.createDeliveryTarget(pooled, input.handoffId, undefined, routeState),
      targetIsLead: input.targetIsLead, ...(input.messageId ? { messageId: input.messageId } : {}),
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
  async abortSession(daemonSessionId: string): Promise<void> {
    const pooled = this.requirePooledByDaemonId(daemonSessionId);
    this.persistInterrupt(pooled, 'aborted');
    await pooled.handle.abort();
  }
  respondPermission(requestId: string, input: { optionId?: string; cancelled?: boolean; answers?: Record<string, string>; customText?: string }): Promise<PermissionTicketRecord> {
    return respondScopePermissionTicket({
      store: this.#store, daemon: this.#daemon, emitStreamEvent: this.#emitStreamEvent, requestId, input,
      getPooledByDaemonId: (id) => { const k = this.#daemonIdToScopeKey.get(id); return k ? this.#sessions.get(k) : undefined; },
    });
  }

  closeScopeSession(scopeKey: string, reason: TurnInterruptReason = 'session_closed'): Promise<void> {
    this.persistInterrupt(this.#sessions.get(scopeKey), reason);
    return disposePooledSession({
      scopeKey, sessions: this.#sessions, idleMeta: this.#idleMeta, daemonIdToScopeKey: this.#daemonIdToScopeKey,
      runtimeMcpHost: this.#runtimeMcpHost, isBrokerBacked: this.isBrokerBacked, daemon: this.#daemon, engineService: this.#engineService,
    });
  }

  private persistInterrupt(target: PooledScopeSession | undefined, reason: TurnInterruptReason): void {
    if (!target?.activeTurn) return;
    persistInterruptedTurnIfNeeded({ target, reason, appendChatMessage: this.#appendChatMessage, emitStreamEvent: this.#emitStreamEvent, store: this.#store, handledErrorTurnIds: this.#handledErrorTurnIds });
  }

  async closeAll(options?: DaemonStopOptions): Promise<void> {
    this.#closed = true;
    const res = await disposeAllPooledSessions({
      sessions: this.#sessions, idleMeta: this.#idleMeta, daemonIdToScopeKey: this.#daemonIdToScopeKey,
      runtimeMcpHost: this.#runtimeMcpHost, brokerClient: this.#brokerClient, daemon: this.#daemon, engineService: this.#engineService, options,
    });
    if (res.clearedBroker) this.#brokerClient = undefined;
  }
  async resetBrokerConnection(killSessions = true): Promise<void> {
    for (const k of [...this.#sessions.keys()]) await this.closeScopeSession(k).catch(() => {});
    this.#sessions.clear(); this.#idleMeta.clear(); this.#daemonIdToScopeKey.clear();
    const client = this.#brokerClient; this.#brokerClient = undefined; this.#brokerConnectPromise = undefined;
    if (client) await (killSessions ? client.shutdownBroker({ killSessions: true }) : client.closeClientOnly());
  }

  private requirePooledByDaemonId(daemonSessionId: string): PooledScopeSession {
    const scopeKey = this.#daemonIdToScopeKey.get(daemonSessionId);
    const pooled = scopeKey ? this.#sessions.get(scopeKey) : undefined;
    if (!pooled) throw new Error(`Daemon session not found: ${daemonSessionId}`);
    return pooled;
  }

  private createTurnRouteState(pooled: PooledScopeSession, input: DispatchScopeInput): TurnRouteAttemptState | undefined {
    const routeModelId = input.routeModelId ?? resolveEffectiveRoutingModel({ convModelOverride: this.#store.getConversationRuntimeConfig(input.conversationId)?.modelOverride, partnerDefaultModel: this.#store.getPartner(input.partnerId)?.defaultModel, defaultStartupModel: this.#defaultStartupModelProvider?.() });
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
      steerActiveTurn: (text: string, attachments?: readonly ImageAttachment[]) => pooled.handle.steer(attachments && attachments.length > 0 ? { text, attachments } : { text }),
      requestSafeStop: async () => { if (pooled.activeTurn === null && pooled.handle.getState().state !== 'running') return 'no-active-turn'; await pooled.handle.abort(); return 'requested'; },
    };
  }

  private startBackgroundTurn(
    pooled: PooledScopeSession, text: string, handoffIds: string[], waiters: TurnWaiter[],
    attachments?: readonly ImageAttachment[], routeState?: TurnRouteAttemptState, attemptedAgyAccounts?: ReadonlySet<string>,
  ): void {
    const tracker = createActiveTurnTracker({ handoffIds, waiters });
    if (routeState) setTurnRouteAttemptState(tracker, routeState);
    recordAgyTurnDispatchMeta(tracker, text, attachments, routeState, attemptedAgyAccounts);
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
    const details = resolveSendPromptErrorDetails(pooled.harness, err);
    if (pooled.harness === 'agy') recordPassiveAgyAccountFailure(this.#engineService?.agyAccountPool, pooled.agyAccountId, details.message);
    const failover = this.findFailoverForTracker(pooled, tracker, details.code, details.message);
    if (failover) { void this.executeRouteFailover(pooled, tracker, failover); return; }
    const emitFail = () => {
      emitTurnErrorAndPersist({ emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage, target: pooled, turnId: tracker.turnId, ...details, handledErrorTurnIds: this.#handledErrorTurnIds });
      this.onTurnSettled(pooled, tracker, { kind: 'error', summary: `[${details.code}] ${details.message}` });
    };
    if (!this.tryAgyFailover(pooled, tracker, details.message, emitFail)) emitFail();
  }

  private tryAgyFailover(pooled: PooledScopeSession, settled: ActiveTurnTracker | null, errMsg: string, onNotHandled: () => void): boolean {
    return tryScheduleAgyAccountFailover({
      store: this.#store, engineService: this.#engineService, settled, handledErrorTurnIds: this.#handledErrorTurnIds,
      emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage, failoverPromptAssembler: this.#hooks.failoverPromptAssembler,
      closeScopeSession: (k) => this.closeScopeSession(k), ensureScopeSession: (i) => this.ensureScopeSession(i),
      startBackgroundTurn: (p, txt, hIds, w, att, rs, attAcc) => this.startBackgroundTurn(p, txt, hIds, w, att, rs, attAcc),
      failSettledTurn: (s, m) => this.failSettledTurn(s, m), scheduleNextQueuedDrain: (p) => this.scheduleNextQueuedDrain(p),
    }, pooled, errMsg, onNotHandled);
  }
  private findFailoverForTracker(_target: Pick<ScopeTurnTarget, 'scopeKey'>, settled: ActiveTurnTracker | null, code: string, message: string): { state: TurnRouteAttemptState; nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget } | null {
    const state = getTurnRouteAttemptState(settled);
    const match = findNextRouteFailoverTarget(state, this.#smartRouteStore.listRoutes(), { code, message }, this.routeSourceAvailabilityCheck);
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
    const err = new Error(summary); for (const w of settled.waiters) w.reject(err);
  }

  private handleSettledTurnError(
    pooled: PooledScopeSession, settled: ActiveTurnTracker,
    outcome: { summary: string; code?: string; message?: string; failoverHandled?: boolean; reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics },
  ): boolean {
    if (!outcome.failoverHandled) { this.failSettledTurn(settled, outcome.summary); return false; }
    const failover = this.findFailoverForTracker(pooled, settled, outcome.code ?? '', outcome.message ?? outcome.summary);
    if (failover) { void this.executeRouteFailover(pooled, settled, failover); return true; }
    const agyErrMsg = outcome.message ?? outcome.summary;
    const onFail = () => {
      emitTurnErrorAndPersist({ emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage, target: pooled, turnId: settled.turnId, code: outcome.code ?? 'TURN_ERROR', message: agyErrMsg, reauthRequired: outcome.reauthRequired, reauthKind: outcome.reauthKind, authDiagnostics: outcome.authDiagnostics, handledErrorTurnIds: this.#handledErrorTurnIds });
      this.failSettledTurn(settled, outcome.summary); this.scheduleNextQueuedDrain(pooled);
    };
    if (this.tryAgyFailover(pooled, settled, agyErrMsg, onFail)) return true;
    this.failSettledTurn(settled, outcome.summary);
    return false;
  }

  private onTurnSettled(
    pooled: PooledScopeSession, settled: ActiveTurnTracker | null,
    outcome: { kind: 'completed'; replyText: string; suppressedNoReply: boolean } | { kind: 'error'; summary: string; code?: string; message?: string; failoverHandled?: boolean; reauthRequired?: boolean; reauthKind?: AgyReauthKind; authDiagnostics?: AgyAuthErrorDiagnostics },
  ): void {
    touchScopeIdleMeta(this.#idleMeta, pooled.scopeKey, this.#idleClock());
    recordPassiveAgySettledOutcome(this.#engineService?.agyAccountPool, pooled, outcome);
    if (settled) {
      if (outcome.kind === 'completed') {
        this.#hooks.onTurnCompleted?.({ conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId, harness: pooled.harness, settled, replyText: outcome.replyText, suppressedNoReply: outcome.suppressedNoReply });
        settleScopeHandoffs(this.#store, this.#emitStreamEvent, settled.handoffIds, 'completed', outcome.suppressedNoReply ? 'NO_REPLY' : outcome.replyText.trim());
        for (const w of settled.waiters) w.resolve({ replyText: outcome.replyText, suppressedNoReply: outcome.suppressedNoReply });
      } else if (this.handleSettledTurnError(pooled, settled, outcome)) {
        return;
      }
    }
    const dispatchSummary = outcome.kind === 'completed' ? (outcome.suppressedNoReply ? 'NO_REPLY' : outcome.replyText.trim()) : outcome.summary;
    this.#hooks.onDispatchTurnSettled?.({ conversationId: pooled.conversationId, threadId: pooled.threadId, partnerId: pooled.partnerId, outcome: outcome.kind, summary: dispatchSummary });
    this.scheduleNextQueuedDrain(pooled);
  }

  private scheduleNextQueuedDrain(pooled: PooledScopeSession): void {
    const drained = this.#orchestration.drainNextForRecipient(pooled.scopeKey);
    if (!drained) { queueMicrotask(() => { void this.#hooks.onScopeIdleAfterSettle?.(pooled); }); return; }
    pooled.draining = true;
    const meta = this.#queuedMetaByMsgId.get(drained.message.messageId);
    this.#queuedMetaByMsgId.delete(drained.message.messageId);
    queueMicrotask(() => {
      runDrainedQueuedTurn({
        pooled, formattedText: drained.formattedText, attachments: drained.message.attachments, meta,
        queuedMessageId: drained.message.messageId, store: this.#store, emitStreamEvent: this.#emitStreamEvent, appendChatMessage: this.#appendChatMessage,
        startBackgroundTurn: (p, txt, hIds, w, att, rs, attAcc) => this.startBackgroundTurn(p, txt, hIds, w, att, rs, attAcc),
      });
    });
  }
}
