/**
 * Purpose: Cindy-inspired visual quota usage progress bar with severity thresholds (warn <=30% remaining, crit <=10% remaining) and stale-cache fallback banner helpers.
 * Context: Consumed by EnginesSettingsSection to display AGY 5h and weekly quota telemetry from GET /api/engines/status.
 * Exports/Usage: Export QuotaBar, QuotaStaleBanner, quotaSeverity, clampQuotaPercent, classifyQuotaWindow, localizeQuotaBucketLabel, formatQuotaWindowTag, formatQuotaUpdatedAt, resolveQuotaNotice, and QuotaBarProps.
 * Prerequisites: React 19, lucide-react, src/styles/tokens.css.
 */
import type { CSSProperties } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatLocaleDateTime, i18n } from '../../i18n/index.ts';
import type { EngineQuotaGroup, QuotaPoolKind } from '../../types/index.ts';

export type QuotaSeverity = 'normal' | 'warn' | 'crit' | 'unknown';
export type QuotaWindowKind = '5h' | 'weekly' | 'other';

export interface QuotaPoolPartition {
  readonly pool: QuotaPoolKind;
  readonly title: string;
  readonly groups: readonly EngineQuotaGroup[];
}

export interface QuotaNoticeInput {
  readonly quotaGroups: readonly unknown[];
  readonly quotaStale?: boolean;
  readonly quotaError?: string;
  readonly quotaUpdatedAt?: string;
}

export interface QuotaNotice {
  readonly isStale: boolean;
  readonly message: string;
  readonly updatedAtLabel: string | null;
}

export interface QuotaBarProps {
  readonly usedPercent: number | null;
  readonly showRemaining?: boolean;
  readonly size?: 'regular' | 'mini';
  readonly severity?: QuotaSeverity;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly ariaValueText?: string;
  readonly className?: string;
}

const SEVERITY_FILL_COLOR: Record<QuotaSeverity, string> = {
  normal: 'var(--status-ok)',
  warn: 'var(--status-warn)',
  crit: 'var(--status-danger)',
  unknown: 'var(--border-strong)',
};

/** Normalizes nullable quota percentage to rounded integer [0, 100], preserving null as null. */
export function normalizeQuotaPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** Formats remaining percentage text without coercing null to 0%. */
export function formatQuotaRemainingLabel(remainingPercent: number | null | undefined): string {
  const normalized = normalizeQuotaPercent(remainingPercent);
  return normalized === null
    ? i18n.t('providers:quotaBar.remainingUnknown')
    : i18n.t('providers:quotaBar.remainingPercent', { percent: normalized });
}

/** Formats reset timestamp, treating null or zero/epoch-zero timestamps as unknown. */
export function formatQuotaResetTimeLabel(resetTime: string | null | undefined): string {
  const trimmed = resetTime?.trim();
  if (!trimmed || trimmed === '0') return i18n.t('providers:quotaBar.resetUnknown');
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    if (ts <= 0) return i18n.t('providers:quotaBar.resetUnknown');
    const formatted = formatLocaleDateTime(ts, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    return i18n.t('providers:quotaBar.resetAt', { time: formatted });
  }
  return i18n.t('providers:quotaBar.resetAt', { time: trimmed });
}

const THREE_P_QUOTA_GROUP_RE = /claude|gpt|(?:^|[^a-z0-9])o[134](?:-|$)|\b3p\b|anthropic|openai/i;
const GEMINI_QUOTA_GROUP_RE = /gemini|gemma|^tab_|neon|carbon|argon|helium|hydrogen|flash/i;

/** Classifies a quota group into Gemini primary pool, Claude/GPT (3P) secondary pool, or other. */
export function resolveQuotaGroupPool(group: Pick<EngineQuotaGroup, 'groupName' | 'pool'>): QuotaPoolKind {
  if (group.pool === 'gemini' || group.pool === '3p' || group.pool === 'other') return group.pool;
  if (THREE_P_QUOTA_GROUP_RE.test(group.groupName)) return '3p';
  if (GEMINI_QUOTA_GROUP_RE.test(group.groupName)) return 'gemini';
  return 'other';
}

const POOL_TITLE_KEYS: Record<QuotaPoolKind, 'gemini' | 'threeP' | 'other'> = {
  gemini: 'gemini',
  '3p': 'threeP',
  other: 'other',
};

/** Partitions quota groups into Gemini primary pool first, then Claude/GPT (3P), then other. */
export function partitionQuotaGroupsByPool(groups: readonly EngineQuotaGroup[]): QuotaPoolPartition[] {
  const buckets: Record<QuotaPoolKind, EngineQuotaGroup[]> = { gemini: [], '3p': [], other: [] };
  for (const group of groups) {
    buckets[resolveQuotaGroupPool(group)].push(group);
  }
  const order: readonly QuotaPoolKind[] = ['gemini', '3p', 'other'];
  return order
    .filter((pool) => buckets[pool].length > 0)
    .map((pool) => ({ pool, title: i18n.t(`providers:quotaBar.pools.${POOL_TITLE_KEYS[pool]}`), groups: buckets[pool] }));
}

/** Clamps a quota percentage into [0, 100], returning 0 for non-finite inputs. */
export function clampQuotaPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, percent));
}

/** Resolves quota severity from usedPercent (remaining <=10% -> crit, <=30% -> warn, else normal). */
export function quotaSeverity(usedPercent: number | null): QuotaSeverity {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return 'unknown';
  const remaining = 100 - clampQuotaPercent(usedPercent);
  if (remaining <= 10) return 'crit';
  if (remaining <= 30) return 'warn';
  return 'normal';
}

/** Classifies a raw window string into 5h, weekly, or other bucket kind. */
export function classifyQuotaWindow(windowLabel: string): QuotaWindowKind {
  const normalized = windowLabel.trim().toLowerCase();
  if (normalized.includes('5h') || normalized.includes('5 hour') || normalized.includes('5-hour')) {
    return '5h';
  }
  if (normalized.includes('week') || normalized.includes('7d') || normalized.includes('周')) { // i18n-ignore
    return 'weekly';
  }
  return 'other';
}

const WEEKLY_LABEL_RE = /^(?:weekly(?:\s+limit)?(?:\s+remaining)?(?:\s+quota)?|7d(?:\s+limit)?)$/i;
const FIVE_HOUR_LABEL_RE = /^(?:5[\s-]?h(?:our)?(?:\s+limit)?(?:\s+remaining)?(?:\s+quota)?|five[\s-]?hour(?:\s+limit)?(?:\s+remaining)?|session(?:\s*\(5h\))?)$/i;

export interface LocalizedQuotaBucketLabel {
  readonly text: string;
  readonly windowCovered: boolean;
}

/** Maps verbose upstream quota window labels (e.g. "Weekly Limit Remaining") to concise localized labels. */
export function localizeQuotaBucketLabel(label: string, windowLabel = ''): LocalizedQuotaBucketLabel {
  const trimmed = label.trim();
  if (WEEKLY_LABEL_RE.test(trimmed)) {
    return { text: i18n.t('providers:quotaBar.labelWeekly'), windowCovered: true };
  }
  if (FIVE_HOUR_LABEL_RE.test(trimmed)) {
    return { text: i18n.t('providers:quotaBar.label5h'), windowCovered: true };
  }
  if (!trimmed) {
    const kind = classifyQuotaWindow(windowLabel);
    if (kind === 'weekly') return { text: i18n.t('providers:quotaBar.labelWeekly'), windowCovered: true };
    if (kind === '5h') return { text: i18n.t('providers:quotaBar.label5h'), windowCovered: true };
  }
  return { text: trimmed || label, windowCovered: false };
}

/** Formats a concise window badge label for 5h / weekly quota buckets. */
export function formatQuotaWindowTag(windowLabel: string): string {
  const kind = classifyQuotaWindow(windowLabel);
  if (kind === '5h') return i18n.t('providers:quotaBar.window5h');
  if (kind === 'weekly') return i18n.t('providers:quotaBar.windowWeekly');
  return windowLabel;
}

function resolveQuotaFillMinWidth(displayedPercent: number, isMini: boolean): number {
  if (displayedPercent <= 0) return 0;
  if (isMini) return 5;
  return displayedPercent <= 10 ? 12 : 7;
}

function resolveQuotaBarMetrics(
  usedPercent: number | null,
  showRemaining: boolean,
  severityOverride?: QuotaSeverity,
): { readonly isUnknown: boolean; readonly displayedPercent: number; readonly severity: QuotaSeverity } {
  const isUnknown = usedPercent === null || !Number.isFinite(usedPercent);
  const clampedUsed = isUnknown ? 0 : clampQuotaPercent(usedPercent);
  const displayedPercent = isUnknown ? 0 : (showRemaining ? 100 - clampedUsed : clampedUsed);
  const severity = severityOverride ?? (isUnknown ? 'unknown' : quotaSeverity(clampedUsed));
  return { isUnknown, displayedPercent, severity };
}

export function QuotaBar({
  usedPercent,
  showRemaining = false,
  size = 'regular',
  severity: severityOverride,
  ariaLabel,
  ariaLabelledBy,
  ariaValueText,
  className,
}: QuotaBarProps) {
  const { t } = useTranslation('providers');
  const { isUnknown, displayedPercent, severity } = resolveQuotaBarMetrics(usedPercent, showRemaining, severityOverride);
  const isMini = size === 'mini';
  const trackStyle: CSSProperties = {
    display: isMini ? 'inline-flex' : 'flex',
    width: isMini ? 32 : '100%',
    height: isMini ? 5 : 7,
    overflow: 'hidden',
    borderRadius: 9999,
    backgroundColor: 'var(--bg-chip)',
  };
  const fillStyle: CSSProperties = {
    height: '100%',
    width: `${displayedPercent}%`,
    minWidth: resolveQuotaFillMinWidth(displayedPercent, isMini),
    borderRadius: 9999,
    backgroundColor: SEVERITY_FILL_COLOR[severity],
    transition: 'width var(--motion-base) var(--motion-ease-out)',
  };
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={isUnknown ? undefined : Math.round(displayedPercent)}
      aria-valuetext={ariaValueText ?? (isUnknown ? t('quotaBar.remainingUnknown') : undefined)}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-severity={severity}
      className={className}
      style={trackStyle}
    >
      <div style={fillStyle} />
    </div>
  );
}

/** Formats quotaUpdatedAt timestamp into concise local MM/DD HH:mm label. */
export function formatQuotaUpdatedAt(isoOrRaw?: string | null): string | null {
  const trimmed = isoOrRaw?.trim();
  if (!trimmed) return null;
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return trimmed;
  return formatLocaleDateTime(ts, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Resolves muted warning banner payload when quota telemetry falls back to cached values or reports an error. */
export function resolveQuotaNotice(status: QuotaNoticeInput): QuotaNotice | null {
  const errorText = status.quotaError?.trim() ?? '';
  const hasGroups = status.quotaGroups.length > 0;
  const isStale = Boolean(status.quotaStale) || (hasGroups && errorText.length > 0);
  if (!isStale && errorText.length === 0) return null;

  const updatedAtLabel = formatQuotaUpdatedAt(status.quotaUpdatedAt);
  if (hasGroups) {
    const reason = errorText
      ? i18n.t('providers:quotaBar.staleReasonError', { error: errorText })
      : i18n.t('providers:quotaBar.staleReasonCache');
    return {
      isStale: true,
      message: i18n.t('providers:quotaBar.staleMessage', { reason }),
      updatedAtLabel,
    };
  }

  return {
    isStale: Boolean(status.quotaStale),
    message: errorText ? i18n.t('providers:quotaBar.refreshFailed', { error: errorText }) : i18n.t('providers:quotaBar.cacheExpired'),
    updatedAtLabel,
  };
}

export function QuotaStaleBanner({ notice }: { readonly notice: QuotaNotice }) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-eng-quota-stale" role="status">
      <AlertTriangle size={13} className="mbot-eng-quota-stale__icon" aria-hidden="true" />
      <span className="mbot-eng-quota-stale__text">{notice.message}</span>
      {notice.updatedAtLabel ? (
        <span className="mbot-eng-quota-stale__time">{t('quotaBar.cachedAt', { time: notice.updatedAtLabel })}</span>
      ) : null}
    </div>
  );
}
