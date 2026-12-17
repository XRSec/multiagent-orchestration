/**
 * Purpose: Searchable Antigravity models list with per-model Switch toggles, batch enable/disable controls, and collapsible disabled models section.
 * Context: Rendered inside AntigravityDetailPane with full catalog (includeDisabled: true) backed by PUT /api/engines/antigravity/models.
 * Exports/Usage: Export AntigravityModelsSection from './AntigravityModelsSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./providerSplitModel.ts.
 */
import { useMemo, useState } from 'react';
import { CheckSquare, ChevronDown, ChevronRight, Search, Sparkles, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import type { CatalogModelEntry } from '../../types/index.ts';
import { EFFORT_META } from '../model-selector/index.ts';
import {
  computeNextDisabledAgyModelIds,
  filterAgyCatalogModels,
  partitionAgyCatalogModels,
} from './providerSplitModel.ts';

function AntigravityModelRow({
  model,
  saving,
  onToggle,
}: {
  readonly model: CatalogModelEntry;
  readonly saving: boolean;
  readonly onToggle: (modelId: string, enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  const isEnabled = model.enabled !== false;
  return (
    <div className={`mbot-cp-model-row${isEnabled && model.available ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{model.name}</span>
        <code className="mbot-cp-model-row__id">{model.id}</code>
        {model.group ? <Badge tone="outline" size="xs">{model.group}</Badge> : null}
        {model.isOrchestrator ? <Badge tone="info" size="xs"><Sparkles size={10} /><span>Orchestrator</span></Badge> : null}
      </div>
      <div className="mbot-mcat-efforts">
        {model.effortLevels.map((lvl) => (
          <Badge key={lvl} tone={lvl === model.defaultEffort ? 'outline' : 'neutral'} size="xs" mono>
            {EFFORT_META[lvl]?.short ?? lvl}
          </Badge>
        ))}
        <Badge tone={isEnabled && model.available ? 'ok' : 'neutral'} size="xs">
          {!isEnabled ? t('common.status.disabled') : model.available ? t('common.status.available') : t('common.status.notReady')}
        </Badge>
        <Switch
          checked={isEnabled}
          disabled={saving}
          ariaLabel={t('common.models.enableModelAria', { id: model.id })}
          onCheckedChange={(checked) => onToggle(model.id, checked)}
        />
      </div>
    </div>
  );
}

function AgyModelsToolbar({
  enabledCount,
  totalCount,
  filteredCount,
  searchQuery,
  saving,
  onSearchChange,
  onBatchToggle,
}: {
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly filteredCount: number;
  readonly searchQuery: string;
  readonly saving: boolean;
  readonly onSearchChange: (q: string) => void;
  readonly onBatchToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-pd-models__head">
      <div className="mbot-pd-models__title-row">
        <span className="mbot-cp-section__title">{t('common.models.availableSectionTitle')}</span>
        <Badge tone="neutral" size="xs">{t('common.models.enabledCountBadgeSpaced', { enabled: enabledCount, total: totalCount })}</Badge>
      </div>
      <div className="mbot-pd-models__toolbar">
        <Button type="button" variant="secondary" size="xs" disabled={saving || filteredCount === 0} onClick={() => onBatchToggle(true)}>
          <CheckSquare size={12} /><span>{t('common.actions.enableAll')}</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" disabled={saving || filteredCount === 0} onClick={() => onBatchToggle(false)}>
          <Square size={12} /><span>{t('common.actions.disableAll')}</span>
        </Button>
        <Input
          size="sm"
          value={searchQuery}
          leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />}
          placeholder={t('common.actions.searchModels')}
          aria-label={t('agy.detail.searchPlaceholder')}
          onChange={(e) => onSearchChange(e.target.value)}
        />
      </div>
    </div>
  );
}

function AgyDisabledModelsCollapse({
  disabledModels,
  isSearching,
  expanded,
  saving,
  onToggleExpanded,
  onToggleModel,
}: {
  readonly disabledModels: readonly CatalogModelEntry[];
  readonly isSearching: boolean;
  readonly expanded: boolean;
  readonly saving: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (modelId: string, enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  if (disabledModels.length === 0) return null;
  const open = (isSearching && disabledModels.length > 0) || expanded;
  return (
    <div className="mbot-pd-disabled-group">
      <button type="button" className="mbot-pd-disabled-toggle" aria-expanded={open} onClick={onToggleExpanded}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{t('common.models.disabledGroup', { count: disabledModels.length })}</span>
      </button>
      {open ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('agy.detail.disabledListAria')}>
          {disabledModels.map((m) => (
            <AntigravityModelRow key={m.id} model={m} saving={saving} onToggle={onToggleModel} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AgyModelsListBody({
  models,
  filtered,
  partitioned,
  searchQuery,
  disabledExpanded,
  saving,
  onToggleExpanded,
  onToggleModel,
}: {
  readonly models: readonly CatalogModelEntry[];
  readonly filtered: readonly CatalogModelEntry[];
  readonly partitioned: { readonly enabled: CatalogModelEntry[]; readonly disabled: CatalogModelEntry[] };
  readonly searchQuery: string;
  readonly disabledExpanded: boolean;
  readonly saving: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (modelId: string, enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  if (models.length === 0) return <div className="mbot-cp-models-empty">{t('agy.detail.emptyModels')}</div>;
  if (filtered.length === 0) return <div className="mbot-cp-models-empty">{t('common.models.noMatch', { query: searchQuery })}</div>;
  return (
    <>
      {partitioned.enabled.length > 0 ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('agy.detail.modelsListAria')}>
          {partitioned.enabled.map((m) => <AntigravityModelRow key={m.id} model={m} saving={saving} onToggle={onToggleModel} />)}
        </div>
      ) : (
        <div className="mbot-cp-models-empty">{t('common.models.noneEnabledUnderFilter')}</div>
      )}
      <AgyDisabledModelsCollapse
        disabledModels={partitioned.disabled} isSearching={searchQuery.trim().length > 0}
        expanded={disabledExpanded} saving={saving} onToggleExpanded={onToggleExpanded} onToggleModel={onToggleModel}
      />
    </>
  );
}

export function AntigravityModelsSection({
  models,
  saving,
  onToggleModel,
  onBatchUpdateDisabled,
}: {
  readonly models: readonly CatalogModelEntry[];
  readonly saving: boolean;
  readonly onToggleModel: (modelId: string, enabled: boolean) => void;
  readonly onBatchUpdateDisabled: (disabledModelIds: string[]) => void;
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [disabledExpanded, setDisabledExpanded] = useState(false);
  const filtered = useMemo(() => filterAgyCatalogModels(models, searchQuery), [models, searchQuery]);
  const allPartition = useMemo(() => partitionAgyCatalogModels(models), [models]);
  const filteredPartition = useMemo(() => partitionAgyCatalogModels(filtered), [filtered]);

  return (
    <div className="mbot-pd-models">
      <AgyModelsToolbar
        enabledCount={allPartition.enabled.length} totalCount={models.length} filteredCount={filtered.length}
        searchQuery={searchQuery} saving={saving} onSearchChange={setSearchQuery}
        onBatchToggle={(enable) => onBatchUpdateDisabled(computeNextDisabledAgyModelIds(models, filtered, enable))}
      />
      <AgyModelsListBody
        models={models} filtered={filtered} partitioned={filteredPartition} searchQuery={searchQuery}
        disabledExpanded={disabledExpanded} saving={saving}
        onToggleExpanded={() => setDisabledExpanded((v) => !v)} onToggleModel={onToggleModel}
      />
    </div>
  );
}
