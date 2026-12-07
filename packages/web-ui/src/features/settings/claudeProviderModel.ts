/**
 * Purpose: Pure DOM-free state, preset, model-slot, and payload helpers for Claude Code provider & model management.
 * Context: Powers ClaudeProviderEditor & ClaudeProviderImportPanel (Cindy ConnectionSettings/ConnectionForm pattern) and unit tests.
 * Exports/Usage: Import presets, draft/profile converters, model list helpers, and snippet-to-draft extractors.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./tokenAutocomplete.ts.
 */
import type {
  ClaudeModelSlots,
  ClaudeProviderKind,
  ClaudeProviderModelEntry,
  ClaudeProviderProfile,
  FetchClaudeProviderModelsInput,
} from '../../types/index.ts';
import { maskSecretValue, stripWrappingQuotes } from './tokenAutocomplete.ts';

export interface ClaudeProviderPresetMeta {
  readonly kind: ClaudeProviderKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly defaultBaseUrl: string;
  readonly placeholderUrl: string;
  readonly hint: string;
}

export const CLAUDE_PROVIDER_PRESETS: readonly ClaudeProviderPresetMeta[] = [
  { kind: 'anthropic-official', label: 'Anthropic 官方', shortLabel: '官方', defaultBaseUrl: 'https://api.anthropic.com', placeholderUrl: 'https://api.anthropic.com', hint: '直连 Anthropic 官方 API，适合官方 API Key 或订阅凭证。' },
  { kind: 'anthropic-compatible', label: 'Anthropic 兼容', shortLabel: '兼容', defaultBaseUrl: '', placeholderUrl: 'https://api.example.com/anthropic', hint: '兼容 Anthropic Messages 协议的第三方网关或模型平台。' },
  { kind: 'new-api', label: 'New-API', shortLabel: 'New-API', defaultBaseUrl: '', placeholderUrl: 'https://new-api.example.com', hint: '支持 /v1/models 自动拉取与多模型路由的 New-API 站点。' },
  { kind: 'sub2api', label: 'Sub2API', shortLabel: 'Sub2API', defaultBaseUrl: '', placeholderUrl: 'https://sub2api.example.com', hint: 'Sub2API 订阅池与中转端点，支持槽位映射与模型开关。' },
  { kind: 'custom', label: 'Claude Code · 自定义', shortLabel: '自定义', defaultBaseUrl: '', placeholderUrl: 'https://api.example.com', hint: '仅支持自定义接入，当前用于 Claude Code。' },
];

export interface ClaudeProviderDraft {
  readonly id: string;
  readonly name: string;
  readonly providerKind: ClaudeProviderKind;
  readonly source: string;
  readonly baseUrl: string;
  readonly authToken: string;
  readonly apiKey: string;
  readonly customHeadersText: string;
  readonly websiteUrl: string;
  readonly defaultModel: string;
  readonly defaultName: string;
  readonly fableModel: string;
  readonly fableName: string;
  readonly opusModel: string;
  readonly opusName: string;
  readonly sonnetModel: string;
  readonly sonnetName: string;
  readonly haikuModel: string;
  readonly haikuName: string;
  readonly subagentModel: string;
  readonly subagentName: string;
  readonly maxContextTokensText: string;
  readonly models: readonly ClaudeProviderModelEntry[];
}

export function getClaudeProviderPreset(kind: ClaudeProviderKind): ClaudeProviderPresetMeta {
  return CLAUDE_PROVIDER_PRESETS.find((p) => p.kind === kind) ?? CLAUDE_PROVIDER_PRESETS[4];
}

export function normalizeClaudeProviderBaseUrl(rawUrl: string): string {
  const clean = stripWrappingQuotes(rawUrl).replace(/\/+$/, '');
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  const isLoopback = /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(clean);
  return `${isLoopback ? 'http' : 'https'}://${clean}`;
}

export function parseCustomHeadersText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = stripWrappingQuotes(trimmed.slice(colon + 1));
    if (key && val) result[key] = val;
  }
  return result;
}

export function formatCustomHeadersText(headers?: Readonly<Record<string, string>>): string {
  if (!headers) return '';
  return Object.entries(headers)
    .filter(([k, v]) => k.trim() && v !== undefined)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

export function createEmptyClaudeProviderDraft(
  kind: ClaudeProviderKind = 'custom',
  id?: string,
): ClaudeProviderDraft {
  const preset = getClaudeProviderPreset(kind);
  return {
    id: id ?? `claude-provider-${Date.now().toString(36)}`,
    name: kind === 'anthropic-official' ? 'Anthropic 官方' : '',
    providerKind: kind,
    source: 'manual',
    baseUrl: preset.defaultBaseUrl,
    authToken: '',
    apiKey: '',
    customHeadersText: '',
    websiteUrl: '',
    defaultModel: '',
    defaultName: '',
    fableModel: '',
    fableName: '',
    opusModel: '',
    opusName: '',
    sonnetModel: '',
    sonnetName: '',
    haikuModel: '',
    haikuName: '',
    subagentModel: '',
    subagentName: '',
    maxContextTokensText: '',
    models: [],
  };
}

function formatMaxContextTokensText(raw: string | number | undefined): string {
  if (raw === undefined || raw === null) return '';
  const str = String(raw).trim();
  if (!str) return '';
  const n = Number(str);
  return Number.isFinite(n) && n > 0 ? String(Math.round(n)) : '';
}

export function profileToClaudeProviderDraft(profile: ClaudeProviderProfile): ClaudeProviderDraft {
  const slots = profile.modelSlots;
  return {
    id: profile.id,
    name: profile.name,
    providerKind: profile.providerKind,
    source: profile.source ?? '',
    baseUrl: profile.baseUrl ?? '',
    authToken: profile.authToken ?? '',
    apiKey: profile.apiKey ?? '',
    customHeadersText: formatCustomHeadersText(profile.customHeaders),
    websiteUrl: profile.websiteUrl ?? '',
    defaultModel: slots?.defaultModel ?? '',
    defaultName: slots?.defaultName ?? '',
    fableModel: slots?.fableModel ?? '',
    fableName: slots?.fableName ?? '',
    opusModel: slots?.opusModel ?? '',
    opusName: slots?.opusName ?? '',
    sonnetModel: slots?.sonnetModel ?? '',
    sonnetName: slots?.sonnetName ?? '',
    haikuModel: slots?.haikuModel ?? '',
    haikuName: slots?.haikuName ?? '',
    subagentModel: slots?.subagentModel ?? '',
    subagentName: slots?.subagentName ?? '',
    maxContextTokensText: formatMaxContextTokensText(slots?.maxContextTokens),
    models: (profile.models ?? []).map((m) => ({ ...m })),
  };
}

function buildModelSlotsPayload(draft: ClaudeProviderDraft): ClaudeModelSlots | undefined {
  const maxCtxRaw = Number(draft.maxContextTokensText.trim());
  const slots: Record<string, string> = {};
  const pairs: ReadonlyArray<readonly [keyof ClaudeModelSlots, string]> = [
    ['defaultModel', draft.defaultModel],
    ['defaultName', draft.defaultName],
    ['fableModel', draft.fableModel],
    ['fableName', draft.fableName],
    ['opusModel', draft.opusModel],
    ['opusName', draft.opusName],
    ['sonnetModel', draft.sonnetModel],
    ['sonnetName', draft.sonnetName],
    ['haikuModel', draft.haikuModel],
    ['haikuName', draft.haikuName],
    ['subagentModel', draft.subagentModel],
    ['subagentName', draft.subagentName],
  ];
  for (const [k, val] of pairs) {
    const clean = val.trim();
    if (clean) slots[k] = clean;
  }
  if (draft.maxContextTokensText.trim() && Number.isFinite(maxCtxRaw) && maxCtxRaw > 0) {
    slots.maxContextTokens = String(Math.round(maxCtxRaw));
  }
  return Object.keys(slots).length > 0 ? (slots as ClaudeModelSlots) : undefined;
}

export function draftToClaudeProviderProfile(draft: ClaudeProviderDraft): ClaudeProviderProfile {
  const baseUrl = normalizeClaudeProviderBaseUrl(draft.baseUrl);
  const authToken = stripWrappingQuotes(draft.authToken);
  const apiKey = stripWrappingQuotes(draft.apiKey);
  const customHeaders = parseCustomHeadersText(draft.customHeadersText);
  const modelSlots = buildModelSlotsPayload(draft);
  const websiteUrl = normalizeClaudeProviderBaseUrl(draft.websiteUrl);
  const seen = new Set<string>();
  const models: ClaudeProviderModelEntry[] = [];
  for (const item of draft.models) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      ...(item.displayName?.trim() ? { displayName: item.displayName.trim() } : {}),
      enabled: Boolean(item.enabled),
      ...(item.source?.trim() ? { source: item.source.trim() } : {}),
    });
  }
  return {
    id: draft.id.trim() || `claude-provider-${Date.now().toString(36)}`,
    name: draft.name.trim(),
    providerKind: draft.providerKind,
    ...(draft.source.trim() ? { source: draft.source.trim() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    authToken,
    apiKey,
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
    ...(modelSlots ? { modelSlots } : {}),
    models,
    ...(websiteUrl ? { websiteUrl } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function validateClaudeProviderDraft(draft: ClaudeProviderDraft): string | null {
  if (!draft.name.trim()) return '请填写供应商名称。';
  const baseUrl = normalizeClaudeProviderBaseUrl(draft.baseUrl);
  if (draft.providerKind !== 'anthropic-official' && !baseUrl) {
    return '请填写 Base URL（例如 https://api.example.com）。';
  }
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return 'Base URL 仅支持 http:// 或 https:// 协议。';
      }
    } catch {
      return 'Base URL 格式无效，请检查后重试。';
    }
  }
  return null;
}

export function buildFetchModelsInput(draft: ClaudeProviderDraft): FetchClaudeProviderModelsInput {
  const baseUrl = normalizeClaudeProviderBaseUrl(draft.baseUrl) || getClaudeProviderPreset(draft.providerKind).defaultBaseUrl;
  const authToken = stripWrappingQuotes(draft.authToken);
  const apiKey = stripWrappingQuotes(draft.apiKey);
  const customHeaders = parseCustomHeadersText(draft.customHeadersText);
  return {
    providerKind: draft.providerKind,
    baseUrl,
    ...(authToken ? { authToken } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
  };
}

export function mergeFetchedClaudeModels(
  existing: readonly ClaudeProviderModelEntry[],
  fetched: readonly ClaudeProviderModelEntry[],
): ClaudeProviderModelEntry[] {
  const existingById = new Map<string, ClaudeProviderModelEntry>();
  for (const item of existing) {
    if (item.id.trim()) existingById.set(item.id.trim(), item);
  }
  const seen = new Set<string>();
  const merged: ClaudeProviderModelEntry[] = [];
  for (const item of fetched) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    const prev = existingById.get(cleanId);
    merged.push({
      id: cleanId,
      displayName: item.displayName?.trim() || prev?.displayName || cleanId,
      enabled: prev ? prev.enabled : item.enabled,
      source: item.source ?? prev?.source ?? 'fetched',
    });
  }
  for (const item of existing) {
    const cleanId = item.id.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    merged.push(item);
  }
  return merged;
}

export function addManualClaudeModel(
  existing: readonly ClaudeProviderModelEntry[],
  rawModelId: string,
): ClaudeProviderModelEntry[] {
  const cleanId = rawModelId.trim();
  if (!cleanId) return [...existing];
  const exists = existing.some((m) => m.id === cleanId);
  if (exists) {
    return existing.map((m) => (m.id === cleanId ? { ...m, enabled: true } : m));
  }
  return [...existing, { id: cleanId, displayName: cleanId, enabled: true, source: 'manual' }];
}

export function toggleClaudeModelEnabled(
  existing: readonly ClaudeProviderModelEntry[],
  modelId: string,
  enabled?: boolean,
): ClaudeProviderModelEntry[] {
  return existing.map((m) =>
    m.id === modelId ? { ...m, enabled: enabled !== undefined ? enabled : !m.enabled } : m,
  );
}

export function filterClaudeProviderModels(
  models: readonly ClaudeProviderModelEntry[],
  query: string,
): ClaudeProviderModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...models];
  return models.filter(
    (m) =>
      m.id.toLowerCase().includes(q) ||
      (m.displayName ?? '').toLowerCase().includes(q) ||
      (m.source ?? '').toLowerCase().includes(q),
  );
}

export function setFilteredClaudeModelsEnabled(
  models: readonly ClaudeProviderModelEntry[],
  query: string,
  enabled: boolean,
): ClaudeProviderModelEntry[] {
  const visibleIds = new Set(filterClaudeProviderModels(models, query).map((m) => m.id));
  return models.map((m) => (visibleIds.has(m.id) ? { ...m, enabled } : m));
}

export function countEnabledClaudeModels(
  models?: readonly ClaudeProviderModelEntry[],
): { enabled: number; total: number } {
  if (!models || models.length === 0) return { enabled: 0, total: 0 };
  const enabled = models.filter((m) => m.enabled).length;
  return { enabled, total: models.length };
}

export function maskProviderCredential(profile: ClaudeProviderProfile): string | null {
  const raw = profile.authToken || profile.apiKey;
  if (!raw || !raw.trim()) return null;
  return maskSecretValue(raw);
}

function parseSnippetKeyMap(rawSnippet: string): Record<string, string> {
  const trimmed = rawSnippet.trim();
  const out: Record<string, string> = {};
  if (!trimmed) return out;
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const envObj = parsed.env && typeof parsed.env === 'object' ? (parsed.env as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries({ ...parsed, ...envObj })) {
      if (typeof v === 'string' || typeof v === 'number') out[k] = String(v);
      else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = formatCustomHeadersText(v as Record<string, string>);
    }
    return out;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim().replace(/^export\s+/, '');
    const eq = clean.indexOf('=');
    if (eq <= 0 || clean.startsWith('#')) continue;
    out[clean.slice(0, eq).trim()] = stripWrappingQuotes(clean.slice(eq + 1));
  }
  return out;
}

export function applySnippetToClaudeDraft(
  draft: ClaudeProviderDraft,
  rawSnippet: string,
): ClaudeProviderDraft {
  const kv = parseSnippetKeyMap(rawSnippet);
  const rawBaseUrl = kv.ANTHROPIC_BASE_URL ?? kv.baseUrl ?? kv.endpoint ?? '';
  const authToken = kv.ANTHROPIC_AUTH_TOKEN ?? kv.authToken ?? '';
  const apiKey = kv.ANTHROPIC_API_KEY ?? kv.apiKey ?? '';
  const headersRaw = kv.ANTHROPIC_CUSTOM_HEADERS ?? kv.headers ?? '';
  const normalizedUrl = rawBaseUrl ? normalizeClaudeProviderBaseUrl(rawBaseUrl) : draft.baseUrl;
  const hostName = (() => {
    if (draft.name.trim()) return draft.name;
    try { return normalizedUrl ? new URL(normalizedUrl).hostname : draft.name; } catch { return draft.name; }
  })();
  return {
    ...draft,
    name: hostName,
    baseUrl: normalizedUrl,
    authToken: authToken || draft.authToken,
    apiKey: apiKey || draft.apiKey,
    customHeadersText: headersRaw ? headersRaw.replace(/,\s*/g, '\n') : draft.customHeadersText,
    defaultModel: kv.ANTHROPIC_MODEL ?? kv.model ?? draft.defaultModel,
    defaultName: kv.ANTHROPIC_MODEL_NAME ?? draft.defaultName,
    fableModel: kv.ANTHROPIC_DEFAULT_FABLE_MODEL ?? draft.fableModel,
    fableName: kv.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME ?? draft.fableName,
    opusModel: kv.ANTHROPIC_DEFAULT_OPUS_MODEL ?? draft.opusModel,
    opusName: kv.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME ?? draft.opusName,
    sonnetModel: kv.ANTHROPIC_DEFAULT_SONNET_MODEL ?? draft.sonnetModel,
    sonnetName: kv.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME ?? draft.sonnetName,
    haikuModel: kv.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? draft.haikuModel,
    haikuName: kv.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME ?? draft.haikuName,
    subagentModel: kv.CLAUDE_CODE_SUBAGENT_MODEL ?? draft.subagentModel,
    subagentName: kv.CLAUDE_CODE_SUBAGENT_MODEL_NAME ?? draft.subagentName,
  };
}

export interface ClaudeAutoFilledSlots {
  readonly sonnetModel: string;
  readonly opusModel: string;
  readonly fableModel: string;
  readonly haikuModel: string;
  readonly subagentModel: string;
  readonly defaultModel: string;
}

function pickMatchingModelId(
  pool: readonly ClaudeProviderModelEntry[],
  patterns: readonly RegExp[],
  fallbackId: string,
): string {
  for (const re of patterns) {
    const found = pool.find((m) => re.test(`${m.id} ${m.displayName ?? ''}`.toLowerCase()));
    if (found) return found.id;
  }
  return fallbackId;
}

export function autoFillClaudeModelSlots(
  models: readonly ClaudeProviderModelEntry[],
  currentDraft?: Partial<Pick<ClaudeProviderDraft, 'sonnetModel' | 'opusModel' | 'fableModel' | 'haikuModel' | 'subagentModel' | 'defaultModel'>>,
): ClaudeAutoFilledSlots {
  const enabled = models.filter((m) => m.enabled && m.id.trim());
  const pool = enabled.length > 0 ? enabled : models.filter((m) => m.id.trim());
  if (pool.length === 0) {
    return {
      sonnetModel: currentDraft?.sonnetModel ?? '',
      opusModel: currentDraft?.opusModel ?? '',
      fableModel: currentDraft?.fableModel ?? '',
      haikuModel: currentDraft?.haikuModel ?? '',
      subagentModel: currentDraft?.subagentModel ?? '',
      defaultModel: currentDraft?.defaultModel ?? '',
    };
  }
  const firstId = pool[0].id;
  const lastId = pool[pool.length - 1].id;
  const sonnetModel = pickMatchingModelId(pool, [/sonnet/, /neon/, /hydrogen/, /mid|medium|balanced/], firstId);
  const opusModel = pickMatchingModelId(pool, [/opus/, /carbon/, /(?:^|[^a-z0-9])pro(?:$|[^a-z0-9])/, /(?:^|[^a-z0-9])max(?:$|[^a-z0-9])/], firstId);
  const fableModel = pickMatchingModelId(pool, [/hydrogen/, /fable/], sonnetModel);
  const haikuModel = pickMatchingModelId(pool, [/haiku/, /flash[-_.\s]?lite/, /flash/, /(?:^|[^a-z0-9])mini(?:$|[^a-z0-9])/, /fast|lite|nano/], lastId);
  const subagentModel = pickMatchingModelId(pool, [/hydrogen/, /sonnet/, /flash/], sonnetModel);
  const defaultModel = pickMatchingModelId(pool, [/hydrogen/, /sonnet/, /opus/], sonnetModel);
  return { sonnetModel, opusModel, fableModel, haikuModel, subagentModel, defaultModel };
}

export function resolveSlotModelDisplayName(
  models: readonly ClaudeProviderModelEntry[],
  modelId: string,
): string {
  const bare = modelId.trim().replace(/\[1m\]$/i, '').trim();
  if (!bare) return '';
  const matched = models.find((m) => m.id.trim().replace(/\[1m\]$/i, '').trim() === bare);
  const name = matched?.displayName?.trim() ?? '';
  return name && name !== matched?.id && name !== bare ? name : '';
}

export function autoFillClaudeModelSlotsWithNames(
  models: readonly ClaudeProviderModelEntry[],
  currentDraft?: Partial<ClaudeProviderDraft>,
  options?: { readonly enable1m?: boolean },
): Partial<ClaudeProviderDraft> {
  const filled = autoFillClaudeModelSlots(models, currentDraft);
  const with1m = (id: string, prev?: string) => {
    const bare = id.trim().replace(/\[1m\]$/i, '').trim();
    if (!bare) return '';
    const use1m = options?.enable1m ?? /\[1m\]$/i.test((prev ?? '').trim());
    return use1m ? `${bare}[1m]` : bare;
  };
  const pickName = (id: string, cur?: string) => resolveSlotModelDisplayName(models, id) || cur?.trim() || '';
  return {
    sonnetModel: with1m(filled.sonnetModel, currentDraft?.sonnetModel),
    opusModel: with1m(filled.opusModel, currentDraft?.opusModel),
    fableModel: with1m(filled.fableModel, currentDraft?.fableModel),
    haikuModel: with1m(filled.haikuModel, currentDraft?.haikuModel),
    subagentModel: with1m(filled.subagentModel, currentDraft?.subagentModel),
    defaultModel: with1m(filled.defaultModel, currentDraft?.defaultModel),
    sonnetName: pickName(filled.sonnetModel, currentDraft?.sonnetName),
    opusName: pickName(filled.opusModel, currentDraft?.opusName),
    fableName: pickName(filled.fableModel, currentDraft?.fableName),
    haikuName: pickName(filled.haikuModel, currentDraft?.haikuName),
    subagentName: pickName(filled.subagentModel, currentDraft?.subagentName),
    defaultName: pickName(filled.defaultModel, currentDraft?.defaultName),
  };
}
