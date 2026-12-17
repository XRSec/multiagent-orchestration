/**
 * Purpose: Pure DOM-free helpers for Composer pending-permission "Decline with Feedback" seam.
 * Context: Resolves scope-matched pending permission tickets, target partner names, and corrective feedback text formatting.
 * Exports/Usage: Export resolveScopePendingPermissions, resolvePermissionTargetPartnerName, buildPermissionDeclineFeedbackText, and declinePermissionWithFeedback.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../sidebar/sidebarSelectors.ts, ./composerModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { PermissionRespondInput, PermissionTicketRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { extractMentionsFromText } from './composerModel.ts';

export function getPermissionDeclineFeedbackHint(): string {
  return i18n.t('composer:permissionFeedback.declineHint');
}

/** @deprecated Legacy test-only compatibility export; UI components must use useTranslation('composer'). */
export const PERMISSION_DECLINE_FEEDBACK_HINT = getPermissionDeclineFeedbackHint();

export interface BuildPermissionDeclineFeedbackInput {
  readonly draftText: string;
  readonly isGroupChat: boolean;
  readonly targetPartnerId?: string | null;
}

export interface DeclinePermissionWithFeedbackInput {
  readonly ticket: PermissionTicketRecord;
  readonly draftText: string;
  readonly isGroupChat: boolean;
  readonly declineOnSend: boolean;
  readonly respondPermission: (requestId: string, input: PermissionRespondInput) => Promise<void>;
  readonly sendFeedback: (text: string, targetPartnerId: string) => Promise<void>;
}

export function resolveScopePendingPermissions(
  permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>,
  conversationId: string | null | undefined,
  threadId?: string | null,
): PermissionTicketRecord[] {
  if (!conversationId) return [];
  const targetThreadId = threadId ?? null;
  const tickets = permissionsByConv[conversationId] ?? [];
  return tickets.filter(
    (ticket) => ticket.status === 'pending' && (ticket.threadId ?? null) === targetThreadId,
  );
}

export function resolvePermissionTargetPartnerName(
  ticket: Pick<PermissionTicketRecord, 'partnerId'> | null | undefined,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const partnerId = ticket?.partnerId?.trim();
  if (!partnerId) return i18n.t('composer:partner.fallback');
  return getPartnerDisplayName(partnerId, partners);
}

export function buildPermissionDeclineFeedbackText(
  input: BuildPermissionDeclineFeedbackInput,
): string {
  const trimmed = input.draftText.trim();
  if (!trimmed) return '';
  if (!input.isGroupChat) return trimmed;
  const targetPartnerId = input.targetPartnerId?.trim();
  if (!targetPartnerId) return trimmed;
  const mentioned = extractMentionsFromText(trimmed, [targetPartnerId]);
  if (mentioned.includes(targetPartnerId)) return trimmed;
  return `@${targetPartnerId} ${trimmed}`;
}

export async function declinePermissionWithFeedback(
  input: DeclinePermissionWithFeedbackInput,
): Promise<{ readonly declined: boolean; readonly text: string }> {
  const trimmed = input.draftText.trim();
  if (!trimmed) return { declined: false, text: '' };
  if (!input.declineOnSend) {
    await input.sendFeedback(trimmed, input.ticket.partnerId);
    return { declined: false, text: trimmed };
  }
  const feedbackText = buildPermissionDeclineFeedbackText({
    draftText: trimmed,
    isGroupChat: input.isGroupChat,
    targetPartnerId: input.ticket.partnerId,
  });
  await input.respondPermission(input.ticket.requestId, { cancelled: true });
  await input.sendFeedback(feedbackText, input.ticket.partnerId);
  return { declined: true, text: feedbackText };
}
