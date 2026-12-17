/**
 * Purpose: Lightweight shared TipTap chat composer shell unifying /btw, Broker-managed child sessions, and thread fallbacks.
 * Context: Wraps ComposerRichEditor, AttachmentStrip, ComposerAddButton, CJK IME Enter handling, and unified Send/Stop controls.
 * Exports/Usage: Export ChatComposerShell and ChatComposerShellProps from './ChatComposerShell.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ./ComposerRichEditor.tsx, ./AttachmentStrip.tsx, ./ComposerAddButton.tsx, ./mobileEnterPolicy.ts.
 */
import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import type { DiscoveredSkillSummary } from '../../types/index.ts';
import { AttachmentStrip } from './AttachmentStrip.tsx';
import { ComposerAddButton } from './ComposerAddButton.tsx';
import type { ComposerEditorHandle } from './composerEditorHandle.ts';
import type { MentionCandidate } from './composerModel.ts';
import { ComposerRichEditor } from './ComposerRichEditor.tsx';
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  shouldSubmitComposerOnEnter,
} from './mobileEnterPolicy.ts';
import type { useImageAttachments } from './useImageAttachments.ts';
import './chatComposerShell.css';

export type ChatComposerImageAttachments = ReturnType<typeof useImageAttachments>;

const EMPTY_SKILLS: readonly DiscoveredSkillSummary[] = [];
const EMPTY_MENTIONS: readonly MentionCandidate[] = [];

export interface ChatComposerShellProps {
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly canSubmit: boolean;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly editorTestId?: string;
  readonly wrapperClassName?: string;
  readonly boxClassName?: string;
  readonly topSlot?: ReactNode;
  readonly bottomNoticeSlot?: ReactNode;
  readonly leftToolbarSlot?: ReactNode;
  readonly rightToolbarSlot?: ReactNode;
  readonly enableAttachments?: boolean;
  readonly imageAttachments?: ChatComposerImageAttachments;
  readonly submitLabel?: string;
  readonly submitAriaLabel?: string;
  readonly submitTestId?: string;
  readonly showStopButton?: boolean;
  readonly stopDisabled?: boolean;
  readonly stopLabel?: string;
  readonly stopAriaLabel?: string;
  readonly stopTestId?: string;
  readonly replaceSubmitWithStop?: boolean;
  readonly skills?: readonly DiscoveredSkillSummary[];
  readonly mentionCandidates?: readonly MentionCandidate[];
  readonly onChange: (nextValue: string) => void;
  readonly onSubmit: () => void;
  readonly onStop?: () => void;
}

function ShellStopButton(props: {
  readonly disabled?: boolean;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly onStop?: () => void;
}) {
  const cls = `mbot-chat-shell__action-btn mbot-chat-shell__stop${props.label ? ' mbot-chat-shell__action-btn--labeled' : ''}`;
  return (
    <button
      type="button"
      className={cls}
      disabled={props.disabled}
      aria-label={props.ariaLabel ?? props.label}
      data-testid={props.testId}
      onClick={props.onStop}
    >
      <Square size={11} fill="currentColor" aria-hidden="true" />
      {props.label ? <span>{props.label}</span> : null}
    </button>
  );
}

function ShellSendButton(props: {
  readonly disabled: boolean;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly onSubmit: () => void;
}) {
  const cls = `mbot-chat-shell__action-btn mbot-chat-shell__send${props.label ? ' mbot-chat-shell__action-btn--labeled' : ''}`;
  return (
    <button
      type="button"
      className={cls}
      disabled={props.disabled}
      aria-label={props.ariaLabel ?? props.label}
      data-testid={props.testId}
      onClick={props.onSubmit}
    >
      <ArrowUp size={13} aria-hidden="true" />
      {props.label ? <span>{props.label}</span> : null}
    </button>
  );
}

function ShellFooter(props: ChatComposerShellProps) {
  const img = props.imageAttachments;
  const showAttach = Boolean(props.enableAttachments && img);
  const showStop = Boolean(props.showStopButton && props.onStop);
  const showSend = !(props.replaceSubmitWithStop && showStop);
  return (
    <div className="mbot-chat-shell__footer">
      <div className="mbot-chat-shell__tools-left">
        {showAttach && img ? (
          <ComposerAddButton
            size="sm"
            attachmentCount={img.attachments.length}
            preserveOriginalImage={img.preserveOriginalImage}
            onTogglePreserveOriginalImage={img.setPreserveOriginalImage}
            onFileInput={img.handleFileInput}
            disabled={props.disabled || props.loading}
          />
        ) : null}
        {props.leftToolbarSlot}
      </div>
      <div className="mbot-chat-shell__tools-right">
        {props.rightToolbarSlot}
        {showSend ? (
          <ShellSendButton
            disabled={!props.canSubmit}
            label={props.submitLabel}
            ariaLabel={props.submitAriaLabel}
            testId={props.submitTestId}
            onSubmit={props.onSubmit}
          />
        ) : null}
        {showStop ? (
          <ShellStopButton
            disabled={props.stopDisabled}
            label={props.stopLabel}
            ariaLabel={props.stopAriaLabel}
            testId={props.stopTestId}
            onStop={props.onStop}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ChatComposerShell(props: ChatComposerShellProps) {
  const composingRef = useRef(false);
  const isMobileTouch = isMobileTouchComposerRuntime();
  const img = props.imageAttachments;
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (shouldSubmitComposerOnEnter(event, composingRef.current, isMobileTouch)) {
      event.preventDefault();
      if (props.canSubmit) props.onSubmit();
    }
  };
  const rootClass = props.wrapperClassName ? `mbot-chat-shell ${props.wrapperClassName}` : 'mbot-chat-shell';
  const boxClass = props.boxClassName ? `mbot-chat-shell__box ${props.boxClassName}` : 'mbot-chat-shell__box';

  return (
    <div className={rootClass}>
      {props.topSlot}
      <div className={boxClass} onDragOver={img?.handleDragOver} onDrop={img?.handleDrop}>
        {img ? (
          <AttachmentStrip
            attachments={img.attachments} error={img.error} preserveOriginalImage={img.preserveOriginalImage}
            onTogglePreserveOriginalImage={img.setPreserveOriginalImage}
            onRemove={img.removeAttachment} onDismissError={img.clearError}
          />
        ) : null}
        <div className="mbot-chat-shell__editor-wrap" data-testid={props.editorTestId}>
          <ComposerRichEditor
            ref={props.editorRef} compact disabled={props.disabled}
            value={props.value} placeholder={props.placeholder} ariaLabel={props.ariaLabel}
            enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)}
            skills={props.skills ?? EMPTY_SKILLS} mentionCandidates={props.mentionCandidates ?? EMPTY_MENTIONS}
            onChange={props.onChange} onKeyDown={handleKeyDown} onPaste={img?.handlePaste}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
          />
        </div>
        <ShellFooter {...props} />
      </div>
      {props.bottomNoticeSlot}
    </div>
  );
}
