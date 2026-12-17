/**
 * Purpose: Destination conversation resolver, auto-DM materializer, and model/effort execution helper for RoutineScheduler.
 * Context: Implements 3-mode destination (bound, persistent, fresh), smart-route normalization, and safe runtimeConfig scoping.
 * Exports/Usage: Export normalizeRoutineModelOverride, resolveRoutineDestination, and ResolvedRoutineDestination.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, and ../db/*.
 */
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
    meta: { origin: 'routine', initiatorId: params.routine.id },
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
  const nextModel = params.normalizedModel ?? (params.isAutoOwned && params.routine.modelOverride === null ? undefined : prev?.modelOverride);
  const nextEffort = params.routine.effortLevel ?? (params.isAutoOwned && params.routine.effortLevel === null ? undefined : prev?.effortLevel);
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

function resolveBoundDestination(params: {
  store: DaemonSqliteStore;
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
  let cleanupRuntimeConfig: (() => void) | undefined;
  if (params.normalizedModel !== null || params.routine.effortLevel != null) {
    const prevCfg = params.store.getConversationRuntimeConfig(conv.id);
    params.store.upsertConversationRuntimeConfig(conv.id, {
      ...(prevCfg ?? {}),
      harness: params.effectiveHarness,
      ...(params.normalizedModel ? { modelOverride: params.normalizedModel } : {}),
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
    normalizedModel: params.normalizedModel,
    effectiveHarness: params.effectiveHarness,
    cleanupRuntimeConfig,
  };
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
  const autoConv = autoId ? params.store.getConversation(autoId) : undefined;
  const activeAuto = autoConv && autoConv.trashedAt === null ? autoConv : undefined;
  const boundId = params.routine.conversationId.trim();
  const boundConv = !activeAuto && boundId ? params.store.getConversation(boundId) : undefined;
  const reusable = activeAuto ?? (boundConv && boundConv.trashedAt === null ? boundConv : undefined);
  if (reusable) {
    const isAutoOwned = Boolean(autoId && reusable.id === autoId);
    syncReusedPersistentRuntimeConfig({
      store: params.store,
      conversationId: reusable.id,
      isAutoOwned,
      routine: params.routine,
      effectiveHarness: params.effectiveHarness,
      normalizedModel: params.normalizedModel,
    });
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

export function resolveRoutineDestination(params: {
  store: DaemonSqliteStore;
  runtimeStore: RoutineRuntimeStore;
  sessionPool: PartnerSessionPool;
  emitStreamEvent: RoutineStreamEmitter;
  routine: RoutineRecord;
  workspaceRoot?: string;
  startedAt: Date;
}): ResolvedRoutineDestination {
  const runMode = resolveRoutineRunMode(params.routine);
  const normalizedModel = normalizeRoutineModelOverride(params.routine.modelOverride);
  const effectiveHarness = resolveRoutineExecutionHarness(params.routine, normalizedModel, params.sessionPool);

  if (runMode === 'bound') {
    return resolveBoundDestination({
      store: params.store,
      routine: params.routine,
      workspaceRoot: params.workspaceRoot,
      effectiveHarness,
      normalizedModel,
    });
  }
  if (runMode === 'persistent') {
    return resolvePersistentDestination({
      store: params.store,
      runtimeStore: params.runtimeStore,
      emitStreamEvent: params.emitStreamEvent,
      routine: params.routine,
      workspaceRoot: params.workspaceRoot,
      effectiveHarness,
      normalizedModel,
    });
  }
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
