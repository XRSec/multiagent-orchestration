/**
 * Purpose: Lightweight navigation bridge letting Partners Settings deep-link straight to Model Providers -> Smart Routes.
 * Context: Avoids touching daemonState/daemonStore while letting EnginesSettingsSection and SmartRoutesDefaultsSection react immediately.
 * Exports/Usage: Export requestSmartRoutesNavigation, consumeProviderNavSelection, consumeSmartRoutesFocusPartnerId, and subscribeProviderNavTarget.
 * Prerequisites: ../../store/daemonStore.ts and ./providerSplitModel.ts.
 */
import { daemonStore } from '../../store/daemonStore.ts';
import { SMART_ROUTES_SELECTION, type ProviderSelection } from './providerSplitModel.ts';

interface PendingProviderNavTarget {
  readonly selection: ProviderSelection | null;
  readonly focusPartnerId: string | null;
  readonly seq: number;
}

let pending: PendingProviderNavTarget = { selection: null, focusPartnerId: null, seq: 0 };
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeProviderNavTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestSmartRoutesNavigation(partnerId?: string | null): void {
  pending = {
    selection: SMART_ROUTES_SELECTION,
    focusPartnerId: partnerId?.trim() || null,
    seq: pending.seq + 1,
  };
  daemonStore.openSettings('engines');
  notify();
}

export function requestAntigravityProviderNavigation(): void {
  pending = {
    selection: 'agy',
    focusPartnerId: null,
    seq: pending.seq + 1,
  };
  daemonStore.openSettings('engines');
  notify();
}

export function consumeProviderNavSelection(): ProviderSelection | null {
  const next = pending.selection;
  if (!next) return null;
  pending = { ...pending, selection: null };
  return next;
}

export function consumeSmartRoutesFocusPartnerId(): string | null {
  const next = pending.focusPartnerId;
  if (!next) return null;
  pending = { ...pending, focusPartnerId: null };
  return next;
}

export function resetProviderNavTarget(): void {
  pending = { selection: null, focusPartnerId: null, seq: 0 };
}
