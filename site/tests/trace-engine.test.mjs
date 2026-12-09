/**
 * Purpose: Unit tests for trace scenarios, pure state engine, zero-CDN HTML integrity, and hosting configs.
 * Context: Verification suite for MBot Stack Visualizer (`site/`), including Section 3 Addendum hosting assertions.
 * Usage: node --test site/tests/trace-engine.test.mjs
 * Prerequisites: Node >= 22.18 ESM; `site/src/*`, `site/index.html`, and hosting config files on disk.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPARISON_ROWS,
  ECOSYSTEM_REPOS,
  NODE_IDS,
  NODES,
  PHASES,
  SCENARIOS,
} from '../src/scenarios.js';
import {
  ALLOWED_SPEEDS,
  computeScenarioMetrics,
  createTraceState,
  getActiveScenario,
  getActiveStep,
  selectScenario,
  selectStep,
  setFilterNode,
  setInspectorTab,
  setSpeed,
  stepNext,
  stepPrev,
  togglePlay,
} from '../src/trace-engine.js';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(TESTS_DIR, '..');
const REPO_ROOT = path.resolve(SITE_DIR, '..');

function readText(relativePath, baseDir = SITE_DIR) {
  return fs.readFileSync(path.join(baseDir, relativePath), 'utf8');
}

function listSiteSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue;
      results.push(...listSiteSourceFiles(fullPath));
      continue;
    }
    if (/\.(html|css|js)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripJsoncLineComments(raw) {
  return raw.replace(/^\s*\/\/.*$/gm, '');
}

describe('Scenario data integrity', () => {
  it('defines the unified 3-phase full-ecosystem story and five node topologies', () => {
    assert.deepEqual(
      SCENARIOS.map((s) => s.id),
      ['full-ecosystem-story'],
    );
    assert.deepEqual(
      PHASES.map((p) => p.id),
      ['fast', 'swarm', 'loop'],
    );
    assert.deepEqual(
      NODES.map((n) => n.id),
      NODE_IDS,
    );
    assert.ok(ECOSYSTEM_REPOS.length >= 3);
    assert.ok(COMPARISON_ROWS.length >= 4);
  });

  it('validates step node refs, phases, dialogue, sequential indices, payload tabs, and byte compression', () => {
    const nodeSet = new Set(NODE_IDS);
    const phaseSet = new Set(PHASES.map((p) => p.id));
    for (const scenario of SCENARIOS) {
      assert.ok(scenario.steps.length >= 8, `${scenario.id} must have unified multi-phase steps`);
      scenario.steps.forEach((step, idx) => {
        assert.equal(step.index, idx + 1, `${scenario.id} step ${step.id} index`);
        assert.ok(phaseSet.has(step.phaseId), `${step.id} invalid phaseId ${step.phaseId}`);
        assert.ok(step.dialogue?.trim(), `${step.id} missing conversational dialogue`);
        assert.ok(nodeSet.has(step.lane), `${step.id} invalid lane ${step.lane}`);
        assert.ok(nodeSet.has(step.from), `${step.id} invalid from ${step.from}`);
        assert.ok(nodeSet.has(step.to), `${step.id} invalid to ${step.to}`);
        assert.ok(step.payloadTab?.request?.trim(), `${step.id} missing request tab`);
        assert.ok(step.payloadTab?.runtime?.trim(), `${step.id} missing runtime tab`);
        assert.ok(step.payloadTab?.compression?.trim(), `${step.id} missing compression tab`);
        assert.ok(step.compressedBytes > 0, `${step.id} compressedBytes must be > 0`);
        assert.ok(
          step.rawBytes > step.compressedBytes,
          `${step.id} rawBytes (${step.rawBytes}) must exceed compressedBytes (${step.compressedBytes})`,
        );
      });
    }
  });
});

describe('Pure trace-engine reducer', () => {
  it('initializes state and resolves active scenario/step safely', () => {
    const state = createTraceState();
    assert.equal(state.scenarioId, 'full-ecosystem-story');
    assert.equal(state.stepIndex, 0);
    assert.equal(state.isPlaying, false);
    assert.equal(state.speed, 1);
    assert.equal(state.activeTab, 'request');
    assert.equal(state.filterNodeId, null);

    assert.equal(createTraceState('non-existent').scenarioId, 'full-ecosystem-story');
    assert.equal(getActiveScenario(state).id, 'full-ecosystem-story');
    assert.equal(getActiveStep(state).index, 1);
  });

  it('clamps stepNext/stepPrev and pauses playback at scenario boundaries', () => {
    const lastIndex = SCENARIOS[0].steps.length - 1;
    let state = { ...createTraceState('full-ecosystem-story'), stepIndex: lastIndex - 1, isPlaying: true };
    state = stepNext(state);
    assert.equal(state.stepIndex, lastIndex);
    assert.equal(state.isPlaying, false);

    state = stepNext(state);
    assert.equal(state.stepIndex, lastIndex);

    state = stepPrev({ ...state, isPlaying: true });
    assert.equal(state.stepIndex, lastIndex - 1);
    assert.equal(state.isPlaying, false);

    state = stepPrev(selectStep(state, 0));
    assert.equal(state.stepIndex, 0);
  });

  it('handles selectScenario, selectStep, and togglePlay restart-at-end', () => {
    const lastIndex = SCENARIOS[0].steps.length - 1;
    let state = selectStep(createTraceState('full-ecosystem-story'), 999);
    assert.equal(state.stepIndex, lastIndex);

    state = togglePlay(state);
    assert.equal(state.isPlaying, true);
    assert.equal(state.stepIndex, 0);

    state = selectStep(state, -5);
    assert.equal(state.stepIndex, 0);

    const switched = selectScenario(
      setFilterNode(state, 'aura'),
      'full-ecosystem-story',
    );
    assert.equal(switched.scenarioId, 'full-ecosystem-story');
    assert.equal(switched.stepIndex, 0);
    assert.equal(switched.isPlaying, false);
    assert.equal(switched.filterNodeId, null);
    assert.equal(selectScenario(switched, 'unknown').scenarioId, 'full-ecosystem-story');
  });

  it('updates speed, inspector tab, and filterNodeId toggle deterministically', () => {
    let state = createTraceState();
    for (const speed of ALLOWED_SPEEDS) {
      state = setSpeed(state, speed);
      assert.equal(state.speed, speed);
    }
    assert.equal(setSpeed(state, 99).speed, state.speed);

    state = setInspectorTab(state, 'compression');
    assert.equal(state.activeTab, 'compression');
    assert.equal(setInspectorTab(state, 'invalid').activeTab, 'compression');

    state = setFilterNode(state, 'mbot');
    assert.equal(state.filterNodeId, 'mbot');
    state = setFilterNode(state, 'mbot');
    assert.equal(state.filterNodeId, null);
    assert.equal(setFilterNode(state, 'bogus').filterNodeId, null);
  });

  it('computes cumulative and full scenario metrics accurately', () => {
    const scenario = SCENARIOS[0];
    const partial = computeScenarioMetrics(scenario.id, 1);
    assert.equal(partial.completedSteps, 2);
    assert.equal(partial.totalSteps, scenario.steps.length);
    assert.equal(
      partial.totalDurationMs,
      scenario.steps[0].durationMs + scenario.steps[1].durationMs,
    );

    const zero = computeScenarioMetrics(scenario, -1);
    assert.equal(zero.completedSteps, 0);
    assert.equal(zero.totalRawBytes, 0);
    assert.equal(zero.compressionRatio, 1);

    const full = computeScenarioMetrics(scenario.id);
    assert.equal(full.completedSteps, scenario.steps.length);
    assert.equal(full.topLevelSchemaCount, 1);
    assert.ok(full.compressionRatio > 1);
    assert.ok(full.savedPercent > 0 && full.savedPercent < 100);
  });
});

describe('HTML, asset, and line-budget integrity', () => {
  const html = readText('index.html');

  it('contains zero external CDN script/link tags and resolves all local assets', () => {
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i);
    assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\/[^"']*(css|js|font)/i);
    for (const bannedCdn of ['fonts.googleapis.com', 'unpkg.com', 'jsdelivr', 'cdnjs']) {
      assert.equal(html.includes(bannedCdn), false, `unexpected CDN reference: ${bannedCdn}`);
    }

    const assetRefs = [...html.matchAll(/(?:href|src)=["'](\.\/(?:styles|src)\/[^"']+)["']/g)].map(
      (m) => m[1],
    );
    assert.ok(assetRefs.length >= 4, 'expected local ./styles/* and ./src/* references');
    for (const relPath of assetRefs) {
      assert.equal(fs.existsSync(path.join(SITE_DIR, relPath)), true, `missing asset ${relPath}`);
    }
  });

  it('enforces canonical URL, og:url, official XRSec GitHub links, and <= 500 line budget', () => {
    assert.match(html, /<link\s+rel=["']canonical["']\s+href=["']https:\/\/mbot\.xrsec\.fun\/["']\s*\/?>/);
    assert.match(html, /<meta\s+property=["']og:url["']\s+content=["']https:\/\/mbot\.xrsec\.fun\/["']\s*\/?>/);

    for (const repoUrl of [
      'https://github.com/XRSec/multiagent-orchestration',
      'https://github.com/XRSec/Aura',
      'https://github.com/XRSec/Castor',
    ]) {
      assert.ok(
        html.includes(repoUrl) || ECOSYSTEM_REPOS.some((r) => r.url === repoUrl),
        `missing repo URL ${repoUrl}`,
      );
      assert.ok(html.includes(repoUrl), `index.html missing link to ${repoUrl}`);
    }

    const files = listSiteSourceFiles(SITE_DIR);
    assert.ok(files.length >= 8);
    for (const filePath of files) {
      const lineCount = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).length;
      assert.ok(lineCount <= 500, `${path.relative(REPO_ROOT, filePath)} has ${lineCount} lines (> 500)`);
    }
  });

  it('omits static hosting deployment tutorial section from the public ecosystem showcase', () => {
    assert.equal(html.includes('id="deploy"'), false, 'public showcase should not render deploy section');
    assert.equal(html.includes('wrangler deploy'), false, 'public showcase should not show wrangler deploy instructions');
  });

  it('supports auto-play and continuous loop playback for full-chain showcase', () => {
    const autoState = createTraceState('full-ecosystem-story', { autoPlay: true });
    assert.equal(autoState.scenarioId, 'full-ecosystem-story');
    assert.equal(autoState.isPlaying, true);
    const lastIdx = getActiveScenario(autoState).steps.length - 1;
    const wrapped = stepNext({ ...autoState, stepIndex: lastIdx }, { loop: true });
    assert.equal(wrapped.stepIndex, 0);
    assert.equal(wrapped.isPlaying, true);
  });

  it('omits manual playback/phase toolbar so the visualizer loops automatically', () => {
    assert.equal(html.includes('visualizer-toolbar'), false, 'toolbar block should be removed');
    assert.equal(html.includes('transport-controls'), false, 'manual transport controls should be removed');
    const appJs = readText('src/app.js');
    assert.match(appJs, /autoPlay:\s*true/);
    assert.match(appJs, /loop:\s*true/);
  });
});

describe('Hosting configs & Section 3 Addendum', () => {
  it('validates GitHub Pages workflow and Vercel fallback config', () => {
    const workflow = readText('.github/workflows/deploy-pages.yml', REPO_ROOT);
    assert.match(workflow, /path:\s*site\b/);
    assert.match(workflow, /actions\/deploy-pages/);

    const vercelConfig = JSON.parse(readText('vercel.json'));
    assert.equal(vercelConfig.cleanUrls, true);
  });

  it('validates Cloudflare Workers wrangler.jsonc with mbot.xrsec.fun custom domain', () => {
    const wrangler = JSON.parse(stripJsoncLineComments(readText('wrangler.jsonc')));
    assert.equal(wrangler.name, 'mbot-stack-site');
    assert.equal(wrangler.workers_dev, true);
    assert.ok(
      Array.isArray(wrangler.routes) &&
        wrangler.routes.some(
          (route) => route.pattern === 'mbot.xrsec.fun' && route.custom_domain === true,
        ),
      'wrangler.jsonc routes must include mbot.xrsec.fun with custom_domain: true',
    );
    assert.deepEqual(wrangler.assets, {
      directory: '.',
      not_found_handling: 'single-page-application',
    });
  });

  it('validates .assetsignore exclusions and README primary host ordering', () => {
    const ignoreLines = readText('.assetsignore')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const expected of ['tests/', 'README.md', 'wrangler.jsonc', 'vercel.json', 'CNAME.example']) {
      assert.ok(ignoreLines.includes(expected), `.assetsignore missing ${expected}`);
    }

    const readme = readText('README.md');
    const hostIdx = readme.indexOf('https://mbot.xrsec.fun/');
    const wranglerIdx = readme.indexOf('wrangler deploy');
    const vercelSectionIdx = readme.search(/^## .*Vercel/m);
    const ghPagesSectionIdx = readme.search(/^## .*GitHub Pages/m);
    assert.ok(hostIdx !== -1 && wranglerIdx !== -1);
    assert.ok(vercelSectionIdx !== -1 && ghPagesSectionIdx !== -1);
    assert.ok(
      hostIdx < vercelSectionIdx && hostIdx < ghPagesSectionIdx,
      'mbot.xrsec.fun must precede fallback sections',
    );
    assert.ok(
      wranglerIdx < vercelSectionIdx && wranglerIdx < ghPagesSectionIdx,
      'wrangler deploy must precede fallback sections',
    );
  });
});
