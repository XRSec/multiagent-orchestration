/**
 * Purpose: Lightweight navigation & drawer bridge for partner settings (slide-over drawer from chat/sidebar or fullscreen Hub).
 * Context: Mirrors providerNavTarget.ts without expanding daemonState; routes single-partner clicks to PartnerSettingsDrawer.
 * Exports/Usage: Export drawer helpers and fullscreen partner Hub navigation helpers.
 * Prerequisites: ../../store/daemonStore.ts.
 */
import { daemonStore } from '../../store/daemonStore.ts';

let pendingPartnerId: string | null = null;
let drawerPartnerId: string | null = null;
const listeners = new Set<() => void>();
const drawerListeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function notifyDrawer(): void {
  for (const listener of drawerListeners) listener();
}

export function subscribePartnerNavTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribePartnerDrawer(listener: () => void): () => void {
  drawerListeners.add(listener);
  return () => {
    drawerListeners.delete(listener);
  };
}

export function getPartnerDrawerId(): string | null {
  return drawerPartnerId;
}

export function openPartnerSettingsDrawer(partnerId: string): void {
  const cleanId = partnerId.trim();
  if (!cleanId) return;
  drawerPartnerId = cleanId;
  notifyDrawer();
}

export function closePartnerSettingsDrawer(): void {
  if (drawerPartnerId === null) return;
  drawerPartnerId = null;
  notifyDrawer();
}

export function openPartnerInHub(partnerId?: string | null): void {
  pendingPartnerId = partnerId?.trim() || null;
  if (drawerPartnerId !== null) {
    drawerPartnerId = null;
    notifyDrawer();
  }
  daemonStore.openSettings('partners');
  notify();
}

export function requestPartnerSettingsNavigation(partnerId?: string | null): void {
  const cleanId = partnerId?.trim() || null;
  if (cleanId) {
    openPartnerSettingsDrawer(cleanId);
    return;
  }
  pendingPartnerId = null;
  daemonStore.openSettings('partners');
  notify();
}

export function consumePartnerNavSelection(): string | null {
  const next = pendingPartnerId;
  if (!next) return null;
  pendingPartnerId = null;
  return next;
}
