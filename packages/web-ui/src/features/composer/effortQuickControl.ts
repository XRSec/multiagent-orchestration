/**
 * Purpose: Pure drag and wheel stepping helpers for quick reasoning effort tier adjustments.
 * Context: Supports clamped effort stepping across reasoning tiers with sensitivity thresholds for composer/model controls.
 * Exports/Usage: Export DEFAULT_QUICK_EFFORT_LEVELS, DEFAULT_EFFORT_STEP_THRESHOLD, stepEffortByDelta, applyEffortDragDelta.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { EFFORT_LEVELS, type EffortLevel } from '../../types/index.ts';

export const DEFAULT_QUICK_EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];
export const DEFAULT_EFFORT_STEP_THRESHOLD = 16;

export interface EffortStepOptions {
  readonly threshold?: number;
  readonly invert?: boolean;
}

export interface EffortDragDeltaInput {
  readonly currentEffort: EffortLevel;
  readonly pendingDelta: number;
  readonly delta: number;
  readonly levels?: readonly EffortLevel[];
  readonly options?: EffortStepOptions;
}

export interface EffortDragDeltaResult {
  readonly effort: EffortLevel;
  readonly pendingDelta: number;
}

function normalizeLevels(levels: readonly EffortLevel[]): readonly EffortLevel[] {
  const filtered = levels.filter((lvl, idx) => levels.indexOf(lvl) === idx);
  return filtered.length > 0 ? filtered : DEFAULT_QUICK_EFFORT_LEVELS;
}

function resolveCurrentIndex(currentEffort: EffortLevel, levels: readonly EffortLevel[]): number {
  const exact = levels.indexOf(currentEffort);
  if (exact >= 0) return exact;
  const currentRank = EFFORT_LEVELS.indexOf(currentEffort);
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < levels.length; i += 1) {
    const dist = Math.abs(EFFORT_LEVELS.indexOf(levels[i]) - currentRank);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function resolveThreshold(options?: EffortStepOptions): number {
  const raw = options?.threshold;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EFFORT_STEP_THRESHOLD;
}

export function stepEffortByDelta(
  currentEffort: EffortLevel,
  deltaXOrWheel: number,
  levels: readonly EffortLevel[] = DEFAULT_QUICK_EFFORT_LEVELS,
  options?: EffortStepOptions,
): EffortLevel {
  const stops = normalizeLevels(levels);
  const currentIdx = resolveCurrentIndex(currentEffort, stops);
  if (!Number.isFinite(deltaXOrWheel) || stops.length <= 1) return stops[currentIdx];

  const threshold = resolveThreshold(options);
  const signedDelta = options?.invert ? -deltaXOrWheel : deltaXOrWheel;
  if (Math.abs(signedDelta) < threshold) return stops[currentIdx];

  const steps = Math.trunc(signedDelta / threshold);
  const clampedIdx = Math.max(0, Math.min(stops.length - 1, currentIdx + steps));
  return stops[clampedIdx];
}

export function applyEffortDragDelta(input: EffortDragDeltaInput): EffortDragDeltaResult {
  const levels = normalizeLevels(input.levels ?? DEFAULT_QUICK_EFFORT_LEVELS);
  const threshold = resolveThreshold(input.options);
  const safePending = Number.isFinite(input.pendingDelta) ? input.pendingDelta : 0;
  const safeDelta = Number.isFinite(input.delta) ? input.delta : 0;
  const total = safePending + safeDelta;
  const nextEffort = stepEffortByDelta(input.currentEffort, total, levels, input.options);
  if (nextEffort === input.currentEffort && Math.abs(total) < threshold) {
    return { effort: input.currentEffort, pendingDelta: total };
  }
  const signedTotal = input.options?.invert ? -total : total;
  const remainder = signedTotal % threshold;
  return {
    effort: nextEffort,
    pendingDelta: input.options?.invert ? -remainder : remainder,
  };
}
