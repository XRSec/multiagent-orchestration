/**
 * Purpose: Pure DOM-safe internal workbench deep-link parser, draft extractor/remover, and in-app navigation helper.
 * Context: Powers Cindy-style WorkbenchLinkChip rendering in MarkdownContent and ComposerLinkRefStrip in ComposerBar.
 * Exports/Usage: Export WorkbenchLinkKindLabel, ParsedInternalWorkbenchLink, parseInternalWorkbenchLink, extractInternalWorkbenchLinks, removeInternalWorkbenchLinkFromDraft, navigateToWorkbenchLink.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./deepLinks.ts.
 */
import {
  parseWorkbenchDeepLink,
  setPendingDeepLinkTarget,
  type ParsedWorkbenchDeepLink,
} from './deepLinks.ts';
import { parseMbotProtocolUrl } from './mbotProtocol.ts';
import { buildWorkbenchRouteUrl } from './workbenchRouter.ts';

export type WorkbenchLinkKindLabel = '会话' | '消息' | '过程' | '子代理' | '伴生理解'; // i18n-ignore

export interface ParsedInternalWorkbenchLink {
  readonly href: string;
  readonly convId: string;
  readonly msgId: string | null;
  readonly threadId: string | null;
  readonly processMsgId: string | null;
  readonly subagentToolCallId: string | null;
  readonly managedRunId: string | null;
  readonly isCompanion: boolean;
  readonly kindLabel: WorkbenchLinkKindLabel;
}

const HTTP_URL_RE = /^https?:\/\//i;
const MBOT_URL_RE = /^mbot:\/\//i;
const RELATIVE_QUERY_RE = /^(?:\?|\/(?!\/)[^?#]*\?)/;
const URL_TRAILING_PUNCT_RE = /[.,;:!?\]}]+$/;
const LINK_TOKEN_RE =
  /(?:```[\s\S]*?```|`[^`]+`|\[[^\]]*\]\(([^)\s]+)\)|(?:https?|mbot):\/\/[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+|(?:^|(?<=[\s(\[{（【\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]))\/?\?[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+)/g;

function extractSearchFromHref(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  try {
    if (HTTP_URL_RE.test(trimmed)) {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null;
      return parsed.search;
    }
    if (RELATIVE_QUERY_RE.test(trimmed)) {
      const parsed = new URL(trimmed, 'https://mbot.invalid');
      return parsed.search;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveLinkKindLabel(deep: ParsedWorkbenchDeepLink): WorkbenchLinkKindLabel {
  if (deep.isCompanion) return '伴生理解'; // i18n-ignore
  if (deep.subagentToolCallId || deep.managedRunId) return '子代理'; // i18n-ignore
  if (deep.process) return '过程'; // i18n-ignore
  if (deep.msgId) return '消息'; // i18n-ignore
  return '会话'; // i18n-ignore
}

function parseMbotChatWorkbenchLink(trimmed: string): ParsedInternalWorkbenchLink | null {
  const route = parseMbotProtocolUrl(trimmed);
  if (!route || route.kind !== 'chat') return null;
  const deep: ParsedWorkbenchDeepLink = {
    convId: route.convId,
    msgId: route.msgId,
    threadId: route.threadId,
    subagentToolCallId: route.subagentToolCallId,
    managedRunId: route.managedRunId,
    isCompanion: route.isCompanion,
    ...(route.process ? { process: route.process } : {}),
  };
  return {
    href: trimmed,
    convId: route.convId,
    msgId: route.msgId,
    threadId: route.threadId,
    processMsgId: route.process ?? null,
    subagentToolCallId: route.subagentToolCallId,
    managedRunId: route.managedRunId,
    isCompanion: route.isCompanion,
    kindLabel: resolveLinkKindLabel(deep),
  };
}

export function parseInternalWorkbenchLink(rawHref: string): ParsedInternalWorkbenchLink | null {
  const trimmed = rawHref.trim();
  if (MBOT_URL_RE.test(trimmed)) return parseMbotChatWorkbenchLink(trimmed);
  const search = extractSearchFromHref(trimmed);
  if (!search) return null;
  const deep = parseWorkbenchDeepLink(search);
  if (!deep.convId) return null;
  return {
    href: trimmed,
    convId: deep.convId,
    msgId: deep.msgId,
    threadId: deep.threadId,
    processMsgId: deep.process ?? null,
    subagentToolCallId: deep.subagentToolCallId,
    managedRunId: deep.managedRunId,
    isCompanion: deep.isCompanion,
    kindLabel: resolveLinkKindLabel(deep),
  };
}

function trimTrailingBareUrl(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (URL_TRAILING_PUNCT_RE.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')') {
      const slice = raw.slice(0, end);
      const opens = (slice.match(/\(/g) ?? []).length;
      const closes = (slice.match(/\)/g) ?? []).length;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

export function extractInternalWorkbenchLinks(text: string): ParsedInternalWorkbenchLink[] {
  if (!text) return [];
  const results: ParsedInternalWorkbenchLink[] = [];
  const seen = new Set<string>();
  LINK_TOKEN_RE.lastIndex = 0;
  let match = LINK_TOKEN_RE.exec(text);
  while (match !== null) {
    const token = match[0];
    if (!token.startsWith('`')) {
      const candidate = match[1] ? match[1].trim() : trimTrailingBareUrl(token);
      const parsed = parseInternalWorkbenchLink(candidate);
      if (parsed && !seen.has(parsed.href)) {
        seen.add(parsed.href);
        results.push(parsed);
      }
    }
    match = LINK_TOKEN_RE.exec(text);
  }
  return results;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tidyRemovedLinkLine(line: string, targetRe: RegExp): string | null {
  targetRe.lastIndex = 0;
  if (!targetRe.test(line)) return line;
  targetRe.lastIndex = 0;
  const cleaned = line.replace(targetRe, '').replace(/[ \t]{2,}/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function removeInternalWorkbenchLinkFromDraft(draft: string, href: string): string {
  const trimmedHref = href.trim();
  if (!draft || !trimmedHref) return draft;
  const escaped = escapeRegExp(trimmedHref);
  const targetRe = new RegExp(`\\[[^\\]]*\\]\\(\\s*${escaped}\\s*\\)|${escaped}(?![A-Za-z0-9_\\-~/%&=+#?])`, 'g');
  const nextLines: string[] = [];
  for (const line of draft.replace(/\r\n?/g, '\n').split('\n')) {
    const cleaned = tidyRemovedLinkLine(line, targetRe);
    if (cleaned !== null) nextLines.push(cleaned);
  }
  return nextLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildCanonicalWorkbenchUrl(parsed: ParsedInternalWorkbenchLink): string {
  return buildWorkbenchRouteUrl({
    kind: 'chat',
    convId: parsed.convId,
    threadId: parsed.threadId,
    msgId: parsed.msgId,
    subagentToolCallId: parsed.subagentToolCallId,
    managedRunId: parsed.managedRunId,
    isCompanion: parsed.isCompanion,
    ...(parsed.processMsgId ? { process: parsed.processMsgId } : {}),
  });
}

function resolveNavigationTargetUrl(parsed: ParsedInternalWorkbenchLink): string {
  return typeof window !== 'undefined' && Boolean(window.location)
    ? buildCanonicalWorkbenchUrl(parsed)
    : buildWorkbenchSearchParams(parsed);
}

export function buildWorkbenchSearchParams(parsed: ParsedInternalWorkbenchLink): string {
  const params = new URLSearchParams();
  params.set('conv', parsed.convId);
  if (parsed.msgId) params.set('msg', parsed.msgId);
  if (parsed.threadId) params.set('thread', parsed.threadId);
  if (parsed.processMsgId) params.set('process', parsed.processMsgId);
  if (parsed.isCompanion) params.set('subagent', 'companion');
  else if (parsed.subagentToolCallId) params.set('subagent', parsed.subagentToolCallId);
  if (parsed.managedRunId) params.set('run', parsed.managedRunId);
  return `?${params.toString()}`;
}

export function navigateToWorkbenchLink(parsed: ParsedInternalWorkbenchLink): void {
  if (typeof window === 'undefined') return;
  const nextUrl = resolveNavigationTargetUrl(parsed);
  window.history?.pushState?.(null, '', nextUrl);
  setPendingDeepLinkTarget({
    convId: parsed.convId,
    msgId: parsed.msgId,
    threadId: parsed.threadId,
    subagentToolCallId: parsed.subagentToolCallId,
    managedRunId: parsed.managedRunId,
    isCompanion: parsed.isCompanion,
    ...(parsed.processMsgId ? { process: parsed.processMsgId } : {}),
  });
  if (typeof window.dispatchEvent === 'function') {
    const event = typeof PopStateEvent === 'function' ? new PopStateEvent('popstate') : new Event('popstate');
    window.dispatchEvent(event);
  }
}
