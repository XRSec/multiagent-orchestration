/**
 * Purpose: Phase 6B/8/9 Partner runtime configuration section supporting Smart Routes (route:<id>), concrete models, permissions, and fallback chains.
 * Context: Mounted inside PartnerEditorDrawer to configure independent per-partner model routing, effort, and permission defaults.
 * Exports/Usage: Export PartnerRuntimeSection from './PartnerRuntimeSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./partnerEditorModel.ts.
 */
import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Switch,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractSmartRouteId,
  isSmartRouteModelId,
  type PermissionMode,
  type SmartRouteRecord,
  type CatalogModelEntry,
} from '../../types/index.ts';
import {
  PERMISSION_MODE_META,
  UnifiedModelSelector,
  resolveEffectiveCatalog,
  sortCatalogModels,
} from '../model-selector/index.ts';
import type { PartnerEditorDraft } from './partnerEditorModel.ts';
import { formatCatalogOrRouteLabel } from './partnerSettingsModel.ts';

const PERM_OPTIONS: readonly SegmentedOption<PermissionMode>[] = [
  { value: 'default', label: PERMISSION_MODE_META.default.label },
  { value: 'accept-edits', label: PERMISSION_MODE_META['accept-edits'].label },
  { value: 'auto', label: PERMISSION_MODE_META.auto.label },
  { value: 'bypass', label: PERMISSION_MODE_META.bypass.label },
];

function FallbackChipsList({
  fallbackModels,
  modelsCatalog,
  readOnly,
  onRemove,
}: {
  fallbackModels: readonly string[];
  modelsCatalog: readonly CatalogModelEntry[];
  readOnly: boolean;
  onRemove: (id: string) => void;
}) {
  if (fallbackModels.length === 0) {
    return <span className="mbot-pedit-hint">未配置备选模型；当主模型配额耗尽或不可用时将按此顺序自动回退。</span>;
  }
  return (
    <div className="mbot-custom-tools-chips">
      {fallbackModels.map((id, idx) => {
        const displayLabel = formatCatalogOrRouteLabel(id, { modelsCatalog }) ?? id;
        return (
          <span key={id} className="mbot-custom-tool-chip" title={id}>
            <span>{`${idx + 1}. ${displayLabel}`}</span>
            {!readOnly ? (
              <button type="button" className="mbot-custom-tool-chip__rm" aria-label={`移除备选模型 ${displayLabel}`} onClick={() => onRemove(id)}>
                <X size={11} />
              </button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
function FallbackModelsCollapse({
  fallbackModels,
  primaryModel,
  readOnly,
  onChange,
}: {
  fallbackModels: readonly string[];
  primaryModel: string;
  readOnly: boolean;
  onChange: (next: string[]) => void;
}) {
  const rawModels = useDaemonStore((s) => s.modelsCatalog.models);
  const [customId, setCustomId] = useState('');
  const catalogIds = sortCatalogModels(resolveEffectiveCatalog(rawModels), 'all')
    .map((m) => m.id)
    .filter((id) => !isSmartRouteModelId(id) && id !== primaryModel && !fallbackModels.includes(id));

  const append = (id: string): void => {
    const clean = id.trim();
    if (!clean || fallbackModels.includes(clean)) return;
    onChange([...fallbackModels, clean]);
    setCustomId('');
  };

  return (
    <details className="mbot-pedit-fallbacks">
      <summary className="mbot-pedit-fallbacks__summary">
        <span>备选降级模型链 (fallbackModels)</span>
        <Badge tone="outline" size="xs" mono>{fallbackModels.length}</Badge>
      </summary>
      <div className="mbot-pedit-fallbacks__body">
        <FallbackChipsList fallbackModels={fallbackModels} modelsCatalog={rawModels} readOnly={readOnly} onRemove={(id) => onChange(fallbackModels.filter((x) => x !== id))} />
        {!readOnly ? (
          <div className="mbot-custom-tools-bar">
            <Input size="sm" value={customId} onChange={(e) => setCustomId(e.target.value)} placeholder="输入备选 Model ID 或点击下方快捷添加…" aria-label="备选模型 ID" />
            <Button type="button" variant="secondary" size="sm" onClick={() => append(customId)}><Plus size={12} /><span>添加</span></Button>
          </div>
        ) : null}
        {!readOnly && catalogIds.length > 0 ? (
          <div className="mbot-custom-tools-chips">
                {catalogIds.slice(0, 5).map((id) => <button key={id} type="button" className="mbot-settings-cwd-chip" title={id} onClick={() => append(id)}>+ {formatCatalogOrRouteLabel(id, { modelsCatalog: rawModels }) ?? id}</button>)}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function PartnerRoleSwitches({
  mainAgent,
  subagent,
  readOnly,
  onPatch,
}: {
  mainAgent: boolean;
  subagent: boolean;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-role-switches">
      <label className="mbot-pedit-switch-item">
        <Switch checked={mainAgent} disabled={readOnly} aria-label="允许作为主会话智能体" onCheckedChange={(v) => onPatch({ mainAgent: v })} />
        <span>允许作为主会话智能体 (mainAgent)</span>
      </label>
      <label className="mbot-pedit-switch-item">
        <Switch checked={subagent} disabled={readOnly} aria-label="允许作为被委派子智能体" onCheckedChange={(v) => onPatch({ subagent: v })} />
        <span>允许作为子智能体委派 (subagent)</span>
      </label>
    </div>
  );
}

function formatModelFieldHint(defaultModel: string, smartRoutes: readonly SmartRouteRecord[]): string {
  const routeId = extractSmartRouteId(defaultModel);
  if (routeId) {
    const matched = smartRoutes.find((r) => r.id === routeId);
    if (matched) {
      return `当前使用智能路由「✨ ${matched.name}」（共 ${matched.sources.length} 个按序来源）；也可切换为其他路由、具体模型或跟随会话。`;
    }
    return `当前使用智能路由（${routeId}）；可在选择器中切换其他路由、具体模型或跟随会话。`;
  }
  return '可直接选择智能路由（如 ✨ 伙伴模型）或具体模型；未绑定时将跟随当前会话选择。';
}

function PartnerModelPickerField({
  draft,
  readOnly,
  smartRoutes,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  smartRoutes: readonly SmartRouteRecord[];
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-field">
      <div className="mbot-pedit-section__head">
        <label className="mbot-pedit-label">默认模型 / 智能路由</label>
        <UnifiedModelSelector
          engine={draft.defaultHarness}
          engineFilter="all"
          modelId={draft.defaultModel.trim() || null}
          effortLevel={draft.defaultEffort}
          ultracode={draft.ultracode}
          inheritTriggerLabel="跟随会话模型"
          inheritOptionLabel="不绑定固定模型（跟随会话选择）"
          placement="bottom"
          disabled={readOnly}
          onChange={(next) =>
            onPatch({
              defaultHarness: next.engine,
              explicitHarness: true,
              defaultModel: next.modelId ?? '',
              defaultEffort: next.effortLevel,
              ultracode: next.ultracode,
            })
          }
        />
      </div>
      <span className="mbot-pedit-hint">{formatModelFieldHint(draft.defaultModel, smartRoutes)}</span>
    </div>
  );
}

export function PartnerRuntimeSection({
  draft,
  readOnly,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  return (
    <section className="mbot-pedit-section" aria-label="伙伴模型路由与权限策略">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">模型路由与运行策略</span>
      </div>
      <PartnerModelPickerField draft={draft} readOnly={readOnly} smartRoutes={smartRoutes} onPatch={onPatch} />
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">默认会话权限档位 (defaultPermissionMode)</label>
        <SegmentedControl size="xs" ariaLabel="伙伴默认权限档位" options={PERM_OPTIONS} value={draft.defaultPermissionMode} onChange={(mode) => !readOnly && onPatch({ defaultPermissionMode: mode })} />
        <span className="mbot-pedit-hint">{PERMISSION_MODE_META[draft.defaultPermissionMode].hint}</span>
      </div>
      <PartnerRoleSwitches mainAgent={draft.mainAgent} subagent={draft.subagent} readOnly={readOnly} onPatch={onPatch} />
      <FallbackModelsCollapse fallbackModels={draft.fallbackModels} primaryModel={draft.defaultModel} readOnly={readOnly} onChange={(fallbackModels) => onPatch({ fallbackModels })} />
    </section>
  );
}
