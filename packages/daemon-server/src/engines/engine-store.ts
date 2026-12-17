/**
 * Purpose: Atomic 0o600 persistence store for per-engine binary overrides, auth mode, AGY account metadata, and Claude providers.
 * Context: Persists <stateDir>/engines.json so binary paths, AGY account pool metadata (zero tokens), and Claude overrides survive restarts.
 * Exports/Usage: Export EngineConfigStore, PersistedEngineConfig, and ClaudeOverrideConfig from './engine-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  normalizeAgyPoolStrategy,
  sanitizeAgyAccountMetadata,
  sanitizeAgyAccounts,
  type AgyAccountMetadataRecord,
  type AgyApiProviderStoredProfile,
  type AgyPoolStrategy,
  type ClaudeModelSlotMap,
  type ClaudeProviderKind,
  type ClaudeProviderProfile,
  type UpdateEnginePathsInput,
} from '../contracts.ts';
import { buildIsolatedAgyExtraEnv, ensureIsolatedAgyDirs, resolveIsolatedAgyAuthPaths } from './agy-isolated-auth.ts';
import { inferClaudeProviderKind } from './claude-provider-import.ts';

export interface ClaudeOverrideConfig {
  readonly source: 'snippet' | 'local-provider';
  readonly providerId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly providerKind?: ClaudeProviderKind;
  readonly modelSlots?: ClaudeModelSlotMap;
  readonly websiteUrl?: string;
  readonly category?: string;
  readonly updatedAt: string;
}

export interface PersistedEngineConfig {
  readonly agyCustomPath: string | null;
  readonly claudeCustomPath: string | null;
  readonly agyUseImportedTokenFile: boolean;
  readonly agyDisabledModelIds: readonly string[];
  readonly agyAccounts: readonly AgyAccountMetadataRecord[];
  readonly agyPoolStrategy: AgyPoolStrategy;
  readonly activeAgyAccountId: string | null;
  readonly agyApiProviders?: readonly AgyApiProviderStoredProfile[];
  readonly claudeOverride: ClaudeOverrideConfig | null;
  readonly claudeProviders: readonly ClaudeProviderProfile[];
  readonly activeClaudeProviderId: string | null;
  readonly updatedAt: string;
}

function emptyConfig(): PersistedEngineConfig {
  return {
    agyCustomPath: null, claudeCustomPath: null, agyUseImportedTokenFile: false, agyDisabledModelIds: [],
    agyAccounts: [], agyPoolStrategy: 'least-busy', activeAgyAccountId: null, agyApiProviders: [],
    claudeOverride: null, claudeProviders: [], activeClaudeProviderId: null, updatedAt: new Date(0).toISOString(),
  };
}

function normalizeDisabledModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeCustomPath(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatCustomHeadersEnv(headers: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers).filter(([k, v]) => k.trim().length > 0 && v.length > 0);
  return entries.length > 0 ? entries.map(([k, v]) => `${k}: ${v}`).join('\n') : undefined;
}

function pickDefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

function overrideToProfile(ov: ClaudeOverrideConfig): ClaudeProviderProfile {
  const id = ov.providerId || (ov.source === 'snippet' ? 'imported:snippet' : 'imported:local-provider');
  const modelSlots = ov.modelSlots ?? (ov.model ? { defaultModel: ov.model } : undefined);
  return {
    id,
    name: ov.name || (ov.source === 'snippet' ? 'Imported Snippet' : 'Imported Provider'),
    providerKind: ov.providerKind ?? inferClaudeProviderKind({ baseUrl: ov.baseUrl, category: ov.category, name: ov.name, websiteUrl: ov.websiteUrl }),
    source: ov.source,
    ...pickDefined({ baseUrl: ov.baseUrl, authToken: ov.authToken, apiKey: ov.apiKey, customHeaders: ov.customHeaders, modelSlots, websiteUrl: ov.websiteUrl, category: ov.category }),
    updatedAt: ov.updatedAt,
  };
}

function profileToOverride(profile: ClaudeProviderProfile): ClaudeOverrideConfig {
  return {
    source: profile.source === 'snippet' ? 'snippet' : 'local-provider',
    providerId: profile.id,
    name: profile.name,
    providerKind: profile.providerKind,
    ...pickDefined({
      baseUrl: profile.baseUrl, authToken: profile.authToken, apiKey: profile.apiKey,
      model: profile.modelSlots?.defaultModel, customHeaders: profile.customHeaders,
      modelSlots: profile.modelSlots, websiteUrl: profile.websiteUrl, category: profile.category,
    }),
    updatedAt: profile.updatedAt,
  };
}

function emitSlotEnv(env: Record<string, string>, slots: ClaudeModelSlotMap | undefined, fallbackModel?: string): void {
  const defaultModel = slots?.defaultModel ?? fallbackModel;
  if (defaultModel) env.ANTHROPIC_MODEL = defaultModel;
  if (!slots) return;
  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['ANTHROPIC_DEFAULT_FABLE_MODEL', slots.fableModel], ['ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', slots.fableName],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', slots.opusModel], ['ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', slots.opusName],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', slots.sonnetModel], ['ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', slots.sonnetName],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', slots.haikuModel], ['ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', slots.haikuName],
    ['CLAUDE_CODE_SUBAGENT_MODEL', slots.subagentModel], ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', slots.maxContextTokens],
  ];
  for (const [key, val] of pairs) if (typeof val === 'string' && val.trim()) env[key] = val.trim();
}

function parseClaudeProvidersArray(raw: unknown): ClaudeProviderProfile[] {
  if (!Array.isArray(raw)) return [];
  return (raw as ClaudeProviderProfile[]).filter((p) => Boolean(p && typeof p.id === 'string' && typeof p.name === 'string'));
}

function resolveActiveClaudeId(rawId: unknown, providers: readonly ClaudeProviderProfile[]): string | null {
  return typeof rawId === 'string' && providers.some((p) => p.id === rawId) ? rawId : null;
}

function parseClaudeStoreSection(raw: Record<string, unknown>): Pick<PersistedEngineConfig, 'claudeOverride' | 'claudeProviders' | 'activeClaudeProviderId'> {
  const rawOv = raw.claudeOverride && typeof raw.claudeOverride === 'object' && !Array.isArray(raw.claudeOverride)
    ? (raw.claudeOverride as ClaudeOverrideConfig) : null;
  let claudeProviders = parseClaudeProvidersArray(raw.claudeProviders);
  let activeId = resolveActiveClaudeId(raw.activeClaudeProviderId, claudeProviders);
  if (claudeProviders.length === 0 && rawOv) {
    const migrated = overrideToProfile(rawOv);
    claudeProviders = [migrated];
    activeId = migrated.id;
  }
  const activeProfile = activeId ? claudeProviders.find((p) => p.id === activeId) ?? null : null;
  return { claudeOverride: activeProfile ? profileToOverride(activeProfile) : rawOv, claudeProviders, activeClaudeProviderId: activeId };
}

function nonEmptyStr(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function strOrDefault(val: unknown, fallback: string): string {
  return typeof val === 'string' ? val : fallback;
}

function asAgyProviderRecord(item: unknown): Record<string, unknown> | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;
  return typeof obj.id === 'string' && typeof obj.name === 'string' && typeof obj.apiKey === 'string' ? obj : null;
}

function parseOneAgyApiProvider(item: unknown): AgyApiProviderStoredProfile | null {
  const obj = asAgyProviderRecord(item);
  if (!obj) return null;
  const baseUrl = nonEmptyStr(obj.baseUrl);
  const epoch = new Date(0).toISOString();
  return {
    id: obj.id as string,
    name: obj.name as string,
    ...(baseUrl ? { baseUrl } : {}),
    apiKey: obj.apiKey as string,
    models: Array.isArray(obj.models) ? (obj.models as AgyApiProviderStoredProfile['models']) : [],
    enabled: obj.enabled !== false,
    createdAt: strOrDefault(obj.createdAt, epoch),
    updatedAt: strOrDefault(obj.updatedAt, epoch),
  };
}

function parseAgyApiProvidersArray(raw: unknown): AgyApiProviderStoredProfile[] {
  if (!Array.isArray(raw)) return [];
  const out: AgyApiProviderStoredProfile[] = [];
  for (const item of raw) {
    const parsed = parseOneAgyApiProvider(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseRawConfig(raw: Record<string, unknown>): PersistedEngineConfig {
  const agyAccounts = sanitizeAgyAccounts(raw.agyAccounts);
  const activeAgyAccountId = typeof raw.activeAgyAccountId === 'string' && agyAccounts.some((a) => a.id === raw.activeAgyAccountId)
    ? raw.activeAgyAccountId : null;
  return {
    agyCustomPath: nonEmptyStr(raw.agyCustomPath),
    claudeCustomPath: nonEmptyStr(raw.claudeCustomPath),
    agyUseImportedTokenFile: raw.agyUseImportedTokenFile === true,
    agyDisabledModelIds: normalizeDisabledModelIds(raw.agyDisabledModelIds),
    agyAccounts,
    agyPoolStrategy: normalizeAgyPoolStrategy(raw.agyPoolStrategy),
    activeAgyAccountId,
    agyApiProviders: parseAgyApiProvidersArray(raw.agyApiProviders),
    ...parseClaudeStoreSection(raw),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

function buildClaudeEnvMap(src: ClaudeProviderProfile | ClaudeOverrideConfig): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (src.baseUrl) env.ANTHROPIC_BASE_URL = src.baseUrl;
  if (src.authToken) env.ANTHROPIC_AUTH_TOKEN = src.authToken;
  if (src.apiKey) env.ANTHROPIC_API_KEY = src.apiKey;
  emitSlotEnv(env, src.modelSlots, 'model' in src ? src.model : src.modelSlots?.defaultModel);
  const headersEnv = formatCustomHeadersEnv(src.customHeaders);
  if (headersEnv) env.ANTHROPIC_CUSTOM_HEADERS = headersEnv;
  return Object.keys(env).length > 0 ? env : undefined;
}

export class EngineConfigStore {
  readonly #filePath: string;

  constructor(stateDir: string) {
    this.#filePath = path.join(path.resolve(stateDir), 'engines.json');
  }

  get filePath(): string { return this.#filePath; }

  getConfig(): PersistedEngineConfig {
    if (!fs.existsSync(this.#filePath)) return emptyConfig();
    try { return parseRawConfig(JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as Record<string, unknown>); }
    catch { return emptyConfig(); }
  }

  updatePaths(input: UpdateEnginePathsInput): PersistedEngineConfig {
    const current = this.getConfig();
    const nextAgy = normalizeCustomPath(input.agyCustomPath);
    const nextClaude = normalizeCustomPath(input.claudeCustomPath);
    return this.save({
      ...current,
      agyCustomPath: nextAgy !== undefined ? nextAgy : current.agyCustomPath,
      claudeCustomPath: nextClaude !== undefined ? nextClaude : current.claudeCustomPath,
      updatedAt: new Date().toISOString(),
    });
  }

  setAgyUseImportedTokenFile(enabled: boolean): PersistedEngineConfig {
    return this.save({ ...this.getConfig(), agyUseImportedTokenFile: enabled, updatedAt: new Date().toISOString() });
  }

  setAgyDisabledModelIds(disabledModelIds: readonly string[]): PersistedEngineConfig {
    return this.save({ ...this.getConfig(), agyDisabledModelIds: normalizeDisabledModelIds(disabledModelIds), updatedAt: new Date().toISOString() });
  }

  toggleAgyModel(modelId: string, enabled: boolean): PersistedEngineConfig {
    const current = this.getConfig();
    const trimmed = modelId.trim();
    const next = new Set(current.agyDisabledModelIds);
    if (enabled) next.delete(trimmed);
    else if (trimmed) next.add(trimmed);
    return this.save({ ...current, agyDisabledModelIds: [...next], updatedAt: new Date().toISOString() });
  }

  listAgyAccounts(): AgyAccountMetadataRecord[] { return [...this.getConfig().agyAccounts]; }
  getAgyAccount(id: string): AgyAccountMetadataRecord | null { return this.getConfig().agyAccounts.find((a) => a.id === id) ?? null; }
  findAgyAccountByFingerprint(fingerprint: string): AgyAccountMetadataRecord | null { return this.getConfig().agyAccounts.find((a) => a.fingerprint === fingerprint) ?? null; }

  upsertAgyAccount(record: AgyAccountMetadataRecord, options?: { setDefault?: boolean }): PersistedEngineConfig {
    const current = this.getConfig();
    const clean = sanitizeAgyAccountMetadata(record);
    if (!clean) throw new Error('Invalid Antigravity account metadata record.');
    const idx = current.agyAccounts.findIndex((a) => a.id === clean.id);
    const nextAccounts = idx >= 0 ? current.agyAccounts.map((a, i) => (i === idx ? clean : a)) : [...current.agyAccounts, clean];
    const shouldDefault = options?.setDefault === true || current.activeAgyAccountId === null;
    return this.save({ ...current, agyAccounts: nextAccounts, activeAgyAccountId: shouldDefault ? clean.id : current.activeAgyAccountId, updatedAt: new Date().toISOString() });
  }

  updateAgyAccount(
    id: string,
    patch: Partial<Omit<AgyAccountMetadataRecord, 'id' | 'fingerprint' | 'createdAt'>> & { setDefault?: boolean },
  ): AgyAccountMetadataRecord | null {
    const current = this.getConfig();
    const existing = current.agyAccounts.find((a) => a.id === id);
    if (!existing) return null;
    const { setDefault, ...fields } = patch;
    const merged = sanitizeAgyAccountMetadata({ ...existing, ...fields, id: existing.id, fingerprint: existing.fingerprint, createdAt: existing.createdAt, updatedAt: new Date().toISOString() });
    if (!merged) return null;
    this.save({
      ...current,
      agyAccounts: current.agyAccounts.map((a) => (a.id === id ? merged : a)),
      activeAgyAccountId: setDefault === true ? id : current.activeAgyAccountId,
      updatedAt: new Date().toISOString(),
    });
    return merged;
  }

  deleteAgyAccount(id: string): boolean {
    const current = this.getConfig();
    if (!current.agyAccounts.some((a) => a.id === id)) return false;
    const nextAccounts = current.agyAccounts.filter((a) => a.id !== id);
    const nextDefault = current.activeAgyAccountId === id ? (nextAccounts[0]?.id ?? null) : current.activeAgyAccountId;
    this.save({ ...current, agyAccounts: nextAccounts, activeAgyAccountId: nextDefault, updatedAt: new Date().toISOString() });
    return true;
  }

  getAgyPoolStrategy(): AgyPoolStrategy { return this.getConfig().agyPoolStrategy; }
  setAgyPoolStrategy(strategy: AgyPoolStrategy): PersistedEngineConfig {
    return this.save({ ...this.getConfig(), agyPoolStrategy: normalizeAgyPoolStrategy(strategy), updatedAt: new Date().toISOString() });
  }

  getDefaultAgyAccountId(): string | null { return this.getConfig().activeAgyAccountId; }
  setDefaultAgyAccountId(id: string | null): PersistedEngineConfig {
    const current = this.getConfig();
    if (id !== null && !current.agyAccounts.some((a) => a.id === id)) throw new Error(`Antigravity account not found: ${id}`);
    return this.save({ ...current, activeAgyAccountId: id, updatedAt: new Date().toISOString() });
  }

  reorderAgyAccounts(orderedIds: readonly string[]): PersistedEngineConfig {
    const current = this.getConfig();
    const byId = new Map(current.agyAccounts.map((a) => [a.id, a]));
    const nextAccounts: AgyAccountMetadataRecord[] = [];
    const seen = new Set<string>();
    for (const rawId of orderedIds) {
      const id = rawId.trim();
      const item = byId.get(id);
      if (!item || seen.has(id)) continue;
      seen.add(id);
      nextAccounts.push(item);
    }
    for (const acc of current.agyAccounts) {
      if (!seen.has(acc.id)) nextAccounts.push(acc);
    }
    return this.save({ ...current, agyAccounts: nextAccounts, updatedAt: new Date().toISOString() });
  }

  listAgyApiProviders(): AgyApiProviderStoredProfile[] {
    return [...(this.getConfig().agyApiProviders ?? [])];
  }

  getAgyApiProvider(id: string): AgyApiProviderStoredProfile | undefined {
    return (this.getConfig().agyApiProviders ?? []).find((p) => p.id === id);
  }

  upsertAgyApiProvider(profile: AgyApiProviderStoredProfile): PersistedEngineConfig {
    const current = this.getConfig();
    const list = current.agyApiProviders ?? [];
    const idx = list.findIndex((p) => p.id === profile.id);
    const next = idx >= 0 ? list.map((p, i) => (i === idx ? profile : p)) : [...list, profile];
    return this.save({ ...current, agyApiProviders: next, updatedAt: new Date().toISOString() });
  }

  deleteAgyApiProvider(id: string): boolean {
    const current = this.getConfig();
    const list = current.agyApiProviders ?? [];
    if (!list.some((p) => p.id === id)) return false;
    const next = list.filter((p) => p.id !== id);
    this.save({ ...current, agyApiProviders: next, updatedAt: new Date().toISOString() });
    return true;
  }

  setClaudeOverride(override: ClaudeOverrideConfig | null): PersistedEngineConfig {
    const current = this.getConfig();
    if (!override) return this.save({ ...current, claudeOverride: null, activeClaudeProviderId: null, updatedAt: new Date().toISOString() });
    const profile = overrideToProfile(override);
    const idx = current.claudeProviders.findIndex((p) => p.id === profile.id);
    const nextProviders = idx >= 0 ? current.claudeProviders.map((p, i) => (i === idx ? profile : p)) : [...current.claudeProviders, profile];
    return this.save({ ...current, claudeOverride: override, claudeProviders: nextProviders, activeClaudeProviderId: profile.id, updatedAt: new Date().toISOString() });
  }

  getActiveClaudeProvider(): ClaudeProviderProfile | null {
    const cfg = this.getConfig();
    return cfg.activeClaudeProviderId ? cfg.claudeProviders.find((p) => p.id === cfg.activeClaudeProviderId) ?? null : null;
  }

  upsertClaudeProvider(profile: ClaudeProviderProfile, options?: { activate?: boolean }): PersistedEngineConfig {
    const current = this.getConfig();
    const idx = current.claudeProviders.findIndex((p) => p.id === profile.id);
    const nextProviders = idx >= 0 ? current.claudeProviders.map((p, i) => (i === idx ? profile : p)) : [...current.claudeProviders, profile];
    const shouldActivate = options?.activate === true || current.activeClaudeProviderId === profile.id;
    const nextActiveId = shouldActivate ? profile.id : current.activeClaudeProviderId;
    const activeProfile = nextActiveId ? nextProviders.find((p) => p.id === nextActiveId) ?? null : null;
    return this.save({
      ...current, claudeProviders: nextProviders, activeClaudeProviderId: nextActiveId,
      claudeOverride: activeProfile ? profileToOverride(activeProfile) : null, updatedAt: new Date().toISOString(),
    });
  }

  activateClaudeProvider(providerId: string | null): PersistedEngineConfig {
    const current = this.getConfig();
    if (providerId === null) return this.save({ ...current, activeClaudeProviderId: null, claudeOverride: null, updatedAt: new Date().toISOString() });
    const target = current.claudeProviders.find((p) => p.id === providerId);
    if (!target) throw new Error(`Claude provider not found: ${providerId}`);
    return this.save({ ...current, activeClaudeProviderId: target.id, claudeOverride: profileToOverride(target), updatedAt: new Date().toISOString() });
  }

  deleteClaudeProvider(providerId: string): PersistedEngineConfig {
    const current = this.getConfig();
    const nextProviders = current.claudeProviders.filter((p) => p.id !== providerId);
    const wasActive = current.activeClaudeProviderId === providerId;
    return this.save({
      ...current, claudeProviders: nextProviders, activeClaudeProviderId: wasActive ? null : current.activeClaudeProviderId,
      claudeOverride: wasActive ? null : current.claudeOverride, updatedAt: new Date().toISOString(),
    });
  }

  getBinaryPathOverride(harness: HarnessId): string | undefined {
    const cfg = this.getConfig();
    return (harness === 'agy' ? cfg.agyCustomPath : cfg.claudeCustomPath) ?? undefined;
  }

  buildEngineExtraEnv(harness: HarnessId): Record<string, string> | undefined {
    const cfg = this.getConfig();
    if (harness === 'agy') {
      const isolated = resolveIsolatedAgyAuthPaths(path.dirname(this.#filePath));
      ensureIsolatedAgyDirs(isolated);
      return buildIsolatedAgyExtraEnv(isolated);
    }
    const src = this.getActiveClaudeProvider() ?? cfg.claudeOverride;
    return src ? buildClaudeEnvMap(src) : undefined;
  }

  private save(config: PersistedEngineConfig): PersistedEngineConfig {
    const sanitized: PersistedEngineConfig = {
      ...config, agyAccounts: sanitizeAgyAccounts(config.agyAccounts), agyPoolStrategy: normalizeAgyPoolStrategy(config.agyPoolStrategy),
    };
    fs.mkdirSync(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.#filePath);
    return sanitized;
  }
}
