/**
 * Purpose: Atomic 0o600 persistence store for per-engine binary overrides, auth mode, and Claude endpoint overrides.
 * Context: Persists <stateDir>/engines.json so custom binary paths, AGY file-token flag, and Claude env overrides survive restarts.
 * Exports/Usage: Export EngineConfigStore, PersistedEngineConfig, and ClaudeOverrideConfig from './engine-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  ClaudeModelSlotMap,
  ClaudeProviderKind,
  ClaudeProviderProfile,
  UpdateEnginePathsInput,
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
  readonly claudeOverride: ClaudeOverrideConfig | null;
  readonly claudeProviders: readonly ClaudeProviderProfile[];
  readonly activeClaudeProviderId: string | null;
  readonly updatedAt: string;
}

function emptyConfig(): PersistedEngineConfig {
  return {
    agyCustomPath: null,
    claudeCustomPath: null,
    agyUseImportedTokenFile: false,
    agyDisabledModelIds: [],
    claudeOverride: null,
    claudeProviders: [],
    activeClaudeProviderId: null,
    updatedAt: new Date(0).toISOString(),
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
  if (entries.length === 0) return undefined;
  return entries.map(([k, v]) => `${k}: ${v}`).join('\n');
}

function overrideToProfile(ov: ClaudeOverrideConfig): ClaudeProviderProfile {
  const id = ov.providerId || (ov.source === 'snippet' ? 'imported:snippet' : 'imported:local-provider');
  const modelSlots: ClaudeModelSlotMap | undefined =
    ov.modelSlots ?? (ov.model ? { defaultModel: ov.model } : undefined);
  return {
    id,
    name: ov.name || (ov.source === 'snippet' ? 'Imported Snippet' : 'Imported Provider'),
    providerKind: ov.providerKind ?? inferClaudeProviderKind({ baseUrl: ov.baseUrl, category: ov.category, name: ov.name, websiteUrl: ov.websiteUrl }),
    source: ov.source,
    ...(ov.baseUrl ? { baseUrl: ov.baseUrl } : {}),
    ...(ov.authToken ? { authToken: ov.authToken } : {}),
    ...(ov.apiKey ? { apiKey: ov.apiKey } : {}),
    ...(ov.customHeaders ? { customHeaders: ov.customHeaders } : {}),
    ...(modelSlots ? { modelSlots } : {}),
    ...(ov.websiteUrl ? { websiteUrl: ov.websiteUrl } : {}),
    ...(ov.category ? { category: ov.category } : {}),
    updatedAt: ov.updatedAt,
  };
}

function profileToOverride(profile: ClaudeProviderProfile): ClaudeOverrideConfig {
  const defaultModel = profile.modelSlots?.defaultModel;
  return {
    source: profile.source === 'snippet' ? 'snippet' : 'local-provider',
    providerId: profile.id,
    name: profile.name,
    ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
    ...(profile.authToken ? { authToken: profile.authToken } : {}),
    ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(profile.customHeaders ? { customHeaders: profile.customHeaders } : {}),
    providerKind: profile.providerKind,
    ...(profile.modelSlots ? { modelSlots: profile.modelSlots } : {}),
    ...(profile.websiteUrl ? { websiteUrl: profile.websiteUrl } : {}),
    ...(profile.category ? { category: profile.category } : {}),
    updatedAt: profile.updatedAt,
  };
}

function emitSlotEnv(env: Record<string, string>, slots: ClaudeModelSlotMap | undefined, fallbackModel?: string): void {
  const defaultModel = slots?.defaultModel ?? fallbackModel;
  if (defaultModel) env.ANTHROPIC_MODEL = defaultModel;
  if (!slots) return;
  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['ANTHROPIC_DEFAULT_FABLE_MODEL', slots.fableModel],
    ['ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', slots.fableName],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', slots.opusModel],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', slots.opusName],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', slots.sonnetModel],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', slots.sonnetName],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', slots.haikuModel],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', slots.haikuName],
    ['CLAUDE_CODE_SUBAGENT_MODEL', slots.subagentModel],
    ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', slots.maxContextTokens],
  ];
  for (const [key, val] of pairs) {
    if (typeof val === 'string' && val.trim().length > 0) env[key] = val.trim();
  }
}

export class EngineConfigStore {
  readonly #filePath: string;

  constructor(stateDir: string) {
    this.#filePath = path.join(path.resolve(stateDir), 'engines.json');
  }

  get filePath(): string {
    return this.#filePath;
  }

  getConfig(): PersistedEngineConfig {
    if (!fs.existsSync(this.#filePath)) return emptyConfig();
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as Record<string, unknown>;
      const rawOverride =
        raw.claudeOverride && typeof raw.claudeOverride === 'object' && !Array.isArray(raw.claudeOverride)
          ? (raw.claudeOverride as ClaudeOverrideConfig)
          : null;
      let claudeProviders = Array.isArray(raw.claudeProviders)
        ? (raw.claudeProviders as ClaudeProviderProfile[]).filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
        : [];
      let activeClaudeProviderId =
        typeof raw.activeClaudeProviderId === 'string' && claudeProviders.some((p) => p.id === raw.activeClaudeProviderId)
          ? raw.activeClaudeProviderId
          : null;
      if (claudeProviders.length === 0 && rawOverride) {
        const migrated = overrideToProfile(rawOverride);
        claudeProviders = [migrated];
        activeClaudeProviderId = migrated.id;
      }
      const activeProfile = activeClaudeProviderId
        ? claudeProviders.find((p) => p.id === activeClaudeProviderId) ?? null
        : null;
      return {
        agyCustomPath: typeof raw.agyCustomPath === 'string' && raw.agyCustomPath.trim() ? raw.agyCustomPath.trim() : null,
        claudeCustomPath:
          typeof raw.claudeCustomPath === 'string' && raw.claudeCustomPath.trim() ? raw.claudeCustomPath.trim() : null,
        agyUseImportedTokenFile: raw.agyUseImportedTokenFile === true,
        agyDisabledModelIds: normalizeDisabledModelIds(raw.agyDisabledModelIds),
        claudeOverride: activeProfile ? profileToOverride(activeProfile) : rawOverride,
        claudeProviders,
        activeClaudeProviderId,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      };
    } catch {
      return emptyConfig();
    }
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
    const current = this.getConfig();
    return this.save({ ...current, agyUseImportedTokenFile: enabled, updatedAt: new Date().toISOString() });
  }

  setAgyDisabledModelIds(disabledModelIds: readonly string[]): PersistedEngineConfig {
    const current = this.getConfig();
    return this.save({
      ...current,
      agyDisabledModelIds: normalizeDisabledModelIds(disabledModelIds),
      updatedAt: new Date().toISOString(),
    });
  }

  toggleAgyModel(modelId: string, enabled: boolean): PersistedEngineConfig {
    const current = this.getConfig();
    const trimmed = modelId.trim();
    const next = new Set(current.agyDisabledModelIds);
    if (enabled) next.delete(trimmed);
    else if (trimmed) next.add(trimmed);
    return this.save({
      ...current,
      agyDisabledModelIds: [...next],
      updatedAt: new Date().toISOString(),
    });
  }

  setClaudeOverride(override: ClaudeOverrideConfig | null): PersistedEngineConfig {
    const current = this.getConfig();
    if (!override) {
      return this.save({
        ...current,
        claudeOverride: null,
        activeClaudeProviderId: null,
        updatedAt: new Date().toISOString(),
      });
    }
    const profile = overrideToProfile(override);
    const idx = current.claudeProviders.findIndex((p) => p.id === profile.id);
    const nextProviders =
      idx >= 0
        ? current.claudeProviders.map((p, i) => (i === idx ? profile : p))
        : [...current.claudeProviders, profile];
    return this.save({
      ...current,
      claudeOverride: override,
      claudeProviders: nextProviders,
      activeClaudeProviderId: profile.id,
      updatedAt: new Date().toISOString(),
    });
  }

  getActiveClaudeProvider(): ClaudeProviderProfile | null {
    const cfg = this.getConfig();
    if (!cfg.activeClaudeProviderId) return null;
    return cfg.claudeProviders.find((p) => p.id === cfg.activeClaudeProviderId) ?? null;
  }

  upsertClaudeProvider(profile: ClaudeProviderProfile, options?: { activate?: boolean }): PersistedEngineConfig {
    const current = this.getConfig();
    const idx = current.claudeProviders.findIndex((p) => p.id === profile.id);
    const nextProviders =
      idx >= 0
        ? current.claudeProviders.map((p, i) => (i === idx ? profile : p))
        : [...current.claudeProviders, profile];
    const shouldActivate = options?.activate === true || current.activeClaudeProviderId === profile.id;
    const nextActiveId = shouldActivate ? profile.id : current.activeClaudeProviderId;
    const activeProfile = nextActiveId ? nextProviders.find((p) => p.id === nextActiveId) ?? null : null;
    return this.save({
      ...current,
      claudeProviders: nextProviders,
      activeClaudeProviderId: nextActiveId,
      claudeOverride: activeProfile ? profileToOverride(activeProfile) : null,
      updatedAt: new Date().toISOString(),
    });
  }

  activateClaudeProvider(providerId: string | null): PersistedEngineConfig {
    const current = this.getConfig();
    if (providerId === null) {
      return this.save({
        ...current,
        activeClaudeProviderId: null,
        claudeOverride: null,
        updatedAt: new Date().toISOString(),
      });
    }
    const target = current.claudeProviders.find((p) => p.id === providerId);
    if (!target) throw new Error(`Claude provider not found: ${providerId}`);
    return this.save({
      ...current,
      activeClaudeProviderId: target.id,
      claudeOverride: profileToOverride(target),
      updatedAt: new Date().toISOString(),
    });
  }

  deleteClaudeProvider(providerId: string): PersistedEngineConfig {
    const current = this.getConfig();
    const nextProviders = current.claudeProviders.filter((p) => p.id !== providerId);
    const wasActive = current.activeClaudeProviderId === providerId;
    return this.save({
      ...current,
      claudeProviders: nextProviders,
      activeClaudeProviderId: wasActive ? null : current.activeClaudeProviderId,
      claudeOverride: wasActive ? null : current.claudeOverride,
      updatedAt: new Date().toISOString(),
    });
  }

  getBinaryPathOverride(harness: HarnessId): string | undefined {
    const cfg = this.getConfig();
    const raw = harness === 'agy' ? cfg.agyCustomPath : cfg.claudeCustomPath;
    return raw ?? undefined;
  }

  buildEngineExtraEnv(harness: HarnessId): Record<string, string> | undefined {
    const cfg = this.getConfig();
    if (harness === 'agy') {
      const isolated = resolveIsolatedAgyAuthPaths(path.dirname(this.#filePath));
      ensureIsolatedAgyDirs(isolated);
      return buildIsolatedAgyExtraEnv(isolated);
    }
    const active = this.getActiveClaudeProvider();
    const ov = cfg.claudeOverride;
    if (!active && !ov) return undefined;
    const baseUrl = active ? active.baseUrl : ov?.baseUrl;
    const authToken = active ? active.authToken : ov?.authToken;
    const apiKey = active ? active.apiKey : ov?.apiKey;
    const customHeaders = active ? active.customHeaders : ov?.customHeaders;
    const modelSlots = active ? active.modelSlots : ov?.modelSlots;
    const env: Record<string, string> = {};
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    if (authToken) env.ANTHROPIC_AUTH_TOKEN = authToken;
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
    emitSlotEnv(env, modelSlots, active ? active.modelSlots?.defaultModel : ov?.model);
    const headersEnv = formatCustomHeadersEnv(customHeaders);
    if (headersEnv) env.ANTHROPIC_CUSTOM_HEADERS = headersEnv;
    return Object.keys(env).length > 0 ? env : undefined;
  }

  private save(config: PersistedEngineConfig): PersistedEngineConfig {
    const dir = path.dirname(this.#filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.#filePath);
    return config;
  }
}
