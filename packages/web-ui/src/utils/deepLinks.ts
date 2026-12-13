/**
 * Purpose: Pure, DOM-free workbench deep-link builders, URL search parsers, and reactive pending target store.
 * Context: Unifies ?conv=, ?msg=, ?thread=, ?subagent=, ?run=, and ?process= links across sidebar, message actions, subagent panes, and App.tsx.
 * Exports/Usage: Export deep-link types, builder/parser helpers, and pending target subscription helpers from './deepLinks.ts'.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), zero React/DOM dependencies.
 */
import { stripWorkbenchRoutePath } from './workbenchRouter.ts';

export interface ShareableBaseUrlContext {
  readonly connectionMode?: 'local' | 'remote';
  readonly publicBaseUrl?: string | null;
  readonly daemonBaseUrl?: string | null;
  readonly windowOrigin?: string | null;
  readonly windowPathname?: string | null;
  readonly isDesktopRuntime?: boolean;
}

export interface BuildMessageDeepLinkInput {
  readonly conversationId: string;
  readonly messageId: string;
  readonly threadId?: string | null;
}

export interface BuildProcessDeepLinkInput {
  readonly conversationId: string;
  readonly messageId: string;
  readonly threadId?: string | null;
}

export interface BuildSubagentDeepLinkInput {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly toolCallId?: string | null;
  readonly managedRunId?: string | null;
  readonly kind?: 'subagent' | 'companion' | 'managed-harness' | 'process' | string;
  readonly roleLabel?: string | null;
}

export interface ParsedWorkbenchDeepLink {
  readonly convId: string | null;
  readonly msgId: string | null;
  readonly threadId: string | null;
  readonly subagentToolCallId: string | null;
  readonly managedRunId: string | null;
  readonly isCompanion: boolean;
  readonly process?: string;
}

const EMPTY_PARSED_DEEP_LINK: ParsedWorkbenchDeepLink = {
  convId: null,
  msgId: null,
  threadId: null,
  subagentToolCallId: null,
  managedRunId: null,
  isCompanion: false,
};

function trimNonEmpty(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  return clean.length > 0 ? clean : null;
}

function normalizeHttpBaseUrl(raw: string | null | undefined): string | null {
  const clean = trimNonEmpty(raw);
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function isDesktopOrDevOrigin(origin: string | null | undefined): boolean {
  const clean = trimNonEmpty(origin);
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === 'tauri:' || parsed.hostname === 'tauri.localhost' || parsed.port === '15173';
  } catch {
    return false;
  }
}

export function resolveShareableBaseUrl(ctx: ShareableBaseUrlContext): string {
  const daemonBase = normalizeHttpBaseUrl(ctx.daemonBaseUrl);
  if (ctx.connectionMode === 'remote' && daemonBase) return `${daemonBase}/`;
  const publicBase = normalizeHttpBaseUrl(ctx.publicBaseUrl);
  if (publicBase) return `${publicBase}/`;
  if (daemonBase && (ctx.isDesktopRuntime === true || isDesktopOrDevOrigin(ctx.windowOrigin))) {
    return `${daemonBase}/`;
  }
  return `${ctx.windowOrigin?.trim() ?? ''}${stripWorkbenchRoutePath(ctx.windowPathname)}`;
}

let deepLinkBaseUrlResolver: (() => string) | null = null;

export function registerDeepLinkBaseUrlResolver(getter: (() => string) | null): void {
  deepLinkBaseUrlResolver = getter;
}

function readWindowOriginAndPath(): { origin: string; pathname: string } {
  if (typeof window === 'undefined') return { origin: '', pathname: '' };
  return { origin: window.location.origin, pathname: window.location.pathname };
}

function resolveBaseUrl(origin?: string, pathname?: string): string {
  const winLoc = readWindowOriginAndPath();
  if (origin !== undefined || pathname !== undefined) {
    const resolvedOrigin = origin ?? winLoc.origin;
    const resolvedPath = stripWorkbenchRoutePath(pathname ?? winLoc.pathname);
    return `${resolvedOrigin}${resolvedPath}`;
  }
  const resolved = trimNonEmpty(deepLinkBaseUrlResolver?.());
  if (resolved) return resolved;
  return `${winLoc.origin}${stripWorkbenchRoutePath(winLoc.pathname)}`;
}

function formatQueryLink(base: string, pairs: readonly (readonly [string, string])[]): string {
  const query = pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
  return `${base}?${query}`;
}

export function buildConversationDeepLink(
  conversationId: string,
  origin?: string,
  pathname?: string,
): string {
  return formatQueryLink(resolveBaseUrl(origin, pathname), [['conv', conversationId]]);
}

export function buildMessageDeepLink(
  input: BuildMessageDeepLinkInput,
  origin?: string,
  pathname?: string,
): string {
  const pairs: [string, string][] = [
    ['conv', input.conversationId],
    ['msg', input.messageId],
  ];
  const thread = trimNonEmpty(input.threadId);
  if (thread) pairs.push(['thread', thread]);
  return formatQueryLink(resolveBaseUrl(origin, pathname), pairs);
}

export function buildProcessDeepLink(
  input: BuildProcessDeepLinkInput,
  origin?: string,
  pathname?: string,
): string {
  const pairs: [string, string][] = [
    ['conv', input.conversationId],
    ['process', input.messageId],
  ];
  const thread = trimNonEmpty(input.threadId);
  if (thread) pairs.push(['thread', thread]);
  return formatQueryLink(resolveBaseUrl(origin, pathname), pairs);
}

export function buildSubagentDeepLink(
  input: BuildSubagentDeepLinkInput,
  origin?: string,
  pathname?: string,
): string {
  const pairs: [string, string][] = [['conv', input.conversationId]];
  const runId = trimNonEmpty(input.managedRunId);
  const toolCallId = trimNonEmpty(input.toolCallId);
  if (input.kind === 'companion') {
    pairs.push(['subagent', 'companion']);
  } else if (input.kind === 'process' && toolCallId) {
    const processMsgId = toolCallId.startsWith('process:') ? toolCallId.slice('process:'.length) : toolCallId;
    if (processMsgId) pairs.push(['process', processMsgId]);
  } else if (runId) {
    pairs.push(['run', runId]);
  } else if (toolCallId) {
    pairs.push(['subagent', toolCallId]);
  }
  const thread = trimNonEmpty(input.threadId);
  if (thread) pairs.push(['thread', thread]);
  return formatQueryLink(resolveBaseUrl(origin, pathname), pairs);
}

export function parseWorkbenchDeepLink(search: string): ParsedWorkbenchDeepLink {
  if (!search) return EMPTY_PARSED_DEEP_LINK;
  try {
    const params = new URLSearchParams(search);
    const convId = trimNonEmpty(params.get('conv'));
    const msgId = trimNonEmpty(params.get('msg'));
    const threadId = trimNonEmpty(params.get('thread'));
    const subagentRaw = trimNonEmpty(params.get('subagent'));
    const runRaw = trimNonEmpty(params.get('run'));
    const process = trimNonEmpty(params.get('process'));
    const isCompanion = subagentRaw === 'companion';
    return {
      convId,
      msgId,
      threadId,
      subagentToolCallId: subagentRaw && !isCompanion ? subagentRaw : null,
      managedRunId: runRaw,
      isCompanion,
      ...(process ? { process } : {}),
    };
  } catch {
    return EMPTY_PARSED_DEEP_LINK;
  }
}

export function readConvIdFromSearch(search: string): string | null {
  return parseWorkbenchDeepLink(search).convId;
}

export function hasDeepLinkSubagentAnchor(target: ParsedWorkbenchDeepLink | null): boolean {
  return Boolean(target && (target.isCompanion || target.managedRunId || target.subagentToolCallId));
}

let pendingDeepLinkTarget: ParsedWorkbenchDeepLink | null = null;
const deepLinkListeners = new Set<() => void>();

function emitDeepLinkTarget(): void {
  for (const listener of deepLinkListeners) listener();
}

export function getPendingDeepLinkTarget(): ParsedWorkbenchDeepLink | null {
  return pendingDeepLinkTarget;
}

export function subscribeDeepLinkTarget(listener: () => void): () => void {
  deepLinkListeners.add(listener);
  return () => deepLinkListeners.delete(listener);
}

export function setPendingDeepLinkTarget(target: ParsedWorkbenchDeepLink | null): void {
  const next = target && target.convId && (target.msgId || target.process || hasDeepLinkSubagentAnchor(target)) ? target : null;
  if (pendingDeepLinkTarget === next) return;
  pendingDeepLinkTarget = next;
  emitDeepLinkTarget();
}

export function clearPendingMessageTarget(msgId?: string): void {
  if (!pendingDeepLinkTarget || !pendingDeepLinkTarget.msgId) return;
  if (msgId !== undefined && pendingDeepLinkTarget.msgId !== msgId) return;
  const next: ParsedWorkbenchDeepLink = { ...pendingDeepLinkTarget, msgId: null };
  pendingDeepLinkTarget = next.process || hasDeepLinkSubagentAnchor(next) ? next : null;
  emitDeepLinkTarget();
}

export function clearPendingProcessTarget(msgId?: string): void {
  if (!pendingDeepLinkTarget || !pendingDeepLinkTarget.process) return;
  if (msgId !== undefined && pendingDeepLinkTarget.process !== msgId) return;
  const { process: _cleared, ...rest } = pendingDeepLinkTarget;
  const next: ParsedWorkbenchDeepLink = rest;
  pendingDeepLinkTarget = next.msgId || hasDeepLinkSubagentAnchor(next) ? next : null;
  emitDeepLinkTarget();
}

export function clearPendingSubagentTarget(): void {
  if (!pendingDeepLinkTarget || !hasDeepLinkSubagentAnchor(pendingDeepLinkTarget)) return;
  const next: ParsedWorkbenchDeepLink = {
    ...pendingDeepLinkTarget,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: false,
  };
  pendingDeepLinkTarget = next.msgId || next.process ? next : null;
  emitDeepLinkTarget();
}
