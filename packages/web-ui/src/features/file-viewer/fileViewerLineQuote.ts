/**
 * Purpose: Pure helpers to build, serialize, and parse structured file line-selection quotes for composer chips and chat code cards.
 * Context: Powers T3Code-style line-range citations from FileViewerCodeView to ComposerLinkRefStrip and MarkdownContent.
 * Exports/Usage: Export FileLineQuote, buildFileLineQuote, serializeFileLineQuote, parseFileLineQuote, and metadata helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export interface FileLineQuote {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly language: string;
  readonly snippet: string;
}

export interface BuildFileLineQuoteInput {
  readonly path: string;
  readonly startLine: number;
  readonly endLine?: number;
  readonly language?: string;
  readonly snippet?: string;
  readonly lines?: readonly string[];
}

export interface ParsedFileLineQuoteMeta {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly language: string;
  readonly body: string;
}

const LOC_RANGE_RE = /^(.+?):L?(\d+)(?:-L?(\d+))?$/;
const FENCE_TITLE_RE = /(?:^|\s)title=(?:"([^"]+)"|'([^']+)')/;
const FENCE_OPEN_RE = /^(`{3,})([^\n]*)\n([\s\S]*)$/;
const COMMENT_QUOTE_RE = /^(?:\/\/|#)\s*@quote\s+([^\s]+)\s*$/;
const BLOCK_COMMENT_QUOTE_RE = /^(?:\/\*|<!--)\s*@quote\s+([^\s]+)\s*(?:\*\/|-->)\s*$/;

function normalizeLineNo(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
}

function inferLanguageFromPath(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return 'text';
  const ext = filePath.slice(dot + 1).toLowerCase();
  return ext || 'text';
}

export function formatQuoteRangeTag(startLine: number, endLine: number): string {
  const s = normalizeLineNo(startLine, 1);
  const e = Math.max(s, normalizeLineNo(endLine, s));
  return s === e ? `L${s}` : `L${s}-L${e}`;
}

export function formatQuoteLocationLabel(path: string, startLine: number, endLine: number): string {
  return `${path.trim()}:${formatQuoteRangeTag(startLine, endLine)}`;
}

export function buildFileLineQuote(input: BuildFileLineQuoteInput): FileLineQuote | null {
  const cleanPath = input.path.trim();
  if (!cleanPath) return null;
  const lineA = normalizeLineNo(input.startLine, 1);
  const lineB = normalizeLineNo(input.endLine, lineA);
  const startLine = Math.min(lineA, lineB);
  const endLine = Math.max(lineA, lineB);
  const snippet = input.snippet ?? (input.lines ? input.lines.slice(startLine - 1, endLine).join('\n') : '');
  const language = (input.language?.trim().toLowerCase() ?? '') || inferLanguageFromPath(cleanPath);
  return { path: cleanPath, startLine, endLine, language, snippet };
}

function pickFenceMarker(snippet: string): string {
  const matches = snippet.match(/`+/g);
  const maxRun = matches ? matches.reduce((max, run) => Math.max(max, run.length), 2) : 2;
  return '`'.repeat(maxRun + 1);
}

export function serializeFileLineQuote(quote: FileLineQuote): string {
  const lang = quote.language.trim() || 'text';
  const loc = formatQuoteLocationLabel(quote.path, quote.startLine, quote.endLine).replace(/"/g, '\\"');
  const fence = pickFenceMarker(quote.snippet);
  return `${fence}${lang} title="${loc}"\n${quote.snippet}\n${fence}`;
}

export function parseQuoteLocationSpec(spec: string): { path: string; startLine: number; endLine: number } | null {
  const match = LOC_RANGE_RE.exec(spec.trim());
  if (!match) return null;
  const filePath = match[1]?.trim() ?? '';
  const rawStart = Number.parseInt(match[2] ?? '', 10);
  const rawEnd = match[3] ? Number.parseInt(match[3], 10) : rawStart;
  if (!filePath || !Number.isFinite(rawStart) || rawStart < 1 || !Number.isFinite(rawEnd) || rawEnd < rawStart) return null;
  return { path: filePath, startLine: rawStart, endLine: rawEnd };
}

function extractQuoteHeaderComment(code: string): { spec: string; body: string } | null {
  const lines = code.split(/\r?\n/);
  const first = lines[0]?.trim() ?? '';
  const m = COMMENT_QUOTE_RE.exec(first) ?? BLOCK_COMMENT_QUOTE_RE.exec(first);
  return m?.[1] ? { spec: m[1], body: lines.slice(1).join('\n') } : null;
}

export function parseFileLineQuoteMeta(fenceInfoOrLang: string, code: string): ParsedFileLineQuoteMeta | null {
  const info = fenceInfoOrLang.trim();
  const langToken = (info.split(/\s+/)[0] ?? '').toLowerCase() || 'text';
  const titleMatch = FENCE_TITLE_RE.exec(info);
  const titleSpec = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').replace(/\\"/g, '"');
  if (titleSpec) {
    const loc = parseQuoteLocationSpec(titleSpec);
    if (loc) return { ...loc, language: langToken, body: code };
  }
  const commentHeader = extractQuoteHeaderComment(code);
  const loc = commentHeader ? parseQuoteLocationSpec(commentHeader.spec) : null;
  return loc && commentHeader ? { ...loc, language: langToken, body: commentHeader.body } : null;
}

export function parseFileLineQuote(markdownBlock: string): FileLineQuote | null {
  const open = FENCE_OPEN_RE.exec(markdownBlock.trim());
  if (!open) return null;
  const [, fence, info, rest] = open;
  const lines = rest.split(/\r?\n/);
  let closeIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]?.trim() === fence) { closeIdx = i; break; }
  }
  if (closeIdx < 0) return null;
  const parsed = parseFileLineQuoteMeta(info, lines.slice(0, closeIdx).join('\n'));
  return parsed ? { path: parsed.path, startLine: parsed.startLine, endLine: parsed.endLine, language: parsed.language, snippet: parsed.body } : null;
}
