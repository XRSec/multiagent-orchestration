/**
 * Purpose: Unified Available Models Catalog overview table in Settings -> 模型供应商 with refresh & engine filters.
 * Context: Orders regular direct models before Orchestrator (Carbon/Neon/Argon) models and merges Claude available models.
 * Exports/Usage: Export ModelsCatalogTable from './ModelsCatalogTable.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../model-selector/index.ts.
 */
import { useMemo, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { Badge, Button, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { CatalogModelEntry, HarnessId } from '../../types/index.ts';
import { EFFORT_META, resolveEffectiveCatalog, sortCatalogModels } from '../model-selector/index.ts';
import { resolveActiveCustomProviderName } from '../model-selector/modelSelectorModel.ts';
import { isClaudeHarnessAvailable, shouldShowClaudeCatalogTab } from './providerAvailability.ts';

function ModelCatalogRow({ model }: { model: CatalogModelEntry }) {
  const sourceLabel = model.providerName || (model.engine === 'agy' ? 'Antigravity' : 'Claude Code');
  return (
    <tr className={model.available ? '' : 'mbot-mcat-row--offline'}>
      <td>
        <div className="mbot-mcat-name-cell">
          <span className="mbot-mcat-name">{model.name}</span>
          {model.isOrchestrator ? (
            <Badge tone="info" size="xs"><Sparkles size={10} /><span>Orchestrator</span></Badge>
          ) : null}
          {model.supportsUltracode ? (
            <Badge tone="thinking" size="xs">⚡ Ultracode</Badge>
          ) : null}
        </div>
      </td>
      <td><code className="mbot-mcat-id">{model.id}</code></td>
      <td>
        <Badge tone={model.engine === 'claude-code' ? 'thinking' : 'accent'} size="xs">
          {sourceLabel}
        </Badge>
      </td>
      <td>
        <div className="mbot-mcat-efforts">
          {model.effortLevels.map((lvl) => (
            <Badge key={lvl} tone={lvl === model.defaultEffort ? 'outline' : 'neutral'} size="xs" mono>
              {EFFORT_META[lvl]?.short ?? lvl}
            </Badge>
          ))}
        </div>
      </td>
      <td>
        <Badge tone={model.available ? 'ok' : 'neutral'} size="xs">
          {model.available ? '可用' : '未就绪'}
        </Badge>
      </td>
    </tr>
  );
}

interface ModelsCatalogHeaderProps {
  modelCount: number;
  engineFilterOptions: readonly SegmentedOption<HarnessId | 'all'>[];
  engineFilter: HarnessId | 'all';
  onFilterChange: (value: HarnessId | 'all') => void;
  loading: boolean;
  onRefresh: () => void;
}

function ModelsCatalogHeader({
  modelCount,
  engineFilterOptions,
  engineFilter,
  onFilterChange,
  loading,
  onRefresh,
}: ModelsCatalogHeaderProps) {
  return (
    <div className="mbot-settings-card__head mbot-mcat-head">
      <div>
        <h3 className="mbot-settings-card__title">可用模型目录 ({modelCount})</h3>
        <p className="mbot-settings-card__desc">常规直连模型优先排列，Orchestrator 编排模型置于尾部，合并展示 Antigravity 与当前已启用提供商的可用模型及推理强度档位。</p>
      </div>
      <div className="mbot-mcat-controls">
        <SegmentedControl size="xs" ariaLabel="模型引擎筛选" options={engineFilterOptions} value={engineFilter} onChange={onFilterChange} />
        <Button type="button" variant="secondary" size="sm" loading={loading} onClick={onRefresh}>
          {!loading ? <RefreshCw size={13} /> : null}<span>刷新模型列表</span>
        </Button>
      </div>
    </div>
  );
}

function ModelsCatalogBody({ models }: { models: readonly CatalogModelEntry[] }) {
  return (
    <div className="mbot-mcat-table-wrap">
      <table className="mbot-mcat-table">
        <thead><tr><th>模型名称</th><th>Model ID</th><th>归属提供商 / 引擎</th><th>支持的推理强度</th><th>状态</th></tr></thead>
        <tbody>
          {models.length === 0 ? (
            <tr>
              <td colSpan={5} className="mbot-mcat-empty">
                暂无可用模型。若已启用自定义提供商，请在提供商配置中添加或拉取模型后刷新目录。
              </td>
            </tr>
          ) : (
            models.map((m) => <ModelCatalogRow key={`${m.engine}:${m.id}`} model={m} />)
          )}
        </tbody>
      </table>
    </div>
  );
}

export function ModelsCatalogTable() {
  const catalog = useDaemonStore((s) => s.modelsCatalog);
  const loading = useDaemonStore((s) => s.modelsLoading);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const [engineFilter, setEngineFilter] = useState<HarnessId | 'all'>('all');
  const [refreshErr, setRefreshErr] = useState<string | null>(null);
  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const allModels = useMemo(() => {
    const resolved = resolveEffectiveCatalog(catalog);
    return claudeAvailable ? resolved : resolved.filter((m) => m.engine !== 'claude-code');
  }, [catalog, claudeAvailable]);
  const showClaudeTab = useMemo(
    () => shouldShowClaudeCatalogTab(claudeAvailable, allModels),
    [claudeAvailable, allModels],
  );
  const effectiveFilter: HarnessId | 'all' = !showClaudeTab && engineFilter === 'claude-code' ? 'all' : engineFilter;
  const models = useMemo(() => sortCatalogModels(allModels, effectiveFilter), [allModels, effectiveFilter]);
  const customProviderName = useMemo(
    () => resolveActiveCustomProviderName(claudeProviders, activeClaudeProviderId, catalog.models),
    [claudeProviders, activeClaudeProviderId, catalog.models],
  );
  const engineFilterOptions: readonly SegmentedOption<HarnessId | 'all'>[] = useMemo(() => {
    const opts: SegmentedOption<HarnessId | 'all'>[] = [
      { value: 'all', label: '全部引擎' },
      { value: 'agy', label: 'Antigravity' },
    ];
    if (showClaudeTab) opts.push({ value: 'claude-code', label: customProviderName ?? 'Claude Code' });
    return opts;
  }, [showClaudeTab, customProviderName]);

  const handleRefresh = async (): Promise<void> => {
    setRefreshErr(null);
    try { await daemonStore.refreshModelsCatalog(true); }
    catch (err) { setRefreshErr(err instanceof Error ? err.message : '刷新模型列表失败。'); }
  };

  return (
    <section className="mbot-settings-card" aria-label="可用模型总览表">
      <ModelsCatalogHeader
        modelCount={models.length}
        engineFilterOptions={engineFilterOptions}
        engineFilter={effectiveFilter}
        onFilterChange={setEngineFilter}
        loading={loading}
        onRefresh={() => void handleRefresh()}
      />
      {refreshErr ? <div className="mbot-eng-feedback mbot-eng-feedback--danger">{refreshErr}</div> : null}
      <ModelsCatalogBody models={models} />
    </section>
  );
}
