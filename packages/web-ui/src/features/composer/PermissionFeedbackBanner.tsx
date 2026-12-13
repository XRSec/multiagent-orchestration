/**
 * Purpose: Compact composer banner notifying users when sending a message will decline a pending permission with corrective feedback.
 * Context: Renders directly above ComposerBar input with explicit opt-out toggle preserving user control.
 * Exports/Usage: Export PermissionFeedbackBanner and PermissionFeedbackBannerProps.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./permissionFeedbackModel.ts, ./composerQueue.css.
 */
import type { CSSProperties } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { PermissionTicketRecord } from '../../types/index.ts';
import { PERMISSION_DECLINE_FEEDBACK_HINT } from './permissionFeedbackModel.ts';
import './composerQueue.css';

export interface PermissionFeedbackBannerProps {
  readonly ticket: PermissionTicketRecord | null | undefined;
  readonly partnerName: string;
  readonly declineOnSend: boolean;
  readonly onToggleDeclineOnSend: (next: boolean) => void;
}

const BANNER_STYLE: CSSProperties = {
  backgroundColor: 'var(--status-warn-soft)',
  borderColor: 'var(--status-warn)',
  color: 'var(--text-primary)',
};

const HINT_STYLE: CSSProperties = {
  fontSize: '11.5px',
  color: 'var(--text-secondary)',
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

export function PermissionFeedbackBanner({
  ticket,
  partnerName,
  declineOnSend,
  onToggleDeclineOnSend,
}: PermissionFeedbackBannerProps) {
  if (!ticket || ticket.status !== 'pending') return null;

  const displayPartner = partnerName.trim() || ticket.partnerId || '伙伴';
  const hintText = declineOnSend
    ? PERMISSION_DECLINE_FEEDBACK_HINT
    : '已关闭发送时拒绝，消息将仅排队发送并保留待审批权限';

  return (
    <div
      className="mbot-message-edit-banner"
      style={BANNER_STYLE}
      role="region"
      aria-label="待审批权限反馈提示"
      data-testid="permission-feedback-banner"
      data-permission-id={ticket.requestId}
    >
      <div className="mbot-message-edit-banner__row">
        <div className="mbot-message-edit-banner__info">
          <ShieldAlert size={13} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />
          <span className="mbot-message-edit-banner__label" title={ticket.summary || ticket.toolName}>
            待审批：{displayPartner} 请求 {ticket.toolName}
          </span>
        </div>
        <div className="mbot-message-edit-banner__actions">
          <label style={TOGGLE_LABEL_STYLE}>
            <input
              type="checkbox"
              checked={declineOnSend}
              data-testid="permission-feedback-toggle"
              aria-label="发送时拒绝本次权限并作为反馈"
              onChange={(ev) => onToggleDeclineOnSend(ev.target.checked)}
            />
            <span>发送时拒绝并反馈</span>
          </label>
        </div>
      </div>
      <div style={HINT_STYLE} data-testid="permission-feedback-hint">
        {hintText}
      </div>
    </div>
  );
}
