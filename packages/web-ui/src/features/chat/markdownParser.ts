/**
 * Purpose: Pure DOM-free Markdown AST parser, safe URL sanitizer, and lightweight code tokenizer.
 * Context: Powers safe React JSX rendering (no raw HTML injection) and Node >= 22.18 unit tests.
 * Exports/Usage: Export parseMarkdownBlocks, parseInlineSpans, tokenizeCodeLine, isSafeMarkdownHref, and AST types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export type MarkdownInlineSpan =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'strike'; text: string }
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
  | { type: 'list'; ordered: boolean; items: MarkdownInlineSpan[][] }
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

export function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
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

const INLINE_TOKEN_RE =
  /(`[^`]+`|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+|\*\*[^*]+\*\*|(?<![A-Za-z0-9_])__[^_\n]+__(?![A-Za-z0-9_])|~~[^~]+~~|\*[^*\n]+\*|(?<![A-Za-z0-9_])_[^_\n]+_(?![A-Za-z0-9_]))/g;

const URL_TRAILING_PUNCT_RE = /[.,;:!?\]}]+$/;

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

function parseMatchedToken(token: string): MarkdownInlineSpan {
  if (token.startsWith('`') && token.endsWith('`')) return { type: 'code', text: token.slice(1, -1) };
  if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
    return { type: 'bold', text: token.slice(2, -2) };
  }
  if (token.startsWith('~~') && token.endsWith('~~')) return { type: 'strike', text: token.slice(2, -2) };
  if ((token.startsWith('*') && token.endsWith('*')) || (token.startsWith('_') && token.endsWith('_'))) {
    return { type: 'italic', text: token.slice(1, -1) };
  }
  const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
  if (linkMatch) {
    const [, label, rawHref] = linkMatch;
    return isSafeMarkdownHref(rawHref) ? { type: 'link', label, href: rawHref.trim() } : { type: 'text', text: label };
  }
  return { type: 'text', text: token };
}

export function parseInlineSpans(text: string): MarkdownInlineSpan[] {
  if (!text) return [];
  const spans: MarkdownInlineSpan[] = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;
  let match = INLINE_TOKEN_RE.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) spans.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    const token = match[0];
    if (/^https?:\/\//i.test(token)) {
      const { url } = trimTrailingBareUrl(token);
      spans.push(isSafeMarkdownHref(url) ? { type: 'link', label: url, href: url } : { type: 'text', text: url });
      lastIndex = match.index + url.length;
      INLINE_TOKEN_RE.lastIndex = lastIndex;
    } else {
      spans.push(parseMatchedToken(token));
      lastIndex = match.index + token.length;
    }
    match = INLINE_TOKEN_RE.exec(text);
  }
  if (lastIndex < text.length) spans.push({ type: 'text', text: text.slice(lastIndex) });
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
    rows.push(splitTableRow(lines[idx]).map(parseInlineSpans));
    idx += 1;
  }
  return { block: { type: 'table', headers: headerCells.map(parseInlineSpans), aligns, rows }, nextIdx: idx };
}

function normalizeTaskListMarker(itemText: string): string {
  if (/^\[[xX]\]\s+/.test(itemText)) return `☑ ${itemText.slice(4)}`;
  if (/^\[\s\]\s+/.test(itemText)) return `☐ ${itemText.slice(4)}`;
  return itemText;
}

function parseListBlock(lines: readonly string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const ordered = /^\s*\d+\.\s+/.test(lines[startIdx]);
  const items: MarkdownInlineSpan[][] = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const match = ordered ? /^\s*\d+\.\s+(.*)$/.exec(lines[idx]) : /^\s*[-*+]\s+(.*)$/.exec(lines[idx]);
    if (!match) break;
    items.push(parseInlineSpans(normalizeTaskListMarker(match[1])));
    idx += 1;
  }
  return { block: { type: 'list', ordered, items }, nextIdx: idx };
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
