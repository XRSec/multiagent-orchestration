/** Purpose: Track a primary pointer from a hold through slide selection and release.
 * Context: Hit testing and dispatch belong to the host, outside this state machine.
 * Usage: Create one HapticLongPress per trigger and cancel on disposal. */
export type HapticFeedback = 'impact' | 'tick';
type PressPoint = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;
type PressStart = PressPoint & Pick<PointerEvent, 'button' | 'isPrimary'>;
export interface HapticState {
  pressing: boolean;
  open: boolean;
  activeItemId: string | null;
}
interface HapticOptions {
  onChange: (state: HapticState) => void;
  resolveItem: (x: number, y: number) => string | null;
  onSelect: (id: string) => void;
  canOpen?: () => boolean;
  pressDelayMs?: number;
  slideThresholdPx?: number;
  onOpenAt?: (point: PressPoint) => void;
  feedback?: (kind: HapticFeedback) => void;
}

export function triggerHaptic(kind: HapticFeedback) {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    navigator.vibrate(kind === 'impact' ? 12 : 6);
  } catch {
    // Device policy can refuse vibration even when the API is present.
  }
}

export const idleHapticState: HapticState = { pressing: false, open: false, activeItemId: null };

export class HapticLongPress {
  private readonly options: HapticOptions;
  private readonly feedback: (kind: HapticFeedback) => void;
  private state = idleHapticState;
  private openTimer?: ReturnType<typeof setTimeout>;
  private feedbackTimer?: ReturnType<typeof setTimeout>;
  private stopTracking?: () => void;
  private start?: PressPoint;
  private latest?: PressPoint;
  private slideOrigin?: PressPoint;
  private suppressNextClick = false;

  constructor(options: HapticOptions) {
    this.options = options;
    this.feedback = options.feedback ?? triggerHaptic;
  }

  get pointerId() { return this.start?.pointerId; }
  get isOpen() { return this.state.open; }

  private update(next: HapticState) {
    this.state = next;
    this.options.onChange(next);
  }

  down(event: PressStart, stopTracking?: () => void) {
    this.cancel();
    if (!event.isPrimary || event.button !== 0) return;
    this.suppressNextClick = false;
    const { pointerId, clientX, clientY } = event;
    this.start = { pointerId, clientX, clientY };
    this.latest = this.start;
    this.stopTracking = stopTracking;
    const showPress = () => this.update({ ...idleHapticState, pressing: true });
    const delay = this.options.pressDelayMs ?? 0;
    this.openTimer = setTimeout(() => this.open(), 350);
    if (delay > 0) this.feedbackTimer = setTimeout(showPress, delay);
    else showPress();
  }

  open() {
    if (this.isOpen) return;
    if (this.options.canOpen?.() === false) return this.cancel();
    this.clearTimers();
    this.suppressNextClick = true;
    if (this.latest) {
      this.slideOrigin = this.latest;
      this.options.onOpenAt?.(this.latest);
    }
    this.update({ ...idleHapticState, open: true });
    this.feedback('impact');
  }

  move(event: PressPoint) {
    if (!this.start || this.start.pointerId !== event.pointerId) return;
    if (!this.isOpen) {
      const { clientX, clientY, pointerId } = event;
      if (Math.hypot(clientX - this.start.clientX, clientY - this.start.clientY) > 10) return this.cancel();
      this.latest = { clientX, clientY, pointerId };
      return;
    }
    if (this.slideOrigin) {
      const distance = Math.hypot(event.clientX - this.slideOrigin.clientX, event.clientY - this.slideOrigin.clientY);
      if (distance < (this.options.slideThresholdPx ?? 0)) return;
      this.slideOrigin = undefined;
    }
    const activeItemId = this.options.resolveItem(event.clientX, event.clientY);
    if (this.state.activeItemId === activeItemId) return;
    this.update({ ...this.state, activeItemId });
    if (activeItemId !== null) this.feedback('tick');
  }

  up(event: Pick<PressPoint, 'pointerId'>) {
    if (this.pointerId !== event.pointerId) return;
    if (!this.isOpen) return this.cancel();
    this.releasePointer();
    const { activeItemId } = this.state;
    if (activeItemId === null) return;
    try { this.options.onSelect(activeItemId); } finally { this.cancel(); }
  }

  detachPointer(pointerId: number) {
    if (this.pointerId !== pointerId) return;
    if (!this.isOpen) return this.cancel();
    this.releasePointer();
    if (this.state.activeItemId !== null) this.update({ ...this.state, activeItemId: null });
  }

  private clearTimers() {
    clearTimeout(this.openTimer);
    clearTimeout(this.feedbackTimer);
  }

  private releasePointer() {
    this.start = undefined;
    this.latest = undefined;
    this.slideOrigin = undefined;
    this.stopTracking?.();
    this.stopTracking = undefined;
  }

  cancel() {
    this.clearTimers();
    this.releasePointer();
    if (this.state !== idleHapticState) this.update(idleHapticState);
  }

  consumeClick() {
    const blocked = this.suppressNextClick;
    this.suppressNextClick = false;
    return blocked;
  }
}
