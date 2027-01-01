/**
 * Purpose: Visual drop-zone overlay and floating cursor pill rendered during active drag-to-split sessions.
 * Context: Portals to document.body in single-pane mode so .mbot-shell__center remains a direct child of .mbot-shell__workspace.
 * Exports/Usage: Export SplitDropOverlay and SplitDropOverlayProps from './SplitDropOverlay.tsx'.
 * Prerequisites: React 19, react-dom, react-i18next, lucide-react, ./splitDragStore.ts, ./splitDrag.css.
 */
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Ban, Columns2, GitBranch } from 'lucide-react';
import { isSplitActive, type SplitPaneState, type SplitSlot } from '../../store/splitPaneModel.ts';
import {
  resolveSplitDropContainerRect,
  useSplitDragState,
  type SplitDragPayload,
  type SplitDragState,
  type SplitDropRect,
  type SplitDropZone,
} from './splitDragStore.ts';
import './splitDrag.css';

export interface SplitDropOverlayProps {
  readonly splitState: SplitPaneState;
  readonly layoutRef?: RefObject<HTMLElement | null>;
  readonly dragStateOverride?: SplitDragState;
  readonly targetRectOverride?: SplitDropRect | null;
  readonly disablePortal?: boolean;
}

const LEFT_ZONES = new Set<SplitDropZone>(['split-left', 'replace-left', 'swap-left', 'focus-left']);
const RIGHT_ZONES = new Set<SplitDropZone>(['split-right', 'replace-right', 'swap-right', 'focus-right', 'subagent-right']);

const ZONE_LABEL_KEYS = {
  'split-left': 'splitPane.drag.splitLeft',
  'split-right': 'splitPane.drag.splitRight',
  'replace-left': 'splitPane.drag.replaceLeft',
  'replace-right': 'splitPane.drag.replaceRight',
  'swap-left': 'splitPane.drag.swapLeft',
  'swap-right': 'splitPane.drag.swapRight',
  'focus-left': 'splitPane.drag.focusLeft',
  'focus-right': 'splitPane.drag.focusRight',
  'subagent-right': 'splitPane.drag.subagentRight',
  'same-conversation': 'splitPane.drag.sameConversation',
} as const satisfies Record<SplitDropZone, `splitPane.drag.${string}`>;

function canUseDomPortal(disablePortal?: boolean): boolean {
  if (disablePortal || typeof document === 'undefined' || !document.body) return false;
  return typeof (document.body as { nodeType?: unknown }).nodeType === 'number';
}

function buildGhostStyle(clientX: number, clientY: number): CSSProperties {
  const maxW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth - 252 : clientX + 14;
  const maxH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight - 40 : clientY + 14;
  const left = Math.max(8, Math.min(clientX + 14, maxW));
  const top = Math.max(8, Math.min(clientY + 14, maxH));
  return { left: `${left}px`, top: `${top}px` };
}

function DragGhostPill({ payload, clientX, clientY }: {
  readonly payload: SplitDragPayload;
  readonly clientX: number;
  readonly clientY: number;
}) {
  const Icon = payload.kind === 'subagent' ? GitBranch : Columns2;
  return (
    <div className="mbot-split-drag-ghost" data-testid="split-drag-ghost" style={buildGhostStyle(clientX, clientY)}>
      <Icon size={13} className="mbot-split-drag-ghost__icon" aria-hidden="true" />
      <span className="mbot-split-drag-ghost__title">{payload.title}</span>
    </div>
  );
}

function DropZonePanel({
  slot,
  active,
  dimmed,
  zone,
  title,
  style,
}: {
  readonly slot: SplitSlot;
  readonly active: boolean;
  readonly dimmed: boolean;
  readonly zone: SplitDropZone | null;
  readonly title: string;
  readonly style: CSSProperties;
}) {
  const { t } = useTranslation('workspace');
  const cls = [
    'mbot-split-drop-zone',
    active ? 'mbot-split-drop-zone--active' : '',
    dimmed ? 'mbot-split-drop-zone--dim' : '',
  ].filter(Boolean).join(' ');
  const badgeKey = slot === 'left' ? 'splitPane.drag.slotLeftBadge' : 'splitPane.drag.slotRightBadge';

  return (
    <div
      className={cls}
      style={style}
      data-testid={`split-drop-zone-${slot}`}
      data-active={active ? 'true' : 'false'}
      data-zone={active && zone ? zone : undefined}
    >
      {active && zone ? (
        <div className="mbot-split-drop-pill">
          <span className="mbot-split-drop-pill__header">
            <span className="mbot-split-drop-pill__slot">{t(badgeKey)}</span>
            <span>{t(ZONE_LABEL_KEYS[zone])}</span>
          </span>
          <span className="mbot-split-drop-pill__title">{title}</span>
        </div>
      ) : null}
    </div>
  );
}

function CenterStatusPill({ hoverZone }: { readonly hoverZone: SplitDropZone | null }) {
  const { t } = useTranslation('workspace');
  if (hoverZone === 'same-conversation') {
    return (
      <div className="mbot-split-drop-pill mbot-split-drop-pill--muted mbot-split-drop-pill--center" data-testid="split-drop-same-conv">
        <span className="mbot-split-drop-pill__header">
          <Ban size={13} aria-hidden="true" />
          <span>{t('splitPane.drag.sameConversation')}</span>
        </span>
      </div>
    );
  }
  if (hoverZone !== null) return null;
  return (
    <div className="mbot-split-drop-pill mbot-split-drop-pill--muted mbot-split-drop-pill--center" data-testid="split-drop-hint">
      <span className="mbot-split-drop-pill__header">
        <Columns2 size={13} aria-hidden="true" />
        <span>{t('splitPane.drag.dropHint')}</span>
      </span>
    </div>
  );
}

function isZoneActive(zone: SplitDropZone | null, zones: ReadonlySet<SplitDropZone>): boolean {
  return zone !== null && zones.has(zone);
}

function getOverlayBoxStyle(contained: boolean, rect: SplitDropRect | null): CSSProperties | undefined {
  if (contained || !rect) return undefined;
  return { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` };
}

function getOverlayClassName(contained: boolean, zone: SplitDropZone | null): string {
  return [
    'mbot-split-drop-overlay',
    contained ? 'mbot-split-drop-overlay--contained' : 'mbot-split-drop-overlay--fixed',
    zone === null ? 'mbot-split-drop-overlay--idle' : '',
  ].filter(Boolean).join(' ');
}

function renderOverlaySurface(params: {
  readonly splitState: SplitPaneState;
  readonly dragState: SplitDragState;
  readonly contained: boolean;
  readonly rect: SplitDropRect | null;
}) {
  const { splitState, dragState, contained, rect } = params;
  const payload = dragState.payload;
  if (!payload) return null;
  if (!contained && !rect) return null;
  const zone = dragState.hoverZone;
  const leftActive = isZoneActive(zone, LEFT_ZONES);
  const rightActive = isZoneActive(zone, RIGHT_ZONES);
  const leftPct = isSplitActive(splitState) ? splitState.leftRatio * 100 : 50;
  const boxStyle = getOverlayBoxStyle(contained, rect);
  const overlayCls = getOverlayClassName(contained, zone);

  return (
    <div className={overlayCls} style={boxStyle} data-testid="split-drop-overlay" data-hover-zone={zone ?? undefined}>
      <DropZonePanel
        slot="left" active={leftActive} dimmed={rightActive || zone === 'same-conversation'}
        zone={zone} title={payload.title} style={{ flex: `0 0 ${leftPct}%` }}
      />
      <DropZonePanel
        slot="right" active={rightActive} dimmed={leftActive || zone === 'same-conversation'}
        zone={zone} title={payload.title} style={{ flex: '1 1 0' }}
      />
      <CenterStatusPill hoverZone={zone} />
    </div>
  );
}

function maybePortal(node: ReactNode, usePortal: boolean): ReactNode {
  if (!node) return null;
  return usePortal ? createPortal(node, document.body) : node;
}

export function SplitDropOverlay({
  splitState,
  layoutRef,
  dragStateOverride,
  targetRectOverride,
  disablePortal,
}: SplitDropOverlayProps) {
  const storeDrag = useSplitDragState();
  const dragState = dragStateOverride ?? storeDrag;
  if (!dragState.active || !dragState.payload) return null;

  const contained = isSplitActive(splitState) && targetRectOverride === undefined && Boolean(layoutRef?.current);
  const rect = contained ? null : (targetRectOverride ?? resolveSplitDropContainerRect(layoutRef?.current));
  const usePortal = canUseDomPortal(disablePortal);
  const overlayNode = renderOverlaySurface({ splitState, dragState, contained, rect });
  const ghostNode = <DragGhostPill payload={dragState.payload} clientX={dragState.clientX} clientY={dragState.clientY} />;

  if (contained) {
    return (
      <>
        {overlayNode}
        {maybePortal(ghostNode, usePortal)}
      </>
    );
  }
  return (
    <>
      {maybePortal(overlayNode, usePortal)}
      {maybePortal(ghostNode, usePortal)}
    </>
  );
}
