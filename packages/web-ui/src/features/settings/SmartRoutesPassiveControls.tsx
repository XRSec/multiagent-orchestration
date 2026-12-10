/**
 * Purpose: Per-platform passive (subagent) model controls and override-partner helpers for「伙伴的模型」in Smart Routes.
 * Context: Configures AGY ModelTier and Claude Code model IDs for subagent invocation globally and per partner, plus partner override helpers.
 * Exports/Usage: Export DefaultPassiveModelsRow, PartnerPassiveModelsBar, AddPartnerOverridePicker, buildPartnerPassiveUpdateInput, and override helpers.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ../sidebar/sidebarSelectors.ts, ./smartRoutesModel.ts.
 */
import { useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import { ChevronDown } from 'lucide-react';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  mergePassiveModelsConfig,
  type CatalogModelEntry,
  type ModelTier,
  type PartnerDetailRecord,
  type PassiveModelsConfig,
  type RegisteredPartnerRecord,
  type UpsertPartnerInput,
} from '../../types/index.ts';
import type { UnifiedModelSelectionPatch } from '../model-selector/UnifiedModelSelector.tsx';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { OrphanPassiveModelNotice, hasOrphanClaudePassiveModel } from './OrphanPassiveModelNotice.tsx';
import { buildPartnerModelUpdateInput } from './smartRoutesModel.ts';

const AGY_PASSIVE_TIERS: readonly { readonly value: ModelTier; readonly label: string }[] = [
  { value: 'inherit', label: '跟随主会话 (inherit)' },
  { value: 'flash', label: 'flash' },
  { value: 'flash_lite', label: 'flash_lite' },
  { value: 'pro', label: 'pro' },
];

const CLAUDE_PRESET_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: 'inherit', label: '跟随主会话 (inherit)' },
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

function normalizePassivePayload(next: PassiveModelsConfig | null | undefined): PassiveModelsConfig | null {
  if (!next) return null;
  const agy = next.agy ?? undefined;
  const claude = next['claude-code']?.trim() || undefined;
  if (!agy && !claude) return null;
  return { ...(agy ? { agy } : {}), ...(claude ? { 'claude-code': claude } : {}) };
}

export function hasExplicitPassiveOverride(passive: PassiveModelsConfig | null | undefined): boolean {
  return Boolean(passive?.agy?.trim() || passive?.['claude-code']?.trim());
}

export function hasPersistedPartnerOverride(
  partner: RegisteredPartnerRecord,
  detail?: PartnerDetailRecord,
): boolean {
  const activeRaw = detail
    ? detail.manifest.defaultModel
    : (partner.defaultModel !== undefined ? partner.defaultModel : partner.model);
  const passive = detail?.manifest.passiveModels ?? partner.passiveModels;
  const tier = detail?.manifest.modelTier ?? partner.modelTier;
  const fallbacks = detail?.manifest.fallbackModels ?? partner.fallbackModels ?? [];
  return (
    Boolean(activeRaw?.trim()) ||
    hasExplicitPassiveOverride(passive) ||
    tier !== 'inherit' ||
    fallbacks.length > 0
  );
}

export function buildPartnerResetOverrideInput(detail: PartnerDetailRecord): UpsertPartnerInput {
  return {
    ...buildPartnerModelUpdateInput(detail, {
      engine: detail.defaultHarness,
      modelId: null,
      effortLevel: detail.manifest.defaultEffort ?? 'high',
      ultracode: false,
    }),
    modelTier: 'inherit',
    fallbackModels: [],
    passiveModels: null,
  };
}

export function buildPartnerPassiveUpdateInput(
  detail: PartnerDetailRecord,
  nextPassiveModels: PassiveModelsConfig | null,
): UpsertPartnerInput {
  const m = detail.manifest;
  return {
    id: detail.id,
    name: m.name,
    description: m.description,
    defaultHarness: detail.defaultHarness,
    modelTier: m.modelTier,
    ...(m.harnessModels ? { harnessModels: { ...m.harnessModels } } : {}),
    passiveModels: normalizePassivePayload(nextPassiveModels),
    nativeTools: [...m.nativeTools],
    soulMarkdown: detail.soulMarkdown,
    mcpConfig: { servers: { ...detail.mcpConfig.servers } },
    skills: [...m.skills],
    ...(m.tags ? { tags: [...m.tags] } : {}),
    ...(m.mainAgent !== undefined ? { mainAgent: m.mainAgent } : {}),
    ...(m.subagent !== undefined ? { subagent: m.subagent } : {}),
    defaultModel: m.defaultModel ?? null,
    defaultEffort: m.defaultEffort ?? null,
    ...(m.ultracode !== undefined ? { ultracode: m.ultracode } : {}),
    ...(m.fallbackModels ? { fallbackModels: [...m.fallbackModels] } : {}),
    ...(m.defaultPermissionMode ? { defaultPermissionMode: m.defaultPermissionMode } : {}),
    ...(m.skillGrants ? { skillGrants: m.skillGrants } : {}),
    ...(m.delegatesTo ? { delegatesTo: [...m.delegatesTo] } : {}),
  };
}

function AgyPassiveSelect({
  ariaLabel, value, allowGlobalFollow, globalFollowLabel, disabled, onChange,
}: AgyPassiveSelectProps) {
  const selectValue = allowGlobalFollow ? (value ?? '') : (value ?? 'inherit');
  return (
    <select
      className="mbot-sr-passive-select"
      aria-label={ariaLabel}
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
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); onCommit(); }
    else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  };
  return (
    <span className="mbot-sr-passive-custom-edit">
      <input
        type="text"
        className="mbot-sr-passive-input"
        aria-label={`${ariaLabel} 自定义模型 ID`}
        placeholder="输入模型 ID（如 claude-haiku-4-5）"
        value={draft}
        disabled={disabled}
        autoFocus
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      <button type="button" className="mbot-sr-passive-btn" disabled={disabled || !draft.trim()} onClick={onCommit}>确定</button>
      <button type="button" className="mbot-sr-passive-btn" disabled={disabled} onClick={onCancel}>取消</button>
    </span>
  );
}

function ClaudePassiveSelectInput(props: ClaudePassiveSelectInputProps) {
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
      value={selectValue}
      disabled={disabled}
      onChange={(e) => {
        if (e.target.value === CUSTOM_SENTINEL) { setCustomDraft(selectValue); setEditingCustom(true); return; }
        onChange(e.target.value === '' ? null : e.target.value);
      }}
    >
      {allowGlobalFollow ? <option value="">{globalFollowLabel}</option> : null}
      {options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      <option value={CUSTOM_SENTINEL}>自定义模型 ID…</option>
    </select>
  );
}

export function DefaultPassiveModelsRow({
  passiveModels, catalog, saving, showClaude = true, onChangeAgy, onChangeClaude,
}: DefaultPassiveModelsRowProps) {
  return (
    <div className="mbot-sr-default-row mbot-sr-default-row--passive">
      <div className="mbot-sr-default-row__left">
        <div className="mbot-sr-default-row__info">
          <span className="mbot-sr-default-row__title">默认被动模型（Subagent）</span>
          <span className="mbot-sr-default-row__desc">被委派为 Subagent 执行时使用的分平台默认模型，伙伴未单独覆盖时按此生效</span>
        </div>
      </div>
      <div className="mbot-sr-passive-controls">
        <label className="mbot-sr-passive-pill">
          <span className="mbot-sr-passive-pill__label">AGY</span>
          <AgyPassiveSelect
            ariaLabel="默认 AGY 被动模型"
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
              ariaLabel="默认 Claude 被动模型"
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
  const globalAgy = globalDefaultPassive?.agy ?? 'inherit';
  const globalClaude = globalDefaultPassive?.['claude-code'] ?? 'inherit';

  return (
    <div className="mbot-sr-partner-passive-bar">
      <span className="mbot-sr-partner-passive-bar__label">被动模型（分平台）</span>
      <div className="mbot-sr-passive-controls">
        <label className="mbot-sr-passive-pill">
          <span className="mbot-sr-passive-pill__label">AGY 被动</span>
          <AgyPassiveSelect
            ariaLabel={`${partnerName} AGY 被动模型`}
            value={passiveModels?.agy}
            allowGlobalFollow
            globalFollowLabel={`跟随全局默认 (${globalAgy})`}
            disabled={disabled}
            onChange={onChangeAgy}
          />
        </label>
        {showClaude ? (
          <label className="mbot-sr-passive-pill">
            <span className="mbot-sr-passive-pill__label">Claude 被动</span>
            <ClaudePassiveSelectInput
              ariaLabel={`${partnerName} Claude 被动模型`}
              value={passiveModels?.['claude-code']}
              catalog={catalog}
              allowGlobalFollow
              globalFollowLabel={`跟随全局默认 (${globalClaude})`}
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
  const selectableUnoverridden = filterSelectablePartners(unoverriddenPartners);
  const selectablePartners = filterSelectablePartners(partners);
  const hasEditable = selectableUnoverridden.some((p) => !p.readOnly);
  return (
    <div className="mbot-sr-partner-picker">
      <select
        className="mbot-sr-partner-picker__select"
        aria-label="为一位伙伴单独设置"
        value=""
        disabled={!hasEditable}
        onChange={(e) => {
          if (e.target.value) onAddOverride(e.target.value);
        }}
      >
        <option value="" disabled>{selectablePartners.length === 0 ? '暂无可用伙伴' : '为一位伙伴单独设置'}</option>
        {selectableUnoverridden.map((partner) => {
          const name = getPartnerDisplayName(partner.partnerId, partners);
          return (
            <option key={partner.partnerId} value={partner.partnerId} disabled={Boolean(partner.readOnly)}>
              {partner.readOnly ? `${name}（只读）` : name}
            </option>
          );
        })}
      </select>
      <ChevronDown size={13} className="mbot-sr-partner-picker__chevron" aria-hidden="true" />
    </div>
  );
}

export interface FallbackDefaultsState {
  readonly defaultStartupModel?: string | null;
  readonly defaultAuxModel?: string | null;
  readonly defaultPassiveModels?: PassiveModelsConfig | null;
}

export async function executeSaveDefaultSlot(
  slot: 'startup' | 'aux',
  patch: UnifiedModelSelectionPatch,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  const payload = slot === 'startup' ? { defaultStartupModel: patch.modelId } : { defaultAuxModel: patch.modelId };
  try {
    await daemonStore.saveSettings(payload);
    setFallbackDefaults((prev) => ({ ...prev, ...payload }));
    const okMsg = slot === 'startup'
      ? (patch.modelId ? '已更新默认模型。' : '已将默认模型恢复为跟随系统默认。')
      : (patch.modelId ? '已更新辅助模型。' : '已将辅助模型恢复为跟随默认模型。');
    onFeedback?.(okMsg);
  } catch (err) {
    onError?.(err instanceof Error ? err.message : '保存默认模型配置失败。');
  }
}

export async function executeSaveDefaultPassive(
  currentPassive: PassiveModelsConfig | null,
  patch: PassiveModelsConfig,
  setFallbackDefaults: Dispatch<SetStateAction<FallbackDefaultsState>>,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  const nextPassive = mergePassiveModelsConfig(currentPassive, patch);
  try {
    await daemonStore.saveSettings({ defaultPassiveModels: nextPassive });
    setFallbackDefaults((prev) => ({ ...prev, defaultPassiveModels: nextPassive }));
    onFeedback?.('已更新默认被动模型。');
  } catch (err) {
    onError?.(err instanceof Error ? err.message : '保存默认被动模型失败。');
  }
}

export async function executeSavePartnerOverride(
  partner: RegisteredPartnerRecord,
  displayName: string,
  patch: UnifiedModelSelectionPatch,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  try {
    const detail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!detail) throw new Error(`未找到伙伴「${displayName}」的完整配置。`);
    const nextInput = {
      ...buildPartnerModelUpdateInput(detail, patch),
      ...(detail.manifest.passiveModels ? { passiveModels: { ...detail.manifest.passiveModels } } : {}),
    };
    await daemonStore.savePartner('edit', nextInput, partner.partnerId);
    onFeedback?.(patch.modelId ? `已更新「${displayName}」的专属模型配置。` : `已将「${displayName}」主动模型恢复为跟随默认模型。`);
  } catch (err) {
    onError?.(err instanceof Error ? err.message : `更新伙伴「${displayName}」模型配置失败。`);
  }
}

export async function executeSavePartnerPassive(
  partner: RegisteredPartnerRecord,
  displayName: string,
  patch: PassiveModelsConfig,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  try {
    const detail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!detail) throw new Error(`未找到伙伴「${displayName}」的完整配置。`);
    const nextPassive = mergePassiveModelsConfig(detail.manifest.passiveModels, patch);
    await daemonStore.savePartner('edit', buildPartnerPassiveUpdateInput(detail, nextPassive), partner.partnerId);
    onFeedback?.(`已更新「${displayName}」的被动模型配置。`);
  } catch (err) {
    onError?.(err instanceof Error ? err.message : `更新伙伴「${displayName}」被动模型失败。`);
  }
}

export async function executeResetPartnerOverride(
  partner: RegisteredPartnerRecord,
  displayName: string,
  detail: PartnerDetailRecord | undefined,
  onFeedback?: (message: string) => void,
  onError?: (message: string | null) => void,
): Promise<void> {
  if (!hasPersistedPartnerOverride(partner, detail)) {
    onFeedback?.(`已取消「${displayName}」的单独设置。`);
    return;
  }
  try {
    const freshDetail = await daemonStore.fetchPartnerDetail(partner.partnerId);
    if (!freshDetail) throw new Error(`未找到伙伴「${displayName}」的完整配置。`);
    await daemonStore.savePartner('edit', buildPartnerResetOverrideInput(freshDetail), partner.partnerId);
    onFeedback?.(`已将「${displayName}」恢复为跟随默认模型。`);
  } catch (err) {
    onError?.(err instanceof Error ? err.message : `重置伙伴「${displayName}」失败。`);
  }
}
