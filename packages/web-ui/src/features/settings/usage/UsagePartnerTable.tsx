/**
 * Purpose: Expandable Partner & Subagent Token Usage breakdown table with direct-vs-subagent ratio strip.
 * Context: Mounted as the first tab ('按伙伴') inside UsageBreakdownTable to attribute main and subagent consumption.
 * Exports/Usage: Export UsagePartnerTable and UsagePartnerTableProps from './UsagePartnerTable.tsx'.
 * Prerequisites: React 19, lucide-react, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, memo, useCallback, useState } from 'react';
import type {
  UsageMetricMode,
  UsagePartnerBreakdownRow,
  UsagePartnerSubagentRow,
  UsageSubagentTotalsSummary,
} from '../../../types/index.ts';
import { formatCompactTokens, formatPercent, formatUsd } from './usageFormatters.ts';

export interface UsagePartnerTableProps {
  readonly partners: readonly UsagePartnerBreakdownRow[];
  readonly subagentTotals: UsageSubagentTotalsSummary;
  readonly metric: UsageMetricMode;
  readonly defaultExpandedPartnerIds?: readonly string[];
}

function SubagentOverviewStrip({
  totals,
  metric,
}: {
  readonly totals: UsageSubagentTotalsSummary;
  readonly metric: UsageMetricMode;
}) {
  if (totals.subagentTokens <= 0) return null;
  const subPct = Math.max(2, Math.min(98, totals.subagentTokenShare * 100));
  const directPct = Math.max(0, 100 - subPct);
  const directText = metric === 'cost' ? formatUsd(totals.directCostUsd) : formatCompactTokens(totals.directTokens);
  const subText = metric === 'cost' ? formatUsd(totals.subagentCostUsd) : formatCompactTokens(totals.subagentTokens);

  return (
    <div className="mbot-usage-subagent-strip" data-testid="usage-subagent-ratio-bar">
      <div className="mbot-usage-subagent-strip__head">
        <span className="mbot-usage-subagent-strip__legend">
          <span className="mbot-usage-dot mbot-usage-dot--agy" aria-hidden="true" />
          <span>主会话 {directText} ({totals.directSessions})</span>
        </span>
        <span className="mbot-usage-subagent-strip__legend">
          <span className="mbot-usage-dot mbot-usage-dot--claude" aria-hidden="true" />
          <span>子代理 {subText} ({totals.subagentSessions}) · 占比 {formatPercent(totals.subagentTokenShare)}</span>
        </span>
      </div>
      <div className="mbot-usage-share__track" aria-hidden="true">
        {directPct > 0 ? (
          <span className="mbot-usage-share__segment" style={{ width: `${directPct.toFixed(1)}%`, backgroundColor: 'var(--focus-ring)' }} />
        ) : null}
        <span className="mbot-usage-share__segment" style={{ width: `${subPct.toFixed(1)}%`, backgroundColor: 'var(--accent-thinking)' }} />
      </div>
    </div>
  );
}

function PartnerSubagentDetailRow({
  partnerId,
  sub,
}: {
  readonly partnerId: string;
  readonly sub: UsagePartnerSubagentRow;
}) {
  const kindLabel = sub.kind === 'managed' ? '托管' : '原生';
  const kindClass = sub.kind === 'managed' ? 'mbot-usage-badge--managed' : 'mbot-usage-badge--native';
  return (
    <tr className="mbot-usage-subagent-row" data-testid={`usage-subagent-row-${partnerId}-${sub.kind}-${sub.role}`}>
      <td className="mbot-usage-table__primary-cell mbot-usage-subagent-row__cell">
        <div className="mbot-usage-table__name-row">
          <span className="mbot-usage-subagent-branch" aria-hidden="true">↳</span>
          <span className="mbot-usage-subagent-row__name">{sub.role}</span>
          <span className={`mbot-usage-badge ${kindClass}`}>{kindLabel}</span>
          <span className="mbot-usage-partner-id mbot-usage-tabular">{formatPercent(sub.tokenShare)}</span>
        </div>
      </td>
      <td className="mbot-usage-num mbot-usage-tabular">{sub.sessions}</td>
      <td className="mbot-usage-num mbot-usage-tabular">—</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(sub.totalTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatPercent(sub.cacheHitRate)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(sub.totalTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatUsd(sub.costUsd)}</td>
    </tr>
  );
}

function PartnerRowPrimaryCell({
  row,
  metric,
  expanded,
}: {
  readonly row: UsagePartnerBreakdownRow;
  readonly metric: UsageMetricMode;
  readonly expanded: boolean;
}) {
  const share = metric === 'cost' ? row.costShare : row.tokenShare;
  const barPct = `${Math.max(share > 0 ? 2 : 0, Math.min(100, share * 100)).toFixed(1)}%`;
  const expandable = row.subagents.length > 0;
  return (
    <td className="mbot-usage-table__primary-cell">
      <div className="mbot-usage-table__name-row">
        {expandable ? (
          <span className="mbot-usage-partner-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        ) : (
          <span className="mbot-usage-partner-chevron mbot-usage-partner-chevron--empty" aria-hidden="true" />
        )}
        <span className="mbot-usage-table__name">{row.partnerName}</span>
        {row.isUnassigned ? (
          <span className="mbot-usage-badge">未归属</span>
        ) : (
          <span className="mbot-usage-partner-id">@{row.partnerId}</span>
        )}
      </div>
      <div className="mbot-usage-mini-bar" aria-hidden="true">
        <span className="mbot-usage-mini-bar__fill" style={{ width: barPct }} />
      </div>
      {row.subagentTokens > 0 ? (
        <div className="mbot-usage-partner-split mbot-usage-tabular">
          主会话 {formatCompactTokens(row.directTokens)} ({row.directSessions}) · 子代理 {formatCompactTokens(row.subagentTokens)} ({row.subagentSessions}) · 子代理占比 {formatPercent(row.subagentTokenShare)}
        </div>
      ) : null}
    </td>
  );
}

function PartnerSummaryRow({
  row,
  metric,
  expanded,
  onToggle,
}: {
  readonly row: UsagePartnerBreakdownRow;
  readonly metric: UsageMetricMode;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const expandable = row.subagents.length > 0;
  return (
    <tr
      className={expandable ? 'mbot-usage-partner-row mbot-usage-partner-row--expandable' : 'mbot-usage-partner-row'}
      data-testid={`usage-partner-row-${row.partnerId}`}
      aria-expanded={expandable ? expanded : undefined}
      onClick={expandable ? onToggle : undefined}
    >
      <PartnerRowPrimaryCell row={row} metric={metric} expanded={expanded} />
      <td className="mbot-usage-num mbot-usage-tabular">{row.sessions}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(row.directTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">
        {row.subagentTokens > 0 ? formatCompactTokens(row.subagentTokens) : '—'}
      </td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatPercent(row.cacheHitRate)}</td>
      <td className="mbot-usage-num mbot-usage-tabular mbot-usage-table__strong">{formatCompactTokens(row.totalTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular mbot-usage-table__strong">{formatUsd(row.costUsd)}</td>
    </tr>
  );
}

function PartnerTableBody({
  partners,
  metric,
  expandedIds,
  onToggle,
}: {
  readonly partners: readonly UsagePartnerBreakdownRow[];
  readonly metric: UsageMetricMode;
  readonly expandedIds: ReadonlySet<string>;
  readonly onToggle: (partnerId: string) => void;
}) {
  return (
    <tbody>
      {partners.map((row) => {
        const expanded = expandedIds.has(row.partnerId);
        return (
          <Fragment key={row.partnerId}>
            <PartnerSummaryRow
              row={row}
              metric={metric}
              expanded={expanded}
              onToggle={() => onToggle(row.partnerId)}
            />
            {expanded
              ? row.subagents.map((sub) => (
                  <PartnerSubagentDetailRow
                    key={`${row.partnerId}:${sub.kind}:${sub.role}`}
                    partnerId={row.partnerId}
                    sub={sub}
                  />
                ))
              : null}
          </Fragment>
        );
      })}
    </tbody>
  );
}

export const UsagePartnerTable = memo(function UsagePartnerTable({
  partners,
  subagentTotals,
  metric,
  defaultExpandedPartnerIds,
}: UsagePartnerTableProps) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedPartnerIds ?? []),
  );

  const togglePartner = useCallback((partnerId: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(partnerId)) next.delete(partnerId);
      else next.add(partnerId);
      return next;
    });
  }, []);

  if (partners.length === 0) {
    return <div className="mbot-usage-table-empty">当前筛选条件下暂无使用记录</div>;
  }

  return (
    <div className="mbot-usage-partner-wrap" data-testid="usage-partner-table">
      <SubagentOverviewStrip totals={subagentTotals} metric={metric} />
      <div className="mbot-usage-table-wrap">
        <table className="mbot-usage-table">
          <thead>
            <tr>
              <th>伙伴</th>
              <th className="mbot-usage-num">会话数</th>
              <th className="mbot-usage-num">直属</th>
              <th className="mbot-usage-num">子代理</th>
              <th className="mbot-usage-num">缓存命中率</th>
              <th className="mbot-usage-num">总计</th>
              <th className="mbot-usage-num">预估费用</th>
            </tr>
          </thead>
          <PartnerTableBody partners={partners} metric={metric} expandedIds={expandedIds} onToggle={togglePartner} />
        </table>
      </div>
    </div>
  );
});
