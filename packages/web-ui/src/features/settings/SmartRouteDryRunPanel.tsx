/**
 * Purpose: Read-only「试一下」Smart Route dry-run attribution preview component and state hook.
 * Context: Used inline in SmartRoutesDetailPane route rows and inside SmartRouteEditor when editing saved routes.
 * Exports/Usage: Export SmartRouteDryRunPanel, SmartRouteDryRunCard, and useSmartRouteDryRun from './SmartRouteDryRunPanel.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./providerAvailability.ts, ./smartRouteTopologyModel.ts.
 */
import { useCallback, useEffect, useState } from 'react';
import { Play, X } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { SmartRouteDryRunResult, SmartRouteSourceTier } from '../../types/index.ts';
import { inferDefaultSmartRouteSourceTier } from './providerAvailability.ts';
import { formatSmartRoutePriorityLabel } from './smartRoutePriorityModel.ts';
import {
  classifyQuotaTone,
  formatSmartRouteStrategyLabel,
  formatSmartRouteTierLabel,
} from './smartRouteTopologyModel.ts';
import './smartRouteTopology.css';

export interface SmartRouteDryRunState {
  readonly loading: boolean;
  readonly result: SmartRouteDryRunResult | null;
  readonly error: string | null;
  readonly run: () => Promise<void>;
  readonly clear: () => void;
}

export function useSmartRouteDryRun(
  routeId: string | null | undefined,
  resetKey: string,
  dryRunFn: (id: string) => Promise<SmartRouteDryRunResult> = (id) => daemonStore.dryRunSmartRoute(id),
): SmartRouteDryRunState {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SmartRouteDryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setResult(null);
    setError(null);
  }, [routeId, resetKey]);

  const clear = useCallback(() => {
    setResult(null);
    setError(null);
  }, []);

  const run = useCallback(async () => {
    if (!routeId) return;
    setLoading(true);
    setError(null);
    try {
      const next = await dryRunFn(routeId);
      setResult(next);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : '路由试算失败。');
    } finally {
      setLoading(false);
    }
  }, [routeId, dryRunFn]);

  return { loading, result, error, run, clear };
}

function resolveProviderDisplay(engine: string, providerName?: string): string {
  if (providerName?.trim()) return providerName.trim();
  return engine === 'agy' ? 'Antigravity' : 'Claude Code';
}

function SkippedSourcesList({
  skippedSources,
}: {
  readonly skippedSources: SmartRouteDryRunResult['skippedSources'];
}) {
  if (skippedSources.length === 0) return null;
  return (
    <div className="mbot-sr-dryrun-skipped">
      <span>未选用 / 跳过来源：</span>
      {skippedSources.map((item) => (
        <div key={item.sourceKey} className="mbot-sr-dryrun-skipped__item">
          <span className={`mbot-srt-tag mbot-srt-tag--tier-${item.tier}`}>{formatSmartRouteTierLabel(item.tier)}</span>
          <span>{resolveProviderDisplay(item.engine, item.providerName)}</span>
          <code>{item.modelId}</code>
          <span>{`· ${item.reason}`}</span>
        </div>
      ))}
    </div>
  );
}

function SelectedSourceRow({ result }: { readonly result: SmartRouteDryRunResult }) {
  const source = result.selectedSource;
  const presetBadge =
    result.priorityPreset || result.strategy === 'auto' ? (
      <Badge tone="neutral" size="xs" data-testid="dryrun-priority-preset">
        {formatSmartRoutePriorityLabel(result.priorityPreset)}
      </Badge>
    ) : null;
  if (!source) {
    return (
      <div className="mbot-sr-dryrun-card__row">
        <Badge tone="warn" size="xs">暂无可用来源</Badge>
        <span className={`mbot-srt-tag mbot-srt-tag--${result.strategy}`}>{formatSmartRouteStrategyLabel(result.strategy)}</span>
        {presetBadge}
      </div>
    );
  }
  const tier: SmartRouteSourceTier = result.selectedTier ?? inferDefaultSmartRouteSourceTier(source);
  const providerDisplay = resolveProviderDisplay(source.engine, source.providerName);
  return (
    <div className="mbot-sr-dryrun-card__row">
      <span className="mbot-sr-dryrun-card__label">本次将选</span>
      <span className={`mbot-srt-tag mbot-srt-tag--tier-${tier}`}>{formatSmartRouteTierLabel(tier)}</span>
      <Badge tone="info" size="xs">{providerDisplay}</Badge>
      <code className="mbot-sr-dryrun-card__model">{source.modelId}</code>
      <span className={`mbot-srt-tag mbot-srt-tag--${result.strategy}`}>{formatSmartRouteStrategyLabel(result.strategy)}</span>
      {presetBadge}
    </div>
  );
}

function SelectedAccountRow({ account }: { readonly account: SmartRouteDryRunResult['selectedAccount'] }) {
  if (!account) return null;
  const accountLabel = account.email?.trim() || account.label?.trim() || account.id;
  const remaining = typeof account.remainingPercent === 'number' ? Math.round(account.remainingPercent) : null;
  const quotaTone = classifyQuotaTone(remaining);
  return (
    <div className="mbot-sr-dryrun-card__row">
      <span className="mbot-sr-dryrun-card__label">命中账号</span>
      <span>{accountLabel}</span>
      {remaining !== null ? (
        <span className={`mbot-srt-quota mbot-srt-quota--${quotaTone}`}>{`余 ${remaining}%`}</span>
      ) : null}
    </div>
  );
}

export function SmartRouteDryRunCard({
  result,
  error,
  notice,
  inline = false,
  onClear,
}: {
  readonly result: SmartRouteDryRunResult | null;
  readonly error: string | null;
  readonly notice?: string | null;
  readonly inline?: boolean;
  readonly onClear?: () => void;
}) {
  if (!result && !error) return null;
  return (
    <div className={`mbot-sr-dryrun-wrap${inline ? ' mbot-sr-dryrun-wrap--inline' : ''}`}>
      {error ? <div className="mbot-eng-feedback mbot-eng-feedback--danger" role="alert">{error}</div> : null}
      {result ? (
        <div className="mbot-sr-dryrun-card" role="status" aria-label="路由试算结果">
          <div className="mbot-sr-dryrun-bar">
            <SelectedSourceRow result={result} />
            {onClear ? (
              <button type="button" className="mbot-sr-icon-btn" aria-label="收起试算结果" onClick={onClear}>
                <X size={12} />
              </button>
            ) : null}
          </div>
          <SelectedAccountRow account={result.selectedAccount} />
          {result.selectionReason ? (
            <p className="mbot-sr-dryrun-card__explain" data-testid="dryrun-selection-reason">
              {`调度依据：${result.selectionReason}`}
            </p>
          ) : null}
          <p className="mbot-sr-dryrun-card__explain">{result.explanation}</p>
          {notice ? <p className="mbot-sr-strategy-hint">{notice}</p> : null}
          <SkippedSourcesList skippedSources={result.skippedSources} />
        </div>
      ) : null}
    </div>
  );
}

export function SmartRouteDryRunPanel({
  routeId,
  resetKey,
  notice,
  disabled = false,
}: {
  readonly routeId: string;
  readonly resetKey: string;
  readonly notice?: string | null;
  readonly disabled?: boolean;
}) {
  const dryRun = useSmartRouteDryRun(routeId, resetKey);
  return (
    <div className="mbot-sr-dryrun-wrap">
      <div className="mbot-sr-dryrun-bar">
        <span className="mbot-sr-strategy-hint">按当前账号池余量与来源状态模拟选择结果（只读，不发起真实请求）。</span>
        <button
          type="button"
          className="mbot-sr-try-btn"
          disabled={disabled || dryRun.loading}
          onClick={() => void dryRun.run()}
        >
          <Play size={11} />
          <span>{dryRun.loading ? '试算中...' : '试一下'}</span>
        </button>
      </div>
      <SmartRouteDryRunCard result={dryRun.result} error={dryRun.error} notice={notice} onClear={dryRun.clear} />
    </div>
  );
}
