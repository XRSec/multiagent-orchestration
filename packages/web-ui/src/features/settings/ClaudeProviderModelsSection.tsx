/**
 * Purpose: Model Slot Mappings grid and searchable /v1/models toggle list for ClaudeProviderEditor.
 * Context: Mirrors Cindy's ConnectionForm model slot overrides (Default/Fable/Opus/Sonnet/Haiku/Subagent/Max Context) and model toggles.
 * Exports/Usage: Export ClaudeModelSlotsGrid and ClaudeModelsToggleList.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./claudeProviderModel.ts.
 */
import { useId, useMemo, useState } from 'react';
import { CheckSquare, ChevronDown, ChevronRight, DownloadCloud, Plus, Search, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import type { ClaudeProviderModelEntry } from '../../types/index.ts';
import {
  addManualClaudeModel,
  countEnabledClaudeModels,
  filterClaudeProviderModels,
  setFilteredClaudeModelsEnabled,
  toggleClaudeModelEnabled,
  type ClaudeProviderDraft,
} from './claudeProviderModel.ts';
import { partitionClaudeModelsByEnabled } from './providerSplitModel.ts';

interface SlotRowProps {
  readonly label: string;
  readonly modelValue: string;
  readonly nameValue?: string;
  readonly modelPlaceholder: string;
  readonly namePlaceholder?: string;
  readonly listId: string;
  readonly onModelChange: (val: string) => void;
  readonly onNameChange?: (val: string) => void;
}

function ModelSlotRow({
  label,
  modelValue,
  nameValue,
  modelPlaceholder,
  namePlaceholder,
  listId,
  onModelChange,
  onNameChange,
}: SlotRowProps) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-slot-row">
      <span className="mbot-cp-slot-row__label">{label}</span>
      <div className="mbot-cp-slot-row__inputs">
        <Input size="sm" value={modelValue} list={listId} placeholder={modelPlaceholder} aria-label={t('claude.models.slotModelIdAria', { label })} onChange={(e) => onModelChange(e.target.value)} />
        {onNameChange ? (
          <Input size="sm" value={nameValue ?? ''} placeholder={namePlaceholder ?? t('claude.models.slotDisplayNamePlaceholder')} aria-label={t('claude.models.slotDisplayNameAria', { label })} onChange={(e) => onNameChange(e.target.value)} />
        ) : null}
      </div>
    </div>
  );
}

export function ClaudeModelSlotsGrid({
  draft,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  const { t } = useTranslation('providers');
  const listId = useId();
  return (
    <div className="mbot-cp-section">
      <div className="mbot-cp-section__head">
        <span className="mbot-cp-section__title">{t('claude.models.slotsTitle')}</span>
        <span className="mbot-cp-section__hint">{t('claude.models.slotsHint')}</span>
      </div>
      <datalist id={listId}>
        {draft.models.map((m) => (
          <option key={m.id} value={m.id}>{m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id}</option>
        ))}
      </datalist>
      <div className="mbot-cp-slots-grid">
        <ModelSlotRow label="Default" modelValue={draft.defaultModel} modelPlaceholder="claude-sonnet-4-5" listId={listId} onModelChange={(v) => onPatch({ defaultModel: v })} />
        <ModelSlotRow label="Subagent" modelValue={draft.subagentModel} modelPlaceholder="claude-haiku-4-5" listId={listId} onModelChange={(v) => onPatch({ subagentModel: v })} />
        <ModelSlotRow label="Fable" modelValue={draft.fableModel} nameValue={draft.fableName} modelPlaceholder={t('claude.models.fableModelPlaceholder')} namePlaceholder={t('claude.models.fableNamePlaceholder')} listId={listId} onModelChange={(v) => onPatch({ fableModel: v })} onNameChange={(v) => onPatch({ fableName: v })} />
        <ModelSlotRow label="Opus" modelValue={draft.opusModel} nameValue={draft.opusName} modelPlaceholder="claude-opus-4-6" namePlaceholder={t('claude.models.opusNamePlaceholder')} listId={listId} onModelChange={(v) => onPatch({ opusModel: v })} onNameChange={(v) => onPatch({ opusName: v })} />
        <ModelSlotRow label="Sonnet" modelValue={draft.sonnetModel} nameValue={draft.sonnetName} modelPlaceholder="claude-sonnet-4-5" namePlaceholder={t('claude.models.sonnetNamePlaceholder')} listId={listId} onModelChange={(v) => onPatch({ sonnetModel: v })} onNameChange={(v) => onPatch({ sonnetName: v })} />
        <ModelSlotRow label="Haiku" modelValue={draft.haikuModel} nameValue={draft.haikuName} modelPlaceholder="claude-haiku-4-5" namePlaceholder={t('claude.models.haikuNamePlaceholder')} listId={listId} onModelChange={(v) => onPatch({ haikuModel: v })} onNameChange={(v) => onPatch({ haikuName: v })} />
        <div className="mbot-cp-slot-row">
          <span className="mbot-cp-slot-row__label">Max Context</span>
          <Input size="sm" type="number" min={1024} step={1024} value={draft.maxContextTokensText} placeholder={t('claude.models.maxContextPlaceholder')} aria-label={t('claude.models.maxContextAria')} onChange={(e) => onPatch({ maxContextTokensText: e.target.value })} />
        </div>
      </div>
    </div>
  );
}

function ClaudeModelsFilterBar({
  totalCount,
  filteredCount,
  searchQuery,
  busy,
  onSearchChange,
  onToggleAll,
}: {
  readonly totalCount: number;
  readonly filteredCount: number;
  readonly searchQuery: string;
  readonly busy: boolean;
  readonly onSearchChange: (q: string) => void;
  readonly onToggleAll: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  if (totalCount === 0) return null;
  return (
    <div className="mbot-cp-models-filter">
      <Input
        size="sm"
        value={searchQuery}
        leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />}
        placeholder={t('claude.models.searchPlaceholder', { count: totalCount })}
        aria-label={t('claude.models.searchAria')}
        onChange={(e) => onSearchChange(e.target.value)}
      />
      <Button type="button" variant="ghost" size="xs" disabled={busy || filteredCount === 0} onClick={() => onToggleAll(true)}>
        <CheckSquare size={12} /><span>{t('common.actions.enableAll')}</span>
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={busy || filteredCount === 0} onClick={() => onToggleAll(false)}>
        <Square size={12} /><span>{t('common.actions.disableAll')}</span>
      </Button>
    </div>
  );
}

function ClaudeModelRowItem({
  model,
  busy,
  onToggleModel,
}: {
  readonly model: ClaudeProviderModelEntry;
  readonly busy: boolean;
  readonly onToggleModel: (id: string, checked: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className={`mbot-cp-model-row${model.enabled ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{model.displayName && model.displayName !== model.id ? model.displayName : model.id}</span>
        {model.displayName && model.displayName !== model.id ? <code className="mbot-cp-model-row__id">{model.id}</code> : null}
        {model.source ? <Badge tone="outline" size="xs" mono>{model.source}</Badge> : null}
      </div>
      <Switch checked={model.enabled} disabled={busy} ariaLabel={t('common.models.enableModelAria', { id: model.id })} onCheckedChange={(checked) => onToggleModel(model.id, checked)} />
    </div>
  );
}

function ClaudeModelsListBody({
  models,
  filtered,
  searchQuery,
  busy,
  onToggleModel,
}: {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly filtered: readonly ClaudeProviderModelEntry[];
  readonly searchQuery: string;
  readonly busy: boolean;
  readonly onToggleModel: (id: string, checked: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  const [disabledExpanded, setDisabledExpanded] = useState(false);
  const partitioned = useMemo(() => partitionClaudeModelsByEnabled(filtered), [filtered]);
  if (models.length === 0) return <div className="mbot-cp-models-empty">{t('claude.models.emptyModels')}</div>;
  if (filtered.length === 0) return <div className="mbot-cp-models-empty">{t('common.models.noMatch', { query: searchQuery })}</div>;
  const openDisabled = searchQuery.trim().length > 0 || disabledExpanded;

  return (
    <>
      {partitioned.enabled.length > 0 ? (
        <div className="mbot-cp-models-list" role="list" aria-label={t('claude.models.toggleListAria')}>
          {partitioned.enabled.map((m) => <ClaudeModelRowItem key={m.id} model={m} busy={busy} onToggleModel={onToggleModel} />)}
        </div>
      ) : (
        <div className="mbot-cp-models-empty">{t('common.models.noneEnabledUnderFilter')}</div>
      )}
      {partitioned.disabled.length > 0 ? (
        <div className="mbot-pd-disabled-group">
          <button type="button" className="mbot-pd-disabled-toggle" aria-expanded={openDisabled} onClick={() => setDisabledExpanded((v) => !v)}>
            {openDisabled ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t('common.models.disabledGroup', { count: partitioned.disabled.length })}</span>
          </button>
          {openDisabled ? (
            <div className="mbot-cp-models-list" role="list" aria-label={t('claude.models.disabledListAria')}>
              {partitioned.disabled.map((m) => <ClaudeModelRowItem key={m.id} model={m} busy={busy} onToggleModel={onToggleModel} />)}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function ClaudeModelsToggleList({
  models,
  fetching,
  busy,
  onFetchModels,
  onChangeModels,
}: {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly fetching: boolean;
  readonly busy: boolean;
  readonly onFetchModels: () => void;
  readonly onChangeModels: (next: ClaudeProviderModelEntry[]) => void;
}) {
  const { t } = useTranslation('providers');
  const [searchQuery, setSearchQuery] = useState('');
  const [manualInput, setManualInput] = useState('');
  const filtered = useMemo(() => filterClaudeProviderModels(models, searchQuery), [models, searchQuery]);
  const counts = useMemo(() => countEnabledClaudeModels(models), [models]);

  const handleAddManual = (): void => {
    if (!manualInput.trim()) return;
    onChangeModels(addManualClaudeModel(models, manualInput));
    setManualInput('');
  };

  return (
    <div className="mbot-cp-section">
      <div className="mbot-cp-section__head mbot-cp-section__head--row">
        <div>
          <span className="mbot-cp-section__title">{t('claude.models.availableTitle', { enabled: counts.enabled, total: counts.total })}</span>
          <p className="mbot-cp-section__hint">{t('claude.models.availableHint')}</p>
        </div>
        <Button type="button" variant="secondary" size="sm" loading={fetching} disabled={busy} onClick={onFetchModels}>
          {!fetching ? <DownloadCloud size={13} /> : null}
          <span>{t('common.actions.fetchModels')}</span>
        </Button>
      </div>
      <div className="mbot-cp-models-toolbar">
        <Input size="sm" value={manualInput} placeholder={t('claude.models.manualPlaceholder')} aria-label={t('claude.models.manualAria')} onChange={(e) => setManualInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddManual(); } }} />
        <Button type="button" variant="secondary" size="sm" disabled={busy || !manualInput.trim()} onClick={handleAddManual}>
          <Plus size={13} /><span>{t('common.actions.addModel')}</span>
        </Button>
      </div>
      <ClaudeModelsFilterBar totalCount={models.length} filteredCount={filtered.length} searchQuery={searchQuery} busy={busy} onSearchChange={setSearchQuery} onToggleAll={(enabled) => onChangeModels(setFilteredClaudeModelsEnabled(models, searchQuery, enabled))} />
      <ClaudeModelsListBody models={models} filtered={filtered} searchQuery={searchQuery} busy={busy} onToggleModel={(id, checked) => onChangeModels(toggleClaudeModelEnabled(models, id, checked))} />
    </div>
  );
}
