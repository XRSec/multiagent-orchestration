/**
 * Purpose: Partner Model sub-page ('模型') sharing single-source-of-truth config and controls with Smart Routes.
 * Context: Choosing「使用默认配置」locks per-partner overrides; selecting「单独指定」or a model unlocks structured rows synced with Smart Routes.
 * Exports/Usage: Export PartnerModelSubpage from './PartnerModelSubpage.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../model-selector/index.ts, ../settings/SmartRoutesPassiveControls.tsx.
 */
import { useEffect, useState, type KeyboardEvent } from 'react';
import { ArrowUpRight, Lock, Plus, X } from 'lucide-react';
import { Badge, Button, Input, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractSmartRouteId,
  isSmartRouteModelId,
  mergePassiveModelsConfig,
  type CatalogModelEntry,
  type ModelTier,
  type PassiveModelsConfig,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { UnifiedModelSelector, resolveEffectiveCatalog, sortCatalogModels } from '../model-selector/index.ts';
import { PartnerPassiveModelsBar } from '../settings/SmartRoutesPassiveControls.tsx';
import {
  isClaudeHarnessAvailable,
  isFallbackModelAvailable,
  type ProviderAvailabilityContext,
} from '../settings/providerAvailability.ts';
import { requestSmartRoutesNavigation } from '../settings/providerNavTarget.ts';
import type { PartnerEditorDraft } from './partnerEditorModel.ts';
import {
  buildPartnerDefaultModelResetPatch,
  formatCatalogOrRouteLabel,
  hasPartnerCustomModelConfig,
} from './partnerSettingsModel.ts';
import './partnerModel.css';

type PartnerModelMode = 'default' | 'custom';

const MODE_OPTIONS: readonly SegmentedOption<PartnerModelMode>[] = [
  { value: 'default', label: '使用默认配置' },
  { value: 'custom', label: '单独指定' },
];

const TIER_OPTIONS: readonly SegmentedOption<ModelTier>[] = [
  { value: 'inherit', label: '跟随默认' },
  { value: 'pro', label: 'Pro' },
  { value: 'flash', label: 'Flash' },
  { value: 'flash_lite', label: 'Flash Lite' },
];

function resolveGlobalModelLabel(
  modelId: string | null | undefined,
  smartRoutes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[],
): string {
  const clean = modelId?.trim();
  if (!clean) return '跟随系统默认';
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const matched = smartRoutes.find((r) => r.id === routeId);
    return `✨ ${matched?.name.trim() || routeId}`;
  }
  return catalog.find((m) => m.id === clean)?.name.trim() || clean;
}

function DefaultConfigPreviewBox({
  partnerId,
  startupModel,
  globalPassive,
  smartRoutes,
  catalog,
  claudeAvailable,
}: {
  readonly partnerId: string;
  readonly startupModel: string | null | undefined;
  readonly globalPassive: PassiveModelsConfig | null | undefined;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
}) {
  const mainLabel = resolveGlobalModelLabel(startupModel, smartRoutes, catalog);
  const agyPassive = globalPassive?.agy ?? 'inherit';
  const claudePassive = globalPassive?.['claude-code'] ?? 'inherit';

  return (
    <div className="mbot-cindy-default-preview" data-testid="partner-model-default-preview">
      <div className="mbot-cindy-default-preview__row">
        <Lock size={13} aria-hidden="true" />
        <span>当前使用智能路由全局默认配置，下方单伙伴覆写项已锁定。</span>
      </div>
      <div className="mbot-cindy-default-preview__meta">
        <span>{`默认主模型：${mainLabel}`}</span>
        <span>·</span>
        <span>{`AGY 被动：${agyPassive}`}</span>
        {claudeAvailable ? (
          <>
            <span>·</span>
            <span>{`Claude 被动：${claudePassive}`}</span>
          </>
        ) : null}
      </div>
      <div>
        <button type="button" className="mbot-cindy-link-btn" onClick={() => requestSmartRoutesNavigation(partnerId)}>
          前往智能路由修改全局默认 ↗
        </button>
      </div>
    </div>
  );
}

function PrimaryModelSelectorRow({
  draft,
  readOnly,
  isCustom,
  onSwitchMode,
  onPatch,
}: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly isCustom: boolean;
  readonly onSwitchMode: (mode: PartnerModelMode) => void;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pmodel-row">
      <div className="mbot-pmodel-row__meta">
        <label className="mbot-pmodel-row__label">主模型</label>
        <span className="mbot-pmodel-row__desc">选择具体模型或智能路由，驱动该伙伴的主会话推理</span>
      </div>
      <div className="mbot-pmodel-row__control">
        <div className="mbot-pmodel-selector-wrap">
          <UnifiedModelSelector
            engine={draft.defaultHarness}
            engineFilter="all"
            modelId={isCustom ? (draft.defaultModel.trim() || null) : null}
            effortLevel={draft.defaultEffort}
            ultracode={draft.ultracode}
            allowNull
            inheritTriggerLabel="使用默认配置"
            inheritOptionLabel="使用默认配置（跟随智能路由全局默认）"
            placement="bottom"
            disabled={readOnly}
            onChange={(next) => {
              if (!next.modelId) { onSwitchMode('default'); return; }
              onSwitchMode('custom');
              onPatch({
                defaultHarness: next.engine,
                explicitHarness: true,
                defaultModel: next.modelId,
                agyModel: next.engine === 'agy' ? next.modelId : '',
                claudeModel: next.engine === 'claude-code' ? next.modelId : '',
                defaultEffort: next.effortLevel,
                ultracode: next.ultracode,
              });
            }}
          />
        </div>
      </div>
    </div>
  );
}

function PrimaryModelCard(props: {
  readonly partnerId: string;
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly isCustom: boolean;
  readonly startupModel: string | null | undefined;
  readonly globalPassive: PassiveModelsConfig | null | undefined;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly onSwitchMode: (mode: PartnerModelMode) => void;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const { partnerId, draft, readOnly, isCustom, startupModel, globalPassive, smartRoutes, catalog, claudeAvailable, onSwitchMode, onPatch } = props;
  const routeId = extractSmartRouteId(draft.defaultModel);
  const matchedRoute = routeId ? smartRoutes.find((r) => r.id === routeId) : null;

  return (
    <section className="mbot-pmodel-card" aria-label="默认模型与智能路由">
      <div className="mbot-pmodel-card__head">
        <div className="mbot-pmodel-card__title-wrap">
          <span className="mbot-pmodel-card__title">默认模型 / 智能路由</span>
          <Badge tone={isCustom ? 'info' : 'neutral'} size="xs">{isCustom ? '单独指定' : '使用默认配置'}</Badge>
        </div>
        <Button type="button" variant="ghost" size="xs" onClick={() => requestSmartRoutesNavigation(partnerId)}>
          <span>前往智能路由</span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </Button>
      </div>
      <div className="mbot-pmodel-card__body">
        <div className="mbot-pmodel-row">
          <div className="mbot-pmodel-row__meta">
            <span className="mbot-pmodel-row__label">配置方式</span>
            <span className="mbot-pmodel-row__desc">继承全局智能路由，或为当前伙伴单独覆盖</span>
          </div>
          <div className="mbot-pmodel-row__control">
            <SegmentedControl size="xs" ariaLabel="伙伴模型配置模式" options={MODE_OPTIONS} value={isCustom ? 'custom' : 'default'} onChange={(next) => !readOnly && onSwitchMode(next)} />
          </div>
        </div>
        <PrimaryModelSelectorRow draft={draft} readOnly={readOnly} isCustom={isCustom} onSwitchMode={onSwitchMode} onPatch={onPatch} />
        {!isCustom ? (
          <div style={{ marginTop: 10 }}>
            <DefaultConfigPreviewBox partnerId={partnerId} startupModel={startupModel} globalPassive={globalPassive} smartRoutes={smartRoutes} catalog={catalog} claudeAvailable={claudeAvailable} />
          </div>
        ) : (
          <div className="mbot-pmodel-note">
            {matchedRoute
              ? `已绑定智能路由「✨ ${matchedRoute.name}」（${matchedRoute.sources.length} 个来源）；保存后与「智能路由 → 单独设置的伙伴」实时同步。`
              : '已启用单伙伴专属配置；保存后与「智能路由 → 单独设置的伙伴」共用同一份配置。'}
          </div>
        )}
      </div>
    </section>
  );
}

function CustomModelTierAndPassiveCard({
  partnerName,
  draft,
  globalPassive,
  catalog,
  claudeAvailable,
  locked,
  onPatch,
}: {
  readonly partnerName: string;
  readonly draft: PartnerEditorDraft;
  readonly globalPassive: PassiveModelsConfig | null | undefined;
  readonly catalog: readonly CatalogModelEntry[];
  readonly claudeAvailable: boolean;
  readonly locked: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <section className={`mbot-pmodel-card${locked ? ' mbot-pmodel-card--locked' : ''}`} aria-disabled={locked} aria-label="档位与子代理被动模型">
      <div className="mbot-pmodel-card__head">
        <span className="mbot-pmodel-card__title">档位与子代理被动模型</span>
        {locked ? <Badge tone="outline" size="xs">使用默认配置时不可选</Badge> : null}
      </div>
      <div className="mbot-pmodel-card__body">
        <div className="mbot-pmodel-row">
          <div className="mbot-pmodel-row__meta">
            <span className="mbot-pmodel-row__label">模型档位</span>
            <span className="mbot-pmodel-row__desc">控制未指定具体模型时的推理档位倾向</span>
          </div>
          <div className="mbot-pmodel-row__control">
            <SegmentedControl size="xs" ariaLabel="模型档位" options={TIER_OPTIONS} value={draft.modelTier} onChange={(next) => !locked && onPatch({ modelTier: next })} />
          </div>
        </div>
        <PartnerPassiveModelsBar
          partnerName={partnerName}
          passiveModels={draft.passiveModels}
          globalDefaultPassive={globalPassive}
          catalog={catalog}
          disabled={locked}
          showClaude={claudeAvailable}
          onChangeAgy={(agy) => onPatch({ passiveModels: mergePassiveModelsConfig(draft.passiveModels, { agy }) })}
          onChangeClaude={(claude) => onPatch({ passiveModels: mergePassiveModelsConfig(draft.passiveModels, { 'claude-code': claude }) })}
        />
      </div>
    </section>
  );
}

export function FallbackSelectedList({
  fallbackModels, locked, catalog, smartRoutes, availabilityCtx, onRemove,
}: {
  readonly fallbackModels: readonly string[];
  readonly locked: boolean;
  readonly catalog: readonly CatalogModelEntry[];
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly onRemove: (id: string) => void;
}) {
  if (fallbackModels.length === 0) {
    return <span className="mbot-pedit-hint">{locked ? '使用默认配置时跟随智能路由回退策略。' : '尚未配置备选模型；可输入 Model ID 或点击下方候选一键加入。'}</span>;
  }
  return (
    <div className="mbot-pmodel-fallback-chips">
      {fallbackModels.map((id, idx) => {
        const label = formatCatalogOrRouteLabel(id, { smartRoutes, modelsCatalog: catalog }) ?? id;
        const available = isFallbackModelAvailable(id, catalog, smartRoutes, availabilityCtx);
        return (
          <span key={id} className={`mbot-pmodel-fallback-item${available ? '' : ' mbot-pmodel-fallback-item--invalid'}`} title={id}>
            <span className="mbot-pmodel-fallback-item__idx">{idx + 1}</span>
            <span>{label}</span>
            {!available ? <Badge tone="warn" size="xs" data-testid="fallback-invalid-badge">已失效</Badge> : null}
            {!locked ? (
              <button type="button" className="mbot-custom-tool-chip__rm" aria-label={`移除备选模型 ${label}`} onClick={() => onRemove(id)}>
                <X size={11} />
              </button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}

function FallbackSuggestChips({
  catalogIds,
  catalog,
  onAppend,
}: {
  readonly catalogIds: readonly string[];
  readonly catalog: readonly CatalogModelEntry[];
  readonly onAppend: (id: string) => void;
}) {
  if (catalogIds.length === 0) return null;
  return (
    <div className="mbot-pmodel-suggest-wrap">
      <span className="mbot-pmodel-suggest-label">快速添加候选模型</span>
      <div className="mbot-pmodel-fallback-chips">
        {catalogIds.slice(0, 6).map((id) => (
          <button key={id} type="button" className="mbot-pmodel-suggest-chip" title={id} onClick={() => onAppend(id)}>
            <Plus size={11} aria-hidden="true" />
            <span>{formatCatalogOrRouteLabel(id, { modelsCatalog: catalog }) ?? id}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function isCatalogSuggestEntryAvailable(
  entry: CatalogModelEntry,
  claudeOk: boolean,
  ctx: ProviderAvailabilityContext,
): boolean {
  if (entry.available === false) return false;
  if (entry.engine === 'claude-code') {
    if (!claudeOk) return false;
    return !entry.providerId || ctx.activeClaudeProviderId === entry.providerId;
  }
  if (entry.engine === 'agy' && entry.providerId && ctx.agyApiProviders !== undefined) {
    const p = ctx.agyApiProviders.find((item) => item.id === entry.providerId);
    return Boolean(p && p.enabled && p.hasApiKey);
  }
  return true;
}

function filterAvailableSuggestCatalog(
  catalog: readonly CatalogModelEntry[],
  ctx: ProviderAvailabilityContext,
): CatalogModelEntry[] {
  const claudeOk = isClaudeHarnessAvailable(ctx.claudeProviders, ctx.activeClaudeProviderId);
  return resolveEffectiveCatalog(catalog).filter((m) => isCatalogSuggestEntryAvailable(m, claudeOk, ctx));
}

function computeSuggestFallbackIds(
  catalog: readonly CatalogModelEntry[],
  ctx: ProviderAvailabilityContext,
  primaryModel: string,
  fallbackModels: readonly string[],
): string[] {
  return Array.from(
    new Set(
      sortCatalogModels(filterAvailableSuggestCatalog(catalog, ctx), 'all')
        .map((m) => m.id)
        .filter((id) => !isSmartRouteModelId(id) && id !== primaryModel && !fallbackModels.includes(id)),
    ),
  );
}

export function FallbackChainCard({
  fallbackModels, primaryModel, locked, catalog, smartRoutes, availabilityCtx, onChange,
}: {
  readonly fallbackModels: readonly string[];
  readonly primaryModel: string;
  readonly locked: boolean;
  readonly catalog: readonly CatalogModelEntry[];
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly onChange: (next: string[]) => void;
}) {
  const [customId, setCustomId] = useState('');
  const catalogIds = computeSuggestFallbackIds(catalog, availabilityCtx, primaryModel, fallbackModels);
  const append = (id: string): void => {
    const clean = id.trim();
    if (!locked && clean && !fallbackModels.includes(clean)) { onChange([...fallbackModels, clean]); setCustomId(''); }
  };
  const onEnter = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') { e.preventDefault(); append(customId); }
  };
  return (
    <section className={`mbot-pmodel-card${locked ? ' mbot-pmodel-card--locked' : ''}`} aria-disabled={locked} aria-label="备选降级模型链">
      <div className="mbot-pmodel-card__head">
        <div className="mbot-pmodel-card__title-wrap">
          <span className="mbot-pmodel-card__title">备选降级模型链</span>
          <Badge tone="neutral" size="xs" mono>{fallbackModels.length}</Badge>
        </div>
        <span className="mbot-pmodel-row__desc">{locked ? '跟随智能路由回退策略' : '主模型配额耗尽时按顺序自动降级'}</span>
      </div>
      <div className="mbot-pmodel-fallback-body">
        <FallbackSelectedList fallbackModels={fallbackModels} locked={locked} catalog={catalog} smartRoutes={smartRoutes} availabilityCtx={availabilityCtx} onRemove={(id) => onChange(fallbackModels.filter((x) => x !== id))} />
        {!locked ? (
          <>
            <div className="mbot-pmodel-fallback-bar">
              <Input size="sm" value={customId} onChange={(e) => setCustomId(e.target.value)} onKeyDown={onEnter} placeholder="输入备选 Model ID 并按回车…" aria-label="备选模型 ID" />
              <Button type="button" variant="secondary" size="sm" disabled={!customId.trim()} onClick={() => append(customId)}><Plus size={12} /><span>添加</span></Button>
            </div>
            <FallbackSuggestChips catalogIds={catalogIds} catalog={catalog} onAppend={append} />
          </>
        ) : null}
      </div>
    </section>
  );
}

export function PartnerModelSubpage({
  partnerId, draft, readOnly, onPatch,
}: {
  readonly partnerId: string;
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const catalog = useDaemonStore((s) => s.modelsCatalog.models);
  const settings = useDaemonStore((s) => s.settings);
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const agyStatus = useDaemonStore((s) => s.enginesStatus.agy);
  const claudeAvailable = isClaudeHarnessAvailable(claudeProviders, activeClaudeProviderId);
  const availabilityCtx: ProviderAvailabilityContext = { claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus, agyApiProviders };
  const hasCustom = hasPartnerCustomModelConfig(draft);
  const [explicitCustom, setExplicitCustom] = useState(hasCustom);
  useEffect(() => { setExplicitCustom(hasPartnerCustomModelConfig(draft)); }, [partnerId]);
  const isCustom = explicitCustom || hasCustom;
  const locked = readOnly || !isCustom;
  const handleSwitchMode = (mode: PartnerModelMode): void => {
    if (mode === 'default') { setExplicitCustom(false); onPatch(buildPartnerDefaultModelResetPatch()); }
    else setExplicitCustom(true);
  };
  return (
    <div className="mbot-cindy-subpage mbot-pmodel-page" data-testid="partner-subpage-model">
      <PrimaryModelCard partnerId={partnerId} draft={draft} readOnly={readOnly} isCustom={isCustom} startupModel={settings.defaultStartupModel} globalPassive={settings.defaultPassiveModels} smartRoutes={smartRoutes} catalog={catalog} claudeAvailable={claudeAvailable} onSwitchMode={handleSwitchMode} onPatch={onPatch} />
      <CustomModelTierAndPassiveCard partnerName={draft.name || partnerId} draft={draft} globalPassive={settings.defaultPassiveModels} catalog={catalog} claudeAvailable={claudeAvailable} locked={locked} onPatch={onPatch} />
      <FallbackChainCard fallbackModels={draft.fallbackModels} primaryModel={draft.defaultModel} locked={locked} catalog={catalog} smartRoutes={smartRoutes} availabilityCtx={availabilityCtx} onChange={(fallbackModels) => onPatch({ fallbackModels })} />
    </div>
  );
}
