/**
 * Purpose: External React store managing per-conversation inline diff review comments for the Composer review loop.
 * Context: Uses useSyncExternalStore with stable per-conversation snapshots and formats comments into prompt Markdown.
 * Exports/Usage: Export DiffCommentSide, DiffReviewComment, useDiffReviewComments, getDiffReviewComments, and CRUD/format helpers.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';
import { i18n } from '../../i18n/index.ts';

export type DiffCommentSide = 'original' | 'modified';

export interface DiffReviewComment {
  readonly id: string;
  readonly conversationId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly side: DiffCommentSide;
  readonly codeSnippet: string;
  readonly comment: string;
  readonly createdAt: string;
}

export interface AddDiffReviewCommentInput {
  readonly conversationId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly side: DiffCommentSide;
  readonly codeSnippet: string;
  readonly comment: string;
}

const EMPTY_COMMENTS: readonly DiffReviewComment[] = Object.freeze([]);
let commentsByConversation = new Map<string, readonly DiffReviewComment[]>();
const listeners = new Set<() => void>();
let commentSeq = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function normalizeLineNumber(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
}

function setConversationComments(conversationId: string, nextList: readonly DiffReviewComment[]): void {
  const nextMap = new Map(commentsByConversation);
  if (nextList.length === 0) {
    nextMap.delete(conversationId);
  } else {
    nextMap.set(conversationId, nextList);
  }
  commentsByConversation = nextMap;
  emit();
}

export function getDiffReviewComments(conversationId: string | null | undefined): readonly DiffReviewComment[] {
  const key = conversationId?.trim();
  if (!key) return EMPTY_COMMENTS;
  return commentsByConversation.get(key) ?? EMPTY_COMMENTS;
}

export function useDiffReviewComments(conversationId: string | null | undefined): readonly DiffReviewComment[] {
  return useSyncExternalStore(
    subscribe,
    () => getDiffReviewComments(conversationId),
    () => getDiffReviewComments(conversationId),
  );
}

export function addDiffReviewComment(input: AddDiffReviewCommentInput): DiffReviewComment | null {
  const convId = input.conversationId.trim();
  const filePath = input.filePath.trim();
  const trimmedComment = input.comment.trim();
  if (!convId || !filePath || !trimmedComment) return null;

  const lineA = normalizeLineNumber(input.startLine);
  const lineB = normalizeLineNumber(input.endLine);
  commentSeq += 1;
  const record: DiffReviewComment = {
    id: `drc_${Date.now()}_${commentSeq}`,
    conversationId: convId,
    filePath,
    startLine: Math.min(lineA, lineB),
    endLine: Math.max(lineA, lineB),
    side: input.side,
    codeSnippet: input.codeSnippet,
    comment: trimmedComment,
    createdAt: new Date().toISOString(),
  };

  const existing = getDiffReviewComments(convId);
  setConversationComments(convId, [...existing, record]);
  return record;
}

export function updateDiffReviewComment(conversationId: string, commentId: string, commentText: string): boolean {
  const convId = conversationId.trim();
  const trimmed = commentText.trim();
  if (!convId || !commentId || !trimmed) return false;
  const existing = getDiffReviewComments(convId);
  const index = existing.findIndex((item) => item.id === commentId);
  if (index === -1) return false;
  const nextList = existing.map((item, idx) => (idx === index ? { ...item, comment: trimmed } : item));
  setConversationComments(convId, nextList);
  return true;
}

export function removeDiffReviewComment(conversationId: string, commentId: string): boolean {
  const convId = conversationId.trim();
  if (!convId || !commentId) return false;
  const existing = getDiffReviewComments(convId);
  const nextList = existing.filter((item) => item.id !== commentId);
  if (nextList.length === existing.length) return false;
  setConversationComments(convId, nextList);
  return true;
}

export function clearDiffReviewComments(conversationId: string): void {
  const convId = conversationId.trim();
  if (!convId || !commentsByConversation.has(convId)) return;
  setConversationComments(convId, EMPTY_COMMENTS);
}

export function resetDiffReviewStore(): void {
  commentsByConversation = new Map();
  commentSeq = 0;
  emit();
}

export function formatDiffReviewCommentsForPrompt(comments: readonly DiffReviewComment[]): string {
  if (comments.length === 0) return '';
  const blocks = comments.map((item, idx) => {
    const range = item.startLine === item.endLine ? `L${item.startLine}` : `L${item.startLine}-L${item.endLine}`;
    const sideLabel = item.side === 'original' ? i18n.t('workspace:diff.sideOriginal') : i18n.t('workspace:diff.sideModified');
    const snippet = item.codeSnippet.trim();
    const lines = [`${idx + 1}. \`${item.filePath}:${range}\` (${sideLabel})`];
    if (snippet) {
      lines.push('```', snippet, '```');
    }
    lines.push(i18n.t('workspace:diff.promptAnnotation', { comment: item.comment }));
    return lines.join('\n');
  });
  return `<diff_review_comments>\n${blocks.join('\n\n')}\n</diff_review_comments>`;
}
