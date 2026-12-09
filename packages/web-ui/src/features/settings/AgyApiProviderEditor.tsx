/**
 * Purpose: Create/edit form for Antigravity Gemini-protocol API providers and shared Harness selector bar for「+ 添加供应商」.
 * Context: Supports native Gemini API endpoints (official or reverse proxy via GOOGLE_GEMINI_BASE_URL + GEMINI_API_KEY) with zero local protocol proxy.
 * Exports/Usage: Export AgyApiProviderEditor, ProviderHarnessSelectorBar, CREATE_HARNESS_OPTIONS, and ProviderCreateHarness.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./agyApiProviderModel.ts, ./agyApiProvider.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, DownloadCloud, Eye, EyeOff, Info, Plus, Trash2 } from 'lucide-react';
import { Badge, Button, Input, SegmentedControl, Switch, type SegmentedOption } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { AgyApiProviderProfile, ClaudeProviderModelEntry } from '../../types/index.ts';
import {
  addManualAgyModel,
  buildAgyApiUpsertInput,
  buildAgyFetchModelsInput,
  countEnabledAgyModels,
  createEmptyAgyApiDraft,
  draftFromAgyApiProfile,
  mergeFetchedAgyModels,
  removeAgyModel,
  toggleAgyModelEnabled,
  validateAgyApiDraft,
  type AgyApiProviderDraft,
} from './agyApiProviderModel.ts';
import './agyApiProvider.css';

export type ProviderCreateHarness = 'claude-code' | 'agy';

export const CREATE_HARNESS_OPTIONS: readonly SegmentedOption<ProviderCreateHarness>[] = [
  { value: 'claude-code', label: 'Claude Code · Anthropic 协议' },
  { value: 'agy', label: 'Antigravity · Gemini 协议' },
];

type AgyEditorFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

export function ProviderHarnessSelectorBar({
  harness,
  disabled,
  onChange,
}: {
  readonly harness: ProviderCreateHarness;
  readonly disabled?: boolean;
  readonly onChange: (next: ProviderCreateHarness) => void;
}) {
  const hint =
    harness === 'agy'
      ? '使用 Gemini 原生协议直连官方或反代端点（不支持 OpenAI 协议转换）。'
      : '使用 Anthropic Messages 原生协议接入 Claude Code 自定义或中转端点。';
  return (
    <div className="mbot-cp-harness-bar" aria-label="供应商 Harness 选择器">
      <div className="mbot-cp-harness-bar__meta">
        <span className="mbot-cp-harness-bar__label">目标 Harness 与协议</span>
        <span className="mbot-cp-harness-bar__hint">{hint}</span>
      </div>
      <SegmentedControl
        size="sm"
        ariaLabel="选择供应商 Harness"
        options={CREATE_HARNESS_OPTIONS.map((opt) => ({ ...opt, disabled }))}
        value={harness}
        onChange={onChange}
      />
    </div>
  );
}

function AgyProtocolHelperNote() {
  return (
    <div className="mbot-agy-api-note">
      <Info size={14} aria-hidden="true" />
      <span>
        直接以 Gemini 原生协议连接（注入 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL，不挂载 OAuth 账号池，无本地协议转换）。
      </span>
    </div>
  );
}

function AgyCredentialFields({
  draft,
  showKey,
  onToggleKey,
  onPatch,
}: {
  readonly draft: AgyApiProviderDraft;
  readonly showKey: boolean;
  readonly onToggleKey: () => void;
  readonly onPatch: (patch: Partial<AgyApiProviderDraft>) => void;
}) {
  const keyPlaceholder = draft.hasApiKey
    ? '已保存密钥，留空保持不变'
    : 'AIza...（GEMINI_API_KEY）';
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">供应商名称 *</span>
        <Input size="sm" value={draft.name} placeholder="例如 我的 Gemini 反代" onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">Gemini API Base URL（GOOGLE_GEMINI_BASE_URL，可选）</span>
        <Input
          size="sm"
          value={draft.baseUrl}
          placeholder="https://generativelanguage.googleapis.com（留空使用官方地址，反代填自定义 URL）"
          onChange={(e) => onPatch({ baseUrl: e.target.value })}
        />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">
          {`GEMINI_API_KEY${draft.hasApiKey && draft.maskedApiKey ? `（当前 ${draft.maskedApiKey}）` : ' *'}`}
        </span>
        <Input
          size="sm"
          type={showKey ? 'text' : 'password'}
          value={draft.apiKey}
          placeholder={keyPlaceholder}
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleKey} aria-label={showKey ? '隐藏 GEMINI_API_KEY' : '显示 GEMINI_API_KEY'}>
              {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          )}
          onChange={(e) => onPatch({ apiKey: e.target.value })}
        />
      </label>
    </div>
  );
}

function AgyDraftModelRow({
  model,
  busy,
  onToggle,
  onRemove,
}: {
  readonly model: ClaudeProviderModelEntry;
  readonly busy: boolean;
  readonly onToggle: (id: string, enabled: boolean) => void;
  readonly onRemove: (id: string) => void;
}) {
  return (
    <div className={`mbot-cp-model-row${model.enabled ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{model.displayName && model.displayName !== model.id ? model.displayName : model.id}</span>
        {model.displayName && model.displayName !== model.id ? <code className="mbot-cp-model-row__id">{model.id}</code> : null}
        {model.source ? <Badge tone="outline" size="xs" mono>{model.source}</Badge> : null}
      </div>
      <div className="mbot-agy-api-model-actions">
        <Switch checked={model.enabled} disabled={busy} ariaLabel={`启用模型 ${model.id}`} onCheckedChange={(checked) => onToggle(model.id, checked)} />
        <button type="button" className="mbot-agy-api-model-del" disabled={busy} aria-label={`移除模型 ${model.id}`} onClick={() => onRemove(model.id)}>
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function AgyDraftModelsList({
  models,
  busy,
  onChangeModels,
}: {
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly busy: boolean;
  readonly onChangeModels: (next: ClaudeProviderModelEntry[]) => void;
}) {
  if (models.length === 0) {
    return <div className="mbot-cp-models-empty">暂无模型条目，可点击「拉取模型」或手动添加模型 ID。</div>;
  }
  return (
    <div className="mbot-cp-models-list" role="list" aria-label="Gemini API 模型列表">
      {models.map((m) => (
        <AgyDraftModelRow
          key={m.id}
          model={m}
          busy={busy}
          onToggle={(id, enabled) => onChangeModels(toggleAgyModelEnabled(models, id, enabled))}
          onRemove={(id) => onChangeModels(removeAgyModel(models, id))}
        />
      ))}
    </div>
  );
}

function AgyDraftModelsSection({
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
  const [manualInput, setManualInput] = useState('');
  const counts = useMemo(() => countEnabledAgyModels(models), [models]);
  const handleAdd = (): void => {
    if (!manualInput.trim()) return;
    onChangeModels(addManualAgyModel(models, manualInput));
    setManualInput('');
  };

  return (
    <div className="mbot-cp-section">
      <div className="mbot-cp-section__head mbot-cp-section__head--row">
        <div>
          <span className="mbot-cp-section__title">{`可用模型 (${counts.enabled} / ${counts.total})`}</span>
          <p className="mbot-cp-section__hint">从端点 `/v1beta/models` 拉取或手动添加 Gemini 模型 ID。</p>
        </div>
        <Button type="button" variant="secondary" size="sm" loading={fetching} disabled={busy} onClick={onFetchModels}>
          {!fetching ? <DownloadCloud size={13} /> : null}
          <span>拉取模型</span>
        </Button>
      </div>
      <div className="mbot-cp-models-toolbar">
        <Input size="sm" value={manualInput} placeholder="手动添加模型 ID（如 gemini-2.5-pro）" aria-label="手动添加 Gemini 模型 ID" onChange={(e) => setManualInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAdd(); } }} />
        <Button type="button" variant="secondary" size="sm" disabled={busy || !manualInput.trim()} onClick={handleAdd}>
          <Plus size={13} /><span>添加模型</span>
        </Button>
      </div>
      <AgyDraftModelsList models={models} busy={busy} onChangeModels={onChangeModels} />
    </div>
  );
}

async function fetchAgyDraftModelsAction(
  draft: AgyApiProviderDraft,
  setDraft: (updater: (prev: AgyApiProviderDraft) => AgyApiProviderDraft) => void,
  setFetching: (v: boolean) => void,
  setFeedback: (fb: AgyEditorFeedback) => void,
): Promise<void> {
  setFetching(true);
  setFeedback(null);
  try {
    const res = await daemonStore.fetchAgyApiProviderModels(buildAgyFetchModelsInput(draft));
    const merged = mergeFetchedAgyModels(draft.models, res.models);
    setDraft((prev) => ({ ...prev, models: merged }));
    setFeedback({ tone: 'ok', text: res.warning ?? `已从 /v1beta/models 拉取 ${res.models.length} 个模型，当前共 ${merged.length} 个。` });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '拉取 Gemini 模型列表失败。' });
  } finally { setFetching(false); }
}

async function saveAgyDraftAction(
  draft: AgyApiProviderDraft,
  setSaving: (v: boolean) => void,
  setFeedback: (fb: AgyEditorFeedback) => void,
  onSaved?: (saved: AgyApiProviderProfile) => void,
): Promise<void> {
  const errText = validateAgyApiDraft(draft);
  if (errText) { setFeedback({ tone: 'danger', text: errText }); return; }
  setSaving(true);
  setFeedback(null);
  try {
    const res = await daemonStore.saveAgyApiProvider(buildAgyApiUpsertInput(draft));
    if (res.provider) onSaved?.(res.provider);
    setFeedback({ tone: 'ok', text: `已保存 Gemini API 供应商「${draft.name.trim()}」。` });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '保存 Gemini API 供应商失败。' });
  } finally { setSaving(false); }
}

function useAgyApiEditorState(
  editingProfile: AgyApiProviderProfile | null,
  onSaved?: (saved: AgyApiProviderProfile) => void,
) {
  const [draft, setDraft] = useState<AgyApiProviderDraft>(() =>
    editingProfile ? draftFromAgyApiProfile(editingProfile) : createEmptyAgyApiDraft(),
  );
  const [showKey, setShowKey] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<AgyEditorFeedback>(null);

  useEffect(() => {
    setDraft(editingProfile ? draftFromAgyApiProfile(editingProfile) : createEmptyAgyApiDraft());
    setShowKey(false);
    setFeedback(null);
  }, [editingProfile]);

  const patchDraft = (patch: Partial<AgyApiProviderDraft>): void => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setFeedback(null);
  };

  return {
    draft, showKey, setShowKey, fetching, saving, feedback, patchDraft,
    handleFetchModels: () => fetchAgyDraftModelsAction(draft, setDraft, setFetching, setFeedback),
    handleSave: () => saveAgyDraftAction(draft, setSaving, setFeedback, onSaved),
  };
}

export interface AgyApiProviderEditorProps {
  readonly editingProfile: AgyApiProviderProfile | null;
  readonly embedded?: boolean;
  readonly onCancel?: () => void;
  readonly onSaved?: (saved: AgyApiProviderProfile) => void;
}

export function AgyApiProviderEditor({
  editingProfile,
  embedded = false,
  onCancel,
  onSaved,
}: AgyApiProviderEditorProps) {
  const state = useAgyApiEditorState(editingProfile, onSaved);
  const body = (
    <>
      <AgyProtocolHelperNote />
      <AgyCredentialFields
        draft={state.draft}
        showKey={state.showKey}
        onToggleKey={() => state.setShowKey((v) => !v)}
        onPatch={state.patchDraft}
      />
      <AgyDraftModelsSection
        models={state.draft.models}
        fetching={state.fetching}
        busy={state.saving}
        onFetchModels={() => void state.handleFetchModels()}
        onChangeModels={(models) => state.patchDraft({ models })}
      />
      {state.feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${state.feedback.tone}`}>{state.feedback.text}</div> : null}
      <div className="mbot-cp-editor__actions">
        {onCancel ? (
          <Button type="button" variant="ghost" size="sm" disabled={state.saving || state.fetching} onClick={onCancel}>取消</Button>
        ) : null}
        <Button type="button" variant="cta" size="sm" loading={state.saving} disabled={state.fetching} onClick={() => void state.handleSave()}>
          <CheckCircle2 size={13} /><span>{editingProfile ? '保存配置' : '保存并启用'}</span>
        </Button>
      </div>
    </>
  );

  if (embedded) return body;
  return (
    <div className="mbot-pd-config-box" aria-label="Antigravity Gemini API 编辑器">
      {body}
    </div>
  );
}
