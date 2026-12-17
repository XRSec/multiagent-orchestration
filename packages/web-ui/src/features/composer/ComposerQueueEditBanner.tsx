/**
 * Purpose: Slim calm context banner inside ComposerBar when editing a queued message via the main composer input.
 * Context: Shows active editing state, optional group recipient badge, and pull-back-to-draft / cancel / save controls.
 * Exports/Usage: Export ComposerQueueEditBanner and ComposerQueueEditBannerProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./queueEditStore.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check, CornerDownLeft } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import '../../i18n/index.ts';
import { resolveQueuePartnerLabel } from '../../store/daemonStateHistory.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ActiveQueueEditTarget } from './queueEditStore.ts';
import './composerQueue.css';

export interface ComposerQueueEditBannerProps {
  target: ActiveQueueEditTarget;
  canSave: boolean;
  busy: boolean;
  onPullToDraft: () => void;
  onCancel: () => void;
  onSave: () => void;
}

function QueueEditBannerActions({
  canSave,
  busy,
  onPullToDraft,
  onCancel,
  onSave,
}: Pick<ComposerQueueEditBannerProps, 'canSave' | 'busy' | 'onPullToDraft' | 'onCancel' | 'onSave'>) {
  const { t } = useTranslation(['composer', 'common']);
  return (
    <div className="mbot-queue-edit-banner__actions">
      <Button variant="ghost" size="xs" disabled={busy} title={t('composer:queueEdit.pullToDraftTitle')} onClick={onPullToDraft}>
        <CornerDownLeft size={12} aria-hidden="true" />
        <span>{t('composer:queueEdit.pullToDraftLabel')}</span>
      </Button>
      <Button variant="ghost" size="xs" disabled={busy} title={t('composer:queueEdit.cancelTitle')} onClick={onCancel}>
        <span>{t('common:cancel')}</span>
      </Button>
      <Button
        variant="primary"
        size="xs"
        className="mbot-queue-edit-banner__save"
        loading={busy}
        disabled={!canSave || busy}
        title={t('composer:queueEdit.saveTitle')}
        onClick={onSave}
      >
        {!busy ? <Check size={12} aria-hidden="true" /> : null}
        <span>{t('common:save')}</span>
      </Button>
    </div>
  );
}

export function ComposerQueueEditBanner(p: ComposerQueueEditBannerProps) {
  const { t } = useTranslation('composer');
  const isGroupChat = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === p.target.conversationId)?.kind === 'group',
  );
  const partners = useDaemonStore((s) => s.partners);
  const partnerLabel = isGroupChat ? resolveQueuePartnerLabel(p.target.recipientId, partners) : null;

  return (
    <div className="mbot-queue-edit-banner" role="region" aria-label={t('queueEdit.regionAria')} data-testid="composer-queue-edit-banner">
      <div className="mbot-queue-edit-banner__info">
        <span className="mbot-queue-edit-banner__dot" aria-hidden="true" />
        <span className="mbot-queue-edit-banner__label">{t('queueEdit.regionAria')}</span>
        {partnerLabel ? <Badge tone="info" size="xs" mono>@{partnerLabel}</Badge> : null}
      </div>
      <QueueEditBannerActions
        canSave={p.canSave}
        busy={p.busy}
        onPullToDraft={p.onPullToDraft}
        onCancel={p.onCancel}
        onSave={p.onSave}
      />
    </div>
  );
}
