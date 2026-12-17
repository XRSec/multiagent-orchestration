/**
 * Purpose: Slim calm context banner inside ComposerBar when editing a historical user message to rewind and resend.
 * Context: Displays active rewind-edit status, cancel/submit actions, and inline session-running conflict or error feedback.
 * Exports/Usage: Export ComposerMessageEditBanner and ComposerMessageEditBannerProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./messageEditStore.ts, ./composerQueue.css.
 */
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import '../../i18n/index.ts';
import type { ActiveMessageEditTarget } from './messageEditStore.ts';
import './composerQueue.css';

export interface ComposerMessageEditBannerProps {
  target: ActiveMessageEditTarget;
  canSubmit: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  onAbortAndResend: () => void;
}

function MessageEditBannerActions({
  canSubmit,
  submitting,
  onCancel,
  onSubmit,
}: {
  canSubmit: boolean;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation(['composer', 'common']);
  return (
    <div className="mbot-message-edit-banner__actions">
      <Button
        variant="ghost"
        size="xs"
        disabled={submitting}
        title={t('composer:messageEdit.cancelTitle')}
        data-testid="composer-message-edit-cancel"
        onClick={onCancel}
      >
        <span>{t('common:cancel')}</span>
      </Button>
      <Button
        variant="primary"
        size="xs"
        className="mbot-message-edit-banner__submit"
        loading={submitting}
        disabled={!canSubmit || submitting}
        title={t('composer:messageEdit.submitTitle')}
        data-testid="composer-message-edit-submit"
        onClick={onSubmit}
      >
        {!submitting ? <RotateCcw size={12} aria-hidden="true" /> : null}
        <span>{t('composer:messageEdit.submitLabel')}</span>
      </Button>
    </div>
  );
}

function MessageEditConflictOrError({
  target,
  onAbortAndResend,
}: {
  target: ActiveMessageEditTarget;
  onAbortAndResend: () => void;
}) {
  const { t } = useTranslation('composer');
  if (target.sessionRunningConflict) {
    return (
      <div className="mbot-message-edit-banner__conflict" role="alert">
        <span className="mbot-message-edit-banner__conflict-text">{t('messageEdit.conflictNotice')}</span>
        <Button
          variant="secondary"
          size="xs"
          className="mbot-message-edit-banner__abort-resend"
          disabled={target.submitting}
          data-testid="composer-message-edit-abort-resend"
          onClick={onAbortAndResend}
        >
          <span>{t('messageEdit.abortAndResend')}</span>
        </Button>
      </div>
    );
  }
  if (target.error) {
    return (
      <div className="mbot-message-edit-banner__error" role="alert">
        <span>{target.error}</span>
      </div>
    );
  }
  return null;
}

export function ComposerMessageEditBanner(p: ComposerMessageEditBannerProps) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-message-edit-banner" role="region" aria-label={t('messageEdit.regionAria')}>
      <div className="mbot-message-edit-banner__row" data-testid="composer-message-edit-banner">
        <div className="mbot-message-edit-banner__info">
          <span className="mbot-message-edit-banner__dot" aria-hidden="true" />
          <span className="mbot-message-edit-banner__label">{t('messageEdit.bannerLabel')}</span>
        </div>
        <MessageEditBannerActions
          canSubmit={p.canSubmit}
          submitting={p.target.submitting}
          onCancel={p.onCancel}
          onSubmit={p.onSubmit}
        />
      </div>
      <MessageEditConflictOrError target={p.target} onAbortAndResend={p.onAbortAndResend} />
    </div>
  );
}
