/**
 * Purpose: Notification preference persistence (localStorage + useSyncExternalStore) and backend test POST helper.
 * Context: Provides zero-TSX preference state and unified POST /api/notifications trigger for Track T73 Part B.
 * Exports/Usage: Export NOTIFICATION_PREFS_STORAGE_KEY, read/write/subscribe/useNotificationEnabled, and postTestNotification.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, ../api/daemonClient.ts, ../api/remoteServerTransport.ts.
 */
import { useSyncExternalStore } from 'react';
import { HUMAN_CALLER_HEADERS } from '../api/daemonClient.ts';
import { applyActiveServerAuthHeader } from '../api/remoteServerTransport.ts';
import { i18n } from '../i18n/index.ts';
import type { PublishNotificationResult } from '../types/index.ts';

export const NOTIFICATION_PREFS_STORAGE_KEY = 'mbot.notifications.v1';

export interface NotificationPreferencesState {
  readonly enabled: boolean;
}

export interface PostTestNotificationOptions {
  readonly authHeader?: string | null;
  readonly fetchImpl?: typeof globalThis.fetch;
}

interface NotificationApiEnvelope {
  readonly ok?: boolean;
  readonly data?: PublishNotificationResult;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const listeners = new Set<() => void>();
let fallbackEnabled = true;

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function emitPreferenceChange(): void {
  for (const listener of listeners) listener();
}

export function readNotificationEnabled(storage?: Storage | null): boolean {
  const target = resolveStorage(storage);
  if (!target) return fallbackEnabled;
  try {
    const raw = target.getItem(NOTIFICATION_PREFS_STORAGE_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as Partial<NotificationPreferencesState> | null;
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : true;
  } catch {
    return true;
  }
}

export function writeNotificationEnabled(enabled: boolean, storage?: Storage | null): boolean {
  const next = Boolean(enabled);
  fallbackEnabled = next;
  const target = resolveStorage(storage);
  if (target) {
    try {
      target.setItem(NOTIFICATION_PREFS_STORAGE_KEY, JSON.stringify({ enabled: next }));
    } catch {
      // Ignore storage quota or private-mode write errors.
    }
  }
  emitPreferenceChange();
  return next;
}

export function subscribeNotificationPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotificationEnabled(): boolean {
  return useSyncExternalStore(
    subscribeNotificationPrefs,
    () => readNotificationEnabled(),
    () => true,
  );
}

function buildTestNotificationHeaders(baseUrl: string, authHeader?: string | null): Headers {
  const headers = new Headers({
    ...HUMAN_CALLER_HEADERS,
    'Content-Type': 'application/json',
  });
  if (authHeader !== undefined) {
    if (authHeader && authHeader.trim().length > 0) {
      headers.set('Authorization', authHeader.trim());
    }
    return headers;
  }
  return applyActiveServerAuthHeader(headers, baseUrl);
}

export async function postTestNotification(
  baseUrl: string,
  options?: PostTestNotificationOptions,
): Promise<PublishNotificationResult> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const trimmedBase = baseUrl.trim().replace(/\/+$/, '');
  const url = `${trimmedBase}/api/notifications`;
  const headers = buildTestNotificationHeaders(trimmedBase, options?.authHeader);

  const response = await fetchFn(url, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      kind: 'system',
      title: i18n.t('workspace:utils.testNotificationTitle'),
      body: i18n.t('workspace:utils.testNotificationBody'),
    }),
  });

  const text = await response.text();
  let parsed: NotificationApiEnvelope | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as NotificationApiEnvelope;
    } catch {
      throw new Error(`Invalid JSON response from ${url} (HTTP ${response.status}).`);
    }
  }

  if (!response.ok || parsed?.ok !== true || !parsed.data) {
    const detail = parsed?.error?.message ?? `HTTP ${response.status} on /api/notifications`;
    throw new Error(detail);
  }
  return parsed.data;
}
