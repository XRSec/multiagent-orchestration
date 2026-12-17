/**
 * Purpose: Self-contained SidebarTopNav Attention Inbox trigger button with live badge count and Cmd/Ctrl+Shift+. shortcut.
 * Context: Subscribes to daemonStore attention slices and toggles AttentionInboxPopover without bloating SidebarPane.
 * Exports/Usage: Export AttentionInboxButton and resolveAttentionBadgeTone.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./attentionInboxModel.ts, ./AttentionInboxPopover.tsx.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { focusNextAttentionItem } from './attentionInboxActions.ts';
import {
  isFocusNextAttentionShortcut,
  summarizeAttentionInbox,
  type AttentionInboxSummary,
} from './attentionInboxModel.ts';
import { AttentionInboxPopover, type AttentionAnchorRect } from './AttentionInboxPopover.tsx';
import './attentionInbox.css';

export type AttentionBadgeTone = 'warn' | 'info' | 'neutral';

export function resolveAttentionBadgeTone(
  summary: Pick<AttentionInboxSummary, 'blockingCount' | 'totalCount' | 'pendingPermissionCount'>,
): AttentionBadgeTone {
  if (summary.pendingPermissionCount > 0 || summary.blockingCount > 0) return 'warn';
  if (summary.totalCount > 0) return 'info';
  return 'neutral';
}

function useAttentionInboxHooks(
  open: boolean,
  setOpen: (next: boolean) => void,
  buttonRef: RefObject<HTMLButtonElement | null>,
  popoverRef: RefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (isFocusNextAttentionShortcut(ev)) {
        ev.preventDefault();
        setOpen(false);
        void focusNextAttentionItem();
      } else if (open && ev.key === 'Escape') {
        ev.preventDefault();
        setOpen(false);
      }
    };
    const onFocusNext = (): void => {
      setOpen(false);
      void focusNextAttentionItem();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mbot:focus-next-attention', onFocusNext);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mbot:focus-next-attention', onFocusNext);
    };
  }, [open, setOpen]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onMouseDown = (ev: MouseEvent): void => {
      const target = ev.target as Node | null;
      if (target && !buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [open, setOpen, buttonRef, popoverRef]);
}

function useAttentionStoreSummary(): AttentionInboxSummary {
  const conversations = useDaemonStore((s) => s.conversations);
  const partners = useDaemonStore((s) => s.partners);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const lastReadSeqByConv = useDaemonStore((s) => s.lastReadSeqByConv);

  return useMemo(
    () =>
      summarizeAttentionInbox({
        conversations,
        partners,
        activeConversationId,
        permissionsByConv,
        handoffsByConv,
        activeTurnsByScope,
        messagesByScope,
        lastReadSeqByConv,
      }),
    [
      conversations,
      partners,
      activeConversationId,
      permissionsByConv,
      handoffsByConv,
      activeTurnsByScope,
      messagesByScope,
      lastReadSeqByConv,
    ],
  );
}

function AttentionInboxBadge({ count, tone }: { readonly count: number; readonly tone: AttentionBadgeTone }) {
  const { t } = useTranslation('partners');
  if (count <= 0) return null;
  const displayCount = count > 99 ? '99+' : String(count);
  return (
    <span
      className={`mbot-attention-badge mbot-attention-badge--${tone}`}
      data-testid="attention-inbox-badge"
      data-tone={tone}
      aria-label={t('attention.badgeAria', { count })}
    >
      {displayCount}
    </span>
  );
}

export function AttentionInboxButton() {
  const { t } = useTranslation('partners');
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<AttentionAnchorRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useAttentionInboxHooks(open, setOpen, buttonRef, popoverRef);
  const summary = useAttentionStoreSummary();
  const tone = resolveAttentionBadgeTone(summary);

  const handleToggle = (): void => {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setAnchorRect({ top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right });
    }
    setOpen((prev) => !prev);
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`mbot-nav-row mbot-attention-nav-btn${open ? ' mbot-attention-nav-btn--active' : ''}`}
        aria-label={t('attention.inboxTitle')}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="attention-inbox-button"
        data-tone={tone}
        onClick={handleToggle}
      >
        <Bell size={15} strokeWidth={1.8} className="mbot-nav-row__icon" aria-hidden="true" />
        <span className="mbot-nav-row__label">{t('attention.inboxTitle')}</span>
        <kbd className="mbot-nav-row__kbd">⌘⇧.</kbd>
        <AttentionInboxBadge count={summary.totalCount} tone={tone} />
      </button>
      <AttentionInboxPopover
        open={open}
        items={summary.items}
        anchorRect={anchorRect}
        popoverRef={popoverRef}
        onClose={() => setOpen(false)}
        onJumpNext={() => focusNextAttentionItem()}
      />
    </>
  );
}
