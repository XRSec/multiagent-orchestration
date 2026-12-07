/**
 * Purpose: Cindy-style Left Rail master list for Model Providers (active/configured providers, Antigravity, collapsible inactive providers, and pinned actions).
 * Context: Left column of the 2-pane Master-Detail layout in EnginesSettingsSection.
 * Exports/Usage: Export ProviderRailSidebar from './ProviderRailSidebar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./claudeProviderModel.ts, ./providerSplitModel.ts.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, Plus, Sparkles } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import type {
  ClaudeLocalProviderSummary,
  ClaudeProviderProfile,
  EngineRuntimeStatus,
} from '../../types/index.ts';
import { countEnabledClaudeModels } from './claudeProviderModel.ts';
import {
  SMART_ROUTES_SELECTION,
  isAntigravityConfigured,
  isProviderSelectionMatch,
  isSmartRoutesSelection,
  partitionCustomProvidersForRail,
  resolveProviderBadgeInitial,
  type ProviderSelection,
} from './providerSplitModel.ts';

function SmartRoutesRailRow({
  routeCount,
  selected,
  onSelect,
}: {
  readonly routeCount: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={`mbot-pr-item${selected ? ' mbot-pr-item--selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="mbot-pr-avatar mbot-pr-avatar--routes" aria-hidden="true"><Sparkles size={15} /></span>
      <span className="mbot-pr-item__body">
        <span className="mbot-pr-item__top"><span className="mbot-pr-item__name">✨ 智能路由</span></span>
        <span className="mbot-pr-item__sub">{routeCount > 0 ? `${routeCount} 条路由` : '多来源回退'}</span>
      </span>
    </button>
  );
}

function CustomProviderRailRow({
  profile,
  active,
  selected,
  onSelect,
}: {
  readonly profile: ClaudeProviderProfile;
  readonly active: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const counts = countEnabledClaudeModels(profile.models);
  const initial = resolveProviderBadgeInitial(profile.name);
  return (
    <button
      type="button"
      className={`mbot-pr-item${selected ? ' mbot-pr-item--selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="mbot-pr-avatar" aria-hidden="true">{initial}</span>
      <span className="mbot-pr-item__body">
        <span className="mbot-pr-item__top"><span className="mbot-pr-item__name">{profile.name}</span></span>
        <span className="mbot-pr-item__sub">{`${counts.enabled}/${counts.total} 个模型`}</span>
      </span>
      <span className={`mbot-pr-dot${active ? ' mbot-pr-dot--active' : ''}`} title={active ? '使用中' : '未激活'} aria-label={active ? '使用中' : '未激活'} />
    </button>
  );
}

function AntigravityRailRow({
  agyStatus,
  modelCounts,
  selected,
  onSelect,
}: {
  readonly agyStatus: EngineRuntimeStatus;
  readonly modelCounts: { readonly enabled: number; readonly total: number };
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const configured = isAntigravityConfigured(agyStatus);
  const subLabel = !configured
    ? '未配置'
    : modelCounts.total > 0
      ? `已启用 ${modelCounts.enabled}/${modelCounts.total}`
      : (agyStatus.email || '已配置');
  return (
    <button
      type="button"
      className={`mbot-pr-item${selected ? ' mbot-pr-item--selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="mbot-pr-avatar mbot-pr-avatar--agy" aria-hidden="true">A</span>
      <span className="mbot-pr-item__body">
        <span className="mbot-pr-item__top">
          <span className="mbot-pr-item__name">Antigravity</span>
          <Badge tone="neutral" size="xs">插件</Badge>
        </span>
        <span className="mbot-pr-item__sub">{subLabel}</span>
      </span>
      <span className={`mbot-pr-dot${configured ? ' mbot-pr-dot--active' : ''}`} title={configured ? '已配置' : '未配置'} aria-label={configured ? '已配置' : '未配置'} />
    </button>
  );
}

function InactiveProvidersCollapse({
  providers,
  activeProviderId,
  selection,
  onSelect,
}: {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
  readonly selection: ProviderSelection;
  readonly onSelect: (next: ProviderSelection) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (providers.length === 0) return null;
  const hasSelectedInside = providers.some((p) => isProviderSelectionMatch(selection, { providerId: p.id }));
  const open = expanded || hasSelectedInside;

  return (
    <div className="mbot-pr-inactive-group">
      <button type="button" className="mbot-pr-inactive-toggle" aria-expanded={open} onClick={() => setExpanded((v) => !v)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{`已停用 / 未激活 (${providers.length})`}</span>
      </button>
      {open ? (
        <div className="mbot-pr-inactive-list">
          {providers.map((p) => (
            <CustomProviderRailRow
              key={p.id}
              profile={p}
              active={p.id === activeProviderId}
              selected={isProviderSelectionMatch(selection, { providerId: p.id })}
              onSelect={() => onSelect({ providerId: p.id })}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function LocalConfigDetectedCard({
  localProviders,
  busy,
  onQuickImport,
}: {
  readonly localProviders: readonly ClaudeLocalProviderSummary[];
  readonly busy: boolean;
  readonly onQuickImport: (item: ClaudeLocalProviderSummary) => void;
}) {
  if (localProviders.length === 0) return null;
  const primary = localProviders[0];
  return (
    <div className="mbot-providers-rail__local">
      <div className="mbot-providers-rail__local-head">
        <span className="mbot-providers-rail__local-title">检测到本机配置</span>
        <span className="mbot-providers-rail__local-meta">{primary.name} ({localProviders.length})</span>
      </div>
      <Button type="button" variant="secondary" size="xs" loading={busy} onClick={() => onQuickImport(primary)}>
        <span>使用本机配置</span>
      </Button>
    </div>
  );
}

function RailFooterActions({
  selection,
  onSelect,
}: {
  readonly selection: ProviderSelection;
  readonly onSelect: (next: ProviderSelection) => void;
}) {
  return (
    <div className="mbot-providers-rail__footer">
      <button type="button" className={`mbot-providers-rail__action-btn${selection === 'create' ? ' mbot-providers-rail__action-btn--active' : ''}`} onClick={() => onSelect('create')}>
        <Plus size={13} /><span>添加供应商</span>
      </button>
      <button type="button" className={`mbot-providers-rail__action-btn${selection === 'import' ? ' mbot-providers-rail__action-btn--active' : ''}`} onClick={() => onSelect('import')}>
        <Download size={13} /><span>从本地应用导入</span>
      </button>
    </div>
  );
}

interface ProviderRailSidebarProps {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
  readonly agyStatus: EngineRuntimeStatus;
  readonly agyModelCounts: { readonly enabled: number; readonly total: number };
  readonly localProviders: readonly ClaudeLocalProviderSummary[];
  readonly selection: ProviderSelection;
  readonly smartRoutesCount?: number;
  readonly quickImporting: boolean;
  readonly onSelect: (next: ProviderSelection) => void;
  readonly onQuickImportLocal: (item: ClaudeLocalProviderSummary) => void;
}

export function ProviderRailSidebar(props: ProviderRailSidebarProps) {
  const { mainProviders, inactiveProviders } = useMemo(
    () => partitionCustomProvidersForRail(props.providers, props.activeProviderId),
    [props.providers, props.activeProviderId],
  );
  return (
    <aside className="mbot-providers-rail" aria-label="模型供应商列表">
      <div className="mbot-providers-rail__top">
        <div className="mbot-providers-rail__list" role="list">
          <SmartRoutesRailRow routeCount={props.smartRoutesCount ?? 0} selected={isSmartRoutesSelection(props.selection)} onSelect={() => props.onSelect(SMART_ROUTES_SELECTION)} />
          <div className="mbot-providers-rail__divider" aria-hidden="true" />
          {mainProviders.map((p) => (
            <CustomProviderRailRow key={p.id} profile={p} active={p.id === props.activeProviderId} selected={isProviderSelectionMatch(props.selection, { providerId: p.id })} onSelect={() => props.onSelect({ providerId: p.id })} />
          ))}
          <AntigravityRailRow agyStatus={props.agyStatus} modelCounts={props.agyModelCounts} selected={props.selection === 'agy'} onSelect={() => props.onSelect('agy')} />
          <InactiveProvidersCollapse providers={inactiveProviders} activeProviderId={props.activeProviderId} selection={props.selection} onSelect={props.onSelect} />
        </div>
        <LocalConfigDetectedCard localProviders={props.localProviders} busy={props.quickImporting} onQuickImport={props.onQuickImportLocal} />
      </div>
      <RailFooterActions selection={props.selection} onSelect={props.onSelect} />
    </aside>
  );
}
