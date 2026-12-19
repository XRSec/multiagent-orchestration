/**
 * Purpose: Strict canonical A-152 notification target parser, untrusted/non-chat/conflicting-anchor validator, and URL builder.
 * Context: Shared by notification dispatcher suppression and click activation before any store or history mutation occurs.
 * Exports/Usage: Export NotificationNavigationTarget, resolveNotificationNavigationTarget, buildNotificationCanonicalUrl, toPendingDeepLinkTarget.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./deepLinks.ts, ./mbotProtocol.ts, ./workbenchRouter.ts.
 */
import type { NotificationRecord } from '../types/index.ts';
import type { ParsedWorkbenchDeepLink } from './deepLinks.ts';
import { parseMbotProtocolUrl } from './mbotProtocol.ts';
import { buildWorkbenchRouteUrl, parseWorkbenchRoute, type ParsedWorkbenchRoute } from './workbenchRouter.ts';

const MAX_DEEP_LINK_LENGTH = 2048;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FORBIDDEN_QUERY_KEYS = ['pair', 'shell', 'fedInvite', 'token'] as const;
const SINGLE_ANCHOR_KEYS = ['conv', 'thread', 'msg', 'subagent', 'run', 'process'] as const;

export interface NotificationNavigationTarget {
  readonly convId: string;
  readonly threadId: string | null;
  readonly msgId: string | null;
  readonly subagentToolCallId: string | null;
  readonly managedRunId: string | null;
  readonly isCompanion: boolean;
  readonly process?: string;
}

type DeepLinkParseResult =
  | { readonly valid: true; readonly target: NotificationNavigationTarget | null }
  | { readonly valid: false };

function trimClean(raw: unknown): string | null {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
  const clean = raw.trim();
  return clean.length > 0 ? clean : null;
}

function cleanOptionalAnchor(raw: string | null | undefined): { ok: boolean; value: string | null } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const clean = trimClean(raw);
  return clean === null ? { ok: false, value: null } : { ok: true, value: clean };
}

function decodeSegmentStrict(raw: string): string | null {
  try {
    return trimClean(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

function isSameTrustedHttpOrigin(parsed: URL, currentOrigin: string | null | undefined): boolean {
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return false;
  const cleanOrigin = trimClean(currentOrigin);
  if (!cleanOrigin) return false;
  try {
    const base = new URL(cleanOrigin);
    return (base.protocol === 'http:' || base.protocol === 'https:') && base.origin === parsed.origin;
  } catch {
    return false;
  }
}

function hasCleanSingleAnchors(params: URLSearchParams): boolean {
  for (const key of SINGLE_ANCHOR_KEYS) {
    const vals = params.getAll(key);
    if (vals.length > 1) return false;
    if (vals.length === 1 && trimClean(vals[0]) === null) return false;
  }
  return true;
}

function hasValidAnchorParams(params: URLSearchParams, pathConvId: string | null): boolean {
  for (const key of FORBIDDEN_QUERY_KEYS) {
    if (params.has(key)) return false;
  }
  if (!hasCleanSingleAnchors(params)) return false;
  if (pathConvId !== null) {
    const queryConv = trimClean(params.get('conv'));
    if (queryConv !== null && queryConv !== pathConvId) return false;
  }
  return !(params.has('subagent') && params.has('run'));
}

function routeToCleanTarget(route: ParsedWorkbenchRoute): NotificationNavigationTarget | null {
  if (route.kind !== 'chat') return null;
  const convId = trimClean(route.convId);
  const thread = cleanOptionalAnchor(route.threadId);
  const msg = cleanOptionalAnchor(route.msgId);
  const subagent = cleanOptionalAnchor(route.subagentToolCallId);
  const run = cleanOptionalAnchor(route.managedRunId);
  const proc = cleanOptionalAnchor(route.process);
  if (!convId || !thread.ok || !msg.ok || !subagent.ok || !run.ok || !proc.ok) return null;
  return {
    convId,
    threadId: thread.value,
    msgId: msg.value,
    subagentToolCallId: subagent.value,
    managedRunId: run.value,
    isCompanion: route.isCompanion,
    ...(proc.value ? { process: proc.value } : {}),
  };
}

function resolveChatPathConvId(pathname: string, searchParams: URLSearchParams): { ok: boolean; pathConvId: string | null } {
  const segments = pathname.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || (segments.length === 1 && segments[0] === 'index.html')) {
    return { ok: searchParams.has('conv'), pathConvId: null };
  }
  if (segments[0] === 'chat' && segments.length === 2) {
    const decoded = decodeSegmentStrict(segments[1]);
    return { ok: decoded !== null, pathConvId: decoded };
  }
  return { ok: false, pathConvId: null };
}

function validateWorkbenchChatUrl(parsed: URL): DeepLinkParseResult {
  if (parsed.hash) return { valid: false };
  const pathCheck = resolveChatPathConvId(parsed.pathname, parsed.searchParams);
  if (!pathCheck.ok || !hasValidAnchorParams(parsed.searchParams, pathCheck.pathConvId)) return { valid: false };
  const target = routeToCleanTarget(parseWorkbenchRoute(parsed.pathname, parsed.search));
  return target ? { valid: true, target } : { valid: false };
}

function hasValidMbotUrlBase(parsed: URL): boolean {
  if (parsed.protocol.toLowerCase() !== 'mbot:' || parsed.hostname.toLowerCase() !== 'chat') return false;
  return !parsed.username && !parsed.password && !parsed.hash;
}

function extractMbotPathConvId(parsed: URL): { ok: boolean; pathConvId: string | null } {
  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (segments.length > 1) return { ok: false, pathConvId: null };
  if (segments.length === 0) return { ok: true, pathConvId: null };
  const pathConvId = decodeSegmentStrict(segments[0]);
  return { ok: pathConvId !== null, pathConvId };
}

function parseMbotChatDeepLink(trimmed: string): DeepLinkParseResult {
  try {
    const parsed = new URL(trimmed);
    if (!hasValidMbotUrlBase(parsed)) return { valid: false };
    const pathCheck = extractMbotPathConvId(parsed);
    if (!pathCheck.ok || !hasValidAnchorParams(parsed.searchParams, pathCheck.pathConvId)) return { valid: false };
    const route = parseMbotProtocolUrl(trimmed);
    const target = route?.kind === 'chat' ? routeToCleanTarget(route) : null;
    return target ? { valid: true, target } : { valid: false };
  } catch {
    return { valid: false };
  }
}

function parseSchemeDeepLink(trimmed: string, currentOrigin?: string | null): DeepLinkParseResult {
  if (/^mbot:\/\//i.test(trimmed)) return parseMbotChatDeepLink(trimmed);
  try {
    const parsed = new URL(trimmed);
    return isSameTrustedHttpOrigin(parsed, currentOrigin) ? validateWorkbenchChatUrl(parsed) : { valid: false };
  } catch {
    return { valid: false };
  }
}

function parseRelativeDeepLink(trimmed: string): DeepLinkParseResult {
  if ((!trimmed.startsWith('?') && !trimmed.startsWith('/')) || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return { valid: false };
  }
  try {
    const parsed = new URL(trimmed, 'https://mbot.invalid');
    return parsed.origin === 'https://mbot.invalid' ? validateWorkbenchChatUrl(parsed) : { valid: false };
  } catch {
    return { valid: false };
  }
}

function parseTrustedDeepLink(rawDeepLink: unknown, currentOrigin?: string | null): DeepLinkParseResult {
  if (rawDeepLink === undefined || rawDeepLink === null) return { valid: true, target: null };
  if (typeof rawDeepLink !== 'string' || CONTROL_CHAR_RE.test(rawDeepLink)) return { valid: false };
  const trimmed = rawDeepLink.trim();
  if (trimmed === '') return { valid: true, target: null };
  if (trimmed.length > MAX_DEEP_LINK_LENGTH || trimmed.startsWith('//')) return { valid: false };
  return SCHEME_PREFIX_RE.test(trimmed)
    ? parseSchemeDeepLink(trimmed, currentOrigin)
    : parseRelativeDeepLink(trimmed);
}

function readNotificationOptionalFields(notification: NotificationRecord) {
  const conv = cleanOptionalAnchor(notification.conversationId);
  const thread = cleanOptionalAnchor(notification.threadId);
  const msg = cleanOptionalAnchor(notification.messageId);
  return {
    valid: conv.ok && thread.ok && msg.ok,
    convId: conv.value,
    hasExplicitThreadNull: notification.threadId === null,
    threadId: thread.value,
    msgId: msg.value,
  };
}

function reconcileThreadAnchor(
  fields: ReturnType<typeof readNotificationOptionalFields>,
  deepTarget: NotificationNavigationTarget | null,
): { valid: boolean; threadId: string | null } {
  const deepThread = deepTarget?.threadId ?? null;
  if (fields.hasExplicitThreadNull) {
    return deepThread !== null ? { valid: false, threadId: null } : { valid: true, threadId: null };
  }
  if (fields.threadId !== null && deepThread !== null && fields.threadId !== deepThread) {
    return { valid: false, threadId: null };
  }
  return { valid: true, threadId: fields.threadId ?? deepThread };
}

function reconcileMsgAnchor(
  notifMsgId: string | null,
  deepTarget: NotificationNavigationTarget | null,
): { valid: boolean; msgId: string | null } {
  const deepMsg = deepTarget?.msgId ?? null;
  if (notifMsgId !== null && deepMsg !== null && notifMsgId !== deepMsg) {
    return { valid: false, msgId: null };
  }
  return { valid: true, msgId: notifMsgId ?? deepMsg };
}

function assembleNotificationTarget(
  convId: string,
  threadId: string | null,
  msgId: string | null,
  deepTarget: NotificationNavigationTarget | null,
): NotificationNavigationTarget {
  return {
    convId,
    threadId,
    msgId,
    subagentToolCallId: deepTarget?.subagentToolCallId ?? null,
    managedRunId: deepTarget?.managedRunId ?? null,
    isCompanion: deepTarget?.isCompanion ?? false,
    ...(deepTarget?.process ? { process: deepTarget.process } : {}),
  };
}

function reconcileConvId(
  notifConvId: string | null,
  deepTarget: NotificationNavigationTarget | null,
): string | null {
  if (!deepTarget) return notifConvId;
  if (notifConvId && notifConvId !== deepTarget.convId) return null;
  return notifConvId ?? deepTarget.convId;
}

export function resolveNotificationNavigationTarget(
  notification: NotificationRecord,
  currentOrigin?: string | null,
): NotificationNavigationTarget | null {
  if (!notification || typeof notification !== 'object') return null;
  const fields = readNotificationOptionalFields(notification);
  if (!fields.valid) return null;
  const deep = parseTrustedDeepLink(notification.deepLink, currentOrigin);
  if (!deep.valid) return null;
  const convId = reconcileConvId(fields.convId, deep.target);
  if (!convId) return null;
  const thread = reconcileThreadAnchor(fields, deep.target);
  const msg = reconcileMsgAnchor(fields.msgId, deep.target);
  return thread.valid && msg.valid ? assembleNotificationTarget(convId, thread.threadId, msg.msgId, deep.target) : null;
}

export function buildNotificationCanonicalUrl(target: NotificationNavigationTarget): string {
  return buildWorkbenchRouteUrl({
    kind: 'chat',
    convId: target.convId,
    threadId: target.threadId,
    msgId: target.msgId,
    subagentToolCallId: target.subagentToolCallId,
    managedRunId: target.managedRunId,
    isCompanion: target.isCompanion,
    ...(target.process ? { process: target.process } : {}),
  });
}

export function toPendingDeepLinkTarget(target: NotificationNavigationTarget): ParsedWorkbenchDeepLink {
  return {
    convId: target.convId,
    msgId: target.msgId,
    threadId: target.threadId,
    subagentToolCallId: target.subagentToolCallId,
    managedRunId: target.managedRunId,
    isCompanion: target.isCompanion,
    ...(target.process ? { process: target.process } : {}),
  };
}
