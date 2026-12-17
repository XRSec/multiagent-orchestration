/**
 * Purpose: Cindy-style Left Rail master list for Model Providers (active/configured providers, Antigravity, collapsible inactive providers, and pinned actions).
 * Context: Left column of the 2-pane Master-Detail layout in EnginesSettingsSection.
 * Exports/Usage: Export ProviderRailSidebar from './ProviderRailSidebar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./claudeProviderModel.ts, ./providerSplitModel.ts.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, Plus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import type {
  AgyApiProviderProfile,
  ClaudeLocalProviderSummary,
  ClaudeProviderProfile,
  EngineRuntimeStatus,
} from '../../types/index.ts';
import { countEnabledAgyModels } from './agyApiProviderModel.ts';
import { countEnabledClaudeModels } from './claudeProviderModel.ts';
import {
  SMART_ROUTES_SELECTION,
  isAntigravityConfigured,
  isProviderSelectionMatch,
  isSmartRoutesSelection,
  partitionAgyApiProviders,
  partitionCustomProvidersForRail,
  resolveProviderBadgeInitial,
  type ProviderSelection,
} from './providerSplitModel.ts';
import './providerDetailHeader.css';
import './agyApiProvider.css';

function SmartRoutesRailRow({
  routeCount,
  selected,
  onSelect,
}: {
  readonly routeCount: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <button
      type="button"
      className={`mbot-pr-item${selected ? ' mbot-pr-item--selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="mbot-pr-avatar mbot-pr-avatar--routes" aria-hidden="true"><Sparkles size={15} /></span>
      <span className="mbot-pr-item__body">
        <span className="mbot-pr-item__top"><span className="mbot-pr-item__name">{t('rail.smartRoutesTitle')}</span></span>
        <span className="mbot-pr-item__sub">{routeCount > 0 ? t('rail.smartRoutesCount', { count: routeCount }) : t('rail.smartRoutesFallback')}</span>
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
  const { t } = useTranslation('providers');
  const counts = countEnabledClaudeModels(profile.models);
  const initial = resolveProviderBadgeInitial(profile.name);
  const dotTitle = active ? t('common.status.active') : t('common.status.unactivated');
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
        <span className="mbot-pr-item__sub">{t('common.models.slashCount', { enabled: counts.enabled, total: counts.total })}</span>
      </span>
      <span className={`mbot-pr-dot${active ? ' mbot-pr-dot--active' : ''}`} title={dotTitle} aria-label={dotTitle} />
    </button>
  );
}

function AgyApiProviderRailRow({
  profile,
  selected,
  onSelect,
}: {
  readonly profile: AgyApiProviderProfile;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { t } = useTranslation('providers');
  const counts = countEnabledAgyModels(profile.models);
  const initial = resolveProviderBadgeInitial(profile.name);
  const active = profile.enabled && profile.hasApiKey;
  const subLabel = profile.hasApiKey
    ? t('common.models.slashCount', { enabled: counts.enabled, total: counts.total })
    : t('common.status.missingKey');
  const dotTitle = active ? t('common.status.enabled') : t('common.status.disabled');
  return (
    <button
      type="button"
      className={`mbot-pr-item${selected ? ' mbot-pr-item--selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="mbot-pr-avatar mbot-pr-avatar--agy-api" aria-hidden="true">{initial}</span>
      <span className="mbot-pr-item__body">
        <span className="mbot-pr-item__top">
          <span className="mbot-pr-item__name">{profile.name}</span>
          <Badge tone="neutral" size="xs">Gemini API</Badge>
        </span>
        <span className="mbot-pr-item__sub">{subLabel}</span>
      </span>
      <span className={`mbot-pr-dot${active ? ' mbot-pr-dot--active' : ''}`} title={dotTitle} aria-label={dotTitle} />
    </button>
  );
}

function resolveAntigravityRailMeta(
  agyStatus: EngineRuntimeStatus,
  modelCounts: { readonly enabled: number; readonly total: number },
  accountsCount?: number,
): { readonly configured: boolean; readonly subLabel: string } {
  const hasAccounts = Boolean(accountsCount && accountsCount > 0);
  const configured = isAntigravityConfigured(agyStatus) || hasAccounts;
  if (!configured) return { configured: false, subLabel: i18n.t('providers:common.status.unconfigured') };
  if (hasAccounts) {
    const suffix = modelCounts.total > 0 ? ` · ${modelCounts.enabled}/${modelCounts.total}` : '';
    return { configured: true, subLabel: i18n.t('providers:rail.agyAccountsCount', { count: accountsCount, suffix }) };
  }
  const subLabel = modelCounts.total > 0
    ? i18n.t('providers:rail.agySubEnabled', { enabled: modelCounts.enabled, total: modelCounts.total })
    : (agyStatus.email || i18n.t('providers:common.status.configured'));
  return { configured: true, subLabel };
}

function AntigravityRailRow({
  agyStatus,
  modelCounts,
  accountsCount,
  selected,
  onSelect,
}: {
  readonly agyStatus: EngineRuntimeStatus;
  readonly modelCounts: { readonly enabled: number; readonly total: number };
  readonly accountsCount?: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { t } = useTranslation('providers');
  const { configured, subLabel } = resolveAntigravityRailMeta(agyStatus, modelCounts, accountsCount);
  const dotTitle = configured ? t('common.status.configured') : t('common.status.unconfigured');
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
          <Badge tone="neutral" size="xs">OAuth</Badge>
        </span>
        <span className="mbot-pr-item__sub">{subLabel}</span>
      </span>
      <span className={`mbot-pr-dot${configured ? ' mbot-pr-dot--active' : ''}`} title={dotTitle} aria-label={dotTitle} />
    </button>
  );
}

function InactiveProvidersCollapse({
  providers,
  inactiveAgyApiProviders,
  activeProviderId,
  selection,
  onSelect,
}: {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly inactiveAgyApiProviders: readonly AgyApiProviderProfile[];
  readonly activeProviderId: string | null;
  readonly selection: ProviderSelection;
  readonly onSelect: (next: ProviderSelection) => void;
}) {
  const { t } = useTranslation('providers');
  const [expanded, setExpanded] = useState(false);
  const totalInactive = providers.length + inactiveAgyApiProviders.length;
  if (totalInactive === 0) return null;
  const hasSelectedInside =
    providers.some((p) => isProviderSelectionMatch(selection, { providerId: p.id })) ||
    inactiveAgyApiProviders.some((p) => isProviderSelectionMatch(selection, { kind: 'agy-api', providerId: p.id }));
  const open = expanded || hasSelectedInside;

  return (
    <div className="mbot-pr-inactive-group">
      <button type="button" className="mbot-pr-inactive-toggle" aria-expanded={open} onClick={() => setExpanded((v) => !v)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{t('rail.inactiveGroup', { total: totalInactive })}</span>
      </button>
      {open ? (
        <div className="mbot-pr-inactive-list">
          {providers.map((p) => (
            <CustomProviderRailRow key={p.id} profile={p} active={p.id === activeProviderId} selected={isProviderSelectionMatch(selection, { providerId: p.id })} onSelect={() => onSelect({ providerId: p.id })} />
          ))}
          {inactiveAgyApiProviders.map((p) => (
            <AgyApiProviderRailRow key={p.id} profile={p} selected={isProviderSelectionMatch(selection, { kind: 'agy-api', providerId: p.id })} onSelect={() => onSelect({ kind: 'agy-api', providerId: p.id })} />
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
  const { t } = useTranslation('providers');
  if (localProviders.length === 0) return null;
  const primary = localProviders[0];
  return (
    <div className="mbot-providers-rail__local">
      <div className="mbot-providers-rail__local-head">
        <span className="mbot-providers-rail__local-title">{t('rail.localDetectedTitle')}</span>
        <span className="mbot-providers-rail__local-meta">{primary.name} ({localProviders.length})</span>
      </div>
      <Button type="button" variant="secondary" size="xs" loading={busy} onClick={() => onQuickImport(primary)}>
        <span>{t('rail.useLocalConfig')}</span>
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
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-providers-rail__footer">
      <button type="button" className={`mbot-providers-rail__action-btn${selection === 'create' ? ' mbot-providers-rail__action-btn--active' : ''}`} onClick={() => onSelect('create')}>
        <Plus size={13} /><span>{t('rail.addProvider')}</span>
      </button>
      <button type="button" className={`mbot-providers-rail__action-btn${selection === 'import' ? ' mbot-providers-rail__action-btn--active' : ''}`} onClick={() => onSelect('import')}>
        <Download size={13} /><span>{t('rail.importFromLocalApp')}</span>
      </button>
    </div>
  );
}

interface ProviderRailSidebarProps {
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId: string | null;
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
  readonly agyStatus: EngineRuntimeStatus;
  readonly agyModelCounts: { readonly enabled: number; readonly total: number };
  readonly agyAccountsCount?: number;
  readonly localProviders: readonly ClaudeLocalProviderSummary[];
  readonly selection: ProviderSelection;
  readonly smartRoutesCount?: number;
  readonly quickImporting: boolean;
  readonly onSelect: (next: ProviderSelection) => void;
  readonly onQuickImportLocal: (item: ClaudeLocalProviderSummary) => void;
}

export function ProviderRailSidebar(props: ProviderRailSidebarProps) {
  const { t } = useTranslation('providers');
  const { mainProviders, inactiveProviders } = useMemo(
    () => partitionCustomProvidersForRail(props.providers, props.activeProviderId),
    [props.providers, props.activeProviderId],
  );
  const { active: activeAgyApiProviders, inactive: inactiveAgyApiProviders } = useMemo(
    () => partitionAgyApiProviders(props.agyApiProviders ?? []),
    [props.agyApiProviders],
  );
  return (
    <aside className="mbot-providers-rail" aria-label={t('rail.listAria')}>
      <div className="mbot-providers-rail__top">
        <div className="mbot-pr-smart-rail-header" role="list">
          <SmartRoutesRailRow routeCount={props.smartRoutesCount ?? 0} selected={isSmartRoutesSelection(props.selection)} onSelect={() => props.onSelect(SMART_ROUTES_SELECTION)} />
        </div>
        <div className="mbot-providers-rail__list" role="list">
          {mainProviders.map((p) => (
            <CustomProviderRailRow key={p.id} profile={p} active={p.id === props.activeProviderId} selected={isProviderSelectionMatch(props.selection, { providerId: p.id })} onSelect={() => props.onSelect({ providerId: p.id })} />
          ))}
          {activeAgyApiProviders.map((p) => (
            <AgyApiProviderRailRow key={p.id} profile={p} selected={isProviderSelectionMatch(props.selection, { kind: 'agy-api', providerId: p.id })} onSelect={() => props.onSelect({ kind: 'agy-api', providerId: p.id })} />
          ))}
          <AntigravityRailRow agyStatus={props.agyStatus} modelCounts={props.agyModelCounts} accountsCount={props.agyAccountsCount} selected={props.selection === 'agy'} onSelect={() => props.onSelect('agy')} />
          <InactiveProvidersCollapse providers={inactiveProviders} inactiveAgyApiProviders={inactiveAgyApiProviders} activeProviderId={props.activeProviderId} selection={props.selection} onSelect={props.onSelect} />
        </div>
        <LocalConfigDetectedCard localProviders={props.localProviders} busy={props.quickImporting} onQuickImport={props.onQuickImportLocal} />
      </div>
      <RailFooterActions selection={props.selection} onSelect={props.onSelect} />
    </aside>
  );
}
