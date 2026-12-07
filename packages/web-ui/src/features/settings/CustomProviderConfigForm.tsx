/**
 * Purpose: Credentials summary strip, row-by-row model slots mapping table, and collapsible configuration editor for CustomProviderDetailPane & ClaudeProviderEditor.
 * Context: Extracted from CustomProviderDetailPane.tsx to keep each component concise and <= 50 lines per function.
 * Exports/Usage: Export ProviderConfigSummaryStrip, ProviderConfigEditPanel, and ClaudeModelSlotsTable.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./claudeProviderModel.ts, ./EngineDetailShared.tsx.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Eye, EyeOff, SlidersHorizontal, Sparkles } from 'lucide-react';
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
  { roleLabel: 'Sonnet', modelKey: 'sonnetModel', nameKey: 'sonnetName', placeholder: 'claude-sonnet-4-5', namePlaceholder: '可选显示名（如 Gemini 4 Neon）' },
  { roleLabel: 'Opus', modelKey: 'opusModel', nameKey: 'opusName', placeholder: 'claude-opus-4-6', namePlaceholder: '可选显示名（如 Gemini 4 Carbon）' },
  { roleLabel: 'Fable', modelKey: 'fableModel', nameKey: 'fableName', placeholder: '主推/自定义模型 ID', namePlaceholder: '可选显示名（如 Gemini 4 Hydrogen）' },
  { roleLabel: 'Haiku', modelKey: 'haikuModel', nameKey: 'haikuName', placeholder: 'claude-haiku-4-5', namePlaceholder: '可选显示名（如 Gemini 3.8 Flash）' },
  { roleLabel: 'Subagent', modelKey: 'subagentModel', nameKey: 'subagentName', placeholder: 'claude-haiku-4-5', namePlaceholder: '可选子代理显示名' },
  { roleLabel: '默认兜底模型', modelKey: 'defaultModel', nameKey: 'defaultName', placeholder: 'claude-sonnet-4-5', namePlaceholder: '可选默认显示名', isDefaultRow: true },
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
  const checked = hasSlot1mSuffix(value);
  const disabled = value.trim().length === 0;
  return (
    <label
      className={`mbot-slots-1m-row-check${checked ? ' mbot-slots-1m-row-check--active' : ''}${disabled ? ' mbot-slots-1m-row-check--disabled' : ''}`}
      title={disabled ? '请先填写或选择模型' : checked ? '取消勾选以移除 [1m] 后缀' : '勾选以追加 [1m] 启用 1M 上下文'}
    >
      <input
        type="checkbox"
        className="mbot-slots-1m-checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={`${roleLabel} 启用 1M 上下文`}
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
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label
      className={`mbot-slots-1m-head-check${checked ? ' mbot-slots-1m-head-check--active' : ''}${disabled ? ' mbot-slots-1m-head-check--disabled' : ''}`}
      title={checked ? '取消勾选：移除全部槽位的 [1m] 后缀' : '勾选：为全部非空槽位追加 [1m] 启用 1M 上下文'}
    >
      <input
        ref={inputRef}
        type="checkbox"
        className="mbot-slots-1m-checkbox"
        checked={checked}
        disabled={disabled}
        aria-label="全部槽位启用 1M 上下文"
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>启用 1M</span>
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
  const { roleLabel, placeholder, namePlaceholder, isDefaultRow } = config;
  return (
    <div className={`mbot-slots-row${isDefaultRow ? ' mbot-slots-row--default' : ''}`}>
      <span className={`mbot-slots-pill${isDefaultRow ? ' mbot-slots-pill--default' : ''}`}>{roleLabel}</span>
      <Input
        size="sm"
        value={value}
        placeholder={placeholder}
        aria-label={`${roleLabel} 实际请求模型`}
        trailing={<Slot1mCheckbox roleLabel={roleLabel} value={value} onToggle={(checked) => onChange(applySlot1mSuffix(value, checked))} />}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="mbot-slots-name-group">
        <Input size="sm" value={nameValue} placeholder={namePlaceholder} aria-label={`${roleLabel} 显示名称`} onChange={(e) => onNameChange(e.target.value)} />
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
  const sortedModels = useMemo(() => [...draft.models].sort((a, b) => Number(b.enabled) - Number(a.enabled)), [draft.models]);
  const slotModels = extractSlotModelsRecord(draft);
  const hasModels = sortedModels.length > 0;
  const all1m = areAllPopulatedSlots1m(slotModels);
  const any1m = hasAnyPopulatedSlot1m(slotModels);
  const hasAnySlotValue = Object.values(slotModels).some((v) => v.trim().length > 0);
  return (
    <div className="mbot-slots-section">
      <div className="mbot-slots-head">
        <span className="mbot-cp-section__title">模型槽位映射 (Model Slots)</span>
        <div className="mbot-slots-head__actions">
          <AllSlots1mCheckbox checked={all1m} indeterminate={any1m && !all1m} disabled={!hasAnySlotValue} onChange={(checked) => onPatch(applyAllSlots1mPatch(slotModels, checked))} />
          <Button type="button" variant="secondary" size="xs" disabled={!hasModels} title={hasModels ? '根据当前模型列表智能填充全部槽位与显示名称' : '请先拉取或添加至少 1 个模型后再自动填充'} onClick={() => onPatch(autoFillClaudeModelSlotsWithNames(draft.models, draft, { enable1m: all1m || any1m }))}>
            <Sparkles size={12} /><span>一键自动填充</span>
          </Button>
        </div>
      </div>
      <div className="mbot-slots-table" role="group" aria-label="模型槽位映射表">
        <div className="mbot-slots-table__head"><span>模型角色</span><span>实际请求模型</span><span>显示名称</span></div>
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
  const maskedKey = maskProviderCredential(profile);
  const cliPath = claudeStatus.customPath ?? claudeStatus.binaryPath ?? 'PATH 自动检测';
  return (
    <div className="mbot-pd-summary-strip">
      <span className="mbot-pd-summary-strip__item">
        端点：<code className="mbot-eng-preview__mono">{profile.baseUrl || '默认端点'}</code>
      </span>
      {maskedKey ? (
        <span className="mbot-pd-summary-strip__item">
          凭证：<code className="mbot-eng-preview__mono">{maskedKey}</code>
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
  return (
    <div className="mbot-cp-form-grid">
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">名称 *</span>
        <Input size="sm" value={draft.name} onChange={(e) => onPatch({ name: e.target.value })} />
      </label>
      <label className="mbot-cp-field">
        <span className="mbot-cp-field__label">Base URL *</span>
        <Input size="sm" value={draft.baseUrl} placeholder="https://api.example.com" onChange={(e) => onPatch({ baseUrl: e.target.value })} />
      </label>
      <label className="mbot-cp-field mbot-cp-field--full">
        <span className="mbot-cp-field__label">API Key / Auth Token</span>
        <Input
          size="sm"
          type={showSecrets ? 'text' : 'password'}
          value={draft.authToken}
          placeholder="sk-ant-... 或 Bearer Token"
          trailing={(
            <button type="button" className="mbot-cp-eye-btn" onClick={onToggleSecrets} aria-label={showSecrets ? '隐藏凭证' : '显示凭证'}>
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
  return (
    <details className="mbot-cp-accordion">
      <summary className="mbot-cp-accordion__summary">
        <SlidersHorizontal size={13} />
        <span>高级选项：模型槽位与 Headers</span>
      </summary>
      <div className="mbot-cp-accordion__body">
        <div className="mbot-cp-form-grid">
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">备用 Key（ANTHROPIC_API_KEY）</span>
            <Input size="sm" type={showSecrets ? 'text' : 'password'} value={draft.apiKey} onChange={(e) => onPatch({ apiKey: e.target.value })} />
          </label>
          <label className="mbot-cp-field">
            <span className="mbot-cp-field__label">站点链接（可选）</span>
            <Input size="sm" value={draft.websiteUrl} onChange={(e) => onPatch({ websiteUrl: e.target.value })} />
          </label>
          <label className="mbot-cp-field mbot-cp-field--full">
            <span className="mbot-cp-field__label">自定义请求头（每行 Header: Value）</span>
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
  return (
    <div className="mbot-pd-config-box">
      <ProviderPrimaryConfigFields draft={props.draft} showSecrets={props.showSecrets} onToggleSecrets={props.onToggleSecrets} onPatch={props.onPatch} />
      <BinaryPathEditorRow status={props.claudeStatus} saving={props.enginesSaving} label="Claude CLI 路径" onSavePath={(p) => void props.onSaveCustomPath(p)} />
      <ProviderAdvancedConfigDetails draft={props.draft} showSecrets={props.showSecrets} onPatch={props.onPatch} />
      <div className="mbot-cp-editor__actions">
        <Button type="button" variant="ghost" size="sm" disabled={props.saving} onClick={props.onCancel}>取消</Button>
        <Button type="button" variant="cta" size="sm" loading={props.saving} onClick={props.onSave}>保存配置</Button>
      </div>
    </div>
  );
}
