/**
 * Purpose: Pure diff view model helpers for file search filtering, auto-collapse heuristics, split-row pairing, and line snippets.
 * Context: Consumed by RightSidebarDiffTab, ComposerDiffCommentStrip, and unit tests without React/DOM dependencies.
 * Exports/Usage: Export DiffViewLayout, SplitDiffRow, DraftCommentAnchor, buildSplitDiffRows, filterDiffFiles, and range helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../api/workspaceDiffClient.ts, ./diffReviewStore.ts.
 */
import type { DiffFileStatus, DiffScope, WorkspaceDiffFile, WorkspaceDiffLine } from '../../api/workspaceDiffClient.ts';
import { i18n } from '../../i18n/index.ts';
import type { DiffCommentSide, DiffReviewComment } from './diffReviewStore.ts';

export type DiffViewLayout = 'unified' | 'split';

export interface SplitDiffRow {
  readonly key: string;
  readonly left: WorkspaceDiffLine | null;
  readonly right: WorkspaceDiffLine | null;
}

export interface DraftCommentAnchor {
  readonly filePath: string;
  readonly hunkHeader: string;
  readonly side: DiffCommentSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly codeSnippet: string;
}

export const DIFF_STATUS_BADGE: Record<DiffFileStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
};

export function getDiffScopeOptions(): readonly { readonly id: DiffScope; readonly label: string }[] {
  return [
    { id: 'uncommitted', label: i18n.t('workspace:diff.scopeUncommitted') },
    { id: 'branch', label: i18n.t('workspace:diff.scopeBranch') },
    { id: 'turn', label: i18n.t('workspace:diff.scopeTurn') },
  ];
}

const AUTO_COLLAPSE_FILE_COUNT = 15;
const AUTO_COLLAPSE_LINE_COUNT = 400;
const MAX_SNIPPET_LINES = 20;
const MAX_SNIPPET_CHARS = 1200;

export function formatLineRangeLabel(startLine: number, endLine: number): string {
  const minLine = Math.min(startLine, endLine);
  const maxLine = Math.max(startLine, endLine);
  return minLine === maxLine ? `L${minLine}` : `L${minLine}-L${maxLine}`;
}

export function resolveLineSideAndNumber(
  line: WorkspaceDiffLine,
): { side: DiffCommentSide; lineNumber: number } | null {
  if (line.kind === 'del') {
    return line.oldLine !== null ? { side: 'original', lineNumber: line.oldLine } : null;
  }
  return line.newLine !== null ? { side: 'modified', lineNumber: line.newLine } : null;
}

export function isDiffLineSelected(
  line: WorkspaceDiffLine | null,
  filePath: string,
  draft: DraftCommentAnchor | null,
): boolean {
  if (!line || !draft || draft.filePath !== filePath) return false;
  const info = resolveLineSideAndNumber(line);
  if (!info || info.side !== draft.side) return false;
  return info.lineNumber >= draft.startLine && info.lineNumber <= draft.endLine;
}

export function getLineAttachmentMatches(
  line: WorkspaceDiffLine | null,
  hunkHeader: string,
  filePath: string,
  draft: DraftCommentAnchor | null,
  comments: readonly DiffReviewComment[],
): { showDraft: boolean; matchedComments: readonly DiffReviewComment[] } {
  if (!line) return { showDraft: false, matchedComments: [] };
  const info = resolveLineSideAndNumber(line);
  if (!info) return { showDraft: false, matchedComments: [] };
  const showDraft = Boolean(
    draft &&
    draft.filePath === filePath &&
    draft.hunkHeader === hunkHeader &&
    draft.side === info.side &&
    draft.endLine === info.lineNumber,
  );
  const matchedComments = comments.filter(
    (c) => c.filePath === filePath && c.side === info.side && c.endLine === info.lineNumber,
  );
  return { showDraft, matchedComments };
}

function flushChangeBuffers(
  rows: SplitDiffRow[],
  delBuf: WorkspaceDiffLine[],
  addBuf: WorkspaceDiffLine[],
  baseIndex: number,
): void {
  const count = Math.max(delBuf.length, addBuf.length);
  for (let idx = 0; idx < count; idx += 1) {
    rows.push({
      key: `chg-${baseIndex}-${idx}`,
      left: delBuf[idx] ?? null,
      right: addBuf[idx] ?? null,
    });
  }
  delBuf.length = 0;
  addBuf.length = 0;
}

export function buildSplitDiffRows(lines: readonly WorkspaceDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const delBuf: WorkspaceDiffLine[] = [];
  const addBuf: WorkspaceDiffLine[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.kind === 'del') delBuf.push(line);
    else if (line.kind === 'add') addBuf.push(line);
    else {
      flushChangeBuffers(rows, delBuf, addBuf, idx);
      rows.push({ key: `ctx-${idx}`, left: line, right: line });
    }
  }
  flushChangeBuffers(rows, delBuf, addBuf, lines.length);
  return rows;
}

export function filterDiffFiles(
  files: readonly WorkspaceDiffFile[],
  rawQuery: string,
): readonly WorkspaceDiffFile[] {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return files;
  return files.filter((file) => {
    const curMatch = file.path.toLowerCase().includes(needle);
    const oldMatch = file.oldPath ? file.oldPath.toLowerCase().includes(needle) : false;
    return curMatch || oldMatch;
  });
}

function countFileHunkLines(file: WorkspaceDiffFile): number {
  let total = 0;
  for (const hunk of file.hunks) total += hunk.lines.length;
  return total;
}

export function computeDefaultCollapsedFiles(files: readonly WorkspaceDiffFile[]): Set<string> {
  const collapsed = new Set<string>();
  const collapseAll = files.length > AUTO_COLLAPSE_FILE_COUNT;
  for (const file of files) {
    if (collapseAll || file.truncated || countFileHunkLines(file) > AUTO_COLLAPSE_LINE_COUNT) {
      collapsed.add(file.path);
    }
  }
  return collapsed;
}

function getLineNumberForSide(line: WorkspaceDiffLine, side: DiffCommentSide): number | null {
  if (side === 'original') return line.kind === 'add' ? null : line.oldLine;
  return line.kind === 'del' ? null : line.newLine;
}

export function collectSnippetForRange(
  hunkLines: readonly WorkspaceDiffLine[],
  side: DiffCommentSide,
  startLine: number,
  endLine: number,
): string {
  const minLine = Math.min(startLine, endLine);
  const maxLine = Math.max(startLine, endLine);
  const picked: string[] = [];
  for (const line of hunkLines) {
    const lineNum = getLineNumberForSide(line, side);
    if (lineNum === null || lineNum < minLine || lineNum > maxLine) continue;
    picked.push(line.text);
    if (picked.length >= MAX_SNIPPET_LINES) break;
  }
  const joined = picked.join('\n');
  return joined.length > MAX_SNIPPET_CHARS ? `${joined.slice(0, MAX_SNIPPET_CHARS)}...` : joined;
}

export function pickLatestTurnMessageId(
  messages: readonly { readonly id: string; readonly senderKind: string }[] | undefined,
): string | null {
  if (!messages || messages.length === 0) return null;
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const msg = messages[idx];
    if (msg.senderKind === 'user' && msg.id) return msg.id;
  }
  return messages[messages.length - 1]?.id ?? null;
}
