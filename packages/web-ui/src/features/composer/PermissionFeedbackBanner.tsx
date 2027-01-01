/**
 * Purpose: Compact composer banner notifying users when sending a message will decline a pending permission with corrective feedback.
 * Context: Renders directly above ComposerBar input with explicit opt-out toggle preserving user control.
 * Exports/Usage: Export PermissionFeedbackBanner and PermissionFeedbackBannerProps.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./permissionFeedbackModel.ts, ./composerQueue.css.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import '../../i18n/index.ts';
import { Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { PermissionOption, PermissionRespondInput, PermissionTicketRecord } from '../../types/index.ts';
import { formatPermissionToolLabel } from '../chat/permissionDisplayFormat.ts';
import { isAllowOption, isRejectOption } from '../threads-cards/threadsCardsModel.ts';
import { isAskQuestionPermissionTicket } from './permissionFeedbackModel.ts';
import './composerQueue.css';

export interface PermissionFeedbackBannerProps {
  readonly ticket: PermissionTicketRecord | null | undefined;
  readonly partnerName: string;
  readonly declineOnSend: boolean;
  readonly onToggleDeclineOnSend: (next: boolean) => void;
  readonly onRespondPermission?: (requestId: string, input: PermissionRespondInput) => Promise<void>;
}

const BANNER_STYLE: CSSProperties = {
  backgroundColor: 'var(--status-warn-soft)',
  borderColor: 'var(--status-warn)',
  color: 'var(--text-primary)',
};

const HINT_STYLE: CSSProperties = {
  fontSize: '11.5px',
  color: 'var(--text-secondary)',
  overflowWrap: 'anywhere',
};

const TOGGLE_LABEL_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '5px',
  fontSize: '11.5px',
  fontWeight: 'var(--weight-medium)' as unknown as number,
  color: 'var(--text-primary)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

export function pickBannerPermissionOptions(
  ticket: PermissionTicketRecord,
): { allowOpt: PermissionOption | null; rejectOpt: PermissionOption | null } {
  if (isAskQuestionPermissionTicket(ticket) || ticket.options.length === 0) {
    return { allowOpt: null, rejectOpt: null };
  }
  const allowOpt = ticket.options.find(isAllowOption) ?? ticket.options.find((opt) => !isRejectOption(opt)) ?? null;
  const rejectOpt = ticket.options.find(isRejectOption) ?? null;
  return { allowOpt, rejectOpt };
}

function useBannerPermissionRespond(
  ticket: PermissionTicketRecord | null | undefined,
  onRespondPermission?: (requestId: string, input: PermissionRespondInput) => Promise<void>,
) {
  const { t } = useTranslation(['composer', 'chat']);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setSubmittingId(null);
    setActionError(null);
  }, [ticket?.requestId]);

  const handleRespondOption = async (opt: PermissionOption): Promise<void> => {
    if (!ticket) return;
    setSubmittingId(opt.optionId);
    setActionError(null);
    const respond = onRespondPermission ?? ((id, input) => daemonStore.respondPermission(id, input));
    try {
      await respond(ticket.requestId, { optionId: opt.optionId });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('chat:permission.respondFailed'));
    } finally {
      setSubmittingId(null);
    }
  };

  return { submittingId, actionError, handleRespondOption };
}

function BannerOptionButtons({
  allowOpt,
  rejectOpt,
  submittingId,
  onChoose,
}: {
  allowOpt: PermissionOption | null;
  rejectOpt: PermissionOption | null;
  submittingId: string | null;
  onChoose: (opt: PermissionOption) => void;
}) {
  if (!allowOpt && !rejectOpt) return null;
  return (
    <>
      {allowOpt ? (
        <Button
          size="xs"
          variant="cta"
          loading={submittingId === allowOpt.optionId}
          disabled={submittingId !== null}
          data-testid="permission-feedback-allow"
          data-permission-action="allow"
          onClick={() => onChoose(allowOpt)}
        >
          {allowOpt.name}
        </Button>
      ) : null}
      {rejectOpt ? (
        <Button
          size="xs"
          variant="danger"
          loading={submittingId === rejectOpt.optionId}
          disabled={submittingId !== null}
          data-testid="permission-feedback-deny"
          data-permission-action="deny"
          onClick={() => onChoose(rejectOpt)}
        >
          {rejectOpt.name}
        </Button>
      ) : null}
    </>
  );
}

function BannerDeclineToggle({
  declineOnSend,
  onToggleDeclineOnSend,
  label,
  ariaLabel,
}: {
  declineOnSend: boolean;
  onToggleDeclineOnSend: (next: boolean) => void;
  label: string;
  ariaLabel: string;
}) {
  return (
    <label style={TOGGLE_LABEL_STYLE}>
      <input
        type="checkbox"
        checked={declineOnSend}
        data-testid="permission-feedback-toggle"
        aria-label={ariaLabel}
        onChange={(ev) => onToggleDeclineOnSend(ev.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

export function PermissionFeedbackBanner({
  ticket,
  partnerName,
  declineOnSend,
  onToggleDeclineOnSend,
  onRespondPermission,
}: PermissionFeedbackBannerProps) {
  const { t } = useTranslation('composer');
  const { submittingId, actionError, handleRespondOption } = useBannerPermissionRespond(ticket, onRespondPermission);
  if (!ticket || ticket.status !== 'pending') return null;

  const displayPartner = partnerName.trim() || ticket.partnerId || t('partner.fallback');
  const toolLabel = formatPermissionToolLabel(ticket.toolName);
  const { allowOpt, rejectOpt } = pickBannerPermissionOptions(ticket);
  const hintText = declineOnSend ? t('permissionFeedback.declineHint') : t('permissionFeedback.keepPendingHint');

  return (
    <div
      className="mbot-message-edit-banner"
      style={BANNER_STYLE}
      role="region"
      aria-label={t('permissionFeedback.bannerAria')}
      data-testid="permission-feedback-banner"
      data-permission-id={ticket.requestId}
    >
      <div className="mbot-message-edit-banner__row">
        <div className="mbot-message-edit-banner__info">
          <ShieldAlert size={13} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />
          <span className="mbot-message-edit-banner__label" title={ticket.summary || ticket.toolName}>
            {t('permissionFeedback.pendingLine', { partner: displayPartner, tool: toolLabel || ticket.toolName })}
          </span>
        </div>
        <div className="mbot-message-edit-banner__actions">
          <BannerOptionButtons allowOpt={allowOpt} rejectOpt={rejectOpt} submittingId={submittingId} onChoose={(opt) => void handleRespondOption(opt)} />
          <BannerDeclineToggle
            declineOnSend={declineOnSend}
            onToggleDeclineOnSend={onToggleDeclineOnSend}
            label={t('permissionFeedback.toggleLabel')}
            ariaLabel={t('permissionFeedback.toggleAria')}
          />
        </div>
      </div>
      <div style={HINT_STYLE} data-testid="permission-feedback-hint">{hintText}</div>
      {actionError ? <div className="mbot-message-edit-banner__error" role="alert">{actionError}</div> : null}
    </div>
  );
}
