/**
 * Purpose: Lifecycle manager for Broker-managed child harness runs, SSE/SQLite sync, MCP tool bridge, and hot-restart reattach.
 * Context: Bridges DaemonServiceFacade, RuntimeMcpHost tools.*, SessionRunnerBrokerClient, and ManagedHarnessStore.
 * Exports/Usage: Export ManagedHarnessManager and ManagedHarnessManagerOptions from './managed-harness-manager.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/managed-harness-store.ts, ./managed-harness-helpers.ts.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { BrokerSessionDescriptor, SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessSessionHandle,
  ManagedHarnessListItem,
  ManagedHarnessReadResult,
  ManagedHarnessSpawnResult,
  ManagedHarnessToolBridge,
  ManagedHarnessWaitSummary,
  NormalizedTurnEvent,
  PassiveModelsConfig,
  SpawnHarnessInput,
} from '@multiagent/agent-bridge';
import type {
  DaemonManagedHarnessFacade,
  DaemonStopOptions,
  ManagedHarnessRunRecord,
  ModelsCatalogResponse,
  SmartRouteRecord,
  SpawnManagedHarnessInput,
  SteerManagedHarnessResult,
  WorkbenchSettings,
} from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { findRecentDuplicateRunningHarness } from './managed-harness-dedupe.ts';
import {
  applyTurnEventToRun,
  buildAbortedRunRecord,
  buildFailedRunRecord,
  buildManagedChildArtifact,
  extractTouchedFilesFromRun,
  isTransientBrokerDisconnectError,
  loadParentPartnerWithPassiveModels,
  rebuildRunFromReplayEvents,
  resolveManagedHarnessModelAndEnv,
  settleReplayedRun,
} from './managed-harness-helpers.ts';
import { maybeMaterializeAgyChildArtifact } from './agy-child-materializer.ts';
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
  readonly getBrokerClient: () => Promise<SessionRunnerBrokerClient>;
  readonly emitStreamEvent: StreamEmitter;
  readonly engineService?: EngineService;
  readonly getSettings?: () => WorkbenchSettings;
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly getCachedCatalog?: () => ModelsCatalogResponse | undefined;
  readonly getPartnerPassiveModels?: (partnerId: string) => PassiveModelsConfig | undefined;
  readonly runtimeMcpHost?: RuntimeMcpHost;
  readonly onRunSettled?: (run: ManagedHarnessRunRecord, touchedFiles: readonly string[]) => void;
}

export interface ManagedHarnessToolBridgeContext {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly cwd?: string;
}

interface ActiveRunEntry {
  handle: HarnessSessionHandle;
  unsubscribe: () => void;
}

function summarizeTitle(prompt: string, role: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return `Child harness (${role})`;
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function isTerminalStatus(status: ManagedHarnessRunRecord['status']): boolean {
  return status !== 'running';
}

function toSpawnResult(run: ManagedHarnessRunRecord): ManagedHarnessSpawnResult {
  return {
    runId: run.runId, daemonSessionId: run.daemonSessionId, harness: run.harness, role: run.role,
    title: run.title, resolvedModel: run.resolvedModel, modelSource: run.modelSource, status: run.status,
    brokerManaged: true,
    ...(run.status !== 'running' ? { finalOutput: run.finalOutput, errorMessage: run.errorMessage, durationMs: run.durationMs } : {}),
  };
}

function toWaitSummary(run: ManagedHarnessRunRecord): ManagedHarnessWaitSummary {
  return {
    runId: run.runId, harness: run.harness, role: run.role, title: run.title, status: run.status,
    resolvedModel: run.resolvedModel, durationMs: run.durationMs, contextTokens: run.contextTokens,
    finalOutput: run.finalOutput, errorMessage: run.errorMessage,
    ...(run.status === 'running' ? { timedOut: true } : {}),
  };
}

function toReadResult(run: ManagedHarnessRunRecord): ManagedHarnessReadResult {
  const recentToolCalls = run.toolCalls.slice(-RECENT_TOOL_CALL_LIMIT).map((tc) => ({
    toolCallId: tc.toolCallId, toolName: tc.toolName, status: tc.status,
  }));
  return {
    runId: run.runId, daemonSessionId: run.daemonSessionId, harness: run.harness, role: run.role,
    title: run.title, resolvedModel: run.resolvedModel, modelSource: run.modelSource, status: run.status,
    brokerManaged: true, contextTokens: run.contextTokens, durationMs: run.durationMs,
    toolCallCount: run.toolCalls.length, recentToolCalls,
    thinkingTail: run.thinkingBuffer.slice(-TAIL_THINKING_CHARS), textTail: run.textBuffer.slice(-TAIL_TEXT_CHARS),
    finalOutput: run.finalOutput, errorMessage: run.errorMessage,
  };
}

function mergeAttachedMetadata(
  run: ManagedHarnessRunRecord,
  attached: Awaited<ReturnType<SessionRunnerBrokerClient['attachSession']>>,
  desc: BrokerSessionDescriptor,
): ManagedHarnessRunRecord {
  let next = run;
  const extId = attached.descriptor.externalSessionId ?? desc.externalSessionId;
  if (extId && extId !== run.externalSessionId) next = { ...next, externalSessionId: extId };
  const cmd = attached.descriptor.launchCommand ?? attached.handle.launchCommand;
  if (cmd && !run.launchCommand) next = { ...next, launchCommand: cmd };
  return next;
}

export class ManagedHarnessManager implements DaemonManagedHarnessFacade {
  readonly #opts: ManagedHarnessManagerOptions;
  readonly #activeRuns = new Map<string, ActiveRunEntry>();
  readonly #waiters = new Map<string, Set<(run: ManagedHarnessRunRecord) => void>>();
  readonly #notifiedSettledRunIds = new Set<string>();
  readonly #scoutUnbinds = new Map<string, () => void>();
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
    if (ctx.dup) return this.#awaitOrReturnRun(ctx.dup.runId, ctx.dup, input.wait, input.timeoutMs);
    const initial = this.#buildInitialRecord(input, ctx);
    this.#persistAndEmit(initial);
    try {
      await this.#openAndStartRun(initial, input, ctx.modelInfo);
      return await this.#awaitOrReturnRun(initial.runId, initial, input.wait, input.timeoutMs);
    } catch (err) {
      return this.#handleSpawnFailure(initial, err);
    }
  }

  #prepareSpawnContext(input: SpawnManagedHarnessInput) {
    const role = input.role?.trim() || input.agentName?.trim() || 'worker';
    const conv = this.#opts.sqliteStore.getConversation(input.parentConversationId);
    const passive = input.parentPartnerId ? this.#opts.getPartnerPassiveModels?.(input.parentPartnerId) : undefined;
    const parentPartner = loadParentPartnerWithPassiveModels(this.#opts.sqliteStore, input.parentPartnerId, passive);
    const cwd = path.resolve(input.cwd?.trim() || conv?.cwd || this.#opts.workspaceRoot);
    const modelInfo = resolveManagedHarnessModelAndEnv({
      harness: input.harness, model: input.model, parentPartner, settings: this.#opts.getSettings?.(),
      smartRoutes: this.#opts.getSmartRoutes?.() ?? [], engineService: this.#opts.engineService,
      cachedCatalog: this.#opts.getCachedCatalog?.(),
    });
    const dup = findRecentDuplicateRunningHarness(this.listManagedHarnesses(input.parentConversationId), {
      parentConversationId: input.parentConversationId, parentThreadId: input.parentThreadId ?? null,
      harness: modelInfo.harness, role, title: input.title,
    });
    return { cwd, role, modelInfo, parentPartner, dup };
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

  #handleSpawnFailure(initial: ManagedHarnessRunRecord, err: unknown): never {
    if (this.#closing || isTransientBrokerDisconnectError(err)) {
      this.#cleanupActiveRun(initial.runId, false);
      throw err;
    }
    const current = this.getManagedHarness(initial.runId) ?? initial;
    if (!isTerminalStatus(current.status)) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#persistAndEmit(buildFailedRunRecord(current, msg));
    }
    this.#cleanupActiveRun(initial.runId, true);
    throw err;
  }

  async steerManagedHarness(runId: string, text: string): Promise<SteerManagedHarnessResult> {
    const existing = this.#opts.managedStore.getRun(runId);
    if (!existing) throw new Error(`Managed harness run "${runId}" not found.`);
    const active = this.#activeRuns.get(runId);
    if (existing.status !== 'running' || !active) {
      return { runId, ok: false, outcome: 'not_running', reason: `Run status is ${existing.status}` };
    }
    const res = await active.handle.steer({ text });
    return { runId, ok: true, outcome: res.outcome, ...(res.reason ? { reason: res.reason } : {}) };
  }

  async abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord> {
    const existing = this.#opts.managedStore.getRun(runId);
    if (!existing) throw new Error(`Managed harness run "${runId}" not found.`);
    if (isTerminalStatus(existing.status)) return existing;
    const aborted = buildAbortedRunRecord(existing);
    this.#persistAndEmit(aborted);
    const active = this.#activeRuns.get(runId);
    if (active) await active.handle.abort().catch(() => undefined);
    this.#cleanupActiveRun(runId, true);
    return aborted;
  }

  async waitManagedHarnesses(runIds: readonly string[], timeoutMs?: number): Promise<ManagedHarnessRunRecord[]> {
    if (runIds.length === 0) return [];
    const deadlineMs = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
    await Promise.all(runIds.map((id) => this.#waitSingleRun(id, deadlineMs)));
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
        return toSpawnResult(run);
      },
      waitHarnesses: async ({ runIds, timeoutMs }) => {
        const runs = await this.waitManagedHarnesses(runIds, timeoutMs);
        return runs.map(toWaitSummary);
      },
      listHarnesses: async () => this.listManagedHarnesses(ctx.conversationId).map((r): ManagedHarnessListItem => ({
        runId: r.runId, daemonSessionId: r.daemonSessionId, harness: r.harness, role: r.role, title: r.title,
        resolvedModel: r.resolvedModel, status: r.status, brokerManaged: true, contextTokens: r.contextTokens,
        durationMs: r.durationMs, startedAt: r.startedAt, updatedAt: r.updatedAt,
      })),
      readHarness: async ({ runId }) => {
        const run = this.getManagedHarness(runId);
        if (!run) throw new Error(`Managed harness run "${runId}" not found.`);
        return toReadResult(run);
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
    this.#waiters.clear();
  }

  #buildInitialRecord(
    input: SpawnManagedHarnessInput,
    resolved: {
      cwd: string;
      role: string;
      modelInfo: ReturnType<typeof resolveManagedHarnessModelAndEnv>;
      parentPartner?: ReturnType<DaemonSqliteStore['getPartner']>;
    },
  ): ManagedHarnessRunRecord {
    const nowIso = new Date().toISOString();
    const effortLevel = input.effort ?? resolved.parentPartner?.defaultEffort ?? 'high';
    const permissionMode = input.permissionMode ?? resolved.parentPartner?.defaultPermissionMode ?? 'bypass';
    return {
      runId: randomUUID(), parentConversationId: input.parentConversationId,
      parentThreadId: input.parentThreadId ?? null, parentPartnerId: input.parentPartnerId?.trim() || 'default',
      daemonSessionId: randomUUID(), externalSessionId: null, harness: resolved.modelInfo.harness, role: resolved.role,
      title: input.title?.trim() || summarizeTitle(input.prompt, resolved.role), cwd: resolved.cwd,
      requestedModel: resolved.modelInfo.requestedModel, resolvedModel: resolved.modelInfo.resolvedModel,
      modelSource: resolved.modelInfo.modelSource, effortLevel, permissionMode, status: 'running', brokerManaged: true,
      prompt: input.prompt, thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
      contextTokens: 0, startedAt: nowIso, updatedAt: nowIso, completedAt: null, durationMs: null,
      notifyOnComplete: Boolean(input.notifyOnComplete), completionNotifiedAt: null,
    };
  }

  async #openAndStartRun(
    initial: ManagedHarnessRunRecord,
    input: SpawnManagedHarnessInput,
    modelInfo: ReturnType<typeof resolveManagedHarnessModelAndEnv>,
  ): Promise<HarnessSessionHandle> {
    const built = buildManagedChildArtifact({
      role: initial.role, harness: initial.harness, resolvedModel: initial.resolvedModel,
      cwd: initial.cwd, workspaceRoot: this.#opts.workspaceRoot, systemPrompt: input.systemPrompt, agentName: input.agentName,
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
    const brokerClient = await this.#opts.getBrokerClient();
    const handle = await brokerClient.openSession({
      daemonSessionId: initial.daemonSessionId, sessionId: initial.daemonSessionId, artifact, cwd: initial.cwd,
      sessionMode, sessionRole: 'subagent', useDefaultAgent,
      permissionPolicy: initial.permissionMode === 'bypass' ? 'auto-allow' : 'ask',
      permissionMode: initial.permissionMode, modelOverride: initial.resolvedModel, effortLevel: initial.effortLevel,
      ...(modelInfo.binaryPathOverride ? { binaryPathOverride: modelInfo.binaryPathOverride } : {}),
      ...(modelInfo.extraEnv ? { extraEnv: modelInfo.extraEnv } : {}),
    });
    const unsubscribe = handle.subscribe((event) => this.#onTurnEvent(initial.runId, event), { afterSeq: 0 });
    this.#activeRuns.set(initial.runId, { handle, unsubscribe });
    if (handle.launchCommand) {
      this.#persistAndEmit({ ...initial, launchCommand: handle.launchCommand, updatedAt: new Date().toISOString() });
    }
    await handle.sendPrompt({ text: input.prompt });
    return handle;
  }

  #onTurnEvent(runId: string, event: NormalizedTurnEvent): void {
    const current = this.#opts.managedStore.getRun(runId);
    if (!current || isTerminalStatus(current.status)) return;
    const active = this.#activeRuns.get(runId);
    const extId = active?.handle.externalSessionId ?? current.externalSessionId;
    const withExt = extId && extId !== current.externalSessionId ? { ...current, externalSessionId: extId } : current;
    const updated = applyTurnEventToRun(withExt, event, event.timestamp || new Date().toISOString());
    if (updated === current) return;
    this.#persistAndEmit(updated);
    if (isTerminalStatus(updated.status)) {
      this.#cleanupActiveRun(runId, true);
    }
  }

  async #reattachSingleRun(
    brokerClient: SessionRunnerBrokerClient,
    run: ManagedHarnessRunRecord,
    desc: BrokerSessionDescriptor,
  ): Promise<boolean> {
    try {
      const attached = await brokerClient.attachSession(run.daemonSessionId, { afterSeq: 0 });
      const base = mergeAttachedMetadata(run, attached, desc);
      const rebuilt = rebuildRunFromReplayEvents(base, attached.currentTurnEvents);
      const next = settleReplayedRun(rebuilt, attached.descriptor.state, attached.currentTurnEvents);
      if (next !== run) this.#persistAndEmit(next);
      if (isTerminalStatus(next.status)) {
        await attached.handle.close().catch(() => undefined);
        return true;
      }
      const maxSeq = attached.currentTurnEvents.reduce((m, ev) => Math.max(m, ev.seq), 0);
      const unsubscribe = attached.handle.subscribe((ev) => this.#onTurnEvent(run.runId, ev), { afterSeq: maxSeq });
      this.#activeRuns.set(run.runId, { handle: attached.handle, unsubscribe });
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

  #cleanupActiveRun(runId: string, closeSession: boolean): void {
    releaseScoutReadonlyBinding(this.#scoutUnbinds, runId);
    const active = this.#activeRuns.get(runId);
    if (!active) return;
    this.#activeRuns.delete(runId);
    active.unsubscribe();
    if (closeSession) void active.handle.close().catch(() => undefined);
  }

  #resolveWaiters(record: ManagedHarnessRunRecord): void {
    const set = this.#waiters.get(record.runId);
    if (!set) return;
    this.#waiters.delete(record.runId);
    for (const cb of set) cb(record);
  }

  #waitSingleRun(runId: string, timeoutMs: number): Promise<void> {
    const current = this.#opts.managedStore.getRun(runId);
    if (!current || isTerminalStatus(current.status)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer) clearTimeout(timer);
        this.#waiters.get(runId)?.delete(done);
        resolve();
      };
      let set = this.#waiters.get(runId);
      if (!set) {
        set = new Set();
        this.#waiters.set(runId, set);
      }
      set.add(done);
      timer = setTimeout(done, timeoutMs);
    });
  }
}
