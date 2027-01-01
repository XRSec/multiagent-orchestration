/**
 * Purpose: Phase 6B/8/9 Partner runtime configuration section supporting Smart Routes (route:<id>), concrete models, permissions, and fallback chains.
 * Context: Mounted inside PartnerEditorDrawer to configure independent per-partner model routing, effort, and permission defaults.
 * Exports/Usage: Export PartnerRuntimeSection from './PartnerRuntimeSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./partnerEditorModel.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, X } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Switch,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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
  const { t } = useTranslation('partners');
  if (fallbackModels.length === 0) {
    return <span className="mbot-pedit-hint">{t('runtime.fallbackEmpty')}</span>;
  }
  return (
    <div className="mbot-custom-tools-chips">
      {fallbackModels.map((id, idx) => {
        const displayLabel = formatCatalogOrRouteLabel(id, { modelsCatalog }) ?? id;
        return (
          <span key={id} className="mbot-custom-tool-chip" title={id}>
            <span>{`${idx + 1}. ${displayLabel}`}</span>
            {!readOnly ? (
              <button type="button" className="mbot-custom-tool-chip__rm" aria-label={t('model.removeFallbackAria', { label: displayLabel })} onClick={() => onRemove(id)}>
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
  const { t } = useTranslation('partners');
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
        <span>{t('runtime.fallbackChainSummary')}</span>
        <Badge tone="outline" size="xs" mono>{fallbackModels.length}</Badge>
      </summary>
      <div className="mbot-pedit-fallbacks__body">
        <FallbackChipsList fallbackModels={fallbackModels} modelsCatalog={rawModels} readOnly={readOnly} onRemove={(id) => onChange(fallbackModels.filter((x) => x !== id))} />
        {!readOnly ? (
          <div className="mbot-custom-tools-bar">
            <Input size="sm" value={customId} onChange={(e) => setCustomId(e.target.value)} placeholder={t('runtime.fallbackPlaceholder')} aria-label={t('model.fallbackInputAria')} />
            <Button type="button" variant="secondary" size="sm" onClick={() => append(customId)}><Plus size={12} /><span>{t('model.add')}</span></Button>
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
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-pedit-role-switches">
      <label className="mbot-pedit-switch-item">
        <Switch checked={mainAgent} disabled={readOnly} aria-label={t('profile.mainAgentAria')} onCheckedChange={(v) => onPatch({ mainAgent: v })} />
        <span>{t('runtime.mainAgentLabel')}</span>
      </label>
      <label className="mbot-pedit-switch-item">
        <Switch checked={subagent} disabled={readOnly} aria-label={t('profile.subagentAria')} onCheckedChange={(v) => onPatch({ subagent: v })} />
        <span>{t('runtime.subagentLabel')}</span>
      </label>
    </div>
  );
}

function formatModelFieldHint(defaultModel: string, smartRoutes: readonly SmartRouteRecord[]): string {
  const routeId = extractSmartRouteId(defaultModel);
  if (routeId) {
    const matched = smartRoutes.find((r) => r.id === routeId);
    if (matched) {
      return i18n.t('partners:runtime.routeMatchedHint', { name: matched.name, count: matched.sources.length });
    }
    return i18n.t('partners:runtime.routeIdHint', { routeId });
  }
  return i18n.t('partners:runtime.defaultModelHint');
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
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-pedit-field">
      <div className="mbot-pedit-section__head">
        <label className="mbot-pedit-label">{t('model.primaryCardTitle')}</label>
        <UnifiedModelSelector
          engine={draft.defaultHarness}
          engineFilter="all"
          modelId={draft.defaultModel.trim() || null}
          effortLevel={draft.defaultEffort}
          ultracode={draft.ultracode}
          fastMode={Boolean(draft.fastMode)}
          inheritTriggerLabel={t('card.followSessionModel')}
          inheritOptionLabel={t('createDialog.inheritOptionLabel')}
          placement="bottom"
          disabled={readOnly}
          onChange={(next) =>
            onPatch({
              defaultHarness: next.engine,
              explicitHarness: true,
              defaultModel: next.modelId ?? '',
              defaultEffort: next.effortLevel,
              ultracode: next.ultracode,
              ...(next.fastMode !== undefined ? { fastMode: next.fastMode } : next.engine !== 'claude-code' ? { fastMode: false } : {}),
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
  const { t } = useTranslation('partners');
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const permOptions: readonly SegmentedOption<PermissionMode>[] = [
    { value: 'default', label: PERMISSION_MODE_META.default.label },
    { value: 'accept-edits', label: PERMISSION_MODE_META['accept-edits'].label },
    { value: 'auto', label: PERMISSION_MODE_META.auto.label },
    { value: 'bypass', label: PERMISSION_MODE_META.bypass.label },
  ];
  return (
    <section className="mbot-pedit-section" aria-label={t('runtime.sectionAria')}>
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">{t('runtime.sectionTitle')}</span>
      </div>
      <PartnerModelPickerField draft={draft} readOnly={readOnly} smartRoutes={smartRoutes} onPatch={onPatch} />
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">{t('runtime.defaultPermissionLabel')}</label>
        <SegmentedControl size="xs" ariaLabel={t('profile.defaultPermissionAria')} options={permOptions} value={draft.defaultPermissionMode} onChange={(mode) => !readOnly && onPatch({ defaultPermissionMode: mode })} />
        <span className="mbot-pedit-hint">{PERMISSION_MODE_META[draft.defaultPermissionMode].hint}</span>
      </div>
      <PartnerRoleSwitches mainAgent={draft.mainAgent} subagent={draft.subagent} readOnly={readOnly} onPatch={onPatch} />
      <FallbackModelsCollapse fallbackModels={draft.fallbackModels} primaryModel={draft.defaultModel} readOnly={readOnly} onChange={(fallbackModels) => onPatch({ fallbackModels })} />
    </section>
  );
}
