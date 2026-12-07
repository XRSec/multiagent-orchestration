/**
 * Purpose: Cindy-inspired visual quota usage progress bar with severity thresholds (warn <=30% remaining, crit <=10% remaining) and stale-cache fallback banner helpers.
 * Context: Consumed by EnginesSettingsSection to display AGY 5h and weekly quota telemetry from GET /api/engines/status.
 * Exports/Usage: Export QuotaBar, QuotaStaleBanner, quotaSeverity, clampQuotaPercent, classifyQuotaWindow, formatQuotaWindowTag, formatQuotaUpdatedAt, resolveQuotaNotice, and QuotaBarProps.
 * Prerequisites: React 19, lucide-react, src/styles/tokens.css.
 */
import type { CSSProperties } from 'react';
import { AlertTriangle } from 'lucide-react';

export type QuotaSeverity = 'normal' | 'warn' | 'crit';
export type QuotaWindowKind = '5h' | 'weekly' | 'other';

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
  readonly usedPercent: number;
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
};

/** Clamps a quota percentage into [0, 100], returning 0 for non-finite inputs. */
export function clampQuotaPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, percent));
}

/** Resolves quota severity from usedPercent (remaining <=10% -> crit, <=30% -> warn, else normal). */
export function quotaSeverity(usedPercent: number): QuotaSeverity {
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
  if (normalized.includes('week') || normalized.includes('7d') || normalized.includes('周')) {
    return 'weekly';
  }
  return 'other';
}

/** Formats a concise window badge label for 5h / weekly quota buckets. */
export function formatQuotaWindowTag(windowLabel: string): string {
  const kind = classifyQuotaWindow(windowLabel);
  if (kind === '5h') return '5h 窗口';
  if (kind === 'weekly') return '周度窗口';
  return windowLabel;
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
  const clampedUsed = clampQuotaPercent(usedPercent);
  const displayedPercent = showRemaining ? 100 - clampedUsed : clampedUsed;
  const severity = severityOverride ?? quotaSeverity(clampedUsed);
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
    minWidth: displayedPercent > 0 ? (isMini ? 4 : 7) : 0,
    borderRadius: 9999,
    backgroundColor: SEVERITY_FILL_COLOR[severity],
    transition: 'width var(--motion-base) var(--motion-ease-out)',
  };
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(displayedPercent)}
      aria-valuetext={ariaValueText}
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
  return new Date(ts).toLocaleString('zh-CN', {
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
    const reason = errorText ? `（上次刷新失败：${errorText}）` : '（当前为本地缓存数据）';
    return {
      isStale: true,
      message: `已显示缓存额度${reason}`,
      updatedAtLabel,
    };
  }

  return {
    isStale: Boolean(status.quotaStale),
    message: errorText ? `配额刷新失败：${errorText}` : '当前配额缓存已过期，请点击刷新额度重试。',
    updatedAtLabel,
  };
}

export function QuotaStaleBanner({ notice }: { readonly notice: QuotaNotice }) {
  return (
    <div className="mbot-eng-quota-stale" role="status">
      <AlertTriangle size={13} className="mbot-eng-quota-stale__icon" aria-hidden="true" />
      <span className="mbot-eng-quota-stale__text">{notice.message}</span>
      {notice.updatedAtLabel ? (
        <span className="mbot-eng-quota-stale__time">{`缓存时间 ${notice.updatedAtLabel}`}</span>
      ) : null}
    </div>
  );
}
