/**
 * Purpose: Dynamic segmented EffortSlider rendering interactive stops strictly for the active model's supported effortLevels.
 * Context: Mounted in the footer of UnifiedModelSelector to adjust minimal / low / medium / high / xhigh / max reasoning intensity.
 * Exports/Usage: Export EffortSlider and EffortSliderProps.
 * Prerequisites: React 19, ../../types/index.ts, ./modelSelectorModel.ts.
 */
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { EffortLevel } from '../../types/index.ts';
import { EFFORT_META, normalizeEffortStops } from './modelSelectorModel.ts';
import './effortSlider.css';

export interface EffortSliderProps {
  levels: readonly EffortLevel[];
  value: EffortLevel;
  disabled?: boolean;
  compact?: boolean;
  onChange: (next: EffortLevel) => void;
}

function EffortStopButtons({
  stops,
  activeIdx,
  disabled,
  compact,
  onChange,
}: {
  stops: readonly EffortLevel[];
  activeIdx: number;
  disabled: boolean;
  compact: boolean;
  onChange: (next: EffortLevel) => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <div className="mbot-effort-slider__stops">
      {stops.map((lvl, idx) => {
        const selected = idx === activeIdx;
        const cls = `mbot-effort-stop${selected ? ' mbot-effort-stop--active' : idx <= activeIdx ? ' mbot-effort-stop--passed' : ''}`;
        const label = t('effort.stopLabel', { level: EFFORT_META[lvl].full });
        return (
          <button
            key={lvl}
            type="button"
            disabled={disabled}
            aria-pressed={selected}
            aria-label={label}
            title={label}
            className={cls}
            onClick={() => onChange(lvl)}
          >
            <span className="mbot-effort-stop__dot" />
            {!compact ? <span className="mbot-effort-stop__label">{EFFORT_META[lvl].short}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function EffortSlider({ levels, value, disabled = false, compact = false, onChange }: EffortSliderProps) {
  const { t } = useTranslation('composer');
  const stops = normalizeEffortStops(levels);
  const rawIdx = stops.indexOf(value);
  const activeIdx = rawIdx >= 0 ? rawIdx : stops.length - 1;
  const activeLevel = stops[activeIdx] ?? 'high';
  const progressPct = stops.length <= 1 ? 100 : (activeIdx / (stops.length - 1)) * 100;

  const handleKeyDown = (ev: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || stops.length <= 1) return;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') { ev.preventDefault(); onChange(stops[Math.min(stops.length - 1, activeIdx + 1)]); }
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') { ev.preventDefault(); onChange(stops[Math.max(0, activeIdx - 1)]); }
  };

  return (
    <div
      className={`mbot-effort-slider${compact ? ' mbot-effort-slider--compact' : ''}${disabled ? ' mbot-effort-slider--disabled' : ''}`}
      role="group"
      aria-label={t('effort.groupAria')}
      onKeyDown={handleKeyDown}
    >
      {!compact ? (
        <div className="mbot-effort-slider__head">
          <span className="mbot-effort-slider__title">{t('effort.title')}</span>
          <span className="mbot-effort-slider__current">{EFFORT_META[activeLevel].full}</span>
        </div>
      ) : null}
      <div className="mbot-effort-slider__track-wrap">
        <div className="mbot-effort-slider__rail">
          <div className="mbot-effort-slider__fill" style={{ width: `${progressPct}%` }} />
        </div>
        <EffortStopButtons stops={stops} activeIdx={activeIdx} disabled={disabled} compact={compact} onChange={onChange} />
      </div>
    </div>
  );
}
