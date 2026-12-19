/**
 * Purpose: Lifecycle manager for Broker-managed child harness runs, SSE/SQLite sync, MCP tool bridge, and hot-restart reattach.
 * Context: Bridges DaemonServiceFacade, RuntimeMcpHost tools.*, SessionRunnerBrokerClient, and ManagedHarnessStore.
 * Exports/Usage: Export ManagedHarnessManager and ManagedHarnessManagerOptions from './managed-harness-manager.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/managed-harness-store.ts, ./managed-harness-helpers.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import path from 'node:path';
import type {
  BrokerSessionDescriptor, HarnessSessionHandle, ImageAttachment, ManagedHarnessToolBridge, NormalizedTurnEvent,
  PassiveModelsConfig, SessionRunnerBrokerClient, SpawnHarnessInput,
} from '@multiagent/agent-bridge';
import type {
  ContinueManagedHarnessOptions, ContinueManagedHarnessResult, DaemonManagedHarnessFacade, DaemonStopOptions, ManagedHarnessRunRecord,
  ModelsCatalogResponse, SmartRouteRecord, SpawnManagedHarnessInput, SteerManagedHarnessOptions, SteerManagedHarnessResult, WorkbenchSettings,
} from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { continueManagedHarnessRun } from './managed-harness-continue.ts';
import { findRecentDuplicateRunningHarness } from './managed-harness-dedupe.ts';
import {
  abortDetachedBrokerSession, acquireManagedAgyLease, applyTurnEventToRun, buildAbortedRunRecord,
  buildFailedRunRecord, buildInitialManagedHarnessRecord, buildManagedChildArtifact, buildManagedOpenSessionRequest,
  extractTouchedFilesFromRun, handleManagedRunFailure, isTransientBrokerDisconnectError,
  loadParentPartnerWithPassiveModels, mergeAttachedRunMetadata, rebuildRunFromReplayEvents, releaseManagedAgyLease,
  resolveManagedHarnessModelAndEnv, settleReplayedRun, toManagedListItem, toManagedReadResult, toManagedSpawnResult,
  toManagedWaitSummary, waitSingleManagedRun,
} from './managed-harness-helpers.ts';
import { maybeMaterializeAgyChildArtifact } from './agy-child-materializer.ts';
import {
  clearManagedAgyFailoverContext,
  handleManagedAgyTurnEventFailover,
  registerManagedAgyFailoverContext,
  type ManagedAgyFailoverRetryState,
} from './managed-harness-failover.ts';
import { managedLaunchFailure } from './managed-route-failover.ts';
import { collectConversationExtraDirs } from './dispatch-wave-helper.ts';
import { applyPartnerDefaultsToSpawnInput, resolveManagedPartnerDefinition, type ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import { maybeAttachScoutReadonlyBinding, releaseScoutReadonlyBinding } from './scout-readonly-binding.ts';
import type { RuntimeMcpHost } from './runtime-mcp-host.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';

const DEFAULT_WAIT_TIMEOUT_MS = 45_000;
const TAIL_THINKING_CHARS = 4_000;
const TAIL_TEXT_CHARS = 8_000;
const RECENT_TOOL_CALL_LIMIT = 12;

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
  readonly onRunSettled?: (run: ManagedHarnessRunRecord, touchedFiles: readonly string[]) => void;
}

export interface ManagedHarnessToolBridgeContext { readonly conversationId: string; readonly threadId: string | null; readonly partnerId: string; readonly cwd?: string; }
interface ActiveRunEntry { handle: HarnessSessionHandle; unsubscribe: () => void; releaseAgyLease?: () => void; }
const isTerminalStatus = (status: ManagedHarnessRunRecord['status']): boolean => status !== 'running';

function spawnNames(input: SpawnManagedHarnessInput) {
  const name = input.agentName?.trim();
  const role = input.role?.trim() || name || 'worker';
  return { role, lookupName: name || (role !== 'default' && role !== 'worker' ? role : '') };
}

function steerPayload(text: string, options?: SteerManagedHarnessOptions) {
  return options?.attachments?.length ? { text, attachments: options.attachments } : { text };
}

export class ManagedHarnessManager implements DaemonManagedHarnessFacade {
  readonly #opts: ManagedHarnessManagerOptions;
  readonly #activeRuns = new Map<string, ActiveRunEntry>();
  readonly #waiters = new Map<string, Set<(run: ManagedHarnessRunRecord) => void>>();
  readonly #notifiedSettledRunIds = new Set<string>();
  readonly #scoutUnbinds = new Map<string, () => void>();
  readonly #pendingSteers = new Map<string, Array<{ text: string; attachments?: readonly ImageAttachment[] }>>();
  readonly #agyFailoverStates = new Map<string, ManagedAgyFailoverRetryState>();
  #closing = false;

  constructor(options: ManagedHarnessManagerOptions) {
    this.#opts = options;
  }

  listManagedHarnesses(conversationId?: string): ManagedHarnessRunRecord[] {
    return this.#opts.managedStore.listRuns(conversationId);
  }

  getManagedHarness(runId: string): ManagedHarnessRunRecord | undefined {
    return this.#opts.managedStore.getRun(runId);
  }

  async spawnManagedHarness(input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord> {
    const ctx = this.#prepareSpawnContext(input);
    if (ctx.dup) return this.#awaitOrReturnRun(ctx.dup.runId, ctx.dup, ctx.effectiveInput.wait, ctx.effectiveInput.timeoutMs);
    const initial = buildInitialManagedHarnessRecord(ctx.effectiveInput, ctx);
    registerManagedAgyFailoverContext(this.#agyFailoverStates, initial, ctx.effectiveInput, ctx);
    this.#persistAndEmit(initial);
    try {
      await this.#openAndStartRun(initial, ctx.effectiveInput, ctx);
    } catch (err) {
      if (!this.#handleAsyncPromptFailure(initial.runId, err, initial)) throw err;
    }
    return this.#awaitOrReturnRun(initial.runId, initial, ctx.effectiveInput.wait, ctx.effectiveInput.timeoutMs);
  }

  #resolveSpawnBase(input: SpawnManagedHarnessInput) {
    const { role, lookupName } = spawnNames(input);
    const conv = this.#opts.sqliteStore.getConversation(input.parentConversationId);
    const passive = input.parentPartnerId ? this.#opts.getPartnerPassiveModels?.(input.parentPartnerId) : undefined;
    const parentPartner = loadParentPartnerWithPassiveModels(this.#opts.sqliteStore, input.parentPartnerId, passive);
    const partnerDef = resolveManagedPartnerDefinition({
      agentName: lookupName,
      stateDir: this.#opts.stateDir,
      workspaceRoot: this.#opts.workspaceRoot,
      partnersRootDir: this.#opts.partnersRootDir,
      bundledPartnersDir: this.#opts.bundledPartnersDir,
    });
    const effectiveInput = applyPartnerDefaultsToSpawnInput(input, partnerDef);
    const cwd = path.resolve(effectiveInput.cwd?.trim() || conv?.cwd || this.#opts.workspaceRoot);
    return { role, parentPartner, partnerDef, effectiveInput, cwd, parentConfig: input.parentThreadId ? resolveScopedRuntimeConfig(this.#opts.sqliteStore, input.parentConversationId, input.parentThreadId) : conv?.runtimeConfig, extraDirs: collectConversationExtraDirs(conv) };
  }

  #parentHarness(input: SpawnManagedHarnessInput) {
    return this.#opts.sqliteStore.getPartnerScopeSession?.(input.parentConversationId, input.parentThreadId ?? null, input.parentPartnerId ?? 'default')?.harness;
  }

  #routingSources() {
    return { smartRoutes: this.#opts.getSmartRoutes?.() ?? [], engineService: this.#opts.engineService,
      cachedCatalog: this.#opts.getCachedCatalog?.(), enforceClaudeAvailability: this.#opts.enforceClaudeAvailability };
  }
  #prepareSpawnContext(input: SpawnManagedHarnessInput) {
    const { role, parentPartner, partnerDef, effectiveInput, cwd, extraDirs, parentConfig } = this.#resolveSpawnBase(input);
    const resolveInput = {
      harness: effectiveInput.harness, model: effectiveInput.model, providerId: effectiveInput.providerId,
      routeId: effectiveInput.routeId, accountId: effectiveInput.accountId, targetPartner: partnerDef,
      parentPartner, settings: this.#opts.getSettings?.(), parentConfig,
      parentHarness: this.#parentHarness(input) ?? parentConfig?.harness,
      ...this.#routingSources(),
    };
    const baseModelInfo = resolveManagedHarnessModelAndEnv({ ...resolveInput, resolveAgyIsolation: false });
    const dup = effectiveInput.resumeExternalSessionId?.trim()
      ? undefined
      : findRecentDuplicateRunningHarness(this.listManagedHarnesses(effectiveInput.parentConversationId), {
          parentConversationId: effectiveInput.parentConversationId, parentThreadId: effectiveInput.parentThreadId ?? null,
          harness: baseModelInfo.harness, role, title: effectiveInput.title,
        });
    const modelInfo = !dup && baseModelInfo.harness === 'agy' ? resolveManagedHarnessModelAndEnv(resolveInput) : baseModelInfo;
    return { cwd, role, modelInfo, parentPartner, partnerDef, extraDirs, effectiveInput, dup };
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
      persistAndEmit: (r) => this.#persistAndEmit(r), cleanupActiveRun: (close) => this.#cleanupActiveRun(runId, close) });
    return false;
  }

  async steerManagedHarness(
    runId: string, text: string, options?: SteerManagedHarnessOptions,
  ): Promise<SteerManagedHarnessResult> {
    const existing = this.#opts.managedStore.getRun(runId);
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
    return continueManagedHarnessRun({ getRun: (id) => this.getManagedHarness(id), steerRun: (id, t, o) => this.steerManagedHarness(id, t, o), spawnRun: (inp) => this.spawnManagedHarness(inp) }, runId, text, options);
  }

  async abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord> {
    const existing = this.#opts.managedStore.getRun(runId);
    if (!existing) throw new Error(`Managed harness run "${runId}" not found.`);
    const active = this.#activeRuns.get(runId);
    if (isTerminalStatus(existing.status) && !active) return existing;
    const aborted = isTerminalStatus(existing.status) ? existing : buildAbortedRunRecord(existing);
    if (!isTerminalStatus(existing.status)) this.#persistAndEmit(aborted);
    if (active) await active.handle.abort().catch(() => undefined);
    else if (existing.daemonSessionId) await abortDetachedBrokerSession(this.#opts.getBrokerClient, existing.daemonSessionId);
    this.#cleanupActiveRun(runId, true);
    return aborted;
  }

  async waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]> {
    if (runIds.length === 0) return [];
    const deadlineMs = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
    await Promise.all(runIds.map((id) => waitSingleManagedRun(id, deadlineMs, (r) => this.#opts.managedStore.getRun(r), this.#waiters)));
    return runIds
      .map((id) => this.#opts.managedStore.getRun(id))
      .filter((r): r is ManagedHarnessRunRecord => r !== undefined);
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
      if (await this.#reconcileCandidate(fetched.client, run, fetched.byDaemonId.get(run.daemonSessionId))) {
        reconciled += 1;
      }
    }
    return reconciled;
  }

  async #fetchBrokerSessions(): Promise<{
    client: SessionRunnerBrokerClient;
    byDaemonId: Map<string, BrokerSessionDescriptor>;
  } | null> {
    try {
      const client = await this.#opts.getBrokerClient();
      const descriptors = await client.listSessions();
      return { client, byDaemonId: new Map(descriptors.map((d) => [d.daemonSessionId, d])) };
    } catch (err) {
      if (this.#closing || isTransientBrokerDisconnectError(err)) return null;
      throw err;
    }
  }

  async #reconcileCandidate(
    client: SessionRunnerBrokerClient,
    run: ManagedHarnessRunRecord,
    desc: BrokerSessionDescriptor | undefined,
  ): Promise<boolean> {
    if (!desc || desc.state === 'closed') {
      this.#failMissingSession(run, 'Broker session no longer active after daemon restart');
      return false;
    }
    return this.#reattachSingleRun(client, run, desc);
  }

  createToolBridge(ctx: ManagedHarnessToolBridgeContext): ManagedHarnessToolBridge {
    return {
      spawnHarness: async (input: SpawnHarnessInput) => {
        const run = await this.spawnManagedHarness({
          ...input,
          parentConversationId: ctx.conversationId,
          parentThreadId: ctx.threadId,
          parentPartnerId: ctx.partnerId,
          cwd: input.cwd ?? ctx.cwd,
        });
        return toManagedSpawnResult(run);
      },
      waitHarnesses: async ({ runIds, timeoutMs }) => {
        const runs = await this.waitManagedHarnesses(runIds, timeoutMs);
        return runs.map(toManagedWaitSummary);
      },
      listHarnesses: async () => this.listManagedHarnesses(ctx.conversationId).map(toManagedListItem),
      readHarness: async ({ runId }) => {
        const run = this.getManagedHarness(runId);
        if (!run) throw new Error(`Managed harness run "${runId}" not found.`);
        return toManagedReadResult(run, RECENT_TOOL_CALL_LIMIT, TAIL_THINKING_CHARS, TAIL_TEXT_CHARS);
      },
      steerHarness: async ({ runId, text }) => this.steerManagedHarness(runId, text),
      abortHarness: async ({ runId }) => {
        const run = await this.abortManagedHarness(runId);
        const status = run.status === 'running' ? 'aborted' : run.status;
        return { runId: run.runId, ok: true, status };
      },
    };
  }

  async closeAll(options?: DaemonStopOptions): Promise<void> {
    this.#closing = true;
    const closeSessions = Boolean(options?.killSessions || options?.shutdownSessions);
    for (const runId of [...this.#activeRuns.keys()]) {
      this.#cleanupActiveRun(runId, closeSessions);
    }
    this.#pendingSteers.clear();
    this.#agyFailoverStates.clear();
    this.#waiters.clear();
  }

  async #openAndStartRun(
    initial: ManagedHarnessRunRecord,
    input: SpawnManagedHarnessInput,
    ctx: { modelInfo: ReturnType<typeof resolveManagedHarnessModelAndEnv>; partnerDef: ResolvedManagedPartnerDefinition | null; extraDirs: readonly string[] },
  ): Promise<HarnessSessionHandle> {
    const built = buildManagedChildArtifact({
      role: initial.role, harness: initial.harness, resolvedModel: initial.resolvedModel,
      cwd: initial.cwd, workspaceRoot: this.#opts.workspaceRoot, systemPrompt: input.systemPrompt,
      agentName: input.agentName, partnerDef: ctx.partnerDef, extraDirs: ctx.extraDirs,
    });
    const scoutArtifact = await maybeAttachScoutReadonlyBinding({
      runtimeMcpHost: this.#opts.runtimeMcpHost, runId: initial.runId, role: initial.role, agentName: input.agentName,
      conversationId: initial.parentConversationId, workspaceRoot: this.#opts.workspaceRoot, cwd: initial.cwd,
      artifact: built.artifact, unbindRegistry: this.#scoutUnbinds,
    });
    const { sessionMode, useDefaultAgent } = built;
    const artifact = maybeMaterializeAgyChildArtifact({
      runId: initial.runId, artifact: scoutArtifact, sessionMode, useDefaultAgent,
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
        this.#persistAndEmit({ ...initial, launchCommand: handle.launchCommand, updatedAt: new Date().toISOString() });
      }
      const promptPayload = input.attachments?.length ? { text: input.prompt, attachments: input.attachments } : { text: input.prompt };
      void handle.sendPrompt(promptPayload).catch((err: unknown) => this.#handleAsyncPromptFailure(initial.runId, err, initial));
      return handle;
    } catch (err) {
      if (!this.#activeRuns.has(initial.runId)) releaseManagedAgyLease({ releaseAgyLease });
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
    const current = this.#opts.managedStore.getRun(runId);
    if (!current || isTerminalStatus(current.status)) return;
    const withExt = this.#eventRecord(runId, current, event.sessionId);
    if (!withExt) return;
    const eventTs = event.timestamp || new Date().toISOString();
    if (this.#tryFailover(runId, withExt, event, eventTs)) return;
    if (event.kind === 'turn_completed' && this.#tryDispatchQueuedSteer(runId, withExt, eventTs)) return;
    const updated = applyTurnEventToRun(withExt, event, eventTs);
    if (updated === current) return;
    this.#persistAndEmit(updated);
    if (isTerminalStatus(updated.status)) this.#cleanupActiveRun(runId, true);
  }

  #tryFailover(runId: string, run: ManagedHarnessRunRecord, event: NormalizedTurnEvent | ReturnType<typeof managedLaunchFailure>, nowIso: string): boolean {
    return handleManagedAgyTurnEventFailover({
      runId, run, event, nowIso, closing: this.#closing, engineService: this.#opts.engineService, getSmartRoutes: this.#opts.getSmartRoutes,
      failoverStates: this.#agyFailoverStates, activeRuns: this.#activeRuns, scoutUnbinds: this.#scoutUnbinds,
      getRun: (id) => this.getManagedHarness(id), isClosing: () => this.#closing,
      persistAndEmit: (r) => this.#persistAndEmit(r), cleanupActiveRun: (id, c) => this.#cleanupActiveRun(id, c),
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
    brokerClient: SessionRunnerBrokerClient,
    run: ManagedHarnessRunRecord,
    desc: BrokerSessionDescriptor,
  ): Promise<boolean> {
    try {
      const attached = await brokerClient.attachSession(run.daemonSessionId, { afterSeq: 0 });
      const base = mergeAttachedRunMetadata(run, attached, desc);
      const rebuilt = rebuildRunFromReplayEvents(base, attached.currentTurnEvents);
      const next = settleReplayedRun(rebuilt, attached.descriptor.state, attached.currentTurnEvents);
      if (next !== run) this.#persistAndEmit(next);
      if (isTerminalStatus(next.status)) {
        await attached.handle.close().catch(() => undefined);
        return true;
      }
      const maxSeq = attached.currentTurnEvents.reduce((m, ev) => Math.max(m, ev.seq), 0);
      const releaseAgyLease = acquireManagedAgyLease(this.#opts.engineService, next.agyAccountId ?? undefined);
      const unsubscribe = attached.handle.subscribe((ev) => this.#onTurnEvent(run.runId, ev), { afterSeq: maxSeq });
      this.#activeRuns.set(run.runId, { handle: attached.handle, unsubscribe, releaseAgyLease });
      return true;
    } catch (err) {
      if (!this.#closing && !isTransientBrokerDisconnectError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#failMissingSession(run, `Broker reattach failed: ${msg}`);
      }
      return false;
    }
  }

  #failMissingSession(run: ManagedHarnessRunRecord, reason: string): void {
    this.#persistAndEmit(buildFailedRunRecord(run, reason));
  }

  #persistAndEmit(record: ManagedHarnessRunRecord): void {
    this.#opts.managedStore.upsertRun(record);
    this.#opts.emitStreamEvent({
      conversationId: record.parentConversationId,
      threadId: record.parentThreadId,
      timestamp: record.updatedAt,
      payload: { type: 'managed_harness_updated', run: record },
    });
    if (isTerminalStatus(record.status)) {
      this.#resolveWaiters(record);
      this.#notifyRunSettled(record);
    }
  }

  #notifyRunSettled(record: ManagedHarnessRunRecord): void {
    if (!this.#opts.onRunSettled || this.#notifiedSettledRunIds.has(record.runId)) return;
    this.#notifiedSettledRunIds.add(record.runId);
    try {
      this.#opts.onRunSettled(record, extractTouchedFilesFromRun(record));
    } catch {
      // Isolate onRunSettled callback failures.
    }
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
      const msg = err instanceof Error ? err.message : String(err);
      this.#persistAndEmit(buildFailedRunRecord(latest, `Queued steer dispatch failed: ${msg}`));
      this.#cleanupActiveRun(runId, true);
    });
  }

  #cleanupActiveRun(runId: string, closeSession: boolean): void {
    this.#pendingSteers.delete(runId);
    clearManagedAgyFailoverContext(this.#agyFailoverStates, runId);
    releaseScoutReadonlyBinding(this.#scoutUnbinds, runId);
    const active = this.#activeRuns.get(runId);
    if (!active) return;
    this.#activeRuns.delete(runId);
    releaseManagedAgyLease(active);
    active.unsubscribe();
    if (closeSession) void active.handle.close().catch(() => undefined);
  }

  #resolveWaiters(record: ManagedHarnessRunRecord): void {
    const set = this.#waiters.get(record.runId);
    if (!set) return;
    this.#waiters.delete(record.runId);
    for (const cb of set) cb(record);
  }
}
