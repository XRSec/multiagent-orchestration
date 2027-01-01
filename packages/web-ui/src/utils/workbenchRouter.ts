/**
 * Purpose: Pure, DOM-free canonical workbench route parser, URL builder, and path-stripping codec.
 * Context: Maps Home (/), Conversations (/chat/:convId), and Settings (/settings/:tab) with legacy ?conv=, /partners, and /routines compatibility.
 * Exports/Usage: Export SETTINGS_TAB_IDS, ParsedWorkbenchRoute, isSettingsTabId, hasAuthPairQuery, stripWorkbenchRoutePath, parseWorkbenchRoute, buildWorkbenchRouteUrl.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), zero React/DOM/store imports.
 */
import type { SettingsTabId } from '../types/index.ts';

export const SETTINGS_TAB_IDS = [
  'general',
  'engines',
  'partners',
  'capabilities',
  'imports',
  'routines',
  'usage',
  'callbacks',
  'remote',
  'daemon',
] as const satisfies readonly SettingsTabId[];

const SETTINGS_TAB_SET: ReadonlySet<string> = new Set(SETTINGS_TAB_IDS);
const WORKBENCH_SUFFIX_RE = /^(.*?)\/(?:chat|settings|partners|routines)(?:\/.*)?$/;
const RELATIVE_WORKBENCH_RE = /^(?:chat|settings|partners|routines)(?:\/.*)?$/;

export type ParsedWorkbenchRoute =
  | { readonly kind: 'home' }
  | {
      readonly kind: 'chat';
      readonly convId: string;
      readonly threadId: string | null;
      readonly msgId: string | null;
      readonly subagentToolCallId: string | null;
      readonly managedRunId: string | null;
      readonly isCompanion: boolean;
      readonly process?: string;
      readonly splitConvId?: string;
    }
  | {
      readonly kind: 'settings';
      readonly tab: SettingsTabId;
      readonly sub?: string | null;
    };

function trimNonEmpty(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  return clean.length > 0 ? clean : null;
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return trimNonEmpty(decodeURIComponent(raw));
  } catch {
    return trimNonEmpty(raw);
  }
}

function safeSearchParams(search: string | null | undefined): URLSearchParams | null {
  const clean = trimNonEmpty(search);
  if (!clean) return null;
  try {
    return new URLSearchParams(clean);
  } catch {
    return null;
  }
}

export function isSettingsTabId(raw: string | null | undefined): raw is SettingsTabId {
  return typeof raw === 'string' && SETTINGS_TAB_SET.has(raw);
}

export function hasAuthPairQuery(search: string | null | undefined): boolean {
  const params = safeSearchParams(search);
  return params !== null && trimNonEmpty(params.get('pair')) !== null;
}

export function shouldBypassWorkbenchUrlSync(search: string | null | undefined): boolean {
  const params = safeSearchParams(search);
  if (!params) return false;
  return trimNonEmpty(params.get('pair')) !== null || trimNonEmpty(params.get('shell')) === 'switcher';
}

export function stripWorkbenchRoutePath(pathname: string | null | undefined): string {
  if (typeof pathname !== 'string' || pathname.length === 0) return '';
  const match = WORKBENCH_SUFFIX_RE.exec(pathname);
  if (match) return `${match[1]}/`;
  if (RELATIVE_WORKBENCH_RE.test(pathname)) return '/';
  return pathname;
}

function readParam(params: URLSearchParams | null, key: string): string | null {
  return params ? trimNonEmpty(params.get(key)) : null;
}

function buildChatRouteFromParams(convId: string, params: URLSearchParams | null): ParsedWorkbenchRoute {
  const subagentRaw = readParam(params, 'subagent');
  const isCompanion = subagentRaw === 'companion';
  const process = readParam(params, 'process');
  const splitConvId = readParam(params, 'split');
  return {
    kind: 'chat',
    convId,
    threadId: readParam(params, 'thread'),
    msgId: readParam(params, 'msg'),
    subagentToolCallId: subagentRaw && !isCompanion ? subagentRaw : null,
    managedRunId: readParam(params, 'run'),
    isCompanion,
    ...(process ? { process } : {}),
    ...(splitConvId ? { splitConvId } : {}),
  };
}

function buildSettingsRoute(tab: SettingsTabId, params: URLSearchParams | null): ParsedWorkbenchRoute {
  const sub = readParam(params, 'sub');
  return sub ? { kind: 'settings', tab, sub } : { kind: 'settings', tab };
}

function parseSettingsSegment(rawTab: string | undefined, params: URLSearchParams | null): ParsedWorkbenchRoute {
  return buildSettingsRoute(isSettingsTabId(rawTab) ? rawTab : 'general', params);
}

function parseChatSegment(rawConvId: string | undefined, params: URLSearchParams | null): ParsedWorkbenchRoute {
  const convId = rawConvId ? safeDecodeSegment(rawConvId) : null;
  return convId ? buildChatRouteFromParams(convId, params) : { kind: 'home' };
}

export function parseWorkbenchRoute(pathname: string, search = ''): ParsedWorkbenchRoute {
  const segments = pathname.split('/').filter((seg) => seg.length > 0);
  const params = safeSearchParams(search);
  const head = segments[0];

  if (!head || head === 'index.html') {
    const legacyConvId = readParam(params, 'conv');
    return legacyConvId ? buildChatRouteFromParams(legacyConvId, params) : { kind: 'home' };
  }
  if (head === 'partners') return buildSettingsRoute('partners', params);
  if (head === 'routines') return buildSettingsRoute('routines', params);
  if (head === 'settings') return parseSettingsSegment(segments[1], params);
  if (head === 'chat') return parseChatSegment(segments[1], params);
  return { kind: 'home' };
}

function collectChatRoutePairs(route: Extract<ParsedWorkbenchRoute, { kind: 'chat' }>): [string, string][] {
  const pairs: [string, string][] = [];
  const thread = trimNonEmpty(route.threadId);
  const msg = trimNonEmpty(route.msgId);
  const run = trimNonEmpty(route.managedRunId);
  const subagent = route.isCompanion ? 'companion' : trimNonEmpty(route.subagentToolCallId);
  const process = trimNonEmpty(route.process);
  const splitConvId = trimNonEmpty(route.splitConvId);
  if (thread) pairs.push(['thread', thread]);
  if (msg) pairs.push(['msg', msg]);
  if (subagent) pairs.push(['subagent', subagent]);
  if (run) pairs.push(['run', run]);
  if (process) pairs.push(['process', process]);
  if (splitConvId && splitConvId !== route.convId) pairs.push(['split', splitConvId]);
  return pairs;
}

export function buildWorkbenchRouteUrl(route: ParsedWorkbenchRoute): string {
  if (route.kind === 'home') return '/';
  if (route.kind === 'settings') {
    const tab = isSettingsTabId(route.tab) ? route.tab : 'general';
    const sub = trimNonEmpty(route.sub);
    return sub ? `/settings/${tab}?sub=${encodeURIComponent(sub)}` : `/settings/${tab}`;
  }
  const convId = trimNonEmpty(route.convId);
  if (!convId) return '/';
  const base = `/chat/${encodeURIComponent(convId)}`;
  const pairs = collectChatRoutePairs(route);
  if (pairs.length === 0) return base;
  const query = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${base}?${query}`;
}
