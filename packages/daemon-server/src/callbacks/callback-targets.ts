/**
 * Purpose: Channel resolution, auto-fallback gating, and anti-loop guards for T109 task callbacks.
 * Context: Separates settings-driven target resolution from CallbackService settlement orchestration.
 * Exports/Usage: Export resolveTargetForRequest, shouldAutoFallback, hasAntiLoopMarker, and buildRegistrationStatus.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../contracts-callbacks.ts.
 */
import type { ConversationOrigin } from '../contracts-mcp.ts';
import {
  DEFAULT_CALLBACK_SETTINGS,
  type CallbackChannelConfig,
  type CallbackRegistrationResult,
  type CallbackSettings,
  type TaskCallbackRequest,
} from '../contracts-callbacks.ts';
import type { ResolvedCallbackTarget } from './callback-dispatcher.ts';

const ANTI_LOOP_MARKER_RE = /\[MBot Callback\]|<!--\s*mbot-callback:/i;

export type TargetResolution =
  | { readonly ok: true; readonly target: ResolvedCallbackTarget }
  | { readonly ok: false; readonly warning: string };

export function hasAntiLoopMarker(text: string): boolean {
  return ANTI_LOOP_MARKER_RE.test(text);
}

export function normalizeCallbackSettings(raw: CallbackSettings | undefined): CallbackSettings {
  return raw ?? DEFAULT_CALLBACK_SETTINGS;
}

export function shouldAutoFallback(origin: ConversationOrigin, settings: CallbackSettings): boolean {
  if (!settings.enabled || !settings.castor.enabled || !settings.castor.autoFallbackOnApiMcp) return false;
  if (!settings.castor.defaultChatId || settings.castor.defaultChatId.trim().length === 0) return false;
  if (origin === 'human') return false;
  if (origin === 'mcp' || origin === 'api') return true;
  if (origin === 'routine') return settings.defaultScope === 'api_mcp_and_routines';
  return false;
}

function resolveCastorTarget(
  settings: CallbackSettings,
  request: TaskCallbackRequest,
  requireEnabled: boolean,
): TargetResolution {
  if (requireEnabled && !settings.castor.enabled) {
    return { ok: false, warning: 'Castor callback channel is disabled in Settings.' };
  }
  const chatId = request.chatId?.trim() || settings.castor.defaultChatId?.trim() || undefined;
  const accountIndex = request.accountIndex ?? settings.castor.defaultAccountIndex ?? undefined;
  return {
    ok: true,
    target: {
      kind: 'castor',
      channelId: 'castor',
      mcpUrl: settings.castor.mcpUrl,
      ...(chatId ? { chatId } : {}),
      ...(accountIndex !== undefined && accountIndex !== null ? { accountIndex } : {}),
    },
  };
}

function resolveConfiguredChannelTarget(
  channel: CallbackChannelConfig | undefined,
  channelId: string,
  requireEnabled: boolean,
  publicBaseUrl?: string,
): TargetResolution {
  if (!channel) {
    return { ok: false, warning: `Callback channel "${channelId}" is not configured.` };
  }
  if (requireEnabled && !channel.enabled) {
    return { ok: false, warning: `Callback channel "${channelId}" is disabled in Settings.` };
  }
  if (channel.kind === 'webhook') {
    return {
      ok: true,
      target: {
        kind: 'webhook',
        channelId: channel.id,
        url: channel.url,
        ...(channel.headers ? { headers: channel.headers } : {}),
      },
    };
  }
  if (channel.kind === 'feishu_webhook') {
    const secret = channel.secret?.trim();
    const baseUrl = publicBaseUrl?.trim();
    return {
      ok: true,
      target: {
        kind: 'feishu_webhook',
        channelId: channel.id,
        webhookUrl: channel.webhookUrl,
        ...(secret ? { secret } : {}),
        ...(baseUrl ? { publicBaseUrl: baseUrl } : {}),
      },
    };
  }
  return { ok: true, target: { kind: 'mcp', channelId: channel.id, config: channel } };
}

export function resolveTargetForRequest(
  settings: CallbackSettings,
  request: TaskCallbackRequest,
  options?: { requireGlobalEnabled?: boolean; requireChannelEnabled?: boolean; publicBaseUrl?: string },
): TargetResolution {
  const requireGlobal = options?.requireGlobalEnabled ?? true;
  const requireChannel = options?.requireChannelEnabled ?? true;
  if (requireGlobal && !settings.enabled) {
    return { ok: false, warning: 'Task callbacks are globally disabled in Settings.' };
  }
  if (request.channel === 'castor') {
    return resolveCastorTarget(settings, request, requireChannel);
  }
  const found = settings.channels.find((c) => c.id === request.channel);
  return resolveConfiguredChannelTarget(found, request.channel, requireChannel, options?.publicBaseUrl);
}

export function buildRegistrationStatus(
  ok: boolean,
  callbackId?: string,
  warning?: string,
): CallbackRegistrationResult {
  if (ok && callbackId) return { callbackRegistered: true, callbackId };
  return { callbackRegistered: false, ...(warning ? { callbackWarning: warning } : {}) };
}
