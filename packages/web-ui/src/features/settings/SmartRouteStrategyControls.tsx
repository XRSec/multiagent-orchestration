/**
 * Purpose: Strategy ('auto' | 'ordered') segmented selector and per-source 3-tier ('主力' | '备用' | '兜底') controls for SmartRouteEditor.
 * Context: Extracted from SmartRouteEditor.tsx to keep editor component concise and well under 500 lines.
 * Exports/Usage: Export SmartRouteStrategySelector and SmartRouteTierSelect from './SmartRouteStrategyControls.tsx'.
 * Prerequisites: React 19, ../../types/index.ts, ./providerAvailability.ts, ./smartRouteTopologyModel.ts, ./smartRouteTopology.css.
 */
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
  return (
    <div className="mbot-sr-field">
      <span className="mbot-sr-section-label">路由策略</span>
      <div className="mbot-sr-strategy-seg" role="radiogroup" aria-label="路由策略">
        <button
          type="button"
          role="radio"
          aria-checked={strategy === 'auto'}
          disabled={disabled}
          className={`mbot-sr-strategy-btn${strategy === 'auto' ? ' mbot-sr-strategy-btn--active' : ''}`}
          onClick={() => onChange('auto')}
        >
          自动（按档位与余量）
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={strategy === 'ordered'}
          disabled={disabled}
          className={`mbot-sr-strategy-btn${strategy === 'ordered' ? ' mbot-sr-strategy-btn--active' : ''}`}
          onClick={() => onChange('ordered')}
        >
          按顺序用
        </button>
      </div>
      <p className="mbot-sr-strategy-hint">
        {strategy === 'auto'
          ? '按「主力 → 备用 → 兜底」档位优先，并在同档内结合余量与健康度自动择优。'
          : '严格按 #1、#2… 列表顺序尝试，仅当当前来源不可用时回退到下一个。'}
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
  const effectiveTier = inferDefaultSmartRouteSourceTier(source);
  return (
    <select
      className="mbot-sr-tier-select"
      aria-label={`来源档位 ${modelLabel}`}
      title="来源档位"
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
  const active = normalizeSmartRoutePriorityPreset(value);
  return (
    <div className="mbot-sr-field" data-testid="smart-route-priority-preset">
      <div className="mbot-sr-strategy-seg" role="radiogroup" aria-label="调度优先级预设">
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
  const effectiveWeight = clampSmartRouteWeight(weight);
  return (
    <label
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-tertiary)' }}
    >
      <span>权重</span>
      <input
        type="number"
        className="mbot-sr-tier-select"
        style={{ width: 56, textAlign: 'center' }}
        min={1}
        max={100}
        step={1}
        aria-label={`来源权重 ${modelLabel}`}
        title="来源权重 (1-100)"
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
