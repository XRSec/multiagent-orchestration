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
import { isEpochRolloverMessage } from './timelineMerge.ts';
import './interleavedSegments.css';

export { isEpochRolloverMessage };

const DEFAULT_PARTNER_ALIASES = new Set(['default', 'main', 'antigravity']);
const ROLLOVER_REASON_KEYS = {
  idle_expired: 'chat:epoch.idleExpired',
  harness_switch: 'chat:epoch.harnessSwitch',
  runtime_config_harness_switch: 'chat:epoch.harnessSwitch',
  model_or_harness_switch: 'chat:epoch.harnessSwitch',
  compact_epoch_bump: 'chat:epoch.compactEpochBump',
  manual: 'chat:epoch.manual',
} as const;
type RolloverCopyKey = (typeof ROLLOVER_REASON_KEYS)[keyof typeof ROLLOVER_REASON_KEYS] | 'chat:epoch.default';

function readPartnerId(message: ChatMessageRecord): string {
  const raw = message.meta?.partnerId;
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '') : '';
}

function resolveRolloverPartnerLabel(message: ChatMessageRecord, partners?: readonly PartnerNameLike[]): string {
  const partnerId = readPartnerId(message);
  if (!partnerId) return i18n.t('chat:askQuestion.partnerFallback');
  if (DEFAULT_PARTNER_ALIASES.has(partnerId)) return resolvePartnerDisplayName(partnerId, partners);
  const match = partners?.find((p) => p.partnerId === partnerId);
  const matchedName = typeof match?.name === 'string' ? match.name.trim() : '';
  if (!matchedName) return i18n.t('chat:askQuestion.partnerFallback');
  return resolvePartnerDisplayName(partnerId, partners, matchedName);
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

function hasStructuredRolloverMeta(meta: ChatMessageRecord['meta']): boolean {
  if (!meta || meta.kind !== 'epoch_rollover') return false;
  const hasEpochNo = typeof meta.epochNo === 'number' && Number.isFinite(meta.epochNo) && meta.epochNo > 0;
  const hasReason = typeof meta.reason === 'string' && meta.reason.trim().length > 0;
  const hasPartnerId = typeof meta.partnerId === 'string' && meta.partnerId.trim().length > 0;
  return hasEpochNo || hasReason || hasPartnerId;
}

export function formatEpochRolloverFallbackCopy(message: ChatMessageRecord, partners?: readonly PartnerNameLike[]): string {
  if (!hasStructuredRolloverMeta(message.meta)) {
    const trimmed = message.content.trim();
    if (trimmed.length > 0) return trimmed;
  }
  const partnerLabel = resolveRolloverPartnerLabel(message, partners);
  const epochNo = readEpochNumber(message.meta);
  const reason = readRolloverReason(message.meta);
  if (reason === 'token_watermark') {
    const tokensK = readPreviousTokensK(message.meta);
    return i18n.t('chat:epoch.tokenWatermark', { tokensK, partner: partnerLabel, epoch: epochNo });
  }
  const key: RolloverCopyKey = Object.hasOwn(ROLLOVER_REASON_KEYS, reason)
    ? ROLLOVER_REASON_KEYS[reason as keyof typeof ROLLOVER_REASON_KEYS]
    : 'chat:epoch.default';
  return i18n.t(key, { partner: partnerLabel, epoch: epochNo });
}

export function EpochRolloverNotice({ message, highlighted = false }: { message: ChatMessageRecord; highlighted?: boolean }) {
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
