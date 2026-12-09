/**
 * Purpose: Browser bootstrapper wiring continuous auto-looping trace-engine state, SVG topology, panels, and theme toggle.
 * Context: Loaded by `site/index.html` via `<script type="module" src="./src/app.js"></script>`.
 * Exports: None (entrypoint side-effect bootstrap).
 * Prerequisites: `./scenarios.js`, `./trace-engine.js`, `./topology-svg.js`, `./render-panels.js`.
 */

import { COMPARISON_ROWS, ECOSYSTEM_REPOS, NODES } from './scenarios.js';
import {
  computeScenarioMetrics,
  createTraceState,
  getActiveScenario,
  getActiveStep,
  selectStep,
  setFilterNode,
  setInspectorTab,
  stepNext,
  stepPrev,
} from './trace-engine.js';
import { renderTopologySvg } from './topology-svg.js';
import {
  renderComparisonTable,
  renderEcosystemCards,
  renderInspectorPanel,
  renderScenarioMeta,
  renderTimelinePanel,
} from './render-panels.js';

const THEME_STORAGE_KEY = 'mbot-site-theme';
const BASE_TICK_MS = 2600;

let state = createTraceState('full-ecosystem-story', { autoPlay: true });
let playTimer = null;

function getRefs() {
  return {
    meta: document.getElementById('scenario-meta'),
    topology: document.getElementById('topology-container'),
    timeline: document.getElementById('timeline-container'),
    inspector: document.getElementById('inspector-container'),
    comparison: document.getElementById('comparison-container'),
    ecosystem: document.getElementById('ecosystem-container'),
    themeToggle: document.getElementById('theme-toggle'),
    themeIcon: document.getElementById('theme-icon'),
    themeLabel: document.getElementById('theme-label'),
  };
}

function restartLoopTimer() {
  if (playTimer) {
    clearInterval(playTimer);
    playTimer = null;
  }
  playTimer = setInterval(() => {
    updateState(stepNext(state, { loop: true }));
  }, BASE_TICK_MS);
}

function handleNodeSelect(nodeId, scenario, activeStep) {
  let next = setFilterNode(state, nodeId);
  if (next.filterNodeId) {
    const curMatches =
      activeStep &&
      (activeStep.lane === nodeId || activeStep.from === nodeId || activeStep.to === nodeId);
    if (!curMatches) {
      const idx = scenario.steps.findIndex(
        (s) => s.lane === nodeId || s.from === nodeId || s.to === nodeId,
      );
      if (idx >= 0) next = selectStep(next, idx);
    }
  }
  updateState({ ...next, isPlaying: true }, true);
}

function renderVisualizer() {
  const refs = getRefs();
  const scenario = getActiveScenario(state);
  const activeStep = getActiveStep(state);
  const metrics = computeScenarioMetrics(scenario, state.stepIndex);

  renderScenarioMeta(refs.meta, scenario, activeStep, state.filterNodeId, NODES, () => {
    updateState(setFilterNode(state, null));
  });

  renderTopologySvg(refs.topology, {
    nodes: NODES,
    steps: scenario.steps,
    activeStep,
    filterNodeId: state.filterNodeId,
    onSelectNode: (nodeId) => handleNodeSelect(nodeId, scenario, activeStep),
  });

  renderTimelinePanel(refs.timeline, scenario, activeStep, state.filterNodeId, NODES, (idx) => {
    updateState({ ...selectStep(state, idx), isPlaying: true }, true);
  });

  renderInspectorPanel(refs.inspector, state, activeStep, metrics, (tab) => {
    updateState(setInspectorTab(state, tab));
  });
}

function updateState(nextState, resetTimer = false) {
  state = nextState;
  renderVisualizer();
  if (resetTimer) {
    restartLoopTimer();
  }
}

function syncThemeUi(refs, theme) {
  const isDark = theme === 'dark';
  if (refs.themeIcon) refs.themeIcon.textContent = isDark ? '☀' : '☾';
  if (refs.themeLabel) refs.themeLabel.textContent = isDark ? '浅色' : '深色';
}

function initTheme(refs) {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  syncThemeUi(refs, current);

  refs.themeToggle?.addEventListener('click', () => {
    const active = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = active === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch (_err) {
      // Ignore private-browsing storage quota errors.
    }
    syncThemeUi(refs, next);
  });
}

function bindGlobalActions() {
  document.addEventListener('click', async (event) => {
    const copyBtn = event.target.closest('[data-copy]');
    if (!copyBtn) return;
    const text = copyBtn.getAttribute('data-copy') ?? '';
    try {
      await navigator.clipboard.writeText(text);
      const prev = copyBtn.textContent;
      copyBtn.textContent = '已复制';
      setTimeout(() => {
        copyBtn.textContent = prev;
      }, 1200);
    } catch (_err) {
      copyBtn.textContent = '复制失败';
    }
  });

  document.addEventListener('keydown', (event) => {
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (event.key === 'ArrowRight') updateState(stepNext(state, { loop: true }), true);
    if (event.key === 'ArrowLeft') updateState({ ...stepPrev(state), isPlaying: true }, true);
  });
}

function bootstrap() {
  const refs = getRefs();
  initTheme(refs);
  renderComparisonTable(refs.comparison, COMPARISON_ROWS);
  renderEcosystemCards(refs.ecosystem, ECOSYSTEM_REPOS);
  renderVisualizer();
  restartLoopTimer();
  bindGlobalActions();
}

bootstrap();
