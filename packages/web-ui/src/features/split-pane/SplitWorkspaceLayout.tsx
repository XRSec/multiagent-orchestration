/**
 * Purpose: Top-level Left/Right split-pane workspace layout with accessible draggable splitter gutter and narrow-viewport fallback.
 * Context: Wraps center chat viewport in App.tsx; preserves single-pane children unchanged when unsplit or viewport < 900px.
 * Exports/Usage: Export SplitWorkspaceLayout, computeClampedSplitRatio, and useSplitAutoRailNeeded.
 * Prerequisites: React 19, ../../store/splitPaneModel.ts, ../../store/splitPaneStore.ts, ./SplitPaneContainer.tsx.
 */
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH,
  SPLIT_PANE_MIN_WIDTH_PX,
  SPLIT_PANE_RATIO_DEFAULT,
  SPLIT_PANE_RATIO_MAX,
  SPLIT_PANE_RATIO_MIN,
  clampSplitRatio,
  isSplitActive,
  type SplitPaneState,
} from '../../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible } from '../../store/splitPaneStore.ts';
import type { WorkbenchNavTab } from '../../types/index.ts';
import { useWorkspaceHubOpen } from '../workspace-hub/workspaceHubStore.ts';
import { SplitDropOverlay } from './SplitDropOverlay.tsx';
import { useSplitDragActive } from './splitDragStore.ts';
import { SplitPaneContainer } from './SplitPaneContainer.tsx';
import './splitPane.css';

export interface SplitWorkspaceLayoutProps {
  readonly children: ReactNode;
  readonly splitStateOverride?: SplitPaneState;
  readonly viewportEligibleOverride?: boolean;
  readonly onSetRatio?: (ratio: number) => void;
}

const KEYBOARD_STEP_RATIO = 0.05;

export function computeClampedSplitRatio(clientX: number, rectLeft: number, rectWidth: number): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return SPLIT_PANE_RATIO_DEFAULT;
  const raw = (clientX - rectLeft) / rectWidth;
  if (rectWidth <= SPLIT_PANE_MIN_WIDTH_PX * 2) return clampSplitRatio(raw);
  const minPxRatio = SPLIT_PANE_MIN_WIDTH_PX / rectWidth;
  const maxPxRatio = 1 - minPxRatio;
  const minAllowed = Math.max(SPLIT_PANE_RATIO_MIN, minPxRatio);
  const maxAllowed = Math.min(SPLIT_PANE_RATIO_MAX, maxPxRatio);
  if (minAllowed > maxAllowed) return clampSplitRatio(raw);
  const clamped = Math.min(maxAllowed, Math.max(minAllowed, raw));
  return Math.round(clamped * 10000) / 10000;
}

const getIsSplitActiveSnapshot = (): boolean => isSplitActive(splitPaneStore.getState());

export function useSplitAutoRailNeeded(
  isMobile: boolean,
  activeNav: WorkbenchNavTab,
  activeConversationId: string | null,
  viewportWidth: number,
  activeSubagentPaneCount = 0,
): boolean {
  const splitActive = useSyncExternalStore(splitPaneStore.subscribe, getIsSplitActiveSnapshot, getIsSplitActiveSnapshot);
  const viewportEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH);
  const hubOpen = useWorkspaceHubOpen();
  if (isMobile || activeNav !== 'chat' || activeConversationId === null) return false;
  if (activeSubagentPaneCount >= 2 && viewportWidth < 1680) return true;
  if (!splitActive || !viewportEligible) return false;
  return hubOpen ? viewportWidth < 1680 : viewportWidth < 1280;
}

const RIGHT_PANE_STYLE: CSSProperties = { flex: '1 1 0', minWidth: `${SPLIT_PANE_MIN_WIDTH_PX}px` };

function applyDirectDomSplitRatio(
  layoutEl: HTMLDivElement | null,
  leftPaneEl: HTMLElement | null,
  gutterEl: HTMLElement,
  ratio: number,
): void {
  layoutEl?.style.setProperty('--mbot-split-left-ratio', String(ratio));
  if (leftPaneEl) leftPaneEl.style.flex = `0 0 calc(${ratio * 100}%)`;
  gutterEl.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
}

function startSplitGutterDragSession(
  layoutEl: HTMLDivElement | null,
  gutterEl: HTMLElement,
  rect: DOMRect,
  initialRatio: number,
  setDragging: (active: boolean) => void,
  applyRatio: (ratio: number) => void,
): void {
  const leftPaneEl = layoutEl?.querySelector<HTMLElement>('[data-split-pane="left"]') ?? null;
  let latestRatio = initialRatio;
  let dragged = false;
  setDragging(true);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
  const onMove = (ev: globalThis.PointerEvent): void => {
    latestRatio = computeClampedSplitRatio(ev.clientX, rect.left, rect.width);
    dragged = true;
    applyDirectDomSplitRatio(layoutEl, leftPaneEl, gutterEl, latestRatio);
  };
  const onStop = (): void => {
    setDragging(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onStop);
    window.removeEventListener('pointercancel', onStop);
    if (dragged) applyRatio(latestRatio);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onStop);
  window.addEventListener('pointercancel', onStop);
}

function useSplitGutterDrag(
  layoutRef: RefObject<HTMLDivElement | null>,
  leftRatio: number,
  applyRatio: (ratio: number) => void,
) {
  const [dragging, setDragging] = useState(false);
  const ratioRef = useRef(leftRatio);
  ratioRef.current = leftRatio;

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return;
      const layoutEl = layoutRef.current;
      const rect = layoutEl?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      event.preventDefault();
      startSplitGutterDragSession(layoutEl, event.currentTarget, rect, ratioRef.current, setDragging, applyRatio);
    },
    [layoutRef, applyRatio],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'ArrowLeft') { event.preventDefault(); applyRatio(ratioRef.current - KEYBOARD_STEP_RATIO); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); applyRatio(ratioRef.current + KEYBOARD_STEP_RATIO); }
    },
    [applyRatio],
  );

  return { dragging, handlePointerDown, handleKeyDown };
}

function SplitGutter({
  ratioPct,
  dragging,
  onPointerDown,
  onDoubleClick,
  onKeyDown,
}: {
  readonly ratioPct: number;
  readonly dragging: boolean;
  readonly onPointerDown: (e: PointerEvent<HTMLDivElement>) => void;
  readonly onDoubleClick: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('splitPane.resizerAria')}
      aria-valuemin={25}
      aria-valuemax={75}
      aria-valuenow={ratioPct}
      title={t('splitPane.resetRatioTip')}
      data-testid="split-pane-gutter"
      className={`mbot-split-gutter${dragging ? ' mbot-split-gutter--active' : ''}`}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}

function renderActiveDropOverlay(
  dragActive: boolean,
  eligible: boolean,
  splitState: SplitPaneState,
  layoutRef?: RefObject<HTMLDivElement | null>,
) {
  if (!dragActive || !eligible) return null;
  return <SplitDropOverlay splitState={splitState} layoutRef={layoutRef} />;
}

export function SplitWorkspaceLayout(props: SplitWorkspaceLayoutProps) {
  const { children, splitStateOverride, viewportEligibleOverride, onSetRatio } = props;
  const storeState = useSplitPaneState(splitPaneStore, { disabled: splitStateOverride !== undefined });
  const storeEligible = useSplitViewportEligible(SPLIT_PANE_MIN_VIEWPORT_WIDTH, {
    disabled: viewportEligibleOverride !== undefined,
  });
  const splitState = splitStateOverride ?? storeState;
  const viewportEligible = viewportEligibleOverride ?? storeEligible;
  const dragActive = useSplitDragActive();
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const applyRatio = useCallback(
    (ratio: number) => (onSetRatio ? onSetRatio(ratio) : splitPaneStore.setLeftRatio(ratio)),
    [onSetRatio],
  );
  const gutter = useSplitGutterDrag(layoutRef, splitState.leftRatio, applyRatio);
  const leftStyle = useMemo<CSSProperties>(
    () => ({ flex: `0 0 calc(${splitState.leftRatio * 100}%)`, minWidth: `${SPLIT_PANE_MIN_WIDTH_PX}px` }),
    [splitState.leftRatio],
  );
  const handleDoubleClick = useCallback(() => applyRatio(SPLIT_PANE_RATIO_DEFAULT), [applyRatio]);

  if (!isSplitActive(splitState) || !viewportEligible || !splitState.leftConversationId || !splitState.rightPane) {
    return (
      <>
        {children}
        {renderActiveDropOverlay(dragActive, viewportEligible, splitState)}
      </>
    );
  }

  return (
    <div ref={layoutRef} className="mbot-split-workspace" data-testid="split-workspace-layout">
      <SplitPaneContainer slot="left" leftConversationId={splitState.leftConversationId} rightPane={splitState.rightPane}
        isFocused={splitState.focusedSlot === 'left'} style={leftStyle} />
      <SplitGutter
        ratioPct={Math.round(splitState.leftRatio * 100)}
        dragging={gutter.dragging}
        onPointerDown={gutter.handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={gutter.handleKeyDown}
      />
      <SplitPaneContainer slot="right" leftConversationId={splitState.leftConversationId} rightPane={splitState.rightPane}
        isFocused={splitState.focusedSlot === 'right'} style={RIGHT_PANE_STYLE} />
      {renderActiveDropOverlay(dragActive, viewportEligible, splitState, layoutRef)}
    </div>
  );
}
