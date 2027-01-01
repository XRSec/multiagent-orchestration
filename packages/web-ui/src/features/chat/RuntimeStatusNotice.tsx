/**
 * Purpose: Runtime status notice formatting and pill/badge rendering for Claude Code fast_mode_disabled, model_refusal_fallback, and rate_limit notices.
 * Context: Consumed by MessageBubble.tsx on system status messages and partner replies carrying statusNotice metadata.
 * Exports/Usage: Export resolveRuntimeStatusNoticeText, SystemStatusNoticePill, and RuntimeStatusNoticeBadge.
 * Prerequisites: React 19, lucide-react, ../../i18n/index.ts, ../../types/index.ts.
 */
import { AlertTriangle, Gauge } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import type { ChatMessageRecord } from '../../types/index.ts';
import { ModelFallbackNoticeBadge } from './TurnDiagnosticBanners.tsx';

export type ClaudeRuntimeStatusKind = 'fast_mode_disabled' | 'model_refusal_fallback' | 'rate_limit';

function readTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function resolveRuntimeStatusNoticeKind(message: ChatMessageRecord): ClaudeRuntimeStatusKind | null {
  const raw = readTrimmedString(message.meta?.statusNoticeKind ?? message.meta?.kind);
  if (raw === 'fast_mode_disabled' || raw === 'model_refusal_fallback' || raw === 'rate_limit') {
    return raw;
  }
  if (message.meta?.fastModeDisabled === true) return 'fast_mode_disabled';
  return null;
}

function formatNoticeByKind(kind: ClaudeRuntimeStatusKind, message: ChatMessageRecord): string {
  const meta = message.meta;
  const fallbackNotice = meta?.modelFallbackNotice;
  switch (kind) {
    case 'fast_mode_disabled':
      return i18n.t('chat:diagnostics.fastModeDisabled');
    case 'model_refusal_fallback':
      return fallbackNotice?.resolvedModelId && fallbackNotice?.requestedModelId
        ? i18n.t('chat:diagnostics.modelRefusalFallbackNamed', {
            resolved: fallbackNotice.resolvedModelId,
            requested: fallbackNotice.requestedModelId,
          })
        : i18n.t('chat:diagnostics.modelRefusalFallback');
    case 'rate_limit':
      return i18n.t('chat:diagnostics.rateLimitNotice');
  }
}

export function resolveRuntimeStatusNoticeText(message: ChatMessageRecord): string {
  const direct = readTrimmedString(message.content);
  if (direct) return direct;
  const kind = resolveRuntimeStatusNoticeKind(message);
  if (kind) return formatNoticeByKind(kind, message);
  const metaMsg = readTrimmedString(message.meta?.message ?? message.meta?.reason);
  return metaMsg ?? '';
}

export function SystemStatusNoticePill({ message }: { readonly message: ChatMessageRecord }) {
  useTranslation('chat');
  const kind = resolveRuntimeStatusNoticeKind(message);
  const text = resolveRuntimeStatusNoticeText(message);
  return (
    <span
      className="mbot-msg-system-pill chat-content-text"
      data-status-notice-kind={kind ?? undefined}
    >
      {text}
    </span>
  );
}

export function RuntimeStatusNoticeBadge({ message }: { readonly message: ChatMessageRecord }) {
  useTranslation('chat');
  const kind = resolveRuntimeStatusNoticeKind(message);
  if (!kind) return null;
  if (kind === 'model_refusal_fallback' && message.meta?.modelFallbackNotice) return null;
  const text = formatNoticeByKind(kind, message);
  return (
    <div
      className="mbot-msg-fallback-notice"
      role="note"
      data-testid="runtime-status-notice"
      data-status-notice-kind={kind}
    >
      {kind === 'fast_mode_disabled'
        ? <Gauge size={12} aria-hidden="true" className="mbot-msg-fallback-notice__icon" />
        : <AlertTriangle size={12} aria-hidden="true" className="mbot-msg-fallback-notice__icon" />}
      <span>{text}</span>
    </div>
  );
}

export function PartnerReplyDiagnosticNotices({ message }: { readonly message: ChatMessageRecord }) {
  return (
    <>
      <ModelFallbackNoticeBadge message={message} />
      <RuntimeStatusNoticeBadge message={message} />
    </>
  );
}
