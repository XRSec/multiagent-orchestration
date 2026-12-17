/**
 * Purpose: Quiet centered timeline divider pill for automatic epoch rollover system notices.
 * Context: Rendered by MessageBubble when backend emits senderKind='system' with meta.kind='epoch_rollover'.
 * Exports/Usage: Export isEpochRolloverMessage, formatEpochRolloverFallbackCopy, and EpochRolloverNotice.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./interleavedSegments.css.
 */
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ChatMessageRecord } from '../../types/index.ts';
import { resolvePartnerDisplayName, type PartnerNameLike } from '../../utils/partnerDisplayName.ts';
import './interleavedSegments.css';

export function isEpochRolloverMessage(message: ChatMessageRecord): boolean {
  return message.senderKind === 'system' && message.meta?.kind === 'epoch_rollover';
}

function readPartnerLabel(message: ChatMessageRecord): string {
  const raw = message.meta?.partnerId;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return message.senderId && message.senderId !== 'system' ? message.senderId : 'partner';
}

function readEpochNumber(meta: ChatMessageRecord['meta']): number {
  const raw = meta?.epochNo;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
}

function readPreviousTokensK(meta: ChatMessageRecord['meta']): number {
  const raw = meta?.previousTokens;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw / 1000) : 0;
}

function readRolloverReason(meta: ChatMessageRecord['meta']): string {
  const raw = meta?.reason;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'epoch_rollover';
}

export function formatEpochRolloverFallbackCopy(
  message: ChatMessageRecord,
  partners?: readonly PartnerNameLike[],
): string {
  const trimmed = message.content.trim();
  if (trimmed.length > 0) return trimmed;
  const partnerLabel = resolvePartnerDisplayName(readPartnerLabel(message), partners);
  const epochNo = readEpochNumber(message.meta);
  const reason = readRolloverReason(message.meta);
  if (reason === 'idle_expired') {
    return i18n.t('chat:epoch.idleExpired', { partner: partnerLabel, epoch: epochNo });
  }
  if (reason === 'token_watermark') {
    const tokensK = readPreviousTokensK(message.meta);
    return i18n.t('chat:epoch.tokenWatermark', { tokensK, partner: partnerLabel, epoch: epochNo });
  }
  return i18n.t('chat:epoch.default', { partner: partnerLabel, epoch: epochNo });
}

export function EpochRolloverNotice({
  message,
  highlighted = false,
}: {
  message: ChatMessageRecord;
  highlighted?: boolean;
}) {
  useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const copy = formatEpochRolloverFallbackCopy(message, partners);
  const reason = readRolloverReason(message.meta);
  const className = highlighted
    ? 'mbot-epoch-rollover-divider mbot-msg-row--deep-link-highlight'
    : 'mbot-epoch-rollover-divider';
  return (
    <div
      className={className}
      role="separator"
      data-testid="epoch-rollover-notice"
      data-message-id={message.id}
      data-rollover-reason={reason}
    >
      <span className="mbot-epoch-rollover-divider__line" aria-hidden="true" />
      <span className="mbot-epoch-rollover-divider__pill">
        <RefreshCw size={11} className="mbot-epoch-rollover-divider__icon" aria-hidden="true" />
        <span className="mbot-epoch-rollover-divider__text" title={copy}>{copy}</span>
      </span>
      <span className="mbot-epoch-rollover-divider__line" aria-hidden="true" />
    </div>
  );
}
