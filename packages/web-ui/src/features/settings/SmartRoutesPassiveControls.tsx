/**
 * Purpose: Per-platform passive (subagent) model controls and override-partner picker for Partner Models in Smart Routes.
 * Context: Configures AGY ModelTier and Claude Code model IDs for subagent invocation globally and per partner; re-exports helper executors from SmartRoutesPassiveHelpers.tsx.
 * Exports/Usage: Export DefaultPassiveModelsRow, PartnerPassiveModelsBar, AddPartnerOverridePicker, buildPartnerPassiveUpdateInput, and override helpers.
 * Prerequisites: React 19, lucide-react, react-i18next, ../../types/index.ts, ../sidebar/sidebarSelectors.ts, ./SmartRoutesPassiveHelpers.tsx.
 */
import { useState, type KeyboardEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import type {
  CatalogModelEntry,
  ModelTier,
  PassiveModelsConfig,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { OrphanPassiveModelNotice, hasOrphanClaudePassiveModel } from './OrphanPassiveModelNotice.tsx';

export {
  buildPartnerPassiveUpdateInput,
  buildPartnerResetOverrideInput,
  executeResetPartnerOverride,
  executeSaveDefaultPassive,
  executeSaveDefaultSlot,
  executeSavePartnerOverride,
  executeSavePartnerPassive,
  hasExplicitPassiveOverride,
  hasPersistedPartnerOverride,
  type DefaultModelSlot,
  type FallbackDefaultsState,
} from './SmartRoutesPassiveHelpers.tsx';

const AGY_PASSIVE_TIERS: readonly { readonly value: ModelTier; readonly label: string }[] = [
  { value: 'inherit', get label() { return i18n.t('providers:routes.passive.followMainSession'); } },
  { value: 'flash', label: 'flash' },
  { value: 'flash_lite', label: 'flash_lite' },
  { value: 'pro', label: 'pro' },
];

const CLAUDE_PRESET_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: 'inherit', get label() { return i18n.t('providers:routes.passive.followMainSession'); } },
  { value: 'fable', label: 'fable' },
  { value: 'haiku', label: 'haiku' },
  { value: 'sonnet', label: 'sonnet' },
  { value: 'opus', label: 'opus' },
];

const CUSTOM_SENTINEL = '__custom__';

interface ClaudeSelectOption {
  readonly value: string;
  readonly label: string;
}

interface AgyPassiveSelectProps {
  readonly ariaLabel: string;
  readonly value: ModelTier | null | undefined;
  readonly allowGlobalFollow: boolean;
  readonly globalFollowLabel: string;
  readonly disabled: boolean;
  readonly onChange: (next: ModelTier | null) => void;
}

interface ClaudePassiveCustomEditorProps {
  readonly ariaLabel: string;
  readonly draft: string;
  readonly disabled: boolean;
  readonly onDraftChange: (value: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}

interface ClaudePassiveSelectInputProps {
  readonly ariaLabel: string;
  readonly value: string | null | undefined;
  readonly catalog: readonly CatalogModelEntry[];
  readonly allowGlobalFollow: boolean;
  readonly globalFollowLabel: string;
  readonly disabled: boolean;
  readonly onChange: (next: string | null) => void;
}

export interface DefaultPassiveModelsRowProps {
  readonly passiveModels: PassiveModelsConfig | null | undefined;
  readonly catalog: readonly CatalogModelEntry[];
  readonly saving: boolean;
  readonly showClaude?: boolean;
  readonly onChangeAgy: (tier: ModelTier) => void;
  readonly onChangeClaude: (modelId: string | null) => void;
}

export interface PartnerPassiveModelsBarProps {
  readonly partnerName: string;
  readonly passiveModels: PassiveModelsConfig | null | undefined;
  readonly globalDefaultPassive: PassiveModelsConfig | null | undefined;
  readonly catalog: readonly CatalogModelEntry[];
  readonly disabled: boolean;
  readonly showClaude?: boolean;
  readonly onChangeAgy: (tier: ModelTier | null) => void;
  readonly onChangeClaude: (modelId: string | null) => void;
}

function buildClaudePassiveOptions(
  catalog: readonly CatalogModelEntry[],
  currentValue: string,
): ClaudeSelectOption[] {
  const seen = new Set<string>(CLAUDE_PRESET_OPTIONS.map((opt) => opt.value));
  const options: ClaudeSelectOption[] = [...CLAUDE_PRESET_OPTIONS];

  for (const item of catalog) {
    if (item.enabled === false || item.engine !== 'claude-code' || seen.has(item.id)) continue;
    seen.add(item.id);
    const displayName = item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id;
    const label = item.providerName ? `${displayName} · ${item.providerName}` : displayName;
    options.push({ value: item.id, label });
  }

  if (currentValue && !seen.has(currentValue)) {
    options.push({ value: currentValue, label: currentValue });
  }
  return options;
}

function resolvePassiveSelectTitle(
  options: readonly ClaudeSelectOption[],
  selectValue: string,
  globalFollowLabel: string,
): string | undefined {
  if (selectValue === '') return globalFollowLabel || undefined;
  return options.find((opt) => opt.value === selectValue)?.label ?? (selectValue || undefined);
}

function AgyPassiveSelect({
  ariaLabel, value, allowGlobalFollow, globalFollowLabel, disabled, onChange,
}: AgyPassiveSelectProps) {
  const selectValue = allowGlobalFollow ? (value ?? '') : (value ?? 'inherit');
  const title = resolvePassiveSelectTitle(AGY_PASSIVE_TIERS, selectValue, globalFollowLabel);
  return (
    <select
      className="mbot-sr-passive-select"
      aria-label={ariaLabel}
      title={title}
      value={selectValue}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === '' ? null : (e.target.value as ModelTier))}
    >
      {allowGlobalFollow ? <option value="">{globalFollowLabel}</option> : null}
      {AGY_PASSIVE_TIERS.map((tier) => <option key={tier.value} value={tier.value}>{tier.label}</option>)}
    </select>
  );
}

function ClaudePassiveCustomEditor({
  ariaLabel, draft, disabled, onDraftChange, onCommit, onCancel,
}: ClaudePassiveCustomEditorProps) {
  const { t } = useTranslation('providers');
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); onCommit(); }
    else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  };
  return (
    <span className="mbot-sr-passive-custom-edit">
      <input
        type="text"
        className="mbot-sr-passive-input"
        aria-label={t('routes.passive.customIdAria', { ariaLabel })}
        placeholder={t('routes.passive.customIdPlaceholder')}
        value={draft}
        disabled={disabled}
        autoFocus
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      <button type="button" className="mbot-sr-passive-btn" disabled={disabled || !draft.trim()} onClick={onCommit}>{t('common.actions.confirm')}</button>
      <button type="button" className="mbot-sr-passive-btn" disabled={disabled} onClick={onCancel}>{t('common.actions.cancel')}</button>
    </span>
  );
}

function ClaudePassiveSelectInput(props: ClaudePassiveSelectInputProps) {
  const { t } = useTranslation('providers');
  const { ariaLabel, value, catalog, allowGlobalFollow, globalFollowLabel, disabled, onChange } = props;
  const [editingCustom, setEditingCustom] = useState(false);
  const [customDraft, setCustomDraft] = useState('');
  const selectValue = allowGlobalFollow ? (value ?? '') : (value ?? 'inherit');
  const options = buildClaudePassiveOptions(catalog, selectValue);

  if (editingCustom) {
    return (
      <ClaudePassiveCustomEditor
        ariaLabel={ariaLabel}
        draft={customDraft}
        disabled={disabled}
        onDraftChange={setCustomDraft}
        onCommit={() => { if (customDraft.trim()) onChange(customDraft.trim()); setEditingCustom(false); }}
        onCancel={() => setEditingCustom(false)}
      />
    );
  }
  return (
    <select
      className="mbot-sr-passive-select"
      aria-label={ariaLabel}
      title={resolvePassiveSelectTitle(options, selectValue, globalFollowLabel)}
      value={selectValue}
      disabled={disabled}
      onChange={(e) => {
        if (e.target.value === CUSTOM_SENTINEL) { setCustomDraft(selectValue); setEditingCustom(true); return; }
        onChange(e.target.value === '' ? null : e.target.value);
      }}
    >
      {allowGlobalFollow ? <option value="">{globalFollowLabel}</option> : null}
      {options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      <option value={CUSTOM_SENTINEL}>{t('routes.passive.customIdOption')}</option>
    </select>
  );
}

export function DefaultPassiveModelsRow({
  passiveModels, catalog, saving, showClaude = true, onChangeAgy, onChangeClaude,
}: DefaultPassiveModelsRowProps) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-default-row mbot-sr-default-row--passive">
      <div className="mbot-sr-default-row__left">
        <div className="mbot-sr-default-row__info">
          <span className="mbot-sr-default-row__title">{t('routes.passive.defaultPassiveTitle')}</span>
          <span className="mbot-sr-default-row__desc">{t('routes.passive.defaultPassiveDesc')}</span>
        </div>
      </div>
      <div className="mbot-sr-passive-controls">
        <label className="mbot-sr-passive-pill">
          <span className="mbot-sr-passive-pill__label">AGY</span>
          <AgyPassiveSelect
            ariaLabel={t('routes.passive.defaultAgyAria')}
            value={passiveModels?.agy}
            allowGlobalFollow={false}
            globalFollowLabel=""
            disabled={saving}
            onChange={(next) => onChangeAgy(next ?? 'inherit')}
          />
        </label>
        {showClaude ? (
          <label className="mbot-sr-passive-pill">
            <span className="mbot-sr-passive-pill__label">Claude</span>
            <ClaudePassiveSelectInput
              ariaLabel={t('routes.passive.defaultClaudeAria')}
              value={passiveModels?.['claude-code']}
              catalog={catalog}
              allowGlobalFollow={false}
              globalFollowLabel=""
              disabled={saving}
              onChange={(next) => onChangeClaude(next ?? 'inherit')}
            />
          </label>
        ) : hasOrphanClaudePassiveModel(passiveModels?.['claude-code']) ? (
          <OrphanPassiveModelNotice value={passiveModels!['claude-code']!} disabled={saving} onClear={() => onChangeClaude(null)} />
        ) : null}
      </div>
    </div>
  );
}

export function PartnerPassiveModelsBar({
  partnerName, passiveModels, globalDefaultPassive, catalog, disabled, showClaude = true, onChangeAgy, onChangeClaude,
}: PartnerPassiveModelsBarProps) {
  const { t } = useTranslation('providers');
  const globalAgy = globalDefaultPassive?.agy ?? 'inherit';
  const globalClaude = globalDefaultPassive?.['claude-code'] ?? 'inherit';

  return (
    <div className="mbot-sr-partner-passive-bar">
      <span className="mbot-sr-partner-passive-bar__label">{t('routes.passive.partnerPassiveLabel')}</span>
      <div className="mbot-sr-passive-controls">
        <label className="mbot-sr-passive-pill">
          <span className="mbot-sr-passive-pill__label">{t('routes.passive.agyPassiveLabel')}</span>
          <AgyPassiveSelect
            ariaLabel={t('routes.passive.partnerAgyAria', { name: partnerName })}
            value={passiveModels?.agy}
            allowGlobalFollow
            globalFollowLabel={t('routes.passive.followGlobalDefault', { value: globalAgy })}
            disabled={disabled}
            onChange={onChangeAgy}
          />
        </label>
        {showClaude ? (
          <label className="mbot-sr-passive-pill">
            <span className="mbot-sr-passive-pill__label">{t('routes.passive.claudePassiveLabel')}</span>
            <ClaudePassiveSelectInput
              ariaLabel={t('routes.passive.partnerClaudeAria', { name: partnerName })}
              value={passiveModels?.['claude-code']}
              catalog={catalog}
              allowGlobalFollow
              globalFollowLabel={t('routes.passive.followGlobalDefault', { value: globalClaude })}
              disabled={disabled}
              onChange={onChangeClaude}
            />
          </label>
        ) : hasOrphanClaudePassiveModel(passiveModels?.['claude-code']) ? (
          <OrphanPassiveModelNotice value={passiveModels!['claude-code']!} disabled={disabled} onClear={() => onChangeClaude(null)} />
        ) : null}
      </div>
    </div>
  );
}

export function AddPartnerOverridePicker({
  partners,
  unoverriddenPartners,
  onAddOverride,
}: {
  readonly partners: readonly RegisteredPartnerRecord[];
  readonly unoverriddenPartners: readonly RegisteredPartnerRecord[];
  readonly onAddOverride: (partnerId: string) => void;
}) {
  const { t } = useTranslation('providers');
  const selectableUnoverridden = filterSelectablePartners(unoverriddenPartners);
  const selectablePartners = filterSelectablePartners(partners);
  const hasEditable = selectableUnoverridden.some((p) => !p.readOnly);
  return (
    <div className="mbot-sr-partner-picker">
      <select
        className="mbot-sr-partner-picker__select"
        aria-label={t('routes.defaults.overrideSingleTitle')}
        value=""
        disabled={!hasEditable}
        onChange={(e) => {
          if (e.target.value) onAddOverride(e.target.value);
        }}
      >
        <option value="" disabled>{selectablePartners.length === 0 ? t('routes.passive.noAvailablePartners') : t('routes.defaults.overrideSingleTitle')}</option>
        {selectableUnoverridden.map((partner) => {
          const name = getPartnerDisplayName(partner.partnerId, partners);
          return (
            <option key={partner.partnerId} value={partner.partnerId} disabled={Boolean(partner.readOnly)}>
              {partner.readOnly ? t('routes.passive.readOnlySuffix', { name }) : name}
            </option>
          );
        })}
      </select>
      <ChevronDown size={13} className="mbot-sr-partner-picker__chevron" aria-hidden="true" />
    </div>
  );
}
