/**
 * Purpose: Compact TipTap rich composer for Right-Sidebar `/btw` with image attachments, Read-Only Tools toggle, and IME-safe Enter submit.
 * Context: Thin wrapper around shared ChatComposerShell, keeping /btw quote staging and read-only tools toggle cleanly isolated.
 * Exports/Usage: Export BtwComposerBox, BtwComposerBoxProps, and isBtwEnterSubmit from './BtwComposerBox.tsx'.
 * Prerequisites: React 19, lucide-react, ../composer/*, ../chat/selectionQuoteModel.ts, ../../types/index.ts.
 */
import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import type { ImageAttachment } from '../../types/index.ts';
import { formatSideQuestionWithQuote } from '../chat/selectionQuoteModel.ts';
import { ChatComposerShell } from '../composer/ChatComposerShell.tsx';
import type { ComposerEditorHandle } from '../composer/composerEditorHandle.ts';
import { shouldSubmitComposerOnEnter } from '../composer/mobileEnterPolicy.ts';
import { useImageAttachments } from '../composer/useImageAttachments.ts';

export interface BtwComposerBoxProps {
  readonly active: boolean;
  readonly rightToolbarSlot?: ReactNode;
  readonly loading: boolean;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly editorRef: RefObject<ComposerEditorHandle | null>;
  readonly pendingQuote: string | null;
  readonly readOnlyToolsEnabled: boolean;
  readonly onToggleReadOnlyTools: (enabled: boolean) => void;
  readonly onClearQuote: () => void;
  readonly onSubmit: (text: string, attachments: readonly ImageAttachment[]) => void;
  readonly onStop: () => void;
}

export function isBtwEnterSubmit(
  event: KeyboardEvent<HTMLElement>,
  composing: boolean,
  isMobileTouch?: boolean,
): boolean {
  return shouldSubmitComposerOnEnter(event, composing, isMobileTouch);
}

function useBtwComposerFocus(
  active: boolean,
  pendingQuote: string | null,
  editorRef: RefObject<ComposerEditorHandle | null>,
): void {
  const lastFocusedQuoteRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingQuote) {
      lastFocusedQuoteRef.current = null;
      return;
    }
    if (active && lastFocusedQuoteRef.current !== pendingQuote) {
      lastFocusedQuoteRef.current = pendingQuote;
      editorRef.current?.focus();
    }
  }, [active, pendingQuote, editorRef]);
}

function BtwStagedQuoteBanner({ quote, onClear }: { readonly quote: string; readonly onClear: () => void }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-btw-staged-quote" data-testid="btw-staged-quote">
      <div className="mbot-btw-staged-quote__text" title={quote}>{quote}</div>
      <button
        type="button"
        className="mbot-btw-staged-quote__close"
        aria-label={t('btw.removeQuoteAria')}
        data-testid="btw-staged-quote-clear"
        onClick={onClear}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function BtwReadOnlyToolsToggle({
  enabled,
  disabled,
  onToggle,
}: {
  readonly enabled: boolean;
  readonly disabled: boolean;
  readonly onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <button
      type="button"
      className={`mbot-btw-ro-toggle${enabled ? ' mbot-btw-ro-toggle--active' : ''}`}
      aria-pressed={enabled}
      title={t('btw.readOnlyToolsTooltip')} aria-label={t('btw.readOnlyToolsBadge')}
      data-testid="btw-readonly-tools-toggle"
      disabled={disabled}
      onClick={() => onToggle(!enabled)}
    >
      <Search size={11} aria-hidden="true" />
      <span>{t('btw.readOnlyToolsBadge')}</span>
    </button>
  );
}

export function BtwComposerBox(props: BtwComposerBoxProps) {
  const { t } = useTranslation('workspace');
  const img = useImageAttachments();
  useBtwComposerFocus(props.active, props.pendingQuote, props.editorRef);
  const canSubmit = (props.draft.trim().length > 0 || img.attachments.length > 0) && !props.loading;
  const placeholder = props.pendingQuote ? t('btw.placeholderQuoted') : t('btw.placeholderDefault');

  const handleSubmit = () => {
    const trimmed = props.draft.trim();
    const attachments = img.attachments;
    if ((!trimmed && attachments.length === 0) || props.loading) return;
    const formatted = formatSideQuestionWithQuote(props.pendingQuote ?? '', trimmed || t('btw.imageFallbackQuestion'));
    props.onDraftChange('');
    img.clearAttachments();
    if (props.pendingQuote) props.onClearQuote();
    props.onSubmit(formatted, attachments);
  };

  return (
    <ChatComposerShell
      wrapperClassName="mbot-btw-composer" boxClassName="mbot-btw-composer__box"
      editorRef={props.editorRef} editorTestId="btw-input"
      value={props.draft} placeholder={placeholder} ariaLabel={t('btw.inputAria')}
      disabled={props.loading} loading={props.loading} canSubmit={canSubmit}
      enableAttachments imageAttachments={img}
      topSlot={props.pendingQuote ? <BtwStagedQuoteBanner quote={props.pendingQuote} onClear={props.onClearQuote} /> : null}
      rightToolbarSlot={props.rightToolbarSlot}
      leftToolbarSlot={
        <BtwReadOnlyToolsToggle
          enabled={props.readOnlyToolsEnabled} disabled={props.loading} onToggle={props.onToggleReadOnlyTools}
        />
      }
      submitAriaLabel={t('btw.sendAria')} submitTestId="btw-send-btn"
      showStopButton={props.loading} replaceSubmitWithStop
      stopAriaLabel={t('btw.stopAria')} stopTestId="btw-stop-btn"
      onChange={props.onDraftChange} onSubmit={handleSubmit} onStop={props.onStop}
    />
  );
}
