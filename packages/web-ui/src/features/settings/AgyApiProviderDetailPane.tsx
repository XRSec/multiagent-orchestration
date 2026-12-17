/**
 * Purpose: Right detail pane for an Antigravity Gemini-protocol API provider using unified 72px ProviderDetailHeaderShell.
 * Context: Rendered inside EnginesSettingsSection when { kind: 'agy-api', providerId } is selected on the left rail.
 * Exports/Usage: Export AgyApiProviderDetailPane from './AgyApiProviderDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./ProviderDetailHeaderShell.tsx, ./AgyApiProviderEditor.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import { CheckSquare, ChevronDown, ChevronRight, Plus, RefreshCw, Search, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { AgyApiProviderProfile, ClaudeProviderModelEntry } from '../../types/index.ts';
import { AgyApiProviderEditor } from './AgyApiProviderEditor.tsx';
import {
  addManualAgyModel,
  countEnabledAgyModels,
  filterAgyApiModels,
  mergeFetchedAgyModels,
  removeAgyModel,
  setFilteredAgyModelsEnabled,
  toggleAgyModelEnabled,
} from './agyApiProviderModel.ts';
import {
  ProviderDetailHeaderShell,
  buildCanonicalProviderMenuItems,
  sanitizeProviderSubtitleUrl,
} from './ProviderDetailHeaderShell.tsx';
import { ProviderModelRowItem } from './ProviderModelRowItem.tsx';
import { renameProviderModel, serializeProviderModels } from './modelDisplayName.ts';
import { partitionClaudeModelsByEnabled, resolveProviderBadgeInitial } from './providerSplitModel.ts';
import './agyApiProvider.css';

type AgyDetailFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

function resolveAgyApiStatusBadge(profile: AgyApiProviderProfile): {
  readonly label: string;
  readonly tone: 'connected' | 'warning' | 'disabled';
} {
  if (!profile.enabled) return { label: i18n.t('providers:common.status.disabled'), tone: 'disabled' };
  if (!profile.hasApiKey) return { label: i18n.t('providers:common.status.missingKey'), tone: 'warning' };
  return { label: i18n.t('providers:common.status.enabled'), tone: 'connected' };
}

function InlineRenameBar({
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

function AgyApiSummaryStrip({ profile }: { readonly profile: AgyApiProviderProfile }) {
  const { t } = useTranslation('providers');
  const cleanUrl = sanitizeProviderSubtitleUrl(profile.baseUrl) ?? t('agy.api.officialEndpointShort');
  return (
    <div className="mbot-pd-summary-strip">
      <span className="mbot-pd-summary-strip__item">
        {t('agy.api.endpointPrefix')}<code className="mbot-eng-preview__mono">{cleanUrl}</code>
      </span>
      <span className="mbot-pd-summary-strip__item">
        {t('agy.api.keyPrefix')}<code className="mbot-eng-preview__mono">{profile.hasApiKey ? (profile.maskedApiKey ?? t('common.status.saved')) : t('common.status.unconfigured')}</code>
      </span>
      <Badge tone="neutral" size="xs">{t('agy.api.nativeBadge')}</Badge>
    </div>
  );
}

function AgyApiModelsToolbar({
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
        <Input size="sm" value={searchQuery} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} placeholder={t('common.actions.searchModels')} aria-label={t('agy.api.searchPlaceholder')} onChange={(e) => onSearchChange(e.target.value)} />
      </div>
    </div>
  );
}

interface AgyModelsListBodyProps {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly filtered: readonly ClaudeProviderModelEntry[];
  readonly partitioned: { readonly enabled: ClaudeProviderModelEntry[]; readonly disabled: ClaudeProviderModelEntry[] };
  readonly searchQuery: string;
  readonly disabledExpanded: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
  readonly onRenameModel: (id: string, nextDisplayName: string) => void;
  readonly onDeleteModel: (id: string) => void;
}

function AgyApiDisabledModelsCollapse({
  disabledModels,
  open,
  busy,
  onToggleExpanded,
  onToggleModel,
  onRenameModel,
  onDeleteModel,
}: {
  readonly disabledModels: readonly ClaudeProviderModelEntry[];
  readonly open: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
  readonly onRenameModel: (id: string, nextDisplayName: string) => void;
  readonly onDeleteModel: (id: string) => void;
}) {
  const { t } = useTranslation('providers');
  if (disabledModels.length === 0) return null;
  return (
    <div className="mbot-pd-disabled-group">
      <button type="button" className="mbot-pd-disabled-toggle" aria-expanded={open} onClick={onToggleExpanded}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{t('common.models.disabledGroup', { count: disabledModels.length })}</span>
      </button>
      {open ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('agy.api.disabledModelsAria')}>
          {disabledModels.map((m) => (
            <ProviderModelRowItem key={m.id} model={m} busy={busy} onToggle={onToggleModel} onRename={onRenameModel} onDelete={onDeleteModel} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AgyApiModelsListBody(p: AgyModelsListBodyProps) {
  const { t } = useTranslation('providers');
  if (p.models.length === 0) return <div className="mbot-cp-models-empty">{t('agy.api.emptyDetailModels')}</div>;
  if (p.filtered.length === 0) return <div className="mbot-cp-models-empty">{t('common.models.noMatch', { query: p.searchQuery })}</div>;
  const openDisabled = p.searchQuery.trim().length > 0 || p.disabledExpanded;
  return (
    <>
      {p.partitioned.enabled.length > 0 ? (
        <div className="mbot-pd-models-list" role="list" aria-label={t('agy.api.modelsListAria')}>
          {p.partitioned.enabled.map((m) => (
            <ProviderModelRowItem key={m.id} model={m} busy={p.busy} onToggle={p.onToggleModel} onRename={p.onRenameModel} onDelete={p.onDeleteModel} />
          ))}
        </div>
      ) : (
        <div className="mbot-cp-models-empty">{t('common.models.noneEnabledUnderFilter')}</div>
      )}
      <AgyApiDisabledModelsCollapse
        disabledModels={p.partitioned.disabled} open={openDisabled} busy={p.busy}
        onToggleExpanded={p.onToggleExpanded} onToggleModel={p.onToggleModel}
        onRenameModel={p.onRenameModel} onDeleteModel={p.onDeleteModel}
      />
    </>
  );
}

function AgyApiAddModelBar({
  manualId,
  manualDisplayName,
  busy,
  onChangeId,
  onChangeDisplayName,
  onSubmit,
}: {
  readonly manualId: string;
  readonly manualDisplayName: string;
  readonly busy: boolean;
  readonly onChangeId: (v: string) => void;
  readonly onChangeDisplayName: (v: string) => void;
  readonly onSubmit: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-models-toolbar">
      <Input size="sm" value={manualId} placeholder={t('agy.api.detailManualPlaceholder')} aria-label={t('agy.api.detailManualAria')} onChange={(e) => onChangeId(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onSubmit(); } }} />
      <Input size="sm" value={manualDisplayName} placeholder={t('common.models.displayNamePlaceholder')} aria-label={t('common.models.displayNameAria')} onChange={(e) => onChangeDisplayName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onSubmit(); } }} />
      <Button type="button" variant="cta" size="sm" disabled={busy || !manualId.trim()} onClick={onSubmit}>{t('common.actions.confirmAdd')}</Button>
    </div>
  );
}

interface AgyApiModelsSectionProps {
  readonly profile: AgyApiProviderProfile;
  readonly busy: boolean;
  readonly fetching: boolean;
  readonly onFetchModels: () => void;
  readonly onPersistModels: (next: readonly ClaudeProviderModelEntry[], msg?: string) => void;
}

function AgyApiModelsSection(props: AgyApiModelsSectionProps) {
  const { t } = useTranslation('providers');
  const [searchQuery, setSearchQuery] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [manualId, setManualId] = useState('');
  const [manualDisplayName, setManualDisplayName] = useState('');
  const [disabledExpanded, setDisabledExpanded] = useState(false);
  const models = props.profile.models ?? [];
  const filtered = useMemo(() => filterAgyApiModels(models, searchQuery), [models, searchQuery]);
  const partitioned = useMemo(() => partitionClaudeModelsByEnabled(filtered), [filtered]);
  const counts = useMemo(() => countEnabledAgyModels(models), [models]);

  const submitManual = (): void => {
    if (!manualId.trim()) return;
    const next = addManualAgyModel(models, manualId, manualDisplayName);
    setManualId('');
    setManualDisplayName('');
    setShowAdd(false);
    props.onPersistModels(next, t('common.models.addedAndSaved'));
  };

  return (
    <div className="mbot-pd-models">
      <AgyApiModelsToolbar
        filteredCount={filtered.length} counts={counts} searchQuery={searchQuery}
        busy={props.busy} fetching={props.fetching} onSearchChange={setSearchQuery}
        onToggleAddModel={() => setShowAdd((v) => !v)} onFetchModels={props.onFetchModels}
        onBatchToggle={(enabled) => props.onPersistModels(setFilteredAgyModelsEnabled(models, searchQuery, enabled))}
      />
      {showAdd ? (
        <AgyApiAddModelBar
          manualId={manualId} manualDisplayName={manualDisplayName} busy={props.busy}
          onChangeId={setManualId} onChangeDisplayName={setManualDisplayName} onSubmit={submitManual}
        />
      ) : null}
      <AgyApiModelsListBody
        models={models} filtered={filtered} partitioned={partitioned} searchQuery={searchQuery}
        disabledExpanded={disabledExpanded} busy={props.busy || props.fetching}
        onToggleExpanded={() => setDisabledExpanded((v) => !v)}
        onToggleModel={(id, checked) => props.onPersistModels(toggleAgyModelEnabled(models, id, checked))}
        onRenameModel={(id, nextName) => props.onPersistModels(renameProviderModel(models, id, nextName))}
        onDeleteModel={(id) => props.onPersistModels(removeAgyModel(models, id), t('common.models.removed'))}
      />
    </div>
  );
}

async function runAgyDetailAction(
  work: () => Promise<string>,
  fallbackErr: string,
  setBusy: (v: boolean) => void,
  setFeedback: (fb: AgyDetailFeedback) => void,
): Promise<void> {
  setBusy(true);
  setFeedback(null);
  try { setFeedback({ tone: 'ok', text: await work() }); }
  catch (err) { setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : fallbackErr }); }
  finally { setBusy(false); }
}

async function fetchAgyDetailModels(
  profile: AgyApiProviderProfile,
  setFetching: (v: boolean) => void,
  setFeedback: (fb: AgyDetailFeedback) => void,
): Promise<void> {
  setFetching(true);
  setFeedback(null);
  try {
    const res = await daemonStore.fetchAgyApiProviderModels({
      providerId: profile.id,
      ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
    });
    const merged = mergeFetchedAgyModels(profile.models ?? [], res.models);
    await daemonStore.saveAgyApiProvider({
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl ?? '',
      models: serializeProviderModels(merged),
      enabled: profile.enabled,
    });
    setFeedback({ tone: 'ok', text: res.warning ?? i18n.t('providers:agy.api.fetchedAndSaved', { fetched: res.models.length, total: merged.length }) });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:common.models.fetchFailed') });
  } finally {
    setFetching(false);
  }
}

function useAgyApiDetailController(
  profile: AgyApiProviderProfile,
  onAfterDelete: (deleted: AgyApiProviderProfile) => void,
) {
  const [renaming, setRenaming] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [feedback, setFeedback] = useState<AgyDetailFeedback>(null);

  useEffect(() => {
    setRenaming(false);
    setEditing(false);
    setFeedback(null);
  }, [profile.id]);

  const persistModels = (nextModels: readonly ClaudeProviderModelEntry[], successMsg?: string): void => {
    void runAgyDetailAction(async () => {
      await daemonStore.saveAgyApiProvider({ id: profile.id, name: profile.name, baseUrl: profile.baseUrl ?? '', models: serializeProviderModels(nextModels), enabled: profile.enabled });
      return successMsg ?? i18n.t('providers:common.models.statusUpdated');
    }, i18n.t('providers:common.models.saveListFailed'), setBusy, setFeedback);
  };

  return {
    renaming, setRenaming, editing, setEditing, busy, fetching, feedback, setFeedback, persistModels,
    fetchAndSave: () => void fetchAgyDetailModels(profile, setFetching, setFeedback),
    toggleEnabled: () => void runAgyDetailAction(async () => { await daemonStore.toggleAgyApiProvider(profile.id, !profile.enabled); return i18n.t(profile.enabled ? 'providers:agy.api.disabledFeedback' : 'providers:agy.api.enabledFeedback', { name: profile.name }); }, i18n.t('providers:agy.api.toggleFailed'), setBusy, setFeedback),
    rename: (nextName: string) => void runAgyDetailAction(async () => { await daemonStore.saveAgyApiProvider({ id: profile.id, name: nextName, baseUrl: profile.baseUrl ?? '', models: serializeProviderModels(profile.models), enabled: profile.enabled }); setRenaming(false); return i18n.t('providers:agy.api.renamedFeedback', { name: nextName }); }, i18n.t('providers:agy.api.renameFailed'), setBusy, setFeedback),
    remove: () => void runAgyDetailAction(async () => { await daemonStore.deleteAgyApiProvider(profile.id); onAfterDelete(profile); return i18n.t('providers:agy.api.deletedFeedback', { name: profile.name }); }, i18n.t('providers:agy.api.deleteFailed'), setBusy, setFeedback),
  };
}

function AgyApiDetailHeader({
  profile,
  ctrl,
}: {
  readonly profile: AgyApiProviderProfile;
  readonly ctrl: ReturnType<typeof useAgyApiDetailController>;
}) {
  const { t } = useTranslation('providers');
  const locked = ctrl.busy || ctrl.fetching;
  const subtitle = sanitizeProviderSubtitleUrl(profile.baseUrl) ?? t('agy.api.officialEndpointLong');
  const menuItems = buildCanonicalProviderMenuItems({
    onRename: () => { ctrl.setEditing(false); ctrl.setRenaming(true); },
    onEditSettings: () => { ctrl.setRenaming(false); ctrl.setEditing((v) => !v); },
    isEnabled: profile.enabled,
    onToggleEnabled: ctrl.toggleEnabled,
    onDelete: ctrl.remove,
    renameDisabled: locked,
    editSettingsDisabled: locked,
    toggleDisabled: locked,
    deleteDisabled: locked,
  });
  return (
    <ProviderDetailHeaderShell
      avatar={resolveProviderBadgeInitial(profile.name)}
      name={profile.name}
      accessBadge="Gemini API"
      subtitle={subtitle}
      statusBadge={resolveAgyApiStatusBadge(profile)}
      primaryAction={{
        label: profile.enabled ? t('common.actions.disable') : t('common.actions.enable'),
        variant: profile.enabled ? 'secondary' : 'primary',
        disabled: locked,
        onClick: ctrl.toggleEnabled,
      }}
      overflowItems={menuItems}
      testId="agy-api-provider-detail-header"
    />
  );
}

export function AgyApiProviderDetailPane({
  profile,
  onAfterDelete,
}: {
  readonly profile: AgyApiProviderProfile;
  readonly onAfterDelete: (deleted: AgyApiProviderProfile) => void;
}) {
  const { t } = useTranslation('providers');
  const ctrl = useAgyApiDetailController(profile, onAfterDelete);
  return (
    <div className="mbot-pd-pane" aria-label={t('agy.api.detailPaneAria', { name: profile.name })}>
      <AgyApiDetailHeader profile={profile} ctrl={ctrl} />
      {ctrl.renaming ? <InlineRenameBar initialName={profile.name} busy={ctrl.busy} onSave={ctrl.rename} onCancel={() => ctrl.setRenaming(false)} /> : null}
      {ctrl.editing ? (
        <AgyApiProviderEditor
          editingProfile={profile}
          onCancel={() => ctrl.setEditing(false)}
          onSaved={() => { ctrl.setEditing(false); ctrl.setFeedback({ tone: 'ok', text: t('agy.api.savedConnectionConfig') }); }}
        />
      ) : (
        <AgyApiSummaryStrip profile={profile} />
      )}
      {ctrl.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${ctrl.feedback.tone}`}>{ctrl.feedback.text}</div> : null}
      <AgyApiModelsSection profile={profile} busy={ctrl.busy} fetching={ctrl.fetching} onFetchModels={ctrl.fetchAndSave} onPersistModels={ctrl.persistModels} />
    </div>
  );
}
