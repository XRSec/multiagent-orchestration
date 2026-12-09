/**
 * Purpose: Pure DOM-free playback state machine and telemetry aggregator for MBot Stack Visualizer.
 * Context: Shared between browser UI (`site/src/app.js`) and Node >= 22.18 unit tests (`site/tests/`).
 * Exports: ALLOWED_SPEEDS, ALLOWED_TABS, createTraceState, getActiveScenario, getActiveStep, stepNext, stepPrev, selectScenario, selectStep, togglePlay, setSpeed, setInspectorTab, setFilterNode, computeScenarioMetrics.
 * Prerequisites: `./scenarios.js`.
 */

import { NODE_IDS, SCENARIOS } from './scenarios.js';

export const ALLOWED_SPEEDS = [0.75, 1, 1.5];
export const ALLOWED_TABS = ['request', 'runtime', 'compression'];

function findScenario(scenarioId) {
  return SCENARIOS.find((item) => item.id === scenarioId) ?? null;
}

function clampIndex(index, maxIndex) {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(maxIndex, Math.trunc(index)));
}

function resolveScenario(scenarioOrId) {
  if (typeof scenarioOrId === 'string') {
    return findScenario(scenarioOrId) ?? SCENARIOS[0];
  }
  if (scenarioOrId && Array.isArray(scenarioOrId.steps)) {
    return scenarioOrId;
  }
  return SCENARIOS[0];
}

export function createTraceState(initialScenarioId = SCENARIOS[0].id, options = {}) {
  const matched = findScenario(initialScenarioId) ?? SCENARIOS[0];
  return {
    scenarioId: matched.id,
    stepIndex: 0,
    isPlaying: options.autoPlay === true,
    speed: 1,
    activeTab: 'request',
    filterNodeId: null,
  };
}

export function getActiveScenario(state) {
  return findScenario(state?.scenarioId) ?? SCENARIOS[0];
}

export function getActiveStep(state) {
  const scenario = getActiveScenario(state);
  const lastIndex = Math.max(0, scenario.steps.length - 1);
  const safeIndex = clampIndex(state?.stepIndex ?? 0, lastIndex);
  return scenario.steps[safeIndex] ?? null;
}

export function stepNext(state, options = {}) {
  const scenario = getActiveScenario(state);
  const lastIndex = Math.max(0, scenario.steps.length - 1);
  const current = clampIndex(state.stepIndex, lastIndex);
  if (options.loop === true && current >= lastIndex) {
    return { ...state, stepIndex: 0, isPlaying: state.isPlaying };
  }
  const nextIndex = Math.min(lastIndex, current + 1);
  const isPlaying = nextIndex >= lastIndex ? false : state.isPlaying;
  return { ...state, stepIndex: nextIndex, isPlaying };
}

export function stepPrev(state) {
  const scenario = getActiveScenario(state);
  const lastIndex = Math.max(0, scenario.steps.length - 1);
  const prevIndex = Math.max(0, clampIndex(state.stepIndex, lastIndex) - 1);
  return { ...state, stepIndex: prevIndex, isPlaying: false };
}

export function selectScenario(state, scenarioId, options = {}) {
  const target = findScenario(scenarioId);
  if (!target) return { ...state };
  return {
    ...state,
    scenarioId: target.id,
    stepIndex: 0,
    isPlaying: options.autoPlay === true,
    filterNodeId: null,
  };
}

export function selectStep(state, index) {
  const scenario = getActiveScenario(state);
  const lastIndex = Math.max(0, scenario.steps.length - 1);
  return {
    ...state,
    stepIndex: clampIndex(index, lastIndex),
  };
}

export function togglePlay(state, forceValue) {
  const scenario = getActiveScenario(state);
  const lastIndex = Math.max(0, scenario.steps.length - 1);
  const current = clampIndex(state.stepIndex, lastIndex);
  const nextPlaying = typeof forceValue === 'boolean' ? forceValue : !state.isPlaying;
  const stepIndex = nextPlaying && current >= lastIndex ? 0 : current;
  return { ...state, isPlaying: nextPlaying, stepIndex };
}

export function setSpeed(state, speed) {
  if (!ALLOWED_SPEEDS.includes(speed)) return { ...state };
  return { ...state, speed };
}

export function setInspectorTab(state, tab) {
  if (!ALLOWED_TABS.includes(tab)) return { ...state };
  return { ...state, activeTab: tab };
}

export function setFilterNode(state, nodeId) {
  if (nodeId === null || state.filterNodeId === nodeId) {
    return { ...state, filterNodeId: null };
  }
  if (!NODE_IDS.includes(nodeId)) {
    return { ...state };
  }
  return { ...state, filterNodeId: nodeId };
}

function sumStepTelemetry(steps) {
  return steps.reduce(
    (acc, step) => {
      acc.totalDurationMs += step.durationMs || 0;
      acc.totalTokenIn += step.tokenIn || 0;
      acc.totalTokenOut += step.tokenOut || 0;
      acc.totalRawBytes += step.rawBytes || 0;
      acc.totalCompressedBytes += step.compressedBytes || 0;
      return acc;
    },
    { totalDurationMs: 0, totalTokenIn: 0, totalTokenOut: 0, totalRawBytes: 0, totalCompressedBytes: 0 },
  );
}

export function computeScenarioMetrics(scenarioOrId, upToIndex) {
  const scenario = resolveScenario(scenarioOrId);
  const totalSteps = scenario.steps.length;
  const hasCutoff = typeof upToIndex === 'number' && Number.isFinite(upToIndex);
  const endIndex = hasCutoff
    ? Math.min(totalSteps - 1, Math.trunc(upToIndex))
    : totalSteps - 1;
  const completedSteps = endIndex < 0 ? 0 : endIndex + 1;
  const totals = sumStepTelemetry(completedSteps > 0 ? scenario.steps.slice(0, completedSteps) : []);

  const compressionRatio =
    totals.totalCompressedBytes > 0
      ? Number((totals.totalRawBytes / totals.totalCompressedBytes).toFixed(2))
      : 1;
  const savedPercent =
    totals.totalRawBytes > 0
      ? Number((((totals.totalRawBytes - totals.totalCompressedBytes) / totals.totalRawBytes) * 100).toFixed(1))
      : 0;

  return {
    totalSteps,
    completedSteps,
    ...totals,
    compressionRatio,
    savedPercent,
    topLevelSchemaCount: scenario.highlights?.schemaCount ?? 1,
  };
}
