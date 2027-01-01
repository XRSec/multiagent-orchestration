/**
 * Purpose: React context providing active split-pane focus status and slot metadata to mounted pane subtrees.
 * Context: Gates global window keydown listeners (AskQuestion hotkeys, Subagent Escape) when 2 panes are mounted simultaneously.
 * Exports/Usage: Export SplitPaneFocusContext, SplitPaneFocusValue, useSplitPaneFocus, and useSplitPaneContext.
 * Prerequisites: React 19, ../store/splitPaneModel.ts.
 */
import { createContext, useContext } from 'react';
import type { SplitSlot } from '../../store/splitPaneModel.ts';

export interface SplitPaneFocusValue {
  readonly isFocused: boolean;
  readonly slot: SplitSlot | null;
  readonly isSplit: boolean;
  readonly conversationId: string | null;
}

const DEFAULT_SPLIT_PANE_FOCUS: SplitPaneFocusValue = {
  isFocused: true,
  slot: null,
  isSplit: false,
  conversationId: null,
};

export const SplitPaneFocusContext = createContext<SplitPaneFocusValue>(DEFAULT_SPLIT_PANE_FOCUS);

export function useSplitPaneContext(): SplitPaneFocusValue {
  return useContext(SplitPaneFocusContext);
}

export function useSplitPaneFocus(): boolean {
  return useContext(SplitPaneFocusContext).isFocused;
}
