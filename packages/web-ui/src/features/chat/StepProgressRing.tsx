/**
 * Purpose: Antigravity-style 12x12 circular SVG step progress ring and frameless inline step-count toggle button.
 * Context: Mirrors AGY Kdd/Jdd progress chip inside SettledExecutionSummary and SubagentStepsCollapsible to toggle StepChecklistCard inline.
 * Exports/Usage: Export StepProgressRing and StepProgressRingProps from './StepProgressRing.tsx'.
 * Prerequisites: React 19, react-i18next, ./stepChecklist.css.
 */
import { useTranslation } from 'react-i18next';
import './stepChecklist.css';

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface StepProgressRingProps {
  readonly done: number;
  readonly total: number;
  readonly expanded?: boolean;
  readonly onToggle?: () => void;
  readonly className?: string;
  readonly testId?: string;
}

function ProgressRingSvg({ ratio }: { readonly ratio: number }) {
  const dashArray = RING_CIRCUMFERENCE.toFixed(2);
  const dashOffset = (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true" className="mbot-step-progress-ring__svg">
      <circle cx="7" cy="7" r={RING_RADIUS} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <circle
        cx="7"
        cy="7"
        r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeOpacity={ratio > 0 ? 1 : 0}
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={dashArray}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 7 7)"
        className="mbot-step-progress-ring__arc"
      />
    </svg>
  );
}

/** Renders AGY-matched circular progress ring + localized `{{done}}/{{total}}` frameless toggle button. */
export function StepProgressRing({
  done,
  total,
  expanded = false,
  onToggle,
  className,
  testId = 'settled-step-progress',
}: StepProgressRingProps) {
  const { t } = useTranslation('chat');
  if (total <= 0) return null;

  const ratio = Math.max(0, Math.min(1, done / total));
  const label = t('trajectory.stepProgress', { done, total });
  const classes = ['mbot-step-progress-pill', expanded ? 'mbot-step-progress-pill--open' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={classes}
      data-testid={testId}
      aria-expanded={onToggle ? expanded : undefined}
      aria-label={`${t('trajectory.checklistAria')} · ${label}`}
      onClick={onToggle}
    >
      <ProgressRingSvg ratio={ratio} />
      <span>{label}</span>
    </button>
  );
}
