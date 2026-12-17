/**
 * Purpose: Credentials summary strip, row-by-row model slots mapping table, and collapsible configuration editor for CustomProviderDetailPane & ClaudeProviderEditor.
 * Context: Extracted from CustomProviderDetailPane.tsx to keep each component concise and <= 50 lines per function.
 * Exports/Usage: Export ProviderConfigSummaryStrip, ProviderConfigEditPanel, and ClaudeModelSlotsTable.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./claudeProviderModel.ts, ./EngineDetailShared.tsx.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Eye, EyeOff, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Button, Input, Textarea } from '../../components/ui/index.ts';
import type { ClaudeProviderModelEntry, ClaudeProviderProfile, EngineRuntimeStatus } from '../../types/index.ts';
import {
  autoFillClaudeModelSlotsWithNames,
  maskProviderCredential,
  resolveSlotModelDisplayName,
  type ClaudeProviderDraft,
} from './claudeProviderModel.ts';
import { BinaryPathEditorRow } from './EngineDetailShared.tsx';
import { SlotModelPickerPopover } from './SlotModelPickerPopover.tsx';
import {
  applyAllSlots1mPatch,
  applySlot1mSuffix,
  areAllPopulatedSlots1m,
  hasAnyPopulatedSlot1m,
  hasSlot1mSuffix,
  type SlotModelsRecord,
} from './slotModelPickerModel.ts';
import './enginesSettings.css';

interface SlotMappingRowProps {
  readonly config: SlotRowConfig;
  readonly value: string;
  readonly nameValue: string;
  readonly models: readonly ClaudeProviderModelEntry[];
  readonly prefer1m: boolean;
  readonly onChange: (value: string) => void;
  readonly onNameChange: (name: string) => void;
}

interface SlotRowConfig {
  readonly roleLabel: string;
  readonly modelKey: keyof SlotModelsRecord;
  readonly nameKey: 'sonnetName' | 'opusName' | 'fableName' | 'haikuName' | 'subagentName' | 'defaultName';
  readonly placeholder: string;
  readonly namePlaceholder: string;
  readonly isDefaultRow?: boolean;
}

const SLOT_ROWS: readonly SlotRowConfig[] = [
  { roleLabel: 'Sonnet', modelKey: 'sonnetModel', nameKey: 'sonnetName', placeholder: 'claude-sonnet-4-5', get namePlaceholder() { return i18n.t('providers:claude.slots.sonnetNamePlaceholder'); } },
  { roleLabel: 'Opus', modelKey: 'opusModel', nameKey: 'opusName', placeholder: 'claude-opus-4-6', get namePlaceholder() { return i18n.t('providers:claude.slots.opusNamePlaceholder'); } },
  { roleLabel: 'Fable', modelKey: 'fableModel', nameKey: 'fableName', get placeholder() { return i18n.t('providers:claude.slots.fableModelPlaceholder'); }, get namePlaceholder() { return i18n.t('providers:claude.slots.fableNamePlaceholder'); } },
  { roleLabel: 'Haiku', modelKey: 'haikuModel', nameKey: 'haikuName', placeholder: 'claude-haiku-4-5', get namePlaceholder() { return i18n.t('providers:claude.slots.haikuNamePlaceholder'); } },
  { roleLabel: 'Subagent', modelKey: 'subagentModel', nameKey: 'subagentName', placeholder: 'claude-haiku-4-5', get namePlaceholder() { return i18n.t('providers:claude.slots.subagentNamePlaceholder'); } },
  { get roleLabel() { return i18n.t('providers:claude.slots.defaultRoleLabel'); }, modelKey: 'defaultModel', nameKey: 'defaultName', placeholder: 'claude-sonnet-4-5', get namePlaceholder() { return i18n.t('providers:claude.slots.defaultNamePlaceholder'); }, isDefaultRow: true },
];

function Slot1mCheckbox({
  roleLabel,
  value,
  onToggle,
}: {
  readonly roleLabel: string;
  readonly value: string;
  readonly onToggle: (checked: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  const checked = hasSlot1mSuffix(value);
  const disabled = value.trim().length === 0;
  return (
    <label
      className={`mbot-slots-1m-row-check${checked ? ' mbot-slots-1m-row-check--active' : ''}${disabled ? ' mbot-slots-1m-row-check--disabled' : ''}`}
      title={disabled ? t('claude.slots.requireModelTitle') : checked ? t('claude.slots.remove1mTitle') : t('claude.slots.add1mTitle')}
    >
      <input
        type="checkbox"
        className="mbot-slots-1m-checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={t('claude.slots.enable1mRoleAria', { roleLabel })}
        onChange={(e) => onToggle(e.target.checked)}
      />
      <span>1M</span>
    </label>
  );
}

function AllSlots1mCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  readonly checked: boolean;
  readonly indeterminate: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
}) {
  const { t } = useTranslation('providers');
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label
      className={`mbot-slots-1m-head-check${checked ? ' mbot-slots-1m-head-check--active' : ''}${disabled ? ' mbot-slots-1m-head-check--disabled' : ''}`}
      title={checked ? t('claude.slots.uncheckAll1mTitle') : t('claude.slots.checkAll1mTitle')}
    >
      <input
        ref={inputRef}
        type="checkbox"
        className="mbot-slots-1m-checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={t('claude.slots.enable1mAllAria')}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{t('claude.slots.enable1mLabel')}</span>
    </label>
  );
}

function selectModelIntoSlot(
  nextId: string,
  currentValue: string,
  currentName: string,
  models: readonly ClaudeProviderModelEntry[],
  prefer1m: boolean,
  onChange: (value: string) => void,
  onNameChange: (name: string) => void,
): void {
  if (!nextId) return;
  const prevAutoName = resolveSlotModelDisplayName(models, currentValue);
  const nextAutoName = resolveSlotModelDisplayName(models, nextId);
  const use1m = currentValue.trim() ? hasSlot1mSuffix(currentValue) : prefer1m;
  onChange(applySlot1mSuffix(nextId, use1m));
  if (nextAutoName && (!currentName.trim() || currentName.trim() === prevAutoName)) {
    onNameChange(nextAutoName);
  }
}

function ModelSlotMappingRow({ config, value, nameValue, models, prefer1m, onChange, onNameChange }: SlotMappingRowProps) {
  const { t } = useTranslation('providers');
  const { roleLabel, placeholder, namePlaceholder, isDefaultRow } = config;
  return (
    <div className={`mbot-slots-row${isDefaultRow ? ' mbot-slots-row--default' : ''}`}>
      <span className={`mbot-slots-pill${isDefaultRow ? ' mbot-slots-pill--default' : ''}`}>{roleLabel}</span>
      <Input
        size="sm"
        value={value}
        placeholder={placeholder}
        aria-label={t('claude.slots.actualModelAria', { roleLabel })}
        trailing={<Slot1mCheckbox roleLabel={roleLabel} value={value} onToggle={(checked) => onChange(applySlot1mSuffix(value, checked))} />}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="mbot-slots-name-group">
        <Input size="sm" value={nameValue} placeholder={namePlaceholder} aria-label={t('claude.slots.displayNameAria', { roleLabel })} onChange={(e) => onNameChange(e.target.value)} />
        <SlotModelPickerPopover roleLabel={roleLabel} value={value} models={models} onSelect={(nextId) => selectModelIntoSlot(nextId, value, nameValue, models, prefer1m, onChange, onNameChange)} />
      </div>
    </div>
  );
}

function extractSlotModelsRecord(draft: ClaudeProviderDraft): SlotModelsRecord {
  return {
    sonnetModel: draft.sonnetModel,
    opusModel: draft.opusModel,
    fableModel: draft.fableModel,
    haikuModel: draft.haikuModel,
    subagentModel: draft.subagentModel,
    defaultModel: draft.defaultModel,
  };
}

export function ClaudeModelSlotsTable({ draft, onPatch }: { readonly draft: ClaudeProviderDraft; readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void }) {
  const { t } = useTranslation('providers');
  const sortedModels = useMemo(() => [...draft.models].sort((a, b) => Number(b.enabled) - Number(a.enabled)), [draft.models]);
  const slotModels = extractSlotModelsRecord(draft);
  const hasModels = sortedModels.length > 0;
  const all1m = areAllPopulatedSlots1m(slotModels);
  const any1m = hasAnyPopulatedSlot1m(slotModels);
  const hasAnySlotValue = Object.values(slotModels).some((v) => v.trim().length > 0);
  return (
    <div className="mbot-slots-section">
      <div className="mbot-slots-head">
        <span className="mbot-cp-section__title">{t('claude.models.slotsTitle')}</span>
        <div className="mbot-slots-head__actions">
          <AllSlots1mCheckbox checked={all1m} indeterminate={any1m && !all1m} disabled={!hasAnySlotValue} onChange={(checked) => onPatch(applyAllSlots1mPatch(slotModels, checked))} />
          <Button type="button" variant="secondary" size="xs" disabled={!hasModels} title={hasModels ? t('claude.slots.autoFillTitle') : t('claude.slots.autoFillDisabledTitle')} onClick={() => onPatch(autoFillClaudeModelSlotsWithNames(draft.models, draft, { enable1m: all1m || any1m }))}>
            <Sparkles size={12} /><span>{t('claude.slots.autoFillBtn')}</span>
          </Button>
        </div>
      </div>
      <div className="mbot-slots-table" role="group" aria-label={t('claude.slots.tableAria')}>
        <div className="mbot-slots-table__head"><span>{t('claude.slots.colRole')}</span><span>{t('claude.slots.colActualModel')}</span><span>{t('claude.slots.colDisplayName')}</span></div>
        {SLOT_ROWS.map((row) => (
          <ModelSlotMappingRow
            key={row.modelKey}
            config={row}
            value={draft[row.modelKey]}
            nameValue={draft[row.nameKey]}
            models={sortedModels}
            prefer1m={all1m}
            onChange={(v) => onPatch({ [row.modelKey]: v } as Partial<ClaudeProviderDraft>)}
            onNameChange={(v) => onPatch({ [row.nameKey]: v } as Partial<ClaudeProviderDraft>)}
          />
        ))}
      </div>
    </div>
  );
}

export function ProviderConfigSummaryStrip({
  profile,
  claudeStatus,
}: {
  readonly profile: ClaudeProviderProfile;
  readonly claudeStatus: EngineRuntimeStatus;
}) {
  const { t } = useTranslation('providers');
  const maskedKey = maskProviderCredential(profile);
  const cliPath = claudeStatus.customPath ?? claudeStatus.binaryPath ?? t('claude.slots.pathAutoDetect');
  return (
    <div className="mbot-pd-summary-strip">
      <span className="mbot-pd-summary-strip__item">
        {t('claude.slots.endpointPrefix')}<code className="mbot-eng-preview__mono">{profile.baseUrl || t('claude.slots.defaultEndpoint')}</code>
      </span>
      {maskedKey ? (
        <span className="mbot-pd-summary-strip__item">
          {t('claude.slots.credentialPrefix')}<code className="mbot-eng-preview__mono">{maskedKey}</code>
        </span>
      ) : null}
      <span className="mbot-pd-summary-strip__item">
        Claude CLI：<code className="mbot-eng-preview__mono">{cliPath}</code>
      </span>
    </div>
  );
}

function ProviderPrimaryConfigFields({
  draft,
  showSecrets,
  onToggleSecrets,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly showSecrets: boolean;
  readonly onToggleSecrets: () => void;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('claude.editor.nameLabel')}</span>
        <Input size="sm" value={draft.name} onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">{t('claude.editor.baseUrlLabel')}</span>
        <Input size="sm" value={draft.baseUrl} placeholder={t('claude.editor.baseUrlPlaceholder')} onChange={(e) => onPatch({ baseUrl: e.target.value })} />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">{t('claude.editor.credentialLabel')}</span>
        <Input
          size="sm"
          type={showSecrets ? 'text' : 'password'}
          value={draft.authToken}
          placeholder={t('claude.editor.credentialPlaceholder')}
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleSecrets} aria-label={showSecrets ? t('claude.editor.hideCredentialAria') : t('claude.editor.showCredentialAria')}>
              {showSecrets ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          )}
          onChange={(e) => onPatch({ authToken: e.target.value })}
        />
      </label>
    </div>
  );
}

function ProviderAdvancedConfigDetails({
  draft,
  showSecrets,
  onPatch,
}: {
  readonly draft: ClaudeProviderDraft;
  readonly showSecrets: boolean;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>{t('claude.slots.advancedSummary')}</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <div className="mbot-cp-form-grid">
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">{t('claude.slots.fallbackKeyLabel')}</span>
            <Input size="sm" type={showSecrets ? 'text' : 'password'} value={draft.apiKey} onChange={(e) => onPatch({ apiKey: e.target.value })} />
          </label>
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">{t('claude.editor.websiteLabel')}</span>
            <Input size="sm" value={draft.websiteUrl} onChange={(e) => onPatch({ websiteUrl: e.target.value })} />
          </label>
          <label className="mbot-cp-field mbot-cp-field--full">
            <span className="mbot-cp-field__label">{t('claude.editor.headersLabel')}</span>
            <Textarea rows={2} value={draft.customHeadersText} style={{ minHeight: 54, fontFamily: 'var(--font-mono)', fontSize: 12 }} onChange={(e) => onPatch({ customHeadersText: e.target.value })} />
          </label>
        </div>
        <ClaudeModelSlotsTable draft={draft} onPatch={onPatch} />
      </div>
    </details>
  );
}

export interface ProviderConfigEditPanelProps {
  readonly draft: ClaudeProviderDraft;
  readonly claudeStatus: EngineRuntimeStatus;
  readonly showSecrets: boolean;
  readonly saving: boolean;
  readonly enginesSaving: boolean;
  readonly onToggleSecrets: () => void;
  readonly onPatch: (patch: Partial<ClaudeProviderDraft>) => void;
  readonly onSaveCustomPath: (customPath: string | null) => Promise<void>;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}

export function ProviderConfigEditPanel(props: ProviderConfigEditPanelProps) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-pd-config-box">
      <ProviderPrimaryConfigFields draft={props.draft} showSecrets={props.showSecrets} onToggleSecrets={props.onToggleSecrets} onPatch={props.onPatch} />
      <BinaryPathEditorRow status={props.claudeStatus} saving={props.enginesSaving} label={t('claude.slots.cliPathLabel')} onSavePath={(p) => void props.onSaveCustomPath(p)} />
      <ProviderAdvancedConfigDetails draft={props.draft} showSecrets={props.showSecrets} onPatch={props.onPatch} />
      <div className="mbot-cp-editor__actions">
        <Button type="button" variant="ghost" size="sm" disabled={props.saving} onClick={props.onCancel}>{t('common.actions.cancel')}</Button>
        <Button type="button" variant="cta" size="sm" loading={props.saving} onClick={props.onSave}>{t('common.actions.saveConfig')}</Button>
      </div>
    </div>
  );
}
