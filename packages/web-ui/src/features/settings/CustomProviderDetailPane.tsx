/**
 * Purpose: Right detail pane for an existing custom Claude Code provider (header controls, collapsible config/CLI path, and instant-save models list with disabled sink).
 * Context: Rendered inside EnginesSettingsSection's 2-pane split when a custom provider is selected on the left rail.
 * Exports/Usage: Export CustomProviderDetailPane from './CustomProviderDetailPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./CustomProviderConfigForm.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Unplug,
} from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ClaudeProviderModelEntry, ClaudeProviderProfile, EngineRuntimeStatus } from '../../types/index.ts';
import { ProviderConfigEditPanel, ProviderConfigSummaryStrip } from './CustomProviderConfigForm.tsx';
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
import { partitionClaudeModelsByEnabled, resolveProviderBadgeInitial } from './providerSplitModel.ts';

type DetailFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

interface DetailHeaderProps {
  readonly profile: ClaudeProviderProfile;
  readonly isActive: boolean;
  readonly hasOverride: boolean;
  readonly editingConfig: boolean;
  readonly busy: boolean;
  readonly onActivate: () => void;
  readonly onToggleEdit: () => void;
  readonly onDisconnect: () => void;
  readonly onDelete: () => void;
}

function ProviderDetailHeader(props: DetailHeaderProps) {
  const initial = resolveProviderBadgeInitial(props.profile.name);
  return (
    <div className="mbot-pd-head">
      <div className="mbot-pd-head__identity">
        <span className="mbot-pd-head__avatar" aria-hidden="true">{initial}</span>
        <div className="mbot-pd-head__titles">
          <div className="mbot-pd-head__name-row">
            <h3 className="mbot-pd-head__title">{props.profile.name}</h3>
            <Badge tone={props.isActive ? 'ok' : 'neutral'} size="xs">
              {props.isActive ? <><CheckCircle2 size={10} /><span>使用中</span></> : '未激活'}
            </Badge>
          </div>
          <div className="mbot-pd-head__sub">Claude Code · 自定义</div>
        </div>
      </div>
      <div className="mbot-pd-head__actions">
        {!props.isActive ? <Button type="button" variant="cta" size="xs" disabled={props.busy} onClick={props.onActivate}><Power size={12} /><span>启用</span></Button> : null}
        <Button type="button" variant="secondary" size="xs" disabled={props.busy} onClick={props.onToggleEdit}><Pencil size={12} /><span>{props.editingConfig ? '收起配置' : '编辑配置'}</span></Button>
        {props.isActive || props.hasOverride ? <Button type="button" variant="ghost" size="xs" disabled={props.busy} onClick={props.onDisconnect}><Unplug size={12} /><span>断开</span></Button> : null}
        <Button type="button" variant="danger" size="xs" disabled={props.busy} onClick={props.onDelete}><Trash2 size={12} /><span>删除</span></Button>
      </div>
    </div>
  );
}

function ProviderModelRow({
  model,
  busy,
  onToggle,
}: {
  readonly model: ClaudeProviderModelEntry;
  readonly busy: boolean;
  readonly onToggle: (id: string, enabled: boolean) => void;
}) {
  return (
    <div className={`mbot-cp-model-row${model.enabled ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{model.displayName && model.displayName !== model.id ? model.displayName : model.id}</span>
        {model.displayName && model.displayName !== model.id ? <code className="mbot-cp-model-row__id">{model.id}</code> : null}
        {model.source ? <Badge tone="outline" size="xs" mono>{model.source}</Badge> : null}
      </div>
      <Switch checked={model.enabled} disabled={busy} ariaLabel={`启用模型 ${model.id}`} onCheckedChange={(checked) => onToggle(model.id, checked)} />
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
}: {
  readonly disabledModels: readonly ClaudeProviderModelEntry[];
  readonly isSearching: boolean;
  readonly expanded: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, enabled: boolean) => void;
}) {
  if (disabledModels.length === 0) return null;
  const open = isSearching || expanded;
  return (
    <div className="mbot-pd-disabled-group">
      <button type="button" className="mbot-pd-disabled-toggle" aria-expanded={open} onClick={onToggleExpanded}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{`已停用 (${disabledModels.length})`}</span>
      </button>
      {open ? (
        <div className="mbot-pd-models-list" role="list" aria-label="已停用的供应商模型">
          {disabledModels.map((m) => <ProviderModelRow key={m.id} model={m} busy={busy} onToggle={onToggleModel} />)}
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
  return (
    <div className="mbot-pd-models__head">
      <div className="mbot-pd-models__title-row">
        <span className="mbot-cp-section__title">模型</span>
        <Badge tone="neutral" size="xs">{`已启用 ${counts.enabled}/${counts.total}`}</Badge>
      </div>
      <div className="mbot-pd-models__toolbar">
        <Button type="button" variant="secondary" size="xs" disabled={busy || filteredCount === 0} onClick={() => onBatchToggle(true)}>
          <CheckSquare size={12} /><span>全部启用</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" disabled={busy || filteredCount === 0} onClick={() => onBatchToggle(false)}>
          <Square size={12} /><span>全部停用</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" loading={fetching} disabled={busy} onClick={onFetchModels}>
          {!fetching ? <RefreshCw size={12} /> : null}<span>拉取模型</span>
        </Button>
        <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onToggleAddModel}>
          <Plus size={12} /><span>添加模型</span>
        </Button>
        <Input size="sm" value={searchQuery} leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />} placeholder="搜索模型" aria-label="搜索模型" onChange={(e) => onSearchChange(e.target.value)} />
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
}: {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly filtered: readonly ClaudeProviderModelEntry[];
  readonly partitioned: { readonly enabled: ClaudeProviderModelEntry[]; readonly disabled: ClaudeProviderModelEntry[] };
  readonly searchQuery: string;
  readonly disabledExpanded: boolean;
  readonly busy: boolean;
  readonly onToggleExpanded: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
}) {
  if (models.length === 0) return <div className="mbot-cp-models-empty">暂无模型，点击「拉取模型」或「添加模型」加入可用模型。</div>;
  if (filtered.length === 0) return <div className="mbot-cp-models-empty">{`未找到匹配「${searchQuery}」的模型。`}</div>;
  return (
    <>
      {partitioned.enabled.length > 0 ? (
        <div className="mbot-pd-models-list" role="list" aria-label="供应商模型列表">
          {partitioned.enabled.map((m) => <ProviderModelRow key={m.id} model={m} busy={busy} onToggle={onToggleModel} />)}
        </div>
      ) : (
        <div className="mbot-cp-models-empty">当前筛选下无已启用模型，可在下方「已停用」分组重新开启。</div>
      )}
      <ProviderDisabledModelsCollapse
        disabledModels={partitioned.disabled} isSearching={searchQuery.trim().length > 0}
        expanded={disabledExpanded} busy={busy} onToggleExpanded={onToggleExpanded} onToggleModel={onToggleModel}
      />
    </>
  );
}

function ProviderModelsSection(props: {
  readonly profile: ClaudeProviderProfile;
  readonly searchQuery: string;
  readonly showAddModel: boolean;
  readonly manualModelId: string;
  readonly busy: boolean;
  readonly fetching: boolean;
  readonly onSearchChange: (v: string) => void;
  readonly onToggleAddModel: () => void;
  readonly onManualInputChange: (v: string) => void;
  readonly onFetchModels: () => void;
  readonly onAddManualModel: () => void;
  readonly onToggleModel: (id: string, checked: boolean) => void;
  readonly onBatchToggle: (enabled: boolean) => void;
}) {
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
          <Input size="sm" value={props.manualModelId} placeholder="输入模型 ID（如 claude-sonnet-4-5）" aria-label="新增模型 ID" onChange={(e) => props.onManualInputChange(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); props.onAddManualModel(); } }} />
          <Button type="button" variant="cta" size="sm" disabled={props.busy || !props.manualModelId.trim()} onClick={props.onAddManualModel}>确认添加</Button>
        </div>
      ) : null}
      <ProviderModelsListBody
        models={models} filtered={filtered} partitioned={partitioned} searchQuery={props.searchQuery}
        disabledExpanded={disabledExpanded} busy={props.busy || props.fetching}
        onToggleExpanded={() => setDisabledExpanded((v) => !v)} onToggleModel={props.onToggleModel}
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
    await daemonStore.saveClaudeProvider({ ...profile, models: [...nextModels], updatedAt: new Date().toISOString() });
    if (successMsg) setFeedback({ tone: 'ok', text: successMsg });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '保存模型列表失败。' });
  } finally { if (lockUi) setBusy(false); }
}

async function fetchAndSaveModels(
  profile: ClaudeProviderProfile,
  setFetching: (v: boolean) => void,
  setFeedback: (fb: DetailFeedback) => void,
): Promise<void> {
  const input = buildFetchModelsInput(profileToClaudeProviderDraft(profile));
  if (!input.baseUrl) { setFeedback({ tone: 'danger', text: '请先在「编辑配置」中填写 Base URL 再拉取模型。' }); return; }
  setFetching(true);
  setFeedback(null);
  try {
    const res = await daemonStore.fetchClaudeProviderModels(input);
    const merged = mergeFetchedClaudeModels(profile.models ?? [], res.models);
    await daemonStore.saveClaudeProvider({ ...profile, models: merged, updatedAt: new Date().toISOString() });
    setFeedback({ tone: 'ok', text: `已拉取 ${res.models.length} 个模型并保存，当前共 ${merged.length} 个。` });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '拉取模型失败。' });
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
  const [editingConfig, setEditingConfig] = useState(false);
  const [draft, setDraft] = useState<ClaudeProviderDraft>(() => profileToClaudeProviderDraft(profile));
  const [showSecrets, setShowSecrets] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showAddModel, setShowAddModel] = useState(false);
  const [manualModelId, setManualModelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [feedback, setFeedback] = useState<DetailFeedback>(null);

  useEffect(() => {
    setDraft(profileToClaudeProviderDraft(profile));
    setEditingConfig(false);
    setShowSecrets(false);
    setShowAddModel(false);
    setFeedback(null);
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
      setEditingConfig(false);
      setShowSecrets(false);
      return `已保存供应商「${payload.name}」配置。`;
    }, '保存供应商配置失败。');
  };

  return {
    editingConfig, setEditingConfig, draft, setDraft, showSecrets, setShowSecrets,
    searchQuery, setSearchQuery, showAddModel, setShowAddModel, manualModelId, setManualModelId,
    busy, setBusy, fetching, setFetching, feedback, setFeedback,
    activate: () => void runMutation(async () => { await daemonStore.activateClaudeProvider(profile.id); return `已启用供应商「${profile.name}」。`; }, '启用失败。'),
    disconnect: () => void runMutation(async () => { await daemonStore.applyClaudeProviderConfig({ clear: true }); await daemonStore.loadClaudeProviders().catch(() => null); return '已断开当前激活供应商，恢复默认环境。'; }, '断开失败。'),
    remove: () => void runMutation(async () => { await daemonStore.deleteClaudeProvider(profile.id); onAfterDelete(profile); return `已删除「${profile.name}」。`; }, '删除失败。'),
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
  const c = useCustomProviderDetailController(profile, onAfterDelete);
  return (
    <div className="mbot-pd-pane" aria-label={`${profile.name} 详情`}>
      <ProviderDetailHeader profile={profile} isActive={isActive} hasOverride={claudeStatus.authSource === 'env-override'} editingConfig={c.editingConfig} busy={c.busy || c.fetching} onActivate={c.activate} onToggleEdit={() => { c.setDraft(profileToClaudeProviderDraft(profile)); c.setShowSecrets(false); c.setEditingConfig((v) => !v); }} onDisconnect={c.disconnect} onDelete={c.remove} />
      {c.editingConfig ? (
        <ProviderConfigEditPanel draft={c.draft} claudeStatus={claudeStatus} showSecrets={c.showSecrets} saving={c.busy} enginesSaving={enginesSaving} onToggleSecrets={() => c.setShowSecrets((v) => !v)} onPatch={(p) => c.setDraft((prev) => ({ ...prev, ...p }))} onSaveCustomPath={onSaveCustomPath} onCancel={() => { c.setDraft(profileToClaudeProviderDraft(profile)); c.setShowSecrets(false); c.setEditingConfig(false); }} onSave={c.saveConfig} />
      ) : (
        <ProviderConfigSummaryStrip profile={profile} claudeStatus={claudeStatus} />
      )}
      {c.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${c.feedback.tone}`}>{c.feedback.text}</div> : null}
      <ProviderModelsSection
        profile={profile} searchQuery={c.searchQuery} showAddModel={c.showAddModel} manualModelId={c.manualModelId} busy={c.busy} fetching={c.fetching}
        onSearchChange={c.setSearchQuery} onToggleAddModel={() => c.setShowAddModel((v) => !v)} onManualInputChange={c.setManualModelId}
        onFetchModels={() => void fetchAndSaveModels(profile, c.setFetching, c.setFeedback)}
        onAddManualModel={() => { const next = addManualClaudeModel(profile.models ?? [], c.manualModelId); c.setManualModelId(''); c.setShowAddModel(false); void persistProviderModels(profile, next, c.setBusy, c.setFeedback, '已添加模型并保存。'); }}
        onToggleModel={(id, checked) => void persistProviderModels(profile, toggleClaudeModelEnabled(profile.models ?? [], id, checked), c.setBusy, c.setFeedback, undefined, false)}
        onBatchToggle={(enabled) => void persistProviderModels(profile, setFilteredClaudeModelsEnabled(profile.models ?? [], c.searchQuery, enabled), c.setBusy, c.setFeedback)}
      />
    </div>
  );
}
