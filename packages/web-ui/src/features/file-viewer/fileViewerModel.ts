/**
 * Purpose: Pure DOM-free file reference parsing, tool-call file extraction, CSV parser, and line search helpers.
 * Context: Consumed by GlobalFileViewerHost, MarkdownContent, TrajectoryTree, and Node >= 22.18 unit tests.
 * Exports/Usage: Export parseFileReference, formatFileChipLabel, isInlineFileChipCandidate, splitCandidatePath, extractToolCallFileTarget, extractEditedPathsFromTurn, parseCsvRows, findLineMatches, formatFileSize.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import type { ActivePartnerTurn, NormalizedToolCall } from '../../types/index.ts';

export interface ParsedFileReference {
  filePath: string;
  line?: number;
}

const DISALLOWED_SCHEMES = /^(?:https?|mailto|tel|data|javascript|blob):/i;
const PROTOCOL_OR_URL_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|mailto:|tel:|data:|javascript:|blob:)/i;
const VERSION_STRING_RE = /^v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9.-]+)?$/i;
const DISALLOWED_CHARS = /[\r\n\t"'`<>*?$]|&&|\|\||=>|[(){}[\]]/;
const EXTENSIONLESS_FILENAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'procfile', 'gemfile', 'rakefile', 'justfile', 'vagrantfile',
]);
const BARE_EXTENSIONLESS_FILENAMES = new Set([
  'makefile', 'dockerfile', 'license', 'procfile', 'gemfile', 'rakefile', 'justfile', 'vagrantfile',
]);
const BARE_FILENAME_BLOCKLIST = new Set([
  'node.js', 'next.js', 'vue.js', 'react.js', 'nuxt.js', 'express.js', 'three.js', 'chart.js',
  'd3.js', 'p5.js', 'alpine.js', 'solid.js', 'ember.js', 'svelte.js', 'backbone.js', 'angular.js',
  'socket.io', 'gate.io', 'bun.sh', 'deno.land', 'example.com', 'github.com', 'localhost.localdomain',
]);
const DISALLOWED_DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'dev', 'app', 'ai', 'co', 'cn', 'gov', 'edu', 'xyz', 'me', 'gg', 'tv', 'uk', 'de', 'jp',
]);
const KNOWN_FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'md', 'mdx', 'json', 'jsonc', 'jsonl',
  'yaml', 'yml', 'toml', 'ini', 'env', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg', 'sql',
  'sh', 'bash', 'zsh', 'py', 'rs', 'go', 'java', 'kt', 'rb', 'php', 'c', 'h', 'cpp', 'hpp', 'cs',
  'swift', 'txt', 'csv', 'tsv', 'log', 'lock', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'prisma', 'graphql', 'gql', 'proto', 'vue', 'svelte', 'astro', 'conf', 'cfg', 'plist', 'gradle', 'properties',
]);
const FILE_TOOL_PATH_KEYS = [
  'path', 'Path', 'file_path', 'filePath', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'file', 'File', 'uri', 'URI',
] as const;
const FILE_TOOL_LINE_KEYS = ['start_line', 'StartLine', 'line', 'Line', 'lineNumber', 'line_number'] as const;

function parsePositiveLine(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : undefined;
}

function splitPathAndLineSuffix(rawPath: string): { candidate: string; line?: number } {
  const hashMatch = /^(.*?)#L(\d+)(?:-L?\d+)?(?:C\d+)?$/i.exec(rawPath);
  if (hashMatch && hashMatch[1]) {
    return { candidate: hashMatch[1], line: parsePositiveLine(hashMatch[2]) };
  }
  const colonMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(rawPath);
  if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
    return { candidate: colonMatch[1], line: parsePositiveLine(colonMatch[2]) };
  }
  return { candidate: rawPath };
}

function parseFileUri(raw: string): ParsedFileReference | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'file:') return null;
    let pathname = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    const hashLine = /^#L(\d+)/i.exec(parsed.hash);
    if (hashLine) {
      const line = parsePositiveLine(hashLine[1]);
      return pathname ? { filePath: pathname, ...(line !== undefined ? { line } : {}) } : null;
    }
    const split = splitPathAndLineSuffix(pathname);
    return split.candidate ? { filePath: split.candidate, ...(split.line !== undefined ? { line: split.line } : {}) } : null;
  } catch {
    return null;
  }
}

function hasValidFileExtensionOrName(baseName: string): boolean {
  if (!baseName || baseName === '.' || baseName === '..') return false;
  if (EXTENSIONLESS_FILENAMES.has(baseName.toLowerCase())) return true;
  if (/^\.[A-Za-z0-9_-]{2,}$/.test(baseName)) return true;
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) return false;
  const ext = baseName.slice(dotIdx + 1);
  return /^[A-Za-z0-9]{1,10}$/.test(ext) && /[A-Za-z]/.test(ext);
}

function isPlausibleLocalPath(candidate: string): boolean {
  if (!candidate || candidate.startsWith('-') || candidate.endsWith('/')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(candidate)) return false;
  const normalized = candidate.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  if (!baseName || baseName === '.' || baseName === '..') return false;
  if (/\s/.test(candidate) && !(normalized.includes('/') && hasValidFileExtensionOrName(baseName))) return false;
  const hasRootPrefix = /^(?:\/|\.\/|\.\.\/|~\/|[A-Za-z]:\/)/.test(normalized);
  if (hasRootPrefix) return true;
  return hasValidFileExtensionOrName(baseName);
}

export function parseFileReference(raw: string): ParsedFileReference | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || DISALLOWED_SCHEMES.test(trimmed) || DISALLOWED_CHARS.test(trimmed)) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) return parseFileUri(trimmed);
  const { candidate, line } = splitPathAndLineSuffix(trimmed);
  if (!isPlausibleLocalPath(candidate)) return null;
  return { filePath: candidate, ...(line !== undefined ? { line } : {}) };
}

function stripSurroundingQuotes(raw: string): string {
  return raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

export function formatFileChipLabel(ref: ParsedFileReference): string {
  const normalized = stripSurroundingQuotes(ref.filePath).replace(/\\/g, '/').replace(/\/+$/, '');
  const lastSlash = normalized.lastIndexOf('/');
  const base = stripSurroundingQuotes(lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized);
  const label = base || normalized || ref.filePath;
  return ref.line !== undefined ? `${label}:${ref.line}` : label;
}

function isBareFilenameChipCandidate(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  if (BARE_FILENAME_BLOCKLIST.has(lower) || VERSION_STRING_RE.test(lower)) return false;
  if (BARE_EXTENSIONLESS_FILENAMES.has(lower)) return true;
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === lower.length - 1) return false;
  const ext = lower.slice(dotIdx + 1);
  return !DISALLOWED_DOMAIN_TLDS.has(ext) && KNOWN_FILE_EXTENSIONS.has(ext);
}

function isSingleSegmentRootDirOrRoute(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.startsWith('/') || normalized.indexOf('/', 1) !== -1) return false;
  return !hasValidFileExtensionOrName(normalized.slice(1));
}

export function isInlineFileChipCandidate(
  rawText: string,
  ref: ParsedFileReference | null,
): ref is ParsedFileReference {
  if (!ref) return false;
  const trimmed = rawText.trim();
  if (!trimmed || PROTOCOL_OR_URL_RE.test(trimmed) || PROTOCOL_OR_URL_RE.test(ref.filePath)) return false;
  if (VERSION_STRING_RE.test(trimmed) || VERSION_STRING_RE.test(ref.filePath)) return false;
  if (ref.line === undefined && isSingleSegmentRootDirOrRoute(ref.filePath)) return false;
  const hasPathPrefix =
    ref.filePath.includes('/') ||
    ref.filePath.includes('\\') ||
    ref.filePath.startsWith('~/') ||
    ref.filePath.startsWith('./') ||
    ref.filePath.startsWith('../');
  if (hasPathPrefix || ref.line !== undefined) return true;
  return isBareFilenameChipCandidate(ref.filePath);
}

export function splitCandidatePath(relativePath: string): { name: string; dir: string } {
  const normalized = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx < 0) return { name: normalized, dir: '' };
  const name = normalized.slice(slashIdx + 1);
  const dir = slashIdx === 0 ? '/' : normalized.slice(0, slashIdx);
  return { name: name || normalized, dir };
}

function isFileOperationTool(call: NormalizedToolCall, editOnly: boolean): boolean {
  const key = `${call.toolName} ${call.canonicalName}`.toLowerCase();
  if (/\b(?:read_url_content|search_web|grep_search|find_by_name|list_dir|run_command|bash)\b/.test(key)) {
    return false;
  }
  if (editOnly) {
    return /(?:edit|write|create|patch|replace)/.test(key) && !/(?:^|_)read(?:_|$)|view/.test(key);
  }
  return /(?:read|view|edit|write|create|patch|replace|file)/.test(key);
}

function pickFirstStringArg(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function pickFirstPositiveInt(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val;
    if (typeof val === 'string') {
      const parsed = parsePositiveLine(val.trim());
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

export function extractToolCallFileTarget(call: NormalizedToolCall): ParsedFileReference | null {
  if (!isFileOperationTool(call, false)) return null;
  const rawPath = stripSurroundingQuotes(pickFirstStringArg(call.arguments, FILE_TOOL_PATH_KEYS));
  if (!rawPath || DISALLOWED_SCHEMES.test(rawPath)) return null;
  const explicitLine = pickFirstPositiveInt(call.arguments, FILE_TOOL_LINE_KEYS);
  const parsed = parseFileReference(rawPath);
  const filePath = parsed?.filePath ?? rawPath;
  const line = explicitLine ?? parsed?.line;
  return { filePath, ...(line !== undefined ? { line } : {}) };
}

export function extractEditedPathsFromTurn(turn: ActivePartnerTurn): string[] {
  const seen = new Set<string>();
  const orderedIds = turn.toolCallOrder.length > 0 ? turn.toolCallOrder : Object.keys(turn.toolCalls);
  for (const id of orderedIds) {
    const call = turn.toolCalls[id];
    if (!call || call.status !== 'completed' || !isFileOperationTool(call, true)) continue;
    const rawPath = stripSurroundingQuotes(pickFirstStringArg(call.arguments, FILE_TOOL_PATH_KEYS));
    if (!rawPath || DISALLOWED_SCHEMES.test(rawPath)) continue;
    const parsed = parseFileReference(rawPath);
    seen.add(parsed?.filePath ?? rawPath);
  }
  return Array.from(seen);
}

export function parseCsvRows(content: string, maxRows = 500): string[][] {
  if (!content) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && content[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length >= maxRows) return rows;
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function findLineMatches(lines: readonly string[], query: string): number[] {
  if (!query || query.trim().length === 0) return [];
  const needle = query.toLowerCase();
  const matches: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].toLowerCase().includes(needle)) matches.push(i + 1);
  }
  return matches;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function normalizePosixSegments(raw: string): string {
  const isAbs = raw.startsWith('/');
  const parts = raw.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
      else if (!isAbs) stack.push('..');
    } else {
      stack.push(part);
    }
  }
  return `${isAbs ? '/' : ''}${stack.join('/')}`;
}

export function normalizeComparableFilePath(filePath: string, cwd?: string | null): { normalized: string; isAbs: boolean } {
  const cleaned = filePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const isAbs = cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned);
  if (isAbs) return { normalized: normalizePosixSegments(cleaned), isAbs: true };
  if (cwd && cwd.trim().length > 0) {
    const base = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const baseIsAbs = base.startsWith('/') || /^[A-Za-z]:\//.test(base);
    return { normalized: normalizePosixSegments(`${base}/${cleaned}`), isAbs: baseIsAbs };
  }
  return { normalized: normalizePosixSegments(cleaned), isAbs: false };
}

export function isSameWorkspaceFilePath(
  pathA: string,
  pathB: string,
  cwdA?: string | null,
  cwdB?: string | null,
): boolean {
  const effectiveCwdA = cwdA ?? cwdB;
  const effectiveCwdB = cwdB ?? cwdA;
  const a = normalizeComparableFilePath(pathA, effectiveCwdA);
  const b = normalizeComparableFilePath(pathB, effectiveCwdB);
  if (a.normalized === b.normalized) return true;
  if (a.isAbs !== b.isAbs) {
    const absPath = a.isAbs ? a.normalized : b.normalized;
    const relPath = a.isAbs ? b.normalized : a.normalized;
    if (relPath.length > 0 && absPath.endsWith(`/${relPath}`)) return true;
  }
  return false;
}
