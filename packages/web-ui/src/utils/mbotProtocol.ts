/**
 * Purpose: Pure, DOM-free canonical mbot:// custom protocol codec, validator, and web-location converter.
 * Context: Powers desktop-first copy-link actions, Tauri deep-link routing, WorkbenchLinkChip badges, and Web-to-Desktop handoff.
 * Exports/Usage: Export MbotProtocolRoute, BuildMbotChatProtocolInput, protocol URL builders, parseMbotProtocolUrl, and convertWebLocationToMbotProtocolUrl.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./workbenchRouter.ts, zero React/DOM deps.
 */
import { isSettingsTabId, parseWorkbenchRoute } from './workbenchRouter.ts';

export const MBOT_PROTOCOL_SCHEME = 'mbot:';
export const MBOT_PROTOCOL_MAX_LENGTH = 2048;

export interface BuildMbotChatProtocolInput {
  readonly conversationId: string;
  readonly messageId?: string | null;
  readonly threadId?: string | null;
  readonly processMessageId?: string | null;
  readonly subagentToolCallId?: string | null;
  readonly managedRunId?: string | null;
  readonly isCompanion?: boolean;
  readonly kind?: 'subagent' | 'companion' | 'managed-harness' | 'process' | string;
}

export type MbotProtocolRoute =
  | { readonly kind: 'open' }
  | {
      readonly kind: 'chat';
      readonly convId: string;
      readonly msgId: string | null;
      readonly threadId: string | null;
      readonly subagentToolCallId: string | null;
      readonly managedRunId: string | null;
      readonly isCompanion: boolean;
      readonly process?: string;
    }
  | { readonly kind: 'settings'; readonly tab: string }
  | { readonly kind: 'invite'; readonly token: string };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MBOT_SCHEME_PREFIX_RE = /^mbot:\/\//i;
const AVATAR_NAMESPACE_RE = /^mbot:\/\/avatar(?:[/?#]|$)/i;

function trimNonEmpty(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  return clean.length > 0 ? clean : null;
}

function safeDecodeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return trimNonEmpty(decodeURIComponent(raw));
  } catch {
    return trimNonEmpty(raw);
  }
}

function readSearchParam(params: URLSearchParams, key: string): string | null {
  return trimNonEmpty(params.get(key));
}

function formatQueryPairs(pairs: readonly (readonly [string, string])[]): string {
  if (pairs.length === 0) return '';
  return `?${pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
}

export function buildMbotOpenProtocolUrl(): string {
  return 'mbot://open';
}

function resolveProcessParam(input: BuildMbotChatProtocolInput): string | null {
  const explicit = trimNonEmpty(input.processMessageId);
  if (explicit) return explicit;
  if (input.kind !== 'process') return null;
  const raw = trimNonEmpty(input.subagentToolCallId);
  if (!raw) return null;
  return raw.startsWith('process:') ? trimNonEmpty(raw.slice('process:'.length)) : raw;
}

function collectChatQueryPairs(input: BuildMbotChatProtocolInput): [string, string][] {
  const pairs: [string, string][] = [];
  const msg = trimNonEmpty(input.messageId);
  const thread = trimNonEmpty(input.threadId);
  const isCompanion = Boolean(input.isCompanion) || input.kind === 'companion';
  const run = trimNonEmpty(input.managedRunId);
  const processId = resolveProcessParam(input);
  const subagent = isCompanion ? 'companion' : processId || run ? null : trimNonEmpty(input.subagentToolCallId);
  if (msg) pairs.push(['msg', msg]);
  if (thread) pairs.push(['thread', thread]);
  if (subagent) pairs.push(['subagent', subagent]);
  if (run) pairs.push(['run', run]);
  if (processId) pairs.push(['process', processId]);
  return pairs;
}

export function buildMbotChatProtocolUrl(input: BuildMbotChatProtocolInput): string {
  const convId = trimNonEmpty(input.conversationId);
  if (!convId) return buildMbotOpenProtocolUrl();
  const base = `mbot://chat/${encodeURIComponent(convId)}`;
  return `${base}${formatQueryPairs(collectChatQueryPairs(input))}`;
}

export function buildMbotSettingsProtocolUrl(tab: string): string {
  const clean = trimNonEmpty(tab);
  const safeTab = clean && isSettingsTabId(clean) ? clean : (clean ?? 'general');
  return `mbot://settings/${encodeURIComponent(safeTab)}`;
}

export function buildMbotInviteProtocolUrl(token: string): string {
  const clean = trimNonEmpty(token);
  if (!clean) return buildMbotOpenProtocolUrl();
  return `mbot://invite/${encodeURIComponent(clean)}`;
}

function isRejectedAvatarNamespace(raw: string, parsed: URL): boolean {
  if (AVATAR_NAMESPACE_RE.test(raw)) return true;
  const host = (safeDecodeSegment(parsed.hostname) ?? parsed.hostname).toLowerCase();
  if (host === 'avatar') return true;
  return !host && parsed.pathname.toLowerCase().startsWith('/avatar');
}

function parseChatProtocolRoute(parsed: URL): MbotProtocolRoute | null {
  const pathSeg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
  const convId = safeDecodeSegment(pathSeg) ?? readSearchParam(parsed.searchParams, 'conv');
  if (!convId) return null;
  const subagentRaw = readSearchParam(parsed.searchParams, 'subagent');
  const isCompanion = subagentRaw === 'companion';
  const process = readSearchParam(parsed.searchParams, 'process');
  return {
    kind: 'chat',
    convId,
    msgId: readSearchParam(parsed.searchParams, 'msg'),
    threadId: readSearchParam(parsed.searchParams, 'thread'),
    subagentToolCallId: subagentRaw && !isCompanion ? subagentRaw : null,
    managedRunId: readSearchParam(parsed.searchParams, 'run'),
    isCompanion,
    ...(process ? { process } : {}),
  };
}

function parseSettingsProtocolRoute(parsed: URL): MbotProtocolRoute {
  const seg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
  const tab = safeDecodeSegment(seg) ?? 'general';
  return { kind: 'settings', tab };
}

function parseInviteProtocolRoute(parsed: URL, host: string): MbotProtocolRoute | null {
  if (host === 'join') {
    const token = readSearchParam(parsed.searchParams, 'fedInvite');
    return token ? { kind: 'invite', token } : null;
  }
  const rawToken = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  const token = safeDecodeSegment(rawToken);
  return token ? { kind: 'invite', token } : null;
}

function parseMbotUrlObject(raw: string): URL | null {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MBOT_PROTOCOL_MAX_LENGTH || !MBOT_SCHEME_PREFIX_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== MBOT_PROTOCOL_SCHEME || isRejectedAvatarNamespace(trimmed, parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function dispatchMbotProtocolHost(parsed: URL): MbotProtocolRoute | null {
  const host = parsed.hostname.toLowerCase();
  if (host === 'open') return { kind: 'open' };
  if (host === 'chat') return parseChatProtocolRoute(parsed);
  if (host === 'settings') return parseSettingsProtocolRoute(parsed);
  if (host === 'invite' || host === 'join') return parseInviteProtocolRoute(parsed, host);
  return null;
}

export function parseMbotProtocolUrl(raw: string): MbotProtocolRoute | null {
  const parsed = parseMbotUrlObject(raw);
  return parsed ? dispatchMbotProtocolHost(parsed) : null;
}

function readFedInviteFromSearch(search: string): string | null {
  const clean = trimNonEmpty(search);
  if (!clean) return null;
  try {
    return trimNonEmpty(new URLSearchParams(clean).get('fedInvite'));
  } catch {
    return null;
  }
}

export function convertWebLocationToMbotProtocolUrl(pathname: string, search: string): string {
  const fedInvite = readFedInviteFromSearch(search);
  if (fedInvite) return buildMbotInviteProtocolUrl(fedInvite);
  const route = parseWorkbenchRoute(pathname, search);
  if (route.kind === 'chat') {
    return buildMbotChatProtocolUrl({
      conversationId: route.convId,
      messageId: route.msgId,
      threadId: route.threadId,
      processMessageId: route.process ?? null,
      subagentToolCallId: route.subagentToolCallId,
      managedRunId: route.managedRunId,
      isCompanion: route.isCompanion,
    });
  }
  if (route.kind === 'settings') return buildMbotSettingsProtocolUrl(route.tab);
  return buildMbotOpenProtocolUrl();
}
