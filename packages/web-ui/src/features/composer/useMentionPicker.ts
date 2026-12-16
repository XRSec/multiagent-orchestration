/**
 * Purpose: @mention autocomplete picker state and keyboard navigation hook for ComposerBar and HeroComposer.
 * Context: Extracted from useComposerState.ts to keep composer hooks modular and comfortably under file/function size limits.
 * Exports/Usage: Export useMentionPicker for useComposerState.ts (which re-exports it) and HeroComposer consumers.
 * Prerequisites: React 19, ./composerModel.ts.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ComposerEditorElement } from './composerEditorHandle.ts';
import {
  detectActiveMentionQuery,
  filterMentionCandidates,
  insertMentionAtCursor,
  type MentionCandidate,
  type MentionQueryMatch,
} from './composerModel.ts';

function handleMentionNavigationKey(
  event: KeyboardEvent<HTMLElement>,
  candidates: readonly MentionCandidate[],
  activeIndex: number,
  setActiveIndex: (updater: (prev: number) => number) => void,
  onSelect: (candidate: MentionCandidate) => void,
  onDismiss: () => void,
): boolean {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setActiveIndex((prev) => (prev + 1) % candidates.length);
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
    return true;
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    const chosen = candidates[activeIndex] ?? candidates[0];
    if (chosen) onSelect(chosen);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    onDismiss();
    return true;
  }
  return false;
}

function useMentionSelectionAction(params: {
  activeQuery: MentionQueryMatch | null;
  draft: string;
  cursorPos: number;
  textareaRef: RefObject<ComposerEditorElement | null>;
  setDismissedTrigger: (v: number | null) => void;
  onUpdateDraft: (nextText: string, nextCursorPos: number) => void;
  onPickedCandidate?: (candidate: MentionCandidate) => void;
}) {
  const { activeQuery, draft, cursorPos, textareaRef, setDismissedTrigger, onUpdateDraft, onPickedCandidate } = params;
  return useCallback(
    (candidate: MentionCandidate) => {
      if (!activeQuery) return;
      const { nextText, nextCursorPos } = insertMentionAtCursor(draft, activeQuery.triggerIndex, cursorPos, candidate.id);
      setDismissedTrigger(null);
      onUpdateDraft(nextText, nextCursorPos);
      onPickedCandidate?.(candidate);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCursorPos, nextCursorPos);
      });
    },
    [activeQuery, draft, cursorPos, textareaRef, setDismissedTrigger, onUpdateDraft, onPickedCandidate],
  );
}

export function useMentionPicker(params: {
  draft: string;
  cursorPos: number;
  candidates: readonly MentionCandidate[];
  isGroupChat: boolean;
  textareaRef: RefObject<ComposerEditorElement | null>;
  onUpdateDraft: (nextText: string, nextCursorPos: number) => void;
  onPickedCandidate?: (candidate: MentionCandidate) => void;
}) {
  const { draft, cursorPos, candidates, isGroupChat } = params;
  const [dismissedTrigger, setDismissedTrigger] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const activeQuery = useMemo(() => detectActiveMentionQuery(draft, cursorPos), [draft, cursorPos]);
  const filteredCandidates = useMemo(
    () => (activeQuery ? filterMentionCandidates(candidates, activeQuery.query, isGroupChat) : []),
    [activeQuery, candidates, isGroupChat],
  );
  const pickerOpen =
    activeQuery !== null && activeQuery.triggerIndex !== dismissedTrigger && filteredCandidates.length > 0;

  useEffect(() => {
    setActiveIndex(0);
    if (!activeQuery || activeQuery.triggerIndex !== dismissedTrigger) setDismissedTrigger(null);
  }, [activeQuery?.triggerIndex, activeQuery?.query]);

  const dismiss = useCallback(() => {
    if (activeQuery) setDismissedTrigger(activeQuery.triggerIndex);
  }, [activeQuery]);

  const selectCandidate = useMentionSelectionAction({ ...params, activeQuery, setDismissedTrigger });
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) =>
      pickerOpen
        ? handleMentionNavigationKey(event, filteredCandidates, activeIndex, setActiveIndex, selectCandidate, dismiss)
        : false,
    [pickerOpen, filteredCandidates, activeIndex, selectCandidate, dismiss],
  );

  return { pickerOpen, filteredCandidates, activeIndex, setActiveIndex, selectCandidate, dismiss, handleKeyDown };
}
