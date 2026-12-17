/**
 * Purpose: Strategy ('auto' | 'ordered') segmented selector and per-source 3-tier ('Primary' | 'Secondary' | 'Fallback') controls for SmartRouteEditor.
 * Context: Extracted from SmartRouteEditor.tsx to keep editor component concise and well under 500 lines.
 * Exports/Usage: Export SmartRouteStrategySelector and SmartRouteTierSelect from './SmartRouteStrategyControls.tsx'.
 * Prerequisites: React 19, ../../types/index.ts, ./providerAvailability.ts, ./smartRouteTopologyModel.ts, ./smartRouteTopology.css.
 */
import { useTranslation } from 'react-i18next';
import type {
  SmartRoutePriorityPreset,
  SmartRouteSource,
  SmartRouteSourceTier,
  SmartRouteStrategy,
} from '../../types/index.ts';
import { inferDefaultSmartRouteSourceTier } from './providerAvailability.ts';
import {
  SMART_ROUTE_PRIORITY_PRESET_OPTIONS,
  clampSmartRouteWeight,
  describeSmartRoutePriorityPreset,
  normalizeSmartRoutePriorityPreset,
} from './smartRoutePriorityModel.ts';
import { formatSmartRouteTierLabel } from './smartRouteTopologyModel.ts';
import './smartRouteTopology.css';

const TIER_OPTIONS: readonly SmartRouteSourceTier[] = ['primary', 'secondary', 'fallback'];

export function SmartRouteStrategySelector({
  strategy,
  disabled,
  onChange,
}: {
  readonly strategy: SmartRouteStrategy;
  readonly disabled?: boolean;
  readonly onChange: (next: SmartRouteStrategy) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-sr-field">
      <span className="mbot-sr-section-label">{t('routes.strategyControls.label')}</span>
      <div className="mbot-sr-strategy-seg" role="radiogroup" aria-label={t('routes.strategyControls.label')}>
        <button
          type="button"
          role="radio"
          aria-checked={strategy === 'auto'}
          disabled={disabled}
          className={`mbot-sr-strategy-btn${strategy === 'auto' ? ' mbot-sr-strategy-btn--active' : ''}`}
          onClick={() => onChange('auto')}
        >
          {t('routes.strategies.autoLong')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={strategy === 'ordered'}
          disabled={disabled}
          className={`mbot-sr-strategy-btn${strategy === 'ordered' ? ' mbot-sr-strategy-btn--active' : ''}`}
          onClick={() => onChange('ordered')}
        >
          {t('routes.strategies.ordered')}
        </button>
      </div>
      <p className="mbot-sr-strategy-hint">
        {strategy === 'auto' ? t('routes.strategyControls.autoHint') : t('routes.strategyControls.orderedHint')}
      </p>
    </div>
  );
}

export function SmartRouteTierSelect({
  source,
  modelLabel,
  disabled,
  onChange,
}: {
  readonly source: SmartRouteSource;
  readonly modelLabel: string;
  readonly disabled?: boolean;
  readonly onChange: (tier: SmartRouteSourceTier) => void;
}) {
  const { t } = useTranslation('providers');
  const effectiveTier = inferDefaultSmartRouteSourceTier(source);
  return (
    <select
      className="mbot-sr-tier-select"
      aria-label={t('routes.strategyControls.tierAria', { modelLabel })}
      title={t('routes.strategyControls.tierTitle')}
      value={effectiveTier}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as SmartRouteSourceTier)}
    >
      {TIER_OPTIONS.map((tier) => (
        <option key={tier} value={tier}>{formatSmartRouteTierLabel(tier)}</option>
      ))}
    </select>
  );
}

export function SmartRoutePriorityPresetSelector({
  value,
  disabled,
  showHint = true,
  onChange,
}: {
  readonly value?: SmartRoutePriorityPreset;
  readonly disabled?: boolean;
  readonly showHint?: boolean;
  readonly onChange: (next: SmartRoutePriorityPreset) => void;
}) {
  const { t } = useTranslation('providers');
  const active = normalizeSmartRoutePriorityPreset(value);
  return (
    <div className="mbot-sr-field" data-testid="smart-route-priority-preset">
      <div className="mbot-sr-strategy-seg" role="radiogroup" aria-label={t('routes.strategyControls.priorityAria')}>
        {SMART_ROUTE_PRIORITY_PRESET_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active === opt.value}
            disabled={disabled}
            className={`mbot-sr-strategy-btn${active === opt.value ? ' mbot-sr-strategy-btn--active' : ''}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
      {showHint ? (
        <p className="mbot-sr-strategy-hint">{describeSmartRoutePriorityPreset(active)}</p>
      ) : null}
    </div>
  );
}

export function SmartRouteWeightInput({
  weight,
  modelLabel,
  disabled,
  onChange,
}: {
  readonly weight?: number;
  readonly modelLabel: string;
  readonly disabled?: boolean;
  readonly onChange: (nextWeight: number) => void;
}) {
  const { t } = useTranslation('providers');
  const effectiveWeight = clampSmartRouteWeight(weight);
  return (
    <label
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-tertiary)' }}
    >
      <span>{t('routes.strategyControls.weightLabel')}</span>
      <input
        type="number"
        className="mbot-sr-tier-select"
        style={{ width: 56, textAlign: 'center' }}
        min={1}
        max={100}
        step={1}
        aria-label={t('routes.strategyControls.weightAria', { modelLabel })}
        title={t('routes.strategyControls.weightTitle')}
        value={effectiveWeight}
        disabled={disabled}
        onChange={(e) => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed)) onChange(clampSmartRouteWeight(parsed));
        }}
      />
    </label>
  );
}
