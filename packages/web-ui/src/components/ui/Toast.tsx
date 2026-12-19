/**
 * Purpose: Cindy-aligned pure-Web Toast component and lightweight external toastStore.
 * Context: Provides non-blocking status feedback (info/success/warning/error) with hover/focus pause and auto-dismiss.
 * Exports/Usage: Export Toast, toastStore, showToast, dismissToast, subscribeToastStore, getToastSnapshot, and types.
 * Prerequisites: React 19, lucide-react, and ./toast.css.
 */
import { CircleCheck, CircleX, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { useRef, type FocusEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface ShowToastInput {
  readonly kind: ToastKind;
  readonly title: string;
  readonly detail?: string;
  readonly durationMs?: number;
  readonly action?: ToastAction;
  readonly onActivate?: () => void;
  readonly activateLabel?: string;
}

export interface ToastItem {
  readonly id: string;
  readonly kind: ToastKind;
  readonly title: string;
  readonly detail?: string;
  readonly durationMs: number;
  readonly exiting: boolean;
  readonly createdAt: number;
  readonly action?: ToastAction;
  readonly onActivate?: () => void;
  readonly activateLabel?: string;
}

interface ToastTimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
  paused: boolean;
}

const DEFAULT_DURATION_MS: Record<ToastKind, number> = {
  info: 3200,
  success: 3200,
  warning: 4500,
  error: 6000,
};

const EXIT_ANIMATION_MS = 260;
const MAX_VISIBLE_TOASTS = 5;

let toastSeq = 0;
let toastItems: ToastItem[] = [];
const listeners = new Set<() => void>();
const timers = new Map<string, ToastTimerEntry>();
const activatedIds = new Set<string>();

function emitToasts(): void {
  for (const listener of listeners) listener();
}

function clearToastTimer(id: string): void {
  const entry = timers.get(id);
  if (entry?.timerId !== null && entry?.timerId !== undefined) {
    clearTimeout(entry.timerId);
    entry.timerId = null;
  }
}

function scheduleAutoDismiss(id: string, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return;
  clearToastTimer(id);
  const entry: ToastTimerEntry = {
    timerId: setTimeout(() => dismissToast(id), durationMs),
    remainingMs: durationMs,
    startedAt: Date.now(),
    paused: false,
  };
  timers.set(id, entry);
}

export function dismissToast(id: string): void {
  const target = toastItems.find((item) => item.id === id);
  if (!target || target.exiting) return;
  clearToastTimer(id);
  timers.delete(id);
  toastItems = toastItems.map((item) => (item.id === id ? { ...item, exiting: true } : item));
  emitToasts();
  setTimeout(() => {
    activatedIds.delete(id);
    toastItems = toastItems.filter((item) => item.id !== id);
    emitToasts();
  }, EXIT_ANIMATION_MS);
}

export function activateToast(id: string): boolean {
  const target = toastItems.find((item) => item.id === id);
  if (!target || target.exiting || !target.onActivate || activatedIds.has(id)) return false;
  activatedIds.add(id);
  try {
    target.onActivate();
  } finally {
    dismissToast(id);
  }
  return true;
}

function invokeToastAction(id: string): void {
  const target = toastItems.find((item) => item.id === id);
  if (!target || target.exiting || !target.action || activatedIds.has(id)) return;
  activatedIds.add(id);
  try {
    target.action.onClick();
  } finally {
    dismissToast(id);
  }
}

export function pauseToastAutoDismiss(id: string): void {
  const entry = timers.get(id);
  if (!entry || entry.paused) return;
  clearToastTimer(id);
  const elapsed = Date.now() - entry.startedAt;
  entry.remainingMs = Math.max(200, entry.remainingMs - elapsed);
  entry.paused = true;
}

export function resumeToastAutoDismiss(id: string): void {
  const entry = timers.get(id);
  if (!entry || !entry.paused) return;
  entry.paused = false;
  entry.startedAt = Date.now();
  entry.timerId = setTimeout(() => dismissToast(id), entry.remainingMs);
}

export function showToast(input: ShowToastInput): string {
  const id = `toast-${++toastSeq}-${Date.now().toString(36)}`;
  const durationMs = input.durationMs ?? DEFAULT_DURATION_MS[input.kind];
  const nextItem: ToastItem = {
    id,
    kind: input.kind,
    title: input.title,
    detail: input.detail,
    durationMs,
    exiting: false,
    createdAt: Date.now(),
    action: input.action,
    onActivate: input.onActivate,
    activateLabel: input.activateLabel,
  };
  const active = toastItems.filter((item) => !item.exiting);
  if (active.length >= MAX_VISIBLE_TOASTS && active[0]) {
    dismissToast(active[0].id);
  }
  toastItems = [...toastItems, nextItem];
  emitToasts();
  scheduleAutoDismiss(id, durationMs);
  return id;
}

export function clearAllToasts(): void {
  for (const id of timers.keys()) clearToastTimer(id);
  timers.clear();
  activatedIds.clear();
  if (toastItems.length === 0) return;
  toastItems = [];
  emitToasts();
}

export function getToastSnapshot(): readonly ToastItem[] {
  return toastItems;
}

export function subscribeToastStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const toastStore = {
  showToast,
  activateToast,
  dismissToast,
  pauseToastAutoDismiss,
  resumeToastAutoDismiss,
  clearAllToasts,
  getSnapshot: getToastSnapshot,
  subscribe: subscribeToastStore,
} as const;

interface KindMeta {
  readonly icon: LucideIcon;
  readonly role: 'status' | 'alert';
  readonly ariaLive: 'polite' | 'assertive';
}

const KIND_META: Record<ToastKind, KindMeta> = {
  info: { icon: Info, role: 'status', ariaLive: 'polite' },
  success: { icon: CircleCheck, role: 'status', ariaLive: 'polite' },
  warning: { icon: TriangleAlert, role: 'status', ariaLive: 'polite' },
  error: { icon: CircleX, role: 'alert', ariaLive: 'assertive' },
};

export interface ToastProps {
  readonly item: ToastItem;
}

function useToastHoverFocus(id: string) {
  const hovering = useRef(false);
  const focused = useRef(false);
  const resumeIfIdle = (): void => {
    if (!hovering.current && !focused.current) resumeToastAutoDismiss(id);
  };
  return {
    onMouseEnter: () => {
      hovering.current = true;
      pauseToastAutoDismiss(id);
    },
    onMouseLeave: () => {
      hovering.current = false;
      resumeIfIdle();
    },
    onFocusCapture: () => {
      focused.current = true;
      pauseToastAutoDismiss(id);
    },
    onBlurCapture: (event: FocusEvent<HTMLDivElement>) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      focused.current = false;
      resumeIfIdle();
    },
  };
}

function ToastContentBody({ item, Icon }: { item: ToastItem; Icon: LucideIcon }) {
  return (
    <>
      <span className={`mbot-toast__icon mbot-toast__icon--${item.kind}`} aria-hidden="true">
        <Icon size={16} strokeWidth={2} />
      </span>
      <div className="mbot-toast__body">
        <span className="mbot-toast__title">{item.title}</span>
        {item.detail ? <span className="mbot-toast__detail">{item.detail}</span> : null}
      </div>
    </>
  );
}

function ToastContentSlot({ item, Icon, isActivatable }: { item: ToastItem; Icon: LucideIcon; isActivatable: boolean }) {
  if (!isActivatable) {
    return (
      <div className="mbot-toast__content mbot-toast__content--static">
        <ToastContentBody item={item} Icon={Icon} />
      </div>
    );
  }
  return (
    <button
      type="button"
      className="mbot-toast__content"
      data-testid="toast-activate-btn"
      aria-label={item.activateLabel}
      disabled={item.exiting}
      onClick={() => activateToast(item.id)}
    >
      <ToastContentBody item={item} Icon={Icon} />
    </button>
  );
}

export function Toast({ item }: ToastProps) {
  const { t } = useTranslation('common');
  const meta = KIND_META[item.kind];
  const Icon = meta.icon;
  const hoverFocusProps = useToastHoverFocus(item.id);
  const isActivatable = typeof item.onActivate === 'function';
  const className = item.detail ? 'mbot-toast mbot-toast--multiline' : 'mbot-toast';

  return (
    <div
      role={meta.role}
      aria-live={meta.ariaLive}
      data-testid={`toast-${item.kind}`}
      data-toast-activatable={isActivatable ? 'true' : undefined}
      className={className}
      {...hoverFocusProps}
    >
      <ToastContentSlot item={item} Icon={Icon} isActivatable={isActivatable} />
      {item.action ? (
        <button type="button" className="mbot-toast__action" disabled={item.exiting} onClick={() => invokeToastAction(item.id)}>
          {item.action.label}
        </button>
      ) : null}
      <button type="button" className="mbot-toast__close" disabled={item.exiting} aria-label={t('toast.closeNotification')} onClick={() => dismissToast(item.id)}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
