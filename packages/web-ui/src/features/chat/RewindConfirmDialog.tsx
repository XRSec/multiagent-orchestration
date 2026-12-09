/**
 * Purpose: Cindy-style dual-option rewind confirmation dialog (chat-only vs chat+restore files) and fork action helper.
 * Context: Previews inclusive rewind impact on open, handles 409 SESSION_RUNNING conflict recovery, and refills composer draft on commit.
 * Exports/Usage: Export RewindConfirmDialog, resolveRewindRestoreAvailability, executeRewindCommitAction, executeForkConversationAction.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./historyActionErrors.ts.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, FileText, RotateCcw, Undo2 } from 'lucide-react';
import { Badge, Button, Dialog, showToast, type BadgeTone, type ShowToastInput } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  toScopeKey,
  type ConversationRecord,
  type ForkConversationInput,
  type RewindAffectedFile,
  type RewindAffectedFileStatus,
  type RewindCommitInput,
  type RewindCommitResult,
  type RewindPreviewResult,
} from '../../types/index.ts';
import { requestComposerFocus } from '../composer/composerFocusBus.ts';
import { clearMessageEdit } from '../composer/messageEditStore.ts';
import { extractHistoryActionErrorMessage, isSessionRunningError } from './historyActionErrors.ts';
import './rewindDialog.css';

export interface RewindConfirmDialogProps {
  open: boolean;
  conversationId: string;
  threadId: string | null;
  targetMessageId: string;
  onClose: () => void;
}

export interface RewindRestoreAvailability {
  canRestore: boolean;
  fileCount: number;
  restoreButtonLabel: string;
  disabledHint: string | null;
}

export interface RewindChatOnlyAvailability {
  canRewindChatOnly: boolean;
  disabledHint: string | null;
}

export interface RewindCommitDeps {
  commitRewind: (conversationId: string, input: RewindCommitInput) => Promise<RewindCommitResult>;
  setDraft: (conversationId: string, threadId: string | null, content: string) => void;
  notifyToast: (input: ShowToastInput) => unknown;
  focusComposer?: (scopeKey: string) => void;
  clearMessageEdit?: (scopeKey: string) => void;
  onClose?: () => void;
}

export type RewindCommitOutcome =
  | { status: 'committed'; result: RewindCommitResult }
  | { status: 'session_running'; restoreFiles: boolean; message: string }
  | { status: 'error'; message: string };

export interface ForkActionDeps {
  forkConversation: (conversationId: string, input: ForkConversationInput) => Promise<ConversationRecord>;
  notifyToast: (input: ShowToastInput) => unknown;
}

export type ForkActionOutcome =
  | { ok: true; conversation: ConversationRecord }
  | { ok: false; message: string };

export function resolveRewindRestoreAvailability(preview: RewindPreviewResult): RewindRestoreAvailability {
  const fileCount = preview.affectedFiles.length;
  const canRestore = preview.canRestoreFiles && fileCount > 0;
  const restoreButtonLabel = canRestore ? `回退对话并还原这 ${fileCount} 个文件` : '回退对话并还原文件';
  const disabledHint = canRestore
    ? null
    : preview.unavailableReason?.trim() || '本轮未检测到工作区文件变更';
  return { canRestore, fileCount, restoreButtonLabel, disabledHint };
}

export function resolveRewindChatOnlyAvailability(preview: RewindPreviewResult): RewindChatOnlyAvailability {
  if (preview.messagesToRemove > 0) {
    return { canRewindChatOnly: true, disabledHint: null };
  }
  const hasRestorableFiles = preview.canRestoreFiles && preview.affectedFiles.length > 0;
  return {
    canRewindChatOnly: false,
    disabledHint: hasRestorableFiles
      ? '从该消息起暂无可回退的对话记录，可选择右侧还原工作区文件'
      : '从当前消息起暂无可回退的对话记录或工作区文件变更',
  };
}

export function getAffectedFileStatusMeta(status: RewindAffectedFileStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case 'modified': return { label: '已修改', tone: 'warn' };
    case 'added': return { label: '新增', tone: 'ok' };
    case 'deleted': return { label: '已删除', tone: 'danger' };
    default: return { label: '变更', tone: 'neutral' };
  }
}

function buildRewindSuccessToast(result: RewindCommitResult): ShowToastInput {
  const restoredCount = result.restoredFiles.length;
  return {
    kind: 'success',
    title: restoredCount > 0 ? '已回退对话并还原文件' : '已回退对话',
    detail: restoredCount > 0
      ? `已移除 ${result.removedCount} 条消息，还原 ${restoredCount} 个文件`
      : `已移除 ${result.removedCount} 条消息`,
  };
}

export async function executeRewindCommitAction(
  deps: RewindCommitDeps,
  input: {
    conversationId: string;
    threadId: string | null;
    targetMessageId: string;
    restoreFiles: boolean;
    abortActive?: boolean;
  },
): Promise<RewindCommitOutcome> {
  try {
    const result = await deps.commitRewind(input.conversationId, {
      targetMessageId: input.targetMessageId,
      includeTarget: true,
      restoreFiles: input.restoreFiles,
      ...(input.abortActive ? { abortActive: true } : {}),
      threadId: input.threadId,
    });
    const scopeKey = toScopeKey(input.conversationId, input.threadId);
    (deps.clearMessageEdit ?? clearMessageEdit)(scopeKey);
    if (result.draftText.trim().length > 0) {
      deps.setDraft(input.conversationId, input.threadId, result.draftText);
    }
    (deps.focusComposer ?? requestComposerFocus)(scopeKey);
    deps.notifyToast(buildRewindSuccessToast(result));
    deps.onClose?.();
    return { status: 'committed', result };
  } catch (err) {
    if (!input.abortActive && isSessionRunningError(err)) {
      return {
        status: 'session_running',
        restoreFiles: input.restoreFiles,
        message: '当前仍有进行中的回复，无法直接回退。',
      };
    }
    return { status: 'error', message: extractHistoryActionErrorMessage(err, '回退对话失败，请稍后重试。') };
  }
}

export async function executeForkConversationAction(
  deps: ForkActionDeps,
  input: { conversationId: string; targetMessageId: string; threadId: string | null },
): Promise<ForkActionOutcome> {
  try {
    const conversation = await deps.forkConversation(input.conversationId, {
      targetMessageId: input.targetMessageId,
      threadId: input.threadId,
    });
    deps.notifyToast({ kind: 'success', title: '已从此处分叉新对话', detail: conversation.title });
    return { ok: true, conversation };
  } catch (err) {
    const message = extractHistoryActionErrorMessage(err, '分叉对话失败，请稍后重试。');
    deps.notifyToast({ kind: 'error', title: '分叉对话失败', detail: message });
    return { ok: false, message };
  }
}

function useRewindPreviewEffect(
  open: boolean,
  conversationId: string,
  targetMessageId: string,
  threadId: string | null,
) {
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<RewindPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setPreview(null);
    setPreviewError(null);
    daemonStore
      .previewRewind(conversationId, { targetMessageId, includeTarget: true, threadId })
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) setPreviewError(extractHistoryActionErrorMessage(err, '无法加载回退预览。'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, conversationId, targetMessageId, threadId]);

  return { loading, preview, previewError };
}

function RewindAffectedFileList({ files }: { files: readonly RewindAffectedFile[] }) {
  if (files.length === 0) {
    return (
      <div className="mbot-rewind-state-box">
        <FileText size={18} aria-hidden="true" />
        <span>未检测到可还原的工作区文件变更。</span>
      </div>
    );
  }
  return (
    <div className="mbot-rewind-files" role="list" aria-label="受影响的工作区文件" data-testid="rewind-affected-files">
      {files.map((file) => {
        const meta = getAffectedFileStatusMeta(file.status);
        return (
          <div key={file.path} className="mbot-rewind-file-row" role="listitem">
            <span className="mbot-rewind-file-row__path" title={file.path}>{file.path}</span>
            <Badge tone={meta.tone} size="xs">{meta.label}</Badge>
          </div>
        );
      })}
    </div>
  );
}

function RewindConflictAlert({
  commitError,
  conflictRestoreFiles,
  committing,
  onAbortAndRewind,
}: {
  commitError: string | null;
  conflictRestoreFiles: boolean | null;
  committing: boolean;
  onAbortAndRewind: (restoreFiles: boolean) => void;
}) {
  if (!commitError) return null;
  return (
    <div className="mbot-rewind-conflict" role="alert" data-testid="rewind-commit-error">
      <span className="mbot-rewind-conflict__text">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{commitError}</span>
      </span>
      {conflictRestoreFiles !== null ? (
        <Button variant="danger" size="sm" loading={committing} onClick={() => onAbortAndRewind(conflictRestoreFiles)}>
          中止当前回复并回退
        </Button>
      ) : null}
    </div>
  );
}

interface RewindDialogBodyProps {
  loading: boolean;
  previewError: string | null;
  preview: RewindPreviewResult | null;
  commitError: string | null;
  conflictRestoreFiles: boolean | null;
  committing: boolean;
  onAbortAndRewind: (restoreFiles: boolean) => void;
}

function resolveRewindBodyHint(
  preview: RewindPreviewResult,
  availability: RewindRestoreAvailability,
  chatOnly: RewindChatOnlyAvailability,
): { testId: string; text: string } | null {
  if (!chatOnly.canRewindChatOnly && !availability.canRestore) {
    const reason = preview.unavailableReason?.trim();
    return {
      testId: 'rewind-nothing-to-rollback-hint',
      text: reason ? `${chatOnly.disabledHint}（${reason}）` : (chatOnly.disabledHint ?? ''),
    };
  }
  if (availability.disabledHint) return { testId: 'rewind-restore-disabled-hint', text: availability.disabledHint };
  if (chatOnly.disabledHint) return { testId: 'rewind-chat-disabled-hint', text: chatOnly.disabledHint };
  return null;
}

function RewindDialogBody({
  loading, previewError, preview, commitError, conflictRestoreFiles, committing, onAbortAndRewind,
}: RewindDialogBodyProps) {
  if (loading) {
    return (
      <div className="mbot-rewind-state-box">
        <span className="mbot-spinner" aria-hidden="true" />
        <span>正在计算回退影响范围与文件快照...</span>
      </div>
    );
  }
  if (previewError || !preview) {
    return (
      <div className="mbot-rewind-conflict" role="alert">
        <span className="mbot-rewind-conflict__text">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{previewError ?? '回退预览不可用。'}</span>
        </span>
      </div>
    );
  }
  const availability = resolveRewindRestoreAvailability(preview);
  const chatOnly = resolveRewindChatOnlyAvailability(preview);
  const bodyHint = resolveRewindBodyHint(preview, availability, chatOnly);
  return (
    <div className="mbot-rewind-body">
      <div className="mbot-rewind-summary">
        <span>即将从此消息节点回退</span>
        <span className="mbot-rewind-summary__count">
          移除本条及后续共 {preview.messagesToRemove} 条消息，并将把该条消息内容回填至底部输入框
        </span>
      </div>
      <RewindAffectedFileList files={preview.affectedFiles} />
      {bodyHint ? <div className="mbot-rewind-hint" data-testid={bodyHint.testId}><span>{bodyHint.text}</span></div> : null}
      <RewindConflictAlert commitError={commitError} conflictRestoreFiles={conflictRestoreFiles} committing={committing} onAbortAndRewind={onAbortAndRewind} />
    </div>
  );
}

export function RewindDialogFooter({
  preview,
  loading,
  committing,
  onClose,
  onCommit,
}: {
  preview: RewindPreviewResult | null;
  loading: boolean;
  committing: boolean;
  onClose: () => void;
  onCommit: (restoreFiles: boolean) => void;
}) {
  if (loading || !preview) {
    return <Button variant="secondary" size="md" onClick={onClose}>关闭</Button>;
  }
  const availability = resolveRewindRestoreAvailability(preview);
  const chatOnly = resolveRewindChatOnlyAvailability(preview);
  return (
    <div className="mbot-rewind-footer">
      <Button variant="ghost" size="md" disabled={committing} onClick={onClose}>取消</Button>
      <Button
        variant="secondary"
        size="md"
        loading={committing}
        disabled={committing || !chatOnly.canRewindChatOnly}
        title={chatOnly.disabledHint ?? undefined}
        onClick={() => onCommit(false)}
      >
        <Undo2 size={14} aria-hidden="true" />
        <span>仅回退对话（保留磁盘文件）</span>
      </Button>
      <Button
        variant="cta"
        size="md"
        loading={committing}
        disabled={committing || !availability.canRestore}
        title={availability.disabledHint ?? undefined}
        onClick={() => onCommit(true)}
      >
        <RotateCcw size={14} aria-hidden="true" />
        <span>{availability.restoreButtonLabel}</span>
      </Button>
    </div>
  );
}

function useRewindCommitController(
  open: boolean,
  conversationId: string,
  threadId: string | null,
  targetMessageId: string,
  onClose: () => void,
) {
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [conflictRestoreFiles, setConflictRestoreFiles] = useState<boolean | null>(null);

  useEffect(() => {
    if (open) {
      setCommitError(null);
      setConflictRestoreFiles(null);
    }
  }, [open, targetMessageId]);

  const handleCommit = async (restoreFiles: boolean, abortActive = false): Promise<void> => {
    if (committing) return;
    setCommitting(true);
    setCommitError(null);
    const outcome = await executeRewindCommitAction(
      {
        commitRewind: daemonStore.commitRewind,
        setDraft: daemonStore.setDraft,
        notifyToast: showToast,
        focusComposer: requestComposerFocus,
        clearMessageEdit,
        onClose,
      },
      { conversationId, threadId, targetMessageId, restoreFiles, abortActive },
    );
    setCommitting(false);
    if (outcome.status === 'committed') return;
    setConflictRestoreFiles(outcome.status === 'session_running' ? outcome.restoreFiles : null);
    setCommitError(outcome.message);
  };

  return { committing, commitError, conflictRestoreFiles, handleCommit };
}

export function RewindConfirmDialog({ open, conversationId, threadId, targetMessageId, onClose }: RewindConfirmDialogProps) {
  const { loading, preview, previewError } = useRewindPreviewEffect(open, conversationId, targetMessageId, threadId);
  const { committing, commitError, conflictRestoreFiles, handleCommit } = useRewindCommitController(
    open, conversationId, threadId, targetMessageId, onClose,
  );

  return (
    <Dialog
      open={open}
      onClose={committing ? () => undefined : onClose}
      closeOnEsc={!committing}
      maxWidth="lg"
      title="回退对话"
      description="选择仅回退对话记录，或同时将工作区文件还原到本轮执行前的状态。"
      footer={
        <RewindDialogFooter
          preview={preview} loading={loading} committing={committing} onClose={onClose}
          onCommit={(restoreFiles) => void handleCommit(restoreFiles, false)}
        />
      }
    >
      <RewindDialogBody
        loading={loading} previewError={previewError} preview={preview} commitError={commitError}
        conflictRestoreFiles={conflictRestoreFiles} committing={committing}
        onAbortAndRewind={(restoreFiles) => void handleCommit(restoreFiles, true)}
      />
    </Dialog>
  );
}
