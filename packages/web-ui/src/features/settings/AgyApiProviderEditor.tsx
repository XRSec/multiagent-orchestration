/**
 * Purpose: Create/edit form for Antigravity Gemini-protocol API providers and shared Harness selector bar for Add Provider.
 * Context: Supports native Gemini API endpoints (official or reverse proxy via GOOGLE_GEMINI_BASE_URL + GEMINI_API_KEY) with zero local protocol proxy.
 * Exports/Usage: Export AgyApiProviderEditor, ProviderHarnessSelectorBar, CREATE_HARNESS_OPTIONS, and ProviderCreateHarness.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./agyApiProviderModel.ts, ./agyApiProvider.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, DownloadCloud, Eye, EyeOff, Info, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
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
  { value: 'claude-code', get label() { return i18n.t('providers:agy.api.claudeHarnessOption'); } },
  { value: 'agy', get label() { return i18n.t('providers:agy.api.agyHarnessOption'); } },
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
  const { t } = useTranslation('providers');
  const hint = harness === 'agy' ? t('agy.api.agyHarnessHint') : t('agy.api.claudeHarnessHint');
  return (
    <div className="mbot-cp-harness-bar" aria-label={t('agy.api.harnessSelectorAria')}>
      <div className="mbot-cp-harness-bar__meta">
        <span className="mbot-cp-harness-bar__label">{t('agy.api.targetHarnessLabel')}</span>
        <span className="mbot-cp-harness-bar__hint">{hint}</span>
      </div>
      <SegmentedControl
        size="sm"
        ariaLabel={t('agy.api.selectHarnessAria')}
        options={CREATE_HARNESS_OPTIONS.map((opt) => ({ ...opt, disabled }))}
        value={harness}
        onChange={onChange}
      />
    </div>
  );
}

function AgyProtocolHelperNote() {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-api-note">
      <Info size={14} aria-hidden="true" />
      <span>{t('agy.api.protocolNote')}</span>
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
  const { t } = useTranslation('providers');
  const keyPlaceholder = draft.hasApiKey ? t('agy.api.keySavedPlaceholder') : t('agy.api.keyNewPlaceholder');
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('agy.api.nameLabel')}</span>
        <Input size="sm" value={draft.name} placeholder={t('agy.api.namePlaceholder')} onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('agy.api.baseUrlLabel')}</span>
        <Input
          size="sm"
          value={draft.baseUrl}
          placeholder={t('agy.api.baseUrlPlaceholder')}
          onChange={(e) => onPatch({ baseUrl: e.target.value })}
        />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">
          {draft.hasApiKey && draft.maskedApiKey
            ? t('agy.api.apiKeyLabelCurrent', { masked: draft.maskedApiKey })
            : t('agy.api.apiKeyLabelRequired')}
        </span>
        <Input
          size="sm"
          type={showKey ? 'text' : 'password'}
          value={draft.apiKey}
          placeholder={keyPlaceholder}
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleKey} aria-label={showKey ? t('agy.api.hideKeyAria') : t('agy.api.showKeyAria')}>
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
  const { t } = useTranslation('providers');
  return (
    <div className={`mbot-cp-model-row${model.enabled ? '' : ' mbot-cp-model-row--disabled'}`} role="listitem">
      <div className="mbot-cp-model-row__meta">
        <span className="mbot-cp-model-row__name">{model.displayName && model.displayName !== model.id ? model.displayName : model.id}</span>
        {model.displayName && model.displayName !== model.id ? <code className="mbot-cp-model-row__id">{model.id}</code> : null}
        {model.source ? <Badge tone="outline" size="xs" mono>{model.source}</Badge> : null}
      </div>
      <div className="mbot-agy-api-model-actions">
        <Switch checked={model.enabled} disabled={busy} ariaLabel={t('common.models.enableModelAria', { id: model.id })} onCheckedChange={(checked) => onToggle(model.id, checked)} />
        <button type="button" className="mbot-agy-api-model-del" disabled={busy} aria-label={t('common.models.removeModelAria', { id: model.id })} onClick={() => onRemove(model.id)}>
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
  const { t } = useTranslation('providers');
  if (models.length === 0) {
    return <div className="mbot-cp-models-empty">{t('agy.api.emptyDraftModels')}</div>;
  }
  return (
    <div className="mbot-cp-models-list" role="list" aria-label={t('agy.api.draftModelsListAria')}>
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
  const { t } = useTranslation('providers');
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
          <span className="mbot-cp-section__title">{t('common.models.availableWithCount', { enabled: counts.enabled, total: counts.total })}</span>
          <p className="mbot-cp-section__hint">{t('agy.api.draftModelsHint')}</p>
        </div>
        <Button type="button" variant="secondary" size="sm" loading={fetching} disabled={busy} onClick={onFetchModels}>
          {!fetching ? <DownloadCloud size={13} /> : null}
          <span>{t('common.actions.fetchModels')}</span>
        </Button>
      </div>
      <div className="mbot-cp-models-toolbar">
        <Input size="sm" value={manualInput} placeholder={t('agy.api.manualAddPlaceholder')} aria-label={t('agy.api.manualAddAria')} onChange={(e) => setManualInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAdd(); } }} />
        <Button type="button" variant="secondary" size="sm" disabled={busy || !manualInput.trim()} onClick={handleAdd}>
          <Plus size={13} /><span>{t('common.actions.addModel')}</span>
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
    setFeedback({
      tone: 'ok',
      text: res.warning ?? i18n.t('providers:agy.api.fetchedFromBeta', { fetched: res.models.length, total: merged.length }),
    });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:agy.api.fetchModelsFailed') });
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
    setFeedback({ tone: 'ok', text: i18n.t('providers:agy.api.savedProvider', { name: draft.name.trim() }) });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : i18n.t('providers:agy.api.saveProviderFailed') });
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
  const { t } = useTranslation('providers');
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
          <Button type="button" variant="ghost" size="sm" disabled={state.saving || state.fetching} onClick={onCancel}>{t('common.actions.cancel')}</Button>
        ) : null}
        <Button type="button" variant="cta" size="sm" loading={state.saving} disabled={state.fetching} onClick={() => void state.handleSave()}>
          <CheckCircle2 size={13} /><span>{editingProfile ? t('common.actions.saveConfig') : t('common.actions.saveAndEnable')}</span>
        </Button>
      </div>
    </>
  );

  if (embedded) return body;
  return (
    <div className="mbot-pd-config-box" aria-label={t('agy.api.editorAria')}>
      {body}
    </div>
  );
}
