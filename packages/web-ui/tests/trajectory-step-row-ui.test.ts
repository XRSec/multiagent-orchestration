/**
 * Purpose: Regression guard for Track T29 trajectory step row single-line layout, file pill ellipsis, and inline code wrap.
 * Context: Verifies TrajectoryTree.tsx, trajectory.css, stepFilePill.css, fileViewer.css, and chatMobile.css meet T29 polish & <= 500L budgets.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/trajectory-step-row-ui.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:path`, `node:url`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(THIS_DIR, '..');
const SRC_ROOT = path.join(WEB_UI_ROOT, 'src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), 'utf8');
}

function readCssRule(css: string, selectorRe: RegExp): string {
  const match = css.match(new RegExp(`${selectorRe.source}\\s*\\{([^}]*)\\}`, 'm'));
  assert.ok(match, `Expected CSS rule matching ${selectorRe.source}`);
  return match[1];
}

test('StepCallRow deduplicates file target names, avoids nested buttons, and preserves data-tool-name & StepFileIcon', () => {
  const treeSrc = readSrc('features/chat/TrajectoryTree.tsx');
  const iconSrc = readSrc('features/chat/StepFileIcon.tsx');

  const fileTargetMatches = treeSrc.match(/extractToolCallFileTarget\(/g) ?? [];
  assert.equal(fileTargetMatches.length, 1, 'StepCallRow should compute extractToolCallFileTarget(call) once');

  assert.match(iconSrc, /export function resolveStepVerbLabel\(/);
  assert.match(iconSrc, /export function formatNonFileStepLabel\(/);
  assert.match(treeSrc, /<span className="mbot-step-row__name mbot-step-row__name--verb" title=\{rawToolName\}>\{verbLabel\}<\/span>/);
  assert.match(treeSrc, /<StepFilePill target=\{fileTarget\} label=\{pillLabel\} lineRange=\{lineRange\} conversationId=\{conversationId\} \/>/);
  assert.match(treeSrc, /<span className="mbot-step-row__name" title=\{detail\.label\}>\{displayLabel\}<\/span>/);

  const pillMatch = treeSrc.match(/function StepFilePill[\s\S]*?\n\}\n/);
  assert.ok(pillMatch, 'StepFilePill function must exist');
  assert.match(pillMatch[0], /<StepFileIcon filePath=\{target\.filePath\} \/>/);
  assert.match(pillMatch[0], /<span className="mbot-step-file-pill__text">\{label\}<\/span>/);
  assert.match(pillMatch[0], /mbot-step-file-pill__lines/);

  const fileHeadMatch = treeSrc.match(/function StepFileHead[\s\S]*?\n\}\n/);
  assert.ok(fileHeadMatch, 'StepFileHead function must exist');
  const triggerBtnCloseIdx = fileHeadMatch[0].indexOf('</button>');
  const pillIdx = fileHeadMatch[0].indexOf('<StepFilePill');
  assert.ok(triggerBtnCloseIdx !== -1 && pillIdx > triggerBtnCloseIdx, 'StepFilePill must be a sibling after closing trigger </button>');
});

test('stepFilePill.css provides borderless AGY pill, inner block ellipsis span, and line-range styling', () => {
  const pillCss = readSrc('features/chat/stepFilePill.css');
  const viewerCss = readSrc('features/file-viewer/fileViewer.css');
  const trajectoryCss = readSrc('features/chat/trajectory.css');

  assert.match(trajectoryCss, /@import\s+['"]\.\/stepFilePill\.css['"]\s*;/);
  assert.doesNotMatch(viewerCss, /\.mbot-step-file-pill\b/);

  const pillRule = readCssRule(pillCss, /\.mbot-step-file-pill/);
  assert.match(pillRule, /display:\s*inline-flex;/);
  assert.match(pillRule, /min-width:\s*0;/);
  assert.match(pillRule, /overflow:\s*hidden;/);
  assert.match(pillRule, /padding:\s*1px 8px;/);
  assert.match(pillRule, /border:\s*none;/);
  assert.match(pillRule, /background:\s*transparent;/);

  const textRule = readCssRule(pillCss, /\.mbot-step-file-pill__text/);
  assert.match(textRule, /display:\s*block;/);
  assert.match(textRule, /min-width:\s*0;/);
  assert.match(textRule, /overflow:\s*hidden;/);
  assert.match(textRule, /text-overflow:\s*ellipsis;/);
  assert.match(textRule, /white-space:\s*nowrap;/);

  const linesRule = readCssRule(pillCss, /\.mbot-step-file-pill__lines/);
  assert.match(linesRule, /flex-shrink:\s*0;/);
});

test('trajectory.css enforces single-line step rows, right-pinned controls, and inline-code box-decoration-break', () => {
  const trajectoryCss = readSrc('features/chat/trajectory.css');

  const headRule = readCssRule(trajectoryCss, /\.mbot-step-row__head/);
  assert.match(headRule, /flex-wrap:\s*nowrap;/);
  assert.doesNotMatch(headRule, /flex-wrap:\s*wrap;/);
  assert.match(headRule, /min-width:\s*0;/);

  const triggerRule = readCssRule(trajectoryCss, /\.mbot-step-row__trigger/);
  assert.match(triggerRule, /flex-wrap:\s*nowrap;/);
  assert.doesNotMatch(triggerRule, /flex-wrap:\s*wrap;/);
  assert.match(triggerRule, /min-width:\s*0;/);

  const nameRule = readCssRule(trajectoryCss, /\.mbot-step-row__name/);
  assert.match(nameRule, /text-overflow:\s*ellipsis;/);
  assert.match(nameRule, /white-space:\s*nowrap;/);
  assert.doesNotMatch(nameRule, /word-break:\s*break-all;/);

  const controlsRule = readCssRule(trajectoryCss, /\.mbot-step-row__controls/);
  assert.match(controlsRule, /flex-shrink:\s*0;/);
  assert.match(controlsRule, /margin-left:\s*auto;/);

  const inlineCodeRule = readCssRule(trajectoryCss, /\.mbot-md__inline-code/);
  assert.match(inlineCodeRule, /-webkit-box-decoration-break:\s*clone;/);
  assert.match(inlineCodeRule, /box-decoration-break:\s*clone;/);
});

test('chatMobile.css keeps step row single-line and shrinks file pill on mobile', () => {
  const mobileCss = readSrc('features/chat/chatMobile.css');
  assert.match(mobileCss, /:root \.mbot-step-row__head--interactive:hover/);

  const mobileMatch = mobileCss.match(/@media\s*\(\s*max-width\s*:\s*640px\s*\)\s*\{([\s\S]*)$/);
  assert.ok(mobileMatch, 'chatMobile.css must define @media (max-width: 640px)');
  const mobileBlock = mobileMatch[1];

  const mobileHeadRule = readCssRule(mobileBlock, /:root \.mbot-step-row__head/);
  assert.match(mobileHeadRule, /flex-wrap:\s*nowrap;/);

  const mobilePillRule = readCssRule(mobileBlock, /:root \.mbot-step-file-pill/);
  assert.match(mobilePillRule, /max-width:\s*52%;/);
});

test('all T29 modified CSS and non-test TSX files stay <= 500 lines', () => {
  const files = [
    'features/chat/TrajectoryTree.tsx',
    'features/chat/trajectory.css',
    'features/chat/stepFilePill.css',
    'features/chat/chatMobile.css',
    'features/file-viewer/fileViewer.css',
  ];
  for (const relPath of files) {
    const content = readSrc(relPath);
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${relPath} has ${lineCount} lines, exceeding 500`);
  }
});
