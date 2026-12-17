/**
 * Purpose: Compact mobile-ready sidebar usage strip displaying quota remaining %, active sessions, and today's tokens.
 * Context: Embedded optionally above SidebarFooterBar when usageSummary is supplied without inflating desktop footer density.
 * Exports/Usage: Export MobileSidebarUsageSummary, MobileSidebarUsageStripProps, formatCompactUsageTokens, resolveUsageTone, and MobileSidebarUsageStrip.
 * Prerequisites: React 19, ../settings/usage/usageFormatters.ts, tokens.css custom properties.
 */
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';
import { formatCompactTokens } from '../settings/usage/usageFormatters.ts';

export interface MobileSidebarUsageSummary {
  remainingPercent?: number | null;
  activeSessions?: number;
  totalTokensToday?: number;
  label?: string;
}

export interface MobileSidebarUsageStripProps {
  summary?: MobileSidebarUsageSummary | null;
  onClick?: () => void;
}

export type MobileUsageTone = 'ok' | 'warn' | 'danger';

export function formatCompactUsageTokens(tokens: number): string {
  return formatCompactTokens(tokens);
}

export function resolveUsageTone(remainingPercent?: number | null): MobileUsageTone {
  if (remainingPercent === null || remainingPercent === undefined || !Number.isFinite(remainingPercent)) return 'ok';
  if (remainingPercent <= 10) return 'danger';
  if (remainingPercent <= 30) return 'warn';
  return 'ok';
}

function resolveToneColor(tone: MobileUsageTone): string {
  if (tone === 'danger') return 'var(--status-danger)';
  if (tone === 'warn') return 'var(--status-warn)';
  return 'var(--status-ok)';
}

function clampPercent(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

const STRIP_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  padding: '5px 10px',
  borderTop: '1px solid var(--border-subtle)',
  backgroundColor: 'var(--bg-sidebar)',
  color: 'var(--text-secondary)',
  fontSize: '11.5px',
  lineHeight: 1.3,
};

function UsageStripBody({ summary, tone, remainingPct }: {
  summary: MobileSidebarUsageSummary;
  tone: MobileUsageTone;
  remainingPct: number | null;
}) {
  const { t } = useTranslation('sidebar');
  const toneColor = resolveToneColor(tone);
  const tokensText = typeof summary.totalTokensToday === 'number' && Number.isFinite(summary.totalTokensToday)
    ? `${formatCompactUsageTokens(summary.totalTokensToday)} tok`
    : null;
  const sessionsText = typeof summary.activeSessions === 'number' && Number.isFinite(summary.activeSessions)
    ? t('usageStrip.activeSessions', { count: Math.max(0, Math.trunc(summary.activeSessions)) })
    : null;
  const primaryLabel = summary.label?.trim() || t('usageStrip.defaultLabel');

  return (
    <>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span aria-hidden="true" style={{ width: '6px', height: '6px', borderRadius: 'var(--radius-full)', backgroundColor: toneColor, flexShrink: 0 }} />
        <span style={{ color: 'var(--text-primary)', fontWeight: 'var(--weight-medium)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {primaryLabel}
        </span>
      </span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexShrink: 0, fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>
        {remainingPct !== null ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: toneColor }}>
            <span style={{ width: '28px', height: '4px', borderRadius: 'var(--radius-full)', backgroundColor: 'var(--bg-chip)', overflow: 'hidden', display: 'inline-block' }}>
              <span style={{ display: 'block', width: `${remainingPct}%`, height: '100%', backgroundColor: toneColor }} />
            </span>
            <span>{remainingPct}%</span>
          </span>
        ) : null}
        {tokensText ? <span>{tokensText}</span> : null}
        {sessionsText ? <span>{sessionsText}</span> : null}
      </span>
    </>
  );
}

export function MobileSidebarUsageStrip({ summary, onClick }: MobileSidebarUsageStripProps) {
  if (!summary) return null;
  const tone = resolveUsageTone(summary.remainingPercent);
  const remainingPct = clampPercent(summary.remainingPercent);
  const body = <UsageStripBody summary={summary} tone={tone} remainingPct={remainingPct} />;
  if (onClick) {
    return (
      <button
        type="button"
        className="mbot-mobile-usage-strip"
        data-testid="mobile-sidebar-usage-strip"
        data-tone={tone}
        onClick={onClick}
        style={{ ...STRIP_STYLE, width: '100%', borderLeft: 'none', borderRight: 'none', borderBottom: 'none', cursor: 'pointer', textAlign: 'left' }}
      >
        {body}
      </button>
    );
  }
  return (
    <div className="mbot-mobile-usage-strip" data-testid="mobile-sidebar-usage-strip" data-tone={tone} style={STRIP_STYLE}>
      {body}
    </div>
  );
}
