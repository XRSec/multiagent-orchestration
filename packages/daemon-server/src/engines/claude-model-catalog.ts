/**
 * Purpose: Dynamic and canonical Claude Code model catalog prober and env/settings model merger.
 * Context: Probes `claude` CLI `initialize` control_response (with safe timeout) and merges env/settings overrides + canonical models.
 * Exports/Usage: Export probeClaudeCatalogViaCli, buildClaudeCatalogProbeArgs, collectClaudeEnvAndSettingsModels, buildClaudeCatalogModels, ProbeClaudeModelsFn.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../contracts.ts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachLfLineReader } from '@multiagent/agent-bridge';
import type { EffortLevel } from '@multiagent/agent-bridge/contracts';
import type { CatalogModelEntry, ClaudeFetchModelsResponse, ClaudeModelSlotMap, ClaudeProviderKind, ClaudeProviderModelItem, ClaudeProviderProfile } from '../contracts.ts';
import { CANONICAL_CLAUDE_MODELS, CLAUDE_EFFORTS, VALID_CLAUDE_EFFORTS, retainCachedClaudeModels } from './claude-canonical-models.ts';
import { ClaudeConfigImportError, extractModelSlotsFromFields, normalizeBaseUrl } from './claude-provider-import.ts';
import { extractModelPayloadList, pickDefinedString, resolveModelDisplayInfo } from './model-display-name.ts';

export { CANONICAL_CLAUDE_MODELS, retainCachedClaudeModels };

const VALID_EFFORTS = VALID_CLAUDE_EFFORTS;
const CLAUDE_MODEL_ENV_KEYS = [
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

export type ProbeClaudeModelsFn = (input: { binaryPath: string; cwd: string; extraEnv?: Record<string, string> }) => Promise<readonly CatalogModelEntry[]>;

function toClaudeEntry(input: {
  id: string;
  name?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  effortLevels?: readonly EffortLevel[];
  defaultEffort?: EffortLevel;
  supportsFastMode?: boolean;
  available: boolean;
  provider?: ClaudeProviderProfile | null;
}): CatalogModelEntry {
  const levels = input.effortLevels && input.effortLevels.length > 0 ? [...input.effortLevels] : [...CLAUDE_EFFORTS];
  const meta = input.provider
    ? { providerId: input.provider.id, providerName: input.provider.name, providerKind: input.provider.providerKind }
    : {};
  return {
    id: input.id,
    name: input.name?.trim() || input.id,
    engine: 'claude-code',
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...meta,
    isOrchestrator: false,
    effortLevels: levels,
    defaultEffort: input.defaultEffort ?? (levels.includes('high') ? 'high' : levels[0]),
    supportsUltracode: true,
    ...(input.supportsFastMode !== undefined ? { supportsFastMode: input.supportsFastMode } : {}),
    available: input.available,
  };
}

function parseClaudeSupportedModels(rawModels: unknown): CatalogModelEntry[] {
  if (!Array.isArray(rawModels)) return [];
  const entries: CatalogModelEntry[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.value === 'string' ? item.value.trim() : '';
    if (!id) continue;
    const rawEfforts = Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels : [];
    const effortLevels = rawEfforts
      .map((e) => (typeof e === 'string' ? (e.trim() as EffortLevel) : undefined))
      .filter((e): e is EffortLevel => Boolean(e && VALID_EFFORTS.has(e)));
    const supportsFastMode = typeof item.supportsFastMode === 'boolean'
      ? item.supportsFastMode
      : typeof item.supports_fast_mode === 'boolean' ? item.supports_fast_mode : undefined;
    const contextWindow = typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) ? item.contextWindow : undefined;
    const maxOutputTokens = typeof item.maxOutputTokens === 'number' && Number.isFinite(item.maxOutputTokens) ? item.maxOutputTokens : undefined;
    entries.push(
      toClaudeEntry({
        id,
        name: typeof item.displayName === 'string' ? item.displayName : id,
        description: typeof item.description === 'string' ? item.description : undefined,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(supportsFastMode !== undefined ? { supportsFastMode } : {}),
        effortLevels,
        available: true,
      }),
    );
  }
  return entries;
}

export function buildClaudeCatalogProbeArgs(): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
    '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}',
  ];
}

export async function probeClaudeCatalogViaCli(input: {
  binaryPath: string;
  cwd: string;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
}): Promise<CatalogModelEntry[]> {
  const probeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-claude-catalog-'));
  const probeClaudeConfigDir = path.join(probeCwd, '.claude-probe');
  const args = buildClaudeCatalogProbeArgs();
  const baseEnv = input.extraEnv ? { ...process.env, ...input.extraEnv } : { ...process.env };
  const hostClaudeDir = path.resolve(os.homedir(), '.claude');
  if (!baseEnv.CLAUDE_CONFIG_DIR?.trim() || path.resolve(baseEnv.CLAUDE_CONFIG_DIR) === hostClaudeDir) {
    fs.mkdirSync(probeClaudeConfigDir, { recursive: true, mode: 0o700 });
    baseEnv.CLAUDE_CONFIG_DIR = probeClaudeConfigDir;
  }
  const child = spawn(input.binaryPath, args, {
    cwd: probeCwd,
    env: baseEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let reader: { close(): void } = { close() {} };
  try {
    return await new Promise<CatalogModelEntry[]>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Claude catalog probe timed out.'));
      }, input.timeoutMs ?? 8_000);
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      child.once('error', (err) => done(() => reject(err)));
      child.once('close', (code) => done(() => reject(new Error(`Claude exited (${code ?? 'null'}) during catalog probe.`))));
      reader = attachLfLineReader(child.stdout, (line) => {
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
        if (msg.type !== 'control_response') return;
        const outer = msg.response as Record<string, unknown> | undefined;
        const inner = outer?.response as Record<string, unknown> | undefined;
        done(() => resolve(parseClaudeSupportedModels(inner?.models)));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } })}\n`);
    });
  } finally {
    reader.close();
    if (!child.killed) child.kill('SIGTERM');
    fs.rmSync(probeCwd, { recursive: true, force: true });
  }
}

function readSettingsEnvObject(options?: {
  claudeSettingsPath?: string;
  homeDir?: string;
}): Record<string, unknown> {
  const settingsPath =
    options?.claudeSettingsPath ?? path.join(options?.homeDir ?? os.homedir(), '.claude', 'settings.json');
  if (!fs.existsSync(settingsPath)) return {};
  try {
    const obj = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    const settingsEnv = obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
      ? (obj.env as Record<string, unknown>)
      : {};
    return { ...(typeof obj.model === 'string' ? { model: obj.model } : {}), ...settingsEnv };
  } catch {
    return {};
  }
}

export function collectClaudeSlotMapFromEnvAndSettings(options?: {
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  claudeSettingsPath?: string;
  homeDir?: string;
}): ClaudeModelSlotMap | undefined {
  const settingsFields = readSettingsEnvObject(options);
  const envFields: Record<string, unknown> = {};
  const env = options?.env ?? process.env;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.trim()) envFields[k] = v;
  }
  const merged = { ...settingsFields, ...envFields, ...(options?.extraEnv ?? {}) };
  return extractModelSlotsFromFields(merged);
}

export function collectClaudeEnvAndSettingsModels(options?: {
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  claudeSettingsPath?: string;
  homeDir?: string;
}): string[] {
  const seen = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed) seen.add(trimmed);
  };
  const env = options?.env ?? process.env;
  for (const key of CLAUDE_MODEL_ENV_KEYS) {
    add(options?.extraEnv?.[key]);
    add(env[key]);
  }
  const settingsFields = readSettingsEnvObject(options);
  add(settingsFields.model);
  for (const key of CLAUDE_MODEL_ENV_KEYS) add(settingsFields[key]);
  return [...seen];
}

function buildModelsEndpointUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
}

function parseDiscoveredModelsPayload(payload: unknown): ClaudeProviderModelItem[] {
  const seen = new Set<string>();
  const items: ClaudeProviderModelItem[] = [];
  for (const raw of extractModelPayloadList(payload)) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const id = pickDefinedString(obj, ['id', 'model', 'value']);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawDisplay = pickDefinedString(obj, ['display_name', 'displayName', 'name']) || undefined;
    const displayName = resolveModelDisplayInfo({ id, displayName: rawDisplay }).displayName;
    items.push({ id, displayName, enabled: true, source: 'discovered' });
  }
  return items;
}

export async function fetchClaudeModelsFromEndpoint(input: {
  baseUrl?: string | null;
  authToken?: string;
  apiKey?: string;
  customHeaders?: Readonly<Record<string, string>>;
  providerKind?: ClaudeProviderKind;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<ClaudeFetchModelsResponse> {
  const rawBase = input.baseUrl?.trim() || (input.providerKind === 'anthropic-official' ? 'https://api.anthropic.com' : '');
  const { baseUrl } = normalizeBaseUrl(rawBase);
  if (!baseUrl) {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'baseUrl is required to fetch /v1/models.');
  }
  const endpointUrl = buildModelsEndpointUrl(baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const isOfficial = input.providerKind === 'anthropic-official';
  if (input.authToken) headers.Authorization = `Bearer ${input.authToken}`;
  if (input.apiKey) headers['x-api-key'] = input.apiKey;
  if (!input.apiKey && input.authToken && !isOfficial) headers['x-api-key'] = input.authToken;
  if (!input.authToken && input.apiKey && !isOfficial) headers.Authorization = `Bearer ${input.apiKey}`;
  if (isOfficial || input.apiKey) headers['anthropic-version'] = '2023-06-01';
  for (const [k, v] of Object.entries(input.customHeaders ?? {})) {
    if (k.trim() && v) headers[k.trim()] = v;
  }
  const doFetch = input.fetchFn ?? fetch;
  const res = await doFetch(endpointUrl, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(input.timeoutMs ?? 5_000),
  });
  if (!res.ok) {
    throw new ClaudeConfigImportError(
      res.status >= 400 && res.status < 500 ? 400 : 502,
      'CLAUDE_MODELS_FETCH_FAILED',
      `Model discovery failed with HTTP ${res.status} from ${endpointUrl}.`,
    );
  }
  const body = (await res.json()) as unknown;
  return {
    models: parseDiscoveredModelsPayload(body),
    source: 'v1-models',
    endpointUrl,
    fetchedAt: new Date().toISOString(),
  };
}

function collectSlotEntries(
  slots: ClaudeModelSlotMap | undefined,
): Array<{ id: string; name?: string; description: string }> {
  if (!slots) return [];
  const out: Array<{ id: string; name?: string; description: string }> = [];
  const push = (id: string | undefined, name: string | undefined, description: string) => {
    const trimmed = id?.trim();
    if (trimmed) out.push({ id: trimmed, ...(name?.trim() ? { name: name.trim() } : {}), description });
  };
  push(slots.defaultModel, slots.defaultName, 'Default Claude provider model.');
  push(slots.fableModel, slots.fableName, 'Fable tier model slot.');
  push(slots.opusModel, slots.opusName, 'Opus tier model slot.');
  push(slots.sonnetModel, slots.sonnetName, 'Sonnet tier model slot.');
  push(slots.haikuModel, slots.haikuName, 'Haiku tier model slot.');
  push(slots.subagentModel, slots.subagentName, 'Subagent tier model slot.');
  return out;
}

function isOfficialEndpointUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}

export function isCustomClaudeProvider(provider: ClaudeProviderProfile | null | undefined): boolean {
  if (!provider) return false;
  if (provider.providerKind !== 'anthropic-official') return true;
  return Boolean(provider.baseUrl && !isOfficialEndpointUrl(provider.baseUrl));
}

function addSlotModels(
  byId: Map<string, CatalogModelEntry>,
  claudeInstalled: boolean,
  disabledIds: Set<string>,
  provider: ClaudeProviderProfile | null | undefined,
  slotEntries: ReadonlyArray<{ id: string; name?: string; description: string }>,
): void {
  for (const slot of slotEntries) {
    if (disabledIds.has(slot.id)) continue;
    const existing = byId.get(slot.id);
    if (existing) {
      if (existing.name === existing.id && slot.name) byId.set(slot.id, { ...existing, name: slot.name });
      continue;
    }
    byId.set(slot.id, toClaudeEntry({ id: slot.id, name: slot.name || slot.id, description: slot.description, available: claudeInstalled, provider }));
  }
}

function addProviderAndSlotModels(
  byId: Map<string, CatalogModelEntry>,
  claudeInstalled: boolean,
  disabledIds: Set<string>,
  slotNames: Map<string, string>,
  provider: ClaudeProviderProfile | null | undefined,
  slotEntries: ReadonlyArray<{ id: string; name?: string; description: string }>,
): void {
  for (const m of provider?.models ?? []) {
    if (!m.enabled || byId.has(m.id)) continue;
    const displayName = m.displayName?.trim() || slotNames.get(m.id);
    byId.set(
      m.id,
      toClaudeEntry({
        id: m.id,
        name: resolveModelDisplayInfo({ id: m.id, displayName, nameExplicit: m.nameExplicit }).displayName,
        description: 'Provider configured model.',
        available: claudeInstalled,
        provider,
      }),
    );
  }
  addSlotModels(byId, claudeInstalled, disabledIds, provider, slotEntries);
}

export function buildClaudeCatalogModels(
  claudeInstalled: boolean,
  customModel?: string,
  options?: {
    discoveredModels?: readonly CatalogModelEntry[];
    extraModels?: readonly string[];
    activeProvider?: ClaudeProviderProfile | null;
    slotMap?: ClaudeModelSlotMap;
    extraEnv?: Readonly<Record<string, string>>;
  },
): CatalogModelEntry[] {
  const byId = new Map<string, CatalogModelEntry>();
  const provider = options?.activeProvider;
  const isCustom = isCustomClaudeProvider(provider);
  const disabledIds = new Set((provider?.models ?? []).filter((m) => !m.enabled).map((m) => m.id));
  const slotEntries = isCustom
    ? collectSlotEntries(provider?.modelSlots)
    : [...collectSlotEntries(provider?.modelSlots), ...collectSlotEntries(options?.slotMap)];
  const slotNames = new Map<string, string>();
  for (const s of slotEntries) {
    if (s.name && !slotNames.has(s.id)) slotNames.set(s.id, s.name);
  }
  addProviderAndSlotModels(byId, claudeInstalled, disabledIds, slotNames, provider, slotEntries);
  if (!isCustom) {
    for (const raw of [customModel, ...(options?.extraModels ?? [])]) {
      const id = raw?.trim();
      if (id && !disabledIds.has(id) && !byId.has(id)) {
        byId.set(id, toClaudeEntry({ id, name: slotNames.get(id) || id, description: 'Configured Claude override model.', available: claudeInstalled, provider }));
      }
    }
  }
  const providerMeta = provider ? { providerId: provider.id, providerName: provider.name, providerKind: provider.providerKind } : {};
  for (const m of options?.discoveredModels ?? []) {
    if (disabledIds.has(m.id) || byId.has(m.id)) continue;
    byId.set(m.id, { ...m, ...providerMeta, name: m.name === m.id ? (slotNames.get(m.id) || m.name) : m.name, engine: 'claude-code', available: claudeInstalled });
  }
  const isOfficial = provider ? provider.providerKind === 'anthropic-official' : isOfficialEndpointUrl(options?.extraEnv?.ANTHROPIC_BASE_URL);
  if (!isCustom && (isOfficial || byId.size === 0)) {
    for (const m of CANONICAL_CLAUDE_MODELS) {
      if (!disabledIds.has(m.id) && !byId.has(m.id)) {
        byId.set(m.id, toClaudeEntry({
          id: m.id, name: m.name, description: m.description,
          contextWindow: m.contextWindow, maxOutputTokens: m.maxOutputTokens,
          effortLevels: m.effortLevels, defaultEffort: m.defaultEffort,
          supportsFastMode: m.supportsFastMode, available: claudeInstalled, provider,
        }));
      }
    }
  }
  return [...byId.values()];
}

async function fetchProviderDiscoveredEntries(
  creds: { baseUrl?: string; authToken?: string; apiKey?: string },
  provider: ClaudeProviderProfile | null,
  installed: boolean,
  fetchFn?: typeof fetch,
): Promise<CatalogModelEntry[]> {
  if (!creds.baseUrl || (!creds.authToken && !creds.apiKey)) return [];
  try {
    const fetched = await fetchClaudeModelsFromEndpoint({
      ...creds,
      customHeaders: provider?.customHeaders,
      providerKind: provider?.providerKind,
      fetchFn,
      timeoutMs: 2_500,
    });
    return fetched.models.map((m) =>
      toClaudeEntry({ id: m.id, name: resolveModelDisplayInfo({ id: m.id, displayName: m.displayName }).displayName, available: installed, provider }),
    );
  } catch {
    return [];
  }
}

export async function discoverClaudeCatalogEntries(input: {
  activeProvider: ClaudeProviderProfile | null;
  claudeExtraEnv: Record<string, string> | undefined;
  binaryPath: string | null;
  installed: boolean;
  cwd: string;
  refresh?: boolean;
  probeClaudeModelsFn?: ProbeClaudeModelsFn;
  fetchFn?: typeof fetch;
}): Promise<readonly CatalogModelEntry[]> {
  const { activeProvider, claudeExtraEnv, binaryPath, installed } = input;
  if (activeProvider && isCustomClaudeProvider(activeProvider)) {
    if (activeProvider.models !== undefined || input.refresh !== true) return [];
    return fetchProviderDiscoveredEntries(activeProvider, activeProvider, installed, input.fetchFn);
  }
  const hasThirdPartyEnv = Boolean(
    !activeProvider && claudeExtraEnv?.ANTHROPIC_BASE_URL && !isOfficialEndpointUrl(claudeExtraEnv.ANTHROPIC_BASE_URL),
  );
  if (!hasThirdPartyEnv) {
    if (!installed || !binaryPath) return [];
    const probe = input.probeClaudeModelsFn ?? ((args) => probeClaudeCatalogViaCli(args));
    return probe({ binaryPath, cwd: input.cwd, extraEnv: claudeExtraEnv }).catch(() => []);
  }
  if (input.refresh !== true) return [];
  return fetchProviderDiscoveredEntries(
    { baseUrl: claudeExtraEnv?.ANTHROPIC_BASE_URL, authToken: claudeExtraEnv?.ANTHROPIC_AUTH_TOKEN, apiKey: claudeExtraEnv?.ANTHROPIC_API_KEY },
    null,
    installed,
    input.fetchFn,
  );
}

export function buildProviderAwareClaudeModels(input: {
  claudeInstalled: boolean;
  customModel?: string;
  discoveredModels: readonly CatalogModelEntry[];
  activeProvider: ClaudeProviderProfile | null;
  extraEnv?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  claudeSettingsPath?: string;
  homeDir?: string;
}): CatalogModelEntry[] {
  if (isCustomClaudeProvider(input.activeProvider)) {
    return buildClaudeCatalogModels(input.claudeInstalled, undefined, { discoveredModels: input.discoveredModels, activeProvider: input.activeProvider });
  }
  const envOpts = { env: input.env, extraEnv: input.extraEnv, claudeSettingsPath: input.claudeSettingsPath, homeDir: input.homeDir };
  return buildClaudeCatalogModels(input.claudeInstalled, input.customModel, {
    discoveredModels: input.discoveredModels,
    extraModels: collectClaudeEnvAndSettingsModels(envOpts),
    activeProvider: input.activeProvider,
    slotMap: collectClaudeSlotMapFromEnvAndSettings(envOpts),
    extraEnv: input.extraEnv,
  });
}
