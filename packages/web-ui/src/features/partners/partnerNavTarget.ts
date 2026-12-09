/**
 * Purpose: Lightweight navigation & drawer bridge for partner settings (slide-over drawer from chat/sidebar or fullscreen Hub).
 * Context: Mirrors providerNavTarget.ts without expanding daemonState; routes single-partner clicks to PartnerSettingsDrawer.
 * Exports/Usage: Export drawer helpers and fullscreen partner Hub navigation helpers.
 * Prerequisites: ../../store/daemonStore.ts.
 */
import { daemonStore } from '../../store/daemonStore.ts';
import {
  closeRightInspector,
  getRightInspectorTarget,
  openPartnerSettingsPane,
  subscribeRightInspector,
} from '../workspace-hub/rightInspectorStore.ts';

let pendingPartnerId: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribePartnerNavTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribePartnerDrawer(listener: () => void): () => void {
  let prevId = getPartnerDrawerId();
  return subscribeRightInspector(() => {
    const nextId = getPartnerDrawerId();
    if (nextId === prevId) return;
    prevId = nextId;
    listener();
  });
}

export function getPartnerDrawerId(): string | null {
  const target = getRightInspectorTarget();
  return target?.kind === 'partner-settings' ? target.partnerId : null;
}

export function openPartnerSettingsDrawer(partnerId: string): void {
  openPartnerSettingsPane(partnerId);
}

export function closePartnerSettingsDrawer(): void {
  if (getRightInspectorTarget()?.kind !== 'partner-settings') return;
  closeRightInspector();
}

export function openPartnerInHub(partnerId?: string | null): void {
  pendingPartnerId = partnerId?.trim() || null;
  closePartnerSettingsDrawer();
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
