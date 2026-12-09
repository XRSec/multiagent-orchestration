/**
 * Purpose: Shared composer focus event bus and mutual-exclusion registry across composer edit modes.
 * Context: Coordinates focus requests and single-active-edit-mode cleanup between queueEditStore and messageEditStore.
 * Exports/Usage: Export focus bus helpers (requestComposerFocus, subscribeComposerFocus, resetComposerFocusBus) and edit mutex registry.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true); zero store imports to prevent cycles.
 */
export type ComposerFocusListener = () => void;

export type ComposerEditMode = 'queue' | 'message';

export interface ComposerDraftBridge {
  getState: () => { readonly draftsByScope: Readonly<Record<string, string>> };
  setDraft: (conversationId: string, threadId: string | null, content: string) => void;
}

export type ScopeEditCanceler = (scopeKey: string, store?: ComposerDraftBridge) => boolean;

const focusListenersByScope = new Map<string, Set<ComposerFocusListener>>();
const editCancelers = new Map<ComposerEditMode, ScopeEditCanceler>();

export function requestComposerFocus(scopeKey: string): void {
  const listeners = focusListenersByScope.get(scopeKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function subscribeComposerFocus(scopeKey: string, listener: ComposerFocusListener): () => void {
  let listeners = focusListenersByScope.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    focusListenersByScope.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = focusListenersByScope.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) focusListenersByScope.delete(scopeKey);
  };
}

export function resetComposerFocusBus(): void {
  focusListenersByScope.clear();
}

export function registerComposerEditCanceler(mode: ComposerEditMode, canceler: ScopeEditCanceler): void {
  editCancelers.set(mode, canceler);
}

export function cancelOtherComposerEditModes(
  activeMode: ComposerEditMode,
  scopeKey: string,
  store?: ComposerDraftBridge,
): void {
  for (const [mode, canceler] of editCancelers) {
    if (mode !== activeMode) canceler(scopeKey, store);
  }
}
