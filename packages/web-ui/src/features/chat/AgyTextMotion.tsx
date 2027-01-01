/**
 * Purpose: AGY GPU-composited shimmer (`AgyShimmerText`) and WAAPI word-diff / odometer digit roll (`AgyWordDiffText`) primitives.
 * Context: Provides flicker-free status label motion for live trajectories, thinking headers, and step progress counters while remaining SSR-safe.
 * Exports/Usage: Export AgyShimmerText, AgyWordDiffText, diffAnimatedTextSegments, and associated prop/segment types.
 * Prerequisites: React 19, ./agyMotion.css; erasableSyntaxOnly-compliant TypeScript.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import './agyMotion.css';

const DEFAULT_DURATION_MS = 320;
const DIGIT_DELAY_STEP_MS = 35;
const SOLID_FILL_STYLE: CSSProperties = { WebkitTextFillColor: 'currentColor' };
const ODOMETER_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

/** Props for {@link AgyShimmerText}. */
export interface AgyShimmerTextProps {
  readonly active?: boolean;
  readonly className?: string;
  readonly title?: string;
  readonly children: ReactNode;
}

/** Props for {@link AgyWordDiffText}. */
export interface AgyWordDiffTextProps {
  readonly text: string;
  readonly className?: string;
  readonly animate?: boolean;
  readonly durationMs?: number;
}

/** Motion style for a single diff slot (`up`/`down` odometer roll or `blur` cross-fade). */
export type AgyDiffMotionKind = 'up' | 'down' | 'blur';

/** Animated replacement unit emitted by {@link diffAnimatedTextSegments}. */
export interface AgyAnimatedTextSlot {
  readonly from: string;
  readonly to: string;
  readonly motion: AgyDiffMotionKind;
  readonly delayMs: number;
}

/** Segment produced by {@link diffAnimatedTextSegments}: unchanged text or an animated slot. */
export type AgyAnimatedTextSegment = string | AgyAnimatedTextSlot;

interface WordDiffRenderState {
  readonly segments: readonly AgyAnimatedTextSegment[];
  readonly solidFill: boolean;
}

interface SlotElementEntry {
  readonly slotEl: HTMLElement;
  readonly outEl: HTMLElement;
  readonly inEl: HTMLElement;
  readonly slot: AgyAnimatedTextSlot;
  readonly fromWidth: number;
  readonly toWidth: number;
}

function joinClassNames(base: string, extra?: string): string {
  const trimmed = extra?.trim();
  return trimmed ? `${base} ${trimmed}` : base;
}

function tokenizeWhitespace(text: string): string[] {
  return text.split(/(\s+)/).filter((part) => part.length > 0);
}

function isolateCommonAffixes(prev: string, next: string) {
  const prevTokens = tokenizeWhitespace(prev);
  const nextTokens = tokenizeWhitespace(next);
  let prefixCount = 0;
  while (prefixCount < prevTokens.length && prefixCount < nextTokens.length && prevTokens[prefixCount] === nextTokens[prefixCount]) {
    prefixCount += 1;
  }
  let suffixCount = 0;
  while (
    suffixCount < prevTokens.length - prefixCount &&
    suffixCount < nextTokens.length - prefixCount &&
    prevTokens[prevTokens.length - 1 - suffixCount] === nextTokens[nextTokens.length - 1 - suffixCount]
  ) {
    suffixCount += 1;
  }
  return {
    prefix: prevTokens.slice(0, prefixCount).join(''),
    from: prevTokens.slice(prefixCount, prevTokens.length - suffixCount).join(''),
    to: nextTokens.slice(prefixCount, nextTokens.length - suffixCount).join(''),
    suffix: nextTokens.slice(nextTokens.length - suffixCount).join(''),
  };
}

function pushDigitDiffs(
  out: AgyAnimatedTextSegment[],
  prevDigits: string,
  nextDigits: string,
  motion: 'up' | 'down',
): void {
  const width = Math.max(prevDigits.length, nextDigits.length);
  const paddedPrev = prevDigits.padStart(width, ' ');
  const paddedNext = nextDigits.padStart(width, ' ');
  for (let col = 0; col < width; col += 1) {
    const fromChar = paddedPrev[col].trim();
    const toChar = paddedNext[col].trim();
    if (fromChar === toChar) {
      if (toChar) out.push(toChar);
    } else {
      out.push({ from: fromChar, to: toChar, motion, delayMs: (width - 1 - col) * DIGIT_DELAY_STEP_MS });
    }
  }
}

function diffNumericSegment(fromToken: string, toToken: string): AgyAnimatedTextSegment[] | null {
  const prevParts = fromToken.split(/(\d+)/);
  const nextParts = toToken.split(/(\d+)/);
  if (prevParts.length !== nextParts.length || prevParts.length < 3) return null;
  if (prevParts.some((part, idx) => idx % 2 === 0 && part !== nextParts[idx])) return null;
  const diffIdx = prevParts.findIndex((part, idx) => idx % 2 === 1 && part !== nextParts[idx]);
  if (diffIdx === -1) return null;
  const motion: 'up' | 'down' = Number(nextParts[diffIdx]) > Number(prevParts[diffIdx]) ? 'down' : 'up';
  const out: AgyAnimatedTextSegment[] = [];
  for (let idx = 0; idx < prevParts.length; idx += 1) {
    if (idx % 2 === 0 || prevParts[idx] === nextParts[idx]) {
      if (prevParts[idx]) out.push(prevParts[idx]);
    } else {
      pushDigitDiffs(out, prevParts[idx], nextParts[idx], motion);
    }
  }
  return out;
}

function appendBlurSlot(out: AgyAnimatedTextSegment[], from: string, to: string): void {
  const last = out[out.length - 1];
  const prev = out[out.length - 2];
  if (typeof last === 'object' && last.motion === 'blur') {
    out[out.length - 1] = { from: last.from + from, to: last.to + to, motion: 'blur', delayMs: 0 };
    return;
  }
  if (typeof last === 'string' && !last.trim() && typeof prev === 'object' && prev.motion === 'blur') {
    out.pop();
    out[out.length - 1] = { from: prev.from + last + from, to: prev.to + last + to, motion: 'blur', delayMs: 0 };
    return;
  }
  out.push({ from, to, motion: 'blur', delayMs: 0 });
}

function diffMiddleTokens(fromText: string, toText: string): AgyAnimatedTextSegment[] {
  const prevTokens = tokenizeWhitespace(fromText);
  const nextTokens = tokenizeWhitespace(toText);
  if (prevTokens.length !== nextTokens.length) return [{ from: fromText, to: toText, motion: 'blur', delayMs: 0 }];
  const out: AgyAnimatedTextSegment[] = [];
  for (let idx = 0; idx < prevTokens.length; idx += 1) {
    if (prevTokens[idx] === nextTokens[idx]) {
      out.push(prevTokens[idx]);
      continue;
    }
    const numeric = diffNumericSegment(prevTokens[idx], nextTokens[idx]);
    if (numeric) out.push(...numeric);
    else appendBlurSlot(out, prevTokens[idx], nextTokens[idx]);
  }
  return out;
}

function mergeSegments(raw: readonly AgyAnimatedTextSegment[]): AgyAnimatedTextSegment[] {
  const merged: AgyAnimatedTextSegment[] = [];
  for (const item of raw) {
    if (item === '') continue;
    const prev = merged[merged.length - 1];
    if (typeof item === 'string' && typeof prev === 'string') {
      merged[merged.length - 1] = prev + item;
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Splits `prev -> next` into unchanged text segments, per-digit odometer roll slots,
 * and cross-fade blur replacement slots while preserving whitespace.
 */
export function diffAnimatedTextSegments(prev: string, next: string): AgyAnimatedTextSegment[] {
  if (prev === next) return prev ? [prev] : [];
  const { prefix, from, to, suffix } = isolateCommonAffixes(prev, next);
  return mergeSegments([prefix, ...diffMiddleTokens(from, to), suffix]);
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function needsSolidFillOverride(el: HTMLElement): boolean {
  if (typeof getComputedStyle !== 'function') return false;
  const style = getComputedStyle(el);
  const fill = style.getPropertyValue('-webkit-text-fill-color');
  const isTransparentFill = fill === 'transparent' || /^rgba\(.*,\s*0\)$/.test(fill);
  const hasTextClip =
    style.getPropertyValue('background-clip') === 'text' ||
    style.getPropertyValue('-webkit-background-clip') === 'text';
  return isTransparentFill && !hasTextClip;
}

function collectSlotEntries(root: HTMLElement, segments: readonly AgyAnimatedTextSegment[]): SlotElementEntry[] {
  const slots = segments.filter((seg): seg is AgyAnimatedTextSlot => typeof seg !== 'string');
  const slotElements = Array.from(root.children).filter((child): child is HTMLElement => child.hasAttribute('data-slot'));
  const entries: SlotElementEntry[] = [];
  for (let idx = 0; idx < slotElements.length; idx += 1) {
    const slotEl = slotElements[idx];
    const outEl = slotEl.querySelector<HTMLElement>('[data-slot-out]');
    const inEl = slotEl.querySelector<HTMLElement>('[data-slot-in]');
    const slot = slots[idx];
    if (outEl && inEl && slot) {
      entries.push({ slotEl, outEl, inEl, slot, fromWidth: outEl.offsetWidth, toWidth: inEl.offsetWidth });
    }
  }
  return entries;
}

function buildSlotKeyframes(motion: AgyDiffMotionKind): { readonly out: Keyframe[]; readonly in: Keyframe[] } {
  if (motion === 'blur') {
    return {
      out: [{ opacity: 1, filter: 'blur(0px)' }, { opacity: 0, filter: 'blur(4px)' }],
      in: [{ opacity: 0, filter: 'blur(4px)' }, { opacity: 1, filter: 'blur(0px)' }],
    };
  }
  const dir = motion === 'down' ? 1 : -1;
  return {
    out: [
      { opacity: 1, transform: 'translateY(0)', filter: 'blur(0px)' },
      { opacity: 0, transform: `translateY(${dir * 100}%)`, filter: 'blur(1.5px)' },
    ],
    in: [
      { opacity: 0, transform: `translateY(${-dir * 100}%)`, filter: 'blur(1.5px)' },
      { opacity: 1, transform: 'translateY(0)', filter: 'blur(0px)' },
    ],
  };
}

function animateSlotEntry(entry: SlotElementEntry, durationMs: number): Animation[] {
  const timing: KeyframeAnimationOptions = {
    duration: durationMs,
    delay: entry.slot.delayMs,
    easing: ODOMETER_EASING,
    fill: 'both',
  };
  const frames = buildSlotKeyframes(entry.slot.motion);
  const animations: Animation[] = [];
  if (entry.fromWidth !== entry.toWidth) {
    animations.push(entry.slotEl.animate([{ width: `${entry.fromWidth}px` }, { width: `${entry.toWidth}px` }], timing));
  }
  animations.push(entry.outEl.animate(frames.out, timing), entry.inEl.animate(frames.in, timing));
  return animations;
}

function renderDiffSegments(segments: readonly AgyAnimatedTextSegment[], solidFill: boolean): ReactNode {
  const fillStyle = solidFill ? SOLID_FILL_STYLE : undefined;
  return segments.map((seg, idx) => {
    if (typeof seg === 'string') return seg;
    const slotClass = seg.motion === 'blur' ? 'agy-word-diff__slot' : 'agy-word-diff__slot agy-word-diff__slot--odometer';
    return (
      <span key={idx} data-slot="" className={slotClass}>
        <span data-slot-in="" className="agy-word-diff__in" style={fillStyle}>
          {seg.to}
        </span>
        <span data-slot-out={seg.from} aria-hidden="true" className="agy-word-diff__out" style={fillStyle} />
      </span>
    );
  });
}

/**
 * AGY GPU-composited dual-layer transform shimmer wrapper replacing `background-clip: text`.
 * When `active` is false, renders a plain `<span>` preserving `className`, `title`, and `children`.
 */
export function AgyShimmerText({ active = true, className, title, children }: AgyShimmerTextProps) {
  if (!active) {
    return (
      <span className={className || undefined} title={title}>
        {children}
      </span>
    );
  }
  return (
    <span className={joinClassNames('agy-shimmer-text', className)} title={title}>
      <span className="agy-shimmer-text__mask">
        <span className="agy-shimmer-text__track">
          <span className="agy-shimmer-text__content">{children}</span>
        </span>
      </span>
    </span>
  );
}

function startWordDiffPlayback(
  root: HTMLElement,
  segments: readonly AgyAnimatedTextSegment[],
  durationMs: number,
  onSettled: () => void,
): (() => void) | undefined {
  if (typeof root.animate !== 'function') {
    onSettled();
    return undefined;
  }
  const entries = collectSlotEntries(root, segments);
  if (entries.length === 0 || entries.every((e) => e.fromWidth === 0 && e.toWidth === 0)) {
    onSettled();
    return undefined;
  }
  const animations = entries.flatMap((entry) => animateSlotEntry(entry, durationMs));
  let cancelled = false;
  void Promise.all(animations.map((anim) => anim.finished ?? Promise.resolve())).then(
    () => { if (!cancelled) onSettled(); },
    () => undefined,
  );
  return () => {
    cancelled = true;
    for (const anim of animations) anim.cancel();
  };
}

function useWordDiffState(
  text: string,
  animate: boolean,
  durationMs: number,
): { readonly rootRef: { current: HTMLSpanElement | null }; readonly diffState: WordDiffRenderState | null } {
  const [diffState, setDiffState] = useState<WordDiffRenderState | null>(null);
  const prevTextRef = useRef<string>(text);
  const rootRef = useRef<HTMLSpanElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    const prevText = prevTextRef.current;
    prevTextRef.current = text;
    if (!animate) {
      setDiffState(null);
      return;
    }
    if (prevText === text) return;
    const el = rootRef.current;
    if (!el || el.closest('.no-animations') || prefersReducedMotion()) {
      setDiffState(null);
      return;
    }
    const segments = diffAnimatedTextSegments(prevText, text);
    setDiffState(segments.some((seg) => typeof seg !== 'string') ? { segments, solidFill: needsSolidFillOverride(el) } : null);
  }, [text, animate]);

  useIsomorphicLayoutEffect(() => {
    if (!diffState || !rootRef.current) return undefined;
    return startWordDiffPlayback(rootRef.current, diffState.segments, durationMs, () => setDiffState(null));
  }, [diffState, durationMs]);

  return { rootRef, diffState };
}

/**
 * Smoothly transitions live text updates via word blur cross-fade and per-digit odometer rolls.
 * SSR-safe: reads `getComputedStyle` and invokes WAAPI `Element.animate` strictly inside layout effects.
 */
export function AgyWordDiffText({
  text,
  className,
  animate = true,
  durationMs = DEFAULT_DURATION_MS,
}: AgyWordDiffTextProps) {
  const safeDurationMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : DEFAULT_DURATION_MS;
  const { rootRef, diffState } = useWordDiffState(text, animate, safeDurationMs);

  return (
    <span ref={rootRef} className={joinClassNames('agy-word-diff', className)}>
      {diffState ? renderDiffSegments(diffState.segments, diffState.solidFill) : text}
    </span>
  );
}
