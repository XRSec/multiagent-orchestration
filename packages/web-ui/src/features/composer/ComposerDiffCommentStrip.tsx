/**
 * Purpose: Preview strip above ComposerBar rendering pending inline diff review comments as removable chips.
 * Context: Reads useDiffReviewComments(conversationId); supports jump-back to Right Sidebar diff tab, single chip delete, and clear all.
 * Exports/Usage: Export ComposerDiffCommentStrip and ComposerDiffCommentStripProps from './ComposerDiffCommentStrip.tsx'.
 * Prerequisites: React 19, lucide-react, ../workspace-hub/diffReviewStore.ts, ../workspace-hub/workspaceHubStore.ts.
 */
import { FileDiff, X } from 'lucide-react';
import { formatLineRangeLabel } from '../workspace-hub/diffReviewModel.ts';
import {
  clearDiffReviewComments,
  removeDiffReviewComment,
  useDiffReviewComments,
  type DiffReviewComment,
} from '../workspace-hub/diffReviewStore.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import '../workspace-hub/diffReview.css';

export interface ComposerDiffCommentStripProps {
  readonly conversationId: string;
}

function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function formatCommentExcerpt(comment: string): string {
  const compact = comment.replace(/\s+/g, ' ').trim();
  return compact.length > 36 ? `${compact.slice(0, 36)}…` : compact;
}

function DiffCommentChip({
  item,
  conversationId,
}: {
  readonly item: DiffReviewComment;
  readonly conversationId: string;
}) {
  const rangeLabel = formatLineRangeLabel(item.startLine, item.endLine);
  const shortLoc = `${getFileBasename(item.filePath)}:${rangeLabel}`;
  const fullLoc = `${item.filePath}:${rangeLabel}`;

  return (
    <div className="mbot-composer-diff-chip" role="listitem" data-testid="composer-diff-comment-chip">
      <button
        type="button"
        className="mbot-composer-diff-chip__jump"
        title={`${fullLoc} — ${item.comment}（点击跳回 Diff 面板）`}
        aria-label={`跳回 ${fullLoc} 审阅批注`}
        data-testid={`composer-diff-comment-jump-${item.id}`}
        onClick={() => openRightSidebarTab('diff')}
      >
        <FileDiff size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span className="mbot-composer-diff-chip__loc">{shortLoc}</span>
        <span className="mbot-composer-diff-chip__excerpt">{formatCommentExcerpt(item.comment)}</span>
      </button>
      <button
        type="button"
        className="mbot-composer-diff-chip__remove"
        aria-label={`移除批注 ${shortLoc}`}
        title="移除此批注"
        data-testid={`composer-diff-comment-remove-${item.id}`}
        onClick={(event) => {
          event.stopPropagation();
          removeDiffReviewComment(conversationId, item.id);
        }}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ComposerDiffCommentStrip({ conversationId }: ComposerDiffCommentStripProps) {
  const comments = useDiffReviewComments(conversationId);
  if (comments.length === 0) return null;

  return (
    <div
      className="mbot-composer-diff-strip"
      role="list"
      aria-label="待发送的代码审阅批注"
      data-testid="composer-diff-comment-strip"
    >
      {comments.map((item) => (
        <DiffCommentChip key={item.id} item={item} conversationId={conversationId} />
      ))}
      <button
        type="button"
        className="mbot-composer-diff-clear"
        aria-label="清空代码审阅批注"
        data-testid="composer-diff-comment-clear"
        onClick={() => clearDiffReviewComments(conversationId)}
      >
        清空 ({comments.length})
      </button>
    </div>
  );
}
