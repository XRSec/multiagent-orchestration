/**
 * Purpose: Model/env resolution, child artifact compilation, replay/settlement, and touched-file helpers for ManagedHarnessManager.
 * Context: Keeps managed-harness-manager.ts <= 500 lines and ensures Claude CLI subagent invariants and replay safety.
 * Exports/Usage: Export resolveManagedHarnessModelAndEnv, buildManagedChildArtifact, applyTurnEventToRun, rebuildRunFromReplayEvents, settleReplayedRun, buildFailedRunRecord, extractTouchedFilesFromRun, isTransientBrokerDisconnectError.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../engines/*.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDefaultBuiltInArtifact, isModelValidForHarness, mapNativeToolsForHarness } from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact,
  HarnessId,
  PassiveModelsConfig,
  SessionAgentMode,
} from '@multiagent/agent-bridge/contracts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type {
  CatalogModelEntry,
  ManagedHarnessModelSource,
  ModelsCatalogResponse,
  RegisteredPartnerRecord,
  SmartRouteRecord,
  WorkbenchSettings,
} from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveEngineExtraEnvWithProvider, resolveHarnessForModel } from '../engines/model-harness-router.ts';
import { isSmartRouteModelId, resolveSmartRouteTarget } from '../engines/smart-route-resolver.ts';

export {
  applyTurnEventToRun,
  rebuildRunFromReplayEvents,
  extractTouchedFilesFromRun,
  buildFailedRunRecord,
  buildAbortedRunRecord,
  settleReplayedRun,
} from './managed-harness-event-helpers.ts';

const DEFAULT_CLAUDE_MODEL = 'auto/gemini-4-hydrogen';
const DEFAULT_AGY_MODEL = 'gemini-2.5-pro';
const DEFAULT_SUBAGENT_NATIVE_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Glob', 'Grep'] as const;

export interface ResolvedManagedHarnessModel {
  readonly harness: HarnessId;
  readonly requestedModel: string | null;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly providerId?: string;
  readonly extraEnv?: Record<string, string>;
  readonly binaryPathOverride?: string;
}

export interface ResolveManagedHarnessModelInput {
  readonly harness?: HarnessId;
  readonly model?: string | null;
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly settings?: WorkbenchSettings;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly engineService?: EngineService;
  readonly cachedCatalog?: ModelsCatalogResponse;
}

function resolveCandidateForHarness(
  rawCandidate: string | null | undefined,
  harness: HarnessId,
  smartRoutes: readonly SmartRouteRecord[],
  allowDirectNonRoute: boolean,
): { modelId: string; providerId?: string } | null {
  const trimmed = rawCandidate?.trim();
  if (!trimmed || trimmed === 'inherit') return null;
  if (isSmartRouteModelId(trimmed)) {
    const target = resolveSmartRouteTarget(trimmed, smartRoutes);
    if (!target || target.engine !== harness) return null;
    return { modelId: target.modelId, ...(target.providerId ? { providerId: target.providerId } : {}) };
  }
  if (allowDirectNonRoute || isModelValidForHarness(trimmed, harness)) return { modelId: trimmed };
  return null;
}

function resolveFallbackAgyModel(catalog?: ModelsCatalogResponse): string {
  const entry = catalog?.models.find((m: CatalogModelEntry) => m.engine === 'agy' && m.enabled !== false);
  return entry?.id ?? DEFAULT_AGY_MODEL;
}

function resolveModelChoice(
  harness: HarnessId,
  input: ResolveManagedHarnessModelInput,
): { resolvedModel: string; modelSource: ManagedHarnessModelSource; providerId?: string } {
  const explicit = input.model?.trim();
  if (explicit) {
    const hit = resolveCandidateForHarness(explicit, harness, input.smartRoutes, true);
    return { resolvedModel: hit?.modelId ?? explicit, modelSource: 'explicit', providerId: hit?.providerId };
  }
  const passiveHit = resolveCandidateForHarness(input.parentPartner?.passiveModels?.[harness], harness, input.smartRoutes, false);
  if (passiveHit) return { resolvedModel: passiveHit.modelId, modelSource: 'partner-passive', providerId: passiveHit.providerId };

  if (harness === 'claude-code') {
    const activeProvider = input.engineService?.configStore.getActiveClaudeProvider();
    const slotModel = activeProvider?.modelSlots?.subagentModel?.trim() || activeProvider?.modelSlots?.defaultModel?.trim();
    if (slotModel) return { resolvedModel: slotModel, modelSource: 'provider-slot', providerId: activeProvider?.id };
  }
  const wbCandidates = [input.settings?.defaultPassiveModels?.[harness], input.settings?.defaultAuxModel, input.settings?.defaultStartupModel];
  for (const cand of wbCandidates) {
    const hit = resolveCandidateForHarness(cand, harness, input.smartRoutes, false);
    if (hit) return { resolvedModel: hit.modelId, modelSource: 'workbench-default', providerId: hit.providerId };
  }
  return {
    resolvedModel: harness === 'claude-code' ? DEFAULT_CLAUDE_MODEL : resolveFallbackAgyModel(input.cachedCatalog),
    modelSource: 'harness-default',
  };
}

export function resolveManagedHarnessModelAndEnv(input: ResolveManagedHarnessModelInput): ResolvedManagedHarnessModel {
  const requestedModel = input.model?.trim() || null;
  const fallbackHarness: HarnessId = input.parentPartner?.defaultHarness ?? 'claude-code';
  const harness: HarnessId = input.harness ?? resolveHarnessForModel(
    requestedModel, undefined, input.cachedCatalog?.models, fallbackHarness, input.smartRoutes,
  );
  const chosen = resolveModelChoice(harness, input);
  const extraEnv = resolveEngineExtraEnvWithProvider(input.engineService, harness, chosen.providerId, chosen.resolvedModel);
  const binaryPathOverride = input.engineService?.getBinaryPathOverride(harness);
  return {
    harness,
    requestedModel,
    resolvedModel: chosen.resolvedModel,
    modelSource: chosen.modelSource,
    ...(chosen.providerId ? { providerId: chosen.providerId } : {}),
    ...(extraEnv ? { extraEnv } : {}),
    ...(binaryPathOverride ? { binaryPathOverride } : {}),
  };
}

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
}

function buildDefaultChildArtifact(
  role: string,
  harness: HarnessId,
  resolvedModel: string,
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const artifact = createDefaultBuiltInArtifact({
    partnerId: role || 'default',
    harness,
    harnessModel: resolvedModel,
    useDefaultAgent: true,
  });
  return { artifact, sessionMode: 'main-agent', useDefaultAgent: true };
}

function buildCustomChildArtifact(
  opts: ManagedChildArtifactOpts,
  trimmedPrompt: string,
  agentName: string,
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const agentDef = agentName ? readAgentDefinition(agentName, opts.cwd, opts.workspaceRoot) : null;
  const partnerLabel = agentName || opts.role;
  const effectivePrompt =
    trimmedPrompt || agentDef?.systemPrompt || `You are child specialist "${partnerLabel}". Complete the assigned task concisely.`;
  const rawTools = agentDef?.tools.length ? agentDef.tools : [...DEFAULT_SUBAGENT_NATIVE_TOOLS];
  const allowedNativeTools = mapNativeToolsForHarness(rawTools, opts.harness);
  const base = createDefaultBuiltInArtifact({
    partnerId: partnerLabel || 'worker',
    harness: opts.harness,
    harnessModel: opts.resolvedModel,
    useDefaultAgent: false,
  });
  const artifact: CompiledPartnerArtifact = {
    ...base,
    subagentSpec: { ...base.subagentSpec, systemPrompt: effectivePrompt },
    snapshot: { ...base.snapshot, allowedNativeTools },
  };
  return { artifact, sessionMode: 'custom-partner', useDefaultAgent: false };
}

export function buildManagedChildArtifact(
  opts: ManagedChildArtifactOpts,
): { artifact: CompiledPartnerArtifact; sessionMode: SessionAgentMode; useDefaultAgent: boolean } {
  const trimmedPrompt = opts.systemPrompt?.trim() ?? '';
  const agentName = opts.agentName?.trim() ?? '';
  if (!trimmedPrompt && !agentName) {
    return buildDefaultChildArtifact(opts.role, opts.harness, opts.resolvedModel);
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
  'broker client disconnected',
  'broker client is closed',
  'broker client socket closed',
  'temporarily unreachable',
  'refusing to clobber active sessions',
  'econnreset',
  'epipe',
  'socket hang up',
  'err_socket_closed',
] as const;

const TRANSIENT_DISCONNECT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'BROKER_LIVE_UNREACHABLE',
]);

export function isTransientBrokerDisconnectError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    if (TRANSIENT_DISCONNECT_CODES.has((err as { code: string }).code.toUpperCase())) return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return TRANSIENT_DISCONNECT_PATTERNS.some((pat) => msg.includes(pat));
}
