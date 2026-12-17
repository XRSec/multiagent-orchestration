/**
 * Purpose: Confirmation dialog and reusable React hook intercepting trash actions when a conversation has running tasks.
 * Context: Shared across ConversationHeaderBar, GroupSettingsDangerZone, and SidebarPane so running turns are never silently killed.
 * Exports/Usage: Export ConfirmTrashRunningDialog, ConfirmTrashRunningDialogProps, useGuardedTrashConversation, GuardedTrashOptions, GuardedTrashController.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./runningConversationGuard.ts.
 */
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import { Button, Dialog } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import {
  buildTrashRunningWarningText,
  dispatchGuardedTrashRequest,
  type PendingTrashTarget,
  type RunningConversationGuardState,
} from './runningConversationGuard.ts';

export interface ConfirmTrashRunningDialogProps {
  readonly conversation: ConversationRecord | null;
  readonly runningCount: number;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

export interface GuardedTrashOptions {
  readonly onTrashed?: (conversation: ConversationRecord) => void;
  readonly onError?: (err: unknown) => void;
  readonly trashFn?: (conversation: ConversationRecord) => Promise<unknown>;
  readonly getState?: () => RunningConversationGuardState;
}

export interface GuardedTrashController {
  readonly pending: PendingTrashTarget | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly requestTrash: (conversation: ConversationRecord) => void;
  readonly cancelTrash: () => void;
  readonly confirmTrash: () => Promise<void>;
  readonly dialogProps: ConfirmTrashRunningDialogProps;
}

export function ConfirmTrashRunningDialog({
  conversation,
  runningCount,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: ConfirmTrashRunningDialogProps) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <Dialog
      open={conversation !== null}
      onClose={() => { if (!busy) onClose(); }}
      maxWidth="sm"
      title={t('chat:confirmTrash.title')}
      description={conversation ? t('chat:confirmTrash.description', { title: conversation.title }) : undefined}
      footer={
        <>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            data-testid="confirm-trash-running-cancel-btn"
            onClick={onClose}
          >
            {t('common:cancel')}
          </Button>
          <Button
            variant="danger"
            size="sm"
            loading={busy}
            data-testid="confirm-trash-running-confirm-btn"
            onClick={onConfirm}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('chat:confirmTrash.confirmBtn')}</span>
          </Button>
        </>
      }
    >
      <div
        data-testid="confirm-trash-running-dialog"
        style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '12.5px', color: 'var(--text-secondary)' }}
      >
        <span>{buildTrashRunningWarningText(runningCount)}</span>
        {error ? <span role="alert" style={{ color: 'var(--status-danger)' }}>{error}</span> : null}
      </div>
    </Dialog>
  );
}

function useTrashExecution(
  optionsRef: { current: GuardedTrashOptions | undefined },
  setPending: (next: PendingTrashTarget | null) => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const executeTrash = useCallback(async (conversation: ConversationRecord): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const customTrash = optionsRef.current?.trashFn;
      await (customTrash ? customTrash(conversation) : daemonStore.trashConversation(conversation.id));
      setPending(null);
      optionsRef.current?.onTrashed?.(conversation);
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('chat:confirmTrash.failed'));
      optionsRef.current?.onError?.(err);
    } finally {
      setBusy(false);
    }
  }, [optionsRef, setPending]);

  return { busy, error, setError, executeTrash };
}

export function useGuardedTrashConversation(options?: GuardedTrashOptions): GuardedTrashController {
  const [pending, setPending] = useState<PendingTrashTarget | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const { busy, error, setError, executeTrash } = useTrashExecution(optionsRef, setPending);

  const requestTrash = useCallback((conversation: ConversationRecord): void => {
    if (busy) return;
    setError(null);
    const state = optionsRef.current?.getState ? optionsRef.current.getState() : daemonStore.getState();
    dispatchGuardedTrashRequest({ state, conversation, onRequireConfirm: setPending, onTrashImmediate: executeTrash });
  }, [busy, setError, executeTrash]);

  const cancelTrash = useCallback((): void => {
    if (busy) return;
    setPending(null);
    setError(null);
  }, [busy, setError]);

  const confirmTrash = useCallback(async (): Promise<void> => {
    if (!pending || busy) return;
    await executeTrash(pending.conversation);
  }, [pending, busy, executeTrash]);

  return {
    pending, busy, error, requestTrash, cancelTrash, confirmTrash,
    dialogProps: {
      conversation: pending?.conversation ?? null,
      runningCount: pending?.runningCount ?? 0,
      busy,
      error,
      onClose: cancelTrash,
      onConfirm: () => { void confirmTrash(); },
    },
  };
}
