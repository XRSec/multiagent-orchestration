/** Purpose: Collapse an idle main composer while preserving the mounted editor and its focus bus.
 * Context: Child controls own their popovers and expose aria-expanded even for portaled menus.
 * Usage: Bind useMobileReadingComposer to the composer surface. */
import { useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent, type RefObject } from 'react';
import { toScopeKey } from '../../types/index.ts';
import {
  setMobileComposerCollapsed, shouldCollapseMobileComposer, useMobileReadingMode, useReadingViewport,
} from '../chat/mobileReadingModeStore.ts';
import { requestComposerFocus } from './composerFocusBus.ts';
import { useComposerQuotes } from './composerQuoteStore.ts';
import type { useComposerState } from './useComposerState.ts';

interface ReadingComposerProps {
  conversationId: string;
  threadId: string | null;
  compact: boolean;
  state: ReturnType<typeof useComposerState>;
  slashOpen: boolean;
  slashNotice: string | null;
}

function useOpenControls(box: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const root = box.current;
    if (!enabled || !root) return;
    const check = () => setOpen(Boolean(root.querySelector('[aria-expanded="true"]')));
    check();
    const observer = new MutationObserver(check);
    observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
    return () => observer.disconnect();
  }, [box, enabled]);
  return open;
}

function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT';
}

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="option"]'));
}

function composerBlockers({ state, slashOpen, slashNotice }: ReadingComposerProps, open: boolean, quoted: boolean) {
  return {
    hasDraft: state.draft.trim().length > 0,
    hasAttachments: state.imageAttachments.attachments.length > 0,
    hasReplyQuote: quoted || Boolean(state.replyTarget),
    hasEditTarget: Boolean(state.queueEditTarget || state.messageEditTarget),
    hasDiffComments: state.diffCommentCount > 0,
    hasPendingPermission: Boolean(state.activePendingPermission),
    hasOpenPopover: open || slashOpen || state.mentionPicker.pickerOpen,
    hasNotice: Boolean(slashNotice || state.sendError || state.imageAttachments.error),
  };
}

export function useMobileReadingComposer(props: ReadingComposerProps) {
  const box = useRef<HTMLDivElement>(null);
  const phone = useReadingViewport();
  const eligible = phone && !props.compact && props.threadId === null;
  const scope = eligible ? toScopeKey(props.conversationId, null) : null;
  const { readingMode } = useMobileReadingMode(scope);
  const [isFocused, setFocused] = useState(false);
  const [manuallyExpanded, setExpanded] = useState(false);
  const open = useOpenControls(box, eligible);
  const quotes = useComposerQuotes();
  const { hasNotice, ...blockers } = composerBlockers(props, open, quotes.length > 0);
  const collapsed = !hasNotice && shouldCollapseMobileComposer({
    isMobile: eligible, isReadingMode: readingMode, isFocused, manuallyExpanded, ...blockers,
  });
  useLayoutEffect(() => {
    if (!readingMode) setExpanded(false);
    if (scope) setMobileComposerCollapsed(scope, collapsed);
  }, [scope, readingMode, collapsed]);
  useLayoutEffect(() => {
    setExpanded(false);
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    setFocused(Boolean(scope && isEditableFocusTarget(active) && box.current?.contains(active)));
    return () => { if (scope) setMobileComposerCollapsed(scope, false); };
  }, [scope]);

  function expand() {
    if (!scope) return;
    setExpanded(true);
    // Preserve the tap's user activation for mobile keyboards before the deferred caret update.
    box.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true });
    requestComposerFocus(scope);
  }
  function onBlur(event: FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget) && isEditableFocusTarget(event.relatedTarget)) return;
    setFocused(false);
    setExpanded(false);
  }
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (isEditableFocusTarget(event.target)) setFocused(true);
  };
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!collapsed || isInteractiveControlTarget(event.target)) return;
    expand();
  };
  return { collapsed, expand, boxProps: eligible ? { ref: box, onBlur, onClick, onFocus } : {} };
}
