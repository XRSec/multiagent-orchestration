/**
 * Purpose: Code-block and inline-backtick safe @partner and @partner@node mention parser for MBot conversations.
 * Context: Prevents false partner wakeups from @partnerId tokens inside fenced code blocks or inline backticks.
 * Exports/Usage: Export stripCodeFromMarkdown, parseQualifiedMentions, extractPartnerMentions, and resolveEffectivePostMessageMentions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */

const QUALIFIED_MENTION_RE = /(?<![a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})(?:@([a-zA-Z0-9][a-zA-Z0-9_-]{0,62}(?:\.[a-zA-Z0-9_-]+)*))?(?![a-zA-Z0-9_-]|@)/g;

export interface QualifiedMentionToken {
  readonly raw: string;
  readonly partnerId: string;
  readonly nodeQualifier?: string;
  readonly index: number;
}

function isAtLineStart(content: string, idx: number): boolean {
  let i = idx - 1;
  let spaces = 0;
  while (i >= 0 && (content[i] === ' ' || content[i] === '\t')) {
    spaces += 1;
    i -= 1;
  }
  return spaces <= 3 && (i < 0 || content[i] === '\n');
}

function matchFenceCloseLine(
  line: string,
  lineStart: number,
  lineEnd: number,
  closeRe: RegExp,
  strictLine: boolean,
): number {
  const match = closeRe.exec(line.replace(/\r$/, ''));
  if (!match) return -1;
  return strictLine ? lineEnd : lineStart + match[1].length;
}

function findFenceCloseEnd(content: string, bodyStart: number, ch: string, len: number, strictLine: boolean): number {
  const closeRe = strictLine
    ? new RegExp(`^[ \\t]{0,3}${ch}{${len},}[ \\t]*$`)
    : new RegExp(`^([ \\t]{0,3}${ch}{${len},})`);
  let pos = bodyStart;
  while (pos < content.length) {
    const nl = content.indexOf('\n', pos);
    const end = nl === -1 ? content.length : nl;
    const hit = matchFenceCloseLine(content.slice(pos, end), pos, end, closeRe, strictLine);
    if (hit !== -1) return hit;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return -1;
}

function findInlineBacktickEnd(content: string, fromIdx: number, len: number): number {
  const nl = content.indexOf('\n', fromIdx);
  const limit = nl === -1 ? content.length : nl;
  let i = fromIdx;
  while (i < limit) {
    if (content[i] !== '`') { i += 1; continue; }
    let run = 0;
    while (i + run < limit && content[i + run] === '`') run += 1;
    if (run === len) return i + run;
    i += run;
  }
  return -1;
}

function tryConsumeFencedCode(content: string, start: number, ch: string, len: number): number {
  const atStart = isAtLineStart(content, start);
  if (len < 3 || (!atStart && ch !== '`')) return -1;
  const nl = content.indexOf('\n', start + len);
  const lineEnd = nl === -1 ? content.length : nl;
  if (content.slice(start + len, lineEnd).includes(ch)) return -1;
  const closeEnd = nl === -1 ? -1 : findFenceCloseEnd(content, nl + 1, ch, len, atStart);
  if (closeEnd !== -1) return closeEnd;
  return atStart ? content.length : -1;
}

function consumeCodeSpan(content: string, start: number, ch: string, len: number): number {
  const fenceEnd = tryConsumeFencedCode(content, start, ch, len);
  if (fenceEnd !== -1) return fenceEnd;
  return ch === '`' ? findInlineBacktickEnd(content, start + len, len) : -1;
}

function processCodeSpans(content: string, preserveLength: boolean): string {
  if (!content) return '';
  let out = '';
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (ch !== '`' && ch !== '~') { out += ch; i += 1; continue; }
    let len = 0;
    while (i + len < content.length && content[i + len] === ch) len += 1;
    const spanEnd = consumeCodeSpan(content, i, ch, len);
    if (spanEnd !== -1) { out += preserveLength ? ' '.repeat(spanEnd - i) : ' '; i = spanEnd; continue; }
    out += content.slice(i, i + len);
    i += len;
  }
  return out;
}

export function stripCodeFromMarkdown(content: string): string {
  return processCodeSpans(content, false);
}

export interface MentionablePartner {
  readonly partnerId: string;
  readonly name?: string | null;
}

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const NAME_TRAILING_BOUNDARY = String.raw`(?=$|[\s,.;:!?，。；：！？)）\]】"'` + '`' + String.raw`<>])`;

function escapeRegexLiteral(value: string): string {
  return value.replace(REGEX_META_RE, '\\$&');
}

function collectDisplayNameMatches(
  cleaned: string,
  candidates: readonly MentionablePartner[],
): Array<{ index: number; partnerId: string }> {
  const ordered = [...candidates]
    .filter((c) => typeof c.name === 'string' && c.name.trim().length > 0)
    .sort((a, b) => (b.name?.trim().length ?? 0) - (a.name?.trim().length ?? 0));
  const hits: Array<{ index: number; partnerId: string }> = [];
  for (const candidate of ordered) {
    const label = candidate.name!.trim();
    const re = new RegExp(`(?<![a-zA-Z0-9._-])@${escapeRegexLiteral(label)}${NAME_TRAILING_BOUNDARY}`, 'gi');
    for (const match of cleaned.matchAll(re)) {
      if (typeof match.index === 'number') hits.push({ index: match.index, partnerId: candidate.partnerId });
    }
  }
  return hits;
}

export function parseQualifiedMentions(content: string): QualifiedMentionToken[] {
  if (!content) return [];
  const masked = processCodeSpans(content, true);
  const tokens: QualifiedMentionToken[] = [];
  for (const match of masked.matchAll(QUALIFIED_MENTION_RE)) {
    const partnerId = match[1]?.trim().toLowerCase();
    const rawQualifier = match[2]?.trim();
    if (!partnerId || typeof match.index !== 'number') continue;
    // Domain-style qualifiers containing a dot (e.g. @user@example.com) are emails, not node aliases/IDs.
    if (rawQualifier && rawQualifier.includes('.')) continue;
    const nodeQualifier = rawQualifier ? rawQualifier.toLowerCase() : undefined;
    tokens.push({
      raw: match[0],
      partnerId,
      ...(nodeQualifier ? { nodeQualifier } : {}),
      index: match.index,
    });
  }
  return tokens;
}

export function extractPartnerMentions(content: string): string[] {
  const found = new Set<string>();
  for (const token of parseQualifiedMentions(content)) {
    found.add(token.partnerId);
  }
  return [...found];
}

export function extractMemberPartnerMentions(
  content: string,
  candidates: readonly MentionablePartner[],
): string[] {
  if (!content || candidates.length === 0) return [];
  const cleaned = stripCodeFromMarkdown(content);
  const byLowerId = new Map<string, string>();
  for (const c of candidates) {
    const id = c.partnerId.trim();
    if (id) byLowerId.set(id.toLowerCase(), id);
  }
  const hits: Array<{ index: number; partnerId: string }> = [];
  for (const token of parseQualifiedMentions(content)) {
    const canonical = byLowerId.get(token.partnerId);
    if (canonical) hits.push({ index: token.index, partnerId: canonical });
  }
  hits.push(...collectDisplayNameMatches(cleaned, candidates));
  hits.sort((a, b) => a.index - b.index);
  const ordered = new Set<string>();
  for (const hit of hits) ordered.add(hit.partnerId);
  return [...ordered];
}

export function resolveEffectivePostMessageMentions(
  content: string,
  explicitMentions?: readonly string[],
  candidates?: readonly MentionablePartner[],
): string[] {
  if (explicitMentions && explicitMentions.length > 0) {
    const normalized = new Set<string>();
    for (const raw of explicitMentions) {
      const id = raw.trim().toLowerCase();
      if (id) normalized.add(id);
    }
    if (normalized.size > 0) return [...normalized];
  }
  const asciiMentions = extractPartnerMentions(content);
  if (!candidates || candidates.length === 0) return asciiMentions;
  const memberMentions = extractMemberPartnerMentions(content, candidates);
  const merged = new Set<string>(memberMentions.map((id) => id.toLowerCase()));
  for (const id of asciiMentions) merged.add(id);
  return [...merged];
}
