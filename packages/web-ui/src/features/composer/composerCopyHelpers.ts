/**
 * Purpose: Dynamic i18n-backed slash command definitions, reply quote, dispatch badge, and send copy helpers for Composer.
 * Context: Extracted from composerModel.ts to keep every source file <= 500 lines and evaluate i18n.t() dynamically at call time.
 * Exports/Usage: Re-exported via ./composerModel.ts for ComposerBar, ComposerSendButton, SlashCommandPalette, and unit tests.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../i18n/index.ts, ../../types/index.ts, ../../utils/partnerDisplayName.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  HarnessId,
  MessageDeliveryMode,
  MessageDispatchResult,
  ReplyQuoteTarget,
} from '../../types/index.ts';
import { resolvePartnerDisplayName, type PartnerNameLike } from '../../utils/partnerDisplayName.ts';

export type SlashCommandId = 'compact' | 'learn' | 'export' | 'clear' | 'btw';

export interface SlashCommandItem {
  readonly id: SlashCommandId;
  readonly command: `/${SlashCommandId}`;
  readonly label: string;
  readonly description: string;
  readonly badge?: string;
}

function createSlashCommandItem(id: SlashCommandId): SlashCommandItem {
  const command = `/${id}` as const;
  return {
    id,
    command,
    label: command,
    get description() {
      return i18n.t(`composer:slashCommands.${id}.description`);
    },
    get badge() {
      return i18n.t(`composer:slashCommands.${id}.badge`);
    },
  };
}

export const COMPOSER_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  createSlashCommandItem('compact'),
  createSlashCommandItem('learn'),
  createSlashCommandItem('export'),
  createSlashCommandItem('clear'),
  createSlashCommandItem('btw'),
];

/** Formats a concise receipt badge label for a sendMessage dispatch result. */
export function formatDispatchBadgeLabel(
  dispatch: MessageDispatchResult,
  partners?: readonly PartnerNameLike[],
): string {
  const label = resolvePartnerDisplayName(dispatch.partnerId, partners);
  if (dispatch.action === 'queued') {
    return i18n.t('composer:dispatch.queued', { label, count: Math.max(dispatch.receipt?.queueDepth ?? 1, 1) });
  }
  if (dispatch.action === 'steered') return i18n.t('composer:dispatch.steered', { label });
  if (dispatch.action === 'woken') return i18n.t('composer:dispatch.woken', { label });
  return i18n.t('composer:dispatch.skipped', { label });
}

/** Prepends a single-line markdown quote when a reply target is attached. */
export function buildQuotedContent(
  content: string,
  replyTarget: ReplyQuoteTarget | null,
  partners?: readonly PartnerNameLike[],
): string {
  const trimmed = content.trim();
  if (!replyTarget || !trimmed) return trimmed;
  const sender = replyTarget.senderKind === 'user'
    ? i18n.t('composer:replyQuote.userSender')
    : resolvePartnerDisplayName(replyTarget.senderId, partners);
  const excerpt = replyTarget.excerpt.replace(/\s+/g, ' ').trim();
  return `${i18n.t('composer:replyQuote.markdownPrefix', { sender, excerpt })}\n\n${trimmed}`;
}

/** Returns engine-specific Steer capability hint for the send-button hover popover. */
export function getSteerModeHint(engine?: HarnessId): string {
  return engine === 'claude-code'
    ? i18n.t('composer:sendButton.steerHintNative')
    : i18n.t('composer:sendButton.steerHintFallback');
}

/** Resolves Cindy send button aria-label and Enter key hint based on running state and delivery mode. */
export function resolveComposerSendCopy(
  isRunning: boolean,
  _canSend: boolean,
  deliveryMode: MessageDeliveryMode,
): { readonly sendLabel: string; readonly enterHint: string } {
  if (!isRunning) {
    return { sendLabel: i18n.t('composer:sendButton.sendDefault'), enterHint: i18n.t('composer:sendButton.enterSend') };
  }
  if (deliveryMode === 'steer') {
    return { sendLabel: i18n.t('composer:sendButton.steerSend'), enterHint: i18n.t('composer:sendButton.enterSteer') };
  }
  return { sendLabel: i18n.t('composer:sendButton.queueSend'), enterHint: i18n.t('composer:sendButton.enterQueue') };
}
