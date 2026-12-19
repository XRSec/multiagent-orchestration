/**
 * Purpose: Cindy-style modal editor for creating, stratifying ('auto' | 'ordered' + 3 tiers), dry-running, and deleting Smart Routes.
 * Context: Opened from SmartRoutesDetailPane when clicking a topology node, route card, or New Route.
 * Exports/Usage: Export SmartRouteEditor from './SmartRouteEditor.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./smartRoutesModel.ts, ./smartRouteTopologyModel.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Plus, Search, Sparkles, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Dialog, Input } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  EffortLevel,
  EngineRuntimeStatus,
  HarnessId,
  SmartRouteRecord,
  SmartRouteSource,
  SmartRouteSourceTier,
  SmartRouteStrategy,
} from '../../types/index.ts';
import {
  findFirstAvailableSourceIndex,
  getSmartRouteSourceAvailability,
  isClaudeHarnessAvailable,
  isSourceDeleted,
  type ProviderAvailabilityContext,
  type SmartRouteSourceAvailability,
} from './providerAvailability.ts';
import {
  SMART_ROUTE_PRESETS,
  addRouteSource,
  buildSourceKey,
  catalogEntryToRouteSource,
  filterCatalogForRoutePicker,
  formatRouteEffortLabel,
  moveRouteSource,
  removeRouteSource,
  resolveSourceBadgeKind,
  resolveSourceEffortOptions,
  resolveSourceModelLabel,
  updateRouteSourceEffort,
  validateSmartRouteDraft,
  type SmartRoutePreset,
} from './smartRoutesModel.ts';
import {
  buildSmartRouteUpsertPayload,
  formatSourceOfflineLabel,
  resolveTopologySourceProviderLabel,
  updateRouteSourceTier,
} from './smartRouteTopologyModel.ts';
import { SmartRouteDryRunPanel } from './SmartRouteDryRunPanel.tsx';
import { SmartRouteStrategySelector, SmartRouteTierSelect } from './SmartRouteStrategyControls.tsx';

export interface SmartRouteEditorProps {
  readonly open: boolean;
  readonly editingRoute: SmartRouteRecord | null;
  readonly initialPreset?: SmartRoutePreset | null;
  readonly catalog: readonly CatalogModelEntry[];
  readonly providers: readonly ClaudeProviderProfile[];
  readonly activeProviderId?: string | null;
  readonly agyAccounts?: readonly AntigravityAccountSummary[];
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
  readonly agyStatus?: EngineRuntimeStatus | null;
  readonly onClose: () => void;
  readonly onSaved: (saved: SmartRouteRecord) => void;
  readonly onDeleted: (routeId: string) => void;
}

function PresetChipsBar({
  currentName,
  onPickPreset,
}: {
  readonly currentName: string;
  readonly onPickPreset: (preset: SmartRoutePreset) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-presets">
      <span className="mbot-sr-presets__label">{t('routes.editor.presetsLabel')}</span>
      {SMART_ROUTE_PRESETS.map((preset) => {
        const active = currentName.trim() === preset.name;
        return (
          <button
            key={preset.id}
            type="button"
            className={`mbot-sr-preset-chip${active ? ' mbot-sr-preset-chip--active' : ''}`}
            onClick={() => onPickPreset(preset)}
          >
            <Sparkles size={11} />
            <span>{preset.name}</span>
          </button>
        );
      })}
    </div>
  );
}

function OrderedSourceControls({ source, strategy, modelLabel, index, total, effortOptions, busy, onMove, onRemove, onEffortChange, onTierChange }: {
  readonly source: SmartRouteSource;
  readonly strategy: SmartRouteStrategy;
  readonly modelLabel: string;
  readonly index: number;
  readonly total: number;
  readonly effortOptions: readonly EffortLevel[];
  readonly busy: boolean;
  readonly onMove: (index: number, delta: -1 | 1) => void;
  readonly onRemove: (index: number) => void;
  readonly onEffortChange: (index: number, effortLevel?: EffortLevel) => void;
  readonly onTierChange: (index: number, tier: SmartRouteSourceTier) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <>
      {strategy === 'auto' ? <SmartRouteTierSelect source={source} modelLabel={modelLabel} disabled={busy} onChange={(tier) => onTierChange(index, tier)} /> : null}
      <select className="mbot-sr-effort-select" aria-label={t('routes.editor.effortAria', { modelLabel })} title={t('routes.editor.effortTitle')} value={source.effortLevel ?? ''} disabled={busy} onChange={(e) => { const next = e.target.value as EffortLevel | ''; onEffortChange(index, next || undefined); }}>
        <option value="">{t('routes.editor.effortDefaultOption')}</option>
        {source.effortLevel && !effortOptions.includes(source.effortLevel) ? (
          <option value={source.effortLevel} disabled>
            {`${formatRouteEffortLabel(source.effortLevel)} · ${t('common.status.unavailable')}`}
          </option>
        ) : null}
        {effortOptions.map((lvl) => <option key={lvl} value={lvl}>{`${formatRouteEffortLabel(lvl)} (${lvl})`}</option>)}
      </select>
      <div className="mbot-sr-ordered-row__actions">
        <button type="button" className="mbot-sr-icon-btn" aria-label={t('routes.editor.moveUpAria', { modelLabel })} disabled={busy || index === 0} onClick={() => onMove(index, -1)}><ArrowUp size={13} /></button>
        <button type="button" className="mbot-sr-icon-btn" aria-label={t('routes.editor.moveDownAria', { modelLabel })} disabled={busy || index === total - 1} onClick={() => onMove(index, 1)}><ArrowDown size={13} /></button>
        <button type="button" className="mbot-sr-icon-btn mbot-sr-icon-btn--danger" aria-label={t('routes.editor.removeAria', { modelLabel })} disabled={busy} onClick={() => onRemove(index)}><X size={13} /></button>
      </div>
    </>
  );
}

function renderSourceStatusBadge(
  availability: SmartRouteSourceAvailability,
  strategy: SmartRouteStrategy,
  index: number,
  firstAvailableIdx: number,
) {
  if (!availability.available) {
    const deleted = isSourceDeleted(availability);
    return (
      <Badge tone={deleted ? 'danger' : 'warn'} size="xs" className="mbot-sr-badge--offline">
        {deleted ? i18n.t('providers:routes.offline.providerDeleted') : formatSourceOfflineLabel(availability)}
      </Badge>
    );
  }
  if (strategy === 'auto') {
    return <Badge tone="ok" size="xs">{i18n.t('providers:common.status.available')}</Badge>;
  }
  if (index === firstAvailableIdx) {
    return <Badge tone="ok" size="xs">{i18n.t(firstAvailableIdx > 0 ? 'providers:routes.editor.effectivePrimary' : 'providers:routes.editor.primary')}</Badge>;
  }
  return <Badge tone="neutral" size="xs">{i18n.t('providers:routes.editor.backup')}</Badge>;
}

function OrderedSourceRow({ source, strategy, index, total, firstAvailableIdx, availabilityCtx, catalog, providers, agyApiProviders, busy, onMove, onRemove, onEffortChange, onTierChange }: {
  readonly source: SmartRouteSource;
  readonly strategy: SmartRouteStrategy;
  readonly index: number;
  readonly total: number;
  readonly firstAvailableIdx: number;
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly catalog: readonly CatalogModelEntry[];
  readonly providers: readonly ClaudeProviderProfile[];
  readonly agyApiProviders: readonly AgyApiProviderProfile[];
  readonly busy: boolean;
  readonly onMove: (index: number, delta: -1 | 1) => void;
  readonly onRemove: (index: number) => void;
  readonly onEffortChange: (index: number, effortLevel?: EffortLevel) => void;
  readonly onTierChange: (index: number, tier: SmartRouteSourceTier) => void;
}) {
  const providerLabel = resolveTopologySourceProviderLabel(source, catalog, providers, agyApiProviders);
  const modelLabel = resolveSourceModelLabel(source, catalog);
  const badgeKind = resolveSourceBadgeKind(source, providerLabel);
  const availability = getSmartRouteSourceAvailability(source, availabilityCtx);
  const offline = !availability.available;
  const isEffectivePrimary = !offline && strategy === 'ordered' && index === firstAvailableIdx;
  return (
    <div className={`mbot-sr-ordered-row${offline ? ' mbot-sr-ordered-row--offline' : ''}`} role="listitem">
      <span className={`mbot-sr-order-num${isEffectivePrimary ? ' mbot-sr-order-num--primary' : ''}`}>#{index + 1}</span>
      <span className={`mbot-sr-source-pill mbot-sr-source-pill--${badgeKind}${offline ? ' mbot-sr-source-pill--offline' : ''}`}>{providerLabel}</span>
      <div className="mbot-sr-ordered-row__text">
        <span className="mbot-sr-ordered-row__model">{modelLabel}</span>
        {modelLabel !== source.modelId ? <code className="mbot-sr-ordered-row__id">{source.modelId}</code> : null}
      </div>
      {renderSourceStatusBadge(availability, strategy, index, firstAvailableIdx)}
      <OrderedSourceControls
        source={source} strategy={strategy} modelLabel={modelLabel} index={index} total={total}
        effortOptions={resolveSourceEffortOptions(source, catalog, { includeSaved: false })} busy={busy}
        onMove={onMove} onRemove={onRemove} onEffortChange={onEffortChange} onTierChange={onTierChange}
      />
    </div>
  );
}

function CatalogPickerRow({
  entry,
  added,
  busy,
  onAdd,
}: {
  readonly entry: CatalogModelEntry;
  readonly added: boolean;
  readonly busy: boolean;
  readonly onAdd: () => void;
}) {
  const { t } = useTranslation('providers');
  const src = catalogEntryToRouteSource(entry);
  const providerLabel = entry.providerName || (entry.engine === 'agy' ? 'Antigravity' : 'Claude Code');
  const badgeKind = resolveSourceBadgeKind(src, providerLabel);
  return (
    <button type="button" className={`mbot-sr-picker-item${added ? ' mbot-sr-picker-item--added' : ''}`} disabled={busy || added} onClick={onAdd}>
      <span className="mbot-sr-picker-item__left">
        <span className={`mbot-sr-source-pill mbot-sr-source-pill--${badgeKind}`}>{providerLabel}</span>
        <span className="mbot-sr-picker-item__name">{entry.name}</span>
        <span className="mbot-sr-picker-item__sep">·</span>
        <code className="mbot-sr-picker-item__id">{entry.id}</code>
      </span>
      <span className="mbot-sr-picker-item__action">
        {added ? <><Check size={12} /><span>{t('routes.editor.added')}</span></> : <><Plus size={12} /><span>{t('routes.editor.add')}</span></>}
      </span>
    </button>
  );
}

function buildPickerFilters(
  claudeAvailable: boolean,
): ReadonlyArray<{ readonly id: 'all' | HarnessId; readonly label: string }> {
  const filters: Array<{ readonly id: 'all' | HarnessId; readonly label: string }> = [
    { id: 'all', label: i18n.t('providers:routes.editor.filterAll') },
    { id: 'agy', label: 'Antigravity' },
  ];
  if (claudeAvailable) filters.push({ id: 'claude-code', label: 'Claude Code' });
  return filters;
}

function CatalogSourcePicker({
  catalog, selectedKeys, query, engineFilter, claudeAvailable, availabilityCtx, busy, onQueryChange, onEngineFilterChange, onAddEntry,
}: {
  readonly catalog: readonly CatalogModelEntry[];
  readonly selectedKeys: ReadonlySet<string>;
  readonly query: string;
  readonly engineFilter: 'all' | HarnessId;
  readonly claudeAvailable: boolean;
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly busy: boolean;
  readonly onQueryChange: (q: string) => void;
  readonly onEngineFilterChange: (next: 'all' | HarnessId) => void;
  readonly onAddEntry: (entry: CatalogModelEntry) => void;
}) {
  const { t } = useTranslation('providers');
  const effectiveFilter: 'all' | HarnessId = !claudeAvailable && engineFilter === 'claude-code' ? 'all' : engineFilter;
  const filtered = useMemo(
    () =>
      filterCatalogForRoutePicker(catalog, query, effectiveFilter, { claudeAvailable }).filter(
        (entry) => entry.available !== false && getSmartRouteSourceAvailability(catalogEntryToRouteSource(entry), availabilityCtx).available,
      ),
    [catalog, query, effectiveFilter, claudeAvailable, availabilityCtx],
  );
  const filters = buildPickerFilters(claudeAvailable);
  return (
    <div className="mbot-sr-picker">
      <div className="mbot-sr-picker__head">
        <span className="mbot-sr-section-label">{t('routes.editor.pickerTitle')}</span>
        <div className="mbot-sr-picker__filters">
          {filters.map((f) => (
            <button key={f.id} type="button" className={`mbot-sr-filter-chip${effectiveFilter === f.id ? ' mbot-sr-filter-chip--active' : ''}`} onClick={() => onEngineFilterChange(f.id)}>{f.label}</button>
          ))}
        </div>
      </div>
      <Input size="sm" value={query} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} placeholder={t('routes.editor.searchPlaceholder')} aria-label={t('routes.editor.searchAria')} onChange={(e) => onQueryChange(e.target.value)} />
      {filtered.length === 0 ? (
        <div className="mbot-sr-picker__empty">{t('routes.editor.pickerEmpty')}</div>
      ) : (
        <div className="mbot-sr-picker__list" role="list" aria-label={t('routes.editor.pickerListAria')}>
          {filtered.map((entry) => (
            <CatalogPickerRow key={`${entry.engine}::${entry.providerId ?? ''}::${entry.id}`} entry={entry} added={selectedKeys.has(buildSourceKey(catalogEntryToRouteSource(entry)))} busy={busy} onAdd={() => onAddEntry(entry)} />
          ))}
        </div>
      )}
    </div>
  );
}

function useSmartRouteEditorState(props: SmartRouteEditorProps) {
  const [name, setName] = useState(() => props.editingRoute?.name ?? props.initialPreset?.name ?? '');
  const [description, setDescription] = useState(() => props.editingRoute?.description ?? props.initialPreset?.description ?? '');
  const [strategy, setStrategy] = useState<SmartRouteStrategy>(() => props.editingRoute ? (props.editingRoute.strategy === 'auto' ? 'auto' : 'ordered') : 'auto');
  const [sources, setSources] = useState<SmartRouteSource[]>(() => (props.editingRoute ? props.editingRoute.sources.map((s) => ({ ...s })) : []));
  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState<'all' | HarnessId>('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setName(props.editingRoute?.name ?? props.initialPreset?.name ?? '');
    setDescription(props.editingRoute?.description ?? props.initialPreset?.description ?? '');
    setStrategy(props.editingRoute ? (props.editingRoute.strategy === 'auto' ? 'auto' : 'ordered') : 'auto');
    setSources(props.editingRoute ? props.editingRoute.sources.map((s) => ({ ...s })) : []);
    setQuery('');
    setEngineFilter('all');
    setSaving(false);
    setError(null);
  }, [props.open, props.editingRoute, props.initialPreset]);

  const handleSave = async (): Promise<void> => {
    const err = validateSmartRouteDraft(name, sources);
    if (err) { setError(err); return; }
    setSaving(true);
    setError(null);
    try {
      const payload = buildSmartRouteUpsertPayload(props.editingRoute?.id ?? null, name, description, strategy, sources);
      const saved = await daemonStore.upsertSmartRoute(payload);
      props.onSaved(saved);
    } catch (e) { setError(e instanceof Error ? e.message : i18n.t('providers:routes.editor.saveFailed')); }
    finally { setSaving(false); }
  };

  const handleDelete = async (): Promise<void> => {
    if (!props.editingRoute) return;
    setSaving(true);
    setError(null);
    try { await daemonStore.deleteSmartRoute(props.editingRoute.id); props.onDeleted(props.editingRoute.id); }
    catch (e) { setError(e instanceof Error ? e.message : i18n.t('providers:routes.editor.deleteFailed')); }
    finally { setSaving(false); }
  };

  return { name, setName, description, setDescription, strategy, setStrategy, sources, setSources, query, setQuery, engineFilter, setEngineFilter, saving, error, handleSave, handleDelete };
}

function SmartRouteEditorFooter({
  editingRoute,
  saving,
  onDelete,
  onClose,
  onSave,
}: {
  readonly editingRoute: SmartRouteRecord | null;
  readonly saving: boolean;
  readonly onDelete: () => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-editor-footer">
      <div>{editingRoute ? <Button type="button" variant="danger" size="sm" disabled={saving} onClick={onDelete}><Trash2 size={13} /><span>{t('routes.editor.deleteRoute')}</span></Button> : null}</div>
      <div className="mbot-sr-editor-footer__right">
        <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onClose}>{t('common.actions.cancel')}</Button>
        <Button type="button" variant="cta" size="sm" loading={saving} onClick={onSave}>{t('routes.editor.saveRoute')}</Button>
      </div>
    </div>
  );
}

function SmartRouteSourcesField({
  sources,
  strategy,
  firstAvailableIdx,
  availabilityCtx,
  catalog,
  providers,
  agyApiProviders,
  busy,
  onSetSources,
}: {
  readonly sources: readonly SmartRouteSource[];
  readonly strategy: SmartRouteStrategy;
  readonly firstAvailableIdx: number;
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly catalog: readonly CatalogModelEntry[];
  readonly providers: readonly ClaudeProviderProfile[];
  readonly agyApiProviders: readonly AgyApiProviderProfile[];
  readonly busy: boolean;
  readonly onSetSources: (updater: (prev: SmartRouteSource[]) => SmartRouteSource[]) => void;
}) {
  const { t } = useTranslation('providers');
  const modeLabel = strategy === 'auto' ? t('routes.strategies.autoShortBadge') : t('routes.strategies.ordered');
  return (
    <div className="mbot-sr-field">
      <div className="mbot-sr-field__head">
        <span className="mbot-sr-section-label">{t('routes.editor.selectedSourcesHead', { count: sources.length, mode: modeLabel })}</span>
      </div>
      {sources.length === 0 ? <div className="mbot-sr-ordered-empty">{t('routes.editor.selectedSourcesEmpty')}</div> : (
        <div className="mbot-sr-ordered-list" role="list" aria-label={t('routes.editor.selectedSourcesAria')}>
          {sources.map((src, idx) => (
            <OrderedSourceRow
              key={buildSourceKey(src)} source={src} strategy={strategy} index={idx} total={sources.length}
              firstAvailableIdx={firstAvailableIdx} availabilityCtx={availabilityCtx} catalog={catalog}
              providers={providers} agyApiProviders={agyApiProviders} busy={busy}
              onMove={(i, d) => onSetSources((prev) => moveRouteSource(prev, i, d))}
              onRemove={(i) => onSetSources((prev) => removeRouteSource(prev, i))}
              onEffortChange={(i, lvl) => onSetSources((prev) => updateRouteSourceEffort(prev, i, lvl))}
              onTierChange={(i, tier) => onSetSources((prev) => updateRouteSourceTier(prev, i, tier))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function isRouteDraftChanged(
  editingRoute: SmartRouteRecord | null,
  strategy: SmartRouteStrategy,
  sources: readonly SmartRouteSource[],
): boolean {
  if (!editingRoute) return false;
  const savedStrategy: SmartRouteStrategy = editingRoute.strategy === 'auto' ? 'auto' : 'ordered';
  return strategy !== savedStrategy || JSON.stringify(sources) !== JSON.stringify(editingRoute.sources);
}

export function SmartRouteEditor(props: SmartRouteEditorProps) {
  const { t } = useTranslation('providers');
  const storeActiveProviderId = useDaemonStore((st) => st.activeClaudeProviderId);
  const storeAgyAccounts = useDaemonStore((st) => st.agyAccounts);
  const storeAgyApiProviders = useDaemonStore((st) => st.agyApiProviders);
  const storeAgyStatus = useDaemonStore((st) => st.enginesStatus.agy);
  const activeClaudeProviderId = props.activeProviderId !== undefined ? props.activeProviderId : storeActiveProviderId;
  const agyApiProviders = props.agyApiProviders ?? storeAgyApiProviders;
  const availabilityCtx = useMemo<ProviderAvailabilityContext>(
    () => ({ claudeProviders: props.providers, activeClaudeProviderId, agyAccounts: props.agyAccounts ?? storeAgyAccounts, agyStatus: props.agyStatus !== undefined ? props.agyStatus : storeAgyStatus, agyApiProviders }),
    [props.providers, activeClaudeProviderId, props.agyAccounts, storeAgyAccounts, props.agyStatus, storeAgyStatus, agyApiProviders],
  );
  const s = useSmartRouteEditorState(props);
  const firstAvailableIdx = useMemo(() => findFirstAvailableSourceIndex(s.sources, availabilityCtx), [s.sources, availabilityCtx]);
  const selectedKeys = useMemo(() => new Set(s.sources.map((item) => buildSourceKey(item))), [s.sources]);
  const dryRunResetKey = `${props.editingRoute?.updatedAt ?? ''}::${s.strategy}::${s.sources.map((src) => `${buildSourceKey(src)}:${src.tier ?? ''}`).join(',')}`;
  const isDraftChanged = isRouteDraftChanged(props.editingRoute, s.strategy, s.sources);

  return (
    <Dialog open={props.open} onClose={() => { if (!s.saving) props.onClose(); }} title={props.editingRoute ? t('routes.editor.editTitle', { name: props.editingRoute.name }) : t('routes.editor.createTitle')} description={t('routes.editor.dialogDesc')} maxWidth="lg" footer={<SmartRouteEditorFooter editingRoute={props.editingRoute} saving={s.saving} onDelete={() => void s.handleDelete()} onClose={props.onClose} onSave={() => void s.handleSave()} />}>
      <div className="mbot-sr-editor-body">
        {s.error ? <div className="mbot-eng-feedback mbot-eng-feedback--danger" role="alert">{s.error}</div> : null}
        <div className="mbot-sr-field">
          <label className="mbot-sr-section-label" htmlFor="mbot-sr-name-input">{t('routes.editor.routeNameLabel')}</label>
          <Input id="mbot-sr-name-input" size="sm" value={s.name} placeholder={t('routes.editor.routeNamePlaceholder')} onChange={(e) => s.setName(e.target.value)} />
          <PresetChipsBar currentName={s.name} onPickPreset={(p) => { s.setName(p.name); if (!s.description.trim()) s.setDescription(p.description); }} />
        </div>
        <SmartRouteStrategySelector strategy={s.strategy} disabled={s.saving} onChange={s.setStrategy} />
        <SmartRouteSourcesField sources={s.sources} strategy={s.strategy} firstAvailableIdx={firstAvailableIdx} availabilityCtx={availabilityCtx} catalog={props.catalog} providers={props.providers} agyApiProviders={agyApiProviders} busy={s.saving} onSetSources={s.setSources} />
        {props.editingRoute?.id ? <SmartRouteDryRunPanel routeId={props.editingRoute.id} resetKey={dryRunResetKey} notice={isDraftChanged ? t('routes.editor.unsavedDryRunNotice') : null} disabled={s.saving} /> : null}
        <CatalogSourcePicker catalog={props.catalog} selectedKeys={selectedKeys} query={s.query} engineFilter={s.engineFilter} claudeAvailable={isClaudeHarnessAvailable(props.providers, activeClaudeProviderId)} availabilityCtx={availabilityCtx} busy={s.saving} onQueryChange={s.setQuery} onEngineFilterChange={s.setEngineFilter} onAddEntry={(entry) => s.setSources((prev) => addRouteSource(prev, catalogEntryToRouteSource(entry)))} />
      </div>
    </Dialog>
  );
}
