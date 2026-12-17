/**
 * Purpose: Compact header button + flat hairline popover mounting ConversationNotificationSection for Direct Messages (DM).
 * Context: Mounted inside ConversationHeaderBar when !isGroup so DM chats share the same 3-tier notification & outbound binding UX.
 * Exports/Usage: Export DmNotificationButton and DmNotificationButtonProps from './DmNotificationButton.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../types/index.ts, ./ConversationHeaderBadges.tsx, ./ConversationNotificationSection.tsx.
 */
import type { TFunction } from 'i18next';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, BellOff, BellRing } from 'lucide-react';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  resolveConversationNotificationConfig,
  type ConversationNotificationLevel,
  type ConversationRecord,
} from '../../types/index.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { ConversationNotificationSection } from './ConversationNotificationSection.tsx';
import './conversationNotification.css';

export interface DmNotificationButtonProps {
  readonly conversation: ConversationRecord;
}

function resolveNotificationAriaLabel(level: ConversationNotificationLevel, boundCount: number, t: TFunction<'chat'>): string {
  if (level === 'muted') return t('notifications.dmMutedAria');
  if (level === 'alerts_only') return t('notifications.dmAlertsAria');
  return boundCount > 0 ? t('notifications.dmBoundAria', { count: boundCount }) : t('notifications.dmDefaultAria');
}

function NotificationGlyph({ level, hasBinding }: { readonly level: ConversationNotificationLevel; readonly hasBinding: boolean }) {
  if (level === 'muted') return <BellOff size={15} strokeWidth={1.85} aria-hidden="true" />;
  if (level === 'alerts_only' || hasBinding) return <BellRing size={15} strokeWidth={1.85} aria-hidden="true" />;
  return <Bell size={15} strokeWidth={1.85} aria-hidden="true" />;
}

export function DmNotificationButton({ conversation }: DmNotificationButtonProps) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const closePopover = useCallback(() => setOpen(false), []);
  usePopoverDismiss(open, wrapRef, closePopover);

  const { level, outboundChannelIds } = resolveConversationNotificationConfig(conversation.meta);
  const hasActiveSignal = level === 'alerts_only' || (level !== 'muted' && outboundChannelIds.length > 0);
  const label = resolveNotificationAriaLabel(level, outboundChannelIds.length, t);

  return (
    <div ref={wrapRef} className="mbot-threads-toggle-wrap">
      <button
        type="button"
        className={`mbot-header-bare-btn${open ? ' mbot-header-bare-btn--active' : ''}`}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="dm-notification-btn"
        onClick={() => setOpen((v) => !v)}
      >
        <NotificationGlyph level={level} hasBinding={outboundChannelIds.length > 0} />
        {hasActiveSignal ? <span className="mbot-dm-notif-dot" aria-hidden="true" /> : null}
      </button>
      {open ? (
        <div className="mbot-dm-notif-popover" role="dialog" aria-label={t('notifications.dmPopoverAria')} data-testid="dm-notification-popover">
          <ConversationNotificationSection
            conversation={conversation}
            compact
            onNavigateToCallbacks={() => {
              setOpen(false);
              daemonStore.openSettings('callbacks');
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
