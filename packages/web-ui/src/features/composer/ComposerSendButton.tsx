/**
 * Purpose: Cindy 30px circular Send / Stop action button with 8-hue working-glow rainbow beam and Steer/Queue hover popover.
 * Context: Shared between in-conversation ComposerBar and NewCollaborationHome HeroComposer per composer.md.
 * Exports/Usage: Export ComposerSendButton and ComposerSendButtonProps.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./composerModel.ts, ./composerSendButton.css.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Check, ChevronUp, CornerDownRight, ListEnd, OctagonX, type LucideIcon } from 'lucide-react';
import type { HarnessId, MessageDeliveryMode } from '../../types/index.ts';
import { getSteerModeHint } from './composerModel.ts';
import './composerSendButton.css';

export interface ComposerSendButtonProps {
  canSend: boolean;
  sending: boolean;
  isRunning?: boolean;
  aborting?: boolean;
  sendLabel?: string;
  stopLabel?: string;
  engine?: HarnessId;
  deliveryMode?: MessageDeliveryMode;
  onSend: () => void;
  onStop?: () => void;
  onSelectDeliveryMode?: (mode: MessageDeliveryMode) => void;
  onSendWithMode?: (mode: MessageDeliveryMode) => void;
  onInterruptAndSend?: () => void;
}

function SendStopIconStage({ showStop }: { showStop: boolean }) {
  const sendClass = showStop
    ? 'mbot-composer-icon-layer mbot-composer-icon-layer--hidden'
    : 'mbot-composer-icon-layer';
  const stopClass = showStop
    ? 'mbot-composer-icon-layer'
    : 'mbot-composer-icon-layer mbot-composer-icon-layer--hidden';

  return (
    <span className="mbot-composer-icon-stage" aria-hidden="true">
      <span className={sendClass}>
        <ArrowUp size={16} strokeWidth={2.25} />
      </span>
      <span className={stopClass}>
        <span className="mbot-composer-stop-square" />
      </span>
    </span>
  );
}

function SecondaryStopButton({
  aborting,
  stopLabel,
  onStop,
}: {
  aborting: boolean;
  stopLabel: string;
  onStop: () => void;
}) {
  return (
    <button
      type="button"
      className="mbot-composer-send-btn mbot-composer-send-btn--stop mbot-composer-send-btn--secondary mbot-send-beam"
      disabled={aborting}
      aria-label={stopLabel}
      title={stopLabel}
      onClick={onStop}
    >
      {aborting ? (
        <span className="mbot-spinner" aria-hidden="true" />
      ) : (
        <span className="mbot-composer-stop-square" aria-hidden="true" />
      )}
    </button>
  );
}

function useSendModeMenu(enabled: boolean, slotRef: RefObject<HTMLDivElement | null>) {
  const [menuOpen, setMenuOpen] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openMenu = useCallback(() => {
    if (!enabled) return;
    clearCloseTimer();
    setMenuOpen(true);
  }, [enabled, clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => setMenuOpen(false), 160);
  }, [clearCloseTimer]);

  const closeMenu = useCallback(() => {
    clearCloseTimer();
    setMenuOpen(false);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);
  useEffect(() => { if (!enabled) setMenuOpen(false); }, [enabled]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (slotRef.current && e.target instanceof Node && !slotRef.current.contains(e.target)) closeMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') closeMenu(); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, slotRef, closeMenu]);

  return { menuOpen, openMenu, scheduleClose, closeMenu, toggleMenu: () => (menuOpen ? closeMenu() : openMenu()) };
}

function SendModeOptionButton({
  icon: Icon,
  title,
  hint,
  active,
  danger,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
  active?: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  const cls = [
    'mbot-send-mode-option',
    active ? 'mbot-send-mode-option--active' : '',
    danger ? 'mbot-send-mode-option--danger' : '',
  ].filter(Boolean).join(' ');

  return (
    <button type="button" className={cls} role="menuitem" onClick={onClick}>
      <Icon size={14} className="mbot-send-mode-option__icon" aria-hidden="true" />
      <span className="mbot-send-mode-option__body">
        <span className="mbot-send-mode-option__title">{title}</span>
        <span className="mbot-send-mode-option__hint">{hint}</span>
      </span>
      {active ? <Check size={13} className="mbot-send-mode-option__check" aria-hidden="true" /> : null}
    </button>
  );
}

function SendModePopover({
  engine,
  deliveryMode,
  canSend,
  onChooseMode,
  onInterruptAndSend,
}: {
  engine?: HarnessId;
  deliveryMode: MessageDeliveryMode;
  canSend: boolean;
  onChooseMode: (mode: MessageDeliveryMode) => void;
  onInterruptAndSend?: () => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-send-mode-popover" role="menu" aria-label={t('sendButton.modeMenuAria')} data-testid="send-mode-popover">
      <SendModeOptionButton
        icon={CornerDownRight}
        title={t('sendButton.steerTitle')}
        hint={getSteerModeHint(engine)}
        active={deliveryMode === 'steer'}
        onClick={() => onChooseMode('steer')}
      />
      {canSend && onInterruptAndSend ? (
        <SendModeOptionButton
          icon={OctagonX}
          title={t('sendButton.interruptTitle')}
          hint={t('sendButton.interruptHint')}
          danger
          onClick={onInterruptAndSend}
        />
      ) : null}
      <SendModeOptionButton
        icon={ListEnd}
        title={t('sendButton.queueTitle')}
        hint={t('sendButton.queueHint')}
        active={deliveryMode === 'queue'}
        onClick={() => onChooseMode('queue')}
      />
    </div>
  );
}

function SendModeTriggerButton({ menuOpen, onFocus, onClick }: { menuOpen: boolean; onFocus: () => void; onClick: () => void }) {
  const { t } = useTranslation('composer');
  return (
    <button
      type="button"
      className={menuOpen ? 'mbot-send-mode-trigger mbot-send-mode-trigger--open' : 'mbot-send-mode-trigger'}
      aria-label={t('sendButton.chooseModeAria')}
      aria-expanded={menuOpen}
      aria-haspopup="menu"
      onFocus={onFocus}
      onClick={onClick}
    >
      <ChevronUp size={11} aria-hidden="true" />
    </button>
  );
}

export function ComposerSendButton(p: ComposerSendButtonProps) {
  const { t } = useTranslation('composer');
  const { canSend, sending, isRunning = false, aborting = false, sendLabel, stopLabel } = p;
  const resolvedSendLabel = sendLabel ?? t('sendButton.sendDefault');
  const resolvedStopLabel = stopLabel ?? t('sendButton.stopDefault');
  const slotRef = useRef<HTMLDivElement | null>(null);
  const modeMenuEnabled = isRunning && Boolean(p.onSelectDeliveryMode);
  const menu = useSendModeMenu(modeMenuEnabled, slotRef);
  const showPrimaryStop = isRunning && !canSend && !sending && Boolean(p.onStop);
  const showSecondaryStop = isRunning && (canSend || sending) && Boolean(p.onStop);
  const isBusy = sending || (showPrimaryStop && aborting);
  const mainClasses = ['mbot-composer-send-btn', showPrimaryStop ? 'mbot-composer-send-btn--stop mbot-send-beam' : '', isBusy ? 'mbot-composer-send-btn--busy' : ''].filter(Boolean).join(' ');
  const handleChooseMode = (mode: MessageDeliveryMode) => {
    menu.closeMenu();
    if (p.onSendWithMode) p.onSendWithMode(mode);
    else p.onSelectDeliveryMode?.(mode);
  };

  return (
    <div ref={slotRef} className="mbot-composer-send-slot" onMouseEnter={menu.openMenu} onMouseLeave={menu.scheduleClose}>
      {menu.menuOpen && modeMenuEnabled ? (
        <SendModePopover
          engine={p.engine}
          deliveryMode={p.deliveryMode ?? 'queue'}
          canSend={canSend}
          onChooseMode={handleChooseMode}
          onInterruptAndSend={p.onInterruptAndSend ? () => { menu.closeMenu(); p.onInterruptAndSend!(); } : undefined}
        />
      ) : null}
      {modeMenuEnabled ? <SendModeTriggerButton menuOpen={menu.menuOpen} onFocus={menu.openMenu} onClick={menu.toggleMenu} /> : null}
      {showSecondaryStop && p.onStop ? <SecondaryStopButton aborting={aborting} stopLabel={resolvedStopLabel} onStop={p.onStop} /> : null}
      <button
        type="button"
        className={mainClasses}
        disabled={showPrimaryStop ? aborting : !canSend && !sending}
        aria-label={showPrimaryStop ? resolvedStopLabel : resolvedSendLabel}
        title={showPrimaryStop ? resolvedStopLabel : resolvedSendLabel}
        onClick={() => (showPrimaryStop ? p.onStop?.() : canSend && !sending ? p.onSend() : undefined)}
      >
        {isBusy ? <span className="mbot-spinner" aria-hidden="true" /> : <SendStopIconStage showStop={showPrimaryStop} />}
      </button>
    </div>
  );
}
