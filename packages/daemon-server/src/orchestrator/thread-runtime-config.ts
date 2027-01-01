/** Purpose: Plan and apply sparse topic runtime changes without rewriting group members.
 * Context: Serialize updates per topic and keep session and epoch transitions in that scope.
 * Usage: updateThreadRuntimeConfig from ConversationCoordinator. */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { HarnessId, SessionRuntimeConfigPatch } from '@multiagent/agent-bridge/contracts';
import { UpdateConversationRuntimeConfigInputSchema, type CatalogModelEntry, type ConversationRecord,
  type ConversationRuntimeConfig, type UpdateConversationRuntimeConfigInput } from '../contracts.ts';
import { deleteThreadRuntimeConfig, upsertThreadRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveHarnessForModel, resolveModelOrRouteSelection } from '../engines/model-harness-router.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import { mergeConversationRuntimeConfig } from './conversation-runtime-helpers.ts';
import { isPooledSessionIdle } from './scope-session-lifecycle.ts';
import type { PartnerSessionPool } from './session-pool.ts';

interface Dependencies {
  store: DaemonSqliteStore;
  sessionPool: PartnerSessionPool;
  blackboard: BlackboardCoordinator;
  catalog?: readonly CatalogModelEntry[];
}

function mergeOverrides(previous: ConversationRuntimeConfig, patch: UpdateConversationRuntimeConfigInput) {
  if (patch.modelOverride !== null) return mergeConversationRuntimeConfig(previous, patch);
  // Reset the whole model selection, including its engine and quick controls.
  const { modelOverride, harness, effortLevel, ultracode, fastMode, ...rest } = previous;
  return mergeConversationRuntimeConfig(rest, patch);
}

function inferEngine(deps: Dependencies, main: ConversationRecord, local: ConversationRuntimeConfig) {
  const fallback = main.runtimeConfig?.harness ?? main.members[0]?.harness ?? 'agy';
  const preferred = local.harness ?? fallback;
  const compatible = local.modelOverride && !isModelValidForHarness(local.modelOverride, preferred)
    ? (preferred === 'agy' ? 'claude-code' : 'agy') : preferred;
  return resolveHarnessForModel(local.modelOverride, compatible, deps.catalog, fallback,
    deps.sessionPool.smartRouteStore.listRoutes(), deps.sessionPool.routeSourceAvailabilityCheck);
}

function saveOverrides(deps: Dependencies, conv: ConversationRecord, threadId: string,
  previous: ConversationRuntimeConfig, patch: UpdateConversationRuntimeConfigInput) {
  const local = mergeOverrides(previous, patch);
  const next = patch.modelOverride?.trim() ? { ...local, harness: inferEngine(deps, conv, { ...local, harness: patch.harness }) } : local;
  const hasOverride = Object.entries(next).some(([key, value]) => key !== 'updatedAt' && value !== undefined);
  if (hasOverride) return upsertThreadRuntimeConfig(deps.store.db, conv.id, threadId, next);
  deleteThreadRuntimeConfig(deps.store.db, threadId);
  return undefined;
}

function sessionChange(deps: Dependencies, before: ConversationRuntimeConfig, after: ConversationRuntimeConfig) {
  const changed = before.modelOverride !== after.modelOverride;
  const selection = changed ? resolveModelOrRouteSelection(after.modelOverride,
    deps.sessionPool.smartRouteStore.listRoutes(), undefined, { engineService: deps.sessionPool.engineService }) : undefined;
  const model = selection?.modelId ?? after.modelOverride;
  const reset = before.agentMode !== after.agentMode || (changed && !model)
    || (before.effortLevel !== undefined && after.effortLevel === undefined)
    || (before.permissionMode !== undefined && after.permissionMode === undefined);
  return { reset, patch: buildPatch(before, after, changed ? model : undefined) };
}

function buildPatch(before: ConversationRuntimeConfig, after: ConversationRuntimeConfig, model?: string): SessionRuntimeConfigPatch {
  return {
    ...(model ? { model } : {}),
    ...(after.effortLevel && before.effortLevel !== after.effortLevel ? { effortLevel: after.effortLevel } : {}),
    ...(after.permissionMode && before.permissionMode !== after.permissionMode ? { permissionMode: after.permissionMode } : {}),
    ...(before.ultracode !== after.ultracode ? { ultracode: after.ultracode ?? false } : {}),
    ...(before.fastMode !== after.fastMode ? { fastMode: after.fastMode ?? false } : {}),
  };
}

async function switchTopicEngines(deps: Dependencies, conv: ConversationRecord, threadId: string,
  before: ConversationRuntimeConfig, after: ConversationRuntimeConfig) {
  const { sessionPool, blackboard } = deps;
  const sessions = sessionPool.listConversationSessions(conv.id).filter((s) => s.threadId === threadId);
  for (const member of conv.members) {
    const { partnerId } = member;
    const live = sessions.find((s) => s.partnerId === partnerId);
    if (live && !isPooledSessionIdle(live)) continue;
    const epoch = blackboard.epochStore.getActiveEpoch(conv.id, partnerId, threadId);
    const previousHarness = live?.harness ?? (epoch?.harness as HarnessId | undefined) ?? before.harness ?? member.harness;
    const nextHarness = after.harness ?? member.harness;
    if (previousHarness === nextHarness) continue;
    await blackboard.rotateScopeEpochForHarnessSwitch({ conversationId: conv.id, threadId, partnerId, previousHarness, nextHarness });
    sessionPool.clearScopeExternalSessionBinding(conv.id, partnerId, nextHarness, threadId);
  }
}

async function applyTopicSessions(deps: Dependencies, conv: ConversationRecord, threadId: string,
  before: ConversationRuntimeConfig, after: ConversationRuntimeConfig) {
  const conversationId = conv.id;
  const change = sessionChange(deps, before, after);
  if (before.harness !== after.harness || before.modelOverride !== after.modelOverride) {
    await switchTopicEngines(deps, conv, threadId, before, after);
  }
  await deps.sessionPool.updateThreadRuntimeConfig(conversationId, threadId, change.patch, change.reset, after.harness ?? conv.members[0]?.harness);
}

function sameRuntime(a: ConversationRuntimeConfig, b: ConversationRuntimeConfig) {
  return a.modelOverride === b.modelOverride && a.harness === b.harness && a.effortLevel === b.effortLevel
    && a.ultracode === b.ultracode && a.fastMode === b.fastMode && a.permissionMode === b.permissionMode && a.agentMode === b.agentMode;
}

export async function syncInheritedTopics(deps: Dependencies, conv: ConversationRecord, after: ConversationRuntimeConfig) {
  const threads = deps.store.listThreads(conv.id);
  if (!threads.length) return;
  const live = new Set(deps.sessionPool.listConversationSessions(conv.id).map(s => s.threadId));
  for (const thread of threads) {
    const previous = { ...conv.runtimeConfig, ...thread.runtimeConfig };
    const next = { ...after, ...thread.runtimeConfig };
    if (!live.has(thread.id) && previous.harness === next.harness) continue;
    if (!live.has(thread.id) && !conv.members.some(m => deps.blackboard.epochStore.getActiveEpoch(conv.id, m.partnerId, thread.id))) continue;
    if (sameRuntime(previous, next)) continue;
    await applyTopicSessions(deps, conv, thread.id, previous, next);
  }
}

async function applyUpdate(deps: Dependencies, conversationId: string, threadId: string, patch: UpdateConversationRuntimeConfigInput) {
  const conv = deps.store.getConversation(conversationId);
  const thread = deps.store.getThread(threadId);
  if (!conv || !thread || thread.conversationId !== conversationId) throw new Error('Thread not found in conversation');
  const before = { ...conv.runtimeConfig, ...thread.runtimeConfig };
  const local = saveOverrides(deps, conv, threadId, thread.runtimeConfig ?? {}, patch);
  const after = { ...conv.runtimeConfig, ...local };
  await applyTopicSessions(deps, conv, threadId, before, after);
  return deps.store.getThread(threadId)!;
}

export function updateThreadRuntimeConfig(deps: Dependencies, conversationId: string, threadId: string, input: UpdateConversationRuntimeConfigInput) {
  const patch = UpdateConversationRuntimeConfigInputSchema.parse(input);
  return deps.sessionPool.runScopeSerialized(JSON.stringify(['runtime', conversationId, threadId]),
    () => applyUpdate(deps, conversationId, threadId, patch));
}

export async function rotateMainEpochs(deps: Pick<Dependencies, 'blackboard' | 'sessionPool'>, conv: ConversationRecord,
  prevHarness: HarnessId | undefined, targetHarness: HarnessId, hasMismatch: boolean) {
  const conversationId = conv.id;
  const mainSessions = deps.sessionPool.listConversationSessions(conversationId).filter((s) => s.threadId === null);
  for (const { partnerId, harness } of conv.members) {
    const live = mainSessions.find((s) => s.partnerId === partnerId);
    if (live && !isPooledSessionIdle(live)) continue;
    const epoch = deps.blackboard.epochStore.getActiveEpoch(conversationId, partnerId);
    const previousHarness = (epoch?.harness as HarnessId | undefined) ?? prevHarness ?? harness;
    if (previousHarness !== targetHarness || hasMismatch) {
      await deps.blackboard.rotateScopeEpochForHarnessSwitch({ conversationId, partnerId, previousHarness,
        nextHarness: targetHarness, reason: 'runtime_config_harness_switch' });
    }
    deps.sessionPool.clearScopeExternalSessionBinding(conversationId, partnerId, targetHarness, null);
  }
}
