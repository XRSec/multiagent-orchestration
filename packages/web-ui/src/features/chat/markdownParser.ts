/**
 * Purpose: Pure DOM-free Markdown AST parser, safe URL sanitizer, and lightweight code tokenizer.
 * Context: Powers safe React JSX rendering (no raw HTML injection) and Node >= 22.18 unit tests.
 * Exports/Usage: Export parseMarkdownBlocks, parseInlineSpans, tokenizeCodeLine, isSafeMarkdownHref, and AST types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export type MarkdownInlineSpan =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string; children?: MarkdownInlineSpan[] }
  | { type: 'italic'; text: string; children?: MarkdownInlineSpan[] }
  | { type: 'strike'; text: string; children?: MarkdownInlineSpan[] }
  | { type: 'code'; text: string }
  | { type: 'link'; label: string; href: string };

export type CodeTokenKind = 'keyword' | 'string' | 'number' | 'comment' | 'operator' | 'plain';

export interface CodeToken {
  kind: CodeTokenKind;
  value: string;
}

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null;

export type MarkdownBlock =
  | { type: 'heading'; depth: number; spans: MarkdownInlineSpan[] }
  | { type: 'paragraph'; spans: MarkdownInlineSpan[] }
  | { type: 'list'; ordered: boolean; items: MarkdownInlineSpan[][]; itemLevels?: number[] }
  | { type: 'blockquote'; lines: MarkdownInlineSpan[][] }
  | { type: 'code'; lang: string; code: string }
  | {
      type: 'table';
      headers: MarkdownInlineSpan[][];
      aligns: MarkdownTableAlign[];
      rows: MarkdownInlineSpan[][][];
    }
  | { type: 'hr' };

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const MBOT_AVATAR_SENTINEL_RE = /^mbot:\/\/avatar(?:\/|$)/i;
const SAFE_FILE_URI_RE = /^file:\/\/(?:localhost)?\//i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const BARE_URL_RE = /^(?:https?:\/\/|mbot:\/\/)(?:[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+)/i;
const URL_TRAILING_PUNCT_RE = /[.,;:!?\]}]+$/;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const MAX_INLINE_DEPTH = 4;

export function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  if (SAFE_FILE_URI_RE.test(trimmed)) return true;
  if (/^mbot:\/\//i.test(trimmed)) return !MBOT_AVATAR_SENTINEL_RE.test(trimmed);
  try {
    const parsed = new URL(trimmed, 'https://example.invalid');
    if (trimmed.includes(':')) {
      const scheme = trimmed.slice(0, trimmed.indexOf(':') + 1).toLowerCase();
      if (/^[a-z][a-z0-9+.-]*:$/.test(scheme)) return SAFE_URL_PROTOCOLS.has(scheme);
    }
    return SAFE_URL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

function trimTrailingBareUrl(raw: string): { readonly url: string; readonly trailing: string } {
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
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

function findBacktickClose(text: string, openIdx: number): { readonly content: string; readonly endIdx: number } | null {
  let tickLen = 0;
  while (openIdx + tickLen < text.length && text[openIdx + tickLen] === '`') tickLen += 1;
  let idx = openIdx + tickLen;
  while (idx < text.length) {
    if (text[idx] !== '`') {
      idx += 1;
      continue;
    }
    let runLen = 0;
    while (idx + runLen < text.length && text[idx + runLen] === '`') runLen += 1;
    if (runLen === tickLen) {
      let inner = text.slice(openIdx + tickLen, idx);
      if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
        inner = inner.slice(1, -1);
      }
      return inner.length > 0 ? { content: inner, endIdx: idx + runLen } : null;
    }
    idx += runLen;
  }
  return null;
}

function findMarkdownLinkEnd(text: string, openIdx: number): { readonly label: string; readonly href: string; readonly endIdx: number } | null {
  let labelEnd = openIdx + 1;
  while (labelEnd < text.length && text[labelEnd] !== ']' && text[labelEnd] !== '\n') {
    if (text[labelEnd] === '`') {
      const code = findBacktickClose(text, labelEnd);
      if (code) { labelEnd = code.endIdx; continue; }
    }
    labelEnd += 1;
  }
  if (labelEnd <= openIdx + 1 || text[labelEnd] !== ']' || text[labelEnd + 1] !== '(') return null;
  let depth = 1;
  let hrefIdx = labelEnd + 2;
  while (hrefIdx < text.length && text[hrefIdx] !== '\n' && depth > 0) {
    if (text[hrefIdx] === '(') depth += 1;
    else if (text[hrefIdx] === ')') depth -= 1;
    if (depth > 0) hrefIdx += 1;
  }
  if (depth !== 0 || hrefIdx <= labelEnd + 2) return null;
  return { label: text.slice(openIdx + 1, labelEnd), href: text.slice(labelEnd + 2, hrefIdx), endIdx: hrefIdx + 1 };
}

function isWordBoundaryOk(text: string, idx: number, isOpen: boolean): boolean {
  const neighbor = isOpen ? text[idx - 1] : text[idx];
  return !neighbor || !WORD_CHAR_RE.test(neighbor);
}

function findClosingDelimiter(
  text: string,
  openEnd: number,
  delim: string,
  wordBoundary: boolean,
  singleLine: boolean,
): number {
  let idx = openEnd;
  while (idx <= text.length - delim.length) {
    const ch = text[idx];
    if (singleLine && ch === '\n') return -1;
    if (ch === '`') {
      const code = findBacktickClose(text, idx);
      if (code) { idx = code.endIdx; continue; }
    }
    if (ch === '[') {
      const link = findMarkdownLinkEnd(text, idx);
      if (link) { idx = link.endIdx; continue; }
    }
    if (text.startsWith(delim, idx) && idx > openEnd) {
      const prevChar = text[idx - 1];
      const nextChar = text[idx + delim.length];
      const noSpaceEdge = delim.length > 1 || !/\s/.test(prevChar);
      const notExtraAsterisk = delim !== '*' || (prevChar !== '*' && nextChar !== '*');
      const boundaryOk = !wordBoundary || isWordBoundaryOk(text, idx + delim.length, false);
      if (noSpaceEdge && notExtraAsterisk && boundaryOk) return idx;
    }
    idx += 1;
  }
  return -1;
}

function tryMatchEmphasis(
  text: string,
  pos: number,
  depth: number,
): { readonly span: MarkdownInlineSpan; readonly endIdx: number } | null {
  if (depth >= MAX_INLINE_DEPTH) return null;
  const spec =
    text.startsWith('**', pos) ? { delim: '**', type: 'bold' as const, word: false, singleLine: false } :
    text.startsWith('__', pos) ? { delim: '__', type: 'bold' as const, word: true, singleLine: true } :
    text.startsWith('~~', pos) ? { delim: '~~', type: 'strike' as const, word: false, singleLine: true } :
    text[pos] === '*' ? { delim: '*', type: 'italic' as const, word: false, singleLine: true } :
    text[pos] === '_' ? { delim: '_', type: 'italic' as const, word: true, singleLine: true } :
    null;
  if (!spec) return null;
  if (spec.word && !isWordBoundaryOk(text, pos, true)) return null;
  const openEnd = pos + spec.delim.length;
  if (openEnd >= text.length) return null;
  if (spec.delim.length === 1 && /\s/.test(text[openEnd])) return null;
  const closeIdx = findClosingDelimiter(text, openEnd, spec.delim, spec.word, spec.singleLine);
  if (closeIdx < 0) return null;
  const inner = text.slice(openEnd, closeIdx);
  const children = parseInlineSpans(inner, depth + 1);
  const hasNested = children.length > 1 || (children.length === 1 && children[0].type !== 'text');
  return {
    span: hasNested ? { type: spec.type, text: inner, children } : { type: spec.type, text: inner },
    endIdx: closeIdx + spec.delim.length,
  };
}

function tryMatchInlineAt(
  text: string,
  pos: number,
  depth: number,
): { readonly span: MarkdownInlineSpan; readonly endIdx: number } | null {
  const ch = text[pos];
  if (ch === '`') {
    const code = findBacktickClose(text, pos);
    return code ? { span: { type: 'code', text: code.content }, endIdx: code.endIdx } : null;
  }
  if (ch === '[') {
    const link = findMarkdownLinkEnd(text, pos);
    if (!link) return null;
    const safe = isSafeMarkdownHref(link.href);
    return {
      span: safe ? { type: 'link', label: link.label, href: link.href.trim() } : { type: 'text', text: link.label },
      endIdx: link.endIdx,
    };
  }
  if (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M') {
    const urlMatch = BARE_URL_RE.exec(text.slice(pos));
    if (urlMatch) {
      const { url } = trimTrailingBareUrl(urlMatch[0]);
      if (url.length > 0 && isSafeMarkdownHref(url)) {
        return { span: { type: 'link', label: url, href: url }, endIdx: pos + url.length };
      }
    }
  }
  if (ch === '*' || ch === '_' || ch === '~') return tryMatchEmphasis(text, pos, depth);
  return null;
}

export function parseInlineSpans(text: string, depth = 0): MarkdownInlineSpan[] {
  if (!text) return [];
  const spans: MarkdownInlineSpan[] = [];
  let pos = 0;
  let plainStart = 0;
  while (pos < text.length) {
    const matched = tryMatchInlineAt(text, pos, depth);
    if (!matched) {
      pos += 1;
      continue;
    }
    if (pos > plainStart) spans.push({ type: 'text', text: text.slice(plainStart, pos) });
    spans.push(matched.span);
    pos = matched.endIdx;
    plainStart = pos;
  }
  if (plainStart < text.length) spans.push({ type: 'text', text: text.slice(plainStart) });
  return spans;
}

const CODE_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'default',
  'break', 'continue', 'import', 'export', 'from', 'type', 'interface', 'readonly', 'implements', 'void',
  'typeof', 'instanceof', 'keyof', 'as', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'new',
  'class', 'extends', 'true', 'false', 'null', 'undefined', 'def', 'None', 'True', 'False', 'in', 'not',
  'and', 'or', 'fn', 'pub', 'struct', 'impl', 'match', 'package', 'func', 'defer',
]);

const CODE_TOKEN_RE = /(\/\/.*$|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[{}()[\].,:;+\-*/=<>!&|?]+)/g;

function classifyCodeToken(raw: string, lang: string): CodeTokenKind {
  if (raw.startsWith('//') || (raw.startsWith('#') && lang !== 'css' && lang !== 'html')) return 'comment';
  if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`')) return 'string';
  if (/^\d/.test(raw)) return 'number';
  if (/^[A-Za-z_]/.test(raw)) return CODE_KEYWORDS.has(raw) ? 'keyword' : 'plain';
  return 'operator';
}

export function tokenizeCodeLine(line: string, lang = ''): CodeToken[] {
  if (!line) return [{ kind: 'plain', value: '' }];
  const normalizedLang = lang.trim().toLowerCase();
  const tokens: CodeToken[] = [];
  let lastIndex = 0;
  CODE_TOKEN_RE.lastIndex = 0;
  let match = CODE_TOKEN_RE.exec(line);
  while (match !== null) {
    if (match.index > lastIndex) tokens.push({ kind: 'plain', value: line.slice(lastIndex, match.index) });
    tokens.push({ kind: classifyCodeToken(match[0], normalizedLang), value: match[0] });
    lastIndex = match.index + match[0].length;
    match = CODE_TOKEN_RE.exec(line);
  }
  if (lastIndex < line.length) tokens.push({ kind: 'plain', value: line.slice(lastIndex) });
  return tokens;
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAlign(cell: string): MarkdownTableAlign {
  if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
  if (cell.endsWith(':')) return 'right';
  if (cell.startsWith(':')) return 'left';
  return null;
}

function parseFencedCodeBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const openInfo = lines[startIdx].trim().slice(3).trim();
  const lang = openInfo.split(/\s+/)[0] ?? '';
  const codeLines: string[] = [];
  let idx = startIdx + 1;
  while (idx < lines.length && !lines[idx].trim().startsWith('```')) {
    codeLines.push(lines[idx]);
    idx += 1;
  }
  if (idx < lines.length) idx += 1;
  return { block: { type: 'code', lang, code: codeLines.join('\n') }, nextIdx: idx };
}

function parseTableBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const headerCells = splitTableRow(lines[startIdx]);
  const aligns = splitTableRow(lines[startIdx + 1]).map(parseTableAlign);
  const rows: MarkdownInlineSpan[][][] = [];
  let idx = startIdx + 2;
  while (idx < lines.length && lines[idx].includes('|') && lines[idx].trim().length > 0) {
    rows.push(splitTableRow(lines[idx]).map((c) => parseInlineSpans(c)));
    idx += 1;
  }
  return { block: { type: 'table', headers: headerCells.map((c) => parseInlineSpans(c)), aligns, rows }, nextIdx: idx };
}

function normalizeTaskListMarker(itemText: string): string {
  if (/^\[[xX]\]\s+/.test(itemText)) return `☑ ${itemText.slice(4)}`;
  if (/^\[\s\]\s+/.test(itemText)) return `☐ ${itemText.slice(4)}`;
  return itemText;
}

function measureIndentWidth(rawIndent: string): number {
  return rawIndent.replace(/\t/g, '  ').length;
}

function parseListBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const ordered = /^\s*\d+\.\s+/.test(lines[startIdx]);
  const items: MarkdownInlineSpan[][] = [];
  const itemLevels: number[] = [];
  let baseIndent = -1;
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    const match = ordered ? /^(\s*)\d+\.\s+(.*)$/.exec(line) : /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (!match) break;
    const indent = measureIndentWidth(match[1]);
    if (baseIndent < 0) baseIndent = indent;
    const level = Math.min(4, Math.floor(Math.max(0, indent - baseIndent) / 2));
    items.push(parseInlineSpans(normalizeTaskListMarker(match[2])));
    itemLevels.push(level);
    idx += 1;
  }
  const hasNesting = itemLevels.some((l) => l > 0);
  return {
    block: hasNesting ? { type: 'list', ordered, items, itemLevels } : { type: 'list', ordered, items },
    nextIdx: idx,
  };
}

function parseBlockquoteBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const quoteLines: MarkdownInlineSpan[][] = [];
  let idx = startIdx;
  while (idx < lines.length && /^\s*>/.test(lines[idx])) {
    quoteLines.push(parseInlineSpans(lines[idx].replace(/^\s*>\s?/, '')));
    idx += 1;
  }
  return { block: { type: 'blockquote', lines: quoteLines }, nextIdx: idx };
}

function isBlockBoundary(lines: readonly string[], idx: number): boolean {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('```') || /^#{1,6}\s+/.test(trimmed)) return true;
  if (/^(-{3,}|\*{3,})$/.test(trimmed) || /^\s*>/.test(line) || /^\s*([-*+]|\d+\.)\s+/.test(line)) return true;
  return idx + 1 < lines.length && line.includes('|') && isTableSeparatorRow(lines[idx + 1]);
}

function parseParagraphBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const paraLines: string[] = [lines[startIdx]];
  let idx = startIdx + 1;
  while (idx < lines.length && !isBlockBoundary(lines, idx)) {
    paraLines.push(lines[idx]);
    idx += 1;
  }
  return { block: { type: 'paragraph', spans: parseInlineSpans(paraLines.join('\n')) }, nextIdx: idx };
}

function parseSingleBlock(lines: readonly string[], idx: number): { block: MarkdownBlock; nextIdx: number } {
  const trimmed = lines[idx].trim();
  if (trimmed.startsWith('```')) return parseFencedCodeBlock(lines, idx);
  const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
  if (headingMatch) {
    return {
      block: { type: 'heading', depth: headingMatch[1].length, spans: parseInlineSpans(headingMatch[2]) },
      nextIdx: idx + 1,
    };
  }
  if (/^(-{3,}|\*{3,})$/.test(trimmed)) return { block: { type: 'hr' }, nextIdx: idx + 1 };
  if (idx + 1 < lines.length && lines[idx].includes('|') && isTableSeparatorRow(lines[idx + 1])) {
    return parseTableBlock(lines, idx);
  }
  if (/^\s*>/.test(lines[idx])) return parseBlockquoteBlock(lines, idx);
  if (/^\s*([-*+]|\d+\.)\s+/.test(lines[idx])) return parseListBlock(lines, idx);
  return parseParagraphBlock(lines, idx);
}

export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  if (!content) return [];
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let idx = 0;
  while (idx < lines.length) {
    if (!lines[idx].trim()) {
      idx += 1;
      continue;
    }
    const parsed = parseSingleBlock(lines, idx);
    blocks.push(parsed.block);
    idx = parsed.nextIdx;
  }
  return blocks;
}
