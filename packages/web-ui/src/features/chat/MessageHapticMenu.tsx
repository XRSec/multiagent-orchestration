/** Purpose: Offer touch actions and native text selection inside individual message bubbles.
 * Context: The action bar supplies live handlers. The quote toolbar is portaled outside the bubble.
 * Usage: Render HapticMessageBubble around the message content inside MessageActionBar. */
import { useCallback, useContext, useEffect, useRef, useState, type ComponentPropsWithRef, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Pencil, Quote, TextSelect } from 'lucide-react';
import { HapticLayer, useHapticMenu } from '../../components/ui/HapticMenu.tsx';
import { MessageActionsContext, OverflowHistoryGroup, OverflowPrimaryGroup } from './MessageActionBar.tsx';

const INTERACTIVE = [
  'a', 'button', 'input', 'textarea', 'select', 'summary', 'img', 'video', 'audio',
  '[role="button"]', '[role="link"]', '[contenteditable="true"]', '.mbot-msg-attachment-btn', '.mbot-md__code-copy',
].join(',');

export function canHoldMessage(pointerType: string, target: Pick<Element, 'closest'>, selected: boolean, selecting = false) {
  return !selecting && pointerType === 'touch' && !selected && !target.closest(INTERACTIVE);
}

function noSelection() {
  return !window.getSelection()?.toString();
}

export function MessageHapticMenu({ onSelectText }: { onSelectText: () => void }) {
  const actions = useContext(MessageActionsContext);
  const { t } = useTranslation(['chat', 'common']);
  if (!actions) return null;
  const { primary, overflow } = actions;
  return (
    <div className="mbot-msg-haptic-menu" role="menu" aria-label={t('chat:message.toolbarAria')}>
      <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-haptic-item="select-text" onClick={onSelectText}>
        <TextSelect size={16} aria-hidden="true" /><span>{t('chat:message.selectText')}</span>
      </button>
      {primary.copySource ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-haptic-item="copy" onClick={primary.onCopyText}>
          <Copy size={16} aria-hidden="true" /><span>{t('common:copy')}</span>
        </button>
      ) : null}
      <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-haptic-item="quote" onClick={primary.onQuote}>
        <Quote size={16} aria-hidden="true" /><span>{t('chat:message.quoteReply')}</span>
      </button>
      {primary.isUser ? (
        <button type="button" role="menuitem" className="mbot-msg-more-menu__item" data-haptic-item="edit" onClick={primary.onStartEdit}>
          <Pencil size={16} aria-hidden="true" /><span>{t('common:edit')}</span>
        </button>
      ) : null}
      <div className="mbot-msg-haptic-menu__divider" role="separator" />
      <OverflowPrimaryGroup {...overflow} />
      <OverflowHistoryGroup {...overflow} />
    </div>
  );
}

export function MessageSelectionBar({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-msg-selecting-bar" data-testid="msg-selecting-bar">
      <span role="status">{t('message.selectingHint')}</span>
      <button type="button" data-testid="msg-selecting-done" onClick={onDone}>{t('message.doneSelecting')}</button>
    </div>
  );
}

export function listenForSelectionExit(bubble: HTMLElement, finish: () => void) {
  const doc = bubble.ownerDocument;
  let start: { id: number; x: number; y: number } | undefined;
  const outside = (target: EventTarget | null) => target instanceof Element
    && !bubble.contains(target) && !target.closest('.mbot-selection-toolbar');
  const down = (event: PointerEvent) => {
    start = outside(event.target) && event.isPrimary && event.button === 0
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
  };
  const move = (event: PointerEvent) => {
    if (!start || event.pointerId !== start.id) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) start = undefined;
  };
  const cancel = () => { start = undefined; };
  const up = (event: PointerEvent) => {
    move(event);
    if (!start || event.pointerId !== start.id) return;
    cancel();
    if (outside(event.target)) finish();
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.stopPropagation();
    finish();
  };
  doc.addEventListener('pointerdown', down, true);
  doc.addEventListener('pointermove', move, true);
  doc.addEventListener('pointercancel', cancel, true);
  doc.addEventListener('pointerup', up, true);
  doc.addEventListener('keydown', escape, true);
  return () => {
    doc.removeEventListener('pointerdown', down, true);
    doc.removeEventListener('pointermove', move, true);
    doc.removeEventListener('pointercancel', cancel, true);
    doc.removeEventListener('pointerup', up, true);
    doc.removeEventListener('keydown', escape, true);
  };
}

export function MessageBubbleSurface({ selecting, onDone, className, children, ...props }: ComponentPropsWithRef<'div'> & {
  selecting: boolean; onDone: () => void; className: string;
}) {
  return (
    <div {...props} className={selecting ? `${className} mbot-msg-bubble--selecting` : className}
      data-swipe-ignore={selecting ? 'true' : undefined}>
      {selecting ? <MessageSelectionBar onDone={onDone} /> : null}
      {children}
    </div>
  );
}

export function HapticMessageBubble({ className, children }: { className: string; children: ReactNode }) {
  const bubble = useRef<HTMLDivElement>(null);
  const [selecting, setSelecting] = useState(false);
  const menu = useHapticMenu(!selecting, noSelection, { pressDelayMs: 120, slideThresholdPx: 12 });
  const { pressing, open } = menu.state;
  const feedback = pressing ? ' mbot-msg-bubble--pressing' : open ? ' mbot-msg-bubble--lifted' : '';
  const finish = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    setSelecting(false);
  }, []);
  useEffect(() => {
    if (selecting && bubble.current) return listenForSelectionExit(bubble.current, finish);
  }, [selecting, finish]);

  function startSelection() {
    menu.press.cancel();
    setSelecting(true);
  }
  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element)) return;
    if (canHoldMessage(event.pointerType, event.target, !noSelection(), selecting)) menu.bind.onPointerDown(event);
  }
  function onContextMenu(event: MouseEvent<HTMLDivElement>) {
    if ((pressing || open) && noSelection()) event.preventDefault();
  }
  const bindings = selecting ? {} : { ...menu.bind, onPointerDown, onContextMenu };
  return (
    <>
      <MessageBubbleSurface ref={bubble} className={className + feedback} selecting={selecting} onDone={finish} {...bindings}>
        {children}
      </MessageBubbleSurface>
      {open ? <HapticLayer kind="message" menu={menu}><MessageHapticMenu onSelectText={startSelection} /></HapticLayer> : null}
    </>
  );
}
