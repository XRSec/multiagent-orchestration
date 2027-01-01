/**
 * Purpose: Compact split-pane header bar plus shared Split Right breadcrumb trigger and Workspace Hub focus badge.
 * Context: Rendered inside SplitPaneContainer when split is active; marks action buttons with data-split-pane-no-focus="true".
 * Exports/Usage: Export SplitPaneHeader, SplitRightBreadcrumbButton, SplitHubFocusBadge, and SubagentFullPageIconButton.
 * Prerequisites: React 19, lucide-react, ../../store/splitPaneModel.ts, ../../store/splitPaneStore.ts, ./splitPane.css.
 */
import type { MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, ArrowUpRight, Columns2, X } from 'lucide-react';
import { SPLIT_PANE_MIN_VIEWPORT_WIDTH, isSplitActive, type SplitSlot } from '../../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible } from '../../store/splitPaneStore.ts';
import { beginSplitPointerDrag, getSplitDragSourceKey, useIsSplitDragSource } from './splitDragStore.ts';
import './splitPane.css';
import './splitDrag.css';

export interface SplitPaneHeaderProps {
  readonly slot: SplitSlot;
  readonly isFocused: boolean;
  readonly title: string;
  readonly rightPaneKind: 'conversation' | 'subagent';
  readonly conversationId?: string;
  readonly viewportEligible?: boolean;
  readonly onSwap?: () => void;
  readonly onPromoteFullPage?: () => void;
  readonly onClose?: () => void;
}

function SplitPaneActionButton({
  testId,
  label,
  onClick,
  icon,
}: {
  readonly testId: string;
  readonly label: string;
  readonly onClick: () => void;
  readonly icon: ReactNode;
}) {
  return (
    <button
      type="button"
      className="mbot-split-pane__icon-btn"
      data-split-pane-no-focus="true"
      data-testid={testId}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {icon}
    </button>
  );
}

function SplitPaneHeaderActions({
  slot,
  rightPaneKind,
  onSwap,
  onPromoteFullPage,
  onClose,
}: {
  readonly slot: SplitSlot;
  readonly rightPaneKind: 'conversation' | 'subagent';
  readonly onSwap?: () => void;
  readonly onPromoteFullPage?: () => void;
  readonly onClose?: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-split-pane__actions">
      {rightPaneKind === 'conversation' ? (
        <SplitPaneActionButton
          testId={`split-pane-swap-${slot}`}
          label={t('splitPane.swapPanes')}
          onClick={onSwap ?? (() => splitPaneStore.swapPanes())}
          icon={<ArrowLeftRight size={13} aria-hidden="true" />}
        />
      ) : null}
      {slot === 'right' && rightPaneKind === 'subagent' ? (
        <SplitPaneActionButton
          testId="split-pane-promote-fullpage"
          label={t('splitPane.openFullPage')}
          onClick={onPromoteFullPage ?? (() => void splitPaneStore.promoteRightSubagentToFullPage())}
          icon={<ArrowUpRight size={14} aria-hidden="true" />}
        />
      ) : null}
      <SplitPaneActionButton
        testId={`split-pane-close-${slot}`}
        label={t('splitPane.closePane')}
        onClick={onClose ?? (() => void splitPaneStore.closeSlot(slot))}
        icon={<X size={14} aria-hidden="true" />}
      />
    </div>
  );
}

function useSplitHeaderDrag(params: {
  readonly slot: SplitSlot;
  readonly conversationId?: string;
  readonly title: string;
  readonly rightPaneKind: 'conversation' | 'subagent';
  readonly viewportEligible?: boolean;
}) {
  const storeEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH, {
    disabled: params.viewportEligible !== undefined,
  });
  const eligible = params.viewportEligible ?? storeEligible;
  const canDrag = params.rightPaneKind === 'conversation' && eligible && Boolean(params.conversationId);
  const convId = params.conversationId ?? '';
  const sourceKey = canDrag
    ? getSplitDragSourceKey({ kind: 'pane-header', sourceSlot: params.slot, conversationId: convId, title: params.title })
    : null;
  const isDragging = useIsSplitDragSource(sourceKey);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!canDrag) return;
    beginSplitPointerDrag(
      event,
      { kind: 'pane-header', sourceSlot: params.slot, conversationId: convId, title: params.title },
      { viewportEligible: eligible },
    );
  };
  return { canDrag, isDragging, onPointerDown };
}

export function SplitPaneHeader({
  slot,
  isFocused,
  title,
  rightPaneKind,
  conversationId,
  viewportEligible,
  onSwap,
  onPromoteFullPage,
  onClose,
}: SplitPaneHeaderProps) {
  const { t } = useTranslation('workspace');
  const drag = useSplitHeaderDrag({ slot, conversationId, title, rightPaneKind, viewportEligible });
  const slotLabel = slot === 'left' ? t('splitPane.slotLeft') : t('splitPane.slotRight');
  const slotAria = slot === 'left' ? t('splitPane.slotAriaLeft') : t('splitPane.slotAriaRight');
  const headerCls = `mbot-split-pane__header${drag.canDrag ? ' mbot-split-pane__header--draggable' : ''}${drag.isDragging ? ' mbot-split-pane__header--dragging' : ''}`;

  return (
    <div
      className={headerCls}
      data-testid={`split-pane-header-${slot}`}
      data-split-focused={String(isFocused)}
      data-split-drag-source={drag.canDrag ? 'true' : undefined}
      onPointerDown={drag.canDrag ? drag.onPointerDown : undefined}
    >
      <div className="mbot-split-pane__header-lead">
        <span
          className={`mbot-split-pane__slot-pill${isFocused ? ' mbot-split-pane__slot-pill--focused' : ''}`}
          data-testid={`split-pane-slot-pill-${slot}`}
          aria-label={isFocused ? `${slotAria} · ${t('splitPane.focusedLabel')}` : slotAria}
        >
          {isFocused ? <span className="mbot-split-pane__focus-dot" data-testid="split-pane-focus-dot" aria-hidden="true" /> : null}
          <span>{slotLabel}</span>
        </span>
        <span className="mbot-split-pane__title" title={title}>
          {title}
        </span>
      </div>
      <SplitPaneHeaderActions
        slot={slot}
        rightPaneKind={rightPaneKind}
        onSwap={onSwap}
        onPromoteFullPage={onPromoteFullPage}
        onClose={onClose}
      />
    </div>
  );
}

export function SplitRightBreadcrumbButton() {
  const { t } = useTranslation('chat');
  const viewportEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH);
  if (!viewportEligible) return null;
  return (
    <button
      type="button"
      className="mbot-split-breadcrumb-btn"
      data-testid="subagent-split-right-btn"
      aria-label={t('header.splitRightBtn')}
      title={t('header.splitRightBtn')}
      onClick={() => splitPaneStore.moveFullPageSubagentToRightSplit()}
    >
      <Columns2 size={13} aria-hidden="true" />
      <span>{t('header.splitRightBtn')}</span>
    </button>
  );
}

export function SplitHubFocusBadge() {
  const { t } = useTranslation('workspace');
  const splitState = useSplitPaneState();
  const viewportEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH);
  if (!isSplitActive(splitState) || !viewportEligible) return null;
  const slotLabel = splitState.focusedSlot === 'left' ? t('splitPane.slotLeft') : t('splitPane.slotRight');
  return (
    <span
      className="mbot-split-hub-badge"
      data-testid="workspace-hub-split-focus-badge"
      data-split-slot={splitState.focusedSlot}
      aria-label={t('hub.splitFocusAria', { slot: slotLabel })}
      title={t('hub.splitFocusTitle', { slot: slotLabel })}
    >
      {slotLabel}
    </span>
  );
}

export function SubagentFullPageIconButton({
  testId,
  label,
  onOpenFullPage,
}: {
  readonly testId: string;
  readonly label: string;
  readonly onOpenFullPage: () => void;
}) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    onOpenFullPage();
  };
  return (
    <button
      type="button"
      className="mbot-subagent-anchor__fullpage-btn"
      data-testid={testId}
      aria-label={label}
      title={label}
      onClick={handleClick}
    >
      <ArrowUpRight size={13} aria-hidden="true" />
    </button>
  );
}
