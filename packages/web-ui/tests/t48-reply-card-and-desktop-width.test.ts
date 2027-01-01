/**
 * Purpose: Regression tests for Track T48 desktop reading width, reply card contrast, mobile zero-overflow, and settings split scrolling.
 * Context: Covers Lane 1 (tokens/global/chat/trajectory/subagent/home CSS) and Lane 2 (settings/engines/partners/PartnerModelSubpage).
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t48-reply-card-and-desktop-width.test.ts`.
 * Prerequisites: Node >= 22.18 (`node:test`, `node:assert/strict`, `node:fs`, `node:path`, `node:url`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

function extractBraceBlock(source: string, startIndex: number): string {
  const openIdx = source.indexOf('{', startIndex);
  if (openIdx === -1) return '';
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx + 1, i);
    }
  }
  return '';
}

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{`);
  const match = re.exec(css);
  return match ? extractBraceBlock(css, match.index) : '';
}

function extractMediaBlock(css: string, maxWidthPx: number): string {
  const marker = `@media (max-width: ${maxWidthPx}px)`;
  const idx = css.indexOf(marker);
  return idx === -1 ? '' : extractBraceBlock(css, idx);
}

test('T48 Suite 1: Desktop reading width widens reading columns via --mbot-reading-max-w and removes 760px column locks', () => {
  const tokensCss = readSrc('styles/tokens.css');
  const globalCss = readSrc('styles/global.css');
  const chatCss = readSrc('features/chat/chat.css');
  const trajectoryCss = readSrc('features/chat/trajectory.css');
  const subagentColsCss = readSrc('features/subagent-columns/subagentColumns.css');
  const subagentConvCss = readSrc('features/subagent-columns/subagentConversation.css');
  const homeCss = readSrc('features/home/home.css');

  assert.ok(
    tokensCss.includes('--mbot-reading-max-w: min(1040px, 100%);'),
    'tokens.css must define --mbot-reading-max-w: min(1040px, 100%)',
  );

  const readingTargets: ReadonlyArray<readonly [string, string, string]> = [
    ['chat.css', chatCss, '.mbot-chat-stream__col'],
    ['global.css', globalCss, '.mbot-shell__composer-inner'],
    ['trajectory.css', trajectoryCss, '.mbot-md'],
    ['subagentColumns.css', subagentColsCss, '.mbot-subagent-pane--route .mbot-managed-pane__controls'],
    ['subagentConversation.css', subagentConvCss, '.mbot-subagent-chat-col'],
  ];

  for (const [label, css, selector] of readingTargets) {
    const body = extractRuleBody(css, selector);
    assert.ok(body.includes('max-width: var(--mbot-reading-max-w)'), `${label} ${selector} must use var(--mbot-reading-max-w)`);
    assert.equal(css.includes('max-width: 760px'), false, `${label} must not hardcode max-width: 760px column lock`);
  }

  assert.ok(extractRuleBody(homeCss, '.mbot-home__column').includes('max-width: min(880px, 100%)'));
  assert.ok(extractRuleBody(homeCss, '.mbot-hero-composer-wrap').includes('max-width: min(880px, 100%)'));
  assert.equal(homeCss.includes('max-width: 760px'), false, 'home.css must not keep 760px column lock');

  const userRowBody = extractRuleBody(chatCss, '.mbot-msg-row--user .mbot-msg-body');
  assert.ok(userRowBody.includes('max-width: min(780px, 86%)'), 'chat.css must widen user message body to min(780px, 86%)');
});

test('T48 Suite 2: Partner & user reply cards preserve surface contrast, progress softness, and <= 640px zero-overflow', () => {
  const chatCss = readSrc('features/chat/chat.css');
  const chatCardsCss = readSrc('features/chat/chatCards.css');
  const interleavedCss = readSrc('features/chat/interleavedSegments.css');
  const chatMobileCss = readSrc('features/chat/chatMobile.css');

  assert.ok(chatCss.includes("@import './chatCards.css';"), 'chat.css must import ./chatCards.css');

  const partnerBubble = extractRuleBody(chatCardsCss, '.mbot-msg-bubble--partner');
  for (const prop of [
    'background-color: var(--bg-elevated)',
    'border:',
    'border-radius:',
    'padding:',
    'box-shadow:',
  ]) {
    assert.ok(partnerBubble.includes(prop), `chatCards.css .mbot-msg-bubble--partner missing ${prop}`);
  }

  const userBubble = extractRuleBody(chatCardsCss, '.mbot-msg-bubble--user');
  const clampedAfter = extractRuleBody(chatCardsCss, '.mbot-msg-user-body--clamped::after');
  assert.ok(userBubble.includes('--mbot-user-bubble-bg:'), 'chatCards.css must define --mbot-user-bubble-bg on user bubble');
  assert.ok(userBubble.includes('background-color: var(--mbot-user-bubble-bg)'), 'user bubble must consume --mbot-user-bubble-bg');
  assert.ok(
    clampedAfter.includes('var(--mbot-user-bubble-bg)'),
    '.mbot-msg-user-body--clamped::after fade must match --mbot-user-bubble-bg',
  );

  assert.ok(
    extractRuleBody(chatCardsCss, '.mbot-msg-bubble--partner .mbot-md__code-wrap').includes('background-color:'),
    'chatCards.css must override nested .mbot-md__code-wrap surface contrast inside partner card',
  );
  assert.ok(
    extractRuleBody(chatCardsCss, '.mbot-msg-bubble--partner .mbot-md__table-wrap').includes('background-color: var(--bg-surface)'),
    'chatCards.css must override nested .mbot-md__table-wrap surface contrast inside partner card',
  );

  const progressRule = extractRuleBody(interleavedCss, '.mbot-interleaved-segments .mbot-msg-bubble.mbot-msg-bubble--progress');
  assert.ok(progressRule.includes('box-shadow: none'), 'progress narration prose must suppress card shadow');
  assert.ok(progressRule.includes('border: none'), 'progress narration prose must render frameless without border');
  assert.ok(progressRule.includes('background: transparent'), 'progress narration prose must keep transparent background');

  const mobile640 = extractMediaBlock(chatMobileCss, 640);
  assert.ok(mobile640.includes('max-width: 100%'), 'chatMobile.css @media (max-width: 640px) must enforce max-width: 100%');
  assert.ok(mobile640.includes('.mbot-msg-bubble.mbot-msg-bubble--partner'), 'chatMobile.css must tune partner card padding <= 640px');
  assert.ok(mobile640.includes('padding: 11px 13px'), 'chatMobile.css must apply compact partner card padding <= 640px');
});

test('T48 Suite 3: Settings 3-column 2-independent-scroll split and PartnerModelSubpage polish stay intact', () => {
  const settingsView = readSrc('features/settings/SettingsView.tsx');
  const settingsCss = readSrc('features/settings/settings.css');
  const enginesCss = readSrc('features/settings/enginesSettings.css');
  const partnersCss = readSrc('features/partners/partners.css');
  const partnerModelTsx = readSrc('features/partners/PartnerModelSubpage.tsx');
  const partnerModelCss = readSrc('features/partners/partnerModel.css');
  const smartRoutesCss = readSrc('features/settings/smartRoutes.css');

  assert.ok(
    settingsView.includes("activeTab === 'engines' || activeTab === 'partners'"),
    'SettingsView must enable split mode for engines and partners tabs',
  );
  assert.ok(settingsView.includes('mbot-settings-main--split'));
  assert.ok(settingsView.includes('mbot-settings-content--split'));

  assert.ok(extractRuleBody(settingsCss, '.mbot-settings-body').includes('grid-template-rows: minmax(0, 1fr)'));
  assert.ok(extractRuleBody(settingsCss, '.mbot-settings-main--split').includes('overflow: hidden'));
  const splitContent = extractRuleBody(settingsCss, '.mbot-settings-content--split');
  assert.ok(splitContent.includes('min-height: 0') && splitContent.includes('height: 100%'));

  const settings900 = extractMediaBlock(settingsCss, 900);
  assert.ok(settings900.includes('.mbot-settings-main--split') && settings900.includes('overflow-y: auto'));

  assert.ok(extractRuleBody(enginesCss, '.mbot-providers-rail__top').includes('overflow-y: auto'));
  assert.ok(extractRuleBody(enginesCss, '.mbot-providers-detail').includes('overflow-y: auto'));
  const engines900 = extractMediaBlock(enginesCss, 900);
  assert.ok(engines900.includes('.mbot-providers-detail') && engines900.includes('overflow: visible'));

  assert.ok(extractRuleBody(partnersCss, '.mbot-partners-rail__list').includes('overflow-y: auto'));
  assert.ok(extractRuleBody(partnersCss, '.mbot-partners-split > .mbot-cindy-detail').includes('overflow-y: auto'));
  const partners900 = extractMediaBlock(partnersCss, 900);
  assert.ok(partners900.includes('.mbot-partners-split > .mbot-cindy-detail') && partners900.includes('overflow: visible'));

  const passiveBarOverride = extractRuleBody(partnerModelCss, '.mbot-pmodel-page .mbot-sr-partner-passive-bar');
  assert.ok(passiveBarOverride.includes('margin-left: 0'), 'partnerModel.css must zero out SmartRoutes 38px indent');
  assert.ok(partnerModelTsx.includes("{t('model.tierLabel')}</span>"), 'PartnerModelSubpage must keep clean 模型档位 label');
  assert.equal(i18n.t('partners:model.tierLabel'), '模型档位');
  assert.ok(partnerModelTsx.includes("{t('model.fallbackChainTitle')}</span>"), 'PartnerModelSubpage must keep clean 备选降级模型链 label');
  assert.equal(i18n.t('partners:model.fallbackChainTitle'), '备选降级模型链');
  assert.equal(/模型档位\s*\(modelTier\)/.test(i18n.t('partners:model.tierLabel')), false, 'PartnerModelSubpage must omit raw (modelTier) suffix');
  assert.equal(/备选降级模型链\s*\(fallbackModels\)/.test(i18n.t('partners:model.fallbackChainTitle')), false, 'PartnerModelSubpage must omit raw (fallbackModels) suffix');

  const passiveSelect = extractRuleBody(smartRoutesCss, '.mbot-sr-passive-select');
  const passiveSelectDark = extractRuleBody(smartRoutesCss, "[data-theme='dark'] .mbot-sr-passive-select");
  assert.ok(passiveSelect.includes('appearance: none'), 'smartRoutes.css must remove native select appearance on .mbot-sr-passive-select');
  assert.ok(passiveSelect.includes('background-image: url("data:image/svg+xml'), 'smartRoutes.css light theme needs custom chevron');
  assert.ok(passiveSelectDark.includes('background-image: url("data:image/svg+xml'), 'smartRoutes.css dark theme needs custom chevron');
});
