/**
 * Purpose: Presentational subcomponents (trigger pill, search bar, default/inherit row, model row) for UnifiedModelSelector.
 * Context: Keeps UnifiedModelSelector.tsx modular and well under the 500-line / 50-line AST ceilings.
 * Exports/Usage: Export DefaultInheritOptionRow, ModelSearchBar, ModelOptionRow, and ModelSelectorTriggerBtn.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./ModelSelectorRail.tsx, ./modelSelectorModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Gauge, RotateCcw, Search, Sparkles, Star, X, Zap } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { isSmartRouteModelId, type CatalogModelEntry, type EffortLevel } from '../../types/index.ts';
import { isFreeTierModelId } from '../settings/modelDisplayName.ts';
import { EngineMarkIcon } from './ModelSelectorRail.tsx';
import { shouldAutoFocusSearchInput } from './mobilePopoverPosition.ts';
import {
  formatEffortCompactLabel,
  formatEffortShortLabel,
  resolveEffectiveEffort,
} from './modelSelectorModel.ts';
import './modelSelectorTrigger.css';

export function DefaultInheritOptionRow({
  selected,
  label,
  engineLabel,
  onSelect,
}: {
  selected: boolean;
  label: string;
  engineLabel: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={`mbot-msel-row${selected ? ' mbot-msel-row--selected' : ''}`}
      onClick={onSelect}
    >
      <div className="mbot-msel-row__left">
        <span className="mbot-msel-row__mark">
          <RotateCcw size={14} />
        </span>
        <span className="mbot-msel-row__name">{label}</span>
      </div>
      <div className="mbot-msel-row__tuple">
        <span className="mbot-msel-row__engine-tag">{engineLabel}</span>
        {selected ? <Check size={13} strokeWidth={2.4} className="mbot-msel-row__check-icon" /> : null}
      </div>
    </button>
  );
}

export function ModelSearchBar({
  query,
  placeholder,
  onChange,
}: {
  query: string;
  placeholder?: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation('composer');
  const resolvedPlaceholder = placeholder ?? t('modelSelector.searchModelsPlaceholder');
  return (
    <div className="mbot-msel-search">
      <Search size={13} className="mbot-msel-search__icon" aria-hidden="true" />
      <input
        type="text"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        placeholder={resolvedPlaceholder}
        aria-label={resolvedPlaceholder.replace(/\.\.\.$/, '')}
        className="mbot-msel-search__input"
        autoFocus={shouldAutoFocusSearchInput()}
      />
      {query.length > 0 ? (
        <button type="button" className="mbot-msel-search__clear" aria-label={t('modelSelector.clearSearch')} onClick={() => onChange('')}>
          <X size={12} />
        </button>
      ) : null}
    </div>
  );
}

function ModelOptionFavoriteBtn({
  entry,
  isFavorite,
  onToggleFavorite,
}: {
  entry: CatalogModelEntry;
  isFavorite: boolean;
  onToggleFavorite: (entry: CatalogModelEntry) => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <button
      type="button"
      className={`mbot-msel-star-btn${isFavorite ? ' mbot-msel-star-btn--active' : ''}`}
      aria-label={isFavorite ? t('modelSelector.unfavoriteAria', { name: entry.name }) : t('modelSelector.favoriteAria', { name: entry.name })}
      aria-pressed={isFavorite}
      title={isFavorite ? t('modelSelector.unfavorite') : t('modelSelector.favorite')}
      onClick={(e) => {
        e.stopPropagation();
        onToggleFavorite(entry);
      }}
    >
      <Star size={13} fill={isFavorite ? 'currentColor' : 'none'} />
    </button>
  );
}

export interface ModelOptionRowProps {
  entry: CatalogModelEntry;
  selected: boolean;
  isFavorite: boolean;
  activeEffort: EffortLevel;
  customProviderName?: string | null;
  onSelect: (entry: CatalogModelEntry) => void;
  onToggleFavorite: (entry: CatalogModelEntry) => void;
}

function ModelOptionLeading({
  entry,
  markTitle,
  isRoute,
}: {
  entry: CatalogModelEntry;
  markTitle: string;
  isRoute: boolean;
}) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-msel-row__left">
      <span
        className={`mbot-msel-row__mark${isRoute ? ' mbot-msel-row__mark--route' : ''}`}
        title={markTitle}
      >
        {isRoute ? <Sparkles size={14} aria-hidden="true" /> : <EngineMarkIcon engine={entry.engine} size={14} />}
      </span>
      <div className="mbot-msel-row__text">
        <div className="mbot-msel-row__title-line">
          <span className="mbot-msel-row__name" title={isRoute ? entry.name : `${entry.name} (${entry.id})`}>
            {entry.name}
          </span>
          {!isRoute && isFreeTierModelId(entry.id) ? (
            <Badge tone="ok" size="xs">free</Badge>
          ) : null}
          {isRoute ? (
            <span className="mbot-msel-row__route-badge" title={t('modelSelector.smartRoute')}>
              <Sparkles size={10} aria-hidden="true" />
              <span>{t('modelSelector.routeBadge')}</span>
            </span>
          ) : entry.isOrchestrator ? (
            <span className="mbot-msel-row__orch" title={t('modelSelector.orchestratorTitle')}>
              <Sparkles size={11} aria-hidden="true" />
            </span>
          ) : null}
        </div>
        {isRoute && entry.description ? (
          <span className="mbot-msel-row__sub" title={entry.description}>
            {entry.description}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function ModelOptionRow({
  entry,
  selected,
  isFavorite,
  activeEffort,
  customProviderName,
  onSelect,
  onToggleFavorite,
}: ModelOptionRowProps) {
  const { t } = useTranslation('composer');
  const isRoute = isSmartRouteModelId(entry.id);
  const rowEffort = selected
    ? resolveEffectiveEffort(activeEffort, entry)
    : (entry.defaultEffort ?? entry.effortLevels[entry.effortLevels.length - 1] ?? 'high');
  const rowClass = `mbot-msel-row${selected ? ' mbot-msel-row--selected' : ''}${!entry.available ? ' mbot-msel-row--offline' : ''}`;
  const markTitle = isRoute
    ? t('modelSelector.smartRoute')
    : entry.providerName || (entry.engine === 'claude-code' ? (customProviderName ?? 'Claude Code') : 'Antigravity');

  return (
    <div
      role="option"
      tabIndex={0}
      aria-selected={selected}
      className={rowClass}
      onClick={() => onSelect(entry)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(entry);
        }
      }}
    >
      <ModelOptionLeading entry={entry} markTitle={markTitle} isRoute={isRoute} />
      <div className="mbot-msel-row__tuple" aria-label={t('modelSelector.favoriteAndEffortAria')}>
        <ModelOptionFavoriteBtn entry={entry} isFavorite={isFavorite} onToggleFavorite={onToggleFavorite} />
        <span className="mbot-msel-effort-badge">{formatEffortCompactLabel(rowEffort)}</span>
        {!entry.available ? (
          <span
            className="mbot-msel-status-dot mbot-msel-status-dot--off"
            title={t('modelSelector.status.offline')}
            aria-label={t('modelSelector.status.offline')}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ModelSelectorTriggerBtn(props: {
  disabled: boolean;
  open: boolean;
  compact: boolean;
  partnerLabel?: string | null;
  engineLabel: string;
  displayName: string;
  effectiveEffort: EffortLevel;
  activeUltraBadge: boolean;
  ultraTooltip: string;
  activeFastModeBadge?: boolean;
  fastModeTooltip?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      aria-haspopup="listbox"
      aria-expanded={props.open}
      className={`mbot-msel-trigger${props.compact ? ' mbot-msel-trigger--compact' : ''}${props.open ? ' mbot-msel-trigger--open' : ''}`}
      onClick={props.onToggle}
    >
      {props.partnerLabel ? (
        <>
          <span className="mbot-msel-trigger__partner" title={props.partnerLabel}>
            {props.partnerLabel}
          </span>
          <span className="mbot-msel-trigger__sep" aria-hidden="true">
            ·
          </span>
        </>
      ) : (
        <span className="mbot-msel-trigger__engine">{props.engineLabel}</span>
      )}
      <span className="mbot-msel-trigger__name" title={`${props.engineLabel} · ${props.displayName}`}>
        {props.displayName}
      </span>
      <span className="mbot-msel-trigger__effort">{formatEffortShortLabel(props.effectiveEffort)}</span>
      {props.activeFastModeBadge ? (
        <span className="mbot-fastmode-pill" title={props.fastModeTooltip} aria-label={props.fastModeTooltip}>
          <Gauge size={11} strokeWidth={2.2} aria-hidden="true" />
        </span>
      ) : null}
      {props.activeUltraBadge ? (
        <span className="mbot-ultracode-pill" title={props.ultraTooltip} aria-label={props.ultraTooltip}>
          <Zap size={11} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
        </span>
      ) : null}
      <ChevronDown size={12} className="mbot-msel-trigger__caret" aria-hidden="true" />
    </button>
  );
}
