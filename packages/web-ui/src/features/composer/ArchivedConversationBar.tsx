/**
 * Purpose: Read-only footer banner replacing ComposerBar input surfaces when a conversation is archived.
 * Context: Mounted by ComposerBar whenever conversation.archivedAt is set; supports one-click unarchive via daemonStore.
 * Exports/Usage: Export ArchivedConversationBar and ArchivedConversationBarProps from './ArchivedConversationBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive } from 'lucide-react';
import { Button, showToast } from '../../components/ui/index.ts';
import '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import './archivedConversationBar.css';

export interface ArchivedConversationBarProps {
  readonly conversationId: string;
  readonly onUnarchive?: () => Promise<unknown> | void;
}

export function ArchivedConversationBar({ conversationId, onUnarchive }: ArchivedConversationBarProps) {
  const { t } = useTranslation('composer');
  const [busy, setBusy] = useState(false);

  const handleUnarchive = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      if (onUnarchive) {
        await onUnarchive();
      } else {
        await daemonStore.setConversationArchived(conversationId, false);
      }
    } catch (err) {
      showToast({
        kind: 'error',
        title: t('archived.unarchiveErrorTitle'),
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mbot-archived-bar" data-testid="archived-conversation-banner" role="status">
      <div className="mbot-archived-bar__info">
        <Archive size={16} aria-hidden="true" className="mbot-archived-bar__icon" />
        <span className="mbot-archived-bar__text">{t('archived.readOnlyNotice')}</span>
      </div>
      <Button
        variant="cta"
        size="sm"
        loading={busy}
        disabled={busy}
        data-testid="unarchive-conversation-btn"
        onClick={() => void handleUnarchive()}
      >
        {t('archived.unarchiveAndContinue')}
      </Button>
    </div>
  );
}
