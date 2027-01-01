/**
 * Purpose: Model/env resolution, child artifact compilation, replay/settlement, and touched-file helpers for ManagedHarnessManager.
 * Context: Keeps managed-harness-manager.ts <= 500 lines and ensures Claude CLI subagent invariants and replay safety.
 * Exports/Usage: Export resolveManagedHarnessModelAndEnv, buildManagedChildArtifact, applyTurnEventToRun, rebuildRunFromReplayEvents, settleReplayedRun, buildFailedRunRecord, extractTouchedFilesFromRun, isTransientBrokerDisconnectError.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../engines/*.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDefaultBuiltInArtifact, mapNativeToolsForHarness, type BrokerSessionDescriptor, type ManagedHarnessListItem,
  type ManagedHarnessReadResult, type ManagedHarnessSpawnResult, type ManagedHarnessWaitSummary, type
  SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import { SessionPermissionModeSchema, type CompiledPartnerArtifact, type HarnessId, type OpenPartnerSessionRequest, type PassiveModelsConfig, type SessionAgentMode, type SessionPermissionMode } from '@multiagent/agent-bridge/contracts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ConversationRuntimeConfig, ManagedHarnessRunRecord, RegisteredPartnerRecord, SpawnManagedHarnessInput } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { recordPassiveAgyAccountFailure } from './agy-account-failover.ts';
import { buildFailedRunRecord } from './managed-harness-event-helpers.ts';
import { mergeConversationExtraDirsIntoArtifact, type ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import type { ResolvedManagedHarnessModel } from './managed-harness-routing.ts';
import { withManagedRunNextHint } from './running-task-wake-hint.ts';
import { mergeSafeRmShimEnv } from './safe-rm-shim.ts';

export {
  createManagedRouteSourceAvailabilityChecker,
  resolveManagedHarnessModelAndEnv,
  type ManagedHarnessModelResolution,
  type ResolvedManagedHarnessModel,
  type ResolveManagedHarnessModelInput,
} from './managed-harness-routing.ts';

export {
  applyTurnEventToRun,
  rebuildRunFromReplayEvents,
  extractTouchedFilesFromRun,
  buildFailedRunRecord,
  buildAbortedRunRecord,
  settleReplayedRun,
} from './managed-harness-event-helpers.ts';

const DEFAULT_SUBAGENT_NATIVE_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Glob', 'Grep'] as const;

interface ParsedAgentFile {
  readonly systemPrompt: string;
  readonly tools: string[];
}

function parseAgentMarkdown(raw: string): ParsedAgentFile {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { systemPrompt: raw.trim(), tools: [] };
  const frontmatter = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  const toolsLine = frontmatter.split(/\r?\n/).find((line) => /^\s*tools\s*:/.test(line));
  const rawTools = toolsLine ? toolsLine.replace(/^\s*tools\s*:/, '').trim() : '';
  const tools = rawTools
    ? rawTools.replace(/^\[|\]$/g, '').split(',').map((t) => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    : [];
  return { systemPrompt: body, tools };
}

function readAgentDefinition(agentName: string, cwd: string, workspaceRoot: string): ParsedAgentFile | null {
  const safeName = agentName.replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!safeName) return null;
  const candidates = [
    path.join(cwd, '.claude', 'agents', `${safeName}.md`),
    path.join(workspaceRoot, '.claude', 'agents', `${safeName}.md`),
    path.join(os.homedir(), '.claude', 'agents', `${safeName}.md`),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      return parseAgentMarkdown(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
  }
  return null;
}

interface ManagedChildArtifactOpts {
  role: string;
  harness: HarnessId;
  resolvedModel: string;
  cwd: string;
  workspaceRoot: string;
  systemPrompt?: string;
  agentName?: string;
  partnerDef?: ResolvedManagedPartnerDefinition | null;
  extraDirs?: readonly string[];
}

function buildDefaultChildArtifact(
  role: string,
  harness: HarnessId,
  resolvedModel: string,
  extraDirs?: readonly string[],
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const artifact = mergeConversationExtraDirsIntoArtifact(
    createDefaultBuiltInArtifact({
      partnerId: role || 'default',
      harness,
      harnessModel: resolvedModel,
      useDefaultAgent: true,
    }),
    extraDirs,
  );
  return { artifact, sessionMode: 'main-agent', useDefaultAgent: true };
}

function selectCustomRawTools(
  partnerDef: ResolvedManagedPartnerDefinition | null,
  agentDef: ParsedAgentFile | null,
): string[] {
  if (partnerDef?.nativeTools.length) return [...partnerDef.nativeTools];
  if (agentDef?.tools.length) return agentDef.tools;
  return [...DEFAULT_SUBAGENT_NATIVE_TOOLS];
}

function childLabel(opts: ManagedChildArtifactOpts, name: string) {
  return opts.partnerDef?.partnerId || name || opts.role;
}

function resolveChildAgent(opts: ManagedChildArtifactOpts, name: string) {
  return !opts.partnerDef && name ? readAgentDefinition(name, opts.cwd, opts.workspaceRoot) : null;
}

function resolveCustomChildSpec(opts: ManagedChildArtifactOpts, trimmedPrompt: string, agentName: string) {
  const { partnerDef = null } = opts;
  const agentDef = resolveChildAgent(opts, agentName);
  const partnerLabel = childLabel(opts, agentName);
  const effectivePrompt =
    trimmedPrompt || partnerDef?.systemPrompt || agentDef?.systemPrompt || `You are child specialist "${partnerLabel}". Complete the assigned task concisely.`;
  return { partnerLabel, effectivePrompt, rawTools: selectCustomRawTools(partnerDef, agentDef), description: partnerDef?.description };
}

function buildCustomChildArtifact(
  opts: ManagedChildArtifactOpts,
  trimmedPrompt: string,
  agentName: string,
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const spec = resolveCustomChildSpec(opts, trimmedPrompt, agentName);
  const allowedNativeTools = mapNativeToolsForHarness(spec.rawTools, opts.harness);
  const base = createDefaultBuiltInArtifact({
    partnerId: spec.partnerLabel || 'worker',
    harness: opts.harness,
    harnessModel: opts.resolvedModel,
    useDefaultAgent: false,
  });
  const artifact = mergeConversationExtraDirsIntoArtifact({
    ...base,
    subagentSpec: {
      ...base.subagentSpec,
      systemPrompt: spec.effectivePrompt,
      ...(spec.description ? { description: spec.description } : {}),
    },
    snapshot: { ...base.snapshot, allowedNativeTools },
  }, opts.extraDirs);
  return { artifact, sessionMode: 'custom-partner', useDefaultAgent: false };
}

export function buildManagedChildArtifact(
  opts: ManagedChildArtifactOpts,
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const trimmedPrompt = opts.systemPrompt?.trim() ?? '';
  const agentName = opts.agentName?.trim() ?? '';
  if (!trimmedPrompt && !agentName && !opts.partnerDef) {
    return buildDefaultChildArtifact(opts.role, opts.harness, opts.resolvedModel, opts.extraDirs);
  }
  return buildCustomChildArtifact(opts, trimmedPrompt, agentName);
}

function readPassiveModelsFromPartnerRow(
  sqliteStore: DaemonSqliteStore,
  partnerId: string,
): PassiveModelsConfig | undefined {
  const row = sqliteStore.db.prepare('SELECT config_json FROM partners WHERE partner_id = ?').get(partnerId) as
    | { config_json?: string | null }
    | undefined;
  if (typeof row?.config_json !== 'string' || row.config_json.length === 0) return undefined;
  try {
    const parsed = JSON.parse(row.config_json) as { passiveModels?: PassiveModelsConfig };
    return parsed.passiveModels;
  } catch {
    return undefined;
  }
}

export function loadParentPartnerWithPassiveModels(
  sqliteStore: DaemonSqliteStore,
  partnerId?: string,
  manifestPassive?: PassiveModelsConfig,
): RegisteredPartnerRecord | undefined {
  const raw = partnerId?.trim();
  if (!raw) return undefined;
  const id = raw === 'default-agy' || raw === 'default-claude' ? 'default' : raw;
  const partner = sqliteStore.getPartner(id);
  if (!partner) return undefined;
  if (partner.passiveModels) return partner;
  const fallbackPassive = manifestPassive ?? readPassiveModelsFromPartnerRow(sqliteStore, id);
  return fallbackPassive ? { ...partner, passiveModels: fallbackPassive } : partner;
}

const TRANSIENT_DISCONNECT_PATTERNS = [
  'broker client disconnected', 'broker client is closed', 'broker client socket closed', 'temporarily unreachable',
  'refusing to clobber active sessions', 'econnreset', 'epipe', 'socket hang up', 'err_socket_closed',
] as const;

const TRANSIENT_DISCONNECT_CODES = new Set(['ECONNRESET', 'EPIPE', 'ERR_SOCKET_CLOSED', 'BROKER_LIVE_UNREACHABLE']);

function summarizeRunTitle(prompt: string, role: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return `Child harness (${role})`;
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

interface InitialRunPolicyContext {
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly parentConfig?: ConversationRuntimeConfig;
  readonly parentPermissionMode?: SessionPermissionMode;
  readonly partnerDef?: ResolvedManagedPartnerDefinition | null;
}

function initialRunPolicy(input: SpawnManagedHarnessInput, modelInfo: ResolvedManagedHarnessModel, resolved: InitialRunPolicyContext) {
  const permissionMode = input.permissionMode
    ?? resolved.parentPermissionMode
    ?? resolved.parentConfig?.permissionMode
    ?? resolved.partnerDef?.defaultPermissionMode
    ?? resolved.parentPartner?.defaultPermissionMode
    ?? 'bypass';
  return {
    effortLevel: input.effort ?? modelInfo.effortLevel ?? resolved.partnerDef?.defaultEffort ?? resolved.parentPartner?.defaultEffort ?? 'high',
    permissionMode: SessionPermissionModeSchema.parse(permissionMode),
  };
}

function resolveInitialRunDefaults(
  input: SpawnManagedHarnessInput, role: string, modelInfo: ResolvedManagedHarnessModel, resolved: InitialRunPolicyContext,
) {
  return {
    parentThreadId: input.parentThreadId ?? null,
    parentPartnerId: input.parentPartnerId?.trim() || 'default',
    title: input.title?.trim() || summarizeRunTitle(input.prompt, role),
    ...initialRunPolicy(input, modelInfo, resolved),
    affairKey: input.affairKey?.trim() || null,
  };
}

export function buildInitialManagedHarnessRecord(
  input: SpawnManagedHarnessInput,
  resolved: InitialRunPolicyContext & { cwd: string; role: string; modelInfo: ResolvedManagedHarnessModel },
): ManagedHarnessRunRecord {
  const nowIso = new Date().toISOString();
  const defaults = resolveInitialRunDefaults(input, resolved.role, resolved.modelInfo, resolved);
  return {
    runId: randomUUID(), parentConversationId: input.parentConversationId,
    parentThreadId: defaults.parentThreadId, parentPartnerId: defaults.parentPartnerId,
    daemonSessionId: randomUUID(), externalSessionId: input.resumeExternalSessionId?.trim() || null,
    harness: resolved.modelInfo.harness, role: resolved.role,
    title: defaults.title, cwd: resolved.cwd,
    requestedModel: resolved.modelInfo.requestedModel, resolvedModel: resolved.modelInfo.resolvedModel,
    modelSource: resolved.modelInfo.modelSource,
    effortLevel: defaults.effortLevel, permissionMode: defaults.permissionMode,
    status: 'running', brokerManaged: true, prompt: input.prompt,
    thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
    contextTokens: 0, startedAt: nowIso, updatedAt: nowIso, completedAt: null, durationMs: null,
    notifyOnComplete: Boolean(input.notifyOnComplete), completionNotifiedAt: null,
    affairKey: defaults.affairKey,
    waveId: input.waveId?.trim() || null,
    ...(input.wakePolicy ? { wakePolicy: input.wakePolicy } : {}),
    providerId: resolved.modelInfo.providerId ?? null,
    agyAccountId: resolved.modelInfo.agyAccountId ?? null,
    geminiDir: resolved.modelInfo.geminiDir ?? null,
    ...(resolved.modelInfo.modelResolutionKind ? { modelResolutionKind: resolved.modelInfo.modelResolutionKind } : {}),
    routeId: resolved.modelInfo.routeId ?? null,
    routeSourceKey: resolved.modelInfo.routeSourceKey ?? null,
  };
}

function resolveSessionName(initial: ManagedHarnessRunRecord, input: SpawnManagedHarnessInput): string | undefined {
  return initial.title?.trim() || input.agentName?.trim() || input.role?.trim() || undefined;
}

function buildOptionalSessionEnv(
  modelInfo: ResolvedManagedHarnessModel,
  sessionName: string | undefined,
  stateDir?: string,
): Partial<OpenPartnerSessionRequest> {
  const extraEnv = stateDir ? mergeSafeRmShimEnv({ stateDir, extraEnv: modelInfo.extraEnv }) : modelInfo.extraEnv;
  return {
    ...(sessionName ? { sessionName } : {}),
    ...(modelInfo.binaryPathOverride ? { binaryPathOverride: modelInfo.binaryPathOverride } : {}),
    ...(extraEnv ? { extraEnv } : {}),
    ...(modelInfo.geminiDir ? { geminiDir: modelInfo.geminiDir } : {}),
    ...(modelInfo.appDataDir ? { appDataDir: modelInfo.appDataDir } : {}),
  };
}

export function buildManagedOpenSessionRequest(opts: {
  readonly initial: ManagedHarnessRunRecord;
  readonly input: SpawnManagedHarnessInput;
  readonly artifact: CompiledPartnerArtifact;
  readonly sessionMode: SessionAgentMode;
  readonly useDefaultAgent: boolean;
  readonly modelInfo: ResolvedManagedHarnessModel;
  readonly stateDir?: string;
}): OpenPartnerSessionRequest {
  const sessionName = resolveSessionName(opts.initial, opts.input);
  return {
    daemonSessionId: opts.initial.daemonSessionId,
    sessionId: opts.initial.daemonSessionId,
    artifact: opts.artifact,
    cwd: opts.initial.cwd,
    sessionMode: opts.sessionMode,
    sessionRole: 'subagent',
    userQuestionPolicy: 'block_to_lead',
    useDefaultAgent: opts.useDefaultAgent,
    permissionPolicy: opts.initial.permissionMode === 'bypass' ? 'auto-allow' : 'ask',
    permissionMode: opts.initial.permissionMode,
    modelOverride: opts.initial.resolvedModel,
    effortLevel: opts.initial.effortLevel,
    ...(opts.input.resumeExternalSessionId?.trim() ? { resumeExternalSessionId: opts.input.resumeExternalSessionId.trim() } : {}),
    ...buildOptionalSessionEnv(opts.modelInfo, sessionName, opts.stateDir),
  };
}

export function acquireManagedAgyLease(
  engineService: EngineService | undefined,
  agyAccountId: string | undefined,
): (() => void) | undefined {
  if (!engineService || !agyAccountId) return undefined;
  return engineService.agyAccountPool.acquireLease(agyAccountId);
}

export function releaseManagedAgyLease(active?: { releaseAgyLease?: () => void }): void {
  const releaser = active?.releaseAgyLease;
  if (!releaser) return;
  active.releaseAgyLease = undefined;
  releaser();
}

function extractProvenanceFields(run: ManagedHarnessRunRecord): {
  providerId?: string;
  agyAccountId?: string;
  geminiDir?: string;
  modelResolutionKind?: ManagedHarnessRunRecord['modelResolutionKind'];
  routeId?: string;
  routeSourceKey?: string;
} {
  return {
    ...(run.providerId ? { providerId: run.providerId } : {}),
    ...(run.agyAccountId ? { agyAccountId: run.agyAccountId } : {}),
    ...(run.geminiDir ? { geminiDir: run.geminiDir } : {}),
    ...(run.modelResolutionKind ? { modelResolutionKind: run.modelResolutionKind } : {}),
    ...(run.routeId ? { routeId: run.routeId } : {}),
    ...(run.routeSourceKey ? { routeSourceKey: run.routeSourceKey } : {}),
  };
}

export function toManagedSpawnResult(run: ManagedHarnessRunRecord): ManagedHarnessSpawnResult {
  return withManagedRunNextHint(run, {
    runId: run.runId, daemonSessionId: run.daemonSessionId, harness: run.harness, role: run.role,
    title: run.title, resolvedModel: run.resolvedModel, modelSource: run.modelSource,
    permissionMode: run.permissionMode, status: run.status, brokerManaged: true as const,
    ...extractProvenanceFields(run),
    ...(run.status !== 'running' ? { finalOutput: run.finalOutput, errorMessage: run.errorMessage, durationMs: run.durationMs } : {}),
  });
}

export function toManagedWaitSummary(run: ManagedHarnessRunRecord): ManagedHarnessWaitSummary {
  return withManagedRunNextHint(run, {
    runId: run.runId, harness: run.harness, role: run.role, title: run.title, status: run.status,
    resolvedModel: run.resolvedModel, durationMs: run.durationMs, contextTokens: run.contextTokens,
    finalOutput: run.finalOutput, errorMessage: run.errorMessage,
    ...extractProvenanceFields(run),
    ...(run.status === 'running' ? { timedOut: true } : {}),
  });
}

export function toManagedListItem(r: ManagedHarnessRunRecord): ManagedHarnessListItem {
  return {
    runId: r.runId, daemonSessionId: r.daemonSessionId, harness: r.harness, role: r.role, title: r.title,
    resolvedModel: r.resolvedModel, permissionMode: r.permissionMode, status: r.status, brokerManaged: true,
    contextTokens: r.contextTokens, durationMs: r.durationMs, startedAt: r.startedAt, updatedAt: r.updatedAt,
    ...(r.warmIdle ? { warmIdle: true } : {}),
  };
}

export function toManagedReadResult(run: ManagedHarnessRunRecord, recentToolLimit: number, tailThinkingChars: number, tailTextChars: number): ManagedHarnessReadResult {
  const recentToolCalls = run.toolCalls.slice(-recentToolLimit).map((tc) => ({
    toolCallId: tc.toolCallId, toolName: tc.toolName, status: tc.status,
  }));
  return {
    runId: run.runId, daemonSessionId: run.daemonSessionId, harness: run.harness, role: run.role,
    title: run.title, resolvedModel: run.resolvedModel, modelSource: run.modelSource,
    permissionMode: run.permissionMode, status: run.status, brokerManaged: true,
    contextTokens: run.contextTokens, durationMs: run.durationMs,
    toolCallCount: run.toolCalls.length, recentToolCalls,
    thinkingTail: run.thinkingBuffer.slice(-tailThinkingChars), textTail: run.textBuffer.slice(-tailTextChars),
    finalOutput: run.finalOutput, errorMessage: run.errorMessage,
    ...extractProvenanceFields(run),
    ...(run.warmIdle ? { warmIdle: true } : {}),
  };
}

export function mergeAttachedRunMetadata(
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

export function isTransientBrokerDisconnectError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    if (TRANSIENT_DISCONNECT_CODES.has((err as { code: string }).code.toUpperCase())) return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return TRANSIENT_DISCONNECT_PATTERNS.some((pat) => msg.includes(pat));
}

export async function abortDetachedBrokerSession(
  getBrokerClient: () => Promise<SessionRunnerBrokerClient>,
  daemonSessionId: string,
): Promise<void> {
  try {
    const attached = await (await getBrokerClient()).attachSession(daemonSessionId, { afterSeq: 0 });
    await attached.handle.abort().catch(() => undefined);
    await attached.handle.close().catch(() => undefined);
  } catch { /* ignore if session already closed */ }
}

export function waitSingleManagedRun(
  runId: string,
  timeoutMs: number,
  getRun: (id: string) => ManagedHarnessRunRecord | undefined,
  waiters: Map<string, Set<(run: ManagedHarnessRunRecord) => void>>,
): Promise<void> {
  const current = getRun(runId);
  if (!current || current.status !== 'running') return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer) clearTimeout(timer);
      waiters.get(runId)?.delete(done);
      resolve();
    };
    let set = waiters.get(runId);
    if (!set) {
      set = new Set();
      waiters.set(runId, set);
    }
    set.add(done);
    timer = setTimeout(done, timeoutMs);
  });
}

export function handleManagedRunFailure(params: {
  readonly closing: boolean;
  readonly err: unknown;
  readonly current: ManagedHarnessRunRecord | undefined;
  readonly engineService?: EngineService;
  readonly persistAndEmit: (record: ManagedHarnessRunRecord) => void;
  readonly cleanupActiveRun: (closeSession: boolean) => void;
}): void {
  if (params.closing || isTransientBrokerDisconnectError(params.err)) {
    params.cleanupActiveRun(false);
    return;
  }
  const current = params.current;
  if (current && current.status === 'running') {
    const msg = params.err instanceof Error ? params.err.message : String(params.err);
    if (current.harness === 'agy') {
      recordPassiveAgyAccountFailure(params.engineService?.agyAccountPool, current.agyAccountId, msg);
    }
    params.persistAndEmit(buildFailedRunRecord(current, msg));
  }
  params.cleanupActiveRun(true);
}
