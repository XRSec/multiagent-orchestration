/**
 * Purpose: Pure DOM-free live preview & auto-completion parsers for Antigravity OAuth tokens and Claude Code env/JSON snippets.
 * Context: Powers real-time preview badges in TokenImportPanels and runs deterministically in Node unit tests.
 * Exports/Usage: Export maskSecretValue, parseAntigravityImportToken, parseAntigravityBatchImportTokens, and parseClaudeEnvSnippet.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

import { i18n } from '../../i18n/index.ts';

export interface NormalizedAntigravityOAuthObject {
  readonly auth_method: string;
  readonly token: {
    readonly access_token: string;
    readonly token_type: string;
    readonly refresh_token: string;
    readonly expiry: string;
  };
}

export type AntigravityTokenParseResult =
  | {
      readonly valid: true;
      readonly wasAutoCompleted: boolean;
      readonly statusLabel: string;
      readonly maskedRefreshToken: string;
      readonly normalizedObject: NormalizedAntigravityOAuthObject;
      readonly normalizedJson: string;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

export interface ClaudeSnippetHeaderPreview {
  readonly key: string;
  readonly maskedValue: string;
}

export type ClaudeEnvParseResult =
  | {
      readonly valid: true;
      readonly baseUrl: string | null;
      readonly urlProtocolAutoAdded: boolean;
      readonly maskedApiKey: string | null;
      readonly model: string | null;
      readonly customHeaders: readonly ClaudeSnippetHeaderPreview[];
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

export function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function maskSecretValue(secret: string): string {
  const clean = secret.trim();
  if (!clean) return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}***`;
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

function buildOAuthEnvelope(
  refreshToken: string,
  overrides?: { auth_method?: string; access_token?: string; token_type?: string; expiry?: string },
): NormalizedAntigravityOAuthObject {
  return {
    auth_method: overrides?.auth_method || 'consumer',
    token: {
      access_token: overrides?.access_token ?? '',
      token_type: overrides?.token_type || 'Bearer',
      refresh_token: refreshToken,
      expiry: overrides?.expiry || '1970-01-01T00:00:00Z',
    },
  };
}

function parseJsonAntigravityToken(obj: Record<string, unknown>): AntigravityTokenParseResult {
  const nested = obj.token && typeof obj.token === 'object' ? (obj.token as Record<string, unknown>) : null;
  const rawRefresh =
    (typeof nested?.refresh_token === 'string' ? nested.refresh_token : '') ||
    (typeof obj.refresh_token === 'string' ? obj.refresh_token : '');
  const refresh = stripWrappingQuotes(rawRefresh);
  if (!refresh || /\s/.test(refresh) || refresh.length < 10) {
    return { valid: false, error: i18n.t('providers:tokens.parse.invalidRefreshInJson') };
  }
  const hasFullEnvelope =
    typeof obj.auth_method === 'string' &&
    Boolean(nested) &&
    typeof nested?.token_type === 'string' &&
    typeof nested?.expiry === 'string';
  const normalized = buildOAuthEnvelope(refresh, {
    auth_method: typeof obj.auth_method === 'string' ? obj.auth_method : undefined,
    access_token: typeof nested?.access_token === 'string' ? nested.access_token : undefined,
    token_type: typeof nested?.token_type === 'string' ? nested.token_type : undefined,
    expiry: typeof nested?.expiry === 'string' ? nested.expiry : undefined,
  });
  return {
    valid: true,
    wasAutoCompleted: !hasFullEnvelope,
    statusLabel: hasFullEnvelope
      ? i18n.t('providers:tokens.parse.standardOAuthReady')
      : i18n.t('providers:tokens.parse.autoCompletedOAuth'),
    maskedRefreshToken: maskSecretValue(refresh),
    normalizedObject: normalized,
    normalizedJson: JSON.stringify(normalized, null, 2),
  };
}

export function parseAntigravityImportToken(rawInput: string): AntigravityTokenParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { valid: false, error: i18n.t('providers:tokens.parse.pasteTokenOrJson') };

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { valid: false, error: i18n.t('providers:tokens.parse.jsonTopObjectRequired') };
      }
      return parseJsonAntigravityToken(parsed as Record<string, unknown>);
    } catch {
      return { valid: false, error: i18n.t('providers:tokens.parse.jsonSyntaxError') };
    }
  }

  const unquoted = stripWrappingQuotes(trimmed);
  if (/\s/.test(unquoted) || unquoted.length < 12 || /^[{}]/.test(unquoted)) {
    return { valid: false, error: i18n.t('providers:tokens.parse.unrecognizedCredFormat') };
  }
  const normalized = buildOAuthEnvelope(unquoted);
  return {
    valid: true,
    wasAutoCompleted: true,
    statusLabel: i18n.t('providers:tokens.parse.autoCompletedOAuth'),
    maskedRefreshToken: maskSecretValue(unquoted),
    normalizedObject: normalized,
    normalizedJson: JSON.stringify(normalized, null, 2),
  };
}

function normalizeClaudeBaseUrl(rawUrl: string): { url: string | null; autoAdded: boolean } {
  const clean = stripWrappingQuotes(rawUrl).replace(/\/+$/, '');
  if (!clean) return { url: null, autoAdded: false };
  if (/^https?:\/\//i.test(clean)) return { url: clean, autoAdded: false };
  const isLoopback = /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(clean);
  return { url: `${isLoopback ? 'http' : 'https'}://${clean}`, autoAdded: true };
}

function parseHeaderLines(rawHeaders: unknown): ClaudeSnippetHeaderPreview[] {
  if (!rawHeaders) return [];
  if (typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    return Object.entries(rawHeaders as Record<string, unknown>).map(([key, v]) => ({
      key,
      maskedValue: maskSecretValue(String(v ?? '')),
    }));
  }
  if (typeof rawHeaders !== 'string') return [];
  return stripWrappingQuotes(rawHeaders)
    .split(/[\r\n,;]+/)
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const sep = pair.indexOf(':');
      if (sep <= 0) return null;
      return { key: pair.slice(0, sep).trim(), maskedValue: maskSecretValue(pair.slice(sep + 1)) };
    })
    .filter((item): item is ClaudeSnippetHeaderPreview => item !== null);
}

function extractKeyValuesFromShell(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = stripWrappingQuotes(trimmed.slice(eq + 1));
    if (key) map[key] = val;
  }
  return map;
}

export function parseClaudeEnvSnippet(rawInput: string): ClaudeEnvParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { valid: false, error: i18n.t('providers:tokens.parse.pasteEnvOrSettings') };

  let kv: Record<string, unknown> = {};
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const nestedEnv = obj.env && typeof obj.env === 'object' ? (obj.env as Record<string, unknown>) : {};
      kv = { ...obj, ...nestedEnv };
    } catch {
      return { valid: false, error: i18n.t('providers:tokens.parse.jsonSnippetParseError') };
    }
  } else if (trimmed.includes('=')) {
    kv = extractKeyValuesFromShell(trimmed);
  } else if (!/\s/.test(stripWrappingQuotes(trimmed)) && stripWrappingQuotes(trimmed).length >= 12) {
    kv = { ANTHROPIC_AUTH_TOKEN: stripWrappingQuotes(trimmed) };
  }

  const rawKey = String(kv.ANTHROPIC_AUTH_TOKEN ?? kv.ANTHROPIC_API_KEY ?? kv.apiKey ?? kv.authToken ?? '').trim();
  const rawUrl = String(kv.ANTHROPIC_BASE_URL ?? kv.baseUrl ?? kv.endpoint ?? '').trim();
  const rawModel = String(kv.ANTHROPIC_MODEL ?? kv.ANTHROPIC_DEFAULT_SONNET_MODEL ?? kv.model ?? '').trim();
  const customHeaders = parseHeaderLines(kv.ANTHROPIC_CUSTOM_HEADERS ?? kv.headers);
  const { url: baseUrl, autoAdded } = normalizeClaudeBaseUrl(rawUrl);
  const maskedApiKey = rawKey ? maskSecretValue(stripWrappingQuotes(rawKey)) : null;

  if (!baseUrl && !maskedApiKey && customHeaders.length === 0) {
    return { valid: false, error: i18n.t('providers:tokens.parse.missingAnthropicKeys') };
  }
  return { valid: true, baseUrl, urlProtocolAutoAdded: autoAdded, maskedApiKey, model: rawModel || null, customHeaders };
}

export interface AntigravityBatchImportPreviewItem {
  ok: boolean;
  email?: string;
  maskedToken?: string;
  error?: string;
}

export interface AntigravityBatchTokenParseResult {
  validCount: number;
  items: AntigravityBatchImportPreviewItem[];
}

function readOptionalEmail(obj: Record<string, unknown>): string | undefined {
  return typeof obj.email === 'string' && obj.email.trim() ? obj.email.trim() : undefined;
}

function toBatchObjectItem(obj: Record<string, unknown>): AntigravityBatchImportPreviewItem {
  const email = readOptionalEmail(obj);
  const parsed = parseJsonAntigravityToken(obj);
  if (parsed.valid) {
    return { ok: true, ...(email ? { email } : {}), maskedToken: parsed.maskedRefreshToken };
  }
  return { ok: false, ...(email ? { email } : {}), error: parsed.error };
}

function toBatchUnknownItem(entry: unknown): AntigravityBatchImportPreviewItem {
  if (typeof entry === 'string') {
    const parsed = parseAntigravityImportToken(entry);
    return parsed.valid
      ? { ok: true, maskedToken: parsed.maskedRefreshToken }
      : { ok: false, error: parsed.error };
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    return toBatchObjectItem(entry as Record<string, unknown>);
  }
  return { ok: false, error: i18n.t('providers:tokens.parse.batchEntryTypeError') };
}

function parseBatchJsonArray(trimmed: string): AntigravityBatchImportPreviewItem[] {
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [{ ok: false, error: i18n.t('providers:tokens.parse.batchArrayEmptyError') }];
    }
    return parsed.map(toBatchUnknownItem);
  } catch {
    return [{ ok: false, error: i18n.t('providers:tokens.parse.batchArraySyntaxError') }];
  }
}

function parseBatchSingleOrLines(trimmed: string): AntigravityBatchImportPreviewItem[] {
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return [toBatchObjectItem(parsed as Record<string, unknown>)];
      }
      return [{ ok: false, error: i18n.t('providers:tokens.parse.batchTopObjectOrArray') }];
    } catch {
      const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length <= 1) return [{ ok: false, error: i18n.t('providers:tokens.parse.jsonSyntaxError') }];
      return lines.map((line) => toBatchUnknownItem(line));
    }
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((line) => toBatchUnknownItem(line));
}

export function parseAntigravityBatchImportTokens(rawInput: string): AntigravityBatchTokenParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { validCount: 0, items: [] };
  const items = trimmed.startsWith('[')
    ? parseBatchJsonArray(trimmed)
    : parseBatchSingleOrLines(trimmed);
  const validCount = items.filter((item) => item.ok).length;
  return { validCount, items };
}
