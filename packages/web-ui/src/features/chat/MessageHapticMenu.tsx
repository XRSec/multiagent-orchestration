/** Purpose: Offer message actions on a touch hold without interfering with desktop selection.
 * Context: The action bar supplies the live handlers and the existing overflow groups.
 * Usage: Render HapticMessageBubble around the message content inside MessageActionBar. */
import { useContext, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Pencil, Quote } from 'lucide-react';
import { HapticLayer, useHapticMenu } from '../../components/ui/HapticMenu.tsx';
import { MessageActionsContext, OverflowHistoryGroup, OverflowPrimaryGroup } from './MessageActionBar.tsx';

const INTERACTIVE = [
  'a', 'button', 'input', 'textarea', 'select', 'summary', 'img', 'video', 'audio',
  '[role="button"]', '[role="link"]', '[contenteditable="true"]', '.mbot-msg-attachment-btn', '.mbot-md__code-copy',
].join(',');

export function canHoldMessage(pointerType: string, target: Pick<Element, 'closest'>, selected: boolean) {
  return pointerType === 'touch' && !selected && !target.closest(INTERACTIVE);
}

function noSelection() {
  return !window.getSelection()?.toString();
}

export function MessageHapticMenu() {
  const actions = useContext(MessageActionsContext);
  const { t } = useTranslation(['chat', 'common']);
  if (!actions) return null;
  const { primary, overflow } = actions;
  return (
    <div className="mbot-msg-haptic-menu" role="menu" aria-label={t('chat:message.toolbarAria')}>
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
      <OverflowPrimaryGroup {...overflow} />
      <OverflowHistoryGroup {...overflow} />
    </div>
  );
}

export function HapticMessageBubble({ className, children }: { className: string; children: ReactNode }) {
  const menu = useHapticMenu(true, noSelection);
  const { pressing, open } = menu.state;
  const feedback = pressing ? ' mbot-msg-bubble--pressing' : open ? ' mbot-msg-bubble--lifted' : '';
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'touch' || !(event.target instanceof Element)) return;
    if (!canHoldMessage(event.pointerType, event.target, !noSelection())) return;
    menu.bind.onPointerDown(event);
  }
  return (
    <>
      <div className={className + feedback} {...menu.bind} onPointerDown={onPointerDown}
        onContextMenu={(event) => { if ((pressing || open) && noSelection()) event.preventDefault(); }}>
        {children}
      </div>
      {open ? <HapticLayer kind="message" menu={menu}><MessageHapticMenu /></HapticLayer> : null}
    </>
  );
}
