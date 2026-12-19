/**
 * Purpose: Scope session idle-activity tracking, stale-resume fallback opening, and pool config/invalidation helpers.
 * Context: Keeps session-pool.ts <= 500 lines while supporting Track T18 idle release and stale-resume recovery.
 * Exports/Usage: Export PrimaryIdleCandidate, ScopeIdleMeta, idle candidate/close helpers, and openScopeSessionWithResumeFallback.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/sqlite-store.ts, and ./scope-turn-handler.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  inferAgyModelTierFromModelId, isAgyPlanExecuteModel, resolvePartnerRuntimeAgyDir, syncAgyAgentFilesModelTier,
  type DaemonSessionSupervisor, type PartnerOrchestrationHub, type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact, HarnessId, HarnessSessionHandle, ModelTier, OpenPartnerSessionRequest,
  PermissionPolicy, SessionLeasePolicy, SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type { ConversationRuntimeConfig, DaemonStopOptions, PartnerScopeSessionRecord, RegisteredPartnerRecord } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import type { ResolvedSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import type { SmartRouteStore } from '../engines/smart-route-store.ts';
import { resolveEffectiveRouteConvConfig } from './conversation-runtime-helpers.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import type { PartnerRegistryManager } from './partner-registry.ts';
import type { RuntimeMcpHost } from './runtime-mcp-host.ts';
import {
  clearPersistedScopeExternalSession, emitTurnErrorAndPersist, settleScopeHandoffs,
  type ChatMessageAppender, type EnsureScopeSessionInput, type PooledScopeSession, type StreamEmitter, type TurnRouteAttemptState,
} from './scope-turn-handler.ts';
import type { TurnWaiter } from './turn-trajectory.ts';
import {
  clearPersistedStickyAgyBinding,
  isPooledAgyAccountCompatibleWithModel,
  shouldReusePersistedExternalSession,
} from './agy-sticky-binding.ts';
import {
  buildScopeSessionRequest, injectRuntimeMcpGrant, resolveScopeCwd, type PartnerLeaseDecision,
} from './session-lease-helper.ts';
import { canReuseCachedScopeSession, prepareScopeSessionReselection } from './scope-session-reselection.ts';
import { mergePrimaryCliTakeoverEnv } from './cli-takeover-shim.ts';
import { reanchorQueuedMessagesOnDelivery, refreshReanchoredSnapshots } from './queued-delivery-reanchor.ts';
import { applyProjectRuntimeToSessionBuild } from '../projects/project-runtime-context.ts';

export interface ScopeIdleMeta { lastActivityAt: number; turnGeneration: number; }

export interface PrimaryIdleCandidate {
  readonly scopeKey: string; readonly conversationId: string; readonly threadId: string | null;
  readonly partnerId: string; readonly harness: HarnessId; readonly daemonSessionId: string;
  readonly externalSessionId: string | null; readonly lastActivityAt: number; readonly idleMs: number; readonly turnGeneration: number;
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

function isIdleCandidate(pooled: PooledScopeSession) {
  return pooled.activeTurn === null && !pooled.draining && pooled.handle.getState().state === 'idle';
}

export function collectPrimaryIdleCandidates(deps: {
  sessions: Iterable<PooledScopeSession>;
  idleMeta: ReadonlyMap<string, ScopeIdleMeta>;
  store: DaemonSqliteStore;
  nowMs: number;
}): PrimaryIdleCandidate[] {
  const candidates: PrimaryIdleCandidate[] = [];
  for (const pooled of deps.sessions) {
    if (!isIdleCandidate(pooled)) continue;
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

function clearConversationRouteTargets(activeRouteTargets: Map<string, unknown>, conversationId: string, threadId?: string | null): void {
  const prefix = `${conversationId}::${threadId ? `thread:${threadId}` : 'main'}::`;
  for (const k of [...activeRouteTargets.keys()]) {
    if (k.startsWith(prefix)) activeRouteTargets.delete(k);
  }
}

function shouldResetPooledSessionOnPatch(
  pooled: PooledScopeSession,
  deps: { resetSessions: boolean; targetHarness?: HarnessId; patch: SessionRuntimeConfigPatch; engineService?: EngineService },
): { reset: boolean; mismatch: boolean; agyIncompatible: boolean } {
  const mismatch = deps.targetHarness !== undefined && pooled.harness !== deps.targetHarness;
  const planModeChanged =
    pooled.harness === 'agy' && deps.patch.model !== undefined &&
    isAgyPlanExecuteModel(pooled.modelOverride) !== isAgyPlanExecuteModel(deps.patch.model);
  const agyIncompatible =
    pooled.harness === 'agy' && deps.patch.model !== undefined && Boolean(deps.engineService) &&
    !isPooledAgyAccountCompatibleWithModel(pooled, deps.patch.model, deps.engineService);
  return { reset: deps.resetSessions || mismatch || planModeChanged || agyIncompatible, mismatch, agyIncompatible };
}

async function applyConfigPatchToPooledSession(
  scopeKey: string,
  pooled: PooledScopeSession,
  deps: {
    patch: SessionRuntimeConfigPatch; resetSessions: boolean; targetHarness?: HarnessId;
    engineService?: EngineService; store?: DaemonSqliteStore;
    closeScopeSession: (scopeKey: string) => Promise<void>;
  },
): Promise<void> {
  const { reset, mismatch, agyIncompatible } = shouldResetPooledSessionOnPatch(pooled, deps);
  if (reset) {
    if (mismatch || isPooledSessionIdle(pooled)) await deps.closeScopeSession(scopeKey);
    if (agyIncompatible && deps.store) {
      clearPersistedStickyAgyBinding(deps.store, pooled.conversationId, pooled.partnerId, pooled.harness, pooled.threadId);
    }
    return;
  }
  if (Object.keys(deps.patch).length > 0) {
    await pooled.handle.updateSessionConfig(deps.patch);
    if (deps.patch.model) pooled.modelOverride = deps.patch.model;
  }
}

export async function updateConversationSessionsConfig(deps: {
  sessions: ReadonlyMap<string, PooledScopeSession>; activeRouteTargets: Map<string, unknown>;
  conversationId: string; threadId?: string | null; patch: SessionRuntimeConfigPatch; resetSessions: boolean;
  targetHarness?: HarnessId; engineService?: EngineService; store?: DaemonSqliteStore;
  closeScopeSession: (scopeKey: string) => Promise<void>;
}): Promise<void> {
  if (deps.resetSessions || deps.patch.model !== undefined) {
    clearConversationRouteTargets(deps.activeRouteTargets, deps.conversationId, deps.threadId);
  }
  for (const [scopeKey, pooled] of [...deps.sessions.entries()]) {
    if (pooled.conversationId !== deps.conversationId || pooled.threadId !== (deps.threadId ?? null) || pooled.handle.getState().state === 'closed') continue;
    await applyConfigPatchToPooledSession(scopeKey, pooled, deps);
  }
}

export async function invalidateDependentScopeSessions(deps: {
  sessions: ReadonlyMap<string, PooledScopeSession>; registry: PartnerRegistryManager;
  changedPartnerId: string; closeScopeSession: (scopeKey: string) => Promise<void>;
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
  input: EnsureScopeSessionInput; artifact: CompiledPartnerArtifact; modelId: string | undefined; runtimeAgyDir: string;
  onSyncAgyModelTier?: (info: { conversationId: string; partnerId: string; modelId: string; previousTier: ModelTier; desiredTier: ModelTier }) => void | Promise<void>;
}): Promise<CompiledPartnerArtifact> {
  if (!deps.modelId) return deps.artifact;
  const inferredTier = inferAgyModelTierFromModelId(deps.modelId);
  const desiredTier = inferredTier ?? deps.artifact.subagentSpec.model;
  const runtimeAgentPath = path.join(resolvePartnerRuntimeAgyDir(deps.runtimeAgyDir, deps.artifact.partnerId), '.agents', 'agents', `${deps.artifact.partnerId}.md`);
  const synced = await syncAgyAgentFilesModelTier(
    [deps.artifact.compiledFilePath, runtimeAgentPath], desiredTier,
    { allowedTools: deps.artifact.snapshot.allowedNativeTools, modelId: deps.modelId },
  );
  const previousTier = synced.previousTier ?? deps.artifact.subagentSpec.model;
  if (inferredTier && previousTier !== desiredTier) {
    await deps.onSyncAgyModelTier?.({
      conversationId: deps.input.conversationId, partnerId: deps.input.partnerId,
      modelId: deps.modelId, previousTier, desiredTier,
    });
  }
  return deps.artifact.subagentSpec.model === desiredTier
    ? deps.artifact
    : { ...deps.artifact, subagentSpec: { ...deps.artifact.subagentSpec, model: desiredTier } };
}

export interface OpenAndPersistScopeSessionDeps {
  input: EnsureScopeSessionInput; scopeKey: string; effectiveCwd: string; syncedArtifact: CompiledPartnerArtifact;
  launchSpec: Partial<SessionLaunchSpec> | undefined; persisted: PartnerScopeSessionRecord | undefined;
  lease: PartnerLeaseDecision; forceFreshInput: boolean; stickyAccountInvalidated?: boolean; permissionPolicy: PermissionPolicy | undefined;
  effectiveConvConfig: ConversationRuntimeConfig | undefined; routeEffortLevel: ConversationRuntimeConfig['effortLevel'];
  partnerRecord: RegisteredPartnerRecord | undefined; binaryPathOverride: string | undefined;
  extraEnv: Record<string, string> | undefined; geminiDir?: string; appDataDir?: string;
  agyAccountId?: string; engineService?: EngineService; registry: PartnerRegistryManager;
  runtimeMcpHost: RuntimeMcpHost; blackboardStore: GroupBlackboardStore; store: DaemonSqliteStore;
  openHandle: (harness: HarnessId, request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
}

function scopeResumeIds(deps: OpenAndPersistScopeSessionDeps, forceFresh: boolean) {
  const explicitResumeId = forceFresh ? undefined : deps.input.launchOverride?.resumeExternalSessionId;
  const canReusePersisted = !deps.stickyAccountInvalidated && shouldReusePersistedExternalSession(deps.persisted, deps.input.harness, deps.agyAccountId);
  const persistedResumeId = forceFresh || explicitResumeId || !canReusePersisted ? undefined : deps.persisted?.externalSessionId;
  const resumeExternalSessionId = explicitResumeId ?? persistedResumeId;
  return { persistedResumeId, resumeExternalSessionId };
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
    threadId: deps.input.threadId ?? null,
    workspaceRoot: deps.effectiveCwd,
    snapshot: deps.syncedArtifact.snapshot,
    partnerDir,
  });
  const artifact = injectRuntimeMcpGrant(deps.syncedArtifact, grant);
  const { persistedResumeId, resumeExternalSessionId } = scopeResumeIds(deps, forceFresh);
  const effConv = resolveEffectiveRouteConvConfig(deps.effectiveConvConfig, deps.routeEffortLevel);
  const conv = deps.store.getConversation?.(deps.input.conversationId);
  const runtimeProject = applyProjectRuntimeToSessionBuild({
    store: deps.store, conv, artifact,
    stateDir: deps.registry.statePartnersDir ? path.dirname(deps.registry.statePartnersDir) : undefined,
  });
  const handle = await openScopeSessionWithResumeFallback({
    harness: deps.input.harness,
    resumeExternalSessionId,
    allowFallbackOnFailure: Boolean(persistedResumeId),
    openHandle: deps.openHandle,
    onStaleResumeCleared: () =>
      clearPersistedScopeExternalSession(deps.store, deps.input.conversationId, deps.input.partnerId, deps.input.harness, deps.input.threadId),
    buildRequest: (resId) =>
      buildScopeSessionRequest({
        input: deps.input, artifact: runtimeProject.artifact, launchSpec: deps.launchSpec, resumeExternalSessionId: resId,
        permissionPolicy: deps.permissionPolicy, convConfig: effConv, partnerRecord: deps.partnerRecord,
        binaryPathOverride: deps.binaryPathOverride, extraEnv: deps.extraEnv,
        geminiDir: deps.geminiDir, appDataDir: deps.appDataDir, sessionName: conv?.title?.trim() || undefined, conversationMeta: runtimeProject.conversationMeta,
      }),
  });
  return { handle, runtimeMcpToken, runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256 };
}

const releasedAgySessions = new WeakSet<PooledScopeSession>();
const agyLeaseReleasers = new WeakMap<PooledScopeSession, () => void>();

export function bindPooledAgyLease(pooled: PooledScopeSession, releaseFn?: () => void): void {
  if (releaseFn) agyLeaseReleasers.set(pooled, releaseFn);
}

export function releasePooledAgyLease(pooled: PooledScopeSession, engineService?: EngineService): void {
  if (releasedAgySessions.has(pooled)) return;
  releasedAgySessions.add(pooled);
  const releaser = agyLeaseReleasers.get(pooled);
  if (releaser) {
    agyLeaseReleasers.delete(pooled);
    releaser();
    return;
  }
  if (pooled.agyAccountId && engineService) {
    engineService.agyAccountPool.releaseLease(pooled.agyAccountId);
  }
}

export async function disposePooledSession(deps: {
  scopeKey: string; sessions: Map<string, PooledScopeSession>; idleMeta: Map<string, ScopeIdleMeta>;
  daemonIdToScopeKey: Map<string, string>; runtimeMcpHost: RuntimeMcpHost; isBrokerBacked: boolean;
  daemon: DaemonSessionSupervisor; engineService?: EngineService;
}): Promise<void> {
  const pooled = deps.sessions.get(deps.scopeKey);
  if (!pooled) return;
  deps.sessions.delete(deps.scopeKey);
  deps.idleMeta.delete(deps.scopeKey);
  deps.daemonIdToScopeKey.delete(pooled.handle.sessionId);
  pooled.unsubscribe();
  releasePooledAgyLease(pooled, deps.engineService);
  if (pooled.runtimeMcpToken) await deps.runtimeMcpHost.unbindSession(pooled.runtimeMcpToken);
  if (deps.isBrokerBacked) await pooled.handle.close();
  else await deps.daemon.closeSession(pooled.handle.sessionId);
}

export async function disposeAllPooledSessions(deps: {
  sessions: Map<string, PooledScopeSession>; idleMeta: Map<string, ScopeIdleMeta>;
  daemonIdToScopeKey: Map<string, string>; runtimeMcpHost: RuntimeMcpHost;
  brokerClient?: SessionRunnerBrokerClient; daemon: DaemonSessionSupervisor;
  engineService?: EngineService; options?: DaemonStopOptions;
}): Promise<{ clearedBroker: boolean }> {
  for (const pooled of deps.sessions.values()) {
    pooled.unsubscribe();
    releasePooledAgyLease(pooled, deps.engineService);
  }
  deps.sessions.clear();
  deps.idleMeta.clear();
  deps.daemonIdToScopeKey.clear();
  await deps.runtimeMcpHost.close();
  if (deps.brokerClient) {
    if (deps.options?.killSessions === true) await deps.brokerClient.shutdownBroker({ killSessions: true });
    else await deps.brokerClient.closeClientOnly();
    return { clearedBroker: true };
  }
  if (deps.options?.killSessions === true || deps.options?.shutdownSessions !== false) {
    await deps.daemon.shutdownAll();
  }
  return { clearedBroker: false };
}

function requiresFreshScope(deps: OpenAndPersistScopeSessionDeps) {
  const hasExplicitResume = Boolean(deps.input.launchOverride?.resumeExternalSessionId);
  return hasExplicitResume ? false : Boolean(deps.forceFreshInput || (deps.lease.action === 'rotate_lease' && deps.lease.forceFresh));
}

export async function openAndPersistScopeSession(
  deps: OpenAndPersistScopeSessionDeps,
): Promise<{ handle: HarnessSessionHandle; runtimeMcpToken: string; releaseAgyLease?: () => void }> {
  const releaseAgyLease =
    deps.agyAccountId && deps.engineService
      ? deps.engineService.agyAccountPool.acquireLease(deps.agyAccountId)
      : undefined;
  try {
    const forceFresh = requiresFreshScope(deps);
    const { handle, runtimeMcpToken, runtimeEpochSha256 } = await bindMcpAndOpenScopeHandle(deps, forceFresh);
    if (deps.lease.action === 'rotate_lease') {
      deps.blackboardStore.upsertCursor({
        conversationId: deps.input.conversationId, threadId: deps.input.threadId, partnerId: deps.input.partnerId, leaseEpoch: deps.lease.nextLeaseEpoch,
        ...(forceFresh ? { estimatedTokens: 0, lastTurnAtMs: Date.now() } : {}),
      });
    }
    deps.store.upsertPartnerScopeSession({
      scopeKey: deps.scopeKey, conversationId: deps.input.conversationId, threadId: deps.input.threadId,
      partnerId: deps.input.partnerId, harness: deps.input.harness, daemonSessionId: handle.sessionId,
      externalSessionId: handle.externalSessionId, agyAccountId: deps.agyAccountId ?? null, runtimeEpochSha256,
      launchCommand: handle.launchCommand, updatedAt: new Date().toISOString(),
    });
    return { handle, runtimeMcpToken, releaseAgyLease };
  } catch (err) {
    releaseAgyLease?.();
    throw err;
  }
}

export function runDrainedQueuedTurn(deps: {
  pooled: PooledScopeSession;
  formattedText: string;
  attachments: readonly import('@multiagent/agent-bridge/contracts').ImageAttachment[] | undefined;
  meta: { handoffId?: string; waiters: TurnWaiter[]; routeState?: TurnRouteAttemptState } | undefined;
  queuedMessageId?: string;
  store: DaemonSqliteStore;
  emitStreamEvent: StreamEmitter;
  appendChatMessage: ChatMessageAppender;
  startBackgroundTurn: (
    pooled: PooledScopeSession, text: string, handoffIds: string[], waiters: TurnWaiter[],
    attachments?: readonly import('@multiagent/agent-bridge/contracts').ImageAttachment[],
    routeState?: TurnRouteAttemptState, attemptedAgyAccounts?: ReadonlySet<string>,
  ) => void;
}): void {
  const { pooled, meta } = deps;
  const { handoffId, waiters = [], routeState } = meta ?? {};
  pooled.draining = false;
  if (pooled.handle.getState().state === 'closed') {
    const msg = 'Session closed before queued turn ran.';
    emitTurnErrorAndPersist({ emitStreamEvent: deps.emitStreamEvent, appendChatMessage: deps.appendChatMessage, target: pooled, code: 'SESSION_CLOSED', message: msg });
    if (handoffId) settleScopeHandoffs(deps.store, deps.emitStreamEvent, [handoffId], 'failed', msg);
    for (const w of waiters) w.reject(new Error(msg));
    return;
  }
  if (deps.queuedMessageId) {
    const reanchored = reanchorQueuedMessagesOnDelivery({ store: deps.store, emitStreamEvent: deps.emitStreamEvent, messageIds: [deps.queuedMessageId] });
    if (reanchored.length > 0) void refreshReanchoredSnapshots(deps.store, reanchored);
  }
  if (handoffId) {
    const updated = deps.store.updateTaskHandoff(handoffId, { status: 'running' });
    deps.emitStreamEvent({ conversationId: pooled.conversationId, threadId: pooled.threadId, payload: { type: 'handoff_updated', handoff: updated } });
  }
  deps.startBackgroundTurn(pooled, deps.formattedText, handoffId ? [handoffId] : [], waiters, deps.attachments, routeState);
}

export interface EnsureOrOpenScopeDeps {
  rollover?: import('./epoch-rollover-runtime.ts').EpochRolloverRuntime;
  input: EnsureScopeSessionInput; scopeKey: string; sessions: ReadonlyMap<string, PooledScopeSession>;
  activeRouteTargets: Map<string, { routeModelId: string; target: ResolvedSmartRouteTarget }>;
  smartRouteStore: SmartRouteStore; registry: PartnerRegistryManager; runtimeMcpHost: RuntimeMcpHost;
  blackboardStore: GroupBlackboardStore; store: DaemonSqliteStore; engineService?: EngineService; enforceClaudeAvailability?: boolean;
  permissionPolicy?: PermissionPolicy; sessionLeasePolicy?: Partial<SessionLeasePolicy>; launchSpec?: Partial<SessionLaunchSpec>; defaultStartupModel?: string | null;
  onSyncAgyModelTier?: (info: { conversationId: string; partnerId: string; modelId: string; previousTier: ModelTier; desiredTier: ModelTier }) => void | Promise<void>;
  compilePartner: (partnerId: string, harness: HarnessId, cwd: string) => Promise<CompiledPartnerArtifact>;
  openHandle: (harness: HarnessId, request: OpenPartnerSessionRequest) => Promise<HarnessSessionHandle>;
  closeScopeSession: (scopeKey: string) => Promise<void>;
  registerPooledSession: (session: Omit<PooledScopeSession, 'unsubscribe'>, afterSeq?: number, releaseAgyLease?: () => void) => PooledScopeSession;
}

export async function ensureOrOpenScopeSession(deps: EnsureOrOpenScopeDeps): Promise<PooledScopeSession> {
  const { input, scopeKey } = deps;
  const effectiveCwd = resolveScopeCwd(input.cwd);
  const cached = deps.sessions.get(scopeKey);
  const forceFreshInput = Boolean(input.forceFresh || input.dispatchLaunch?.permissionMode || input.launchOverride?.forceFresh);
  const persisted = deps.store.getPartnerScopeSession(input.conversationId, input.threadId, input.partnerId);
  const prepared = await prepareScopeSessionReselection({ deps, effectiveCwd, cached, persisted, forceFreshInput });
  const { lease, effectiveForceFresh, stickyAccountInvalidated, resolved } = prepared;
  if (canReuseCachedScopeSession(cached, effectiveForceFresh, resolved.providerId, resolved.agyAccountId, resolved.effectiveModel, lease, stickyAccountInvalidated)) {
    return cached;
  }
  if (cached) await deps.closeScopeSession(scopeKey);
  if (stickyAccountInvalidated) {
    clearPersistedStickyAgyBinding(deps.store, input.conversationId, input.partnerId, input.harness, input.threadId);
  }
  return openSelectedScope(deps, effectiveCwd, persisted, prepared);
}

async function openSelectedScope(deps: EnsureOrOpenScopeDeps, effectiveCwd: string,
  persisted: ReturnType<DaemonSqliteStore['getPartnerScopeSession']>, prepared: Awaited<ReturnType<typeof prepareScopeSessionReselection>>) {
  const { input, scopeKey } = deps;
  const { rawArtifact, partnerRecord, lease, effectiveForceFresh, stickyAccountInvalidated, resolved, effectiveLaunchSpec, modelFallbackNotice } = prepared;
  const syncedArtifact = input.harness === 'agy'
    ? await syncAgyTierForScope({ input, artifact: rawArtifact, modelId: resolved.effectiveModel, runtimeAgyDir: deps.registry.runtimeAgyDir, onSyncAgyModelTier: deps.onSyncAgyModelTier })
    : rawArtifact;
  const extraEnv = mergePrimaryCliTakeoverEnv({
    stateDir: deps.engineService?.agyAccountPool.stateDir ?? path.dirname(deps.registry.statePartnersDir),
    conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
    extraEnv: resolved.extraEnv, engineService: deps.engineService,
  });
  const { handle, runtimeMcpToken, releaseAgyLease } = await openAndPersistScopeSession({
    input, scopeKey, effectiveCwd, syncedArtifact, launchSpec: effectiveLaunchSpec,
    persisted: stickyAccountInvalidated ? undefined : persisted, lease,
    forceFreshInput: effectiveForceFresh || stickyAccountInvalidated, stickyAccountInvalidated,
    permissionPolicy: deps.permissionPolicy, effectiveConvConfig: resolved.effectiveConvConfig, routeEffortLevel: resolved.routeTarget?.effortLevel,
    partnerRecord, binaryPathOverride: deps.engineService?.getBinaryPathOverride(input.harness), extraEnv,
    geminiDir: resolved.geminiDir, appDataDir: resolved.appDataDir, agyAccountId: resolved.agyAccountId, engineService: deps.engineService,
    registry: deps.registry, runtimeMcpHost: deps.runtimeMcpHost, blackboardStore: deps.blackboardStore, store: deps.store, openHandle: deps.openHandle,
  });
  return deps.registerPooledSession({
    scopeKey, conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
    harness: input.harness, cwd: input.cwd, permissionPolicy: deps.permissionPolicy, modelOverride: resolved.effectiveModel,
    providerId: resolved.providerId, agyAccountId: resolved.agyAccountId, ...(modelFallbackNotice ? { modelFallbackNotice } : {}), handle, activeTurn: null, draining: false, runtimeMcpToken,
  }, undefined, releaseAgyLease);
}
