/**
 * Purpose: Pure Claude env/JSON snippet parser and lock-free scanner for ~/.claude/settings.json & ~/.cc-switch.
 * Context: Enables one-click provider import and redacted preview for Claude Code without locking ~/.cc-switch/cc-switch.db.
 * Exports/Usage: Export parseClaudeEnvOrJsonSnippet, scanLocalClaudeProviders, resolveLocalClaudeProviderById.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../imports/sqlite-snapshot.ts, and ../contracts.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ClaudeModelSlotMap,
  ClaudeProviderKind,
  LocalClaudeProviderSummary,
  ParsedClaudeEnvConfig,
} from '../contracts.ts';
import { withReadOnlySqliteSnapshot } from '../imports/sqlite-snapshot.ts';
import { maskSecretToken } from './agy-token-import.ts';

export class ClaudeConfigImportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ClaudeConfigImportError';
    this.status = status;
    this.code = code;
  }
}

export interface ClaudeProviderProbePaths {
  readonly claudeSettingsPath?: string;
  readonly ccSwitchDbPath?: string;
  readonly ccSwitchConfigJsonPath?: string;
}

export interface ResolvedLocalClaudeProvider {
  readonly summary: LocalClaudeProviderSummary;
  readonly config: ParsedClaudeEnvConfig;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function normalizeBaseUrl(raw: string | undefined): { baseUrl: string | null; autoCompleted: boolean } {
  if (!raw || !raw.trim()) return { baseUrl: null, autoCompleted: false };
  let value = stripQuotes(raw);
  if (!value) return { baseUrl: null, autoCompleted: false };
  let autoCompleted = false;
  if (!value.includes('://')) {
    value = `https://${value}`;
    autoCompleted = true;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', `Invalid ANTHROPIC_BASE_URL: "${raw}".`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', `Unsupported protocol or host in ANTHROPIC_BASE_URL: "${raw}".`);
  }
  return { baseUrl: value.replace(/\/+$/, ''), autoCompleted };
}

function parseCustomHeaders(raw: unknown): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k.trim() && v !== undefined && v !== null) out[k.trim()] = String(v);
    }
    return out;
  }
  if (typeof raw !== 'string') return {};
  const trimmed = stripQuotes(raw);
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try {
      return parseCustomHeaders(JSON.parse(trimmed));
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  for (const part of trimmed.split(/\r?\n|,/)) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function readFieldStr(fields: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = fields[key];
    if (typeof val === 'string') {
      const cleaned = stripQuotes(val);
      if (cleaned) return cleaned;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return undefined;
}

export function extractModelSlotsFromFields(fields: Record<string, unknown>): ClaudeModelSlotMap | undefined {
  const raw: Record<string, string | undefined> = {
    defaultModel: readFieldStr(fields, 'ANTHROPIC_MODEL', 'model', 'defaultModel'),
    fableModel: readFieldStr(fields, 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'fableModel'),
    fableName: readFieldStr(fields, 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', 'fableName'),
    opusModel: readFieldStr(fields, 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'opusModel'),
    opusName: readFieldStr(fields, 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', 'opusName'),
    sonnetModel: readFieldStr(fields, 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'sonnetModel'),
    sonnetName: readFieldStr(fields, 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', 'sonnetName'),
    haikuModel: readFieldStr(fields, 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'haikuModel'),
    haikuName: readFieldStr(fields, 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', 'haikuName'),
    subagentModel: readFieldStr(fields, 'CLAUDE_CODE_SUBAGENT_MODEL', 'subagentModel'),
    maxContextTokens: readFieldStr(fields, 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'maxContextTokens'),
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v) out[k] = v;
  }
  return Object.keys(out).length > 0 ? (out as ClaudeModelSlotMap) : undefined;
}

export function inferClaudeProviderKind(input: {
  baseUrl?: string | null;
  category?: string | null;
  name?: string | null;
  websiteUrl?: string | null;
}): ClaudeProviderKind {
  const category = input.category?.trim().toLowerCase() ?? '';
  const combined = [category, input.name, input.baseUrl, input.websiteUrl]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
    .toLowerCase();
  if (combined.includes('sub2api')) return 'sub2api';
  if (/\bnew-?api\b|\bone-?api\b|newapi|oneapi/.test(combined)) return 'new-api';
  if (category === 'official') return 'anthropic-official';
  if (input.baseUrl) {
    try {
      const host = new URL(input.baseUrl).hostname.toLowerCase();
      if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic-official';
    } catch {
      // Ignore unparseable URL during kind inference.
    }
    return 'anthropic-compatible';
  }
  return category && category !== 'official' ? 'anthropic-compatible' : 'anthropic-official';
}

interface BuildFieldsMeta {
  readonly allowOfficialOrSlots?: boolean;
  readonly name?: string;
  readonly category?: string;
  readonly websiteUrl?: string;
  readonly isCurrent?: boolean;
}

function buildConfigFromFields(fields: Record<string, unknown>, meta?: BuildFieldsMeta): ParsedClaudeEnvConfig {
  const rawBaseUrl = readFieldStr(fields, 'ANTHROPIC_BASE_URL', 'baseUrl');
  const authToken = readFieldStr(fields, 'ANTHROPIC_AUTH_TOKEN', 'authToken');
  const apiKey = readFieldStr(fields, 'ANTHROPIC_API_KEY', 'apiKey');
  const model = readFieldStr(fields, 'ANTHROPIC_MODEL', 'model');
  const { baseUrl, autoCompleted } = normalizeBaseUrl(rawBaseUrl);
  const modelSlots = extractModelSlotsFromFields(fields);
  const providerKind = inferClaudeProviderKind({
    baseUrl,
    category: meta?.category,
    name: meta?.name,
    websiteUrl: meta?.websiteUrl,
  });
  const allowEmptyOfficial = Boolean(meta?.allowOfficialOrSlots && providerKind === 'anthropic-official');
  if (!baseUrl && !authToken && !apiKey && !modelSlots && !allowEmptyOfficial) {
    throw new ClaudeConfigImportError(
      400,
      'CLAUDE_CONFIG_INVALID',
      'Claude config must include at least ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, or model slots.',
    );
  }
  const primarySecret = authToken ?? apiKey;
  return {
    baseUrl,
    ...(authToken ? { authToken } : {}),
    ...(apiKey ? { apiKey } : {}),
    maskedCredential: primarySecret ? maskSecretToken(primarySecret) : null,
    ...(model ? { model } : {}),
    customHeaders: parseCustomHeaders(fields.ANTHROPIC_CUSTOM_HEADERS ?? fields.customHeaders),
    wasAutoCompleted: autoCompleted,
    providerKind,
    ...(modelSlots ? { modelSlots } : {}),
    ...(meta?.isCurrent !== undefined ? { isCurrent: meta.isCurrent } : {}),
    ...(meta?.websiteUrl ? { websiteUrl: meta.websiteUrl } : {}),
    ...(meta?.category ? { category: meta.category } : {}),
  };
}

function parseJsonSnippet(trimmed: string): ParsedClaudeEnvConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'Claude config JSON is malformed.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'Claude config JSON must be an object.');
  }
  const obj = parsed as Record<string, unknown>;
  const envObj =
    obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
      ? (obj.env as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = { ...obj, ...envObj };
  return buildConfigFromFields(merged);
}

export function parseClaudeEnvOrJsonSnippet(raw: string): ParsedClaudeEnvConfig {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ClaudeConfigImportError(400, 'CLAUDE_CONFIG_INVALID', 'Claude config snippet must not be empty.');
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return parseJsonSnippet(trimmed);

  const fields: Record<string, unknown> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const cleanLine = line.trim().replace(/^export\s+/, '');
    if (!cleanLine || cleanLine.startsWith('#')) continue;
    const eqIdx = cleanLine.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleanLine.slice(0, eqIdx).trim();
    const val = stripQuotes(cleanLine.slice(eqIdx + 1));
    if (key) fields[key] = val;
  }
  return buildConfigFromFields(fields);
}

function resolvePaths(paths?: ClaudeProviderProbePaths): Required<ClaudeProviderProbePaths> {
  const home = os.homedir();
  return {
    claudeSettingsPath: paths?.claudeSettingsPath ?? path.join(home, '.claude', 'settings.json'),
    ccSwitchDbPath: paths?.ccSwitchDbPath ?? path.join(home, '.cc-switch', 'cc-switch.db'),
    ccSwitchConfigJsonPath: paths?.ccSwitchConfigJsonPath ?? path.join(home, '.cc-switch', 'config.json'),
  };
}

function tryBuildProvider(
  id: string,
  source: 'claude-settings' | 'cc-switch',
  name: string,
  rawObj: Record<string, unknown>,
  meta?: Omit<BuildFieldsMeta, 'allowOfficialOrSlots' | 'name'>,
): ResolvedLocalClaudeProvider | undefined {
  try {
    const envObj =
      rawObj.env && typeof rawObj.env === 'object' && !Array.isArray(rawObj.env)
        ? (rawObj.env as Record<string, unknown>)
        : {};
    const config = buildConfigFromFields({ ...rawObj, ...envObj }, {
      ...meta,
      name,
      allowOfficialOrSlots: true,
    });
    return {
      summary: {
        id,
        source,
        name,
        baseUrl: config.baseUrl,
        maskedCredential: config.maskedCredential,
        ...(config.model ? { model: config.model } : {}),
        ...(config.providerKind ? { providerKind: config.providerKind } : {}),
        ...(config.modelSlots ? { modelSlots: config.modelSlots } : {}),
        ...(config.isCurrent !== undefined ? { isCurrent: config.isCurrent } : {}),
        ...(config.websiteUrl ? { websiteUrl: config.websiteUrl } : {}),
        ...(config.category ? { category: config.category } : {}),
      },
      config,
    };
  } catch {
    return undefined;
  }
}

interface CcSwitchProviderRow {
  id?: string;
  name?: string;
  settings_config?: string;
  is_current?: number | boolean | null;
  category?: string | null;
  website_url?: string | null;
}

function queryCcSwitchProviders(dbPath: string): CcSwitchProviderRow[] {
  return (
    withReadOnlySqliteSnapshot(dbPath, (db) => {
      try {
        const cols = db.prepare('PRAGMA table_info(providers)').all() as Array<{ name?: string }>;
        const colSet = new Set(cols.map((c) => c.name).filter((n): n is string => Boolean(n)));
        if (!colSet.has('id') || !colSet.has('settings_config')) return [];
        const selectCols = ['id', 'name', 'settings_config'];
        if (colSet.has('is_current')) selectCols.push('is_current');
        if (colSet.has('category')) selectCols.push('category');
        if (colSet.has('website_url')) selectCols.push('website_url');
        const orderParts: string[] = [];
        if (colSet.has('is_current')) orderParts.push('is_current DESC');
        if (colSet.has('sort_index')) orderParts.push('sort_index ASC');
        orderParts.push('name ASC');
        const sql = `SELECT ${selectCols.join(', ')} FROM providers WHERE app_type = 'claude' ORDER BY ${orderParts.join(', ')}`;
        return db.prepare(sql).all() as CcSwitchProviderRow[];
      } catch {
        return [];
      }
    }) ?? []
  );
}

function scanCcSwitchConfigJson(configPath: string): ResolvedLocalClaudeProvider[] {
  const results: ResolvedLocalClaudeProvider[] = [];
  if (!fs.existsSync(configPath)) return results;
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const claudeSection = (cfg.claude as Record<string, unknown> | undefined) ?? cfg;
    const providers = (claudeSection.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [id, pObj] of Object.entries(providers)) {
      const category = typeof pObj?.category === 'string' ? pObj.category : undefined;
      const websiteUrl = readFieldStr(pObj ?? {}, 'websiteUrl', 'website_url');
      const isCurrent = pObj?.isCurrent === true || pObj?.is_current === true || pObj?.is_current === 1;
      const entry = tryBuildProvider(`cc-switch:${id}`, 'cc-switch', String(pObj?.name ?? id), pObj ?? {}, {
        category,
        websiteUrl,
        isCurrent,
      });
      if (entry) results.push(entry);
    }
  } catch {
    // Ignore malformed cc-switch config.json.
  }
  return results;
}

function scanAllProvidersInternal(paths?: ClaudeProviderProbePaths): ResolvedLocalClaudeProvider[] {
  const resolved = resolvePaths(paths);
  const results: ResolvedLocalClaudeProvider[] = [];
  if (fs.existsSync(resolved.claudeSettingsPath)) {
    try {
      const obj = JSON.parse(fs.readFileSync(resolved.claudeSettingsPath, 'utf8')) as Record<string, unknown>;
      const entry = tryBuildProvider('claude-settings:default', 'claude-settings', '~/.claude/settings.json', obj);
      if (entry) results.push(entry);
    } catch {
      // Ignore malformed settings.json.
    }
  }
  const dbRows = queryCcSwitchProviders(resolved.ccSwitchDbPath);
  for (const row of dbRows) {
    if (!row.id || !row.settings_config) continue;
    try {
      const cfgObj = JSON.parse(row.settings_config) as Record<string, unknown>;
      const entry = tryBuildProvider(`cc-switch:${row.id}`, 'cc-switch', row.name || row.id, cfgObj, {
        isCurrent: row.is_current === 1 || row.is_current === true,
        category: typeof row.category === 'string' && row.category.trim() ? row.category.trim() : undefined,
        websiteUrl: typeof row.website_url === 'string' && row.website_url.trim() ? row.website_url.trim() : undefined,
      });
      if (entry) results.push(entry);
    } catch {
      // Ignore malformed provider config.
    }
  }
  if (dbRows.length === 0) results.push(...scanCcSwitchConfigJson(resolved.ccSwitchConfigJsonPath));
  return results;
}

export function scanLocalClaudeProviders(paths?: ClaudeProviderProbePaths): LocalClaudeProviderSummary[] {
  return scanAllProvidersInternal(paths).map((entry) => entry.summary);
}

export function resolveLocalClaudeProviderById(
  providerId: string,
  paths?: ClaudeProviderProbePaths,
): ResolvedLocalClaudeProvider | undefined {
  return scanAllProvidersInternal(paths).find((entry) => entry.summary.id === providerId);
}

export function readClaudeSettingsFallbackEnv(settingsPathInput?: string, homeDir?: string): Record<string, string> | undefined {
  const settingsPath = settingsPathInput ?? path.join(homeDir ?? os.homedir(), '.claude', 'settings.json');
  if (!fs.existsSync(settingsPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { env?: unknown };
    if (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return undefined;
    const out: Record<string, string> = {};
    const exactKeys = new Set([
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'ANTHROPIC_MODEL',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ]);
    for (const [key, value] of Object.entries(parsed.env as Record<string, unknown>)) {
      if (typeof value !== 'string' || value.trim().length === 0) continue;
      if (exactKeys.has(key) || /^ANTHROPIC_DEFAULT_.*_MODEL/.test(key)) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}
