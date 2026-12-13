/**
 * Purpose: Frozen Web UI contracts, defaults, and pure normalizers for Track T109/T110 Task Callback and per-chat Notification settings.
 * Context: Mirrors @multiagent/daemon-server contracts-callbacks.ts with safe defaults for legacy settings snapshots.
 * Exports/Usage: Re-exported via src/types/settings.ts and src/types/index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export const CALLBACK_DEFAULT_SCOPES = ['api_mcp_only', 'api_mcp_and_routines'] as const;
export type CallbackDefaultScope = (typeof CALLBACK_DEFAULT_SCOPES)[number];

export const CONVERSATION_NOTIFICATION_LEVELS = ['all', 'alerts_only', 'muted'] as const;
export type ConversationNotificationLevel = (typeof CONVERSATION_NOTIFICATION_LEVELS)[number];

export interface ConversationNotificationConfig {
  readonly level: ConversationNotificationLevel;
  readonly outboundChannelIds?: readonly string[];
}

export const DEFAULT_CASTOR_MCP_URL = 'http://127.0.0.1:18961/mcp';

export interface CastorCallbackConfig {
  readonly enabled: boolean;
  readonly mcpUrl: string;
  readonly defaultChatId?: string | null;
  readonly defaultAccountIndex?: number | null;
  readonly autoFallbackOnApiMcp: boolean;
}

export interface WebhookCallbackChannelConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: 'webhook';
  readonly enabled: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface McpCallbackChannelConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: 'mcp';
  readonly enabled: boolean;
  readonly transport: 'http' | 'stdio';
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly toolName: string;
  readonly argsTemplate?: Readonly<Record<string, unknown>>;
}

export interface FeishuWebhookCallbackChannelConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: 'feishu_webhook';
  readonly enabled: boolean;
  readonly webhookUrl: string;
  readonly secret?: string;
}

export type CallbackChannelConfig =
  | WebhookCallbackChannelConfig
  | McpCallbackChannelConfig
  | FeishuWebhookCallbackChannelConfig;

export interface CallbackSettings {
  readonly enabled: boolean;
  readonly defaultScope: CallbackDefaultScope;
  readonly castor: CastorCallbackConfig;
  readonly channels: readonly CallbackChannelConfig[];
}

export interface UpdateCallbackSettingsInput {
  readonly enabled?: boolean;
  readonly defaultScope?: CallbackDefaultScope;
  readonly castor?: Partial<CastorCallbackConfig>;
  readonly channels?: readonly CallbackChannelConfig[];
}

export const DEFAULT_CALLBACK_SETTINGS: CallbackSettings = {
  enabled: false,
  defaultScope: 'api_mcp_only',
  castor: {
    enabled: false,
    mcpUrl: DEFAULT_CASTOR_MCP_URL,
    defaultChatId: null,
    defaultAccountIndex: null,
    autoFallbackOnApiMcp: false,
  },
  channels: [],
};

export type CallbackDeliveryStatus = 'delivered' | 'failed' | 'retrying' | 'skipped';

export interface CallbackDeliveryRecord {
  readonly id: string; readonly callbackId: string | null; readonly channelId: string; readonly channelKind: string;
  readonly targetSummary: string; readonly label?: string | null; readonly status: CallbackDeliveryStatus;
  readonly responsePreview?: string | null; readonly errorMessage?: string | null; readonly attempts: number; readonly createdAt: string;
}

export interface CastorChatSummary { readonly chatId: string; readonly title?: string; readonly isOpenTab?: boolean; }
export interface CastorProbeResult {
  readonly reachable: boolean; readonly mcpUrl: string; readonly extensionConnected?: boolean; readonly recentChats?: readonly CastorChatSummary[];
  readonly chatsCount?: number; readonly tools?: readonly string[]; readonly latencyMs?: number; readonly error?: string | null;
}

export interface SendTestCallbackInput {
  readonly channel: string; readonly chatId?: string; readonly accountIndex?: number; readonly message?: string;
}

function readTrimmedString(raw: unknown): string { return typeof raw === 'string' ? raw.trim() : ''; }

function normalizeOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalAccountIndex(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const truncated = Math.trunc(raw);
  return truncated >= 0 ? truncated : null;
}

function normalizeStringHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (cleanKey && typeof val === 'string') out[cleanKey] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeObjectRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : undefined;
}

function normalizeStringArgs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

function normalizeWebhookChannel(rec: Record<string, unknown>, id: string, name: string): WebhookCallbackChannelConfig | null {
  const url = readTrimmedString(rec.url);
  if (!url) return null;
  const headers = normalizeStringHeaders(rec.headers);
  return { id, name, kind: 'webhook', enabled: Boolean(rec.enabled), url, ...(headers ? { headers } : {}) };
}

function normalizeFeishuWebhookChannel(rec: Record<string, unknown>, id: string, name: string): FeishuWebhookCallbackChannelConfig | null {
  const webhookUrl = readTrimmedString(rec.webhookUrl);
  if (!webhookUrl) return null;
  const secret = readTrimmedString(rec.secret);
  return { id, name, kind: 'feishu_webhook', enabled: Boolean(rec.enabled), webhookUrl, ...(secret ? { secret } : {}) };
}

function normalizeMcpTransportFields(
  rec: Record<string, unknown>, transport: 'http' | 'stdio',
): Pick<McpCallbackChannelConfig, 'url' | 'headers' | 'command' | 'args'> | null {
  if (transport === 'http') {
    const url = readTrimmedString(rec.url);
    if (!url) return null;
    const headers = normalizeStringHeaders(rec.headers);
    return { url, ...(headers ? { headers } : {}) };
  }
  const command = readTrimmedString(rec.command);
  if (!command) return null;
  const args = normalizeStringArgs(rec.args);
  return { command, ...(args ? { args } : {}) };
}

function normalizeMcpChannel(rec: Record<string, unknown>, id: string, name: string): McpCallbackChannelConfig | null {
  const toolName = readTrimmedString(rec.toolName);
  if (!toolName) return null;
  const transport = rec.transport === 'stdio' ? 'stdio' : 'http';
  const transportFields = normalizeMcpTransportFields(rec, transport);
  if (!transportFields) return null;
  const argsTemplate = normalizeObjectRecord(rec.argsTemplate);
  return { id, name, kind: 'mcp', enabled: Boolean(rec.enabled), transport, ...transportFields, toolName, ...(argsTemplate ? { argsTemplate } : {}) };
}

export function normalizeCallbackChannel(raw: unknown): CallbackChannelConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = readTrimmedString(rec.id);
  const name = readTrimmedString(rec.name);
  if (!id || !name) return null;
  if (rec.kind === 'webhook') return normalizeWebhookChannel(rec, id, name);
  if (rec.kind === 'feishu_webhook') return normalizeFeishuWebhookChannel(rec, id, name);
  if (rec.kind === 'mcp') return normalizeMcpChannel(rec, id, name);
  return null;
}

function normalizeCallbackChannels(raw: unknown): CallbackChannelConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CallbackChannelConfig[] = [];
  for (const item of raw) {
    const parsed = normalizeCallbackChannel(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function normalizeCastorConfig(raw: unknown): CastorCallbackConfig {
  const defs = DEFAULT_CALLBACK_SETTINGS.castor;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...defs };
  const obj = raw as Record<string, unknown>;
  const mcpUrl = readTrimmedString(obj.mcpUrl) || defs.mcpUrl;
  return { enabled: Boolean(obj.enabled), mcpUrl, defaultChatId: normalizeOptionalString(obj.defaultChatId), defaultAccountIndex: normalizeOptionalAccountIndex(obj.defaultAccountIndex), autoFallbackOnApiMcp: Boolean(obj.autoFallbackOnApiMcp) };
}

export function createDefaultCallbackSettings(): CallbackSettings {
  return { ...DEFAULT_CALLBACK_SETTINGS, castor: { ...DEFAULT_CALLBACK_SETTINGS.castor }, channels: [] };
}

export function normalizeCallbackSettings(raw: unknown): CallbackSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultCallbackSettings();
  const obj = raw as Record<string, unknown>;
  const defaultScope: CallbackDefaultScope = obj.defaultScope === 'api_mcp_and_routines' ? 'api_mcp_and_routines' : 'api_mcp_only';
  return { enabled: Boolean(obj.enabled), defaultScope, castor: normalizeCastorConfig(obj.castor), channels: normalizeCallbackChannels(obj.channels) };
}

export function mergeCallbackSettings(current: CallbackSettings | undefined, patch?: UpdateCallbackSettingsInput): CallbackSettings {
  const base = normalizeCallbackSettings(current);
  if (!patch || typeof patch !== 'object') return base;
  const nextScope: CallbackDefaultScope =
    patch.defaultScope === 'api_mcp_and_routines' || patch.defaultScope === 'api_mcp_only' ? patch.defaultScope : base.defaultScope;
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    defaultScope: nextScope,
    castor: patch.castor ? normalizeCastorConfig({ ...base.castor, ...patch.castor }) : base.castor,
    channels: patch.channels !== undefined ? normalizeCallbackChannels(patch.channels) : [...base.channels],
  };
}

function isNotificationLevel(val: unknown): val is ConversationNotificationLevel { return val === 'all' || val === 'alerts_only' || val === 'muted'; }

function normalizeOutboundIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean)));
}

export function resolveConversationNotificationConfig(
  meta?: Readonly<Record<string, unknown>> | null,
): { readonly level: ConversationNotificationLevel; readonly outboundChannelIds: readonly string[] } {
  const raw = meta?.notifications;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (isNotificationLevel(rec.level)) return { level: rec.level, outboundChannelIds: normalizeOutboundIds(rec.outboundChannelIds) };
  }
  return { level: meta?.muted === true ? 'muted' : 'all', outboundChannelIds: [] };
}
