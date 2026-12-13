/**
 * Purpose: Pure file:line[:col] matcher, cwd/extraDirs resolver, and xterm ILinkProvider bridging clicks to GlobalFileViewerHost.
 * Context: Supports Unix/Windows paths, path:line:col, TS path(line,col), and Python File "path", line N without matching URLs or timestamps.
 * Exports/Usage: Export findTerminalFileLinkMatches, resolveTerminalFileLinkTarget, and createTerminalFileLinkProvider.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../file-viewer/fileViewerStore.ts, @xterm/xterm types.
 */
import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { openFileViewer, type FileViewerOpenRequest } from '../file-viewer/fileViewerStore.ts';

export interface TerminalFileLinkMatch {
  readonly rawText: string;
  readonly filePath: string;
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface TerminalFileLinkTarget {
  readonly filePath: string;
  readonly cwd: string;
  readonly initialLine?: number;
}

export interface TerminalFileLinkProviderOptions {
  readonly terminal?: Pick<Terminal, 'buffer'>;
  readonly getLineText?: (bufferLineNumber: number) => string;
  readonly getCwd: () => string;
  readonly getExtraDirs?: () => readonly string[];
  readonly conversationId?: string | null;
  readonly onOpenFile?: (request: FileViewerOpenRequest) => void;
}

const PYTHON_TRACE_RE = /File "([^"\r\n]+)", line (\d+)/g;
const TS_PAREN_RE = /(?:^|[\s(['"`])((?:[A-Za-z]:[\\/]|[./\\~])?[A-Za-z0-9_@.\-/\\]+\.[A-Za-z0-9]{1,12})\((\d+)(?:,(\d+))?\)/g;
const COLON_LINE_RE = /(?:^|[\s(['"`])((?:[A-Za-z]:[\\/]|[./\\~])?[A-Za-z0-9_@.\-/\\]+\.[A-Za-z0-9]{1,12})(?::(\d+)(?::(\d+))?|#L(\d+))/g;

function isUrlPrefix(lineText: string, pathStart: number): boolean {
  const before = lineText.slice(Math.max(0, pathStart - 12), pathStart).toLowerCase();
  return /(?:https?|wss?|ftp):\/\/$/.test(before) || before.endsWith('://');
}

function hasPathSignal(filePath: string): boolean {
  if (/^\d+(?:\.\d+)*$/.test(filePath)) return false;
  if (/^[A-Za-z0-9_-]+\.[0-9]+$/.test(filePath)) return false;
  return filePath.includes('/') || filePath.includes('\\') || /\.[A-Za-z][A-Za-z0-9]{0,11}$/.test(filePath);
}

function toPositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function addNonOverlappingMatch(matches: TerminalFileLinkMatch[], candidate: TerminalFileLinkMatch): void {
  const overlaps = matches.some((m) => candidate.startIndex < m.endIndex && candidate.endIndex > m.startIndex);
  if (!overlaps) matches.push(candidate);
}

function scanPythonMatches(lineText: string, out: TerminalFileLinkMatch[]): void {
  PYTHON_TRACE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PYTHON_TRACE_RE.exec(lineText)) !== null) {
    const filePath = m[1];
    const line = toPositiveInt(m[2]);
    if (!filePath || !hasPathSignal(filePath)) continue;
    addNonOverlappingMatch(out, {
      rawText: m[0],
      filePath,
      line,
      column: undefined,
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
  }
}

function scanRegexMatches(lineText: string, regex: RegExp, isParen: boolean, out: TerminalFileLinkMatch[]): void {
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(lineText)) !== null) {
    const filePath = m[1];
    if (!filePath || !hasPathSignal(filePath)) continue;
    const pathOffset = m[0].indexOf(filePath);
    const startIndex = m.index + pathOffset;
    if (isUrlPrefix(lineText, startIndex)) continue;
    const rawText = m[0].slice(pathOffset);
    const line = toPositiveInt(isParen ? m[2] : (m[2] ?? m[4]));
    const column = toPositiveInt(m[3]);
    addNonOverlappingMatch(out, { rawText, filePath, line, column, startIndex, endIndex: startIndex + rawText.length });
  }
}

export function findTerminalFileLinkMatches(lineText: string): TerminalFileLinkMatch[] {
  if (!lineText || lineText.length > 4_000) return [];
  const matches: TerminalFileLinkMatch[] = [];
  scanPythonMatches(lineText, matches);
  scanRegexMatches(lineText, TS_PAREN_RE, true, matches);
  scanRegexMatches(lineText, COLON_LINE_RE, false, matches);
  matches.sort((a, b) => a.startIndex - b.startIndex);
  return matches;
}

function normalizeRoot(dir: string): string {
  return dir.trim().replace(/[\\/]+$/, '');
}

function isAbsoluteFilePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);
}

export function resolveTerminalFileLinkTarget(
  match: Pick<TerminalFileLinkMatch, 'filePath' | 'line'>,
  cwd: string,
  extraDirs: readonly string[] = [],
): TerminalFileLinkTarget {
  const roots = [cwd, ...extraDirs].map(normalizeRoot).filter(Boolean);
  let resolvedCwd = roots[0] ?? '';
  if (isAbsoluteFilePath(match.filePath)) {
    let bestLen = -1;
    for (const root of roots) {
      const matchesPrefix = match.filePath === root || match.filePath.startsWith(`${root}/`) || match.filePath.startsWith(`${root}\\`);
      if (matchesPrefix && root.length > bestLen) {
        bestLen = root.length;
        resolvedCwd = root;
      }
    }
  }
  return {
    filePath: match.filePath,
    cwd: resolvedCwd,
    ...(match.line !== undefined ? { initialLine: match.line } : {}),
  };
}

export function createTerminalFileLinkProvider(options: TerminalFileLinkProviderOptions): ILinkProvider {
  const openFn = options.onOpenFile ?? openFileViewer;
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const lineText = options.getLineText
        ? options.getLineText(bufferLineNumber)
        : (options.terminal?.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) ?? '');
      const matches = findTerminalFileLinkMatches(lineText);
      if (matches.length === 0) {
        callback(undefined);
        return;
      }
      const links: ILink[] = matches.map((match) => ({
        range: {
          start: { x: match.startIndex + 1, y: bufferLineNumber },
          end: { x: match.endIndex, y: bufferLineNumber },
        },
        text: match.rawText,
        activate: () => {
          const target = resolveTerminalFileLinkTarget(match, options.getCwd(), options.getExtraDirs?.() ?? []);
          openFn({
            filePath: target.filePath,
            ...(target.cwd ? { cwd: target.cwd } : {}),
            ...(target.initialLine !== undefined ? { initialLine: target.initialLine } : {}),
            ...(options.conversationId ? { conversationId: options.conversationId } : {}),
          });
        },
      }));
      callback(links);
    },
  };
}
