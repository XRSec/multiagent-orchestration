/**
 * Purpose: External React store coordinating right-side docked inspector panes (GroupSettings / PartnerSettings).
 * Context: Mutually exclusive with WorkspaceHubPane so desktop (> 768px) pushes ActiveChatCenter without double docks or backdrop scrims.
 * Exports/Usage: Export RightInspectorTarget, useRightInspectorTarget, openGroupSettingsPane, openPartnerSettingsPane, and close helpers.
 * Prerequisites: React 19 (useSyncExternalStore), ./workspaceHubStore.ts.
 */
import { useSyncExternalStore } from 'react';
import {
  closeWorkspaceHub,
  getWorkspaceHubState,
  subscribeWorkspaceHubStore,
} from './workspaceHubStore.ts';

export type RightInspectorTarget =
  | { kind: 'group-settings'; conversationId: string }
  | { kind: 'partner-settings'; partnerId: string }
  | null;

let currentTarget: RightInspectorTarget = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

subscribeWorkspaceHubStore(() => {
  if (getWorkspaceHubState().open && currentTarget !== null) {
    currentTarget = null;
    emit();
  }
});

export function getRightInspectorTarget(): RightInspectorTarget {
  return currentTarget;
}

export function subscribeRightInspector(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRightInspectorTarget(): RightInspectorTarget {
  return useSyncExternalStore(subscribeRightInspector, getRightInspectorTarget, getRightInspectorTarget);
}

export function closeRightInspector(): void {
  if (currentTarget === null) return;
  currentTarget = null;
  emit();
}

export function closeGroupSettingsPane(): void {
  if (currentTarget?.kind !== 'group-settings') return;
  currentTarget = null;
  emit();
}

export function openGroupSettingsPane(conversationId: string): void {
  const cleanId = conversationId.trim();
  if (!cleanId) return;
  if (currentTarget?.kind === 'group-settings' && currentTarget.conversationId === cleanId) {
    closeRightInspector();
    return;
  }
  currentTarget = { kind: 'group-settings', conversationId: cleanId };
  closeWorkspaceHub();
  emit();
}

export function openPartnerSettingsPane(partnerId: string): void {
  const cleanId = partnerId.trim();
  if (!cleanId) return;
  if (currentTarget?.kind === 'partner-settings' && currentTarget.partnerId === cleanId) {
    closeWorkspaceHub();
    return;
  }
  currentTarget = { kind: 'partner-settings', partnerId: cleanId };
  closeWorkspaceHub();
  emit();
}

export function resetRightInspectorForTest(): void {
  if (currentTarget === null) return;
  currentTarget = null;
  emit();
}
