/**
 * Purpose: Scope session idle-activity tracking, stale-resume fallback opening, and pool config/invalidation helpers.
 * Context: Keeps session-pool.ts <= 500 lines while supporting Track T18 idle release and stale-resume recovery.
 * Exports/Usage: Export PrimaryIdleCandidate, ScopeIdleMeta, idle candidate/close helpers, and openScopeSessionWithResumeFallback.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/sqlite-store.ts, and ./scope-turn-handler.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  inferAgyModelTierFromModelId,
  syncAgyAgentFilesModelTier,
  type PartnerOrchestrationHub,
} from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact,
  HarnessId,
  HarnessSessionHandle,
  ModelTier,
  OpenPartnerSessionRequest,
  PermissionPolicy,
  SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type {
  ConversationRuntimeConfig,
  PartnerScopeSessionRecord,
  RegisteredPartnerRecord,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveEffectiveRouteConvConfig } from './conversation-runtime-helpers.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import type { PartnerRegistryManager } from './partner-registry.ts';
import type { RuntimeMcpHost } from './runtime-mcp-host.ts';
import {
  clearPersistedScopeExternalSession,
  emitTurnErrorAndPersist,
  settleScopeHandoffs,
  type ChatMessageAppender,
  type EnsureScopeSessionInput,
  type PooledScopeSession,
  type StreamEmitter,
  type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import type { TurnWaiter } from './turn-trajectory.ts';
import {
  buildScopeSessionRequest,
  injectRuntimeMcpGrant,
  type PartnerLeaseDecision,
} from './session-lease-helper.ts';

export interface ScopeIdleMeta {
  lastActivityAt: number;
  turnGeneration: number;
}

export interface PrimaryIdleCandidate {
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly lastActivityAt: number;
  readonly idleMs: number;
  readonly turnGeneration: number;
}

export function isPooledSessionIdle(pooled: PooledScopeSession): boolean {
  return pooled.activeTurn === null && !pooled.draining && pooled.handle.getState().state !== 'running';
}

export function touchScopeIdleMeta(
  idleMeta: Map<string, ScopeIdleMeta>,
  scopeKey: string,
  nowMs: number,
  bumpGeneration = false,
): void {
  const prev = idleMeta.get(scopeKey);
  if (!prev) {
    idleMeta.set(scopeKey, { lastActivityAt: nowMs, turnGeneration: bumpGeneration ? 1 : 0 });
    return;
  }
  prev.lastActivityAt = nowMs;
  if (bumpGeneration) prev.turnGeneration += 1;
}

export function collectPrimaryIdleCandidates(deps: {
  sessions: Iterable<PooledScopeSession>;
  idleMeta: ReadonlyMap<string, ScopeIdleMeta>;
  store: DaemonSqliteStore;
  nowMs: number;
}): PrimaryIdleCandidate[] {
  const candidates: PrimaryIdleCandidate[] = [];
  for (const pooled of deps.sessions) {
    const state = pooled.handle.getState().state;
    if (pooled.activeTurn !== null || pooled.draining || state !== 'idle') continue;
    const meta = deps.idleMeta.get(pooled.scopeKey);
    const lastActivityAt = meta?.lastActivityAt ?? deps.nowMs;
    const persisted = deps.store.getPartnerScopeSession(pooled.conversationId, pooled.threadId, pooled.partnerId);
    const externalSessionId = pooled.handle.externalSessionId ?? persisted?.externalSessionId ?? null;
    candidates.push({
      scopeKey: pooled.scopeKey,
      conversationId: pooled.conversationId,
      threadId: pooled.threadId,
      partnerId: pooled.partnerId,
      harness: pooled.harness,
      daemonSessionId: pooled.handle.sessionId,
      externalSessionId,
      lastActivityAt,
      idleMs: Math.max(0, deps.nowMs - lastActivityAt),
      turnGeneration: meta?.turnGeneration ?? 0,
    });
  }
  return candidates;
}

export async function closeIdleScopeSessionIfStillIdle(deps: {
  sessions: ReadonlyMap<string, PooledScopeSession>;
  idleMeta: ReadonlyMap<string, ScopeIdleMeta>;
  orchestration: PartnerOrchestrationHub;
  scopeKey: string;
  expectedTurnGeneration: number;
  closeScopeSession: (scopeKey: string) => Promise<void>;
}): Promise<boolean> {
  const pooled = deps.sessions.get(deps.scopeKey);
  if (!pooled || pooled.activeTurn !== null || pooled.draining) return false;
  if (pooled.handle.getState().state !== 'idle') return false;
  const currentGen = deps.idleMeta.get(deps.scopeKey)?.turnGeneration ?? 0;
  if (currentGen !== deps.expectedTurnGeneration) return false;
  if (deps.orchestration.getQueueStatus(deps.scopeKey).items.length > 0) return false;
  await deps.closeScopeSession(deps.scopeKey);
  return true;
}

export async function openScopeSessionWithResumeFallback(deps: {
  harness: HarnessId;
  buildRequest: (resumeExternalSessionId: string | undefined) => OpenPartnerSessionRequest;
  openHandle: (harness: HarnessId, request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
  resumeExternalSessionId?: string;
  allowFallbackOnFailure?: boolean;
  onStaleResumeCleared?: () => void;
}): Promise<HarnessSessionHandle> {
  try {
    return await deps.openHandle(deps.harness, deps.buildRequest(deps.resumeExternalSessionId));
  } catch (err) {
    if (!deps.resumeExternalSessionId || deps.allowFallbackOnFailure === false) throw err;
    deps.onStaleResumeCleared?.();
    return await deps.openHandle(deps.harness, deps.buildRequest(undefined));
  }
}

export async function updateConversationSessionsConfig(deps: {
  sessions: ReadonlyMap<string, PooledScopeSession>;
  activeRouteTargets: Map<string, unknown>;
  conversationId: string;
  patch: SessionRuntimeConfigPatch;
  resetSessions: boolean;
  targetHarness?: HarnessId;
  closeScopeSession: (scopeKey: string) => Promise<void>;
}): Promise<void> {
  if (deps.resetSessions || deps.patch.model !== undefined) {
    for (const k of [...deps.activeRouteTargets.keys()]) {
      if (k.startsWith(`${deps.conversationId}::`)) deps.activeRouteTargets.delete(k);
    }
  }
  for (const [scopeKey, pooled] of [...deps.sessions.entries()]) {
    if (pooled.conversationId !== deps.conversationId || pooled.handle.getState().state === 'closed') continue;
    const mismatch = deps.targetHarness !== undefined && pooled.harness !== deps.targetHarness;
    if (deps.resetSessions || mismatch) {
      if (mismatch || isPooledSessionIdle(pooled)) await deps.closeScopeSession(scopeKey);
      continue;
    }
    if (Object.keys(deps.patch).length > 0) {
      await pooled.handle.updateSessionConfig(deps.patch);
      if (deps.patch.model) pooled.modelOverride = deps.patch.model;
    }
  }
}

export async function invalidateDependentScopeSessions(deps: {
  sessions: ReadonlyMap<string, PooledScopeSession>;
  registry: PartnerRegistryManager;
  changedPartnerId: string;
  closeScopeSession: (scopeKey: string) => Promise<void>;
}): Promise<void> {
  for (const [scopeKey, pooled] of [...deps.sessions.entries()]) {
    if (pooled.partnerId === deps.changedPartnerId || !isPooledSessionIdle(pooled)) continue;
    const manifest = deps.registry.getPartnerManifest(pooled.partnerId);
    if (!manifest?.delegatesTo || manifest.delegatesTo.includes(deps.changedPartnerId)) {
      deps.registry.invalidatePartner(pooled.partnerId);
      await deps.closeScopeSession(scopeKey);
    }
  }
}

export async function syncAgyTierForScope(deps: {
  input: EnsureScopeSessionInput;
  artifact: CompiledPartnerArtifact;
  modelId: string | undefined;
  runtimeAgyDir: string;
  onSyncAgyModelTier?: (info: {
    conversationId: string;
    partnerId: string;
    modelId: string;
    previousTier: ModelTier;
    desiredTier: ModelTier;
  }) => void | Promise<void>;
}): Promise<CompiledPartnerArtifact> {
  const desiredTier = inferAgyModelTierFromModelId(deps.modelId);
  if (!desiredTier || !deps.modelId) return deps.artifact;
  const runtimeAgentPath = path.join(deps.runtimeAgyDir, '.agents', 'agents', `${deps.artifact.partnerId}.md`);
  const synced = await syncAgyAgentFilesModelTier([deps.artifact.compiledFilePath, runtimeAgentPath], desiredTier);
  const previousTier = synced.previousTier ?? deps.artifact.subagentSpec.model;
  if (synced.changed || (!synced.previousTier && previousTier !== desiredTier)) {
    await deps.onSyncAgyModelTier?.({
      conversationId: deps.input.conversationId,
      partnerId: deps.input.partnerId,
      modelId: deps.modelId,
      previousTier,
      desiredTier,
    });
  }
  return deps.artifact.subagentSpec.model === desiredTier
    ? deps.artifact
    : { ...deps.artifact, subagentSpec: { ...deps.artifact.subagentSpec, model: desiredTier } };
}

export interface OpenAndPersistScopeSessionDeps {
  input: EnsureScopeSessionInput;
  scopeKey: string;
  effectiveCwd: string;
  syncedArtifact: CompiledPartnerArtifact;
  launchSpec: SessionLaunchSpec | undefined;
  persisted: PartnerScopeSessionRecord | undefined;
  lease: PartnerLeaseDecision;
  forceFreshInput: boolean;
  permissionPolicy: PermissionPolicy | undefined;
  effectiveConvConfig: ConversationRuntimeConfig | undefined;
  routeEffortLevel: ConversationRuntimeConfig['effortLevel'];
  partnerRecord: RegisteredPartnerRecord | undefined;
  binaryPathOverride: string | undefined;
  extraEnv: Record<string, string> | undefined;
  registry: PartnerRegistryManager;
  runtimeMcpHost: RuntimeMcpHost;
  blackboardStore: GroupBlackboardStore;
  store: DaemonSqliteStore;
  openHandle: (harness: HarnessId, request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
}

async function bindMcpAndOpenScopeHandle(
  deps: OpenAndPersistScopeSessionDeps,
  forceFresh: boolean,
): Promise<{ handle: HarnessSessionHandle; runtimeMcpToken: string; runtimeEpochSha256: string }> {
  const partnerDir = [deps.registry.partnersRootDir, deps.registry.statePartnersDir]
    .map((r) => path.join(r, deps.input.partnerId))
    .find((d) => fs.existsSync(path.join(d, 'manifest.json')));
  const { token: runtimeMcpToken, grant } = await deps.runtimeMcpHost.bindSession({
    partnerId: deps.input.partnerId,
    conversationId: deps.input.conversationId,
    workspaceRoot: deps.effectiveCwd,
    snapshot: deps.syncedArtifact.snapshot,
    partnerDir,
  });
  const artifact = injectRuntimeMcpGrant(deps.syncedArtifact, grant);
  const explicitResumeId = forceFresh ? undefined : deps.input.launchOverride?.resumeExternalSessionId;
  const persistedResumeId =
    forceFresh || explicitResumeId
      ? undefined
      : (deps.persisted?.harness === deps.input.harness ? deps.persisted.externalSessionId : undefined);
  const resumeExternalSessionId = explicitResumeId ?? persistedResumeId;
  const effConv = resolveEffectiveRouteConvConfig(deps.effectiveConvConfig, deps.routeEffortLevel);
  const handle = await openScopeSessionWithResumeFallback({
    harness: deps.input.harness,
    resumeExternalSessionId,
    allowFallbackOnFailure: Boolean(persistedResumeId),
    openHandle: deps.openHandle,
    onStaleResumeCleared: () =>
      clearPersistedScopeExternalSession(deps.store, deps.input.conversationId, deps.input.partnerId, deps.input.harness, deps.input.threadId),
    buildRequest: (resId) =>
      buildScopeSessionRequest({
        input: deps.input, artifact, launchSpec: deps.launchSpec, resumeExternalSessionId: resId,
        permissionPolicy: deps.permissionPolicy, convConfig: effConv, partnerRecord: deps.partnerRecord,
        binaryPathOverride: deps.binaryPathOverride, extraEnv: deps.extraEnv,
      }),
  });
  return { handle, runtimeMcpToken, runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256 };
}

export async function openAndPersistScopeSession(
  deps: OpenAndPersistScopeSessionDeps,
): Promise<{ handle: HarnessSessionHandle; runtimeMcpToken: string }> {
  const forceFresh = Boolean(deps.forceFreshInput || (deps.lease.action === 'rotate_lease' && deps.lease.forceFresh));
  const { handle, runtimeMcpToken, runtimeEpochSha256 } = await bindMcpAndOpenScopeHandle(deps, forceFresh);
  if (deps.lease.action === 'rotate_lease') {
    deps.blackboardStore.upsertCursor({
      conversationId: deps.input.conversationId, partnerId: deps.input.partnerId, leaseEpoch: deps.lease.nextLeaseEpoch,
      ...(forceFresh ? { estimatedTokens: 0, lastTurnAtMs: Date.now() } : {}),
    });
  }
  deps.store.upsertPartnerScopeSession({
    scopeKey: deps.scopeKey, conversationId: deps.input.conversationId, threadId: deps.input.threadId,
    partnerId: deps.input.partnerId, harness: deps.input.harness, daemonSessionId: handle.sessionId,
    externalSessionId: handle.externalSessionId, runtimeEpochSha256,
    launchCommand: handle.launchCommand, updatedAt: new Date().toISOString(),
  });
  return { handle, runtimeMcpToken };
}

export function runDrainedQueuedTurn(deps: {
  pooled: PooledScopeSession;
  formattedText: string;
  attachments: readonly import('@multiagent/agent-bridge/contracts').ImageAttachment[] | undefined;
  meta: { handoffId?: string; waiters: TurnWaiter[]; routeState?: TurnRouteAttemptState } | undefined;
  store: DaemonSqliteStore;
  emitStreamEvent: StreamEmitter;
  appendChatMessage: ChatMessageAppender;
  startBackgroundTurn: (
    pooled: PooledScopeSession,
    text: string,
    handoffIds: string[],
    waiters: TurnWaiter[],
    attachments?: readonly import('@multiagent/agent-bridge/contracts').ImageAttachment[],
    routeState?: TurnRouteAttemptState,
  ) => void;
}): void {
  const { pooled, meta } = deps;
  const handoffId = meta?.handoffId;
  const waiters = meta?.waiters ?? [];
  pooled.draining = false;
  if (pooled.handle.getState().state === 'closed') {
    const msg = 'Session closed before queued turn ran.';
    emitTurnErrorAndPersist({ emitStreamEvent: deps.emitStreamEvent, appendChatMessage: deps.appendChatMessage, target: pooled, code: 'SESSION_CLOSED', message: msg });
    if (handoffId) settleScopeHandoffs(deps.store, deps.emitStreamEvent, [handoffId], 'failed', msg);
    for (const w of waiters) w.reject(new Error(msg));
    return;
  }
  if (handoffId) {
    const updated = deps.store.updateTaskHandoff(handoffId, { status: 'running' });
    deps.emitStreamEvent({ conversationId: pooled.conversationId, threadId: pooled.threadId, payload: { type: 'handoff_updated', handoff: updated } });
  }
  deps.startBackgroundTurn(pooled, deps.formattedText, handoffId ? [handoffId] : [], waiters, deps.attachments, meta?.routeState);
}
