/** Purpose: Share DM notification controls between the desktop bell and mobile overflow menu.
 * Context: Both entry points use the same per-conversation notification section.
 * Usage: Render the desktop button or the mobile item, status dot and sheet. */
import type { TFunction } from 'i18next';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, BellOff, BellRing } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { resolveConversationNotificationConfig, type ConversationNotificationLevel, type ConversationRecord } from '../../types/index.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { collectEnabledOutboundOptions, ConversationNotificationSection } from './ConversationNotificationSection.tsx';
import './conversationNotification.css';

export interface DmNotificationButtonProps { readonly conversation: ConversationRecord }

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

export function DmNotificationDot({ conversation }: DmNotificationButtonProps) {
  const { level, outboundChannelIds } = resolveConversationNotificationConfig(conversation.meta);
  if (level === 'all' && !outboundChannelIds.length) return null;
  return <span className="mbot-dm-notif-dot" data-level={level} aria-hidden="true" />;
}

export function DmNotificationMoreMenuItem({ conversation, onOpen }: DmNotificationButtonProps & { onOpen: () => void }) {
  const { t } = useTranslation('chat');
  const { level, outboundChannelIds } = resolveConversationNotificationConfig(conversation.meta);
  const count = outboundChannelIds.length;
  const status = level === 'muted' ? t('notifications.levelMuted')
    : level === 'alerts_only' ? t('notifications.levelAlertsOnly') : null;
  return (
    <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-dm-notifications"
      aria-haspopup="dialog" onClick={onOpen}>
      <NotificationGlyph level={level} hasBinding={count > 0} /><span>{t('header.dmNotifications')}</span>
      {status || count ? <span className="mbot-dm-notif-status">{status ?? count}</span> : null}
    </button>
  );
}

export function DmNotificationSheetPopover({ conversation, onClose, mobile = false }: DmNotificationButtonProps & {
  onClose: () => void; mobile?: boolean;
}) {
  const { t } = useTranslation('chat');
  const callbacks = useDaemonStore(s => s.settings.callbacks);
  const navigate = () => { onClose(); daemonStore.openSettings('callbacks'); };
  const showSettings = mobile && collectEnabledOutboundOptions(callbacks).length > 0;
  return (
    <div className="mbot-dm-notif-popover" data-mobile={mobile || undefined} role="dialog"
      aria-label={t('notifications.dmPopoverAria')} data-testid="dm-notification-popover">
      <ConversationNotificationSection conversation={conversation} compact onNavigateToCallbacks={navigate} />
      {showSettings ? <button type="button" className="mbot-dm-notif-settings" data-testid="conv-notif-goto-callbacks"
        onClick={navigate}>{t('notifications.gotoCallbacks')}</button> : null}
    </div>
  );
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
      <button type="button" className={`mbot-header-bare-btn${open ? ' mbot-header-bare-btn--active' : ''}`}
        aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open}
        data-testid="dm-notification-btn" onClick={() => setOpen(v => !v)}>
        <NotificationGlyph level={level} hasBinding={outboundChannelIds.length > 0} />
        {hasActiveSignal ? <span className="mbot-dm-notif-dot" aria-hidden="true" /> : null}
      </button>
      {open ? <DmNotificationSheetPopover conversation={conversation} onClose={closePopover} /> : null}
    </div>
  );
}
