/**
 * Purpose: Cindy 30px circular Send / Stop action button with 8-hue working-glow rainbow beam and a long-press delivery menu.
 * Context: Shared between in-conversation ComposerBar and NewCollaborationHome HeroComposer per composer.md.
 * Exports/Usage: Export ComposerSendButton and ComposerSendButtonProps.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./composerModel.ts, ./composerSendButton.css.
 */
import { HapticLayer } from '../../components/ui/HapticMenu.tsx';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Check, CornerDownRight, ListEnd, OctagonX, type LucideIcon } from 'lucide-react';
import type { HarnessId, MessageDeliveryMode } from '../../types/index.ts';
import { getSteerModeHint } from './composerModel.ts';
import { useComposerSendPress } from './composerSendPress.ts';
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

function SendModeOptionButton({
  id,
  icon: Icon,
  title,
  hint,
  active,
  danger,
  onClick,
}: {
  id: 'steer' | 'interrupt' | 'queue';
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
    <button type="button" className={cls} role="menuitem" data-haptic-item={id} onClick={onClick}>
      <Icon size={14} className="mbot-send-mode-option__icon" aria-hidden="true" />
      <span className="mbot-send-mode-option__body">
        <span className="mbot-send-mode-option__title">{title}</span>
        <span className="mbot-send-mode-option__hint">{hint}</span>
      </span>
      {active ? <Check size={13} className="mbot-send-mode-option__check" aria-hidden="true" /> : null}
    </button>
  );
}

export function SendModePopover({
  engine,
  deliveryMode,
  onChooseMode,
  onInterruptAndSend,
}: {
  engine?: HarnessId;
  deliveryMode: MessageDeliveryMode;
  onChooseMode: (mode: MessageDeliveryMode) => void;
  onInterruptAndSend: () => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-send-mode-popover" role="menu" aria-label={t('sendButton.modeMenuAria')} data-testid="send-mode-popover">
      <SendModeOptionButton
        id="steer"
        icon={CornerDownRight}
        title={t('sendButton.steerTitle')}
        hint={getSteerModeHint(engine)}
        active={deliveryMode === 'steer'}
        onClick={() => onChooseMode('steer')}
      />
      <SendModeOptionButton
        id="interrupt"
        icon={OctagonX}
        title={t('sendButton.interruptTitle')}
        hint={t('sendButton.interruptHint')}
        danger
        onClick={onInterruptAndSend}
      />
      <SendModeOptionButton
        id="queue"
        icon={ListEnd}
        title={t('sendButton.queueTitle')}
        hint={t('sendButton.queueHint')}
        active={deliveryMode === 'queue'}
        onClick={() => onChooseMode('queue')}
      />
    </div>
  );
}

function sendButtonClasses(showStop: boolean, busy: boolean, pressing: boolean) {
  return [
    'mbot-composer-send-btn',
    showStop ? 'mbot-composer-send-btn--stop mbot-send-beam' : '',
    busy ? 'mbot-composer-send-btn--busy' : '',
    pressing ? 'mbot-composer-send-btn--pressing' : '',
  ].filter(Boolean).join(' ');
}

function useSendButtonState(p: ComposerSendButtonProps) {
  const { t } = useTranslation('composer');
  const showStop = Boolean(p.isRunning && !p.canSend);
  const mainLabel = showStop
    ? p.stopLabel ?? t('sendButton.stopDefault')
    : p.sendLabel ?? t('sendButton.sendDefault');
  const isBusy = showStop ? Boolean(p.aborting) : p.sending;
  const disabled = isBusy || (showStop ? !p.onStop : !p.canSend);
  return { showStop, mainLabel, disabled, isBusy };
}

function resolveDeliveryActions(p: ComposerSendButtonProps) {
  const chooseMode = p.onSendWithMode ?? p.onSelectDeliveryMode;
  if (!p.isRunning || !p.canSend || p.sending || !chooseMode || !p.onInterruptAndSend) return null;
  return { chooseMode, interrupt: p.onInterruptAndSend };
}

export function ComposerSendButton(p: ComposerSendButtonProps) {
  const { showStop, mainLabel, disabled, isBusy } = useSendButtonState(p);
  const actions = resolveDeliveryActions(p);
  const { menu, buttonProps } = useComposerSendPress(Boolean(actions));
  const handleClick = () => {
    if (showStop) p.onStop?.();
    else p.onSend();
  };

  return (
    <div className="mbot-composer-send-slot">
      <button
        type="button"
        className={sendButtonClasses(showStop, isBusy, menu.state.pressing)}
        disabled={disabled}
        aria-label={mainLabel}
        title={mainLabel}
        {...buttonProps}
        onClick={handleClick}
      >
        {isBusy ? <span className="mbot-spinner" aria-hidden="true" /> : <SendStopIconStage showStop={showStop} />}
      </button>
      {menu.state.open && actions ? (
        <HapticLayer menu={menu} kind="send">
          <SendModePopover
            engine={p.engine}
            deliveryMode={p.deliveryMode ?? 'queue'}
            onChooseMode={actions.chooseMode}
            onInterruptAndSend={actions.interrupt}
          />
        </HapticLayer>
      ) : null}
    </div>
  );
}
