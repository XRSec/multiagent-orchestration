/**
 * Purpose: Compact TipTap rich composer for Right-Sidebar `/btw` with image attachments, Read-Only Tools toggle, and IME-safe Enter submit.
 * Context: Reuses main composer's ComposerRichEditor, useImageAttachments, AttachmentStrip, and ComposerAddButton without modifying them.
 * Exports/Usage: Export BtwComposerBox, BtwComposerBoxProps, and isBtwEnterSubmit from './BtwComposerBox.tsx'.
 * Prerequisites: React 19, lucide-react, ../composer/*, ../chat/selectionQuoteModel.ts, ../../types/index.ts.
 */
import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Search, Square, X } from 'lucide-react';
import type { DiscoveredSkillSummary, ImageAttachment } from '../../types/index.ts';
import { formatSideQuestionWithQuote } from '../chat/selectionQuoteModel.ts';
import { AttachmentStrip } from '../composer/AttachmentStrip.tsx';
import { ComposerAddButton } from '../composer/ComposerAddButton.tsx';
import type { ComposerEditorHandle } from '../composer/composerEditorHandle.ts';
import type { MentionCandidate } from '../composer/composerModel.ts';
import { ComposerRichEditor } from '../composer/ComposerRichEditor.tsx';
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  shouldSubmitComposerOnEnter,
} from '../composer/mobileEnterPolicy.ts';
import { useImageAttachments } from '../composer/useImageAttachments.ts';

const EMPTY_SKILLS: readonly DiscoveredSkillSummary[] = [];
const EMPTY_MENTIONS: readonly MentionCandidate[] = [];

export interface BtwComposerBoxProps {
  readonly active: boolean;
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

function BtwActionButton(props: {
  readonly loading: boolean;
  readonly canSubmit: boolean;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
}) {
  const { t } = useTranslation('workspace');
  if (props.loading) {
    return (
      <button
        type="button"
        className="mbot-btw-composer__stop"
        aria-label={t('btw.stopAria')}
        data-testid="btw-stop-btn"
        onClick={props.onStop}
      >
        <Square size={12} aria-hidden="true" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="mbot-btw-composer__send"
      disabled={!props.canSubmit}
      aria-label={t('btw.sendAria')}
      data-testid="btw-send-btn"
      onClick={props.onSubmit}
    >
      <ArrowUp size={14} aria-hidden="true" />
    </button>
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
      title={t('btw.readOnlyToolsTooltip')}
      data-testid="btw-readonly-tools-toggle"
      disabled={disabled}
      onClick={() => onToggle(!enabled)}
    >
      <Search size={11} aria-hidden="true" />
      <span>{t('btw.readOnlyToolsBadge')}</span>
    </button>
  );
}

function BtwComposerFooter(props: {
  readonly loading: boolean;
  readonly canSubmit: boolean;
  readonly attachmentCount: number;
  readonly preserveOriginalImage: boolean;
  readonly readOnlyToolsEnabled: boolean;
  readonly onTogglePreserveOriginalImage: (next: boolean) => void;
  readonly onFileInput: (event: React.ChangeEvent<HTMLInputElement>) => void;
  readonly onToggleReadOnlyTools: (enabled: boolean) => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
}) {
  return (
    <div className="mbot-btw-composer__footer">
      <div className="mbot-btw-composer__tools">
        <ComposerAddButton
          size="sm"
          attachmentCount={props.attachmentCount}
          preserveOriginalImage={props.preserveOriginalImage}
          onTogglePreserveOriginalImage={props.onTogglePreserveOriginalImage}
          onFileInput={props.onFileInput}
          disabled={props.loading}
        />
        <BtwReadOnlyToolsToggle
          enabled={props.readOnlyToolsEnabled}
          disabled={props.loading}
          onToggle={props.onToggleReadOnlyTools}
        />
      </div>
      <BtwActionButton loading={props.loading} canSubmit={props.canSubmit} onSubmit={props.onSubmit} onStop={props.onStop} />
    </div>
  );
}

function useBtwComposerSubmit(props: BtwComposerBoxProps) {
  const { t } = useTranslation('workspace');
  const composingRef = useRef(false);
  const isMobileTouch = isMobileTouchComposerRuntime();
  const img = useImageAttachments();
  useBtwComposerFocus(props.active, props.pendingQuote, props.editorRef);

  const canSubmit = (props.draft.trim().length > 0 || img.attachments.length > 0) && !props.loading;
  const placeholder = props.pendingQuote ? t('btw.placeholderQuoted') : t('btw.placeholderDefault');

  const submit = () => {
    const trimmed = props.draft.trim();
    const attachments = img.attachments;
    if ((!trimmed && attachments.length === 0) || props.loading) return;
    const formatted = formatSideQuestionWithQuote(props.pendingQuote ?? '', trimmed || t('btw.imageFallbackQuestion'));
    props.onDraftChange('');
    img.clearAttachments();
    if (props.pendingQuote) props.onClearQuote();
    props.onSubmit(formatted, attachments);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isBtwEnterSubmit(event, composingRef.current, isMobileTouch)) {
      event.preventDefault();
      submit();
    }
  };

  return { composingRef, isMobileTouch, img, canSubmit, placeholder, submit, handleKeyDown };
}

export function BtwComposerBox(props: BtwComposerBoxProps) {
  const { t } = useTranslation('workspace');
  const s = useBtwComposerSubmit(props);
  return (
    <div className="mbot-btw-composer">
      {props.pendingQuote ? <BtwStagedQuoteBanner quote={props.pendingQuote} onClear={props.onClearQuote} /> : null}
      <div className="mbot-btw-composer__box" onDragOver={s.img.handleDragOver} onDrop={s.img.handleDrop}>
        <AttachmentStrip
          attachments={s.img.attachments} error={s.img.error} preserveOriginalImage={s.img.preserveOriginalImage}
          onTogglePreserveOriginalImage={s.img.setPreserveOriginalImage} onRemove={s.img.removeAttachment} onDismissError={s.img.clearError}
        />
        <div className="mbot-btw-composer__editor-wrap" data-testid="btw-input">
          <ComposerRichEditor
            ref={props.editorRef} compact disabled={props.loading} value={props.draft} placeholder={s.placeholder}
            ariaLabel={t('btw.inputAria')} enterKeyHint={resolveComposerEnterKeyHint(s.isMobileTouch)}
            skills={EMPTY_SKILLS} mentionCandidates={EMPTY_MENTIONS}
            onChange={(nextValue) => props.onDraftChange(nextValue)} onKeyDown={s.handleKeyDown} onPaste={s.img.handlePaste}
            onCompositionStart={() => { s.composingRef.current = true; }} onCompositionEnd={() => { s.composingRef.current = false; }}
          />
        </div>
        <BtwComposerFooter
          loading={props.loading} canSubmit={s.canSubmit} attachmentCount={s.img.attachments.length}
          preserveOriginalImage={s.img.preserveOriginalImage} readOnlyToolsEnabled={props.readOnlyToolsEnabled}
          onTogglePreserveOriginalImage={s.img.setPreserveOriginalImage} onFileInput={s.img.handleFileInput}
          onToggleReadOnlyTools={props.onToggleReadOnlyTools} onSubmit={s.submit} onStop={props.onStop}
        />
      </div>
    </div>
  );
}
