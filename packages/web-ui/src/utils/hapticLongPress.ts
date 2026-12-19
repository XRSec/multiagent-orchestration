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
  private timer?: ReturnType<typeof setTimeout>;
  private start?: PressPoint;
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

  down(event: PressStart) {
    this.cancel();
    if (!event.isPrimary || event.button !== 0) return;
    this.suppressNextClick = false;
    const { pointerId, clientX, clientY } = event;
    this.start = { pointerId, clientX, clientY };
    this.update({ ...idleHapticState, pressing: true });
    this.timer = setTimeout(() => this.open(), 350);
  }

  open() {
    if (this.isOpen) return;
    if (this.options.canOpen?.() === false) return this.cancel();
    clearTimeout(this.timer);
    this.suppressNextClick = true;
    this.update({ ...idleHapticState, open: true });
    this.feedback('impact');
  }

  move(event: PressPoint) {
    if (!this.start || this.start.pointerId !== event.pointerId) return;
    if (this.state.pressing) {
      if (Math.hypot(event.clientX - this.start.clientX, event.clientY - this.start.clientY) > 10) this.cancel();
      return;
    }
    const activeItemId = this.options.resolveItem(event.clientX, event.clientY);
    if (this.state.activeItemId === activeItemId) return;
    this.update({ ...this.state, activeItemId });
    if (activeItemId !== null) this.feedback('tick');
  }

  up(event: Pick<PressPoint, 'pointerId'>) {
    if (this.pointerId !== event.pointerId) return;
    this.start = undefined;
    if (this.state.pressing) return this.cancel();
    const { activeItemId } = this.state;
    if (activeItemId === null) return;
    try { this.options.onSelect(activeItemId); } finally { this.cancel(); }
  }

  cancel() {
    clearTimeout(this.timer);
    this.start = undefined;
    if (this.state !== idleHapticState) this.update(idleHapticState);
  }

  consumeClick() {
    const blocked = this.suppressNextClick;
    this.suppressNextClick = false;
    return blocked;
  }
}
