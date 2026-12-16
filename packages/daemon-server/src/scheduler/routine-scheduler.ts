/**
 * Purpose: Persistent scheduled routine engine supporting fixed-interval and 5-field cron triggers.
 * Context: Executes partner routines through PartnerSessionPool with silent-idle suppression and non-blocking timers.
 * Exports/Usage: Export RoutineScheduler and RoutineSchedulerOptions from './routine-scheduler.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./cron-matcher.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  CreateRoutineInputSchema,
  UpdateRoutineInputSchema,
  resolveEffectiveCreateRunMode,
  type CreateRoutineInput,
  type DaemonStreamEnvelope,
  type DaemonStreamPayload,
  type RoutineExecutionMode,
  type RoutineRecord,
  type RoutineRunMode,
  type RoutineScriptConfig,
  type ScheduleKind,
  type UpdateRoutineInput,
} from '../contracts.ts';
import { RoutineRuntimeStore } from '../db/routine-runtime-store.ts';
import { RoutineScriptStore } from '../db/routine-script-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { PartnerSessionPool } from '../orchestrator/session-pool.ts';
import { computeNextCronDate, parseCronExpression } from './cron-matcher.ts';
import {
  resolveRoutineDestination,
  type ResolvedRoutineDestination,
} from './routine-destination-helper.ts';
import {
  buildScriptAlertPrompt,
  evaluateScriptEscalation,
  runRoutineScript,
} from './routine-script-runner.ts';

export interface RoutineSchedulerOptions {
  store: DaemonSqliteStore;
  scriptStore?: RoutineScriptStore;
  runtimeStore?: RoutineRuntimeStore;
  sessionPool: PartnerSessionPool;
  workspaceRoot?: string;
  onRoutineDeleted?: (routineId: string) => void;
  emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
}

function validateScheduleConfig(input: {
  scheduleKind: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
}): void {
  if (input.scheduleKind === 'interval') {
    if (typeof input.intervalMs !== 'number' || !Number.isInteger(input.intervalMs) || input.intervalMs <= 0) {
      throw new Error('Interval routine requires a positive integer intervalMs.');
    }
    return;
  }
  if (typeof input.cronExpr !== 'string' || input.cronExpr.trim().length === 0) {
    throw new Error('Cron routine requires a non-empty cronExpr.');
  }
  parseCronExpression(input.cronExpr);
}

function computeNextRunIso(
  input: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string },
  fromDate: Date,
): string {
  if (input.scheduleKind === 'interval') {
    return new Date(fromDate.getTime() + (input.intervalMs ?? 60_000)).toISOString();
  }
  return computeNextCronDate(input.cronExpr!, fromDate).toISOString();
}

function resolveUpdatedRoutineState(
  existing: RoutineRecord,
  parsed: ReturnType<typeof UpdateRoutineInputSchema.parse>,
) {
  const scheduleKind = parsed.scheduleKind ?? existing.scheduleKind;
  const intervalMs = parsed.intervalMs ?? existing.intervalMs;
  const cronExpr = parsed.cronExpr ?? existing.cronExpr;
  const enabled = parsed.enabled ?? existing.enabled;
  const executionMode = parsed.executionMode ?? existing.executionMode ?? 'llm';
  const prompt = parsed.prompt ?? existing.prompt;
  const scriptConfig = parsed.scriptConfig ?? existing.scriptConfig;
  return { scheduleKind, intervalMs, cronExpr, enabled, executionMode, prompt, scriptConfig };
}

function buildStoreUpdatePatch(
  parsed: ReturnType<typeof UpdateRoutineInputSchema.parse>,
  schedule: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string; enabled: boolean },
  conversationId: string,
  threadId: string | null,
): UpdateRoutineInput {
  const {
    executionMode: _em,
    scriptConfig: _sc,
    runMode: _rm,
    cwd: _cwd,
    modelOverride: _mo,
    effortLevel: _el,
    autoConversationId: _ac,
    ...storePatch
  } = parsed;
  const nextPatch: UpdateRoutineInput = { ...storePatch, conversationId, threadId };
  const scheduleKeys = [parsed.scheduleKind, parsed.intervalMs, parsed.cronExpr, parsed.enabled];
  const scheduleTouched = scheduleKeys.some((v) => v !== undefined);
  if (parsed.nextRunAt === undefined && scheduleTouched) {
    nextPatch.nextRunAt = schedule.enabled ? computeNextRunIso(schedule, new Date()) : undefined;
  }
  return nextPatch;
}

function validateRoutineModeUpdate(input: {
  executionMode: RoutineExecutionMode;
  prompt: string;
  scriptConfig?: RoutineScriptConfig;
}): void {
  if (input.executionMode === 'script') {
    if (!input.scriptConfig || input.scriptConfig.command.trim().length === 0) {
      throw new Error('Script routine requires a non-empty scriptConfig.command.');
    }
    return;
  }
  if (input.prompt.length === 0) {
    throw new Error('LLM routine requires a non-empty prompt.');
  }
}

export class RoutineScheduler {
  readonly #store: DaemonSqliteStore;
  readonly #scriptStore: RoutineScriptStore;
  readonly #runtimeStore: RoutineRuntimeStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #workspaceRoot?: string;
  readonly #emitStreamEvent: RoutineSchedulerOptions['emitStreamEvent'];
  readonly #inFlight = new Set<string>();
  #onRoutineDeleted?: (routineId: string) => void;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RoutineSchedulerOptions) {
    this.#store = options.store;
    this.#scriptStore = options.scriptStore ?? new RoutineScriptStore(options.store.db);
    this.#runtimeStore = options.runtimeStore ?? new RoutineRuntimeStore(options.store.db);
    this.#sessionPool = options.sessionPool;
    this.#workspaceRoot = options.workspaceRoot;
    this.#onRoutineDeleted = options.onRoutineDeleted;
    this.#emitStreamEvent = options.emitStreamEvent;
  }

  setOnRoutineDeleted(cb?: (routineId: string) => void): void {
    this.#onRoutineDeleted = cb;
  }

  get isRunning(): boolean {
    return this.#timer !== null;
  }

  #hydrate(routine: RoutineRecord): RoutineRecord {
    return this.#runtimeStore.hydrate(this.#scriptStore.hydrate(routine));
  }

  listRoutines(): RoutineRecord[] {
    return this.#runtimeStore.hydrateAll(this.#scriptStore.hydrateAll(this.#store.listRoutines()));
  }

  createRoutine(input: CreateRoutineInput): RoutineRecord {
    const parsed = CreateRoutineInputSchema.parse(input);
    const id = parsed.id ?? `rtn_${randomUUID()}`;
    if (this.#store.getRoutine(id)) throw new Error(`Routine already exists: ${id}`);
    const runMode = resolveEffectiveCreateRunMode(parsed);
    const conversationId = parsed.conversationId.trim();
    const threadId = parsed.threadId ?? null;
    this.#assertRoutineRefsExist(runMode, conversationId, threadId, parsed.partnerId);
    validateScheduleConfig(parsed);
    const partner = this.#store.getPartner(parsed.partnerId)!;
    const now = new Date();
    const nowIso = now.toISOString();
    const nextRunAt = parsed.enabled ? computeNextRunIso(parsed, now) : undefined;
    const created = this.#store.createRoutine({
      id, name: parsed.name, partnerId: parsed.partnerId, harness: parsed.harness ?? partner.defaultHarness,
      conversationId, threadId, prompt: parsed.prompt ?? '', scheduleKind: parsed.scheduleKind,
      intervalMs: parsed.intervalMs, cronExpr: parsed.cronExpr, enabled: parsed.enabled,
      persistentSession: parsed.persistentSession, silentWhenIdle: parsed.silentWhenIdle,
      nextRunAt, createdAt: nowIso, updatedAt: nowIso,
    });
    this.#runtimeStore.upsert(id, {
      runMode, cwd: parsed.cwd ?? null, modelOverride: parsed.modelOverride ?? null,
      effortLevel: parsed.effortLevel ?? null, autoConversationId: null, updatedAt: nowIso,
    });
    if (parsed.executionMode === 'script' || parsed.scriptConfig !== undefined) {
      this.#scriptStore.upsert(id, { executionMode: parsed.executionMode, scriptConfig: parsed.scriptConfig, updatedAt: nowIso });
    }
    return this.#hydrate(created);
  }

  #assertRoutineRefsExist(
    runMode: RoutineRunMode,
    conversationId: string,
    threadId: string | null | undefined,
    partnerId: string,
  ): void {
    const partner = this.#store.getPartner(partnerId);
    if (!partner) throw new Error(`Partner not found: ${partnerId}`);
    if (runMode === 'bound' && conversationId.length === 0) {
      throw new Error('Bound routine requires a non-empty conversationId.');
    }
    if (conversationId.length > 0) {
      const conversation = this.#store.getConversation(conversationId);
      if (!conversation) throw new Error(`Conversation not found: ${conversationId}`);
      if (threadId) {
        const thread = this.#store.getThread(threadId);
        if (!thread || thread.conversationId !== conversationId) {
          throw new Error(`Thread ${threadId} not found in conversation ${conversationId}`);
        }
      }
    } else if (threadId) {
      throw new Error(`Thread ${threadId} requires a non-empty conversationId.`);
    }
  }

  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord {
    const parsed = UpdateRoutineInputSchema.parse(patch);
    const rawExisting = this.#store.getRoutine(routineId);
    if (!rawExisting) throw new Error(`Routine not found: ${routineId}`);
    const existing = this.#hydrate(rawExisting);
    const nextRunMode = parsed.runMode ?? existing.runMode ?? 'bound';
    const nextPartnerId = parsed.partnerId ?? existing.partnerId;
    const nextConversationId = parsed.conversationId !== undefined ? parsed.conversationId.trim() : existing.conversationId;
    const convChanged = parsed.conversationId !== undefined && nextConversationId !== existing.conversationId;
    const nextThreadId = parsed.threadId !== undefined ? parsed.threadId : convChanged ? null : existing.threadId;
    this.#assertRoutineRefsExist(nextRunMode, nextConversationId, nextThreadId, nextPartnerId);
    const merged = resolveUpdatedRoutineState(existing, parsed);
    validateScheduleConfig(merged);
    validateRoutineModeUpdate(merged);

    const updated = this.#store.updateRoutine(
      routineId,
      buildStoreUpdatePatch(parsed, merged, nextConversationId, nextThreadId),
    );
    const hasRuntimePatch =
      parsed.runMode !== undefined || parsed.cwd !== undefined || parsed.modelOverride !== undefined
      || parsed.effortLevel !== undefined || parsed.autoConversationId !== undefined;
    if (hasRuntimePatch) {
      this.#runtimeStore.upsert(routineId, {
        runMode: parsed.runMode, cwd: parsed.cwd, modelOverride: parsed.modelOverride,
        effortLevel: parsed.effortLevel, autoConversationId: parsed.autoConversationId, updatedAt: updated.updatedAt,
      });
    }
    if (parsed.executionMode !== undefined || parsed.scriptConfig !== undefined) {
      this.#scriptStore.upsert(routineId, {
        executionMode: parsed.executionMode, scriptConfig: parsed.scriptConfig, updatedAt: updated.updatedAt,
      });
    }
    return this.#hydrate(updated);
  }

  deleteRoutine(routineId: string): boolean {
    const deleted = this.#store.deleteRoutine(routineId);
    if (deleted) this.#onRoutineDeleted?.(routineId);
    return deleted;
  }

  async triggerRoutineNow(routineId: string): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const rawRoutine = this.#store.getRoutine(routineId);
    if (!rawRoutine) throw new Error(`Routine not found: ${routineId}`);
    const routine = this.#hydrate(rawRoutine);
    this.#inFlight.add(routineId);
    const startedAt = new Date();
    try {
      const destination = resolveRoutineDestination({
        store: this.#store, runtimeStore: this.#runtimeStore, sessionPool: this.#sessionPool,
        emitStreamEvent: this.#emitStreamEvent, routine, workspaceRoot: this.#workspaceRoot, startedAt,
      });
      if (destination.kind === 'missing_bound') {
        return this.#handleMissingBoundConversation(destination.routine, startedAt);
      }
      try {
        if (destination.routine.executionMode === 'script' && destination.routine.scriptConfig?.command.trim()) {
          return await this.#executeScriptRoutine(destination, startedAt);
        }
        return await this.#executeLlmRoutine(destination, startedAt);
      } finally {
        destination.cleanupRuntimeConfig?.();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#store.updateRoutine(routineId, {
        lastRunAt: startedAt.toISOString(),
        nextRunAt: routine.enabled ? computeNextRunIso(routine, new Date()) : undefined,
        lastStatus: `error: ${msg}`,
      });
      throw error;
    } finally {
      this.#inFlight.delete(routineId);
    }
  }

  #handleMissingBoundConversation(
    routine: RoutineRecord,
    startedAt: Date,
  ): { routine: RoutineRecord; suppressedIdle: boolean } {
    const updated = this.#store.updateRoutine(routine.id, {
      enabled: false,
      lastRunAt: startedAt.toISOString(),
      nextRunAt: undefined,
      lastStatus: 'bound_conversation_missing',
    });
    this.#emitStreamEvent({
      conversationId: updated.conversationId,
      threadId: updated.threadId,
      payload: {
        type: 'routine_triggered',
        routineId: updated.id,
        conversationId: updated.conversationId,
        suppressedIdle: false,
      },
    });
    return { routine: this.#hydrate(updated), suppressedIdle: false };
  }

  #dispatchPrompt(dest: Extract<ResolvedRoutineDestination, { kind: 'ready' }>, promptText: string) {
    return this.#sessionPool.dispatchAndWait({
      conversationId: dest.conversationId,
      threadId: dest.threadId,
      partnerId: dest.routine.partnerId,
      harness: dest.effectiveHarness,
      cwd: dest.cwd,
      promptText,
      provenance: { callerId: 'routine-scheduler', callerKind: 'lead', attested: true },
      ...(dest.normalizedModel ? { routeModelId: dest.normalizedModel } : {}),
    });
  }

  async #executeLlmRoutine(
    dest: Extract<ResolvedRoutineDestination, { kind: 'ready' }>,
    startedAt: Date,
  ): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const result = await this.#dispatchPrompt(dest, dest.routine.prompt);
    const suppressedIdle = dest.routine.silentWhenIdle && result.suppressedNoReply;
    const lastStatus = suppressedIdle ? 'suppressed_idle' : result.suppressedNoReply ? 'completed_empty' : 'completed';
    return this.#finalizeRoutineRun(dest.routine, dest.conversationId, dest.threadId, startedAt, lastStatus, suppressedIdle);
  }

  async #executeScriptRoutine(
    dest: Extract<ResolvedRoutineDestination, { kind: 'ready' }>,
    startedAt: Date,
  ): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const { routine } = dest;
    const scriptConfig = routine.scriptConfig!;
    const runResult = await runRoutineScript({ command: scriptConfig.command, cwd: dest.cwd, timeoutMs: scriptConfig.timeoutMs });
    this.#scriptStore.recordRunResult(routine.id, { exitCode: runResult.exitCode, outputTail: runResult.outputTail });
    const decision = evaluateScriptEscalation({
      exitCode: runResult.exitCode, timedOut: runResult.timedOut, output: runResult.output, config: scriptConfig,
    });
    if (!decision.shouldEscalate) {
      return this.#finalizeRoutineRun(routine, dest.conversationId, dest.threadId, startedAt, 'script_ok', routine.silentWhenIdle);
    }
    const alertPrompt = buildScriptAlertPrompt(routine, runResult, decision.reason ?? 'non_zero_exit');
    const dispatch = await this.#dispatchPrompt(dest, alertPrompt);
    const suppressedIdle = routine.silentWhenIdle && dispatch.suppressedNoReply;
    return this.#finalizeRoutineRun(routine, dest.conversationId, dest.threadId, startedAt, 'script_escalated', suppressedIdle);
  }

  #finalizeRoutineRun(
    routine: RoutineRecord,
    targetConversationId: string,
    targetThreadId: string | null,
    startedAt: Date,
    lastStatus: string,
    suppressedIdle: boolean,
  ): { routine: RoutineRecord; suppressedIdle: boolean } {
    const updated = this.#store.updateRoutine(routine.id, {
      lastRunAt: startedAt.toISOString(),
      nextRunAt: routine.enabled ? computeNextRunIso(routine, new Date()) : undefined,
      lastStatus,
    });
    this.#emitStreamEvent({
      conversationId: targetConversationId,
      threadId: targetThreadId,
      payload: {
        type: 'routine_triggered',
        routineId: updated.id,
        conversationId: targetConversationId,
        suppressedIdle,
      },
    });
    return { routine: this.#hydrate(updated), suppressedIdle };
  }

  start(tickIntervalMs = 1_000): void {
    if (this.#timer !== null) return;
    if (!Number.isInteger(tickIntervalMs) || tickIntervalMs < 10) {
      throw new RangeError(`tickIntervalMs must be an integer >= 10, received ${tickIntervalMs}`);
    }
    this.#timer = setInterval(() => {
      void this.tick();
    }, tickIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    const nowMs = now.getTime();
    const due = this.#store.listRoutines().filter((routine) => {
      if (!routine.enabled || !routine.nextRunAt || this.#inFlight.has(routine.id)) return false;
      const scheduledMs = Date.parse(routine.nextRunAt);
      return Number.isFinite(scheduledMs) && scheduledMs <= nowMs;
    });
    for (const routine of due) {
      try {
        await this.triggerRoutineNow(routine.id);
      } catch {
        // Error state already recorded on routine; isolate failures across scheduled routines.
      }
    }
  }
}
