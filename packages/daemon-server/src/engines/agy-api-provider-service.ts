/**
 * Purpose: Antigravity Gemini API custom provider CRUD, secret redaction, native /v1beta/models discovery, and direct env builder.
 * Context: Enables native Gemini API reverse-proxy/custom-key routing for AGY without local protocol translation or OAuth --gemini-dir.
 * Exports/Usage: Export AgyApiProviderService, AgyApiProviderError, redactAgyApiProvider, buildDirectGeminiEnv.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./agy-token-import.ts, and ./engine-store.ts.
 */
import { randomUUID } from 'node:crypto';
import type {
  AgyApiFetchModelsRequest,
  AgyApiFetchModelsResponse,
  AgyApiProviderMutationResult,
  AgyApiProviderProfile,
  AgyApiProviderStoredProfile,
  AgyApiProviderUpsertRequest,
  ClaudeProviderModelItem,
  ModelsCatalogResponse,
} from '../contracts.ts';
import { maskSecretToken } from './agy-token-import.ts';
import type { EngineConfigStore } from './engine-store.ts';
import { resolveModelDisplayInfo } from './model-display-name.ts';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
const FETCH_MODELS_TIMEOUT_MS = 8_000;

export class AgyApiProviderError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AgyApiProviderError';
    this.status = status;
    this.code = code;
  }
}

export function redactAgyApiProvider(stored: AgyApiProviderStoredProfile): AgyApiProviderProfile {
  const hasApiKey = Boolean(stored.apiKey.trim());
  return {
    id: stored.id,
    name: stored.name,
    ...(stored.baseUrl ? { baseUrl: stored.baseUrl } : {}),
    ...(hasApiKey ? { maskedApiKey: maskSecretToken(stored.apiKey) } : {}),
    hasApiKey,
    models: stored.models.map((m) => ({ ...m })),
    enabled: stored.enabled,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

export function buildDirectGeminiEnv(profile: AgyApiProviderStoredProfile): Record<string, string> {
  const baseUrl = profile.baseUrl?.trim();
  return {
    GEMINI_API_KEY: profile.apiKey,
    ...(baseUrl ? { GOOGLE_GEMINI_BASE_URL: baseUrl } : {}),
  };
}

function normalizeGeminiBaseUrl(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  let value = raw.trim().replace(/\/+$/, '');
  if (!value) return undefined;
  if (!value.includes('://')) value = `https://${value}`;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AgyApiProviderError(400, 'AGY_API_PROVIDER_INVALID', `Invalid Gemini baseUrl: "${raw}".`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new AgyApiProviderError(400, 'AGY_API_PROVIDER_INVALID', `Unsupported protocol or host in baseUrl: "${raw}".`);
  }
  return value.replace(/\/+$/, '');
}

function buildGeminiModelsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.endsWith('/v1beta') ? `${clean}/models` : `${clean}/v1beta/models`;
}

function sanitizeProviderModels(models: readonly ClaudeProviderModelItem[] | undefined): ClaudeProviderModelItem[] {
  if (!models) return [];
  const seen = new Set<string>();
  const out: ClaudeProviderModelItem[] = [];
  for (const item of models) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = item.displayName?.trim();
    out.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(item.nameExplicit === true ? { nameExplicit: true } : {}),
      enabled: Boolean(item.enabled),
      ...(item.source ? { source: item.source } : {}),
    });
  }
  return out;
}

function extractRawModelsArray(payload: unknown): unknown[] {
  if (!payload || typeof payload !== 'object') return [];
  const models = (payload as { models?: unknown }).models;
  return Array.isArray(models) ? models : [];
}

function parseGeminiModelItem(raw: unknown): ClaudeProviderModelItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown };
  if (Array.isArray(obj.supportedGenerationMethods) && !obj.supportedGenerationMethods.includes('generateContent')) {
    return null;
  }
  const rawName = typeof obj.name === 'string' ? obj.name.trim() : '';
  const id = rawName.replace(/^models\//, '').trim();
  if (!id) return null;
  const rawDisplay = typeof obj.displayName === 'string' ? obj.displayName.trim() : '';
  const displayName = resolveModelDisplayInfo({ id, displayName: rawDisplay || undefined }).displayName;
  return { id, displayName, enabled: true, source: 'discovered' };
}

function parseGeminiModelsPayload(payload: unknown): ClaudeProviderModelItem[] {
  const seen = new Set<string>();
  const items: ClaudeProviderModelItem[] = [];
  for (const raw of extractRawModelsArray(payload)) {
    const item = parseGeminiModelItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return items;
}

function resolveUpsertApiKey(input: AgyApiProviderUpsertRequest, existing?: AgyApiProviderStoredProfile): string {
  const incomingKey = input.apiKey?.trim();
  const apiKey = incomingKey || existing?.apiKey.trim() || '';
  if (!apiKey) {
    throw new AgyApiProviderError(400, 'AGY_API_PROVIDER_INVALID', 'apiKey is required when creating an Antigravity API provider.');
  }
  return apiKey;
}

function buildStoredProviderProfile(
  input: AgyApiProviderUpsertRequest,
  existing: AgyApiProviderStoredProfile | undefined,
  apiKey: string,
): AgyApiProviderStoredProfile {
  const baseUrl = input.baseUrl === undefined ? existing?.baseUrl : normalizeGeminiBaseUrl(input.baseUrl);
  const now = new Date().toISOString();
  const id = input.id?.trim() || existing?.id || buildProviderId(input.name);
  const models = input.models !== undefined ? sanitizeProviderModels(input.models) : [...(existing?.models ?? [])];
  return {
    id,
    name: input.name.trim(),
    ...(baseUrl ? { baseUrl } : {}),
    apiKey,
    models,
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function assertOkGeminiResponse(res: Response, endpointUrl: string): void {
  if (res.ok) return;
  const status = res.status >= 400 && res.status < 500 ? 400 : 502;
  throw new AgyApiProviderError(
    status,
    'AGY_MODELS_FETCH_FAILED',
    `Gemini model discovery failed with HTTP ${res.status} from ${endpointUrl}.`,
  );
}

function buildProviderId(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider';
  return `agy-api:${slug}-${randomUUID().slice(0, 8)}`;
}

export class AgyApiProviderService {
  readonly #store: EngineConfigStore;
  readonly #fetchFn?: typeof fetch;

  constructor(options: { store: EngineConfigStore; fetchFn?: typeof fetch }) {
    this.#store = options.store;
    this.#fetchFn = options.fetchFn;
  }

  listProviders(): AgyApiProviderProfile[] {
    return this.#store.listAgyApiProviders().map(redactAgyApiProvider);
  }

  getStoredProvider(id: string): AgyApiProviderStoredProfile | undefined {
    return this.#store.getAgyApiProvider(id);
  }

  resolveDirectEnv(providerId: string): Record<string, string> | undefined {
    const profile = this.#store.getAgyApiProvider(providerId);
    if (!profile || !profile.enabled || !profile.apiKey.trim()) return undefined;
    return buildDirectGeminiEnv(profile);
  }

  upsertProvider(input: AgyApiProviderUpsertRequest): AgyApiProviderProfile {
    const trimmedId = input.id?.trim();
    const existing = trimmedId ? this.#store.getAgyApiProvider(trimmedId) : undefined;
    const apiKey = resolveUpsertApiKey(input, existing);
    const stored = buildStoredProviderProfile(input, existing, apiKey);
    this.#store.upsertAgyApiProvider(stored);
    return redactAgyApiProvider(stored);
  }

  toggleProviderEnabled(id: string, enabled: boolean): AgyApiProviderProfile {
    const existing = this.#store.getAgyApiProvider(id);
    if (!existing) {
      throw new AgyApiProviderError(404, 'NOT_FOUND', `Antigravity API provider not found: ${id}`);
    }
    const updated: AgyApiProviderStoredProfile = {
      ...existing,
      enabled: Boolean(enabled),
      updatedAt: new Date().toISOString(),
    };
    this.#store.upsertAgyApiProvider(updated);
    return redactAgyApiProvider(updated);
  }

  deleteProvider(id: string): AgyApiProviderProfile[] {
    if (!this.#store.deleteAgyApiProvider(id)) {
      throw new AgyApiProviderError(404, 'NOT_FOUND', `Antigravity API provider not found: ${id}`);
    }
    return this.listProviders();
  }

  async upsertWithCatalog(
    input: AgyApiProviderUpsertRequest,
    refreshCatalog: () => Promise<ModelsCatalogResponse>,
  ): Promise<AgyApiProviderMutationResult> {
    const provider = this.upsertProvider(input);
    const catalog = await refreshCatalog();
    return { provider, providers: this.listProviders(), catalog };
  }

  async toggleWithCatalog(
    id: string,
    enabled: boolean,
    refreshCatalog: () => Promise<ModelsCatalogResponse>,
  ): Promise<AgyApiProviderMutationResult> {
    const provider = this.toggleProviderEnabled(id, enabled);
    const catalog = await refreshCatalog();
    return { provider, providers: this.listProviders(), catalog };
  }

  async deleteWithCatalog(
    id: string,
    refreshCatalog: () => Promise<ModelsCatalogResponse>,
  ): Promise<AgyApiProviderMutationResult> {
    const providers = this.deleteProvider(id);
    const catalog = await refreshCatalog();
    return { providers, catalog };
  }

  private resolveFetchTarget(input: AgyApiFetchModelsRequest): { apiKey: string; endpointUrl: string } {
    const stored = input.providerId ? this.#store.getAgyApiProvider(input.providerId) : undefined;
    if (input.providerId && !stored && !input.apiKey?.trim()) {
      throw new AgyApiProviderError(404, 'NOT_FOUND', `Antigravity API provider not found: ${input.providerId}`);
    }
    const apiKey = input.apiKey?.trim() || stored?.apiKey.trim() || '';
    if (!apiKey) {
      throw new AgyApiProviderError(400, 'AGY_API_PROVIDER_INVALID', 'apiKey is required to fetch Gemini models.');
    }
    const baseUrl = normalizeGeminiBaseUrl(input.baseUrl) ?? stored?.baseUrl ?? DEFAULT_GEMINI_BASE_URL;
    return { apiKey, endpointUrl: buildGeminiModelsUrl(baseUrl) };
  }

  async fetchModels(input: AgyApiFetchModelsRequest, fetchFnOverride?: typeof fetch): Promise<AgyApiFetchModelsResponse> {
    const { apiKey, endpointUrl } = this.resolveFetchTarget(input);
    const doFetch = fetchFnOverride ?? this.#fetchFn ?? fetch;
    const res = await doFetch(endpointUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(FETCH_MODELS_TIMEOUT_MS),
    });
    assertOkGeminiResponse(res, endpointUrl);
    const models = parseGeminiModelsPayload((await res.json()) as unknown);
    return { models, source: 'remote', fetchedAt: new Date().toISOString() };
  }
}
