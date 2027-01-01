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
import { serverProfilesStore } from '../store/serverProfilesStore.ts';
import { getSplitVisibleConversationIds } from '../store/splitPaneModel.ts';
import { resolveNotificationNavigationTarget } from './notificationNavigation.ts';

export type NotificationToastKind = 'info' | 'warning' | 'error';

export interface NotificationToastInput {
  readonly kind: NotificationToastKind;
  readonly title: string;
  readonly detail?: string;
  readonly onActivate?: () => void;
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
  location?: { readonly origin?: string; protocol?: string; hostname?: string } | null;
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
  activeThreadId?: string | null;
  isSettingsOpen?: boolean;
  profileId?: string | null;
  onNavigateConversation?: (conversationId: string, threadId?: string | null) => void;
  onActivateNotification?: (notification: NotificationRecord) => void | Promise<unknown>;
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

const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9._-]+$/;
const NATIVE_CTRL_RE = /[\u0000-\u001f\u007f]/;
const MAX_NATIVE_ID_LEN = 128;

function sanitizeNativeId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || NATIVE_CTRL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NATIVE_ID_LEN) return null;
  if (trimmed.startsWith('.') || trimmed.includes('..') || !SAFE_NATIVE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeOptionalNativeId(
  raw: string | null | undefined,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (!raw) return { ok: true, value: null };
  const clean = sanitizeNativeId(raw);
  return clean ? { ok: true, value: clean } : { ok: false };
}

function buildNativeNotificationTarget(
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
  currentOrigin?: string | null,
): Record<string, string | null> | null {
  const resolved = resolveNotificationNavigationTarget(notification, currentOrigin);
  if (!resolved) return null;
  const profileId = sanitizeNativeId(context?.profileId ?? serverProfilesStore.getState().activeServerId);
  const notificationId = sanitizeNativeId(notification.id);
  const conversationId = sanitizeNativeId(resolved.convId);
  const thread = normalizeOptionalNativeId(resolved.threadId);
  const message = normalizeOptionalNativeId(resolved.msgId);
  if (!profileId || !notificationId || !conversationId || !thread.ok || !message.ok) return null;
  return { profileId, notificationId, conversationId, threadId: thread.value, messageId: message.value };
}

async function invokeDesktopNativeNotification(
  win: NotificationWindowLike | undefined,
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
): Promise<boolean> {
  const invoke = win?.__TAURI__?.core?.invoke ?? win?.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return false;
  const target = buildNativeNotificationTarget(notification, context, win?.location?.origin);
  try {
    const args = target ? { title: notification.title, body: notification.body, target } : { title: notification.title, body: notification.body };
    const delivered = await invoke('show_native_notification', args);
    return delivered !== false;
  } catch {
    return false;
  }
}

export function emitNotificationToast(
  input: NotificationToastInput,
  runtime?: NotificationDispatchRuntime,
): boolean {
  const toastSink = runtime && 'onToast' in runtime ? runtime.onToast : registeredToastSink;
  if (!toastSink) return false;
  toastSink(input);
  return true;
}

function canActivateFromContext(
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
): boolean {
  const hasTarget = Boolean(notification.conversationId?.trim() || notification.deepLink?.trim());
  if (!hasTarget) return false;
  if (context?.onActivateNotification) return true;
  return Boolean(notification.conversationId?.trim() && context?.onNavigateConversation);
}

function activateNotificationFromContext(
  win: NotificationWindowLike | undefined,
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
): void {
  if (context?.onActivateNotification) {
    void context.onActivateNotification(notification);
    return;
  }
  win?.focus?.();
  if (notification.conversationId) {
    context?.onNavigateConversation?.(notification.conversationId, notification.threadId ?? null);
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
    let activated = false;
    notice.onclick = () => {
      if (activated) return;
      activated = true;
      notice.close?.();
      activateNotificationFromContext(win, notification, context);
    };
    return true;
  } catch {
    return false;
  }
}

function buildFallbackToastInput(
  win: NotificationWindowLike | undefined,
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
): NotificationToastInput {
  const base: NotificationToastInput = {
    kind: mapNotificationToastKind(notification.kind),
    title: notification.title,
    detail: notification.body,
  };
  if (!canActivateFromContext(notification, context)) return base;
  return {
    ...base,
    onActivate: () => {
      activateNotificationFromContext(win, notification, context);
    },
  };
}

function dispatchHttpFallback(
  win: NotificationWindowLike | undefined,
  doc: NotificationDocumentLike | undefined,
  notification: NotificationRecord,
  isWindowFocused: boolean,
  runtime?: NotificationDispatchRuntime,
  context?: NotificationDispatchContext,
): boolean {
  if (doc) {
    bindTabUnreadTitleAutoClear(win, doc);
    incrementTabUnreadTitle(doc, notification.title);
  }
  if (isWindowFocused || notification.kind === 'system' || !doc) {
    emitNotificationToast(buildFallbackToastInput(win, notification, context), runtime);
  }
  return true;
}

function isTargetVisibleInForeground(
  targetConvId: string,
  targetThreadId: string | null,
  context?: NotificationDispatchContext,
): boolean {
  if (context?.activeConversationId === targetConvId) {
    return (context.activeThreadId?.trim() || null) === targetThreadId;
  }
  return targetThreadId === null && getSplitVisibleConversationIds(context?.activeConversationId).includes(targetConvId);
}

function shouldSuppressNotificationForActiveView(
  notification: NotificationRecord,
  isWindowFocused: boolean,
  context?: NotificationDispatchContext,
  currentOrigin?: string | null,
): boolean {
  if (!isWindowFocused || notification.kind === 'system' || context?.isSettingsOpen) return false;
  const resolved = resolveNotificationNavigationTarget(notification, currentOrigin);
  const targetConvId = resolved?.convId ?? notification.conversationId?.trim();
  if (!targetConvId) return false;
  const targetThreadId = resolved ? resolved.threadId : (notification.threadId?.trim() || null);
  return isTargetVisibleInForeground(targetConvId, targetThreadId, context);
}

async function dispatchTauriDesktopNotification(
  win: NotificationWindowLike | undefined,
  doc: NotificationDocumentLike | undefined,
  notification: NotificationRecord,
  context?: NotificationDispatchContext,
  runtime?: NotificationDispatchRuntime,
): Promise<boolean> {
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
  if (await invokeDesktopNativeNotification(win, notification, context)) return true;
  if (runtime && 'onPlaySound' in runtime) {
    void runtime.onPlaySound?.(resolveNotificationSoundTone(notification.kind), notification);
  } else {
    void playInAppNotificationSound(notification.kind, { win });
  }
  return dispatchHttpFallback(win, doc, notification, true, runtime, context);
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
  if (shouldSuppressNotificationForActiveView(notification, isWindowFocused, context, win?.location?.origin)) return false;

  if (isTauriDesktopRuntime(win)) {
    return dispatchTauriDesktopNotification(win, doc, notification, context, runtime);
  }
  if (tryBrowserNativeNotification(win, notification, context)) return true;
  return dispatchHttpFallback(win, doc, notification, isWindowFocused, runtime, context);
}
