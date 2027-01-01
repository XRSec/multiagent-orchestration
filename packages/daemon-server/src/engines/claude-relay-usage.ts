/**
 * Purpose: New-API / Sub2API relay quota prober and Claude provider profile normalization/redaction helpers.
 * Context: Mirrors Maka relay.rs usage probing with a 3s timeout without ever failing loggedIn, and keeps engine-service.ts compact.
 * Exports/Usage: Export probeClaudeRelayUsage, buildRelayUsageUrl, redactClaudeProviderProfile, buildClaudeProviderFromUpsert.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ClaudeModelSlotMap,
  ClaudeProviderKind,
  ClaudeProviderModelItem,
  ClaudeProviderProfile,
  ClaudeProviderUpsertRequest,
  EngineRuntimeStatus,
  EnginesStatusSnapshot,
  ModelsCatalogResponse,
  ParsedClaudeEnvConfig,
  QuotaBucketStatus,
  QuotaGroupStatus,
} from '../contracts.ts';
import { readAgyLocalIdentity, type AgyIdentityPaths, type AgyUsageProbeResult } from './agy-account-usage.ts';
import { maskSecretToken } from './agy-token-import.ts';
import type { ResolvedBinaryInfo } from './binary-resolver.ts';
import { inferClaudeProviderKind, normalizeBaseUrl, readClaudeSettingsFallbackEnv, type ClaudeProviderProbePaths } from './claude-provider-import.ts';
import type { ClaudeOverrideConfig } from './engine-store.ts';
import { resolveMbotClaudeHomeDir } from './harness-runtime-isolation.ts';

const RELAY_TIMEOUT_MS = 3_000;

export interface RelayUsageProbeInput {
  readonly providerKind: ClaudeProviderKind;
  readonly baseUrl?: string;
  readonly authToken?: string;
  readonly apiKey?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly providerName?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export function buildRelayUsageUrl(baseUrl: string, route: '/v1/usage' | '/api/usage/token/'): string {
  const parsed = new URL(baseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const prefix = cleanPath.endsWith('/v1') ? cleanPath.slice(0, -3) : cleanPath;
  parsed.pathname = `${prefix}${route}`;
  parsed.search = '';
  return parsed.toString();
}

function clampRemainingPercent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  const pct = ((limit - used) / limit) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function formatSub2ApiWindowLabel(windowName: string): string {
  if (windowName === '5h') return '5h Limit';
  if (windowName === '1d') return 'Daily Limit';
  if (windowName === '7d') return 'Weekly Limit';
  return windowName;
}

function mapSub2ApiUnrestricted(data: Record<string, unknown>, buckets: QuotaBucketStatus[]): void {
  const sub = data.subscription as Record<string, unknown> | undefined;
  if (sub && typeof sub === 'object') {
    const entries: ReadonlyArray<readonly [string, string, string, string]> = [
      ['daily', 'Daily Limit', 'daily_limit_usd', 'daily_usage_usd'],
      ['weekly', 'Weekly Limit', 'weekly_limit_usd', 'weekly_usage_usd'],
      ['monthly', 'Monthly Limit', 'monthly_limit_usd', 'monthly_usage_usd'],
    ];
    for (const [win, label, limitKey, usedKey] of entries) {
      const cap = typeof sub[limitKey] === 'number' ? sub[limitKey] : 0;
      const used = typeof sub[usedKey] === 'number' ? sub[usedKey] : 0;
      if (cap > 0) {
        buckets.push({ id: `sub2api:${win}`, label, window: win, remainingPercent: clampRemainingPercent(used, cap), resetTime: null });
      }
    }
    if (buckets.length === 0) {
      buckets.push({ id: 'sub2api:subscription', label: 'Subscription (Unlimited)', window: 'unlimited', remainingPercent: 100, resetTime: null });
    }
    return;
  }
  if (typeof data.balance === 'number') {
    buckets.push({ id: 'sub2api:balance', label: `Balance ($${data.balance.toFixed(2)})`, window: 'balance', remainingPercent: 100, resetTime: null });
  }
}

function parseSub2ApiUsage(payload: unknown, groupName: string): QuotaGroupStatus[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = payload as Record<string, unknown>;
  const buckets: QuotaBucketStatus[] = [];
  if (data.mode === 'quota_limited') {
    if (data.isValid === false) return [];
    const quota = data.quota as { limit?: unknown; used?: unknown } | undefined;
    if (quota && typeof quota.limit === 'number' && quota.limit > 0 && typeof quota.used === 'number' && quota.used >= 0) {
      buckets.push({ id: 'sub2api:key-limit', label: 'API Key Limit', window: 'quota', remainingPercent: clampRemainingPercent(quota.used, quota.limit), resetTime: null });
    }
    const rates = Array.isArray(data.rate_limits) ? (data.rate_limits as Array<Record<string, unknown>>) : [];
    for (const rate of rates) {
      const win = typeof rate.window === 'string' ? rate.window : 'custom';
      const limit = typeof rate.limit === 'number' ? rate.limit : 0;
      const used = typeof rate.used === 'number' ? rate.used : -1;
      if (limit <= 0 || used < 0) continue;
      buckets.push({
        id: `sub2api:${win}`,
        label: formatSub2ApiWindowLabel(win),
        window: win,
        remainingPercent: clampRemainingPercent(used, limit),
        resetTime: typeof rate.reset_at === 'string' ? rate.reset_at : null,
      });
    }
  } else if (data.mode === 'unrestricted') {
    mapSub2ApiUnrestricted(data, buckets);
  }
  return buckets.length > 0 ? [{ groupName, buckets }] : [];
}

function parseNewApiUsage(payload: unknown, groupName: string): QuotaGroupStatus[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as { code?: unknown; data?: Record<string, unknown> };
  if (root.code !== true || !root.data || typeof root.data !== 'object') return [];
  const d = root.data;
  const buckets: QuotaBucketStatus[] = [];
  if (d.unlimited_quota === true) {
    buckets.push({ id: 'new-api:key-limit', label: 'API Key (Unlimited)', window: 'unlimited', remainingPercent: 100, resetTime: null });
  } else if (typeof d.total_granted === 'number' && d.total_granted > 0) {
    const used = typeof d.total_used === 'number' && d.total_used >= 0 ? d.total_used : 0;
    buckets.push({ id: 'new-api:key-limit', label: 'API Key Limit', window: 'quota', remainingPercent: clampRemainingPercent(used, d.total_granted), resetTime: null });
  } else if (typeof d.total_available === 'number') {
    buckets.push({ id: 'new-api:key-balance', label: `API Key Balance (${d.total_available})`, window: 'balance', remainingPercent: 100, resetTime: null });
  }
  const userQuota = d.user_quota as { total_available?: unknown } | undefined;
  if (userQuota && typeof userQuota.total_available === 'number') {
    buckets.push({ id: 'new-api:account-balance', label: `Account Balance (${userQuota.total_available})`, window: 'balance', remainingPercent: 100, resetTime: null });
  }
  return buckets.length > 0 ? [{ groupName, buckets }] : [];
}

export async function probeClaudeRelayUsage(input: RelayUsageProbeInput): Promise<QuotaGroupStatus[]> {
  if (input.providerKind !== 'sub2api' && input.providerKind !== 'new-api') return [];
  const token = input.authToken ?? input.apiKey;
  if (!input.baseUrl || !token) return [];
  try {
    const route = input.providerKind === 'sub2api' ? '/v1/usage' : '/api/usage/token/';
    const url = buildRelayUsageUrl(input.baseUrl, route);
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    for (const [k, v] of Object.entries(input.customHeaders ?? {})) {
      if (k.trim() && v) headers[k.trim()] = v;
    }
    const doFetch = input.fetchFn ?? fetch;
    const res = await doFetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(input.timeoutMs ?? RELAY_TIMEOUT_MS) });
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    const groupName = input.providerName?.trim() || (input.providerKind === 'sub2api' ? 'Sub2API Quota' : 'New-API Quota');
    return input.providerKind === 'sub2api' ? parseSub2ApiUsage(json, groupName) : parseNewApiUsage(json, groupName);
  } catch {
    return [];
  }
}

export function redactClaudeProviderProfile(
  profile: ClaudeProviderProfile,
  activeProviderId: string | null,
): ClaudeProviderProfile {
  const secret = profile.authToken ?? profile.apiKey;
  return {
    ...profile,
    maskedCredential: secret ? maskSecretToken(secret) : null,
    hasCredential: Boolean(secret),
    isActive: profile.id === activeProviderId,
  };
}

function cleanModelSlots(slots: ClaudeModelSlotMap | undefined): ClaudeModelSlotMap | undefined {
  if (!slots) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(slots as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    else if (k === 'maxContextTokens' && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[k] = String(Math.round(v));
    }
  }
  return Object.keys(out).length > 0 ? (out as ClaudeModelSlotMap) : undefined;
}

function cleanProviderModels(models: readonly ClaudeProviderModelItem[] | undefined): ClaudeProviderModelItem[] | undefined {
  if (!models) return undefined;
  const seen = new Set<string>();
  const out: ClaudeProviderModelItem[] = [];
  for (const m of models) {
    const id = m.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      ...(m.displayName?.trim() ? { displayName: m.displayName.trim() } : {}),
      ...(m.nameExplicit === true ? { nameExplicit: true } : {}),
      enabled: Boolean(m.enabled),
      ...(m.source ? { source: m.source } : {}),
    });
  }
  return out;
}

function resolveOptionalSecret(incoming: string | null | undefined, existing: string | undefined): string | undefined {
  if (incoming === undefined) return existing;
  if (incoming === null) return undefined;
  const trimmed = incoming.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildClaudeProviderFromUpsert(
  input: ClaudeProviderUpsertRequest,
  existing?: ClaudeProviderProfile,
): ClaudeProviderProfile {
  const id =
    input.id?.trim() ||
    existing?.id ||
    `claude:${input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider'}-${randomUUID().slice(0, 8)}`;
  const baseUrl =
    input.baseUrl === undefined
      ? existing?.baseUrl
      : input.baseUrl === null || !input.baseUrl.trim()
        ? undefined
        : normalizeBaseUrl(input.baseUrl).baseUrl ?? undefined;
  const websiteUrl =
    input.websiteUrl === undefined ? existing?.websiteUrl : input.websiteUrl?.trim() || undefined;
  const category = input.category === undefined ? existing?.category : input.category?.trim() || undefined;
  const authToken = resolveOptionalSecret(input.authToken, existing?.authToken);
  const apiKey = resolveOptionalSecret(input.apiKey, existing?.apiKey);
  const modelSlots = input.modelSlots !== undefined ? cleanModelSlots(input.modelSlots) : existing?.modelSlots;
  const models = input.models !== undefined ? cleanProviderModels(input.models) : existing?.models;
  const customHeaders = input.customHeaders !== undefined ? { ...input.customHeaders } : existing?.customHeaders;
  const providerKind =
    input.providerKind ??
    inferClaudeProviderKind({ baseUrl, category, name: input.name, websiteUrl });
  return {
    id,
    name: input.name.trim(),
    providerKind,
    source: input.source ?? existing?.source ?? 'manual',
    ...(baseUrl ? { baseUrl } : {}),
    ...(authToken ? { authToken } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(customHeaders && Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
    ...(modelSlots ? { modelSlots } : {}),
    ...(models ? { models } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(category ? { category } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export interface LastKnownAgyQuota {
  readonly quotaGroups: readonly QuotaGroupStatus[];
  readonly email?: string | null;
  readonly subscriptionTier?: string | null;
  readonly binaryPath?: string | null;
  readonly updatedAt: string;
}

export interface PersistedEnginesCache {
  readonly catalogSchemaVersion?: number;
  readonly status?: EnginesStatusSnapshot;
  readonly catalog?: ModelsCatalogResponse;
  readonly lastKnownAgyQuota?: LastKnownAgyQuota;
  readonly updatedAt?: string;
}

export function readPersistedEnginesCache(cacheFilePath: string): PersistedEnginesCache {
  if (!fs.existsSync(cacheFilePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cacheFilePath, 'utf8')) as PersistedEnginesCache;
  } catch {
    return {};
  }
}

export function writePersistedEnginesCache(
  cacheFilePath: string,
  payloadInput: PersistedEnginesCache,
): void {
  try {
    fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true, mode: 0o700 });
    const payload: PersistedEnginesCache = {
      ...payloadInput,
      updatedAt: new Date().toISOString(),
    };
    const tmpPath = `${cacheFilePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, cacheFilePath);
  } catch {
    // Best-effort cache persistence.
  }
}

async function resolveClaudeQuotaGroups(
  activeProvider: ClaudeProviderProfile | null,
  baseUrl: string | undefined,
  authToken: string | undefined,
  apiKey: string | undefined,
  fetchFn?: typeof fetch,
): Promise<QuotaGroupStatus[]> {
  const kind = activeProvider?.providerKind;
  if (!activeProvider || (kind !== 'new-api' && kind !== 'sub2api')) return [];
  return probeClaudeRelayUsage({
    providerKind: kind,
    baseUrl,
    authToken,
    apiKey,
    customHeaders: activeProvider.customHeaders,
    providerName: activeProvider.name,
    fetchFn,
  });
}

export async function buildClaudeRuntimeStatus(input: {
  bin: ResolvedBinaryInfo;
  version: string | null;
  activeProvider: ClaudeProviderProfile | null;
  override: ClaudeOverrideConfig | null;
  stateDir?: string;
  claudeProbePaths?: ClaudeProviderProbePaths;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}): Promise<EngineRuntimeStatus> {
  const isEnabled = Boolean(input.activeProvider || input.override);
  const home = input.homeDir ?? os.homedir();
  const env = input.env ?? process.env;
  const authToken = input.activeProvider?.authToken ?? input.override?.authToken;
  const apiKey = input.activeProvider?.apiKey ?? input.override?.apiKey;
  const baseUrl = input.activeProvider?.baseUrl ?? input.override?.baseUrl;
  const hasOverrideAuth = Boolean(authToken || apiKey);
  const isOfficialActive = input.activeProvider?.providerKind === 'anthropic-official';
  const isolatedClaudeDir = input.stateDir?.trim() ? resolveMbotClaudeHomeDir(input.stateDir) : undefined;
  const hasOfficialDefaultAuth = Boolean(
    isOfficialActive &&
      (env.ANTHROPIC_AUTH_TOKEN ||
        env.ANTHROPIC_API_KEY ||
        (isolatedClaudeDir
          ? fs.existsSync(path.join(isolatedClaudeDir, '.credentials.json')) ||
            fs.existsSync(path.join(isolatedClaudeDir, '.claude.json'))
          : fs.existsSync(path.join(home, '.claude', '.credentials.json')) ||
            fs.existsSync(path.join(home, '.claude.json')))),
  );
  const loggedIn = Boolean(input.bin.installed && isEnabled && (hasOverrideAuth || hasOfficialDefaultAuth));
  const authSource = !loggedIn ? 'unauthenticated' : hasOverrideAuth ? 'env-override' : 'default';
  const secret = authToken ?? apiKey;
  const quotaGroups = await resolveClaudeQuotaGroups(input.activeProvider, baseUrl, authToken, apiKey, input.fetchFn);
  return {
    engine: 'claude-code',
    binaryPath: input.bin.binaryPath,
    customPath: input.bin.customPath,
    isCustomPath: input.bin.isCustomPath,
    installed: input.bin.installed,
    version: input.version,
    loggedIn,
    authSource,
    email: null,
    subscriptionTier: null,
    endpointUrl: isEnabled ? (baseUrl ?? null) : null,
    maskedApiKey: isEnabled && secret ? maskSecretToken(secret) : null,
    quotaGroups,
    checkedAt: new Date().toISOString(),
    ...(!input.bin.installed && input.bin.isCustomPath ? { error: `Custom path not executable: ${input.bin.customPath}` } : {}),
  };
}

export function toClaudeOverrideFromParsed(
  parsed: ParsedClaudeEnvConfig,
  appliedSource: 'snippet' | 'local-provider',
  meta: { name?: string; providerId?: string },
): ClaudeOverrideConfig {
  return {
    source: appliedSource,
    ...(meta.providerId ? { providerId: meta.providerId } : {}),
    ...(meta.name ? { name: meta.name } : {}),
    ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
    ...(parsed.authToken ? { authToken: parsed.authToken } : {}),
    ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.providerKind ? { providerKind: parsed.providerKind } : {}),
    ...(parsed.modelSlots ? { modelSlots: parsed.modelSlots } : {}),
    ...(parsed.websiteUrl ? { websiteUrl: parsed.websiteUrl } : {}),
    ...(parsed.category ? { category: parsed.category } : {}),
    customHeaders: parsed.customHeaders,
    updatedAt: new Date().toISOString(),
  };
}

export function resolveClaudeExtraEnv(input: {
  explicit: Record<string, string> | undefined;
  activeProvider: ClaudeProviderProfile | null;
  claudeSettingsPath?: string;
  homeDir?: string;
  allowHostSettingsFallback?: boolean;
}): Record<string, string> | undefined {
  const { explicit, activeProvider } = input;
  if (!activeProvider && !explicit && input.allowHostSettingsFallback !== true) return undefined;
  if (activeProvider?.providerKind === 'anthropic-official') return explicit;
  if (activeProvider) {
    const s = activeProvider.modelSlots;
    const hasTierSlots = Boolean(s && (s.fableModel || s.opusModel || s.sonnetModel || s.haikuModel || s.subagentModel));
    if (activeProvider.source === 'manual' || !activeProvider.id.startsWith('imported:') || hasTierSlots) {
      return explicit;
    }
  }
  const fallback = readClaudeSettingsFallbackEnv(input.claudeSettingsPath, input.homeDir);
  if (activeProvider) {
    const norm = (u?: string) => u?.trim().replace(/\/+$/, '').toLowerCase() ?? '';
    if (!fallback || norm(activeProvider.baseUrl) !== norm(fallback.ANTHROPIC_BASE_URL)) return explicit;
  }
  if (!explicit) return fallback;
  if (!fallback) return explicit;
  const merged: Record<string, string> = { ...fallback, ...explicit };
  if (explicit.ANTHROPIC_AUTH_TOKEN && !explicit.ANTHROPIC_API_KEY) delete merged.ANTHROPIC_API_KEY;
  if (explicit.ANTHROPIC_API_KEY && !explicit.ANTHROPIC_AUTH_TOKEN) delete merged.ANTHROPIC_AUTH_TOKEN;
  return merged;
}

export function buildAgyRuntimeStatus(input: {
  bin: ResolvedBinaryInfo;
  version: string | null;
  useImportedTokenFile: boolean;
  cachedTier: string | null;
  agyIdentityPaths?: AgyIdentityPaths;
  usageProbe: AgyUsageProbeResult;
}): EngineRuntimeStatus {
  const identity = readAgyLocalIdentity({
    useImportedTokenFile: input.useImportedTokenFile,
    cachedTier: input.cachedTier,
    paths: input.agyIdentityPaths,
  });
  const loggedIn = Boolean(input.bin.installed && input.usageProbe.ok);
  const authSource = !loggedIn ? 'unauthenticated' : input.useImportedTokenFile ? 'imported-token' : 'default';
  return {
    engine: 'agy',
    binaryPath: input.bin.binaryPath,
    customPath: input.bin.customPath,
    isCustomPath: input.bin.isCustomPath,
    installed: input.bin.installed,
    version: input.version,
    loggedIn,
    authSource,
    email: identity.email,
    subscriptionTier: identity.subscriptionTier,
    quotaGroups: input.usageProbe.quotaGroups,
    checkedAt: new Date().toISOString(),
    ...(input.usageProbe.error ? { error: input.usageProbe.error } : {}),
  };
}
