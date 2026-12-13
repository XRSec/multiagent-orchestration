/**
 * Purpose: Dual-layer Desktop/Browser/HTTP-fallback notification dispatcher for SSE notification envelopes.
 * Context: Routes backend-filtered NotificationRecord events to Tauri native, Web Notification API, or tab-title + toast fallback.
 * Exports/Usage: Export dispatchNotificationForStreamEnvelope, registerNotificationToastSink, and tab-title unread helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts, ./notificationPreferences.ts.
 */
import type { DaemonStreamEnvelope, NotificationKind, NotificationRecord } from '../types/index.ts';
import {
  isTauriDesktopRuntime,
  showNotchNotification,
  type DesktopDocumentLike,
} from './desktopBridge.ts';
import { readNotificationEnabled } from './notificationPreferences.ts';
import {
  playInAppNotificationSound,
  resolveNotificationSoundTone,
  type NotificationSoundTone,
  type NotificationSoundWindowLike,
} from './notificationSound.ts';

export type NotificationToastKind = 'info' | 'warning' | 'error';

export interface NotificationToastInput {
  readonly kind: NotificationToastKind;
  readonly title: string;
  readonly detail?: string;
}

export type NotificationToastSink = (input: NotificationToastInput) => void;

export interface BrowserNotificationLike {
  onclick: ((event?: unknown) => void) | null;
  close?: () => void;
}

export interface BrowserNotificationConstructorLike {
  new (title: string, options?: { body?: string; tag?: string }): BrowserNotificationLike;
  readonly permission: string;
  requestPermission?: () => Promise<string>;
}

export interface NotificationWindowLike extends NotificationSoundWindowLike {
  Notification?: BrowserNotificationConstructorLike | null;
  focus?: () => void;
  isSecureContext?: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
}

export interface NotificationDocumentLike extends DesktopDocumentLike {
  visibilityState?: string;
  title?: string;
  addEventListener?: (type: string, listener: () => void) => void;
}

export interface NotificationDispatchRuntime {
  win?: NotificationWindowLike | null;
  doc?: NotificationDocumentLike | null;
  enabled?: boolean;
  onToast?: NotificationToastSink | null;
  onPlaySound?: ((tone: NotificationSoundTone, notification: NotificationRecord) => void | Promise<void>) | null;
}

export interface NotificationDispatchContext {
  activeConversationId?: string | null;
  isSettingsOpen?: boolean;
  onNavigateConversation?: (conversationId: string, threadId?: string | null) => void;
}

interface TabUnreadState {
  count: number;
  baseTitle: string;
}

const UNREAD_PREFIX_RE = /^\(\d+\)\s+/;
const tabStateByDoc = new WeakMap<object, TabUnreadState>();
const boundDocs = new WeakSet<object>();
const boundWinsByDoc = new WeakMap<object, WeakSet<object>>();
let registeredToastSink: NotificationToastSink | null = null;

export function registerNotificationToastSink(sink: NotificationToastSink | null): () => void {
  registeredToastSink = sink;
  return () => {
    if (registeredToastSink === sink) registeredToastSink = null;
  };
}

function resolveWindow(runtime?: NotificationDispatchRuntime): NotificationWindowLike | undefined {
  if (runtime && 'win' in runtime) return runtime.win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as NotificationWindowLike)
    : undefined;
}

function resolveDocument(runtime?: NotificationDispatchRuntime): NotificationDocumentLike | undefined {
  if (runtime && 'doc' in runtime) return runtime.doc ?? undefined;
  return typeof globalThis.document === 'object' && globalThis.document !== null
    ? (globalThis.document as NotificationDocumentLike)
    : undefined;
}

function stripUnreadPrefix(title: string): string {
  return title.replace(UNREAD_PREFIX_RE, '');
}

export function incrementTabUnreadTitle(doc?: NotificationDocumentLike | null, previewTitle?: string): number {
  if (!doc) return 0;
  const existing = tabStateByDoc.get(doc);
  const rawBase = typeof doc.title === 'string' ? stripUnreadPrefix(doc.title).trim() : '';
  const baseTitle = existing?.baseTitle ?? (rawBase.length > 0 ? rawBase : previewTitle?.trim() || 'MBot');
  const nextCount = (existing?.count ?? 0) + 1;
  tabStateByDoc.set(doc, { count: nextCount, baseTitle });
  doc.title = `(${nextCount}) ${baseTitle}`;
  return nextCount;
}

export function clearTabUnreadTitle(doc?: NotificationDocumentLike | null): void {
  if (!doc) return;
  const existing = tabStateByDoc.get(doc);
  if (existing) {
    doc.title = existing.baseTitle;
    tabStateByDoc.delete(doc);
    return;
  }
  if (typeof doc.title === 'string') {
    const stripped = stripUnreadPrefix(doc.title);
    if (stripped !== doc.title) doc.title = stripped;
  }
}

export function bindTabUnreadTitleAutoClear(
  win?: NotificationWindowLike | null,
  doc?: NotificationDocumentLike | null,
): void {
  if (!doc) return;
  if (!boundDocs.has(doc)) {
    boundDocs.add(doc);
    doc.addEventListener?.('visibilitychange', () => {
      if (doc.visibilityState !== 'hidden' && !doc.hidden) clearTabUnreadTitle(doc);
    });
  }
  if (!win) return;
  let winSet = boundWinsByDoc.get(doc);
  if (!winSet) {
    winSet = new WeakSet<object>();
    boundWinsByDoc.set(doc, winSet);
  }
  if (!winSet.has(win)) {
    winSet.add(win);
    win.addEventListener?.('focus', () => clearTabUnreadTitle(doc));
  }
}

function computeIsWindowFocused(doc?: NotificationDocumentLike): boolean {
  if (!doc) return false;
  if (doc.visibilityState === 'hidden' || doc.hidden) return false;
  return typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
}

function mapNotificationToastKind(kind: NotificationKind): NotificationToastKind {
  if (kind === 'turn_error') return 'error';
  if (kind === 'permission_request') return 'warning';
  return 'info';
}

async function invokeDesktopNativeNotification(
  win: NotificationWindowLike | undefined,
  notification: NotificationRecord,
): Promise<boolean> {
  const invoke = win?.__TAURI__?.core?.invoke ?? win?.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return false;
  try {
    const delivered = await invoke('show_native_notification', { title: notification.title, body: notification.body });
    return delivered !== false;
  } catch {
    return false;
  }
}

function tryBrowserNativeNotification(
  win: NotificationWindowLike | undefined,
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
): boolean {
  if (!win || typeof win.Notification !== 'function' || win.Notification.permission !== 'granted') return false;
  try {
    const notice = new win.Notification(notification.title, {
      body: notification.body,
      tag: notification.id,
    });
    notice.onclick = () => {
      win.focus?.();
      notice.close?.();
      if (notification.conversationId) {
        context?.onNavigateConversation?.(notification.conversationId, notification.threadId ?? null);
      }
    };
    return true;
  } catch {
    return false;
  }
}

function dispatchHttpFallback(
  win: NotificationWindowLike | undefined,
  doc: NotificationDocumentLike | undefined,
  notification: NotificationRecord,
  isWindowFocused: boolean,
  runtime?: NotificationDispatchRuntime,
): boolean {
  if (doc) {
    bindTabUnreadTitleAutoClear(win, doc);
    incrementTabUnreadTitle(doc, notification.title);
  }
  const toastSink = runtime && 'onToast' in runtime ? runtime.onToast : registeredToastSink;
  if (toastSink && (isWindowFocused || notification.kind === 'system' || !doc)) {
    toastSink({
      kind: mapNotificationToastKind(notification.kind),
      title: notification.title,
      detail: notification.body,
    });
  }
  return true;
}

function shouldSuppressNotificationForActiveView(
  notification: NotificationRecord,
  isWindowFocused: boolean,
  context?: NotificationDispatchContext,
): boolean {
  if (!isWindowFocused || notification.kind === 'system') return false;
  if (!notification.conversationId || context?.isSettingsOpen) return false;
  return context?.activeConversationId === notification.conversationId;
}

export async function dispatchNotificationForStreamEnvelope(
  envelope: DaemonStreamEnvelope,
  context?: NotificationDispatchContext,
  runtime?: NotificationDispatchRuntime,
): Promise<boolean> {
  if (envelope.isReplay === true || envelope.payload.type !== 'notification') return false;
  if (!(runtime?.enabled ?? readNotificationEnabled())) return false;

  const win = resolveWindow(runtime);
  const doc = resolveDocument(runtime);
  const { notification } = envelope.payload;
  const isWindowFocused = computeIsWindowFocused(doc);
  if (shouldSuppressNotificationForActiveView(notification, isWindowFocused, context)) return false;

  if (isTauriDesktopRuntime(win)) {
    void showNotchNotification(
      {
        kind: notification.kind,
        title: notification.title,
        body: notification.body,
        conversationId: notification.conversationId ?? null,
        threadId: notification.threadId ?? null,
      },
      win,
    );
    const nativeDelivered = await invokeDesktopNativeNotification(win, notification);
    if (nativeDelivered) {
      return true;
    }
    if (runtime && 'onPlaySound' in runtime) {
      void runtime.onPlaySound?.(resolveNotificationSoundTone(notification.kind), notification);
    } else {
      void playInAppNotificationSound(notification.kind, { win });
    }
    return dispatchHttpFallback(win, doc, notification, true, runtime);
  }
  if (tryBrowserNativeNotification(win, notification, context)) {
    return true;
  }
  return dispatchHttpFallback(win, doc, notification, isWindowFocused, runtime);
}
