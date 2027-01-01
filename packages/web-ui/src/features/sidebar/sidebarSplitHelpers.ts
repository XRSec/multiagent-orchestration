/**
 * Purpose: Compact Left/Right split-pane UI badges, hover actions, and click/subagent routing helpers for SidebarPane.
 * Context: Keeps ConversationRow, ConversationRowMenu, and SidebarSubagentTree well within line budgets while unifying Alt/Cmd/plain click logic.
 * Exports/Usage: Export SplitSlotBadge, OpenInSplitButton, handleSidebarConversationSelect, openSidebarSubagent, and resolveRowSplitMeta.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../store/splitPaneModel.ts, ../../store/splitPaneStore.ts, ../../store/daemonStore.ts.
 */
import { createElement } from 'react';
import { useTranslation } from 'react-i18next';
import { Columns2 } from 'lucide-react';
import { daemonStore, type DaemonStore } from '../../store/daemonStore.ts';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH, getConversationSplitSlot, isSplitActive, type SplitPaneState, type SplitSlot,
} from '../../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible, type SplitPaneStore } from '../../store/splitPaneStore.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';
import { openConversationInNewTab } from './conversationRowActions.ts';

export interface SplitClickEventLike {
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly button?: number;
  readonly preventDefault?: () => void;
  readonly stopPropagation?: () => void;
}

export interface RowSplitMeta {
  readonly splitActive: boolean;
  readonly splitSlot: SplitSlot | null;
  readonly splitFocused: boolean;
  readonly splitSecondary: boolean;
}

export type SidebarSelectOutcome = 'new_tab' | 'alt_split' | 'split_select' | 'fallback_select';
export type SubagentOpenOutcome = 'right_split' | 'full_page';

export function isSplitViewportEligibleNow(override?: boolean): boolean {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return true;
  if (typeof window.innerWidth === 'number' && Number.isFinite(window.innerWidth)) {
    return window.innerWidth >= SPLIT_PANE_MIN_VIEWPORT_WIDTH;
  }
  return true;
}

export function useSplitRowContext(
  splitStateProp?: SplitPaneState,
  viewportEligibleProp?: boolean,
): { readonly splitState: SplitPaneState; readonly viewportEligible: boolean } {
  const storeState = useSplitPaneState(splitPaneStore, { disabled: splitStateProp !== undefined });
  const storeEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH, {
    disabled: viewportEligibleProp !== undefined,
  });
  return { splitState: splitStateProp ?? storeState, viewportEligible: viewportEligibleProp ?? storeEligible };
}

export function resolveRowSplitMeta(
  splitState: SplitPaneState,
  conversationId: string,
  _selected: boolean,
): RowSplitMeta {
  const splitActive = isSplitActive(splitState);
  const splitSlot = splitActive ? getConversationSplitSlot(splitState, conversationId) : null;
  const splitFocused = splitSlot !== null && splitState.focusedSlot === splitSlot;
  const splitSecondary = splitSlot !== null && !splitFocused;
  return { splitActive, splitSlot, splitFocused, splitSecondary };
}

const BADGE_LABEL_KEYS = {
  left: { focused: 'split.badgeLeftFocused', inactive: 'split.badgeLeft' },
  right: { focused: 'split.badgeRightFocused', inactive: 'split.badgeRight' },
} as const;

export interface SplitSlotBadgeProps {
  readonly slot: SplitSlot;
  readonly focused: boolean;
  readonly className?: string;
  readonly testId?: string;
}

export function SplitSlotBadge({ slot, focused, className, testId }: SplitSlotBadgeProps) {
  const { t } = useTranslation('sidebar');
  const label = t(focused ? BADGE_LABEL_KEYS[slot].focused : BADGE_LABEL_KEYS[slot].inactive);
  const cls = [
    'mbot-split-slot-badge', `mbot-split-slot-badge--${slot}`,
    focused ? 'mbot-split-slot-badge--focused' : 'mbot-split-slot-badge--inactive', className ?? '',
  ].filter(Boolean).join(' ');
  return createElement('span', {
    className: cls, title: label, 'aria-label': label,
    'data-testid': testId ?? `split-slot-badge-${slot}`,
    'data-split-slot': slot, 'data-split-focused': focused ? 'true' : 'false',
  }, slot === 'left' ? 'L' : 'R');
}

export interface OpenInSplitButtonProps {
  readonly conversationId: string;
  readonly viewportEligible?: boolean;
  readonly store?: Pick<SplitPaneStore, 'openConversationInSplit'>;
  readonly className?: string;
}

export function OpenInSplitButton({ conversationId, viewportEligible, store = splitPaneStore, className }: OpenInSplitButtonProps) {
  const { t } = useTranslation('sidebar');
  if (!isSplitViewportEligibleNow(viewportEligible)) return null;
  const cls = ['mbot-conv-action-btn', 'mbot-conv-action-btn--split', className ?? ''].filter(Boolean).join(' ');
  return createElement(
    'button',
    {
      type: 'button', className: cls, 'data-testid': `conv-row-split-btn-${conversationId}`,
      'aria-label': t('split.openInRightAria'), title: t('split.openInRightTitle'),
      onClick: (e: { stopPropagation: () => void }) => {
        e.stopPropagation();
        void store.openConversationInSplit(conversationId, 'right');
      },
    },
    createElement(Columns2, { size: 13, strokeWidth: 1.8, 'aria-hidden': 'true' }),
  );
}

export function handleSidebarConversationSelect(
  conversationId: string,
  event: SplitClickEventLike | null | undefined,
  fallbackSelect: (conversationId: string) => void,
  options?: {
    readonly viewportEligible?: boolean;
    readonly store?: Pick<SplitPaneStore, 'isSplitActive' | 'openConversationInSplit' | 'selectConversationRespectingSplit'>;
  },
): SidebarSelectOutcome {
  if (event?.metaKey || event?.ctrlKey || event?.button === 1) {
    event.preventDefault?.();
    openConversationInNewTab(conversationId);
    return 'new_tab';
  }
  const store = options?.store ?? splitPaneStore;
  if (event?.altKey && isSplitViewportEligibleNow(options?.viewportEligible)) {
    event.preventDefault?.();
    void store.openConversationInSplit(conversationId, 'right');
    return 'alt_split';
  }
  if (store.isSplitActive()) {
    void store.selectConversationRespectingSplit(conversationId);
    return 'split_select';
  }
  fallbackSelect(conversationId);
  return 'fallback_select';
}

function openSubagentFullPage(
  parentConversationId: string,
  entryOrLineage: SubagentPaneEntry | readonly SubagentPaneEntry[],
  store: Pick<SplitPaneStore, 'getState' | 'closeSlot'>,
  ds: Pick<DaemonStore, 'getState' | 'setActiveNav' | 'selectConversation' | 'openSubagentPane'>,
): SubagentOpenOutcome {
  if (isSplitActive(store.getState())) void store.closeSlot('right');
  const dsState = ds.getState();
  if (dsState.activeNav !== 'chat') ds.setActiveNav('chat');
  if (dsState.activeConversationId !== parentConversationId) void ds.selectConversation(parentConversationId);
  const entries = Array.isArray(entryOrLineage) ? entryOrLineage : [entryOrLineage];
  for (const entry of entries) ds.openSubagentPane(entry);
  return 'full_page';
}

export function openSidebarSubagent(
  parentConversationId: string,
  entryOrLineage: SubagentPaneEntry | readonly SubagentPaneEntry[],
  event?: SplitClickEventLike | null,
  options?: {
    readonly viewportEligible?: boolean;
    readonly store?: Pick<SplitPaneStore, 'getState' | 'openSubagentInRightSplit' | 'closeSlot'>;
    readonly daemon?: Pick<DaemonStore, 'getState' | 'setActiveNav' | 'selectConversation' | 'openSubagentPane'>;
  },
): SubagentOpenOutcome {
  const store = options?.store ?? splitPaneStore;
  const ds = options?.daemon ?? daemonStore;
  const forceFullPage = Boolean(
    event?.metaKey || event?.ctrlKey || event?.button === 1 || !isSplitViewportEligibleNow(options?.viewportEligible),
  );
  event?.preventDefault?.();
  if (!forceFullPage) {
    store.openSubagentInRightSplit(parentConversationId, entryOrLineage);
    return 'right_split';
  }
  return openSubagentFullPage(parentConversationId, entryOrLineage, store, ds);
}
