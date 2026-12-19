/**
 * Purpose: Pure chat sender header display-name resolution and ID badge visibility rules (A-158).
 * Context: Ensures historical and active chat sender headers show display name only without ID chips or raw-ID fallbacks.
 * Exports/Usage: Import shouldShowSenderIdBadge, resolveGenericSenderLabel, resolveChatSenderDisplayName from './senderBadgeVisibility.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../i18n/index.ts, ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { SenderKind } from '../../types/index.ts';

export interface ResolveChatSenderDisplayNameInput {
  readonly senderKind?: SenderKind;
  readonly displayName?: string | null;
}

/** Chat sender headers display names only and never render a separate ID chip. */
export function shouldShowSenderIdBadge(
  _displayName?: string | null,
  _senderId?: string | null,
): boolean {
  return false;
}

/** Returns the existing localized generic sender label for the given sender kind. */
export function resolveGenericSenderLabel(senderKind: SenderKind = 'partner'): string {
  if (senderKind === 'user') return i18n.t('chat:timeline.senderYou');
  if (senderKind === 'system') return i18n.t('chat:timeline.senderSystem');
  return i18n.t('chat:askQuestion.partnerFallback');
}

/** Keeps real display names (even when equal to ID) and falls back to the generic label when blank/missing. */
export function resolveChatSenderDisplayName(input: ResolveChatSenderDisplayNameInput): string {
  const trimmed = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (trimmed.length > 0) return trimmed;
  return resolveGenericSenderLabel(input.senderKind ?? 'partner');
}
