/**
 * Purpose: Dynamic segmented EffortSlider rendering interactive stops strictly for the active model's supported effortLevels.
 * Context: Mounted in the footer of UnifiedModelSelector to adjust minimal / low / medium / high / xhigh / max reasoning intensity.
 * Exports/Usage: Export EffortSlider and EffortSliderProps.
 * Prerequisites: React 19, ../../types/index.ts, ./modelSelectorModel.ts.
 */
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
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
    <div className="mbot-effort-slider__stops" style={{ gridTemplateColumns: `repeat(${stops.length}, minmax(0, 1fr))` }}>
      {stops.map((lvl, idx) => {
        const selected = idx === activeIdx;
        const cls = `mbot-effort-stop${selected ? ' mbot-effort-stop--active' : idx <= activeIdx ? ' mbot-effort-stop--passed' : ''}`;
        const label = t('effort.stopLabel', { level: EFFORT_META[lvl].full });
        return (
          <button
            key={lvl}
            type="button"
            disabled={disabled}
            data-effort-level={lvl}
            aria-pressed={selected}
            aria-label={label}
            title={label}
            className={cls}
            onClick={(event) => { if (event.detail === 0) onChange(lvl); }}
          >
            <span className="mbot-effort-stop__dot" />
            {!compact ? <span className="mbot-effort-stop__label">{EFFORT_META[lvl].short}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function stopIndexAt(event: PointerEvent<HTMLDivElement>, count: number): number {
  const { left, width } = event.currentTarget.getBoundingClientRect();
  return Math.max(0, Math.min(count - 1, Math.floor(((event.clientX - left) / width) * count)));
}

function useEffortDrag({ stops, value, disabled, onChange }: {
  stops: readonly EffortLevel[];
  value: EffortLevel;
  disabled: boolean;
  onChange: EffortSliderProps['onChange'];
}) {
  const pointerId = useRef<number | null>(null);
  const [preview, setPreview] = useState<EffortLevel | null>(null);
  const update = (event: PointerEvent<HTMLDivElement>) => setPreview(stops[stopIndexAt(event, stops.length)]);
  const reset = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerId.current !== event.pointerId) return;
    pointerId.current = null;
    setPreview(null);
  };
  return {
    preview,
    handlers: {
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        if (disabled || !event.isPrimary || event.button !== 0 || pointerId.current !== null) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointerId.current = event.pointerId;
        update(event);
      },
      onPointerMove(event: PointerEvent<HTMLDivElement>) {
        if (!disabled && pointerId.current === event.pointerId) update(event);
      },
      onPointerUp(event: PointerEvent<HTMLDivElement>) {
        if (pointerId.current !== event.pointerId) return;
        reset(event);
        const next = stops[stopIndexAt(event, stops.length)];
        if (!disabled && next && next !== value) onChange(next);
      },
      onPointerCancel: reset,
      onLostPointerCapture: reset,
    },
  };
}

function handleEffortKey(event: KeyboardEvent<HTMLDivElement>, index: number, count: number): number {
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowUp': return Math.min(count - 1, index + 1);
    case 'ArrowLeft':
    case 'ArrowDown': return Math.max(0, index - 1);
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return -1;
  }
}

export function EffortSlider({ levels, value, disabled = false, compact = false, onChange }: EffortSliderProps) {
  const { t } = useTranslation('composer');
  const stops = normalizeEffortStops(levels);
  const drag = useEffortDrag({ stops, value, disabled, onChange });
  if (!stops.length) return null;
  const rawIdx = stops.indexOf(drag.preview ?? value);
  const activeIdx = rawIdx >= 0 ? rawIdx : stops.length - 1;
  const activeLevel = stops[activeIdx];
  const progressPct = stops.length <= 1 ? 100 : (activeIdx / (stops.length - 1)) * 100;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return;
    const index = handleEffortKey(event, activeIdx, stops.length);
    if (index < 0) return;
    event.preventDefault();
    if (index !== activeIdx) onChange(stops[index]);
  };

  return (
    <div
      className={`mbot-effort-slider${compact ? ' mbot-effort-slider--compact' : ''}${disabled ? ' mbot-effort-slider--disabled' : ''}`}
      role="group"
      data-effort-value={activeLevel}
      aria-label={t('effort.groupAria')}
      onKeyDown={handleKeyDown}
    >
      {!compact ? (
        <div className="mbot-effort-slider__head">
          <span className="mbot-effort-slider__title">{t('effort.title')}</span>
          <span className="mbot-effort-slider__current">{EFFORT_META[activeLevel].full}</span>
        </div>
      ) : null}
      <div className="mbot-effort-slider__track-wrap" {...drag.handlers}>
        <div className="mbot-effort-slider__rail" style={{ insetInline: `${50 / stops.length}%` }}>
          <div className="mbot-effort-slider__fill" style={{ width: `${progressPct}%` }} />
        </div>
        <EffortStopButtons stops={stops} activeIdx={activeIdx} disabled={disabled} compact={compact} onChange={onChange} />
      </div>
    </div>
  );
}
