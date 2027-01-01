/**
 * Purpose: Frozen imperative handle, chip metadata, and component prop contracts for the TipTap inline-chip composer.
 * Context: Bridges ComposerRichEditor (Lane A) with ComposerBar, HeroComposer, and draft/picker hooks (Lane B) under Track T180.
 * Exports/Usage: Export ComposerChipKind, ComposerChipAttrs, ComposerChipContext, ComposerEditorHandle, ComposerEditorElement, ComposerRichEditorProps.
 * Prerequisites: React 19, ../../types/index.ts, ./composerModel.ts.
 */
import type { ClipboardEvent, CompositionEvent, KeyboardEvent } from 'react';
import type { ConversationRecord, DiscoveredSkillSummary } from '../../types/index.ts';
import type { MentionCandidate } from './composerModel.ts';

export type ComposerChipKind = 'skill' | 'mention' | 'link' | 'quote';

export interface ComposerChipAttrs {
  readonly kind: ComposerChipKind;
  readonly raw: string;
  readonly id: string;
  readonly label: string;
  readonly sourceLabel?: string;
  readonly description?: string;
  readonly href?: string;
  readonly convId?: string;
  readonly messageId?: string;
}

export interface ComposerChipContext {
  readonly skills: readonly DiscoveredSkillSummary[];
  readonly mentionCandidates: readonly MentionCandidate[];
  readonly conversations?: readonly Pick<ConversationRecord, 'id' | 'title'>[];
}

export interface ComposerEditorHandle {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  getSelectionStart(): number;
}

export type ComposerEditorElement = ComposerEditorHandle | HTMLTextAreaElement;

export interface ComposerRichEditorProps {
  readonly value: string;
  readonly placeholder: string;
  readonly className?: string;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly enterKeyHint?: 'enter';
  readonly skills: readonly DiscoveredSkillSummary[];
  readonly mentionCandidates: readonly MentionCandidate[];
  readonly conversations?: readonly Pick<ConversationRecord, 'id' | 'title'>[];
  readonly onChange: (nextValue: string, nextCursorPos: number) => void;
  readonly onCursorChange?: (cursorPos: number) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  readonly onPaste?: (event: ClipboardEvent<HTMLElement>) => void;
  readonly onCompositionStart?: (event: CompositionEvent<HTMLElement>) => void;
  readonly onCompositionEnd?: (event: CompositionEvent<HTMLElement>) => void;
}
