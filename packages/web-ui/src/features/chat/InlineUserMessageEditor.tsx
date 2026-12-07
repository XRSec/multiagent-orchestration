/**
 * Purpose: Inline user message editor that rewinds inclusive of the target message and resends edited text.
 * Context: Mounted inside MessageBubble when editing a user prompt; handles 409 SESSION_RUNNING cleanly.
 * Exports/Usage: Export InlineUserMessageEditor, submitInlineUserMessageEdit, isSessionRunningError, and helper types.
 * Prerequisites: React 19, lucide-react, ../../api/daemonClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useState, type KeyboardEvent } from 'react';
import { AlertTriangle, Send, X } from 'lucide-react';
import { DaemonApiError } from '../../api/daemonClient.ts';
import { Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { RewindCommitInput, RewindCommitResult } from '../../types/index.ts';
import './rewindDialog.css';

export interface InlineUserMessageEditorProps {
  conversationId: string;
  threadId: string | null;
  messageId: string;
  initialContent: string;
  onClose: () => void;
}

export interface InlineEditDeps {
  commitRewind: (conversationId: string, input: RewindCommitInput) => Promise<RewindCommitResult>;
  sendMessage: (input: { conversationId: string; threadId?: string | null; content: string }) => Promise<unknown>;
}

export interface InlineEditSubmitInput {
  conversationId: string;
  threadId: string | null;
  targetMessageId: string;
  draft: string;
  abortActive?: boolean;
}

export type InlineEditOutcome =
  | { status: 'sent' }
  | { status: 'session_running'; message: string }
  | { status: 'error'; message: string };

export function isSessionRunningError(err: unknown): boolean {
  if (err instanceof DaemonApiError) {
    return err.status === 409 || err.code === 'SESSION_RUNNING';
  }
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; code?: unknown };
  return rec.status === 409 || rec.code === 'SESSION_RUNNING';
}

export function extractHistoryActionErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  return fallback;
}

export async function submitInlineUserMessageEdit(
  deps: InlineEditDeps,
  input: InlineEditSubmitInput,
): Promise<InlineEditOutcome> {
  const trimmed = input.draft.trim();
  if (!trimmed) {
    return { status: 'error', message: '请输入消息内容后再发送。' };
  }
  try {
    await deps.commitRewind(input.conversationId, {
      targetMessageId: input.targetMessageId,
      includeTarget: true,
      restoreFiles: false,
      ...(input.abortActive ? { abortActive: true } : {}),
      threadId: input.threadId,
    });
    await deps.sendMessage({
      conversationId: input.conversationId,
      threadId: input.threadId,
      content: trimmed,
    });
    return { status: 'sent' };
  } catch (err) {
    if (!input.abortActive && isSessionRunningError(err)) {
      return { status: 'session_running', message: '当前仍有进行中的回复，无法直接覆盖重发。' };
    }
    return { status: 'error', message: extractHistoryActionErrorMessage(err, '编辑并重发失败，请稍后重试。') };
  }
}

function handleInlineEditorKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  canSubmit: boolean,
  onSubmit: () => void,
  onCancel: () => void,
): void {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    if (canSubmit) onSubmit();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    onCancel();
  }
}

function InlineEditAlertBanner({
  error,
  sessionRunning,
  busy,
  onAbortAndRetry,
}: {
  error: string | null;
  sessionRunning: boolean;
  busy: boolean;
  onAbortAndRetry: () => void;
}) {
  if (!error) return null;
  return (
    <div className="mbot-inline-editor__alert" role="alert" data-testid="inline-edit-error">
      <span className="mbot-inline-editor__alert-msg">
        <AlertTriangle size={13} aria-hidden="true" />
        <span>{error}</span>
      </span>
      {sessionRunning ? (
        <Button variant="danger" size="xs" loading={busy} onClick={onAbortAndRetry}>
          中止当前回复并重发
        </Button>
      ) : null}
    </div>
  );
}

function InlineEditFooter({
  busy, canSubmit, onCancel, onSubmit,
}: {
  busy: boolean; canSubmit: boolean; onCancel: () => void; onSubmit: () => void;
}) {
  return (
    <div className="mbot-inline-editor__footer">
      <span className="mbot-inline-editor__hint">Cmd/Ctrl + Enter 重发 · Esc 取消</span>
      <div className="mbot-inline-editor__actions">
        <Button variant="ghost" size="xs" disabled={busy} onClick={onCancel}>
          <X size={12} aria-hidden="true" /><span>取消</span>
        </Button>
        <Button variant="cta" size="xs" loading={busy} disabled={!canSubmit} onClick={onSubmit}>
          <Send size={12} aria-hidden="true" /><span>重新发送</span>
        </Button>
      </div>
    </div>
  );
}

export function InlineUserMessageEditor({
  conversationId, threadId, messageId, initialContent, onClose,
}: InlineUserMessageEditorProps) {
  const [draft, setDraft] = useState(initialContent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionRunning, setSessionRunning] = useState(false);
  const canSubmit = draft.trim().length > 0 && !busy;

  const runSubmit = async (abortActive = false): Promise<void> => {
    if (busy || draft.trim().length === 0) return;
    setBusy(true);
    setError(null);
    const outcome = await submitInlineUserMessageEdit(daemonStore, {
      conversationId, threadId, targetMessageId: messageId, draft, abortActive,
    });
    setBusy(false);
    if (outcome.status === 'sent') { onClose(); return; }
    setSessionRunning(outcome.status === 'session_running');
    setError(outcome.message);
  };

  return (
    <div className="mbot-inline-editor" data-testid="inline-user-message-editor">
      <textarea
        className="mbot-inline-editor__textarea" aria-label="编辑用户消息" value={draft} disabled={busy} autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => handleInlineEditorKeyDown(e, canSubmit, () => void runSubmit(false), onClose)}
      />
      <InlineEditAlertBanner error={error} sessionRunning={sessionRunning} busy={busy} onAbortAndRetry={() => void runSubmit(true)} />
      <InlineEditFooter busy={busy} canSubmit={canSubmit} onCancel={onClose} onSubmit={() => void runSubmit(false)} />
    </div>
  );
}
