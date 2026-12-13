/**
 * Purpose: Lightweight CJK IME pre-commit composition preview overlay anchored at the active xterm cursor (T3Code #54210).
 * Context: Listens to compositionstart/update/end on xterm's helper textarea and positions a solid-surface preview at cursorX/cursorY.
 * Exports/Usage: Export pure geometry/controller helpers and TerminalImePreview component from './TerminalImePreview.tsx'.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true), ./xtermPool.ts.
 */
import { useEffect, useState } from 'react';
import type { XtermTerminalLike } from './xtermPool.ts';

export interface ImeCompositionState {
  readonly active: boolean;
  readonly text: string;
}

export interface ImeCursorPositionParams {
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly offsetLeft?: number;
  readonly offsetTop?: number;
  readonly containerWidth?: number;
  readonly containerHeight?: number;
}

export interface ImeTerminalGeometryLike {
  readonly cols: number;
  readonly rows: number;
  readonly textarea?: HTMLTextAreaElement | null;
  readonly element?: HTMLElement | null;
  readonly buffer?: { readonly active: { readonly cursorX?: number; readonly cursorY?: number } };
  readonly _core?: {
    readonly _renderService?: {
      readonly dimensions?: { readonly css?: { readonly cell?: { readonly width?: number; readonly height?: number } } };
    };
  };
}

export interface EventTargetLike {
  addEventListener(type: string, listener: (ev: { data?: string }) => void): void;
  removeEventListener(type: string, listener: (ev: { data?: string }) => void): void;
}

function positiveOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && val > 0 ? val : fallback;
}

export function resolveTerminalCellDimensions(
  terminal: ImeTerminalGeometryLike | null | undefined,
  container?: { readonly clientWidth: number; readonly clientHeight: number } | null,
): { cellWidth: number; cellHeight: number } {
  const cssCell = terminal?._core?._renderService?.dimensions?.css?.cell;
  const cw = positiveOr(cssCell?.width, 0);
  const ch = positiveOr(cssCell?.height, 0);
  if (cw > 0 && ch > 0) return { cellWidth: cw, cellHeight: ch };
  const cols = Math.max(1, terminal?.cols ?? 80);
  const rows = Math.max(1, terminal?.rows ?? 24);
  const w = positiveOr(terminal?.element?.clientWidth, positiveOr(container?.clientWidth, cols * 8));
  const h = positiveOr(terminal?.element?.clientHeight, positiveOr(container?.clientHeight, rows * 17));
  return { cellWidth: w / cols, cellHeight: h / rows };
}

export function computeImeCursorPosition(params: ImeCursorPositionParams): { left: number; top: number } {
  const rawLeft = Math.max(0, params.cursorX) * Math.max(1, params.cellWidth) + (params.offsetLeft ?? 0);
  const rawTop = Math.max(0, params.cursorY) * Math.max(1, params.cellHeight) + (params.offsetTop ?? 0);
  const maxLeft = params.containerWidth && params.containerWidth > 24 ? params.containerWidth - 24 : rawLeft;
  const maxTop = params.containerHeight && params.containerHeight > 22 ? params.containerHeight - 22 : rawTop;
  return {
    left: Math.round(Math.min(rawLeft, maxLeft)),
    top: Math.round(Math.min(rawTop, maxTop)),
  };
}

export function createImeCompositionController(
  target: EventTargetLike,
  onChange: (state: ImeCompositionState) => void,
): () => void {
  const onStart = (ev: { data?: string }): void => onChange({ active: true, text: ev.data ?? '' });
  const onUpdate = (ev: { data?: string }): void => onChange({ active: true, text: ev.data ?? '' });
  const onEnd = (): void => onChange({ active: false, text: '' });
  target.addEventListener('compositionstart', onStart);
  target.addEventListener('compositionupdate', onUpdate);
  target.addEventListener('compositionend', onEnd);
  return () => {
    target.removeEventListener('compositionstart', onStart);
    target.removeEventListener('compositionupdate', onUpdate);
    target.removeEventListener('compositionend', onEnd);
  };
}

function resolveHelperTextarea(terminal: ImeTerminalGeometryLike | null, container: HTMLElement | null): EventTargetLike | null {
  if (terminal?.textarea) return terminal.textarea as unknown as EventTargetLike;
  const el = terminal?.element ?? container;
  if (!el || typeof el.querySelector !== 'function') return null;
  return el.querySelector('.xterm-helper-textarea') as unknown as EventTargetLike | null;
}

export function TerminalImePreview({
  terminal,
  container,
  active,
}: {
  terminal: XtermTerminalLike | null;
  container: HTMLElement | null;
  active: boolean;
}) {
  const [comp, setComp] = useState<ImeCompositionState>({ active: false, text: '' });

  useEffect(() => {
    if (!active) { setComp({ active: false, text: '' }); return; }
    const target = resolveHelperTextarea(terminal as ImeTerminalGeometryLike | null, container);
    if (!target) return;
    return createImeCompositionController(target, setComp);
  }, [active, terminal, container]);

  if (!active || !comp.active || !comp.text) return null;
  const geom = terminal as ImeTerminalGeometryLike | null;
  const { cellWidth, cellHeight } = resolveTerminalCellDimensions(geom, container);
  const pos = computeImeCursorPosition({
    cursorX: geom?.buffer?.active?.cursorX ?? 0,
    cursorY: geom?.buffer?.active?.cursorY ?? 0,
    cellWidth,
    cellHeight,
    offsetLeft: 0,
    offsetTop: 0,
    containerWidth: container?.clientWidth,
    containerHeight: container?.clientHeight,
  });

  return (
    <div
      className="mbot-term-ime-preview"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      aria-live="polite"
      data-testid="terminal-ime-preview"
    >
      {comp.text}
    </div>
  );
}
