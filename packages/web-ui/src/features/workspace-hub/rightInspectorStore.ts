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

export interface RightInspectorConversationLike {
  readonly id: string;
  readonly kind: string;
  readonly dedicatedPartnerId?: string | null;
}

export type RightInspectorTarget =
  | { kind: 'group-settings'; conversationId: string }
  | { kind: 'partner-settings'; partnerId: string }
  | null;

let currentTarget: RightInspectorTarget = null;
let hasObservedConversation = false;
let lastObservedConversationId: string | null = null;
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

function isSameInspectorTarget(a: RightInspectorTarget, b: RightInspectorTarget): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'group-settings' && b.kind === 'group-settings') {
    return a.conversationId === b.conversationId;
  }
  if (a.kind === 'partner-settings' && b.kind === 'partner-settings') {
    return a.partnerId === b.partnerId;
  }
  return false;
}

function reconcileGroupSettingsTarget(
  target: Extract<RightInspectorTarget, { kind: 'group-settings' }>,
  activeConversationId: string | null,
  nextConv: RightInspectorConversationLike | null,
  nextDedicatedPartnerId: string | null,
): RightInspectorTarget {
  if (activeConversationId === target.conversationId) return target;
  const isTrueGroup = Boolean(nextConv && nextConv.kind === 'group' && !nextDedicatedPartnerId);
  return isTrueGroup && nextConv ? { kind: 'group-settings', conversationId: nextConv.id } : null;
}

function reconcilePartnerSettingsTarget(
  target: Extract<RightInspectorTarget, { kind: 'partner-settings' }>,
  nextDedicatedPartnerId: string | null,
): RightInspectorTarget {
  if (!nextDedicatedPartnerId) return null;
  return nextDedicatedPartnerId === target.partnerId
    ? target
    : { kind: 'partner-settings', partnerId: nextDedicatedPartnerId };
}

export function reconcileRightInspectorOnConversationChange(
  target: RightInspectorTarget,
  activeConversationId: string | null,
  conversations: readonly RightInspectorConversationLike[],
): RightInspectorTarget {
  if (target === null) return null;
  const nextConv = activeConversationId
    ? (conversations.find((c) => c.id === activeConversationId) ?? null)
    : null;
  const nextDedicatedPartnerId = nextConv?.dedicatedPartnerId?.trim() || null;
  if (target.kind === 'group-settings') {
    return reconcileGroupSettingsTarget(target, activeConversationId, nextConv, nextDedicatedPartnerId);
  }
  return reconcilePartnerSettingsTarget(target, nextDedicatedPartnerId);
}

export function syncRightInspectorWithActiveConversation(
  activeConversationId: string | null,
  conversations: readonly RightInspectorConversationLike[],
): RightInspectorTarget {
  const nextTarget = reconcileRightInspectorOnConversationChange(
    currentTarget,
    activeConversationId,
    conversations,
  );
  if (!isSameInspectorTarget(currentTarget, nextTarget)) {
    currentTarget = nextTarget;
    emit();
  }
  return currentTarget;
}

export function observeActiveConversationForRightInspector(
  activeConversationId: string | null,
  conversations: readonly RightInspectorConversationLike[],
): RightInspectorTarget {
  if (!hasObservedConversation) {
    hasObservedConversation = true;
    lastObservedConversationId = activeConversationId;
    return currentTarget;
  }
  if (lastObservedConversationId === activeConversationId) {
    return currentTarget;
  }
  lastObservedConversationId = activeConversationId;
  return syncRightInspectorWithActiveConversation(activeConversationId, conversations);
}

export function resetRightInspectorForTest(): void {
  hasObservedConversation = false;
  lastObservedConversationId = null;
  if (currentTarget === null) return;
  currentTarget = null;
  emit();
}
