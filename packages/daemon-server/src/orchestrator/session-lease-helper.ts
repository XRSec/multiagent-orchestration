/**
 * Purpose: Session lease evaluation and mbot-runtime MCP grant injection helpers for PartnerSessionPool.
 * Context: Bridges @multiagent/agent-bridge evaluateSessionLease with partner_group_cursors and model/harness switches.
 * Exports/Usage: Export evaluatePartnerSessionLease and injectRuntimeMcpGrant from './session-lease-helper.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../blackboard.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { evaluateSessionLease } from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact,
  HarnessId,
  HarnessSessionHandle,
  OpenPartnerSessionRequest,
  PermissionPolicy,
  ResolvedMcpGrant,
  SessionLeasePolicy,
} from '@multiagent/agent-bridge/contracts';
import { effectiveEpochTokens, resolveEpochRolloverPolicy, type ClaudeRolloverProfile } from './epoch-rollover-policy.ts';
import type { EpochRolloverRuntime } from './epoch-rollover-runtime.ts';
import { EpochStore } from '../blackboard/epoch-store.ts';
import type { GroupBlackboardStore } from '../blackboard/index.ts';
import type {
  ConversationRecord,
  ConversationRuntimeConfig,
  PartnerScopeSessionRecord,
  RegisteredPartnerRecord,
} from '../contracts.ts';
import { resolveSessionUserQuestionPolicy } from './group-autonomy-charter.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';

export interface LeaseCheckSessionInfo {
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly permissionPolicy?: PermissionPolicy;
  readonly modelOverride?: string;
  readonly state: string;
  readonly runtimeEpochSha256: string;
}

export type PartnerLeaseDecision =
  | { readonly action: 'reuse_hot_lease' }
  | { readonly action: 'rotate_lease'; readonly reason: string; readonly nextLeaseEpoch: number; readonly forceFresh: boolean };

function resolveCachedFallbackDecision(
  input: {
    readonly cached?: LeaseCheckSessionInfo;
    readonly harness: HarnessId;
    readonly effectiveCwd: string;
    readonly permissionPolicy?: PermissionPolicy;
    readonly modelOverride?: string;
  },
  groupEpoch: number,
): PartnerLeaseDecision {
  const cachedValid = Boolean(
    input.cached &&
      input.cached.state !== 'closed' &&
      input.cached.harness === input.harness &&
      input.cached.permissionPolicy === input.permissionPolicy &&
      resolveScopeCwd(input.cached.cwd) === input.effectiveCwd &&
      input.cached.modelOverride === input.modelOverride,
  );
  if (cachedValid) return { action: 'reuse_hot_lease' };

  const modelOrHarnessChanged = Boolean(
    input.cached && (input.cached.harness !== input.harness || input.cached.modelOverride !== input.modelOverride),
  );
  return {
    action: 'rotate_lease',
    reason: modelOrHarnessChanged ? 'model_or_harness_switch' : 'session_open',
    nextLeaseEpoch: groupEpoch,
    forceFresh: modelOrHarnessChanged,
  };
}

export interface EvaluatePartnerSessionLeaseInput {
  readonly threadId?: string | null;
  readonly blackboardStore: GroupBlackboardStore;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly cached?: LeaseCheckSessionInfo;
  readonly persisted?: PartnerScopeSessionRecord;
  readonly currentRuntimeEpochSha256: string;
  readonly harness: HarnessId;
  readonly effectiveCwd: string;
  readonly permissionPolicy?: PermissionPolicy;
  readonly modelOverride?: string;
  readonly leasePolicy?: Partial<SessionLeasePolicy>;
  readonly rollover?: EpochRolloverRuntime;
  readonly reportedContextWindow?: number;
  readonly providerMaxContextTokens?: number | string;
  readonly rolloverProfile?: ClaudeRolloverProfile;
  readonly isMultiMemberGroup?: boolean;
  readonly allowIdleRollover?: boolean;
  readonly nowMs?: number;
}

export const GEMINI_CACHE_HOT_LEASE_IDLE_MS = 3_600_000;

function resolveKnownRuntimeSha(input: EvaluatePartnerSessionLeaseInput): string {
  return (
    (input.cached?.runtimeEpochSha256 || undefined) ??
    (input.persisted?.runtimeEpochSha256 || undefined) ??
    input.currentRuntimeEpochSha256
  );
}

function resolveLeaseEvaluationPolicy(
  input: EvaluatePartnerSessionLeaseInput,
  effectiveTokens: number,
): Partial<SessionLeasePolicy> {
  const target = { ...input, modelId: input.modelOverride };
  const limits = input.rollover?.resolve(target, input.reportedContextWindow) ?? resolveEpochRolloverPolicy(target);
  const minimum = input.leasePolicy?.idleRolloverMinTokens ?? limits.idleRolloverMinTokens;
  const enabled = input.allowIdleRollover ?? Boolean(input.isMultiMemberGroup || input.leasePolicy?.hotLeaseIdleMs);
  const idle = enabled && effectiveTokens >= minimum && effectiveTokens > 0;
  return {
    tokenWatermark: input.leasePolicy?.tokenWatermark ?? limits.hardRolloverTokens,
    hotLeaseIdleMs: idle ? input.leasePolicy?.hotLeaseIdleMs ?? GEMINI_CACHE_HOT_LEASE_IDLE_MS : Number.MAX_SAFE_INTEGER,
  };
}

export function evaluatePartnerSessionLease(input: EvaluatePartnerSessionLeaseInput): PartnerLeaseDecision {
  const groupEpoch = input.blackboardStore.getGroupLeaseEpoch(input.conversationId, input.threadId);
  const cursor = input.blackboardStore.getCursor(input.conversationId, input.partnerId, input.threadId);

  if (cursor && cursor.leaseEpoch < groupEpoch) {
    return { action: 'rotate_lease', reason: 'compact_epoch_bump', nextLeaseEpoch: groupEpoch, forceFresh: true };
  }

  const activeEpoch = new EpochStore(input.blackboardStore.db).getActiveEpoch(input.conversationId, input.partnerId, input.threadId);
  const effectiveTokens = effectiveEpochTokens(activeEpoch?.contextTokens, cursor?.estimatedTokens);
  const leaseDecision = evaluateSessionLease({
    state: {
      leaseEpoch: cursor?.leaseEpoch ?? groupEpoch,
      lastActivityAtMs: cursor?.lastTurnAtMs ?? Date.now(),
      estimatedTokens: effectiveTokens,
      runtimeEpochSha256: resolveKnownRuntimeSha(input),
    },
    nowMs: input.nowMs ?? Date.now(),
    currentRuntimeEpochSha256: input.currentRuntimeEpochSha256,
    policy: resolveLeaseEvaluationPolicy(input, effectiveTokens),
  });

  if (leaseDecision.action === 'SUPERSEDE') {
    return {
      action: 'rotate_lease',
      reason: leaseDecision.reason,
      nextLeaseEpoch: groupEpoch,
      forceFresh: true,
    };
  }
  return resolveCachedFallbackDecision(input, groupEpoch);
}

export function toLeaseCheckSessionInfo(cached?: {
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly permissionPolicy?: PermissionPolicy;
  readonly modelOverride?: string;
  readonly handle: HarnessSessionHandle;
}): LeaseCheckSessionInfo | undefined {
  if (!cached) return undefined;
  return {
    harness: cached.harness, cwd: cached.cwd, permissionPolicy: cached.permissionPolicy,
    modelOverride: cached.modelOverride, state: cached.handle.getState().state,
    runtimeEpochSha256: cached.handle.snapshot.runtimeEpochSha256,
  };
}

export function injectRuntimeMcpGrant(
  artifact: CompiledPartnerArtifact,
  grant: ResolvedMcpGrant,
): CompiledPartnerArtifact {
  const filtered = artifact.snapshot.resolvedMcpServers.filter((g) => g.name !== grant.name);
  return {
    ...artifact,
    snapshot: {
      ...artifact.snapshot,
      resolvedMcpServers: [...filtered, grant],
    },
  };
}

function shouldUseArtifactDefault(enabled: boolean, hasPrompt: boolean) {
  return enabled && !hasPrompt;
}

function resolveAgentModeFlags(
  artifact: CompiledPartnerArtifact,
  launchSpec: Partial<SessionLaunchSpec> | undefined,
  convConfig?: ConversationRuntimeConfig,
) {
  const hasCompiledPrompt = artifact.subagentSpec.systemPrompt.trim().length > 0;
  const useArtifactDefaultAgent = artifact.useDefaultAgent ?? false;
  const fallbackMode = launchSpec?.useDefaultAgent || shouldUseArtifactDefault(useArtifactDefaultAgent, hasCompiledPrompt) ? 'main-agent' : 'custom-partner';
  const sessionMode = convConfig?.agentMode ?? fallbackMode;
  const fallbackUseDefault = launchSpec?.useDefaultAgent ?? shouldUseArtifactDefault(useArtifactDefaultAgent, hasCompiledPrompt);
  const useDefaultAgent = sessionMode === 'main-agent' ? true : fallbackUseDefault;
  return { sessionMode, useDefaultAgent };
}

function resolveSessionParamOverrides(opts: {
  artifact: CompiledPartnerArtifact;
  launchSpec: Partial<SessionLaunchSpec> | undefined;
  permissionPolicy: PermissionPolicy | undefined;
  convConfig?: ConversationRuntimeConfig;
  partnerRecord?: RegisteredPartnerRecord;
}) {
  const { artifact, launchSpec, convConfig, partnerRecord } = opts;
  const modelOverride = convConfig?.modelOverride ?? launchSpec?.modelOverride ?? partnerRecord?.defaultModel ?? artifact.harnessModel;
  return { modelOverride, ...resolveEffortOverrides(convConfig, partnerRecord), permissionMode: resolvePermissionOverride(opts) };
}

function resolveEffortOverrides(convConfig?: ConversationRuntimeConfig, partnerRecord?: RegisteredPartnerRecord) {
  const effortLevel = convConfig?.effortLevel ?? partnerRecord?.defaultEffort;
  const ultracode = convConfig?.ultracode ?? partnerRecord?.ultracode;
  const fastMode = convConfig?.fastMode ?? partnerRecord?.fastMode;
  return { effortLevel, ultracode, fastMode };
}

function resolvePermissionOverride({ permissionPolicy, convConfig, partnerRecord }: Parameters<typeof resolveSessionParamOverrides>[0]) {
  const policyDefault = permissionPolicy === 'auto-allow' ? 'bypass' : undefined;
  const permissionMode = convConfig?.permissionMode ?? partnerRecord?.defaultPermissionMode ?? policyDefault;
  return permissionMode;
}

function resolveScopeSessionModes(opts: {
  artifact: CompiledPartnerArtifact;
  launchSpec: Partial<SessionLaunchSpec> | undefined;
  permissionPolicy: PermissionPolicy | undefined;
  convConfig?: ConversationRuntimeConfig;
  partnerRecord?: RegisteredPartnerRecord;
}) {
  return {
    ...resolveAgentModeFlags(opts.artifact, opts.launchSpec, opts.convConfig),
    ...resolveSessionParamOverrides(opts),
  };
}

function pickTruthyFields(entries: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of entries) {
    if (val) out[key] = val;
  }
  return out;
}

function resolveForkSessionFields(
  resumeExternalSessionId: string | undefined,
  launchOverride?: { forkSession?: boolean; forkExternalSessionId?: string; forkAtMessageId?: string },
): Pick<Partial<OpenPartnerSessionRequest>, 'forkSession' | 'forkAtMessageId'> {
  if (!resumeExternalSessionId) return {};
  const forkSession = launchOverride?.forkSession;
  const forkAtMessageId = forkSession ? launchOverride?.forkAtMessageId?.trim() || undefined : undefined;
  return {
    ...(forkSession !== undefined ? { forkSession } : {}),
    ...(forkAtMessageId ? { forkAtMessageId } : {}),
  };
}

function buildOptionalScopeSessionFields(opts: {
  input: { sessionName?: string; launchOverride?: { appDataDir?: string; forkSession?: boolean; forkExternalSessionId?: string; forkAtMessageId?: string } };
  sessionName?: string;
  resumeExternalSessionId: string | undefined;
  permissionPolicy: PermissionPolicy | undefined;
  binaryPathOverride?: string;
  extraEnv?: Record<string, string>;
  geminiDir?: string;
  appDataDir?: string;
}): Partial<OpenPartnerSessionRequest> {
  const appDataDir = opts.input.launchOverride?.appDataDir ?? opts.appDataDir;
  const trimmedSessionName = (opts.sessionName ?? opts.input.sessionName)?.trim() || undefined;
  return {
    ...resolveForkSessionFields(opts.resumeExternalSessionId, opts.input.launchOverride),
    ...(opts.permissionPolicy !== undefined ? { permissionPolicy: opts.permissionPolicy } : {}),
    ...pickTruthyFields([
      ['binaryPathOverride', opts.binaryPathOverride],
      ['extraEnv', opts.extraEnv],
      ['appDataDir', appDataDir],
      ['geminiDir', opts.geminiDir],
      ['sessionName', trimmedSessionName],
    ]),
  };
}

export function expandTildePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveScopeCwd(rawCwd: string): string {
  return path.resolve(expandTildePath(rawCwd.trim()));
}

function collectDirKeys(dirs: readonly string[]): Set<string> {
  const seen = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    seen.add(trimmed);
    seen.add(path.resolve(expandTildePath(trimmed)));
  }
  return seen;
}

function normalizeExtraDirCandidate(
  raw: unknown,
  trimmedPrimary: string,
  resolvedPrimary: string,
  seen: Set<string>,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const expanded = expandTildePath(raw);
  if (!expanded) return undefined;
  const resolved = path.resolve(expanded);
  if (expanded === trimmedPrimary || resolved === resolvedPrimary) return undefined;
  if (seen.has(expanded) || seen.has(resolved)) return undefined;
  seen.add(expanded);
  seen.add(resolved);
  return expanded;
}

export function mergeConversationExtraDirs(
  artifact: CompiledPartnerArtifact,
  primaryCwd: string,
  conversationMeta?: Record<string, unknown>,
): CompiledPartnerArtifact {
  const rawDirs = conversationMeta?.extraDirs;
  if (!Array.isArray(rawDirs) || rawDirs.length === 0) return artifact;
  const trimmedPrimary = primaryCwd.trim();
  const resolvedPrimary = resolveScopeCwd(primaryCwd);
  const existingDirs = artifact.addDirs ?? [];
  const seen = collectDirKeys(existingDirs);
  const toAdd: string[] = [];
  for (const raw of rawDirs) {
    const candidate = normalizeExtraDirCandidate(raw, trimmedPrimary, resolvedPrimary, seen);
    if (candidate) toAdd.push(candidate);
  }
  return toAdd.length > 0 ? { ...artifact, addDirs: [...existingDirs, ...toAdd] } : artifact;
}

export function buildScopeSessionRequest(opts: {
  input: {
    partnerId: string;
    cwd: string;
    readonly sessionName?: string;
    launchOverride?: { appDataDir?: string; forkSession?: boolean; forkExternalSessionId?: string; forkAtMessageId?: string };
  };
  readonly sessionName?: string;
  readonly conversation?: Pick<ConversationRecord, 'kind' | 'members'>;
  readonly conversationMeta?: Record<string, unknown>;
  artifact: CompiledPartnerArtifact;
  launchSpec: Partial<SessionLaunchSpec> | undefined;
  resumeExternalSessionId: string | undefined;
  permissionPolicy: PermissionPolicy | undefined;
  convConfig?: ConversationRuntimeConfig;
  partnerRecord?: RegisteredPartnerRecord;
  binaryPathOverride?: string;
  extraEnv?: Record<string, string>;
  geminiDir?: string;
  appDataDir?: string;
}): OpenPartnerSessionRequest {
  const daemonSessionId = randomUUID();
  const expandedCwd = expandTildePath(opts.input.cwd);
  const artifact = mergeConversationExtraDirs(opts.artifact, expandedCwd, opts.conversationMeta);
  const modes = resolveScopeSessionModes(opts);
  const optional = buildOptionalScopeSessionFields(opts);
  const hasGroupLead = Boolean(opts.conversation?.members.some((m) => m.role === 'lead'));
  const memberRole = opts.conversation?.members.find((m) => m.partnerId === opts.input.partnerId)?.role;
  const userQuestionPolicy = resolveSessionUserQuestionPolicy({
    conversationKind: opts.conversation?.kind,
    memberRole,
    hasGroupLead,
    isManagedWorker: false,
  });
  return {
    daemonSessionId,
    sessionId: daemonSessionId,
    artifact,
    cwd: expandedCwd,
    resumeExternalSessionId: opts.resumeExternalSessionId,
    userQuestionPolicy,
    ...reservedClaudeForkId(artifact.harness, optional.forkSession, opts.input.launchOverride?.forkExternalSessionId),
    sessionMode: modes.sessionMode,
    ...(modes.useDefaultAgent !== undefined ? { useDefaultAgent: modes.useDefaultAgent } : {}),
    ...(modes.modelOverride ? { modelOverride: modes.modelOverride } : {}),
    ...(modes.effortLevel ? { effortLevel: modes.effortLevel } : {}),
    ...(modes.ultracode !== undefined ? { ultracode: modes.ultracode } : {}),
    ...(modes.fastMode !== undefined ? { fastMode: modes.fastMode } : {}),
    ...(modes.permissionMode ? { permissionMode: modes.permissionMode } : {}),
    ...optional,
  };
}

// The broker must bind a distinct fork before the CLI emits its first system/init frame.
function reservedClaudeForkId(harness: HarnessId, forkSession?: boolean, forkExternalSessionId?: string) {
  return harness === 'claude-code' && forkSession && forkExternalSessionId ? { forkExternalSessionId } : {};
}
