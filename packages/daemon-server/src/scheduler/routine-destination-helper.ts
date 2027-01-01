/**
 * Purpose: Destination conversation resolver, auto-DM materializer, and model/effort execution helper for RoutineScheduler.
 * Context: Implements 3-mode destination (bound, persistent, fresh), smart-route normalization, and safe runtimeConfig scoping.
 * Exports/Usage: Export normalizeRoutineModelOverride, resolveRoutineDestination, and ResolvedRoutineDestination.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, and ../db/*.
 */
import { CURATOR, parseMemoryCurationScope } from './memory-curation-scope.ts';
import { resolveHarnessForModel } from '../engines/model-harness-router.ts';
import type { WorkbenchSettings } from '../contracts-settings.ts';
import { randomUUID } from 'node:crypto';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  ConversationRecord,
  ConversationRuntimeConfig,
  DaemonStreamEnvelope,
  DaemonStreamPayload,
  RoutineRecord,
  RoutineRunMode,
} from '../contracts.ts';
import type { RoutineRuntimeStore } from '../db/routine-runtime-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { isSmartRouteModelId, resolveSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import { dt } from '../i18n/index.ts';
import type { PartnerSessionPool } from '../orchestrator/session-pool.ts';

export type RoutineStreamEmitter = (input: {
  conversationId?: string;
  threadId?: string | null;
  timestamp?: string;
  payload: DaemonStreamPayload;
}) => DaemonStreamEnvelope;

export type ResolvedRoutineDestination =
  | {
      readonly kind: 'missing_bound';
      readonly routine: RoutineRecord;
    }
  | {
      readonly kind: 'ready';
      readonly routine: RoutineRecord;
      readonly conversationId: string;
      readonly threadId: string | null;
      readonly cwd: string;
      readonly normalizedModel: string | null;
      readonly effectiveHarness: HarnessId;
      readonly cleanupRuntimeConfig?: () => void;
    };

export function normalizeRoutineModelOverride(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('smart-route:')) {
    const routeId = trimmed.slice('smart-route:'.length).trim();
    return routeId ? `route:${routeId}` : null;
  }
  return trimmed;
}

export function resolveRoutineRunMode(routine: Pick<RoutineRecord, 'runMode' | 'conversationId' | 'persistentSession'>): RoutineRunMode {
  if (routine.runMode === 'bound' || routine.runMode === 'persistent' || routine.runMode === 'fresh') {
    return routine.runMode;
  }
  if (routine.conversationId.trim().length > 0) return 'bound';
  return routine.persistentSession ? 'persistent' : 'bound';
}

export function resolveRoutineExecutionHarness(
  routine: RoutineRecord,
  normalizedModel: string | null,
  sessionPool: PartnerSessionPool,
): HarnessId {
  if (normalizedModel && isSmartRouteModelId(normalizedModel)) {
    const routes = sessionPool.smartRouteStore.listRoutes();
    const target = resolveSmartRouteTarget(normalizedModel, routes, undefined, sessionPool.routeSourceAvailabilityCheck);
    if (target) return target.engine;
  }
  return routine.harness;
}

function formatFreshRoutineStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function resolveBaseRoutineCwd(routine: RoutineRecord, fallbackCwd?: string, workspaceRoot?: string): string {
  return routine.cwd?.trim() || fallbackCwd?.trim() || workspaceRoot?.trim() || process.cwd();
}

function buildConversationRuntimeSeed(
  routine: RoutineRecord,
  effectiveHarness: HarnessId,
  normalizedModel: string | null,
  nowIso: string,
): ConversationRuntimeConfig {
  return {
    harness: effectiveHarness,
    ...(normalizedModel ? { modelOverride: normalizedModel } : {}),
    ...(routine.effortLevel ? { effortLevel: routine.effortLevel } : {}),
    updatedAt: nowIso,
  };
}

function createDedicatedRoutineConversation(params: {
  store: DaemonSqliteStore;
  runtimeStore: RoutineRuntimeStore;
  emitStreamEvent: RoutineStreamEmitter;
  routine: RoutineRecord;
  title: string;
  cwd: string;
  effectiveHarness: HarnessId;
  normalizedModel: string | null;
}): { conversation: ConversationRecord; routine: RoutineRecord } {
  const nowIso = new Date().toISOString();
  const convId = `conv_${randomUUID()}`;
  const runtimeConfig = buildConversationRuntimeSeed(params.routine, params.effectiveHarness, params.normalizedModel, nowIso);
  const created = params.store.createConversation({
    id: convId,
    kind: 'dm',
    title: params.title,
    replyMode: 'all',
    cwd: params.cwd,
    keepAlive: true,
    dedicatedPartnerId: null,
    members: [
      {
        conversationId: convId,
        partnerId: params.routine.partnerId,
        harness: params.effectiveHarness,
        role: 'lead',
        position: 0,
        lastSeenSeq: 0,
      },
    ],
    distillMode: 'off',
    meta: routineMeta(params.routine.id),
    runtimeConfig,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  params.emitStreamEvent({
    conversationId: created.id,
    payload: { type: 'conversation_upserted', conversation: created },
  });
  params.runtimeStore.upsert(params.routine.id, { autoConversationId: created.id, updatedAt: nowIso });
  return { conversation: created, routine: { ...params.routine, autoConversationId: created.id } };
}

function retainedSetting<T>(value: T | null | undefined, clear: boolean, previous?: T): T | undefined {
  if (clear && value == null) return undefined;
  return value ?? previous;
}

function syncReusedPersistentRuntimeConfig(params: {
  store: DaemonSqliteStore;
  conversationId: string;
  isAutoOwned: boolean;
  routine: RoutineRecord;
  effectiveHarness: HarnessId;
  normalizedModel: string | null;
}): void {
  const prev = params.store.getConversationRuntimeConfig(params.conversationId);
  if (!params.isAutoOwned && !params.normalizedModel && !params.routine.effortLevel) return;
  const nowIso = new Date().toISOString();
  const nextModel = retainedSetting(params.normalizedModel, params.isAutoOwned && params.routine.modelOverride === null, prev?.modelOverride);
  const nextEffort = retainedSetting(params.routine.effortLevel, params.isAutoOwned && params.routine.effortLevel === null, prev?.effortLevel);
  const { modelOverride: _prevModel, effortLevel: _prevEffort, ...rest } = prev ?? {};
  const next: ConversationRuntimeConfig = {
    ...rest,
    harness: params.effectiveHarness,
    ...(nextModel ? { modelOverride: nextModel } : {}),
    ...(nextEffort ? { effortLevel: nextEffort } : {}),
    updatedAt: nowIso,
  };
  params.store.upsertConversationRuntimeConfig(params.conversationId, next);
}

function findActiveEpochHarness(
  store: DaemonSqliteStore,
  conversationId: string,
  partnerId: string,
  threadId: string | null,
): HarnessId | undefined {
  try {
    const row = (threadId
      ? store.db
          .prepare(
            "SELECT harness FROM session_epochs WHERE conversation_id = ? AND partner_id = ? AND thread_id = ? AND status = 'active' AND context_tokens > 0 ORDER BY epoch_no DESC LIMIT 1",
          )
          .get(conversationId, partnerId, threadId)
      : store.db
          .prepare(
            "SELECT harness FROM session_epochs WHERE conversation_id = ? AND partner_id = ? AND (thread_id IS NULL OR thread_id = '') AND status = 'active' AND context_tokens > 0 ORDER BY epoch_no DESC LIMIT 1",
          )
          .get(conversationId, partnerId)) as { harness?: string | null } | undefined;
    return row?.harness === 'agy' || row?.harness === 'claude-code' ? row.harness : undefined;
  } catch {
    return undefined;
  }
}

function resolveActiveGroupLeadHarness(
  store: DaemonSqliteStore,
  sessionPool: PartnerSessionPool,
  conv: ConversationRecord,
  partnerId: string,
  threadId: string | null,
): HarnessId | undefined {
  if (conv.kind !== 'group') return undefined;
  const live = sessionPool
    .listConversationSessions(conv.id)
    .find((s) => s.partnerId === partnerId && (s.threadId ?? null) === threadId);
  if (live) return live.harness;
  const activeEpochHarness = findActiveEpochHarness(store, conv.id, partnerId, threadId);
  if (activeEpochHarness) return activeEpochHarness;
  const persisted = store.getPartnerScopeSession(conv.id, threadId, partnerId);
  if (persisted?.externalSessionId) return persisted.harness;
  return undefined;
}

function findSameEngineRouteModel(
  sessionPool: PartnerSessionPool,
  normalizedModel: string,
  targetHarness: HarnessId,
): string | null {
  if (!isSmartRouteModelId(normalizedModel)) return null;
  const routeId = normalizedModel.slice('route:'.length).trim();
  const route = sessionPool.smartRouteStore.listRoutes().find((r) => r.id === routeId);
  if (!route) return null;
  const isAvailable = sessionPool.routeSourceAvailabilityCheck;
  for (const source of route.sources) {
    if (source.engine !== targetHarness) continue;
    if (isAvailable && !isAvailable(source)) continue;
    return source.providerId ? `${source.providerId}:${source.modelId}` : source.modelId;
  }
  return null;
}

function resolveProtectedGroupBoundExecution(params: {
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
  conv: ConversationRecord;
  routine: RoutineRecord;
  effectiveHarness: HarnessId;
  normalizedModel: string | null;
}): { effectiveHarness: HarnessId; normalizedModel: string | null; skipRuntimeOverride: boolean } {
  const { conv, routine, store, sessionPool } = params;
  if (conv.kind !== 'group') {
    return { effectiveHarness: params.effectiveHarness, normalizedModel: params.normalizedModel, skipRuntimeOverride: false };
  }
  const activeHarness = resolveActiveGroupLeadHarness(store, sessionPool, conv, routine.partnerId, routine.threadId ?? null);
  if (params.normalizedModel === null) {
    const memberHarness = conv.members.find((m) => m.partnerId === routine.partnerId)?.harness;
    const inherited = activeHarness ?? conv.runtimeConfig?.harness ?? memberHarness ?? params.effectiveHarness;
    return { effectiveHarness: inherited, normalizedModel: null, skipRuntimeOverride: false };
  }
  if (!activeHarness || activeHarness === params.effectiveHarness) {
    return { effectiveHarness: params.effectiveHarness, normalizedModel: params.normalizedModel, skipRuntimeOverride: false };
  }
  // Protect active group lead epochs from cross-engine hijacking by heterogeneous bound routines.
  const sameEngineModel = findSameEngineRouteModel(sessionPool, params.normalizedModel, activeHarness);
  if (sameEngineModel) {
    return { effectiveHarness: activeHarness, normalizedModel: sameEngineModel, skipRuntimeOverride: false };
  }
  return { effectiveHarness: activeHarness, normalizedModel: null, skipRuntimeOverride: true };
}

function resolveBoundDestination(params: {
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
  routine: RoutineRecord;
  workspaceRoot?: string;
  effectiveHarness: HarnessId;
  normalizedModel: string | null;
}): ResolvedRoutineDestination {
  const convId = params.routine.conversationId.trim();
  const conv = convId ? params.store.getConversation(convId) : undefined;
  if (!conv || conv.trashedAt !== null) {
    return { kind: 'missing_bound', routine: params.routine };
  }
  const cwd = resolveBaseRoutineCwd(params.routine, conv.cwd, params.workspaceRoot);
  const protectedExec = resolveProtectedGroupBoundExecution({
    store: params.store, sessionPool: params.sessionPool, conv,
    routine: params.routine, effectiveHarness: params.effectiveHarness, normalizedModel: params.normalizedModel,
  });
  let cleanupRuntimeConfig: (() => void) | undefined;
  if (!protectedExec.skipRuntimeOverride && (protectedExec.normalizedModel !== null || params.routine.effortLevel != null)) {
    const prevCfg = params.store.getConversationRuntimeConfig(conv.id);
    params.store.upsertConversationRuntimeConfig(conv.id, {
      ...(prevCfg ?? {}),
      harness: protectedExec.effectiveHarness,
      ...(protectedExec.normalizedModel ? { modelOverride: protectedExec.normalizedModel } : {}),
      ...(params.routine.effortLevel ? { effortLevel: params.routine.effortLevel } : {}),
      updatedAt: new Date().toISOString(),
    });
    cleanupRuntimeConfig = () => {
      if (prevCfg) params.store.upsertConversationRuntimeConfig(conv.id, prevCfg);
      else params.store.db.prepare('DELETE FROM conversation_runtime_configs WHERE conversation_id = ?').run(conv.id);
    };
  }
  return {
    kind: 'ready',
    routine: params.routine,
    conversationId: conv.id,
    threadId: params.routine.threadId,
    cwd,
    normalizedModel: protectedExec.normalizedModel,
    effectiveHarness: protectedExec.effectiveHarness,
    cleanupRuntimeConfig,
  };
}

function activeConversation(store: DaemonSqliteStore, id?: string | null) {
  const key = id?.trim();
  const conversation = key ? store.getConversation(key) : undefined;
  return conversation?.trashedAt === null ? conversation : undefined;
}

function resolvePersistentDestination(params: {
  store: DaemonSqliteStore;
  runtimeStore: RoutineRuntimeStore;
  emitStreamEvent: RoutineStreamEmitter;
  routine: RoutineRecord;
  workspaceRoot?: string;
  effectiveHarness: HarnessId;
  normalizedModel: string | null;
}): ResolvedRoutineDestination {
  const autoId = params.routine.autoConversationId?.trim();
  const reusable = activeConversation(params.store, autoId) ?? activeConversation(params.store, params.routine.conversationId);
  if (reusable) {
    const isAutoOwned = Boolean(autoId && reusable.id === autoId);
    syncReusedPersistentRuntimeConfig({ ...params, conversationId: reusable.id, isAutoOwned });
    return {
      kind: 'ready',
      routine: params.routine,
      conversationId: reusable.id,
      threadId: isAutoOwned ? null : params.routine.threadId,
      cwd: resolveBaseRoutineCwd(params.routine, reusable.cwd, params.workspaceRoot),
      normalizedModel: params.normalizedModel,
      effectiveHarness: params.effectiveHarness,
    };
  }
  const cwd = resolveBaseRoutineCwd(params.routine, undefined, params.workspaceRoot);
  const created = createDedicatedRoutineConversation({
    store: params.store,
    runtimeStore: params.runtimeStore,
    emitStreamEvent: params.emitStreamEvent,
    routine: params.routine,
    title: dt('scheduler.routineConvTitle', { name: params.routine.name }),
    cwd,
    effectiveHarness: params.effectiveHarness,
    normalizedModel: params.normalizedModel,
  });
  return {
    kind: 'ready',
    routine: created.routine,
    conversationId: created.conversation.id,
    threadId: null,
    cwd,
    normalizedModel: params.normalizedModel,
    effectiveHarness: params.effectiveHarness,
  };
}

function routineMeta(id: string) {
  const curationScope = parseMemoryCurationScope(id);
  return { origin: 'routine' as const, initiatorId: id, ...(curationScope ? { ephemeral: true, curationScope } : {}) };
}

type Defaults = Pick<
  WorkbenchSettings,
  'defaultHarness' | 'defaultStartupModel' | 'defaultAuxModel' | 'defaultMemoryCurationModel'
>;
function resolveCurationCandidate(model: string, pool: PartnerSessionPool, fallback: HarnessId, explicit: boolean) {
  const routes = pool.smartRouteStore.listRoutes();
  const available = pool.routeSourceAvailabilityCheck;
  if (isSmartRouteModelId(model)) {
    const target = resolveSmartRouteTarget(model, routes, undefined, available);
    if (target) return target.engine;
    return explicit ? fallback : undefined;
  }
  const catalog = pool.engineService?.getCachedModelsCatalog()?.models;
  if (!explicit && catalog?.length && !catalog.some(entry => entry.id === model)) return;
  const engine = resolveHarnessForModel(model, fallback, catalog, fallback, routes, available);
  if (!explicit && available?.({ engine, modelId: model }) === false) return;
  return engine;
}

export function resolveCurationModel(routine: RoutineRecord, pool: PartnerSessionPool, settings?: Defaults) {
  const fallback = settings?.defaultHarness ?? routine.harness;
  const explicit = normalizeRoutineModelOverride(routine.modelOverride);
  for (const raw of [explicit, settings?.defaultMemoryCurationModel, settings?.defaultAuxModel, settings?.defaultStartupModel]) {
    const normalizedModel = normalizeRoutineModelOverride(raw);
    if (!normalizedModel) continue;
    const effectiveHarness = resolveCurationCandidate(normalizedModel, pool, fallback, Boolean(explicit));
    if (effectiveHarness) return { normalizedModel, effectiveHarness };
  }
  return { normalizedModel: null, effectiveHarness: fallback };
}

export function resolveRoutineDestination(params: {
  settings?: Defaults;
  store: DaemonSqliteStore;
  runtimeStore: RoutineRuntimeStore;
  sessionPool: PartnerSessionPool;
  emitStreamEvent: RoutineStreamEmitter;
  routine: RoutineRecord;
  workspaceRoot?: string;
  startedAt: Date;
}): ResolvedRoutineDestination {
  const scope = parseMemoryCurationScope(params.routine.id);
  if (Boolean(scope) !== (params.routine.partnerId === CURATOR)) throw new Error('[CURATION_SCOPE_FORBIDDEN] Invalid executor.');
  const runMode = scope ? 'fresh' : resolveRoutineRunMode(params.routine);
  const model = normalizeRoutineModelOverride(params.routine.modelOverride);
  const { normalizedModel, effectiveHarness } = scope
    ? resolveCurationModel(params.routine, params.sessionPool, params.settings)
    : { normalizedModel: model, effectiveHarness: resolveRoutineExecutionHarness(params.routine, model, params.sessionPool) };

  const destination = { ...params, effectiveHarness, normalizedModel };
  if (runMode === 'bound') return resolveBoundDestination(destination);
  if (runMode === 'persistent') return resolvePersistentDestination(destination);
  const cwd = resolveBaseRoutineCwd(params.routine, undefined, params.workspaceRoot);
  const created = createDedicatedRoutineConversation({
    store: params.store,
    runtimeStore: params.runtimeStore,
    emitStreamEvent: params.emitStreamEvent,
    routine: params.routine,
    title: dt('scheduler.routineConvTitleStamped', { name: params.routine.name, stamp: formatFreshRoutineStamp(params.startedAt) }),
    cwd,
    effectiveHarness,
    normalizedModel,
  });
  return {
    kind: 'ready',
    routine: created.routine,
    conversationId: created.conversation.id,
    threadId: null,
    cwd,
    normalizedModel,
    effectiveHarness,
  };
}
