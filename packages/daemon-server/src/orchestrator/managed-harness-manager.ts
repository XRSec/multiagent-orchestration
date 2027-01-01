/**
 * Purpose: Lifecycle manager for Broker-managed child harness runs, warm idle pooling, SSE/SQLite sync, MCP tool bridge, and reattach.
 * Context: Bridges DaemonServiceFacade, RuntimeMcpHost tools.*, SessionRunnerBrokerClient, and ManagedHarnessStore.
 * Exports/Usage: Export ManagedHarnessManager and ManagedHarnessManagerOptions from './managed-harness-manager.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/managed-harness-store.ts, ./managed-harness-helpers.ts.
 */
import path from 'node:path';
import type { BrokerSessionDescriptor, HarnessSessionHandle, ImageAttachment, ManagedHarnessToolBridge, NormalizedTurnEvent, PassiveModelsConfig, PermissionResponseInput, SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import { createManagedRunSyncCoordinator, toSlimManagedHarnessRun, type ContinueManagedHarnessOptions, type ContinueManagedHarnessResult, type DaemonManagedHarnessFacade, type DaemonStopOptions, type ListManagedHarnessesOptions, type ManagedHarnessRunRecord, type ManagedRunSyncCoordinator, type ModelsCatalogResponse, type SmartRouteRecord, type SpawnManagedHarnessInput, type SteerManagedHarnessOptions, type SteerManagedHarnessResult, type WorkbenchSettings } from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { buildManagedHarnessToolBridge, continueManagedHarnessRun, type InPlaceContinuationPlan } from './managed-harness-continue.ts';
import { abortDetachedBrokerSession, acquireManagedAgyLease, applyTurnEventToRun, buildAbortedRunRecord, buildFailedRunRecord, buildInitialManagedHarnessRecord, buildManagedChildArtifact, buildManagedOpenSessionRequest, extractTouchedFilesFromRun, handleManagedRunFailure, isTransientBrokerDisconnectError, mergeAttachedRunMetadata, rebuildRunFromReplayEvents, releaseManagedAgyLease, resolveManagedHarnessModelAndEnv, settleReplayedRun, waitSingleManagedRun } from './managed-harness-helpers.ts';
import { maybeMaterializeAgyChildArtifact } from './agy-child-materializer.ts';
import { clearManagedAgyFailoverContext, handleManagedAgyTurnEventFailover, registerManagedAgyFailoverContext, type ManagedAgyFailoverRetryState } from './managed-harness-failover.ts';
import { managedLaunchFailure } from './managed-route-failover.ts';
import { type ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import { bridgeManagedPermissionEvent, cancelPendingManagedPermissionTickets, respondActiveManagedPermission } from './managed-harness-permission-bridge.ts';
import { discardIdleManagedEntry, ManagedHarnessIdlePool, prepareIdleHandleForHotSwitch, type ManagedHarnessProcessIdentity } from './managed-harness-idle-pool.ts';
import { buildProcessIdentityFromModel, buildProcessIdentityFromRun, buildResumedInPlaceRunRecord, evaluateContinuationPlan, prepareManagedSpawnContext, resolveManagedContinuationTargetModel, type PrepareManagedSpawnDeps } from './managed-harness-reroute.ts';
import { releaseScoutReadonlyBinding } from './scout-readonly-binding.ts';
import { attachManagedChildMcpBindings, type WorkerAskLeadBridgeFactory } from './worker-ask-lead-binding.ts';
import type { RuntimeMcpHost } from './runtime-mcp-host.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';

const DEFAULT_WAIT_TIMEOUT_MS = 45_000; const TAIL_THINKING_CHARS = 4_000; const TAIL_TEXT_CHARS = 8_000; const RECENT_TOOL_CALL_LIMIT = 12;

export interface ManagedHarnessManagerOptions {
  readonly managedStore: ManagedHarnessStore;
  readonly sqliteStore: DaemonSqliteStore;
  readonly workspaceRoot: string;
  readonly partnersRootDir?: string;
  readonly bundledPartnersDir?: string;
  readonly stateDir?: string;
  readonly getBrokerClient: () => Promise<SessionRunnerBrokerClient>;
  readonly emitStreamEvent: StreamEmitter;
  readonly engineService?: EngineService;
  readonly enforceClaudeAvailability?: boolean;
  readonly getSettings?: () => WorkbenchSettings;
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly getCachedCatalog?: () => ModelsCatalogResponse | undefined;
  readonly getPartnerPassiveModels?: (partnerId: string) => PassiveModelsConfig | undefined;
  readonly runtimeMcpHost?: RuntimeMcpHost;
  readonly workerAskLeadBridgeFactory?: WorkerAskLeadBridgeFactory;
  readonly idleTtlMs?: number;
  readonly maxIdleHandles?: number;
  readonly onRunSettled?: (run: ManagedHarnessRunRecord, touchedFiles: readonly string[]) => void;
}

export interface ManagedHarnessToolBridgeContext { readonly conversationId: string; readonly threadId: string | null; readonly partnerId: string; readonly cwd?: string; }
interface ActiveRunEntry { handle: HarnessSessionHandle; unsubscribe: () => void; releaseAgyLease?: () => void; }
const isTerminalStatus = (status: ManagedHarnessRunRecord['status']): boolean => status !== 'running';
const steerPayload = (text: string, options?: { attachments?: readonly ImageAttachment[] }) => options?.attachments?.length ? { text, attachments: options.attachments } : { text };

export class ManagedHarnessManager implements DaemonManagedHarnessFacade {
  readonly #opts: ManagedHarnessManagerOptions;
  readonly #activeRuns = new Map<string, ActiveRunEntry>();
  readonly #waiters = new Map<string, Set<(run: ManagedHarnessRunRecord) => void>>();
  readonly #notifiedSettledRunIds = new Set<string>();
  readonly #scoutUnbinds = new Map<string, () => void>();
  readonly #pendingSteers = new Map<string, Array<{ text: string; attachments?: readonly ImageAttachment[] }>>();
  readonly #agyFailoverStates = new Map<string, ManagedAgyFailoverRetryState>();
  readonly #runIdentities = new Map<string, ManagedHarnessProcessIdentity>();
  readonly #sync: ManagedRunSyncCoordinator;
  readonly #idlePool: ManagedHarnessIdlePool;
  #workerAskLeadBridgeFactory?: WorkerAskLeadBridgeFactory;
  #closing = false;

  constructor(options: ManagedHarnessManagerOptions) {
    this.#opts = options; this.#workerAskLeadBridgeFactory = options.workerAskLeadBridgeFactory;
    this.#idlePool = new ManagedHarnessIdlePool({ ttlMs: options.idleTtlMs, maxEntries: options.maxIdleHandles });
    this.#sync = createManagedRunSyncCoordinator({
      persistRun: (rec) => this.#opts.managedStore.upsertRun(rec),
      emitSlimRun: (slim) => this.#opts.emitStreamEvent({
        conversationId: slim.parentConversationId, threadId: slim.parentThreadId,
        timestamp: slim.updatedAt, payload: { type: 'managed_harness_updated', run: slim },
      }),
    });
  }
  setWorkerAskLeadBridgeFactory(factory?: WorkerAskLeadBridgeFactory): void { this.#workerAskLeadBridgeFactory = factory; }

  #withIdleFlag(r: ManagedHarnessRunRecord): ManagedHarnessRunRecord { return this.#idlePool.has(r.runId) ? { ...r, warmIdle: true } : r; }
  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] {
    return this.#sync.overlayRuns(this.#opts.managedStore.listRuns(conversationId), conversationId, false).map((r) => this.#withIdleFlag(r));
  }
  listManagedHarnessesSlim(conversationId?: string, options?: ListManagedHarnessesOptions): ManagedHarnessRunRecord[] {
    const rows = this.#opts.managedStore.listRunsSlim(conversationId, options);
    return (options?.status ? rows : this.#sync.overlayRuns(rows, conversationId, true)).map((r) => this.#withIdleFlag(r));
  }
  listRunningManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] {
    return this.#sync.overlayRunning(this.#opts.managedStore.listRunsSlim(conversationId, { status: 'running', limit: 200 }), conversationId);
  }
  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined {
    const run = this.#sync.getCached(runId) ?? this.#opts.managedStore.getRun(runId);
    return run ? this.#withIdleFlag(run) : undefined;
  }
  respondManagedPermission(daemonSessionId: string, payload: PermissionResponseInput): Promise<boolean> {
    return respondActiveManagedPermission(this.#activeRuns, daemonSessionId, payload);
  }

  async spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord> {
    const ctx = prepareManagedSpawnContext(this.#spawnPrepDeps(), input);
    if (ctx.dup) return this.#awaitOrReturnRun(ctx.dup.runId, ctx.dup, ctx.effectiveInput.wait, ctx.effectiveInput.timeoutMs);
    const initial = buildInitialManagedHarnessRecord(ctx.effectiveInput, ctx);
    registerManagedAgyFailoverContext(this.#agyFailoverStates, initial, ctx.effectiveInput, ctx);
    this.#persistAndEmit(initial, true);
    try {
      await this.#openAndStartRun(initial, ctx.effectiveInput, ctx);
    } catch (err) {
      if (!this.#handleAsyncPromptFailure(initial.runId, err, initial)) throw err;
    }
    return this.#awaitOrReturnRun(initial.runId, initial, ctx.effectiveInput.wait, ctx.effectiveInput.timeoutMs);
  }

  #spawnPrepDeps(): PrepareManagedSpawnDeps {
    return {
      sqliteStore: this.#opts.sqliteStore, workspaceRoot: this.#opts.workspaceRoot,
      partnersRootDir: this.#opts.partnersRootDir, bundledPartnersDir: this.#opts.bundledPartnersDir,
      stateDir: this.#opts.stateDir, engineService: this.#opts.engineService,
      enforceClaudeAvailability: this.#opts.enforceClaudeAvailability, getSettings: this.#opts.getSettings,
      getSmartRoutes: this.#opts.getSmartRoutes, getCachedCatalog: this.#opts.getCachedCatalog,
      getPartnerPassiveModels: this.#opts.getPartnerPassiveModels, listRuns: (id) => this.listManagedHarnessesSlim(id, { limit: 50 }),
    };
  }

  async #awaitOrReturnRun(
    runId: string, fallback: ManagedHarnessRunRecord, wait?: boolean, timeoutMs?: number,
  ): Promise<ManagedHarnessRunRecord> {
    if (wait) {
      const [settled] = await this.waitManagedHarnesses([runId], timeoutMs);
      if (settled) return settled;
    }
    return this.getManagedHarness(runId) ?? fallback;
  }

  #handleAsyncPromptFailure(runId: string, err: unknown, attempt?: ManagedHarnessRunRecord): boolean {
    const current = this.getManagedHarness(runId) ?? attempt;
    if (!current || current.status !== 'running') return false;
    if (attempt && current.daemonSessionId !== attempt.daemonSessionId) return true;
    if (current.routeSourceKey && !this.#closing && !isTransientBrokerDisconnectError(err)) {
      if (this.#tryFailover(runId, current, managedLaunchFailure(err), new Date().toISOString())) return true;
    }
    handleManagedRunFailure({ closing: this.#closing, err, current, engineService: this.#opts.engineService,
      persistAndEmit: (r) => this.#persistAndEmit(r, true), cleanupActiveRun: (close) => this.#cleanupActiveRun(runId, close) });
    return false;
  }

  async steerManagedHarness(
    runId: string, text: string, options?: SteerManagedHarnessOptions,
  ): Promise<SteerManagedHarnessResult> {
    const existing = this.getManagedHarness(runId);
    if (!existing) throw new Error(`Managed harness run "${runId}" not found.`);
    const active = this.#activeRuns.get(runId);
    if (existing.status !== 'running' || !active) {
      return { runId, ok: false, outcome: 'not_running', reason: `Run status is ${existing.status}` };
    }
    const payload = steerPayload(text, options);
    const res = await active.handle.steer(payload);
    if (res.outcome === 'fallback_queued' && options?.queueOnFallback !== false) {
      const queue = this.#pendingSteers.get(runId) ?? [];
      queue.push(payload);
      this.#pendingSteers.set(runId, queue);
    }
    return { runId, ok: true, outcome: res.outcome, ...(res.reason ? { reason: res.reason } : {}) };
  }

  continueManagedHarness(runId: string, text: string, options?: ContinueManagedHarnessOptions): Promise<ContinueManagedHarnessResult> {
    const existing = this.getManagedHarness(runId);
    const parentConv = existing ? this.#opts.sqliteStore.getConversation(existing.parentConversationId) : undefined;
    if (parentConv && parentConv.trashedAt !== null) throw new Error(`[CONVERSATION_TRASHED] Cannot continue managed harness for trashed conversation "${parentConv.id}".`);
    return continueManagedHarnessRun({
      getRun: (id) => this.getManagedHarness(id), steerRun: (id, t, o) => this.steerManagedHarness(id, t, o), spawnRun: (inp) => this.spawnManagedHarness(inp),
      evaluatePlan: (run, t, o) => this.#evaluateRunPlan(run, t, o), resumeInPlace: (run, t, plan, o) => this.#resumeInPlaceRun(run, t, plan, o), evictIdle: (id) => this.#idlePool.evict(id, true),
    }, runId, text, options);
  }

  #evaluateRunPlan(run: ManagedHarnessRunRecord, text: string, options?: ContinueManagedHarnessOptions) {
    return evaluateContinuationPlan({
      run, text, options, idleEntry: this.#idlePool.peek(run.runId),
      existingBinaryPathOverride: this.#runIdentities.get(run.runId)?.binaryPathOverride
        ?? this.#opts.engineService?.getBinaryPathOverride(run.harness),
      touchedFiles: extractTouchedFilesFromRun(run),
      resolveTargetModel: (overrides) => resolveManagedContinuationTargetModel(this.#spawnPrepDeps(), run, overrides),
      engineService: this.#opts.engineService, smartRoutes: this.#opts.getSmartRoutes?.(),
    });
  }

  async #resumeInPlaceRun(
    run: ManagedHarnessRunRecord, text: string, plan: InPlaceContinuationPlan, options?: ContinueManagedHarnessOptions,
  ): Promise<ContinueManagedHarnessResult | null> {
    const entry = this.#idlePool.take(run.runId);
    if (!entry) return null;
    const ready = !this.#closing && entry.handle.getState().state !== 'closed'
      && (plan.tier !== 'in_place_hot_switch' || await prepareIdleHandleForHotSwitch(entry, plan.targetModel, plan.targetEffort));
    if (!ready) { discardIdleManagedEntry(entry); return null; }
    const afterSeq = entry.handle.getState().latestSeq ?? 0;
    const releaseAgyLease = acquireManagedAgyLease(this.#opts.engineService, entry.identity.agyAccountId ?? undefined);
    if (entry.scoutUnbind) this.#scoutUnbinds.set(run.runId, entry.scoutUnbind);
    const unsubscribe = entry.handle.subscribe((ev) => this.#onTurnEvent(run.runId, ev), { afterSeq });
    this.#activeRuns.set(run.runId, { handle: entry.handle, unsubscribe, releaseAgyLease });
    this.#notifiedSettledRunIds.delete(run.runId);
    const resumed = buildResumedInPlaceRunRecord(run, text, plan, new Date().toISOString(), options);
    this.#persistAndEmit(resumed, true);
    void entry.handle.sendPrompt(steerPayload(text, options)).catch((err: unknown) => this.#handleAsyncPromptFailure(run.runId, err, resumed));
    return { outcome: 'continued', continuationTier: plan.tier, runId: run.runId, run: resumed };
  }

  async abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord> {
    const existing = this.getManagedHarness(runId);
    if (!existing) throw new Error(`Managed harness run "${runId}" not found.`);
    const active = this.#activeRuns.get(runId);
    const hasIdle = this.#idlePool.has(runId);
    if (isTerminalStatus(existing.status) && !active && !hasIdle) return existing;
    const aborted = isTerminalStatus(existing.status) ? existing : buildAbortedRunRecord(existing);
    if (!isTerminalStatus(existing.status)) this.#persistAndEmit(aborted, true);
    if (active) await active.handle.abort().catch(() => undefined);
    else if (existing.daemonSessionId && !hasIdle) await abortDetachedBrokerSession(this.#opts.getBrokerClient, existing.daemonSessionId);
    this.#cleanupActiveRun(runId, true);
    this.#idlePool.evict(runId, true);
    return aborted;
  }

  async abortConversationHarnesses(conversationId: string): Promise<number> {
    let count = 0;
    for (const run of this.listManagedHarnessesSlim(conversationId, { limit: 200 })) {
      if (run.status === 'running' || this.#activeRuns.has(run.runId)) { await this.abortManagedHarness(run.runId).catch(() => undefined); count += 1; }
      else if (this.#idlePool.has(run.runId)) {
        await Promise.resolve(this.#idlePool.evict(run.runId, true)).catch(() => undefined);
        this.#opts.emitStreamEvent({ conversationId: run.parentConversationId, threadId: run.parentThreadId, timestamp: new Date().toISOString(), payload: { type: 'managed_harness_updated', run: toSlimManagedHarnessRun(run, { keepLatestToolCall: true }) } });
        count += 1;
      }
    }
    return count;
  }

  async waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]> {
    if (runIds.length === 0) return [];
    const deadlineMs = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
    await Promise.all(runIds.map((id) => waitSingleManagedRun(id, deadlineMs, (r) => this.getManagedHarness(r), this.#waiters)));
    return runIds.map((id) => this.getManagedHarness(id)).filter((r): r is ManagedHarnessRunRecord => r !== undefined);
  }

  async reconcileRunningHarnesses(): Promise<number> {
    const running = this.#opts.managedStore.listRunningRuns();
    if (running.length === 0) return 0;
    const fetched = await this.#fetchBrokerSessions();
    if (!fetched) return 0;
    let reconciled = 0;
    for (const run of running) {
      if (this.#closing) return reconciled;
      if (this.#activeRuns.has(run.runId)) continue;
      if (await this.#reconcileCandidate(fetched.client, run, fetched.byDaemonId.get(run.daemonSessionId))) reconciled += 1;
    }
    return reconciled;
  }

  async #fetchBrokerSessions(): Promise<{ client: SessionRunnerBrokerClient; byDaemonId: Map<string, BrokerSessionDescriptor> } | null> {
    try {
      const client = await this.#opts.getBrokerClient();
      const descriptors = await client.listSessions();
      return { client, byDaemonId: new Map(descriptors.map((d) => [d.daemonSessionId, d])) };
    } catch (err) {
      if (this.#closing || isTransientBrokerDisconnectError(err)) return null;
      throw err;
    }
  }

  async #reconcileCandidate(client: SessionRunnerBrokerClient, run: ManagedHarnessRunRecord, desc: BrokerSessionDescriptor | undefined): Promise<boolean> {
    if (!desc || desc.state === 'closed') { this.#failMissingSession(run, 'Broker session no longer active after daemon restart'); return false; }
    return this.#reattachSingleRun(client, run, desc);
  }

  createToolBridge(ctx: ManagedHarnessToolBridgeContext): ManagedHarnessToolBridge {
    return buildManagedHarnessToolBridge({
      ctx, recentToolCallLimit: RECENT_TOOL_CALL_LIMIT, tailThinkingChars: TAIL_THINKING_CHARS, tailTextChars: TAIL_TEXT_CHARS,
      spawnManagedHarness: (inp) => this.spawnManagedHarness(inp), waitManagedHarnesses: (ids, ms) => this.waitManagedHarnesses(ids, ms),
      listManagedHarnesses: (id) => this.listManagedHarnessesSlim(id, { limit: 100 }), getManagedHarness: (id) => this.getManagedHarness(id),
      continueManagedHarness: (id, t, o) => this.continueManagedHarness(id, t, o),
      steerManagedHarness: (id, t) => this.steerManagedHarness(id, t), abortManagedHarness: (id) => this.abortManagedHarness(id),
    });
  }

  async closeAll(options?: DaemonStopOptions): Promise<void> {
    this.#closing = true;
    const closeSessions = Boolean(options?.killSessions || options?.shutdownSessions);
    const closers: Array<Promise<void>> = [];
    for (const runId of [...this.#activeRuns.keys()]) { const p = this.#cleanupActiveRun(runId, closeSessions); if (p) closers.push(p); }
    closers.push(this.#idlePool.closeAll());
    await Promise.allSettled(closers);
    this.#sync.dispose();
    this.#pendingSteers.clear(); this.#agyFailoverStates.clear(); this.#runIdentities.clear(); this.#waiters.clear();
    for (const runId of [...this.#scoutUnbinds.keys()]) releaseScoutReadonlyBinding(this.#scoutUnbinds, runId);
  }

  async #openAndStartRun(
    initial: ManagedHarnessRunRecord,
    input: SpawnManagedHarnessInput,
    ctx: { modelInfo: ReturnType<typeof resolveManagedHarnessModelAndEnv>; partnerDef: ResolvedManagedPartnerDefinition | null; extraDirs: readonly string[] },
  ): Promise<HarnessSessionHandle> {
    this.#runIdentities.set(initial.runId, buildProcessIdentityFromModel(ctx.modelInfo));
    const built = buildManagedChildArtifact({
      role: initial.role, harness: initial.harness, resolvedModel: initial.resolvedModel,
      cwd: initial.cwd, workspaceRoot: this.#opts.workspaceRoot, systemPrompt: input.systemPrompt,
      agentName: input.agentName, partnerDef: ctx.partnerDef, extraDirs: ctx.extraDirs,
    });
    const scopedArtifact = await attachManagedChildMcpBindings({
      runtimeMcpHost: this.#opts.runtimeMcpHost, runId: initial.runId, role: initial.role, agentName: input.agentName,
      conversationId: initial.parentConversationId, threadId: initial.parentThreadId, dispatchJobId: input.dispatchJobId,
      workspaceRoot: this.#opts.workspaceRoot, cwd: initial.cwd, artifact: built.artifact, extraDirs: ctx.extraDirs,
      bridgeFactory: this.#workerAskLeadBridgeFactory, unbindRegistry: this.#scoutUnbinds,
    });
    const { sessionMode, useDefaultAgent } = built;
    const artifact = maybeMaterializeAgyChildArtifact({
      runId: initial.runId, artifact: scopedArtifact, sessionMode, useDefaultAgent,
      resolvedModel: initial.resolvedModel, cleanupRegistry: this.#scoutUnbinds,
    });
    const releaseAgyLease = acquireManagedAgyLease(this.#opts.engineService, ctx.modelInfo.agyAccountId);
    try {
      const brokerClient = await this.#opts.getBrokerClient();
      const request = buildManagedOpenSessionRequest({
        initial, input, artifact, sessionMode, useDefaultAgent, modelInfo: ctx.modelInfo,
        stateDir: this.#opts.stateDir ?? path.join(this.#opts.workspaceRoot, '.mbot'),
      });
      const handle = await brokerClient.openSession(request);
      const latest = this.getManagedHarness(initial.runId);
      if (this.#closing || (latest && isTerminalStatus(latest.status))) {
        releaseManagedAgyLease({ releaseAgyLease });
        releaseScoutReadonlyBinding(this.#scoutUnbinds, initial.runId);
        void handle.close().catch(() => undefined);
        return handle;
      }
      const unsubscribe = handle.subscribe((event) => this.#onTurnEvent(initial.runId, event), { afterSeq: 0 });
      this.#activeRuns.set(initial.runId, { handle, unsubscribe, releaseAgyLease });
      if (handle.launchCommand) {
        this.#persistAndEmit({ ...initial, launchCommand: handle.launchCommand, updatedAt: new Date().toISOString() }, true);
      }
      const promptPayload = input.attachments?.length ? { text: input.prompt, attachments: input.attachments } : { text: input.prompt };
      void handle.sendPrompt(promptPayload).catch((err: unknown) => this.#handleAsyncPromptFailure(initial.runId, err, initial));
      return handle;
    } catch (err) {
      if (!this.#activeRuns.has(initial.runId)) { releaseManagedAgyLease({ releaseAgyLease }); releaseScoutReadonlyBinding(this.#scoutUnbinds, initial.runId); }
      throw err;
    }
  }

  #eventRecord(runId: string, current: ManagedHarnessRunRecord, sessionId: string) {
    const active = this.#activeRuns.get(runId);
    if ((active?.handle.sessionId ?? current.daemonSessionId) !== sessionId) return undefined;
    const extId = active?.handle.externalSessionId;
    return extId && extId !== current.externalSessionId ? { ...current, externalSessionId: extId } : current;
  }

  #onTurnEvent(runId: string, event: NormalizedTurnEvent): void {
    const current = this.#sync.getCached(runId) ?? this.#opts.managedStore.getRun(runId);
    if (!current || isTerminalStatus(current.status)) return;
    const withExt = this.#eventRecord(runId, current, event.sessionId);
    if (!withExt) return;
    const eventTs = event.timestamp || new Date().toISOString();
    if (bridgeManagedPermissionEvent({ sqliteStore: this.#opts.sqliteStore, emitStreamEvent: this.#opts.emitStreamEvent }, withExt, this.#activeRuns.get(runId)?.handle, event)) return;
    if (this.#tryFailover(runId, withExt, event, eventTs)) return;
    if (event.kind === 'turn_completed' && this.#tryDispatchQueuedSteer(runId, withExt, eventTs)) return;
    const updated = applyTurnEventToRun(withExt, event, eventTs);
    if (updated !== current) this.#finalizeTurnUpdate(runId, updated);
  }

  #finalizeTurnUpdate(runId: string, updated: ManagedHarnessRunRecord): void {
    if (isTerminalStatus(updated.status)) {
      if (updated.status === 'completed' && !this.#closing) this.#parkCompletedRun(runId, updated);
      else this.#cleanupActiveRun(runId, true);
    }
    this.#persistAndEmit(updated);
  }

  #parkCompletedRun(runId: string, run: ManagedHarnessRunRecord): void {
    this.#pendingSteers.delete(runId);
    clearManagedAgyFailoverContext(this.#agyFailoverStates, runId);
    cancelPendingManagedPermissionTickets({ sqliteStore: this.#opts.sqliteStore, emitStreamEvent: this.#opts.emitStreamEvent }, run);
    const active = this.#activeRuns.get(runId);
    if (!active) { releaseScoutReadonlyBinding(this.#scoutUnbinds, runId); return; }
    this.#activeRuns.delete(runId);
    releaseManagedAgyLease(active);
    active.unsubscribe();
    const scoutUnbind = this.#scoutUnbinds.get(runId);
    if (scoutUnbind) this.#scoutUnbinds.delete(runId);
    const identity = this.#runIdentities.get(runId)
      ?? buildProcessIdentityFromRun(run, this.#opts.engineService?.getBinaryPathOverride(run.harness));
    this.#idlePool.park({ runId, handle: active.handle, identity, scoutUnbind });
  }

  #tryFailover(runId: string, run: ManagedHarnessRunRecord, event: NormalizedTurnEvent | ReturnType<typeof managedLaunchFailure>, nowIso: string): boolean {
    return handleManagedAgyTurnEventFailover({
      runId, run, event, nowIso, closing: this.#closing, engineService: this.#opts.engineService, getSmartRoutes: this.#opts.getSmartRoutes,
      failoverStates: this.#agyFailoverStates, activeRuns: this.#activeRuns, scoutUnbinds: this.#scoutUnbinds,
      getRun: (id) => this.getManagedHarness(id), isClosing: () => this.#closing,
      persistAndEmit: (r) => this.#persistAndEmit(r, true), cleanupActiveRun: (id, c) => this.#cleanupActiveRun(id, c),
      openAndStartRun: (i, inp, ctx) => this.#openAndStartRun(i, inp, ctx),
      handleAsyncPromptFailure: (id, err, fb) => this.#handleAsyncPromptFailure(id, err, fb),
    });
  }

  #tryDispatchQueuedSteer(runId: string, run: ManagedHarnessRunRecord, nowIso: string): boolean {
    const nextSteer = this.#popPendingSteer(runId);
    if (nextSteer === undefined) return false;
    this.#dispatchQueuedSteer(runId, run, nextSteer, nowIso);
    return true;
  }

  async #reattachSingleRun(
    brokerClient: SessionRunnerBrokerClient, run: ManagedHarnessRunRecord, desc: BrokerSessionDescriptor,
  ): Promise<boolean> {
    try {
      const attached = await brokerClient.attachSession(run.daemonSessionId, { afterSeq: 0 });
      const base = mergeAttachedRunMetadata(run, attached, desc);
      const rebuilt = rebuildRunFromReplayEvents(base, attached.currentTurnEvents);
      const next = settleReplayedRun(rebuilt, attached.descriptor.state, attached.currentTurnEvents);
      if (next !== run) this.#persistAndEmit(next, true);
      if (isTerminalStatus(next.status)) { await attached.handle.close().catch(() => undefined); return true; }
      const maxSeq = attached.currentTurnEvents.reduce((m, ev) => Math.max(m, ev.seq), 0);
      const releaseAgyLease = acquireManagedAgyLease(this.#opts.engineService, next.agyAccountId ?? undefined);
      const unsubscribe = attached.handle.subscribe((ev) => this.#onTurnEvent(run.runId, ev), { afterSeq: maxSeq });
      this.#activeRuns.set(run.runId, { handle: attached.handle, unsubscribe, releaseAgyLease });
      return true;
    } catch (err) {
      if (!this.#closing && !isTransientBrokerDisconnectError(err)) {
        this.#failMissingSession(run, `Broker reattach failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return false;
    }
  }

  #failMissingSession(run: ManagedHarnessRunRecord, reason: string): void {
    this.#persistAndEmit(buildFailedRunRecord(run, reason), true);
  }

  #persistAndEmit(record: ManagedHarnessRunRecord, immediatePersist = false): void {
    this.#sync.persistAndEmit(record, immediatePersist);
    if (!isTerminalStatus(record.status)) return;
    this.#resolveWaiters(record);
    this.#notifyRunSettled(record);
  }

  #notifyRunSettled(record: ManagedHarnessRunRecord): void {
    if (!this.#opts.onRunSettled || this.#notifiedSettledRunIds.has(record.runId)) return;
    this.#notifiedSettledRunIds.add(record.runId);
    try { this.#opts.onRunSettled(record, extractTouchedFilesFromRun(record)); } catch { /* Isolate callback errors. */ }
  }

  #popPendingSteer(runId: string): { text: string; attachments?: readonly ImageAttachment[] } | undefined {
    const queue = this.#pendingSteers.get(runId);
    if (!queue || queue.length === 0) return undefined;
    const next = queue.shift();
    if (queue.length === 0) this.#pendingSteers.delete(runId);
    return next;
  }

  #dispatchQueuedSteer(runId: string, run: ManagedHarnessRunRecord, item: { text: string; attachments?: readonly ImageAttachment[] }, nowIso: string): void {
    const active = this.#activeRuns.get(runId);
    if (!active) return;
    this.#persistAndEmit({ ...run, updatedAt: nowIso });
    void active.handle.sendPrompt(item).catch((err: unknown) => {
      if (this.#closing) return;
      const latest = this.getManagedHarness(runId) ?? run;
      if (isTerminalStatus(latest.status)) return;
      this.#persistAndEmit(buildFailedRunRecord(latest, `Queued steer dispatch failed: ${err instanceof Error ? err.message : String(err)}`));
      this.#cleanupActiveRun(runId, true);
    });
  }

  #cleanupActiveRun(runId: string, closeSession: boolean): Promise<void> | undefined {
    this.#pendingSteers.delete(runId);
    clearManagedAgyFailoverContext(this.#agyFailoverStates, runId);
    releaseScoutReadonlyBinding(this.#scoutUnbinds, runId);
    cancelPendingManagedPermissionTickets({ sqliteStore: this.#opts.sqliteStore, emitStreamEvent: this.#opts.emitStreamEvent }, this.getManagedHarness(runId));
    const active = this.#activeRuns.get(runId);
    if (!active) return undefined;
    this.#activeRuns.delete(runId);
    releaseManagedAgyLease(active);
    active.unsubscribe();
    return closeSession ? active.handle.close().catch(() => undefined) : undefined;
  }

  #resolveWaiters(record: ManagedHarnessRunRecord): void {
    const set = this.#waiters.get(record.runId);
    if (!set) return;
    this.#waiters.delete(record.runId);
    for (const cb of set) cb(record);
  }
}
