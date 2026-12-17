/**
 * Purpose: Pure validation, draft conversion, and display helpers for Track T109 Callback Settings UI.
 * Context: Keeps CastorCallbackCard and ExtensibleCallbackChannelsCard concise (<= 220L) with CC <= 10.
 * Exports/Usage: Export ChannelFormDraft, createEmptyChannelDraft, channelToDraft, buildChannelFromDraft, validateCastorDraft, formatChannelTargetSummary, formatDeliveryTimestamp.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../../types/index.ts.
 */
import { getEffectiveUiLocale, i18n } from '../../../i18n/index.ts';
import type {
  CallbackChannelConfig,
  McpCallbackChannelConfig,
  WebhookCallbackChannelConfig,
} from '../../../types/index.ts';

export interface ChannelFormDraft {
  readonly editingId: string | null;
  readonly kind: 'webhook' | 'mcp';
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: 'http' | 'stdio';
  readonly url: string;
  readonly headersJson: string;
  readonly command: string;
  readonly argsText: string;
  readonly toolName: string;
  readonly argsTemplateJson: string;
}

export function createEmptyChannelDraft(): ChannelFormDraft {
  return {
    editingId: null,
    kind: 'webhook',
    name: '',
    enabled: true,
    transport: 'http',
    url: '',
    headersJson: '',
    command: '',
    argsText: '',
    toolName: '',
    argsTemplateJson: '',
  };
}

export function channelToDraft(channel: CallbackChannelConfig): ChannelFormDraft {
  if (channel.kind === 'feishu_webhook') {
    return { ...createEmptyChannelDraft(), editingId: channel.id, kind: 'webhook', name: channel.name, enabled: channel.enabled, url: channel.webhookUrl };
  }
  const headersJson = channel.headers ? JSON.stringify(channel.headers, null, 2) : '';
  if (channel.kind === 'webhook') {
    return { ...createEmptyChannelDraft(), editingId: channel.id, kind: 'webhook', name: channel.name, enabled: channel.enabled, url: channel.url, headersJson };
  }
  return {
    ...createEmptyChannelDraft(),
    editingId: channel.id,
    kind: 'mcp',
    name: channel.name,
    enabled: channel.enabled,
    transport: channel.transport,
    url: channel.url ?? '',
    headersJson,
    command: channel.command ?? '',
    argsText: channel.args ? channel.args.join(' ') : '',
    toolName: channel.toolName,
    argsTemplateJson: channel.argsTemplate ? JSON.stringify(channel.argsTemplate, null, 2) : '',
  };
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateCastorDraft(
  mcpUrl: string,
  accountIndexText: string,
): { ok: true; mcpUrl: string; defaultAccountIndex: number | null } | { ok: false; error: string } {
  const cleanUrl = mcpUrl.trim();
  if (!isValidHttpUrl(cleanUrl)) {
    return { ok: false, error: i18n.t('settings:callbacks.validation.castorUrlInvalid') };
  }
  const cleanIdx = accountIndexText.trim();
  if (!cleanIdx) return { ok: true, mcpUrl: cleanUrl, defaultAccountIndex: null };
  const parsed = Number(cleanIdx);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { ok: false, error: i18n.t('settings:callbacks.validation.accountIndexInvalid') };
  }
  return { ok: true, mcpUrl: cleanUrl, defaultAccountIndex: parsed };
}

function parseJsonObjectField(
  raw: string,
  fieldName: string,
): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: i18n.t('settings:callbacks.validation.jsonObjectErr', { fieldName }) };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: i18n.t('settings:callbacks.validation.jsonInvalidErr', { fieldName }) };
  }
}

function parseHeadersField(
  raw: string,
): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  const parsed = parseJsonObjectField(raw, i18n.t('settings:callbacks.validation.customHeadersField'));
  if (!parsed.ok) return parsed;
  if (!parsed.value) return { ok: true, value: undefined };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.value)) {
    if (typeof v !== 'string') {
      return { ok: false, error: i18n.t('settings:callbacks.validation.headerStringErr') };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

function generateChannelId(name: string, existingIds: ReadonlySet<string>): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'channel';
  let candidate = `cb-${slug}`;
  let idx = 2;
  while (existingIds.has(candidate) || candidate === 'castor') {
    candidate = `cb-${slug}-${idx}`;
    idx += 1;
  }
  return candidate;
}

function buildWebhookChannel(draft: ChannelFormDraft, id: string, name: string): { ok: true; channel: WebhookCallbackChannelConfig } | { ok: false; error: string } {
  const url = draft.url.trim();
  if (!isValidHttpUrl(url)) return { ok: false, error: i18n.t('settings:callbacks.validation.webhookUrlInvalid') };
  const headers = parseHeadersField(draft.headersJson);
  if (!headers.ok) return headers;
  return {
    ok: true,
    channel: { id, name, kind: 'webhook', enabled: draft.enabled, url, ...(headers.value ? { headers: headers.value } : {}) },
  };
}

function buildMcpTransportPart(
  draft: ChannelFormDraft,
): { ok: true; fields: Pick<McpCallbackChannelConfig, 'url' | 'headers' | 'command' | 'args'> } | { ok: false; error: string } {
  if (draft.transport === 'http') {
    const url = draft.url.trim();
    if (!isValidHttpUrl(url)) return { ok: false, error: i18n.t('settings:callbacks.validation.httpMcpUrlInvalid') };
    const headers = parseHeadersField(draft.headersJson);
    if (!headers.ok) return headers;
    return { ok: true, fields: { url, ...(headers.value ? { headers: headers.value } : {}) } };
  }
  const command = draft.command.trim();
  if (!command) return { ok: false, error: i18n.t('settings:callbacks.validation.stdioMcpCmdRequired') };
  const args = draft.argsText.trim() ? draft.argsText.trim().split(/\s+/) : undefined;
  return { ok: true, fields: { command, ...(args ? { args } : {}) } };
}

function buildMcpChannel(draft: ChannelFormDraft, id: string, name: string): { ok: true; channel: McpCallbackChannelConfig } | { ok: false; error: string } {
  const toolName = draft.toolName.trim();
  if (!toolName) return { ok: false, error: i18n.t('settings:callbacks.validation.mcpToolNameRequired') };
  const transportPart = buildMcpTransportPart(draft);
  if (!transportPart.ok) return transportPart;
  const template = parseJsonObjectField(draft.argsTemplateJson, i18n.t('settings:callbacks.validation.templateField'));
  if (!template.ok) return template;
  return {
    ok: true,
    channel: {
      id,
      name,
      kind: 'mcp',
      enabled: draft.enabled,
      transport: draft.transport,
      ...transportPart.fields,
      toolName,
      ...(template.value ? { argsTemplate: template.value } : {}),
    },
  };
}

export function buildChannelFromDraft(
  draft: ChannelFormDraft,
  existingChannels: readonly CallbackChannelConfig[],
): { ok: true; channel: CallbackChannelConfig } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: i18n.t('settings:callbacks.validation.channelNameRequired') };
  const existingIds = new Set(existingChannels.map((c) => c.id));
  const id = draft.editingId ?? generateChannelId(name, existingIds);
  return draft.kind === 'webhook' ? buildWebhookChannel(draft, id, name) : buildMcpChannel(draft, id, name);
}

export function formatChannelTargetSummary(channel: CallbackChannelConfig): string {
  if (channel.kind === 'feishu_webhook') return channel.webhookUrl;
  if (channel.kind === 'webhook') return channel.url;
  const target = channel.transport === 'http'
    ? (channel.url || 'http')
    : [channel.command, ...(channel.args ?? [])].filter(Boolean).join(' ');
  return `${target} · ${channel.toolName}`;
}

export function formatDeliveryTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return new Date(parsed).toLocaleString(getEffectiveUiLocale(), {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}
