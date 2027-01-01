/**
 * Purpose: Pure DOM-free bidirectional tokenizer and serializer between plain composer drafts and TipTap JSON docs.
 * Context: Converts /skill, @partner, and mbot:// or ?conv= deep links into inline atomic chips with lossless round-trip.
 * Exports/Usage: Export ComposerTipTapNode, ComposerTipTapDoc, plainTextToTipTapDoc, tipTapDocToPlainText, plainOffsetToPmPos, pmPosToPlainOffset.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true), ./composerEditorHandle.ts, ./composerSkills.ts, ../../utils/workbenchLinkChip.ts.
 */
import type { DiscoveredSkillSummary } from '../../types/index.ts';
import { parseInternalWorkbenchLink } from '../../utils/workbenchLinkChip.ts';
import type { ComposerChipAttrs, ComposerChipContext } from './composerEditorHandle.ts';
import type { MentionCandidate } from './composerModel.ts';
import { collectQuoteMatches, isOffsetInsideRanges } from './composerQuoteTokenizer.ts';
import { formatSkillDisplayTitle, formatSkillSourceBadge } from './composerSkills.ts';

export interface ComposerTipTapNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: ComposerChipAttrs | Record<string, unknown>;
  readonly content?: readonly ComposerTipTapNode[];
}

export interface ComposerTipTapDoc { readonly type: 'doc'; readonly content: readonly ComposerTipTapNode[]; }
interface TextRange { readonly start: number; readonly end: number; }
interface TokenMatch extends TextRange { readonly attrs: ComposerChipAttrs; }

const LINK_CANDIDATE_RE =
  /\[([^\]]*)\]\(([^)\s]+)\)|(?:https?|mbot):\/\/[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+|(?:^|(?<=[\s(\[{（【\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]))\/?\?[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+/g;
const SKILL_TOKEN_RE = /(?:^|\s)\/([a-zA-Z0-9._-]+)/g;
const MENTION_TOKEN_RE = /(?:^|[^a-zA-Z0-9._-])@([^\s.,;:!?()[\]{}<>"'`/，。！？；：、）\]}]+)/g;
const TRAILING_BARE_PUNCT_RE = /[.,;:!?\]}]+$/;
const TRAILING_TOKEN_PUNCT_RE = /[.,;:!?]+$/;
const DELIMITER_AFTER_RE = /[\s.,;:!?)\]}，。！？；：、]/;

function isFenceStart(text: string, idx: number): boolean {
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t') && idx - i <= 4) i -= 1;
  return idx - 1 - i <= 3 && (i < 0 || text[i] === '\n');
}

function findFenceCloseEnd(text: string, bodyStart: number, ch: string, len: number, strictLine: boolean): number {
  const closeRe = strictLine ? new RegExp(`^[ \\t]{0,3}${ch}{${len},}[ \\t]*$`) : new RegExp(`^([ \\t]{0,3}${ch}{${len},})`);
  for (let pos = bodyStart; pos < text.length;) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    const match = closeRe.exec(text.slice(pos, end).replace(/\r$/, ''));
    if (match) return strictLine ? end : pos + match[1].length;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return -1;
}

function findInlineBacktickEnd(text: string, fromIdx: number, len: number): number {
  const nl = text.indexOf('\n', fromIdx);
  const limit = nl === -1 ? text.length : nl;
  for (let i = fromIdx; i < limit;) {
    if (text[i] !== '`') { i += 1; continue; }
    let run = 0;
    while (i + run < limit && text[i + run] === '`') run += 1;
    if (run === len) return i + run;
    i += run;
  }
  return -1;
}

function tryConsumeFencedCode(text: string, start: number, ch: string, len: number): number {
  const atStart = isFenceStart(text, start);
  if (len < 3 || (!atStart && ch !== '`')) return -1;
  const nl = text.indexOf('\n', start + len);
  const lineEnd = nl === -1 ? text.length : nl;
  if (text.slice(start + len, lineEnd).includes(ch)) return -1;
  const closeEnd = nl === -1 ? -1 : findFenceCloseEnd(text, nl + 1, ch, len, atStart);
  return closeEnd !== -1 ? closeEnd : atStart ? text.length : -1;
}

function findCodeExcludedRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch !== '`' && ch !== '~') { i += 1; continue; }
    let len = 0;
    while (i + len < text.length && text[i + len] === ch) len += 1;
    const end = tryConsumeFencedCode(text, i, ch, len);
    const hitEnd = end !== -1 ? end : ch === '`' ? findInlineBacktickEnd(text, i + len, len) : -1;
    if (hitEnd !== -1) { ranges.push({ start: i, end: hitEnd }); i = hitEnd; }
    else i += len;
  }
  return ranges;
}

function overlapsAny(start: number, end: number, ranges: readonly TextRange[]): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

function isActivelyEdited(text: string, tokenStart: number, tokenEnd: number, activeCursorOffset?: number): boolean {
  if (activeCursorOffset === undefined || activeCursorOffset <= tokenStart || activeCursorOffset > tokenEnd) return false;
  return !(tokenEnd < text.length && DELIMITER_AFTER_RE.test(text[tokenEnd]));
}

function trimTrailingBareUrl(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (TRAILING_BARE_PUNCT_RE.test(ch)) { end -= 1; continue; }
    if (ch === ')') {
      const slice = raw.slice(0, end);
      if ((slice.match(/\)/g) ?? []).length > (slice.match(/\(/g) ?? []).length) { end -= 1; continue; }
    }
    break;
  }
  return raw.slice(0, end);
}

function resolveLinkLabel(convId: string, conversations: ComposerChipContext['conversations'], explicitLabel?: string): string {
  const cleanExplicit = explicitLabel?.trim();
  if (cleanExplicit && !parseInternalWorkbenchLink(cleanExplicit)) return cleanExplicit;
  const cleanTitle = conversations?.find((c) => c.id === convId)?.title?.trim();
  return cleanTitle || convId.slice(0, 12);
}

function resolveLinkMatch(match: RegExpMatchArray, ctx: ComposerChipContext, codeRanges: readonly TextRange[]): TokenMatch | null {
  const start = match.index ?? 0;
  const isMd = match[2] !== undefined;
  const raw = isMd ? match[0] : trimTrailingBareUrl(match[0]);
  const end = start + raw.length;
  if (!raw || overlapsAny(start, end, codeRanges)) return null;
  const parsed = parseInternalWorkbenchLink(isMd ? match[2].trim() : raw);
  if (!parsed) return null;
  return {
    start, end,
    attrs: {
      kind: 'link', raw, id: parsed.convId, convId: parsed.convId, href: parsed.href,
      ...(parsed.msgId ? { messageId: parsed.msgId } : {}),
      label: resolveLinkLabel(parsed.convId, ctx.conversations, isMd ? match[1] : undefined),
    },
  };
}

function collectLinkMatches(text: string, ctx: ComposerChipContext, codeRanges: readonly TextRange[]): TokenMatch[] {
  const matches: TokenMatch[] = [];
  LINK_CANDIDATE_RE.lastIndex = 0;
  for (const match of text.matchAll(LINK_CANDIDATE_RE)) {
    const token = resolveLinkMatch(match, ctx, codeRanges);
    if (token) matches.push(token);
  }
  return matches;
}

function resolveSkillMatch(rawBody: string, skillMap: ReadonlyMap<string, DiscoveredSkillSummary>) {
  const exact = skillMap.get(rawBody.toLowerCase());
  if (exact) return { body: rawBody, skill: exact };
  const stripped = rawBody.replace(TRAILING_TOKEN_PUNCT_RE, '');
  if (!stripped || stripped === rawBody) return null;
  const trimmedSkill = skillMap.get(stripped.toLowerCase());
  return trimmedSkill ? { body: stripped, skill: trimmedSkill } : null;
}

function buildSkillLookup(skills: readonly DiscoveredSkillSummary[]): Map<string, DiscoveredSkillSummary> {
  const map = new Map<string, DiscoveredSkillSummary>();
  for (const s of skills) if (!map.has(s.id.toLowerCase())) map.set(s.id.toLowerCase(), s);
  return map;
}

function collectSkillMatches(text: string, ctx: ComposerChipContext, blocked: readonly TextRange[], activeCursorOffset?: number): TokenMatch[] {
  if (ctx.skills.length === 0) return [];
  const skillMap = buildSkillLookup(ctx.skills);
  const matches: TokenMatch[] = [];
  SKILL_TOKEN_RE.lastIndex = 0;
  for (const match of text.matchAll(SKILL_TOKEN_RE)) {
    const slashIdx = (match.index ?? 0) + (match[0].startsWith('/') ? 0 : 1);
    const resolved = resolveSkillMatch(match[1], skillMap);
    if (!resolved) continue;
    const end = slashIdx + 1 + resolved.body.length;
    if (text[end] === '/' || overlapsAny(slashIdx, end, blocked) || isActivelyEdited(text, slashIdx, end, activeCursorOffset)) continue;
    matches.push({
      start: slashIdx, end,
      attrs: {
        kind: 'skill', raw: text.slice(slashIdx, end), id: resolved.skill.id, label: formatSkillDisplayTitle(resolved.skill),
        sourceLabel: formatSkillSourceBadge(resolved.skill.source), description: resolved.skill.description,
      },
    });
  }
  return matches;
}

function buildMentionLookup(candidates: readonly MentionCandidate[]): Map<string, MentionCandidate> {
  const map = new Map<string, MentionCandidate>();
  for (const c of candidates) if (!map.has(c.id.toLowerCase())) map.set(c.id.toLowerCase(), c);
  for (const c of candidates) {
    const key = c.label.replace(/^@/, '').trim().toLowerCase();
    if (key && !map.has(key)) map.set(key, c);
  }
  return map;
}

function collectMentionMatches(text: string, ctx: ComposerChipContext, blocked: readonly TextRange[], activeCursorOffset?: number): TokenMatch[] {
  if (ctx.mentionCandidates.length === 0) return [];
  const lookup = buildMentionLookup(ctx.mentionCandidates);
  const matches: TokenMatch[] = [];
  MENTION_TOKEN_RE.lastIndex = 0;
  for (const match of text.matchAll(MENTION_TOKEN_RE)) {
    const atIdx = (match.index ?? 0) + (match[0].startsWith('@') ? 0 : 1);
    const candidate = lookup.get(match[1].toLowerCase());
    if (!candidate) continue;
    const end = atIdx + 1 + match[1].length;
    if (overlapsAny(atIdx, end, blocked) || isActivelyEdited(text, atIdx, end, activeCursorOffset)) continue;
    matches.push({ start: atIdx, end, attrs: { kind: 'mention', raw: text.slice(atIdx, end), id: candidate.id, label: candidate.label } });
  }
  return matches;
}

function buildParagraphForLine(text: string, lineStart: number, lineEnd: number, tokens: readonly TokenMatch[], cursor: { idx: number }): ComposerTipTapNode {
  const content: ComposerTipTapNode[] = [];
  let pos = lineStart;
  while (cursor.idx < tokens.length && tokens[cursor.idx].end <= lineEnd) {
    const tok = tokens[cursor.idx];
    if (tok.start > pos) content.push({ type: 'text', text: text.slice(pos, tok.start) });
    content.push({ type: 'composerChip', attrs: tok.attrs });
    pos = tok.end;
    cursor.idx += 1;
  }
  if (pos < lineEnd) content.push({ type: 'text', text: text.slice(pos, lineEnd) });
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
}

export function plainTextToTipTapDoc(
  text: string,
  ctx: ComposerChipContext,
  options?: { readonly activeCursorOffset?: number },
): ComposerTipTapDoc {
  if (!text) return { type: 'doc', content: [{ type: 'paragraph' }] };
  const codeRanges = findCodeExcludedRanges(text);
  const quoteMatches = collectQuoteMatches(text, codeRanges, options?.activeCursorOffset);
  const linkBlocked = [...codeRanges, ...quoteMatches];
  const linkMatches = collectLinkMatches(text, ctx, linkBlocked);
  const skillBlocked = [...linkBlocked, ...linkMatches];
  const skillMatches = collectSkillMatches(text, ctx, skillBlocked, options?.activeCursorOffset);
  const mentionMatches = collectMentionMatches(text, ctx, [...skillBlocked, ...skillMatches], options?.activeCursorOffset);
  const allTokens = [...quoteMatches, ...linkMatches, ...skillMatches, ...mentionMatches].sort((a, b) => a.start - b.start);
  const paragraphs: ComposerTipTapNode[] = [];
  const tokenCursor = { idx: 0 };
  let lineStart = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || (text[i] === '\n' && !isOffsetInsideRanges(i, allTokens))) {
      paragraphs.push(buildParagraphForLine(text, lineStart, i, allTokens, tokenCursor));
      lineStart = i + 1;
    }
  }
  return { type: 'doc', content: paragraphs };
}

function getChildNodes(node: unknown): readonly unknown[] {
  if (!node || typeof node !== 'object') return [];
  const content = (node as { content?: unknown }).content;
  if (Array.isArray(content)) return content;
  const inner = content && typeof content === 'object' ? (content as { content?: unknown }).content : undefined;
  return Array.isArray(inner) ? inner : [];
}

function getNodeTypeName(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const t = (node as { type?: unknown }).type;
  if (typeof t === 'string') return t;
  return t && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string' ? (t as { name: string }).name : '';
}

function readChipRaw(node: unknown): string {
  const raw = (node as { attrs?: { raw?: unknown } }).attrs?.raw;
  return raw !== undefined ? String(raw) : '';
}

function getInlineNodeSizes(node: unknown): { readonly plainLen: number; readonly pmLen: number; readonly isText: boolean } {
  const name = getNodeTypeName(node);
  if (name === 'text') {
    const text = (node as { text?: unknown }).text;
    const len = typeof text === 'string' ? text.length : 0;
    return { plainLen: len, pmLen: len, isText: true };
  }
  if (name === 'hardBreak') return { plainLen: 1, pmLen: 1, isText: false };
  if (name === 'composerChip') return { plainLen: readChipRaw(node).length, pmLen: 1, isText: false };
  return { plainLen: 0, pmLen: 0, isText: false };
}

function serializeInlineNode(node: unknown): string {
  const name = getNodeTypeName(node);
  if (name === 'text') return typeof (node as { text?: unknown }).text === 'string' ? (node as { text: string }).text : '';
  if (name === 'composerChip') return readChipRaw(node);
  return name === 'hardBreak' ? '\n' : '';
}

export function tipTapDocToPlainText(
  doc: ComposerTipTapDoc | { type?: string | { name?: string }; content?: readonly unknown[] | { content?: readonly unknown[] } },
): string {
  const blocks = getChildNodes(doc);
  return blocks.length === 0 ? '' : blocks.map((b) => getChildNodes(b).map(serializeInlineNode).join('')).join('\n');
}

function mapInlineChildHit(child: unknown, target: number, state: { plain: number; pm: number }, toPm: boolean): number | null {
  const { plainLen, pmLen, isText } = getInlineNodeSizes(child);
  if (pmLen === 0) return null;
  const inBase = toPm ? state.plain : state.pm;
  const outBase = toPm ? state.pm : state.plain;
  if (target <= inBase + (toPm ? plainLen : pmLen)) {
    if (isText) return outBase + (target - inBase);
    return target <= inBase ? outBase : outBase + (toPm ? pmLen : plainLen);
  }
  state.plain += plainLen; state.pm += pmLen;
  return null;
}

function mapBlockPosition(block: unknown, target: number, state: { plain: number; pm: number }, toPm: boolean): number | null {
  state.pm += 1;
  if (target <= (toPm ? state.plain : state.pm)) return toPm ? state.pm : state.plain;
  for (const child of getChildNodes(block)) {
    const hit = mapInlineChildHit(child, target, state, toPm);
    if (hit !== null) return hit;
  }
  return target <= (toPm ? state.plain : state.pm) ? (toPm ? state.pm : state.plain) : null;
}

function advanceBlockSeparator(clamped: number, state: { plain: number; pm: number }, toPm: boolean): number | null {
  if (toPm) {
    if (clamped <= state.plain + 1) return state.pm + 1;
    state.plain += 1;
    return null;
  }
  if (clamped <= state.pm) return state.plain;
  state.plain += 1;
  return clamped <= state.pm + 1 ? state.plain : null;
}

function mapDocBoundary(doc: unknown, target: number, toPm: boolean): number {
  const blocks = getChildNodes(doc);
  if (blocks.length === 0) return 0;
  const clamped = Math.max(0, target);
  const state = { plain: 0, pm: 0 };
  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const hit = mapBlockPosition(blocks[bIdx], clamped, state, toPm);
    if (hit !== null) return hit;
    state.pm += 1;
    if (bIdx < blocks.length - 1) {
      const sepHit = advanceBlockSeparator(clamped, state, toPm);
      if (sepHit !== null) return sepHit;
    }
  }
  return toPm ? Math.max(1, state.pm - 1) : state.plain;
}

export function plainOffsetToPmPos(doc: unknown, plainOffset: number): number { return mapDocBoundary(doc, plainOffset, true); }
export function pmPosToPlainOffset(doc: unknown, pmPos: number): number { return mapDocBoundary(doc, pmPos, false); }
