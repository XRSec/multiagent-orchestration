/**
 * Purpose: Frozen Track T109 wire contracts, Zod schemas, and facade types for task callbacks and Castor integration.
 * Context: Re-exported by ./contracts-settings.ts and ./contracts.ts while keeping contracts.ts <= 500 lines.
 * Exports/Usage: Import CallbackSettings, TaskCallbackRequestSchema, CallbackDeliveryRecord, and DaemonCallbacksFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) and zod.
 */
import { z } from 'zod';

export const DEFAULT_CASTOR_MCP_URL = 'http://127.0.0.1:18961/mcp';
export const DEFAULT_CALLBACK_MAX_CHARS = 2500;

export const CALLBACK_SCOPES = ['api_mcp_only', 'api_mcp_and_routines'] as const;
export type CallbackScope = (typeof CALLBACK_SCOPES)[number];
export const CallbackScopeSchema = z.enum(CALLBACK_SCOPES);

export function isValidHttpOrHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const HttpUrlSchema = z.string().trim().min(1).refine(isValidHttpOrHttpsUrl, {
  message: 'URL must use http:// or https:// protocol.',
});

export interface CastorCallbackConfig {
  readonly enabled: boolean;
  readonly mcpUrl: string;
  readonly defaultChatId?: string | null;
  readonly defaultAccountIndex?: number | null;
  readonly autoFallbackOnApiMcp: boolean;
}

export const CastorCallbackConfigSchema = z.object({
  enabled: z.boolean(),
  mcpUrl: HttpUrlSchema,
  defaultChatId: z.string().trim().nullable().optional(),
  defaultAccountIndex: z.number().int().min(0).nullable().optional(),
  autoFallbackOnApiMcp: z.boolean(),
});

export const CastorCallbackPatchSchema = CastorCallbackConfigSchema.partial();

export interface WebhookCallbackChannelConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: 'webhook';
  readonly enabled: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FeishuWebhookCallbackChannelConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: 'feishu_webhook';
  readonly enabled: boolean;
  readonly webhookUrl: string;
  readonly secret?: string;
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

export type CallbackChannelConfig =
  | WebhookCallbackChannelConfig
  | FeishuWebhookCallbackChannelConfig
  | McpCallbackChannelConfig;

export const WebhookCallbackChannelConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  kind: z.literal('webhook'),
  enabled: z.boolean(),
  url: HttpUrlSchema,
  headers: z.record(z.string().trim().min(1), z.string()).optional(),
});

export const FeishuWebhookCallbackChannelConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  kind: z.literal('feishu_webhook'),
  enabled: z.boolean(),
  webhookUrl: HttpUrlSchema,
  secret: z.string().trim().max(256).optional(),
});

export const McpCallbackChannelConfigSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(120),
    kind: z.literal('mcp'),
    enabled: z.boolean(),
    transport: z.enum(['http', 'stdio']),
    url: HttpUrlSchema.optional(),
    headers: z.record(z.string().trim().min(1), z.string()).optional(),
    command: z.string().trim().min(1).optional(),
    args: z.array(z.string()).optional(),
    toolName: z.string().trim().min(1).max(120),
    argsTemplate: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transport === 'http' && !val.url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'HTTP MCP callback channel requires url.' });
    }
    if (val.transport === 'stdio' && !val.command) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['command'], message: 'Stdio MCP callback channel requires command.' });
    }
  });

export const CallbackChannelConfigSchema = z.union([
  WebhookCallbackChannelConfigSchema,
  FeishuWebhookCallbackChannelConfigSchema,
  McpCallbackChannelConfigSchema,
]);

export interface CallbackSettings {
  readonly enabled: boolean;
  readonly defaultScope: CallbackScope;
  readonly castor: CastorCallbackConfig;
  readonly channels: readonly CallbackChannelConfig[];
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

export const CallbackSettingsSchema = z.object({
  enabled: z.boolean(),
  defaultScope: CallbackScopeSchema,
  castor: CastorCallbackConfigSchema,
  channels: z.array(CallbackChannelConfigSchema),
});

export interface UpdateCallbackSettingsInput {
  readonly enabled?: boolean;
  readonly defaultScope?: CallbackScope;
  readonly castor?: Partial<CastorCallbackConfig>;
  readonly channels?: readonly CallbackChannelConfig[];
}

export const UpdateCallbackSettingsInputSchema = z.object({
  enabled: z.boolean().optional(),
  defaultScope: CallbackScopeSchema.optional(),
  castor: CastorCallbackPatchSchema.optional(),
  channels: z.array(CallbackChannelConfigSchema).optional(),
});

export interface TaskCallbackRequest {
  readonly channel: string;
  readonly chatId?: string;
  readonly accountIndex?: number;
  readonly label?: string;
  readonly maxChars?: number;
  readonly affairKey?: string;
  readonly waveId?: string;
}

export const TaskCallbackRequestSchema = z.object({
  channel: z.string().trim().min(1),
  chatId: z.string().trim().min(1).optional(),
  accountIndex: z.number().int().min(0).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  maxChars: z.number().int().min(100).max(8000).optional(),
  affairKey: z.string().trim().min(1).max(64).optional(),
  waveId: z.string().trim().min(1).max(128).optional(),
});

export type TaskCallbackTargetKind = 'conversation' | 'managed_harness';
export type TaskCallbackStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'skipped';
export type CallbackDeliveryStatus = 'delivered' | 'failed' | 'retrying' | 'skipped';

export interface TaskCallbackRecord {
  readonly id: string;
  readonly targetKind: TaskCallbackTargetKind;
  readonly conversationId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly triggerMessageId: string | null;
  readonly partnerIds: readonly string[];
  readonly channelId: string;
  readonly channelKind: string;
  readonly options: TaskCallbackRequest;
  readonly label: string | null;
  readonly affairKey?: string | null;
  readonly waveId?: string | null;
  readonly status: TaskCallbackStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly firedAt: string | null;
  readonly updatedAt: string;
}

export interface CallbackDeliveryRecord {
  readonly id: string;
  readonly callbackId: string | null;
  readonly channelId: string;
  readonly channelKind: string;
  readonly targetSummary: string;
  readonly label: string | null;
  readonly status: CallbackDeliveryStatus;
  readonly responsePreview: string | null;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly createdAt: string;
}

export interface CallbackRegistrationResult {
  readonly callbackRegistered: boolean;
  readonly callbackId?: string;
  readonly callbackWarning?: string;
}

export const CastorProbeInputSchema = z.object({
  mcpUrl: HttpUrlSchema.optional(),
});

export interface CastorChatSummary {
  readonly chatId: string;
  readonly title?: string;
  readonly isOpenTab?: boolean;
}

export interface CastorProbeResult {
  readonly reachable: boolean;
  readonly mcpUrl: string;
  readonly extensionConnected?: boolean;
  readonly chatsCount?: number;
  readonly recentChats?: readonly CastorChatSummary[];
  readonly tools?: readonly string[];
  readonly latencyMs: number;
  readonly error?: string;
}

export const TestCallbackRequestSchema = z.object({
  channel: z.string().trim().min(1),
  chatId: z.string().trim().min(1).optional(),
  accountIndex: z.number().int().min(0).optional(),
  message: z.string().trim().max(4000).optional(),
});

export type TestCallbackRequest = z.input<typeof TestCallbackRequestSchema>;

export interface DaemonCallbacksFacade {
  listCallbackDeliveries?(limit?: number): CallbackDeliveryRecord[];
  probeCastorCallback?(input?: { mcpUrl?: string }): Promise<CastorProbeResult>;
  testCallback?(input: TestCallbackRequest): Promise<CallbackDeliveryRecord>;
  retryCallbackDelivery?(deliveryId: string): Promise<CallbackDeliveryRecord>;
  getCallbackRegistrationByRunId?(runId: string): CallbackRegistrationResult | undefined;
}

export const CONVERSATION_NOTIFICATION_LEVELS = ['all', 'alerts_only', 'needs_attention', 'muted'] as const;
export type ConversationNotificationLevel = (typeof CONVERSATION_NOTIFICATION_LEVELS)[number];
export const ConversationNotificationLevelSchema = z.enum(CONVERSATION_NOTIFICATION_LEVELS);

export interface AttentionNotificationCandidate {
  readonly eventKind?: string | null;
  readonly toolName?: string | null;
  readonly canonicalName?: string | null;
  readonly isError?: boolean;
  readonly attentionNeeded?: boolean;
  readonly meta?: Readonly<Record<string, unknown>> | null;
  readonly isRoutine?: boolean;
}

const ATTENTION_EVENT_KINDS = new Set([
  'permission_request',
  'permission_requested',
  'ask_question',
  'turn_error',
  'failed',
  'aborted',
]);

const ATTENTION_TOOL_NAMES = new Set(['ask_question', 'askuserquestion', 'request_user_input']);

export function isNeedsAttentionEvent(candidate: AttentionNotificationCandidate): boolean {
  if (candidate.attentionNeeded === true || candidate.isError === true) return true;
  if (candidate.meta?.attention_needed === true || candidate.meta?.attentionNeeded === true) return true;
  if (candidate.meta?.kind === 'turn_error') return true;
  const kind = (candidate.eventKind ?? '').trim().toLowerCase();
  if (ATTENTION_EVENT_KINDS.has(kind)) return true;
  const tool = (candidate.canonicalName ?? candidate.toolName ?? '').trim().toLowerCase();
  return ATTENTION_TOOL_NAMES.has(tool);
}

export function shouldDispatchNotificationForLevel(
  level: ConversationNotificationLevel,
  candidate: AttentionNotificationCandidate,
): boolean {
  if (level === 'muted') return false;
  if (level === 'needs_attention' || level === 'alerts_only') {
    return isNeedsAttentionEvent(candidate);
  }
  return true;
}

export interface ConversationNotificationConfig {
  readonly level: ConversationNotificationLevel;
  readonly outboundChannelIds?: readonly string[];
}

export const ConversationNotificationConfigSchema = z.object({
  level: ConversationNotificationLevelSchema,
  outboundChannelIds: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
});

export interface ResolvedConversationNotificationConfig {
  readonly level: ConversationNotificationLevel;
  readonly outboundChannelIds: readonly string[];
}

function isValidNotificationLevel(value: unknown): value is ConversationNotificationLevel {
  return value === 'all' || value === 'alerts_only' || value === 'needs_attention' || value === 'muted';
}

function normalizeOutboundChannelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function resolveConversationNotificationConfig(
  meta?: Readonly<Record<string, unknown>> | null,
): ResolvedConversationNotificationConfig {
  const raw = meta?.notifications;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as { level?: unknown; outboundChannelIds?: unknown };
    if (isValidNotificationLevel(rec.level)) {
      return {
        level: rec.level,
        outboundChannelIds: normalizeOutboundChannelIds(rec.outboundChannelIds),
      };
    }
  }
  if (meta?.muted === true) {
    return { level: 'muted', outboundChannelIds: [] };
  }
  return { level: 'all', outboundChannelIds: [] };
}

function normalizeNotificationConfigInput(raw: unknown): ConversationNotificationConfig | null {
  if (raw === null || raw === undefined) return null;
  const parsed = ConversationNotificationConfigSchema.parse(raw);
  return {
    level: parsed.level,
    outboundChannelIds: normalizeOutboundChannelIds(parsed.outboundChannelIds),
  };
}

function applyNotificationsFieldSync(
  next: Record<string, unknown>,
  rawNotifications: unknown,
): Record<string, unknown> {
  const normalized = normalizeNotificationConfigInput(rawNotifications);
  if (!normalized) {
    next.notifications = undefined;
    next.muted = undefined;
    return next;
  }
  next.notifications = normalized;
  next.muted = normalized.level === 'muted' ? true : undefined;
  return next;
}

function hasStructuredNotifications(existingMeta: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const raw = existingMeta?.notifications;
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && isValidNotificationLevel((raw as { level?: unknown }).level));
}

function applyLegacyMutedSync(
  existingMeta: Readonly<Record<string, unknown>> | null | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const structured = hasStructuredNotifications(existingMeta);
  const mutedPatch = next.muted;
  if (mutedPatch === true) {
    if (structured) {
      const prev = resolveConversationNotificationConfig(existingMeta);
      next.notifications = { level: 'muted', outboundChannelIds: [...prev.outboundChannelIds] };
    }
    return next;
  }
  if (mutedPatch !== false && mutedPatch !== null && mutedPatch !== undefined) return next;
  next.muted = undefined;
  if (structured) {
    const prev = resolveConversationNotificationConfig(existingMeta);
    if (prev.level === 'muted') next.notifications = { level: 'all', outboundChannelIds: [...prev.outboundChannelIds] };
  }
  return next;
}

export function syncConversationNotificationMeta(
  existingMeta: Readonly<Record<string, unknown>> | null | undefined,
  patchMeta: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...patchMeta };
  if ('notifications' in patchMeta) {
    return applyNotificationsFieldSync(next, patchMeta.notifications);
  }
  if ('muted' in patchMeta) {
    return applyLegacyMutedSync(existingMeta, next);
  }
  return next;
}
