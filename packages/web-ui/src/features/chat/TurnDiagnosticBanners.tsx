/**
 * Purpose: Diagnostic chat banners for Antigravity re-authentication CTAs and deprecated-model fallback notices.
 * Context: Consumed by MessageBubble.tsx on turn_error cards and partner replies with modelFallbackNotice metadata.
 * Exports/Usage: Export TurnReauthBanner, ModelFallbackNoticeBadge, extractTurnReauthHint, and extractModelFallbackNotice.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../settings/providerNavTarget.ts.
 */
import { ArrowRightLeft, ExternalLink, KeyRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type { AgyModelFallbackNotice, AgyReauthKind, ChatMessageRecord } from '../../types/index.ts';
import { requestAntigravityProviderNavigation } from '../settings/providerNavTarget.ts';

export interface TurnReauthHint {
  readonly code: string | null;
  readonly reauthKind: AgyReauthKind | null;
  readonly reasonLabel: string;
  readonly verificationUrl?: string;
}

const KNOWN_REAUTH_KINDS: readonly AgyReauthKind[] = [
  'invalid_rapt',
  'invalid_grant',
  'adc_missing',
  'token_expired',
  'auth_rejected',
];

function resolveReauthReasonLabel(kind: AgyReauthKind): string {
  switch (kind) {
    case 'invalid_rapt': return i18n.t('chat:diagnostics.reauthInvalidRapt');
    case 'invalid_grant': return i18n.t('chat:diagnostics.reauthInvalidGrant');
    case 'adc_missing': return i18n.t('chat:diagnostics.reauthAdcMissing');
    case 'token_expired': return i18n.t('chat:diagnostics.reauthTokenExpired');
    case 'auth_rejected': return i18n.t('chat:diagnostics.reauthRejected');
  }
}

function detectReauthKindFromText(text: string): AgyReauthKind | null {
  const lower = text.toLowerCase();
  for (const kind of KNOWN_REAUTH_KINDS) {
    if (lower.includes(kind)) return kind;
  }
  return null;
}

function isSafeHttpUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim());
}

function readOptionalTrimmed(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function firstTrimmedString(...candidates: unknown[]): string | null {
  for (const val of candidates) {
    const trimmed = readOptionalTrimmed(val);
    if (trimmed) return trimmed;
  }
  return null;
}

function resolveMatchedReauthKind(
  explicitKind: AgyReauthKind | undefined,
  combinedText: string,
): AgyReauthKind | null {
  if (explicitKind && KNOWN_REAUTH_KINDS.includes(explicitKind)) return explicitKind;
  return detectReauthKindFromText(combinedText);
}

function isReauthRequiredFlag(meta: ChatMessageRecord['meta'], matchedKind: AgyReauthKind | null, combined: string): boolean {
  if (matchedKind) return true;
  if (meta?.reauthRequired || meta?.authDiagnostics?.requiresReauth) return true;
  return /AGY_REAUTH_REQUIRED/i.test(combined);
}

export function extractTurnReauthHint(message: ChatMessageRecord): TurnReauthHint | null {
  const meta = message.meta;
  const diag = meta?.authDiagnostics;
  const code = firstTrimmedString(meta?.code, meta?.errorCode, diag?.code);
  const msgText = firstTrimmedString(meta?.message, meta?.errorMessage, message.content) ?? '';
  const combined = [code, diag?.reason, msgText].filter(Boolean).join(' ');
  const matchedKind = resolveMatchedReauthKind(meta?.reauthKind ?? diag?.reauthKind, combined);
  if (!isReauthRequiredFlag(meta, matchedKind, combined)) return null;

  const reasonLabel = matchedKind ? resolveReauthReasonLabel(matchedKind) : i18n.t('chat:diagnostics.reauthDefault');
  const verificationUrl = isSafeHttpUrl(diag?.verificationUrl) ? diag.verificationUrl.trim() : undefined;
  return { code, reauthKind: matchedKind, reasonLabel, ...(verificationUrl ? { verificationUrl } : {}) };
}

const AGY_EFFORT_SUFFIX_RE = /-(?:low|medium|high|max|minimal|none)$/i;

function normalizeAgyBaseModel(modelId: string): string {
  return modelId.trim().toLowerCase().replace(AGY_EFFORT_SUFFIX_RE, '');
}

export function extractModelFallbackNotice(message: ChatMessageRecord): AgyModelFallbackNotice | null {
  const raw = message.meta?.modelFallbackNotice;
  if (!raw || typeof raw !== 'object') return null;
  const requestedModelId = readOptionalTrimmed(raw.requestedModelId);
  const resolvedModelId = readOptionalTrimmed(raw.resolvedModelId);
  if (!requestedModelId || !resolvedModelId) return null;
  if (normalizeAgyBaseModel(requestedModelId) === normalizeAgyBaseModel(resolvedModelId)) return null;
  const reason = readOptionalTrimmed(raw.reason) ?? undefined;
  return { requestedModelId, resolvedModelId, ...(reason ? { reason } : {}) };
}

export function TurnReauthBanner({ message }: { readonly message: ChatMessageRecord }) {
  const { t } = useTranslation('chat');
  const hint = extractTurnReauthHint(message);
  if (!hint) return null;

  return (
    <div className="mbot-msg-reauth-cta" data-testid="turn-reauth-cta">
      <div className="mbot-msg-reauth-cta__info">
        <KeyRound size={13} aria-hidden="true" className="mbot-msg-reauth-cta__icon" />
        <span>{hint.reasonLabel}</span>
        {hint.verificationUrl ? (
          <a href={hint.verificationUrl} target="_blank" rel="noopener noreferrer" className="mbot-msg-reauth-cta__verify">
            <span>{t('diagnostics.securityVerify')}</span>
            <ExternalLink size={11} aria-hidden="true" />
          </a>
        ) : null}
      </div>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        onClick={() => requestAntigravityProviderNavigation()}
      >
        <span>{t('diagnostics.reloginBtn')}</span>
      </Button>
    </div>
  );
}

export function ModelFallbackNoticeBadge({ message }: { readonly message: ChatMessageRecord }) {
  const { t } = useTranslation('chat');
  const notice = extractModelFallbackNotice(message);
  if (!notice) return null;

  return (
    <div
      className="mbot-msg-fallback-notice"
      role="note"
      data-testid="model-fallback-notice"
      title={notice.reason}
    >
      <ArrowRightLeft size={12} aria-hidden="true" className="mbot-msg-fallback-notice__icon" />
      <span>{t('diagnostics.modelFallback', { resolved: notice.resolvedModelId, requested: notice.requestedModelId })}</span>
    </div>
  );
}
