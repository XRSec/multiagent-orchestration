/**
 * Purpose: Pure cross-environment partner resource version diff model and on-demand REST fetch/sync helpers.
 * Context: Enables comparing SOUL.md, manifest.json, and mcp.json across local and saved remote servers with explicit push/pull only.
 * Exports/Usage: Export PartnerEnvironmentComparison types, comparePartnerResources, buildPartnerResourceUpsertPayload, fetchPartnerDetailFromEnvironment, syncPartnerResourcesToEnvironment, and resolvePartnerEnvironmentTargets.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../api/daemonClient.ts, ../../api/fetchWithTimeout.ts, ../../store/serverProfilesStore.ts, ../../types/index.ts.
 */
import { HUMAN_CALLER_HEADERS } from '../../api/daemonClient.ts';
import { fetchWithTimeout } from '../../api/fetchWithTimeout.ts';
import { i18n } from '../../i18n/index.ts';
import { LOCAL_SERVER_ID, type SavedRemoteServerProfile } from '../../store/serverProfilesStore.ts';
import type { PartnerDetailRecord, PartnerMcpServerDefinition, UpsertPartnerInput } from '../../types/index.ts';
import { resolveDefaultDaemonBaseUrl } from '../../utils/desktopBridge.ts';

export type PartnerResourceDiffStatus = 'identical' | 'modified' | 'missing_on_target' | 'unreachable';

export type PartnerResourceFileName = 'SOUL.md' | 'manifest.json' | 'mcp.json';

export interface PartnerResourceDiffItem {
  readonly file: PartnerResourceFileName;
  readonly status: 'same' | 'changed' | 'missing';
  readonly summary: string;
}

export interface PartnerSoulLineStats {
  readonly sourceLines: number;
  readonly targetLines: number;
  readonly delta: number;
}

export interface PartnerEnvironmentComparison {
  readonly targetEnvId: string;
  readonly targetEnvName: string;
  readonly targetBaseUrl: string;
  readonly status: PartnerResourceDiffStatus;
  readonly sourceFingerprint: string;
  readonly targetFingerprint: string | null;
  readonly items: readonly PartnerResourceDiffItem[];
  readonly soulLineStats: PartnerSoulLineStats;
  readonly targetDetail: PartnerDetailRecord | null;
  readonly error?: string;
}

export interface PartnerEnvironmentTarget {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly authHeader: string | null;
  readonly isLocal: boolean;
  readonly profile: SavedRemoteServerProfile | null;
}

export interface PartnerCompareMeta {
  readonly envId: string;
  readonly envName: string;
  readonly baseUrl: string;
  readonly unreachableError?: string;
}

export type PartnerEnvFetchResult =
  | { readonly ok: true; readonly detail: PartnerDetailRecord }
  | { readonly ok: false; readonly notFound: boolean; readonly error: string };

const ENV_REQUEST_TIMEOUT_MS = 8_000;

export function formatShortFingerprint(sha256: string | null | undefined): string {
  const clean = (sha256 ?? '').trim();
  return clean.length > 0 ? clean.slice(0, 8) : '--------';
}

function normalizeEnvBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function countNormalizedLines(text: string): number {
  const normalized = normalizeLineEndings(text);
  if (normalized.length === 0) return 0;
  return normalized.split('\n').length;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeValue(entry);
    }
    return out;
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function sortedStrings(list: readonly string[] | undefined): string[] {
  return [...(list ?? [])].map((v) => v.trim()).filter(Boolean).sort();
}

function compareSoulResource(
  sourceSoul: string,
  targetSoul: string,
): { readonly item: PartnerResourceDiffItem; readonly stats: PartnerSoulLineStats } {
  const src = normalizeLineEndings(sourceSoul);
  const dst = normalizeLineEndings(targetSoul);
  const sourceLines = countNormalizedLines(src);
  const targetLines = countNormalizedLines(dst);
  const delta = sourceLines - targetLines;
  if (src === dst) {
    return { item: { file: 'SOUL.md', status: 'same', summary: i18n.t('partners:env.diff.same') }, stats: { sourceLines, targetLines, delta: 0 } };
  }
  const deltaText = delta === 0
    ? i18n.t('partners:env.diff.sameLines')
    : i18n.t('partners:env.diff.deltaLines', { sign: delta > 0 ? '+' : '', count: delta });
  return {
    item: { file: 'SOUL.md', status: 'changed', summary: i18n.t('partners:env.diff.soulChanged', { delta: deltaText }) },
    stats: { sourceLines, targetLines, delta },
  };
}

function buildManifestIdentitySnapshot(m: PartnerDetailRecord['manifest']): string {
  return stableJson({
    name: m.name,
    description: m.description,
    mainAgent: m.mainAgent ?? true,
    subagent: m.subagent ?? true,
    tags: sortedStrings(m.tags),
    mbotControlEnabled: Boolean(m.mbotControlEnabled),
  });
}

function buildManifestModelSnapshot(detail: PartnerDetailRecord): string {
  const m = detail.manifest;
  return stableJson({
    modelTier: m.modelTier,
    defaultHarness: m.defaultHarness ?? detail.defaultHarness,
    defaultModel: m.defaultModel ?? null,
    defaultEffort: m.defaultEffort ?? null,
    ultracode: Boolean(m.ultracode),
    fastMode: Boolean(m.fastMode),
    defaultPermissionMode: m.defaultPermissionMode ?? null,
    harnessModels: m.harnessModels ?? null,
    passiveModels: m.passiveModels ?? null,
    fallbackModels: m.fallbackModels ?? [],
  });
}

function buildManifestPortableGroups(detail: PartnerDetailRecord): readonly { readonly label: string; readonly snapshot: string }[] {
  const m = detail.manifest;
  return [
    { label: i18n.t('partners:env.diff.groups.identity'), snapshot: buildManifestIdentitySnapshot(m) },
    { label: i18n.t('partners:env.diff.groups.model'), snapshot: buildManifestModelSnapshot(detail) },
    { label: i18n.t('partners:env.diff.groups.tools'), snapshot: stableJson(sortedStrings(m.nativeTools)) },
    { label: i18n.t('partners:env.diff.groups.skills'), snapshot: stableJson({ skills: sortedStrings(m.skills), grants: m.skillGrants ?? {} }) },
    { label: 'MCP', snapshot: stableJson(sortedStrings(m.mcpServers)) },
    { label: i18n.t('partners:env.diff.groups.delegates'), snapshot: stableJson(sortedStrings(m.delegatesTo)) },
  ];
}

function compareManifestResource(source: PartnerDetailRecord, target: PartnerDetailRecord): PartnerResourceDiffItem {
  const srcGroups = buildManifestPortableGroups(source);
  const dstGroups = buildManifestPortableGroups(target);
  const changedLabels: string[] = [];
  for (let i = 0; i < srcGroups.length; i++) {
    if (srcGroups[i].snapshot !== dstGroups[i].snapshot) changedLabels.push(srcGroups[i].label);
  }
  if (changedLabels.length === 0) {
    return { file: 'manifest.json', status: 'same', summary: i18n.t('partners:env.diff.same') };
  }
  return { file: 'manifest.json', status: 'changed', summary: i18n.t('partners:env.diff.manifestChanged', { fields: changedLabels.join('/') }) };
}

function compareMcpResource(
  sourceServers: Readonly<Record<string, PartnerMcpServerDefinition>>,
  targetServers: Readonly<Record<string, PartnerMcpServerDefinition>>,
): PartnerResourceDiffItem {
  const srcKeys = Object.keys(sourceServers).sort();
  const dstKeys = Object.keys(targetServers).sort();
  if (stableJson(sourceServers) === stableJson(targetServers)) {
    return { file: 'mcp.json', status: 'same', summary: i18n.t('partners:env.diff.same') };
  }
  const dstSet = new Set(dstKeys);
  const srcSet = new Set(srcKeys);
  const onlySource = srcKeys.filter((k) => !dstSet.has(k)).length;
  const onlyTarget = dstKeys.filter((k) => !srcSet.has(k)).length;
  const modified = srcKeys.filter((k) => dstSet.has(k) && stableJson(sourceServers[k]) !== stableJson(targetServers[k])).length;
  const parts: string[] = [];
  if (onlySource > 0) parts.push(i18n.t('partners:env.diff.mcpOnlySource', { count: onlySource }));
  if (onlyTarget > 0) parts.push(i18n.t('partners:env.diff.mcpOnlyTarget', { count: onlyTarget }));
  if (modified > 0) parts.push(i18n.t('partners:env.diff.mcpModified', { count: modified }));
  return { file: 'mcp.json', status: 'changed', summary: parts.join(' · ') || i18n.t('partners:env.diff.mcpGenericChanged') };
}

function buildMissingItems(summary: string): readonly PartnerResourceDiffItem[] {
  return [
    { file: 'SOUL.md', status: 'missing', summary },
    { file: 'manifest.json', status: 'missing', summary },
    { file: 'mcp.json', status: 'missing', summary },
  ];
}

function buildUnavailableComparison(
  meta: PartnerCompareMeta,
  sourceFingerprint: string,
  sourceLines: number,
  status: 'unreachable' | 'missing_on_target',
  itemSummary: string,
): PartnerEnvironmentComparison {
  return {
    targetEnvId: meta.envId,
    targetEnvName: meta.envName,
    targetBaseUrl: meta.baseUrl,
    status,
    sourceFingerprint,
    targetFingerprint: null,
    items: buildMissingItems(itemSummary),
    soulLineStats: { sourceLines, targetLines: 0, delta: -sourceLines },
    targetDetail: null,
    ...(meta.unreachableError ? { error: meta.unreachableError } : {}),
  };
}

export function comparePartnerResources(
  source: PartnerDetailRecord,
  target: PartnerDetailRecord | null,
  meta: PartnerCompareMeta,
): PartnerEnvironmentComparison {
  const sourceFingerprint = formatShortFingerprint(source.runtimeEpochSha256);
  const sourceLines = countNormalizedLines(source.soulMarkdown);
  if (meta.unreachableError) {
    return buildUnavailableComparison(meta, sourceFingerprint, sourceLines, 'unreachable', i18n.t('partners:env.diff.unreachable'));
  }
  if (!target) {
    return buildUnavailableComparison(meta, sourceFingerprint, sourceLines, 'missing_on_target', i18n.t('partners:env.diff.missingOnTarget'));
  }
  const soul = compareSoulResource(source.soulMarkdown, target.soulMarkdown);
  const manifestItem = compareManifestResource(source, target);
  const mcpItem = compareMcpResource(source.mcpConfig.servers, target.mcpConfig.servers);
  const items: readonly PartnerResourceDiffItem[] = [soul.item, manifestItem, mcpItem];
  const hasChange = items.some((item) => item.status !== 'same');
  return {
    targetEnvId: meta.envId,
    targetEnvName: meta.envName,
    targetBaseUrl: meta.baseUrl,
    status: hasChange ? 'modified' : 'identical',
    sourceFingerprint,
    targetFingerprint: formatShortFingerprint(target.runtimeEpochSha256),
    items,
    soulLineStats: soul.stats,
    targetDetail: target,
  };
}

function assignOptionalField<T extends Record<string, unknown>, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

function buildOptionalManifestExtras(m: PartnerDetailRecord['manifest']): Partial<UpsertPartnerInput> {
  const extras: Record<string, unknown> = {};
  if (m.harnessModels) extras.harnessModels = { ...m.harnessModels };
  if (m.passiveModels !== undefined) extras.passiveModels = { ...m.passiveModels };
  if (m.tags) extras.tags = [...m.tags];
  if (m.fallbackModels) extras.fallbackModels = [...m.fallbackModels];
  if (m.skillGrants) extras.skillGrants = { ...m.skillGrants };
  if (m.delegatesTo) extras.delegatesTo = [...m.delegatesTo];
  assignOptionalField(extras, 'mainAgent', m.mainAgent);
  assignOptionalField(extras, 'subagent', m.subagent);
  assignOptionalField(extras, 'defaultModel', m.defaultModel);
  assignOptionalField(extras, 'defaultEffort', m.defaultEffort);
  assignOptionalField(extras, 'ultracode', m.ultracode);
  assignOptionalField(extras, 'fastMode', m.fastMode);
  assignOptionalField(extras, 'defaultPermissionMode', m.defaultPermissionMode);
  assignOptionalField(extras, 'mbotControlEnabled', m.mbotControlEnabled);
  assignOptionalField(extras, 'guideOnly', m.guideOnly);
  return extras as Partial<UpsertPartnerInput>;
}

export function buildPartnerResourceUpsertPayload(source: PartnerDetailRecord): UpsertPartnerInput {
  const m = source.manifest;
  return {
    id: source.id,
    name: m.name,
    description: m.description,
    defaultHarness: m.defaultHarness ?? source.defaultHarness,
    modelTier: m.modelTier,
    nativeTools: [...m.nativeTools],
    soulMarkdown: source.soulMarkdown,
    mcpConfig: { servers: { ...source.mcpConfig.servers } },
    skills: [...m.skills],
    ...buildOptionalManifestExtras(m),
  };
}

async function parseErrorText(response: Response, fallback: string): Promise<string> {
  try {
    const parsed = (await response.json()) as { error?: { message?: unknown }; message?: unknown } | null;
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) return parsed.error.message.trim();
    if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Ignore non-JSON error bodies.
  }
  return fallback;
}

function unwrapPartnerDetailEnvelope(payload: unknown): PartnerDetailRecord | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (obj.ok === true && obj.data && typeof obj.data === 'object') {
    return obj.data as PartnerDetailRecord;
  }
  if (typeof obj.id === 'string' && obj.manifest && typeof obj.manifest === 'object') {
    return payload as PartnerDetailRecord;
  }
  return null;
}

export async function fetchPartnerDetailFromEnvironment(
  baseUrl: string,
  partnerId: string,
  authHeader?: string | null,
  fetchImpl?: typeof globalThis.fetch,
): Promise<PartnerEnvFetchResult> {
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const endpoint = `${normalizeEnvBaseUrl(baseUrl)}/api/partners/${encodeURIComponent(partnerId)}/detail`;
  const headers = new Headers();
  if (authHeader) headers.set('Authorization', authHeader);
  try {
    const response = await fetchWithTimeout(fetchFn, endpoint, {
      method: 'GET',
      credentials: 'include',
      headers,
      timeoutMs: ENV_REQUEST_TIMEOUT_MS,
    });
    if (response.status === 404) {
      return { ok: false, notFound: true, error: i18n.t('partners:env.errors.notDeployed') };
    }
    if (!response.ok) {
      const msg = await parseErrorText(response, i18n.t('partners:env.errors.httpStatus', { status: response.status }));
      return { ok: false, notFound: false, error: msg };
    }
    const detail = unwrapPartnerDetailEnvelope(await response.json());
    if (!detail) return { ok: false, notFound: false, error: i18n.t('partners:env.errors.invalidDetailFormat') };
    return { ok: true, detail };
  } catch (err) {
    return { ok: false, notFound: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function syncPartnerResourcesToEnvironment(
  targetBaseUrl: string,
  source: PartnerDetailRecord,
  targetExists: boolean,
  authHeader?: string | null,
  fetchImpl?: typeof globalThis.fetch,
): Promise<PartnerDetailRecord> {
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const cleanBase = normalizeEnvBaseUrl(targetBaseUrl);
  const endpoint = targetExists
    ? `${cleanBase}/api/partners/${encodeURIComponent(source.id)}`
    : `${cleanBase}/api/partners`;
  const headers = new Headers({
    'Content-Type': 'application/json',
    ...HUMAN_CALLER_HEADERS,
  });
  if (authHeader) headers.set('Authorization', authHeader);
  const payload = buildPartnerResourceUpsertPayload(source);
  const response = await fetchWithTimeout(fetchFn, endpoint, {
    method: targetExists ? 'PUT' : 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: ENV_REQUEST_TIMEOUT_MS,
  });
  if (!response.ok) {
    const msg = await parseErrorText(response, i18n.t('partners:env.errors.syncHttpFailed', { status: response.status }));
    throw new Error(msg);
  }
  const detail = unwrapPartnerDetailEnvelope(await response.json());
  if (!detail) throw new Error(i18n.t('partners:env.errors.syncInvalidDetail'));
  return detail;
}

export function resolvePartnerEnvironmentTargets(
  profiles: readonly SavedRemoteServerProfile[],
  localBaseUrl?: string,
): readonly PartnerEnvironmentTarget[] {
  const resolvedLocal = localBaseUrl !== undefined ? normalizeEnvBaseUrl(localBaseUrl) : resolveDefaultDaemonBaseUrl('');
  const localEntry: PartnerEnvironmentTarget = {
    id: LOCAL_SERVER_ID,
    name: i18n.t('partners:env.localBuiltInServer'),
    baseUrl: resolvedLocal,
    authHeader: null,
    isLocal: true,
    profile: null,
  };
  const remoteEntries: PartnerEnvironmentTarget[] = profiles.map((profile) => ({
    id: profile.id,
    name: profile.name,
    baseUrl: normalizeEnvBaseUrl(profile.url),
    authHeader: profile.password.length > 0 ? `Bearer ${profile.password}` : null,
    isLocal: false,
    profile,
  }));
  return [localEntry, ...remoteEntries];
}
