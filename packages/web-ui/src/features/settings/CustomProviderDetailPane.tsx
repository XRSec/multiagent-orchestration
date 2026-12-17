/**
 * Purpose: Right detail pane for an existing custom Claude Code provider (header controls, collapsible config/CLI path, and instant-save models list with disabled sink).
 * Context: Rendered inside EnginesSettingsSection's 2-pane split when a custom provider is selected on the left rail.
 * Exports/Usage: Export CustomProviderDetailPane from './CustomProviderDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./CustomProviderConfigForm.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Search,
  Square,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ClaudeProviderModelEntry, ClaudeProviderProfile, EngineRuntimeStatus } from '../../types/index.ts';
import { ProviderConfigEditPanel, ProviderConfigSummaryStrip } from './CustomProviderConfigForm.tsx';
import {
  ProviderDetailHeaderShell,
  buildCanonicalProviderMenuItems,
  sanitizeProviderSubtitleUrl,
} from './ProviderDetailHeaderShell.tsx';
import {
  addManualClaudeModel,
  buildFetchModelsInput,
  countEnabledClaudeModels,
  draftToClaudeProviderProfile,
  filterClaudeProviderModels,
  mergeFetchedClaudeModels,
  profileToClaudeProviderDraft,
  setFilteredClaudeModelsEnabled,
  toggleClaudeModelEnabled,
  validateClaudeProviderDraft,
  type ClaudeProviderDraft,
} from './claudeProviderModel.ts';
import { ProviderModelRowItem } from './ProviderModelRowItem.tsx';
import { renameProviderModel, serializeProviderModels } from './modelDisplayName.ts';
import { partitionClaudeModelsByEnabled, resolveProviderBadgeInitial } from './providerSplitModel.ts';
import './agyApiProvider.css';

type DetailFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

interface DetailHeaderProps {
  readonly profile: ClaudeProviderProfile;
  readonly isActive: boolean;
  readonly busy: boolean;
  readonly onActivate: () => void;
  readonly onStartRename: () => void;
  readonly onToggleEdit: () => void;
  readonly onDisconnect: () => void;
  readonly onDelete: () => void;
}

function ProviderDetailHeader(props: DetailHeaderProps) {
  const { t } = useTranslation('providers');
  const toggleAction = props.isActive ? props.onDisconnect : props.onActivate;
  const overflowItems = buildCanonicalProviderMenuItems({
    onRename: props.onStartRename,
    onEditSettings: props.onToggleEdit,
    isEnabled: props.isActive,
    onToggleEnabled: toggleAction,
    onDelete: props.onDelete,
    renameDisabled: props.busy,
    editSettingsDisabled: props.busy,
    toggleDisabled: props.busy,
    deleteDisabled: props.busy,
  });
  return (
    <ProviderDetailHeaderShell
      avatar={resolveProviderBadgeInitial(props.profile.name)}
      name={props.profile.name}
      accessBadge="Anthropic API"
      subtitle={sanitizeProviderSubtitleUrl(props.profile.baseUrl) ?? t('claude.presets.customLabel')}
      statusBadge={props.isActive ? { label: t('common.status.enabled'), tone: 'connected' } : { label: t('common.status.inactive'), tone: 'disabled' }}
      primaryAction={{
        label: props.isActive ? t('common.actions.disable') : t('common.actions.enable'),
        variant: props.isActive ? 'secondary' : 'primary',
        disabled: props.busy,
        onClick: toggleAction,
      }}
      overflowItems={overflowItems}
      testId="custom-provider-detail-header"
    />
  );
}

function CustomProviderInlineRename({
  initialName,
  busy,
  onSave,
  onCancel,
}: {
  readonly initialName: string;
  readonly busy: boolean;
  readonly onSave: (nextName: string) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation('providers');
  const [nameInput, setNameInput] = useState(initialName);
  const trimmed = nameInput.trim();
  return (
    <div className="mbot-pd-rename-bar" role="region" aria-label={t('agy.api.renameBarAria')}>
      <Input
        size="sm"
        value={nameInput}
        placeholder={t('agy.api.renamePlaceholder')}
        aria-label={t('agy.api.renameAria')}
        onChange={(e) => setNameInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && trimmed) { e.preventDefault(); onSave(trimmed); }
          if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
        }}
      />
      <div className="mbot-pd-rename-bar__actions">
        <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>{t('common.actions.cancel')}</Button>
        <Button type="button" variant="cta" size="xs" loading={busy} disabled={!trimmed} onClick={() => onSave(trimmed)}>{t('common.actions.saveName')}</Button>
      </div>
    </div>
  );
}

function ProviderDisabledModelsCollapse({
  disabledModels,
  isSearching,
  expanded,
  busy,
  onToggleExpanded,
  onToggleModel,
  onRenameModel,
}: {
  readonly disabledModels: readonly ClaudeProviderModelEntry[];
  readonly isSearching: boolean;
  readonly expanded: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, enabled: boolean) => void;
  readonly onRenameModel: (id: string, nextDisplayName: string) => void;
}) {
  const { t } = useTranslation('providers');
  if (disabledModels.length === 0) return null;
  const open = isSearching || expanded;
  return (
    <div className="mbot-pd-disabled-group">
      <button type="button" className="mbot-pd-disabled-toggle" aria-expanded={open} onClick={onToggleExpanded}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{t('common.models.disabledGroup', { count: disabledModels.length })}</span>
      </button>
      {open ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('claude.models.disabledListAria')}>
          {disabledModels.map((m) => (
            <ProviderModelRowItem key={m.id} model={m} busy={busy} onToggle={onToggleModel} onRename={onRenameModel} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ModelsToolbarHeader({
  filteredCount,
  counts,
  searchQuery,
  busy,
  fetching,
  onSearchChange,
  onToggleAddModel,
  onFetchModels,
  onBatchToggle,
}: {
  readonly filteredCount: number;
  readonly counts: { readonly enabled: number; readonly total: number };
  readonly searchQuery: string;
  readonly busy: boolean;
  readonly fetching: boolean;
  readonly onSearchChange: (v: string) => void;
  readonly onToggleAddModel: () => void;
  readonly onFetchModels: () => void;
  readonly onBatchToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-pd-models__head">
      <div className="mbot-pd-models__title-row">
        <span className="mbot-cp-section__title">{t('common.models.sectionTitle')}</span>
        <Badge tone="neutral" size="xs">{t('common.models.enabledCountBadge', { enabled: counts.enabled, total: counts.total })}</Badge>
      </div>
      <div className="mbot-pd-models__toolbar">
        <Button type="button" variant="secondary" size="xs" disabled={busy || filteredCount === 0} onClick={() => onBatchToggle(true)}>
          <CheckSquare size={12} /><span>{t('common.actions.enableAll')}</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" disabled={busy || filteredCount === 0} onClick={() => onBatchToggle(false)}>
          <Square size={12} /><span>{t('common.actions.disableAll')}</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" loading={fetching} disabled={busy} onClick={onFetchModels}>
          {!fetching ? <RefreshCw size={12} /> : null}<span>{t('common.actions.fetchModels')}</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onToggleAddModel}>
          <Plus size={12} /><span>{t('common.actions.addModel')}</span>
        </Button>
        <Input size="sm" value={searchQuery} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} placeholder={t('common.actions.searchModels')} aria-label={t('common.actions.searchModels')} onChange={(e) => onSearchChange(e.target.value)} />
      </div>
    </div>
  );
}

function ProviderModelsListBody({
  models,
  filtered,
  partitioned,
  searchQuery,
  disabledExpanded,
  busy,
  onToggleExpanded,
  onToggleModel,
  onRenameModel,
}: {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly filtered: readonly ClaudeProviderModelEntry[];
  readonly partitioned: { readonly enabled: ClaudeProviderModelEntry[]; readonly disabled: ClaudeProviderModelEntry[] };
  readonly searchQuery: string;
  readonly disabledExpanded: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
  readonly onRenameModel: (id: string, nextDisplayName: string) => void;
}) {
  const { t } = useTranslation('providers');
  if (models.length === 0) return <div className="mbot-cp-models-empty">{t('claude.detail.emptyModels')}</div>;
  if (filtered.length === 0) return <div className="mbot-cp-models-empty">{t('common.models.noMatch', { query: searchQuery })}</div>;
  return (
    <>
      {partitioned.enabled.length > 0 ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('claude.detail.modelsListAria')}>
          {partitioned.enabled.map((m) => (
            <ProviderModelRowItem key={m.id} model={m} busy={busy} onToggle={onToggleModel} onRename={onRenameModel} />
          ))}
        </div>
      ) : (
        <div className="mbot-cp-models-empty">{t('common.models.noneEnabledUnderFilter')}</div>
      )}
      <ProviderDisabledModelsCollapse
        disabledModels={partitioned.disabled} isSearching={searchQuery.trim().length > 0}
        expanded={disabledExpanded} busy={busy} onToggleExpanded={onToggleExpanded}
        onToggleModel={onToggleModel} onRenameModel={onRenameModel}
      />
    </>
  );
}

function ProviderModelsSection(props: {
  readonly profile: ClaudeProviderProfile;
  readonly searchQuery: string;
  readonly showAddModel: boolean;
  readonly manualModelId: string;
  readonly manualDisplayName: string;
  readonly busy: boolean;
  readonly fetching: boolean;
  readonly onSearchChange: (v: string) => void;
  readonly onToggleAddModel: () => void;
  readonly onManualInputChange: (v: string) => void;
  readonly onManualDisplayNameChange: (v: string) => void;
  readonly onFetchModels: () => void;
  readonly onAddManualModel: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
  readonly onRenameModel: (id: string, nextDisplayName: string) => void;
  readonly onBatchToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  const [disabledExpanded, setDisabledExpanded] = useState(false);
  const models = props.profile.models ?? [];
  const filtered = useMemo(() => filterClaudeProviderModels(models, props.searchQuery), [models, props.searchQuery]);
  const partitioned = useMemo(() => partitionClaudeModelsByEnabled(filtered), [filtered]);
  const counts = useMemo(() => countEnabledClaudeModels(models), [models]);

  return (
    <div className="mbot-pd-models">
      <ModelsToolbarHeader
        filteredCount={filtered.length} counts={counts} searchQuery={props.searchQuery}
        busy={props.busy} fetching={props.fetching} onSearchChange={props.onSearchChange}
        onToggleAddModel={props.onToggleAddModel} onFetchModels={props.onFetchModels} onBatchToggle={props.onBatchToggle}
      />
      {props.showAddModel ? (
        <div className="mbot-cp-models-toolbar">
          <Input size="sm" value={props.manualModelId} placeholder={t('claude.detail.manualPlaceholder')} aria-label={t('claude.detail.manualAria')} onChange={(e) => props.onManualInputChange(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); props.onAddManualModel(); } }} />
          <Input size="sm" value={props.manualDisplayName} placeholder={t('common.models.displayNamePlaceholder')} aria-label={t('common.models.displayNameAria')} onChange={(e) => props.onManualDisplayNameChange(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); props.onAddManualModel(); } }} />
          <Button type="button" variant="cta" size="sm" disabled={props.busy || !props.manualModelId.trim()} onClick={props.onAddManualModel}>{t('common.actions.confirmAdd')}</Button>
        </div>
      ) : null}
      <ProviderModelsListBody
        models={models} filtered={filtered} partitioned={partitioned} searchQuery={props.searchQuery}
        disabledExpanded={disabledExpanded} busy={props.busy || props.fetching}
        onToggleExpanded={() => setDisabledExpanded((v) => !v)} onToggleModel={props.onToggleModel}
        onRenameModel={props.onRenameModel}
      />
    </div>
  );
}

async function persistProviderModels(
  profile: ClaudeProviderProfile,
  nextModels: readonly ClaudeProviderModelEntry[],
  setBusy: (v: boolean) => void,
  setFeedback: (fb: DetailFeedback) => void,
  successMsg?: string,
  lockUi = true,
): Promise<void> {
  if (lockUi) setBusy(true);
  setFeedback(null);
  try {
    await daemonStore.saveClaudeProvider({
      ...profile,
      models: serializeProviderModels(nextModels),
      updatedAt: new Date().toISOString(),
    });
    if (successMsg) setFeedback({ tone: 'ok', text: successMsg });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:common.models.saveListFailed') });
  } finally { if (lockUi) setBusy(false); }
}

async function fetchAndSaveModels(
  profile: ClaudeProviderProfile,
  setFetching: (v: boolean) => void,
  setFeedback: (fb: DetailFeedback) => void,
): Promise<void> {
  const input = buildFetchModelsInput(profileToClaudeProviderDraft(profile));
  if (!input.baseUrl) { setFeedback({ tone: 'danger', text: i18n.t('providers:claude.detail.fillBaseUrlInEdit') }); return; }
  setFetching(true);
  setFeedback(null);
  try {
    const res = await daemonStore.fetchClaudeProviderModels(input);
    const merged = mergeFetchedClaudeModels(profile.models ?? [], res.models);
    await daemonStore.saveClaudeProvider({
      ...profile,
      models: serializeProviderModels(merged),
      updatedAt: new Date().toISOString(),
    });
    setFeedback({ tone: 'ok', text: i18n.t('providers:claude.detail.fetchedAndSaved', { fetched: res.models.length, total: merged.length }) });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:common.models.fetchFailed') });
  } finally { setFetching(false); }
}

async function executeDetailMutation(
  work: () => Promise<string>,
  fallbackErr: string,
  setBusy: (v: boolean) => void,
  setFeedback: (fb: DetailFeedback) => void,
): Promise<void> {
  setBusy(true);
  setFeedback(null);
  try { setFeedback({ tone: 'ok', text: await work() }); }
  catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : fallbackErr }); }
  finally { setBusy(false); }
}

function useCustomProviderDetailController(profile: ClaudeProviderProfile, onAfterDelete: (deleted: ClaudeProviderProfile) => void) {
  const [renaming, setRenaming] = useState(false);
  const [editingConfig, setEditingConfig] = useState(false);
  const [draft, setDraft] = useState<ClaudeProviderDraft>(() => profileToClaudeProviderDraft(profile));
  const [showSecrets, setShowSecrets] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showAddModel, setShowAddModel] = useState(false);
  const [manualModelId, setManualModelId] = useState('');
  const [manualDisplayName, setManualDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [feedback, setFeedback] = useState<DetailFeedback>(null);

  useEffect(() => {
    setDraft(profileToClaudeProviderDraft(profile));
    setRenaming(false); setEditingConfig(false); setShowSecrets(false);
    setShowAddModel(false); setManualDisplayName(''); setFeedback(null);
  }, [profile.id]);

  useEffect(() => {
    if (!editingConfig) setDraft(profileToClaudeProviderDraft(profile));
  }, [profile, editingConfig]);

  const runMutation = (work: () => Promise<string>, err: string) => executeDetailMutation(work, err, setBusy, setFeedback);
  const saveConfig = async (): Promise<void> => {
    const errText = validateClaudeProviderDraft(draft);
    if (errText) { setFeedback({ tone: 'danger', text: errText }); return; }
    await runMutation(async () => {
      const payload = draftToClaudeProviderProfile({ ...draft, models: profile.models ?? [] });
      await daemonStore.saveClaudeProvider(payload);
      setEditingConfig(false); setShowSecrets(false);
      return i18n.t('providers:claude.detail.savedConfig', { name: payload.name });
    }, i18n.t('providers:claude.detail.saveConfigFailed'));
  };

  return {
    renaming, setRenaming, editingConfig, setEditingConfig, draft, setDraft, showSecrets, setShowSecrets,
    searchQuery, setSearchQuery, showAddModel, setShowAddModel, manualModelId, setManualModelId,
    manualDisplayName, setManualDisplayName, busy, setBusy, fetching, setFetching, feedback, setFeedback,
    activate: () => void runMutation(async () => { await daemonStore.activateClaudeProvider(profile.id); return i18n.t('providers:claude.detail.activated', { name: profile.name }); }, i18n.t('providers:claude.detail.activateFailed')),
    disconnect: () => void runMutation(async () => { await daemonStore.applyClaudeProviderConfig({ clear: true }); await daemonStore.loadClaudeProviders().catch(() => null); return i18n.t('providers:claude.detail.disconnected'); }, i18n.t('providers:claude.detail.disconnectFailed')),
    rename: (nextName: string) => void runMutation(async () => { await daemonStore.saveClaudeProvider({ ...profile, ...(profile.models ? { models: serializeProviderModels(profile.models) } : {}), name: nextName, updatedAt: new Date().toISOString() }); setRenaming(false); return i18n.t('providers:claude.detail.renamed', { name: nextName }); }, i18n.t('providers:claude.detail.renameFailed')),
    remove: () => void runMutation(async () => { await daemonStore.deleteClaudeProvider(profile.id); onAfterDelete(profile); return i18n.t('providers:claude.detail.deleted', { name: profile.name }); }, i18n.t('providers:claude.detail.deleteFailed')),
    saveConfig: () => void saveConfig(),
  };
}

export function CustomProviderDetailPane({
  profile,
  isActive,
  claudeStatus,
  enginesSaving,
  onSaveCustomPath,
  onAfterDelete,
}: {
  readonly profile: ClaudeProviderProfile;
  readonly isActive: boolean;
  readonly claudeStatus: EngineRuntimeStatus;
  readonly enginesSaving: boolean;
  readonly onSaveCustomPath: (customPath: string | null) => Promise<void>;
  readonly onAfterDelete: (deleted: ClaudeProviderProfile) => void;
}) {
  const { t } = useTranslation('providers');
  const c = useCustomProviderDetailController(profile, onAfterDelete);
  return (
    <div className="mbot-pd-pane" aria-label={t('claude.detail.paneAria', { name: profile.name })}>
      <ProviderDetailHeader
        profile={profile} isActive={isActive} busy={c.busy || c.fetching}
        onActivate={c.activate} onStartRename={() => { c.setEditingConfig(false); c.setRenaming(true); }}
        onToggleEdit={() => { c.setRenaming(false); c.setDraft(profileToClaudeProviderDraft(profile)); c.setShowSecrets(false); c.setEditingConfig((v) => !v); }}
        onDisconnect={c.disconnect} onDelete={c.remove}
      />
      {c.renaming ? <CustomProviderInlineRename initialName={profile.name} busy={c.busy} onSave={c.rename} onCancel={() => c.setRenaming(false)} /> : null}
      {c.editingConfig ? (
        <ProviderConfigEditPanel draft={c.draft} claudeStatus={claudeStatus} showSecrets={c.showSecrets} saving={c.busy} enginesSaving={enginesSaving} onToggleSecrets={() => c.setShowSecrets((v) => !v)} onPatch={(p) => c.setDraft((prev) => ({ ...prev, ...p }))} onSaveCustomPath={onSaveCustomPath} onCancel={() => { c.setDraft(profileToClaudeProviderDraft(profile)); c.setShowSecrets(false); c.setEditingConfig(false); }} onSave={c.saveConfig} />
      ) : (
        <ProviderConfigSummaryStrip profile={profile} claudeStatus={claudeStatus} />
      )}
      {c.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${c.feedback.tone}`}>{c.feedback.text}</div> : null}
      <ProviderModelsSection
        profile={profile} searchQuery={c.searchQuery} showAddModel={c.showAddModel} manualModelId={c.manualModelId}
        manualDisplayName={c.manualDisplayName} busy={c.busy} fetching={c.fetching}
        onSearchChange={c.setSearchQuery} onToggleAddModel={() => c.setShowAddModel((v) => !v)}
        onManualInputChange={c.setManualModelId} onManualDisplayNameChange={c.setManualDisplayName}
        onFetchModels={() => void fetchAndSaveModels(profile, c.setFetching, c.setFeedback)}
        onAddManualModel={() => { if (!c.manualModelId.trim()) return; const next = addManualClaudeModel(profile.models ?? [], c.manualModelId, c.manualDisplayName); c.setManualModelId(''); c.setManualDisplayName(''); c.setShowAddModel(false); void persistProviderModels(profile, next, c.setBusy, c.setFeedback, t('common.models.addedAndSaved')); }}
        onToggleModel={(id, checked) => void persistProviderModels(profile, toggleClaudeModelEnabled(profile.models ?? [], id, checked), c.setBusy, c.setFeedback, undefined, false)}
        onRenameModel={(id, nextName) => void persistProviderModels(profile, renameProviderModel(profile.models ?? [], id, nextName), c.setBusy, c.setFeedback, undefined, false)}
        onBatchToggle={(enabled) => void persistProviderModels(profile, setFilteredClaudeModelsEnabled(profile.models ?? [], c.searchQuery, enabled), c.setBusy, c.setFeedback)}
      />
    </div>
  );
}
