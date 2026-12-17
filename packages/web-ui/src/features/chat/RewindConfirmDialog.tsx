/**
 * Purpose: Cindy-style dual-option rewind confirmation dialog with T117 untracked conflict guard and pre-restore undo ref notice.
 * Context: Previews inclusive rewind impact on open, handles 409 SESSION_RUNNING & untracked collision opt-in, and refills composer draft.
 * Exports/Usage: Export RewindConfirmDialog, RewindRestoreConflictsAlert, RewindPreRestoreNotice, and rewind/fork helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./historyActionErrors.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, FileText, RotateCcw, Undo2 } from 'lucide-react';
import { Badge, Button, Dialog, showToast, type BadgeTone, type ShowToastInput } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  toScopeKey, type ConversationRecord, type ForkConversationInput, type RewindAffectedFile,
  type RewindAffectedFileStatus, type RewindCommitInput, type RewindCommitResult, type RewindPreviewResult,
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
export interface RestoreConflictItem {
  readonly path: string;
  readonly reason: string;
  readonly detail: string;
}
export interface GuardedRewindPreviewResult extends RewindPreviewResult {
  readonly conflicts?: readonly RestoreConflictItem[];
  readonly wouldRestore?: readonly string[];
  readonly missingInRef?: readonly string[];
}
export interface GuardedRewindCommitInput extends RewindCommitInput {
  readonly forceOverwriteUntracked?: boolean;
  readonly capturePreRestoreRef?: boolean;
}
export interface GuardedRewindCommitResult extends RewindCommitResult {
  readonly preRestoreRef?: string;
  readonly conflicts?: readonly RestoreConflictItem[];
  readonly failedFiles?: readonly string[];
  readonly restoreOk?: boolean;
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
  commitRewind: (conversationId: string, input: GuardedRewindCommitInput) => Promise<GuardedRewindCommitResult>;
  setDraft: (conversationId: string, threadId: string | null, content: string) => void;
  notifyToast: (input: ShowToastInput) => unknown;
  focusComposer?: (scopeKey: string) => void;
  clearMessageEdit?: (scopeKey: string) => void;
  onClose?: () => void;
}
export type RewindCommitOutcome =
  | { status: 'committed'; result: GuardedRewindCommitResult }
  | { status: 'session_running'; restoreFiles: boolean; message: string }
  | { status: 'error'; message: string };
export interface ForkActionDeps {
  forkConversation: (conversationId: string, input: ForkConversationInput) => Promise<ConversationRecord>;
  notifyToast: (input: ShowToastInput) => unknown;
}
export type ForkActionOutcome = { ok: true; conversation: ConversationRecord } | { ok: false; message: string };

export function resolveRewindRestoreAvailability(preview: RewindPreviewResult): RewindRestoreAvailability {
  const fileCount = preview.affectedFiles.length;
  const canRestore = preview.canRestoreFiles && fileCount > 0;
  return {
    canRestore, fileCount,
    restoreButtonLabel: canRestore ? i18n.t('chat:rewind.restoreBtnWithCount', { count: fileCount }) : i18n.t('chat:rewind.restoreBtnFallback'),
    disabledHint: canRestore ? null : preview.unavailableReason?.trim() || i18n.t('chat:rewind.noWorkspaceChanges'),
  };
}

export function resolveRewindChatOnlyAvailability(preview: RewindPreviewResult): RewindChatOnlyAvailability {
  if (preview.messagesToRemove > 0) return { canRewindChatOnly: true, disabledHint: null };
  const hasFiles = preview.canRestoreFiles && preview.affectedFiles.length > 0;
  return {
    canRewindChatOnly: false,
    disabledHint: hasFiles ? i18n.t('chat:rewind.noChatHistoryWithFiles') : i18n.t('chat:rewind.noChatOrFiles'),
  };
}

export function getAffectedFileStatusMeta(status: RewindAffectedFileStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case 'modified': return { label: i18n.t('chat:rewind.statusModified'), tone: 'warn' };
    case 'added': return { label: i18n.t('chat:rewind.statusAdded'), tone: 'ok' };
    case 'deleted': return { label: i18n.t('chat:rewind.statusDeleted'), tone: 'danger' };
    default: return { label: i18n.t('chat:rewind.statusChanged'), tone: 'neutral' };
  }
}

function buildRewindSuccessToast(result: GuardedRewindCommitResult): ShowToastInput {
  const restoredCount = result.restoredFiles.length;
  const base = restoredCount > 0
    ? i18n.t('chat:rewind.toastDetailWithFiles', { removed: result.removedCount, restored: restoredCount })
    : i18n.t('chat:rewind.toastDetailChatOnly', { removed: result.removedCount });
  return {
    kind: 'success',
    title: restoredCount > 0 ? i18n.t('chat:rewind.toastTitleWithFiles') : i18n.t('chat:rewind.toastTitleChatOnly'),
    detail: result.preRestoreRef ? i18n.t('chat:rewind.toastDetailWithRef', { base, ref: result.preRestoreRef }) : base,
  };
}

function buildRewindCommitPayload(input: {
  targetMessageId: string; threadId: string | null; restoreFiles: boolean;
  abortActive?: boolean; forceOverwriteUntracked?: boolean; capturePreRestoreRef?: boolean;
}): GuardedRewindCommitInput {
  const captureRef = input.capturePreRestoreRef ?? input.restoreFiles;
  return {
    targetMessageId: input.targetMessageId,
    includeTarget: true,
    restoreFiles: input.restoreFiles,
    threadId: input.threadId,
    ...(input.abortActive ? { abortActive: true } : {}),
    ...(input.forceOverwriteUntracked ? { forceOverwriteUntracked: true } : {}),
    ...(captureRef ? { capturePreRestoreRef: true } : {}),
  };
}

export async function executeRewindCommitAction(
  deps: RewindCommitDeps,
  input: {
    conversationId: string; threadId: string | null; targetMessageId: string;
    restoreFiles: boolean; abortActive?: boolean; forceOverwriteUntracked?: boolean; capturePreRestoreRef?: boolean;
  },
): Promise<RewindCommitOutcome> {
  try {
    const result = await deps.commitRewind(input.conversationId, buildRewindCommitPayload(input));
    const scopeKey = toScopeKey(input.conversationId, input.threadId);
    (deps.clearMessageEdit ?? clearMessageEdit)(scopeKey);
    if (result.draftText.trim().length > 0) deps.setDraft(input.conversationId, input.threadId, result.draftText);
    (deps.focusComposer ?? requestComposerFocus)(scopeKey);
    deps.notifyToast(buildRewindSuccessToast(result));
    if (result.restoreOk !== false) deps.onClose?.();
    return { status: 'committed', result };
  } catch (err) {
    if (!input.abortActive && isSessionRunningError(err)) {
      return { status: 'session_running', restoreFiles: input.restoreFiles, message: i18n.t('chat:rewind.errSessionRunning') };
    }
    return { status: 'error', message: extractHistoryActionErrorMessage(err, i18n.t('chat:rewind.errCommitFailed')) };
  }
}

export async function executeForkConversationAction(
  deps: ForkActionDeps,
  input: { conversationId: string; targetMessageId: string; threadId: string | null },
): Promise<ForkActionOutcome> {
  try {
    const conversation = await deps.forkConversation(input.conversationId, { targetMessageId: input.targetMessageId, threadId: input.threadId });
    deps.notifyToast({ kind: 'success', title: i18n.t('chat:rewind.forkSuccessTitle'), detail: conversation.title });
    return { ok: true, conversation };
  } catch (err) {
    const message = extractHistoryActionErrorMessage(err, i18n.t('chat:rewind.forkFailedFallback'));
    deps.notifyToast({ kind: 'error', title: i18n.t('chat:rewind.forkFailedTitle'), detail: message });
    return { ok: false, message };
  }
}

async function fetchDryRunConflictsBestEffort(
  conversationId: string,
  targetMessageId: string,
  threadId: string | null,
): Promise<Partial<GuardedRewindPreviewResult> | null> {
  const baseUrl = daemonStore.getState().daemonBaseUrl;
  if (!baseUrl || typeof globalThis.fetch !== 'function') return null;
  try {
    const url = `${baseUrl.replace(/\/+$/, '')}/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(targetMessageId)}/rewind-preview`;
    const res = await globalThis.fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeTarget: true, threadId }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean; data?: Partial<GuardedRewindPreviewResult> };
    return json.ok && json.data ? json.data : null;
  } catch { return null; }
}

function useRewindPreviewEffect(open: boolean, conversationId: string, targetMessageId: string, threadId: string | null) {
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<GuardedRewindPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setPreview(null);
    setPreviewError(null);
    daemonStore
      .previewRewind(conversationId, { targetMessageId, includeTarget: true, threadId })
      .then(async (res: GuardedRewindPreviewResult) => {
        if (cancelled) return;
        if (res.conflicts === undefined && res.canRestoreFiles) {
          const extra = await fetchDryRunConflictsBestEffort(conversationId, targetMessageId, threadId);
          if (!cancelled) { setPreview(extra ? { ...res, ...extra } : res); return; }
        }
        if (!cancelled) setPreview(res);
      })
      .catch((err) => { if (!cancelled) setPreviewError(extractHistoryActionErrorMessage(err, i18n.t('chat:rewind.previewFailed'))); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, conversationId, targetMessageId, threadId]);

  return { loading, preview, previewError };
}

function RewindAffectedFileList({ files }: { files: readonly RewindAffectedFile[] }) {
  const { t } = useTranslation('chat');
  if (files.length === 0) {
    return (
      <div className="mbot-rewind-state-box">
        <FileText size={18} aria-hidden="true" />
        <span>{t('rewind.noAffectedFiles')}</span>
      </div>
    );
  }
  return (
    <div className="mbot-rewind-files" role="list" aria-label={t('rewind.affectedFilesAria')} data-testid="rewind-affected-files">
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

function formatConflictReasonLabel(reason: string): string {
  if (reason === 'untracked_collision') return i18n.t('chat:rewind.conflictUntracked');
  if (reason === 'directory_collision') return i18n.t('chat:rewind.conflictDirectory');
  return i18n.t('chat:rewind.conflictPath');
}

export function RewindRestoreConflictsAlert({
  conflicts,
  forceOverwriteUntracked,
  onToggleForceOverwrite,
}: {
  conflicts?: readonly RestoreConflictItem[];
  forceOverwriteUntracked: boolean;
  onToggleForceOverwrite: (checked: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  if (!conflicts || conflicts.length === 0) return null;
  const hasUntracked = conflicts.some((c) => c.reason === 'untracked_collision');
  return (
    <div className="mbot-rewind-conflict" role="alert" data-testid="rewind-restore-conflicts">
      <div className="mbot-rewind-conflict__text" style={{ width: '100%' }}>
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{t('rewind.conflictsTitle', { count: conflicts.length })}</span>
      </div>
      <div className="mbot-rewind-files" style={{ width: '100%', maxHeight: 110 }}>
        {conflicts.map((c) => (
          <div key={`${c.reason}:${c.path}`} className="mbot-rewind-file-row">
            <span className="mbot-rewind-file-row__path" title={c.detail}>{c.path}</span>
            <Badge tone="warn" size="xs">{formatConflictReasonLabel(c.reason)}</Badge>
          </div>
        ))}
      </div>
      {hasUntracked ? (
        <label data-testid="rewind-force-overwrite-toggle" style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', cursor: 'pointer', color: 'var(--text-primary)' }}>
          <input type="checkbox" checked={forceOverwriteUntracked} onChange={(e) => onToggleForceOverwrite(e.target.checked)} />
          <span>{t('rewind.forceOverwriteUntracked')}</span>
        </label>
      ) : null}
    </div>
  );
}

export function RewindPreRestoreNotice({
  preRestoreRef,
  willCaptureSafetyRef = false,
}: {
  preRestoreRef?: string | null;
  willCaptureSafetyRef?: boolean;
}) {
  const { t } = useTranslation('chat');
  if (preRestoreRef) {
    return (
      <div className="mbot-rewind-hint" data-testid="rewind-prerestore-notice">
        <Badge tone="ok" size="xs">{t('rewind.snapshotCreatedBadge')}</Badge>
        <span title={preRestoreRef}>{t('rewind.snapshotRefLabel', { ref: preRestoreRef })}</span>
      </div>
    );
  }
  if (!willCaptureSafetyRef) return null;
  return (
    <div className="mbot-rewind-hint" data-testid="rewind-prerestore-hint">
      <Badge tone="info" size="xs">{t('rewind.snapshotProtectBadge')}</Badge>
      <span>{t('rewind.snapshotProtectDesc')}</span>
    </div>
  );
}

function RewindConflictAlert({
  commitError, conflictRestoreFiles, committing, onAbortAndRewind,
}: {
  commitError: string | null; conflictRestoreFiles: boolean | null; committing: boolean; onAbortAndRewind: (restoreFiles: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  if (!commitError) return null;
  return (
    <div className="mbot-rewind-conflict" role="alert" data-testid="rewind-commit-error">
      <span className="mbot-rewind-conflict__text"><AlertTriangle size={14} aria-hidden="true" /><span>{commitError}</span></span>
      {conflictRestoreFiles !== null ? (
        <Button variant="danger" size="sm" loading={committing} onClick={() => onAbortAndRewind(conflictRestoreFiles)}>{t('rewind.abortAndRewind')}</Button>
      ) : null}
    </div>
  );
}

function resolveRewindBodyHint(
  preview: GuardedRewindPreviewResult,
  availability: RewindRestoreAvailability,
  chatOnly: RewindChatOnlyAvailability,
): { testId: string; text: string } | null {
  if (!chatOnly.canRewindChatOnly && !availability.canRestore) {
    const reason = preview.unavailableReason?.trim();
    return { testId: 'rewind-nothing-to-rollback-hint', text: reason ? `${chatOnly.disabledHint}（${reason}）` : (chatOnly.disabledHint ?? '') };
  }
  if (availability.disabledHint) return { testId: 'rewind-restore-disabled-hint', text: availability.disabledHint };
  if (chatOnly.disabledHint) return { testId: 'rewind-chat-disabled-hint', text: chatOnly.disabledHint };
  return null;
}

export function RewindDialogBody({
  loading, previewError, preview, commitError, conflictRestoreFiles, committing,
  forceOverwriteUntracked = false, onToggleForceOverwrite = () => undefined, preRestoreRef = null, onAbortAndRewind,
}: {
  loading: boolean; previewError: string | null; preview: GuardedRewindPreviewResult | null; commitError: string | null;
  conflictRestoreFiles: boolean | null; committing: boolean; forceOverwriteUntracked?: boolean;
  onToggleForceOverwrite?: (checked: boolean) => void; preRestoreRef?: string | null; onAbortAndRewind: (restoreFiles: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  if (loading) {
    return <div className="mbot-rewind-state-box"><span className="mbot-spinner" aria-hidden="true" /><span>{t('rewind.loadingPreview')}</span></div>;
  }
  if (previewError || !preview) {
    return (
      <div className="mbot-rewind-conflict" role="alert">
        <span className="mbot-rewind-conflict__text"><AlertTriangle size={14} aria-hidden="true" /><span>{previewError ?? t('rewind.previewUnavailable')}</span></span>
      </div>
    );
  }
  const availability = resolveRewindRestoreAvailability(preview);
  const chatOnly = resolveRewindChatOnlyAvailability(preview);
  const bodyHint = resolveRewindBodyHint(preview, availability, chatOnly);
  return (
    <div className="mbot-rewind-body">
      <div className="mbot-rewind-summary">
        <span>{t('rewind.summaryHeading')}</span>
        <span className="mbot-rewind-summary__count">{t('rewind.summaryCount', { count: preview.messagesToRemove })}</span>
      </div>
      <RewindAffectedFileList files={preview.affectedFiles} />
      <RewindRestoreConflictsAlert conflicts={preview.conflicts} forceOverwriteUntracked={forceOverwriteUntracked} onToggleForceOverwrite={onToggleForceOverwrite} />
      <RewindPreRestoreNotice preRestoreRef={preRestoreRef} willCaptureSafetyRef={availability.canRestore} />
      {bodyHint ? <div className="mbot-rewind-hint" data-testid={bodyHint.testId}><span>{bodyHint.text}</span></div> : null}
      <RewindConflictAlert commitError={commitError} conflictRestoreFiles={conflictRestoreFiles} committing={committing} onAbortAndRewind={onAbortAndRewind} />
    </div>
  );
}

export function RewindDialogFooter({
  preview, loading, committing, onClose, onCommit,
}: {
  preview: RewindPreviewResult | null; loading: boolean; committing: boolean; onClose: () => void; onCommit: (restoreFiles: boolean) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  if (loading || !preview) return <Button variant="secondary" size="md" onClick={onClose}>{t('common:close')}</Button>;
  const availability = resolveRewindRestoreAvailability(preview);
  const chatOnly = resolveRewindChatOnlyAvailability(preview);
  return (
    <div className="mbot-rewind-footer">
      <Button variant="ghost" size="md" disabled={committing} onClick={onClose}>{t('common:cancel')}</Button>
      <Button variant="secondary" size="md" loading={committing} disabled={committing || !chatOnly.canRewindChatOnly} title={chatOnly.disabledHint ?? undefined} onClick={() => onCommit(false)}>
        <Undo2 size={14} aria-hidden="true" /><span>{t('chat:rewind.chatOnlyBtn')}</span>
      </Button>
      <Button variant="cta" size="md" loading={committing} disabled={committing || !availability.canRestore} title={availability.disabledHint ?? undefined} onClick={() => onCommit(true)}>
        <RotateCcw size={14} aria-hidden="true" /><span>{availability.restoreButtonLabel}</span>
      </Button>
    </div>
  );
}

function useRewindCommitController(open: boolean, conversationId: string, threadId: string | null, targetMessageId: string, onClose: () => void) {
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [conflictRestoreFiles, setConflictRestoreFiles] = useState<boolean | null>(null);
  const [forceOverwriteUntracked, setForceOverwriteUntracked] = useState(false);
  const [preRestoreRef, setPreRestoreRef] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCommitError(null); setConflictRestoreFiles(null); setForceOverwriteUntracked(false); setPreRestoreRef(null);
  }, [open, targetMessageId]);

  const handleCommit = async (restoreFiles: boolean, abortActive = false): Promise<void> => {
    if (committing) return;
    setCommitting(true); setCommitError(null);
    const outcome = await executeRewindCommitAction(
      { commitRewind: daemonStore.commitRewind, setDraft: daemonStore.setDraft, notifyToast: showToast, focusComposer: requestComposerFocus, clearMessageEdit, onClose },
      { conversationId, threadId, targetMessageId, restoreFiles, abortActive, forceOverwriteUntracked, capturePreRestoreRef: restoreFiles },
    );
    setCommitting(false);
    if (outcome.status === 'committed') {
      if (outcome.result.preRestoreRef) setPreRestoreRef(outcome.result.preRestoreRef);
      if (outcome.result.restoreOk === false) {
        setCommitError(i18n.t('chat:rewind.skippedConflictsError', { count: outcome.result.failedFiles?.length ?? 0 }));
      }
      return;
    }
    setConflictRestoreFiles(outcome.status === 'session_running' ? outcome.restoreFiles : null);
    setCommitError(outcome.message);
  };

  return { committing, commitError, conflictRestoreFiles, forceOverwriteUntracked, setForceOverwriteUntracked, preRestoreRef, handleCommit };
}

export function RewindConfirmDialog({ open, conversationId, threadId, targetMessageId, onClose }: RewindConfirmDialogProps) {
  const { t } = useTranslation('chat');
  const { loading, preview, previewError } = useRewindPreviewEffect(open, conversationId, targetMessageId, threadId);
  const ctrl = useRewindCommitController(open, conversationId, threadId, targetMessageId, onClose);
  return (
    <Dialog
      open={open}
      onClose={ctrl.committing ? () => undefined : onClose}
      closeOnEsc={!ctrl.committing}
      maxWidth="lg"
      title={t('rewind.dialogTitle')}
      description={t('rewind.dialogDesc')}
      footer={<RewindDialogFooter preview={preview} loading={loading} committing={ctrl.committing} onClose={onClose} onCommit={(restoreFiles) => void ctrl.handleCommit(restoreFiles, false)} />}
    >
      <RewindDialogBody
        loading={loading} previewError={previewError} preview={preview} commitError={ctrl.commitError}
        conflictRestoreFiles={ctrl.conflictRestoreFiles} committing={ctrl.committing}
        forceOverwriteUntracked={ctrl.forceOverwriteUntracked} onToggleForceOverwrite={ctrl.setForceOverwriteUntracked}
        preRestoreRef={ctrl.preRestoreRef} onAbortAndRewind={(restoreFiles) => void ctrl.handleCommit(restoreFiles, true)}
      />
    </Dialog>
  );
}
