/**
 * Purpose: Group claimed callbacks by resolved destination and annotate shared payloads.
 * Context: Each input batch belongs to one settled conversation thread, oldest first.
 * Exports/Usage: coalesceCallbacks and annotateCallbackPayload for delivery and retry.
 * Prerequisites: Resolved channel settings from one immutable settings snapshot.
 */
import type { TaskCallbackRecord, WorkbenchSettings } from '../contracts.ts';
import type { ResolvedCallbackTarget } from './callback-dispatcher.ts';
import type { FormattedCallbackPayload } from './callback-formatter.ts';
import { normalizeCallbackSettings, resolveTargetForRequest, type TargetResolution } from './callback-targets.ts';

export interface CallbackGroup {
  readonly primary: TaskCallbackRecord;
  readonly ids: readonly string[];
  readonly resolved: TargetResolution;
}

function normalizedUrl(raw: string): string {
  const url = URL.parse(raw);
  if (!url) return raw.trim();
  url.hash = '';
  return url.href;
}

function destinationKey(target: ResolvedCallbackTarget): string {
  const base = [target.kind, target.channelId];
  switch (target.kind) {
    case 'castor':
      return JSON.stringify([...base, normalizedUrl(target.mcpUrl), target.chatId, target.accountIndex]);
    case 'webhook':
      return JSON.stringify([...base, normalizedUrl(target.url)]);
    case 'feishu_webhook':
      return JSON.stringify([...base, normalizedUrl(target.webhookUrl)]);
    case 'mcp': {
      const { transport, url, command, args, toolName } = target.config;
      const endpoint = transport === 'http' ? normalizedUrl(url ?? '') : [command, args];
      return JSON.stringify([...base, transport, endpoint, toolName]);
    }
  }
}

export function coalesceCallbacks(claimed: readonly TaskCallbackRecord[], settings: WorkbenchSettings): CallbackGroup[] {
  const channels = normalizeCallbackSettings(settings.callbacks);
  const groups = new Map<string, { primary: TaskCallbackRecord; ids: string[]; resolved: TargetResolution }>();
  for (const cb of claimed) {
    const resolved = resolveTargetForRequest(channels, cb.options, { publicBaseUrl: settings.remoteAccess?.publicBaseUrl });
    const key = resolved.ok ? destinationKey(resolved.target) : cb.id;
    const group = groups.get(key);
    if (group) {
      group.ids.push(cb.id);
      group.primary = cb;
    } else {
      groups.set(key, { primary: cb, ids: [cb.id], resolved });
    }
  }
  return [...groups.values()];
}

export function annotateCallbackPayload(payload: FormattedCallbackPayload, ids: readonly string[]): FormattedCallbackPayload {
  if (ids.length < 2) return payload;
  const line = `Coalesced: ${ids.length} callbacks (${ids.join(', ')})`;
  return {
    ...payload,
    summary: payload.summary.replace('\n', `\n${line}\n`),
    // Feishu renders the separate body instead of the summary.
    bodyText: `${line}\n${payload.bodyText ?? payload.summary}`,
  };
}
