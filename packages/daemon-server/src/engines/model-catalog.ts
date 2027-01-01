/**
 * Purpose: Zero-turn dynamic model catalog prober for AGY (`agy acp`) and Claude Code models.
 * Context: Fetches availableModels, thought_level options, and modes without sending session/prompt or triggering billing.
 * Exports/Usage: Export buildModelsCatalog, probeAgyCatalogViaAcp, and sortCatalogModels from './model-catalog.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachLfLineReader, type LfLineReader } from '@multiagent/agent-bridge';
import type { EffortLevel } from '@multiagent/agent-bridge/contracts';
import type {
  AgyApiProviderStoredProfile,
  CatalogModelEntry,
  ClaudeProviderProfile,
  ModelsCatalogResponse,
} from '../contracts.ts';
import {
  buildClaudeCatalogModels,
  collectClaudeEnvAndSettingsModels,
  probeClaudeCatalogViaCli,
  type ProbeClaudeModelsFn,
} from './claude-model-catalog.ts';
import { resolveModelDisplayInfo } from './model-display-name.ts';
import { DEFAULT_AGY_MODES, FALLBACK_AGY_MODELS } from './model-catalog-fallbacks.ts';
import { AgyDeadCatalogError, diagnoseAgyProbeTerminalState, diagnoseDeadAgyCatalogError, disposeBrokenAgyChildRuntime, type DeadAgyCatalogDiagnosis } from './agy-dead-catalog-guard.ts';

export { buildClaudeCatalogModels, collectClaudeEnvAndSettingsModels, FALLBACK_AGY_MODELS, probeClaudeCatalogViaCli, type ProbeClaudeModelsFn };

const ORCHESTRATOR_PATTERN = /(?:^|-)orchestrator(?:$|-)/i;
const VALID_EFFORTS = new Set<EffortLevel>(['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface AgyCatalogProbeResult {
  readonly models: readonly CatalogModelEntry[];
  readonly agyModes: readonly string[];
  readonly subscriptionTier: string | null;
}

export type ProbeAgyModelsFn = (input: {
  binaryPath: string;
  cwd: string;
  extraEnv?: Record<string, string>;
}) => Promise<AgyCatalogProbeResult>;

export function isOrchestratorModel(modelId: string, modelName?: string): boolean {
  return ORCHESTRATOR_PATTERN.test(modelId) || (typeof modelName === 'string' && /\borchestrator\b/i.test(modelName));
}

export function sortCatalogModels(models: readonly CatalogModelEntry[]): CatalogModelEntry[] {
  return [...models].sort((a, b) => {
    if (a.engine !== b.engine) return a.engine === 'agy' ? -1 : 1;
    if (a.isOrchestrator !== b.isOrchestrator) return a.isOrchestrator ? 1 : -1;
    return 0;
  });
}

function extractEffortOptions(configOptions: unknown): { levels: EffortLevel[]; defaultEffort?: EffortLevel } {
  if (!Array.isArray(configOptions)) return { levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' };
  const thoughtOpt = (configOptions as Array<Record<string, unknown>>).find(
    (opt) => opt?.category === 'thought_level' || opt?.id === 'thought_level' || opt?.category === 'reasoning_effort',
  );
  if (!thoughtOpt || !Array.isArray(thoughtOpt.options)) {
    return { levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' };
  }
  const levels: EffortLevel[] = [];
  for (const item of thoughtOpt.options as Array<Record<string, unknown>>) {
    const val = typeof item?.value === 'string' ? (item.value.trim() as EffortLevel) : undefined;
    if (val && VALID_EFFORTS.has(val) && !levels.includes(val)) levels.push(val);
  }
  const cur = typeof thoughtOpt.currentValue === 'string' ? (thoughtOpt.currentValue.trim() as EffortLevel) : undefined;
  return {
    levels: levels.length > 0 ? levels : ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: cur && VALID_EFFORTS.has(cur) ? cur : levels[0],
  };
}

function extractAgyModes(sessionNewResult: Record<string, unknown>): string[] {
  const modesObj = sessionNewResult.modes as { availableModes?: Array<{ id?: unknown }> } | undefined;
  if (Array.isArray(modesObj?.availableModes)) {
    const ids = modesObj.availableModes.map((m) => (typeof m?.id === 'string' ? m.id.trim() : '')).filter(Boolean);
    if (ids.length > 0) return ids;
  }
  const configOptions = Array.isArray(sessionNewResult.configOptions)
    ? (sessionNewResult.configOptions as Array<Record<string, unknown>>)
    : [];
  const modeOpt = configOptions.find((o) => o?.category === 'mode' || o?.id === 'mode');
  if (Array.isArray(modeOpt?.options)) {
    const ids = (modeOpt.options as Array<{ value?: unknown }>)
      .map((m) => (typeof m?.value === 'string' ? m.value.trim() : ''))
      .filter(Boolean);
    if (ids.length > 0) return ids;
  }
  return [...DEFAULT_AGY_MODES];
}

function parseModelsFromSessionNew(sessionNewResult: Record<string, unknown>): {
  baseModels: Array<{ id: string; name: string; description?: string }>;
  modelConfigId: string | null;
} {
  const configOptions = Array.isArray(sessionNewResult.configOptions)
    ? (sessionNewResult.configOptions as Array<Record<string, unknown>>)
    : [];
  const modelOpt = configOptions.find((o) => o?.category === 'model' || o?.id === 'model');
  if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length > 0) {
    const baseModels = (modelOpt.options as Array<Record<string, unknown>>)
      .map((o) => ({
        id: typeof o.value === 'string' ? o.value.trim() : '',
        name: typeof o.name === 'string' ? o.name.trim() : String(o.value ?? ''),
        ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}),
      }))
      .filter((m) => m.id.length > 0);
    if (baseModels.length > 0) return { baseModels, modelConfigId: String(modelOpt.id ?? 'model') };
  }
  const avail = (sessionNewResult.models as { availableModels?: Array<Record<string, unknown>> } | undefined)?.availableModels;
  const baseModels = Array.isArray(avail)
    ? avail
        .map((m) => ({
          id: typeof m.modelId === 'string' ? m.modelId.trim() : '',
          name: typeof m.name === 'string' ? m.name.trim() : String(m.modelId ?? ''),
        }))
        .filter((m) => m.id.length > 0)
    : [];
  return { baseModels, modelConfigId: null };
}

function sendJsonRpcLine(child: ReturnType<typeof spawn>, id: number, method: string, params: unknown): void {
  if (!child.stdin || child.stdin.destroyed) return;
  if (child.stdin.listenerCount('error') === 0) child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
}

export async function probeAgyCatalogViaAcp(input: {
  binaryPath: string;
  cwd: string;
  extraEnv?: Record<string, string>;
}): Promise<AgyCatalogProbeResult> {
  const logFile = path.join(os.tmpdir(), `mbot-agy-catalog-${process.pid}-${Date.now()}.log`);
  const isolatedHome = input.extraEnv?.HOME?.trim();
  const tempProbeHome = isolatedHome ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-catalog-home-'));
  const effectiveHome = isolatedHome ? path.resolve(isolatedHome) : tempProbeHome!;
  const geminiDir = path.join(effectiveHome, '.gemini');
  fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  const args = [
    '--settings', '{"useG1Credits":false}', 'acp',
    '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli',
    '--disable-telemetry', '--log-file', logFile,
  ];
  const child = spawn(input.binaryPath, args, {
    cwd: input.cwd,
    env: { ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', ...(input.extraEnv ?? {}), HOME: effectiveHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.on('error', () => {});
  const readerRef: { current?: LfLineReader } = {};
  try {
    return await executeAcpCatalogSession(child, readerRef, input.cwd);
  } finally {
    disposeBrokenAgyChildRuntime(child, readerRef.current);
    fs.rmSync(logFile, { force: true });
    if (tempProbeHome) fs.rmSync(tempProbeHome, { recursive: true, force: true });
  }
}

interface AcpProbeState {
  sessionId: string;
  baseModels: Array<{ id: string; name: string; description?: string }>;
  agyModes: string[];
  subscriptionTier: string | null;
  defaultEffortInfo: { levels: EffortLevel[]; defaultEffort?: EffortLevel };
  nextProbeIdx: number;
  modelConfigId: string | null;
  collected: CatalogModelEntry[];
}

function advanceCatalogProbe(
  child: ReturnType<typeof spawn>,
  state: AcpProbeState,
  onDone: () => void,
): void {
  if (state.nextProbeIdx < state.baseModels.length) {
    const modelId = state.baseModels[state.nextProbeIdx++].id;
    sendJsonRpcLine(child, 3 + state.nextProbeIdx - 1, 'session/set_config_option', {
      sessionId: state.sessionId,
      configId: state.modelConfigId,
      value: modelId,
    });
    return;
  }
  onDone();
}

function handleCatalogSessionNew(
  child: ReturnType<typeof spawn>,
  result: Record<string, unknown>,
  state: AcpProbeState,
  onDone: () => void,
  onError: (err: Error) => void,
): void {
  state.sessionId = String(result.sessionId ?? '');
  state.agyModes = extractAgyModes(result);
  state.defaultEffortInfo = extractEffortOptions(result.configOptions);
  const metaAgy = (result._meta as Record<string, unknown> | undefined)?.antigravity as Record<string, unknown> | undefined;
  const tierObj = metaAgy?.tier as Record<string, unknown> | undefined;
  state.subscriptionTier = typeof tierObj?.name === 'string' ? tierObj.name : null;
  const parsed = parseModelsFromSessionNew(result);
  state.baseModels = parsed.baseModels;
  state.modelConfigId = parsed.modelConfigId;
  const deadState = diagnoseAgyProbeTerminalState(result, parsed.baseModels.length);
  if (deadState) {
    onError(new AgyDeadCatalogError(deadState.reason, deadState.message));
    return;
  }
  if (!state.modelConfigId || !state.sessionId) {
    for (const m of state.baseModels) state.collected.push(toAgyEntry(m, state.defaultEffortInfo));
    onDone();
    return;
  }
  advanceCatalogProbe(child, state, onDone);
}

function handleCatalogMessage(
  child: ReturnType<typeof spawn>,
  line: string,
  state: AcpProbeState,
  cwd: string,
  onDone: () => void,
  onError: (err: Error) => void,
): void {
  let msg: { id?: number; error?: { message?: string }; result?: Record<string, unknown> };
  try { msg = JSON.parse(line) as typeof msg; } catch {
    if (line.trim().startsWith('{')) onError(new AgyDeadCatalogError('corrupt_catalog', 'AGY catalog probe received corrupt JSON-RPC frame.'));
    return;
  }
  if (msg.error) {
    if (msg.id && msg.id >= 3 && state.nextProbeIdx > 0) {
      state.collected.push(toAgyEntry(state.baseModels[state.nextProbeIdx - 1], state.defaultEffortInfo));
      advanceCatalogProbe(child, state, onDone);
      return;
    }
    onError(new Error(msg.error?.message ?? 'ACP catalog probe error'));
    return;
  }
  if (msg.id === 1) sendJsonRpcLine(child, 2, 'session/new', { cwd, mcpServers: [] });
  else if (msg.id === 2 && msg.result) handleCatalogSessionNew(child, msg.result, state, onDone, onError);
  else if (msg.id && msg.id >= 3 && msg.result) {
    const prev = state.baseModels[state.nextProbeIdx - 1];
    const effortInfo = extractEffortOptions(msg.result.configOptions ?? []);
    state.collected.push(toAgyEntry(prev, effortInfo.levels.length > 0 ? effortInfo : state.defaultEffortInfo));
    advanceCatalogProbe(child, state, onDone);
  }
}

function executeAcpCatalogSession(
  child: ReturnType<typeof spawn>,
  readerRef: { current?: LfLineReader },
  cwd: string,
): Promise<AgyCatalogProbeResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('AGY catalog probe timed out.')), 12_000);
    const done = (fn: () => void) => { clearTimeout(timer); fn(); };
    const state: AcpProbeState = {
      sessionId: '', baseModels: [], agyModes: [...DEFAULT_AGY_MODES], subscriptionTier: null,
      defaultEffortInfo: { levels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      nextProbeIdx: 0, modelConfigId: null, collected: [],
    };
    const finishSuccess = () => done(() => resolve({
      models: sortCatalogModels(state.collected),
      agyModes: state.agyModes,
      subscriptionTier: state.subscriptionTier,
    }));
    child.once('exit', (code) => {
      if (state.collected.length > 0) finishSuccess();
      else done(() => reject(new Error(`AGY exited (${code ?? 'null'}) during catalog probe.`)));
    });
    if (child.stdout) {
      readerRef.current = attachLfLineReader(child.stdout, (line) =>
        handleCatalogMessage(child, line, state, cwd, finishSuccess, (err) => done(() => reject(err))),
      );
    }
    sendJsonRpcLine(child, 1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

function toAgyEntry(
  model: { id: string; name: string; description?: string },
  effortInfo: { levels: EffortLevel[]; defaultEffort?: EffortLevel },
): CatalogModelEntry {
  return {
    id: model.id,
    name: model.name,
    engine: 'agy',
    ...(model.description ? { description: model.description } : {}),
    isOrchestrator: isOrchestratorModel(model.id, model.name),
    effortLevels: [...effortInfo.levels],
    ...(effortInfo.defaultEffort ? { defaultEffort: effortInfo.defaultEffort } : {}),
    supportsUltracode: false,
    available: true,
  };
}

async function probeSingleAgyEnv(
  probe: ProbeAgyModelsFn,
  binaryPath: string,
  cwd: string,
  extraEnv?: Record<string, string>,
): Promise<{ result: AgyCatalogProbeResult | null; deadDiagnosis?: DeadAgyCatalogDiagnosis }> {
  try {
    const probed = await probe({ binaryPath, cwd, extraEnv });
    return { result: probed.models.length > 0 ? probed : null };
  } catch (err) {
    return { result: null, deadDiagnosis: diagnoseDeadAgyCatalogError(err) };
  }
}

async function probeAgyModelsSafe(input: {
  agyBinaryPath: string | null;
  agyInstalled: boolean;
  agyExtraEnv?: Record<string, string>;
  agyExtraEnvs?: readonly Record<string, string>[];
  cwd: string;
  probeAgyFn?: ProbeAgyModelsFn;
}): Promise<{ agyModels: readonly CatalogModelEntry[]; agyModes: readonly string[]; subscriptionTier: string | null; deadCatalogDiagnosis?: DeadAgyCatalogDiagnosis }> {
  let agyModels: readonly CatalogModelEntry[] = FALLBACK_AGY_MODELS;
  let agyModes: readonly string[] = [...DEFAULT_AGY_MODES];
  let subscriptionTier: string | null = null;
  let deadCatalogDiagnosis: DeadAgyCatalogDiagnosis | undefined;
  if (input.agyInstalled && input.agyBinaryPath) {
    const probe = input.probeAgyFn ?? ((args) => probeAgyCatalogViaAcp(args));
    const envs: ReadonlyArray<Record<string, string> | undefined> =
      input.agyExtraEnvs && input.agyExtraEnvs.length > 0 ? input.agyExtraEnvs : [input.agyExtraEnv];
    const outcomes = await Promise.all(envs.map((extraEnv) => probeSingleAgyEnv(probe, input.agyBinaryPath!, input.cwd, extraEnv)));
    const hits = outcomes.map((o) => o.result).filter((h): h is AgyCatalogProbeResult => h !== null);
    if (hits.length > 0) {
      const merged = dedupeCatalogModels(hits.flatMap((h) => h.models));
      if (merged.length > 0) agyModels = merged;
      const modes = [...new Set(hits.flatMap((h) => h.agyModes))];
      if (modes.length > 0) agyModes = modes;
      subscriptionTier = hits.find((h) => h.subscriptionTier)?.subscriptionTier ?? null;
    } else {
      deadCatalogDiagnosis = outcomes.find((o) => o.deadDiagnosis)?.deadDiagnosis;
    }
  }
  return { agyModels, agyModes, subscriptionTier, ...(deadCatalogDiagnosis ? { deadCatalogDiagnosis } : {}) };
}

export function buildAgyApiProviderCatalogModels(
  providers?: readonly AgyApiProviderStoredProfile[],
): CatalogModelEntry[] {
  if (!providers || providers.length === 0) return [];
  const entries: CatalogModelEntry[] = [];
  for (const profile of providers) {
    if (!profile.enabled) continue;
    for (const m of profile.models) {
      if (m.enabled === false) continue;
      entries.push({
        id: m.id,
        name: resolveModelDisplayInfo({ id: m.id, displayName: m.displayName, nameExplicit: m.nameExplicit }).displayName,
        engine: 'agy',
        providerId: profile.id,
        providerName: profile.name,
        isOrchestrator: true,
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        supportsUltracode: false,
        available: true,
        enabled: true,
      });
    }
  }
  return entries;
}

export function dedupeCatalogModels(models: readonly CatalogModelEntry[]): CatalogModelEntry[] {
  const seen = new Set<string>();
  const out: CatalogModelEntry[] = [];
  for (const m of models) {
    const key = `${m.engine}:${m.providerId ?? ''}:${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

export function applyAgyDisabledModelIds(
  catalog: ModelsCatalogResponse,
  agyDisabledModelIds: readonly string[],
): ModelsCatalogResponse {
  const disabledSet = new Set(agyDisabledModelIds.map((id) => id.trim()).filter(Boolean));
  return {
    ...catalog,
    models: catalog.models.map((m) =>
      m.engine === 'agy' && !m.providerId
        ? { ...m, enabled: !disabledSet.has(m.id) }
        : m.enabled === undefined
          ? { ...m, enabled: true }
          : m,
    ),
  };
}

export async function buildModelsCatalog(input: {
  agyBinaryPath: string | null;
  agyInstalled: boolean;
  agyExtraEnv?: Record<string, string>;
  agyExtraEnvs?: readonly Record<string, string>[];
  agyDisabledModelIds?: readonly string[];
  agyApiProviders?: readonly AgyApiProviderStoredProfile[];
  claudeBinaryPath?: string | null;
  claudeInstalled: boolean;
  claudeCustomModel?: string;
  claudeExtraEnv?: Record<string, string>;
  claudeEnv?: NodeJS.ProcessEnv;
  claudeSettingsPath?: string;
  homeDir?: string;
  cwd: string;
  probeAgyFn?: ProbeAgyModelsFn;
  probeClaudeFn?: ProbeClaudeModelsFn;
  claudeModels?: readonly CatalogModelEntry[];
}): Promise<{ response: ModelsCatalogResponse; subscriptionTier: string | null; deadCatalogDiagnosis?: DeadAgyCatalogDiagnosis }> {
  const { agyModels, agyModes, subscriptionTier, deadCatalogDiagnosis } = await probeAgyModelsSafe(input);
  const agyApiModels = buildAgyApiProviderCatalogModels(input.agyApiProviders);
  const claudeModels = input.claudeModels ?? (await buildDefaultClaudeModels(input));
  const response = applyAgyDisabledModelIds(
    {
      models: sortCatalogModels(dedupeCatalogModels([...agyModels, ...agyApiModels, ...claudeModels])),
      agyModes: [...agyModes],
      fetchedAt: new Date().toISOString(),
      fromCache: false,
    },
    input.agyDisabledModelIds ?? [],
  );
  return { subscriptionTier, response, ...(deadCatalogDiagnosis ? { deadCatalogDiagnosis } : {}) };
}

async function buildDefaultClaudeModels(input: {
  claudeBinaryPath?: string | null;
  claudeInstalled: boolean;
  claudeCustomModel?: string;
  claudeExtraEnv?: Record<string, string>;
  claudeEnv?: NodeJS.ProcessEnv;
  claudeSettingsPath?: string;
  homeDir?: string;
  cwd: string;
  probeClaudeFn?: ProbeClaudeModelsFn;
}): Promise<CatalogModelEntry[]> {
  let discoveredClaude: readonly CatalogModelEntry[] = [];
  if (input.claudeInstalled && input.claudeBinaryPath) {
    try {
      const probe = input.probeClaudeFn ?? ((args) => probeClaudeCatalogViaCli(args));
      discoveredClaude = await probe({ binaryPath: input.claudeBinaryPath, cwd: input.cwd, extraEnv: input.claudeExtraEnv });
    } catch {
      // Keep canonical + env/settings models when Claude CLI probe fails or times out.
    }
  }
  const extraModels = collectClaudeEnvAndSettingsModels({
    env: input.claudeEnv,
    extraEnv: input.claudeExtraEnv,
    claudeSettingsPath: input.claudeSettingsPath,
    homeDir: input.homeDir,
  });
  return buildClaudeCatalogModels(input.claudeInstalled, input.claudeCustomModel, {
    discoveredModels: discoveredClaude,
    extraModels,
  });
}

export function buildSyncFallbackCatalog(
  activeProvider: ClaudeProviderProfile | null | undefined,
  customModel?: string,
  agyDisabledModelIds?: readonly string[],
  agyApiProviders?: readonly AgyApiProviderStoredProfile[],
  omitClaudeModels = false,
): ModelsCatalogResponse {
  const agyApiModels = buildAgyApiProviderCatalogModels(agyApiProviders);
  const claudeModels = omitClaudeModels ? [] : buildClaudeCatalogModels(true, customModel, { activeProvider });
  return applyAgyDisabledModelIds(
    {
      models: sortCatalogModels(dedupeCatalogModels([...FALLBACK_AGY_MODELS, ...agyApiModels, ...claudeModels])),
      agyModes: [...DEFAULT_AGY_MODES],
      fetchedAt: new Date().toISOString(),
      fromCache: true,
    },
    agyDisabledModelIds ?? [],
  );
}
