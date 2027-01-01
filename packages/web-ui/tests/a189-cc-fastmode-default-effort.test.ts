/**
 * Purpose: Comprehensive unit, SSR render, store integration, i18n parity, CSS token, and AST budget tests for A-189 CC updates.
 * Context: Verifies Opus/Sonnet 5.6 + Haiku CC fallbacks, 'default' EffortLevel, Fast Mode toggle & plumbing, and status notices.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a189-cc-fastmode-default-effort.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { applyEffortDragDelta, stepEffortByDelta } from '../src/features/composer/effortQuickControl.ts';
import { resolveHeroSubmissionSpec } from '../src/features/home/homeModel.ts';
import {
  EFFORT_META,
  FALLBACK_CATALOG_MODELS,
  buildModelSelectionPatch,
  formatEffortCompactLabel,
  formatEffortShortLabel,
  normalizeEffortStops,
  resolveEffectiveEffort,
  resolveFastModeControlState,
} from '../src/features/model-selector/modelSelectorModel.ts';
import { detailToPartnerDraft, draftToUpsertPartnerInput } from '../src/features/partners/partnerEditorModel.ts';
import { formatModelDisplayName } from '../src/features/settings/modelDisplayName.ts';
import { buildPartnerModelUpdateInput } from '../src/features/settings/smartRoutesModelHelpers.ts';
import { i18n } from '../src/i18n/index.ts';
import { createDaemonStore, daemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  EFFORT_LEVELS,
  readConversationRuntime,
  type CatalogModelEntry,
  type ChatMessageRecord,
  type ConversationRecord,
  type PartnerDetailRecord,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

test('EFFORT_LEVELS includes default first, and CC fallback catalog exposes 5.6 + Haiku + Fast Mode metadata', () => {
  assert.deepEqual(EFFORT_LEVELS, ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

  const ccOpus56 = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-opus-5-6' && m.engine === 'claude-code');
  const ccSonnet56 = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-sonnet-5-6' && m.engine === 'claude-code');
  const ccHaiku55 = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-haiku-5-5' && m.engine === 'claude-code');
  const ccHaiku45 = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-haiku-4-5' && m.engine === 'claude-code');

  assert.equal(ccOpus56?.supportsFastMode, true);
  assert.deepEqual(ccOpus56?.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(ccOpus56?.defaultEffort, 'high');

  assert.equal(ccSonnet56?.supportsFastMode, false);
  assert.deepEqual(ccSonnet56?.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(ccSonnet56?.defaultEffort, 'high');

  assert.deepEqual(ccHaiku55?.effortLevels, ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(ccHaiku45?.effortLevels, ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

  assert.equal(formatModelDisplayName('claude-opus-5-6').displayName, 'Claude Opus 5.6');
  assert.equal(formatModelDisplayName('claude-sonnet-5-6').displayName, 'Claude Sonnet 5.6');
  assert.equal(formatModelDisplayName('claude-haiku-5-5').displayName, 'Claude Haiku 5.5');
});

test('EffortSlider and effort helpers support default stop in en-US and zh-CN', async () => {
  ensureTsxHooks();
  const { EffortSlider } = await import('../src/features/model-selector/EffortSlider.tsx');
  const prevLang = i18n.language;
  try {
    const levels = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
    assert.deepEqual(normalizeEffortStops(['max', 'default', 'high']), ['default', 'high', 'max']);
    assert.equal(resolveEffectiveEffort('default', {
      id: 'claude-opus-5-6', name: 'Claude Opus 5.6', engine: 'claude-code',
      isOrchestrator: false, effortLevels: levels, defaultEffort: 'high', supportsUltracode: true, available: true,
    }), 'default');
    assert.equal(resolveEffectiveEffort('default', {
      id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy',
      isOrchestrator: false, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: true,
    }), 'high');

    assert.equal(stepEffortByDelta('default', 16, levels), 'low');
    assert.equal(stepEffortByDelta('low', -16, levels), 'default');
    assert.deepEqual(applyEffortDragDelta({ currentEffort: 'low', pendingDelta: 0, delta: -18, levels }), {
      effort: 'default',
      pendingDelta: -2,
    });

    await i18n.changeLanguage('en-US');
    assert.equal(formatEffortShortLabel('default'), 'Default');
    assert.equal(formatEffortCompactLabel('default'), 'Default');
    assert.equal(EFFORT_META.default.short, 'Default');
    const enHtml = renderToStaticMarkup(createElement(EffortSlider, { levels, value: 'default', onChange: () => {} }));
    assert.match(enHtml, /data-effort-level="default"[^>]*aria-pressed="true"/);
    assert.match(enHtml, /mbot-effort-stop__label">Default</);

    await i18n.changeLanguage('zh-CN');
    assert.equal(formatEffortShortLabel('default'), '默认');
    assert.equal(formatEffortCompactLabel('default'), '默认');
    const zhHtml = renderToStaticMarkup(createElement(EffortSlider, { levels, value: 'default', onChange: () => {} }));
    assert.match(zhHtml, /mbot-effort-stop__label">默认</);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('Fast Mode gating, footer/trigger SSR rendering, and runtime patch resets work cleanly', async () => {
  ensureTsxHooks();
  const [{ ModelSelectorFooter }, { ModelSelectorTriggerBtn }] = await Promise.all([
    import('../src/features/model-selector/ModelSelectorFooter.tsx'),
    import('../src/features/model-selector/ModelSelectorItems.tsx'),
  ]);

  const opus56: CatalogModelEntry = {
    id: 'claude-opus-5-6', name: 'Claude Opus 5.6', engine: 'claude-code',
    isOrchestrator: false, effortLevels: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high', supportsUltracode: true, supportsFastMode: true, available: true,
  };
  const sonnet56: CatalogModelEntry = {
    id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', engine: 'claude-code',
    isOrchestrator: false, effortLevels: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high', supportsUltracode: true, supportsFastMode: false, available: true,
  };

  assert.equal(resolveFastModeControlState('claude-code', true, opus56).showToggle, true);
  assert.equal(resolveFastModeControlState('claude-code', true, opus56).activeBadge, true);
  assert.equal(resolveFastModeControlState('claude-code', true, undefined, 'fable-5-2').showToggle, true);
  assert.equal(resolveFastModeControlState('claude-code', true, undefined, 'claude-opus-5').showToggle, true);
  assert.equal(resolveFastModeControlState('claude-code', true, sonnet56).showToggle, false);
  assert.equal(resolveFastModeControlState('agy', true, opus56).showToggle, false);
  assert.equal(resolveFastModeControlState('claude-code', true, undefined, 'claude-opus-4-6').showToggle, false);

  assert.equal(buildModelSelectionPatch(opus56, 'default', true, true).fastMode, true);
  assert.equal(buildModelSelectionPatch(sonnet56, 'high', true, true).fastMode, false);
  assert.equal(buildModelSelectionPatch({ ...opus56, engine: 'agy', supportsFastMode: false }, 'high', true, true).fastMode, false);

  const opusFooterHtml = renderToStaticMarkup(createElement(ModelSelectorFooter, {
    activeModel: opus56, activeEngine: 'claude-code', activeEffort: 'default', ultracode: true, fastMode: true,
    onEffortChange: () => {}, onToggleUltracode: () => {}, onToggleFastMode: () => {}, onOpenSettings: () => {},
  }));
  assert.match(opusFooterHtml, /data-model-selector-fastmode-toggle/);
  assert.match(opusFooterHtml, /data-model-selector-ultracode-toggle/);

  const sonnetFooterHtml = renderToStaticMarkup(createElement(ModelSelectorFooter, {
    activeModel: sonnet56, activeEngine: 'claude-code', activeEffort: 'high', ultracode: true, fastMode: false,
    onEffortChange: () => {}, onToggleUltracode: () => {}, onToggleFastMode: () => {}, onOpenSettings: () => {},
  }));
  assert.equal(sonnetFooterHtml.includes('data-model-selector-fastmode-toggle'), false);

  const triggerHtml = renderToStaticMarkup(createElement(ModelSelectorTriggerBtn, {
    disabled: false, open: false, compact: true, engineLabel: 'Claude', displayName: 'Claude Opus 5.6',
    effectiveEffort: 'default', activeUltraBadge: true, ultraTooltip: 'Ultra',
    activeFastModeBadge: true, fastModeTooltip: 'Fast', onToggle: () => {},
  }));
  assert.match(triggerHtml, /mbot-fastmode-pill/);
  assert.match(triggerHtml, /mbot-ultracode-pill/);
});

test('fastMode round-trips through store actions, composer slot, hero payload, and partner manifest helpers', async (t) => {
  ensureTsxHooks();
  const [{ useComposerRuntimeSlot }, { buildHeroCreateAndSendPayload }] = await Promise.all([
    import('../src/features/composer/useComposerRuntimeSlot.ts'),
    import('../src/features/home/useHeroComposerState.ts'),
  ]);
  const client = createDaemonClient('http://localhost', {
    fetch: async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (init?.method === 'POST' && String(_input).endsWith('/api/conversations')) {
        return Response.json({
          ok: true,
          data: {
            id: 'conv-fast', kind: 'dm', title: 'Fast', replyMode: 'all', cwd: '.', keepAlive: false,
            members: body.members ?? [], createdAt: 'now', updatedAt: 'now',
            runtimeConfig: { modelOverride: body.modelOverride, effortLevel: body.effortLevel, ultracode: body.ultracode, fastMode: body.fastMode, harness: body.harness },
          },
        });
      }
      if (init?.method === 'POST') {
        return Response.json({
          ok: true,
          data: {
            userMessage: { id: 'm1', rowId: 1, streamSeq: 1, conversationId: 'conv-fast', threadId: null, senderKind: 'user', senderId: 'user', content: 'hi', mentions: [], createdAt: 'now' },
            dispatches: [],
          },
        });
      }
      return Response.json({
        ok: true,
        data: {
          id: 'conv-fast', kind: 'dm', title: 'Fast', replyMode: 'all', cwd: '.', keepAlive: false,
          members: [{ conversationId: 'conv-fast', partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
          createdAt: 'now', updatedAt: 'now',
          runtimeConfig: body,
        },
      });
    },
  });

  const store = createDaemonStore({ createClient: () => client, createEventSource: (u) => new NoopEventSource(u) });
  const created = await store.createAndSend({
    content: 'hi', cwd: '.', members: [{ partnerId: 'default', harness: 'claude-code', role: 'lead' }],
    harness: 'claude-code', modelOverride: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: true,
  });
  assert.equal(readConversationRuntime(created).fastMode, true);
  assert.equal(readConversationRuntime(created).effortLevel, 'default');

  const patched = await store.patchConversationRuntime('conv-fast', { fastMode: false, effortLevel: 'high' });
  assert.equal(patched?.fastMode, false);
  assert.equal(patched?.runtimeConfig?.fastMode, false);

  const conv: ConversationRecord = {
    id: 'conv-slot', title: 'Slot', kind: 'dm', replyMode: 'all', cwd: '.', keepAlive: false,
    createdAt: 'now', updatedAt: 'now',
    members: [{ conversationId: 'conv-slot', partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    runtimeConfig: { harness: 'claude-code', modelOverride: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: true },
  };
  const calls: unknown[][] = [];
  t.mock.method(daemonStore, 'patchConversationRuntime', async (...args: unknown[]) => { calls.push(args); return conv; });
  let captured!: ReturnType<typeof useComposerRuntimeSlot>['selector'];
  function Probe() { captured = useComposerRuntimeSlot(conv, null).selector; return null; }
  renderToStaticMarkup(createElement(Probe));
  assert.equal(captured.fastMode, true);
  assert.equal(captured.effortLevel, 'default');
  captured.onChange({ engine: 'claude-code', modelId: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: false });
  assert.deepEqual(calls[0], ['conv-slot', { modelOverride: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: false, harness: 'claude-code' }]);

  const heroSpec = resolveHeroSubmissionSpec({
    engineOverride: 'claude-code', selectedPartnerIds: ['default'], partners: [], defaultHarness: 'agy',
    modelOverride: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: true,
  });
  assert.equal(heroSpec.fastMode, true);
  assert.equal(heroSpec.effortLevel, 'default');

  const heroPayload = buildHeroCreateAndSendPayload('hi', {
    engineOverride: 'claude-code', selectedIds: ['default'], selectablePartners: [], defaultHarness: 'agy',
    modelOverride: 'claude-opus-5-6', effortLevel: 'default', ultracode: true, fastMode: true,
    replyMode: 'all', permissionMode: 'default',
  }, '.', []);
  assert.equal(heroPayload.fastMode, true);

  const detail: PartnerDetailRecord = {
    id: 'opus-partner', builtIn: false, readOnly: false, sourceOrigin: 'workspace', defaultHarness: 'claude-code',
    runtimeEpochSha256: 'sha', soulMarkdown: '# Soul', mcpConfig: { servers: {} }, mountedSkills: [],
    manifest: {
      id: 'opus-partner', name: 'Opus Partner', description: 'desc', modelTier: 'pro',
      nativeTools: ['read_file'], skills: [], mcpServers: [],
      defaultModel: 'claude-opus-5-6', defaultEffort: 'default', ultracode: true, fastMode: true,
    },
  };
  const draft = detailToPartnerDraft(detail);
  assert.equal(draft.fastMode, true);
  assert.equal(draft.defaultEffort, 'default');
  assert.equal(draftToUpsertPartnerInput(draft, 'edit').fastMode, true);
  assert.equal(buildPartnerModelUpdateInput(detail, {
    engine: 'agy', modelId: 'gemini-4-neon', effortLevel: 'high', ultracode: false,
  }).fastMode, false);
});

test('Claude status notices (fast_mode_disabled, model_refusal_fallback, rate_limit) render cleanly in chat', async () => {
  ensureTsxHooks();
  const { MessageBubble } = await import('../src/features/chat/MessageBubble.tsx');
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('en-US');
    const makeSys = (id: string, kind: string): ChatMessageRecord => ({
      id, rowId: 1, streamSeq: 1, conversationId: 'c1', threadId: null,
      senderKind: 'system', senderId: 'system', content: '', mentions: [], createdAt: '2026-12-25T00:00:00.000Z',
      meta: { kind },
    });
    const fastHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: makeSys('m1', 'fast_mode_disabled'), conversationId: 'c1', threadId: null, senderLabel: 'System',
    }));
    assert.match(fastHtml, /data-status-notice-kind="fast_mode_disabled"/);
    assert.match(fastHtml, /Fast Mode has been disabled/);

    const rateHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: makeSys('m2', 'rate_limit'), conversationId: 'c1', threadId: null, senderLabel: 'System',
    }));
    assert.match(rateHtml, /data-status-notice-kind="rate_limit"/);
    assert.match(rateHtml, /rate limit reached/);

    const refusalPartnerMsg: ChatMessageRecord = {
      id: 'm3', rowId: 2, streamSeq: 2, conversationId: 'c1', threadId: null,
      senderKind: 'partner', senderId: 'default', content: 'Fallback response', mentions: [],
      createdAt: '2026-12-25T00:00:01.000Z',
      meta: { kind: 'model_refusal_fallback' },
    };
    const refusalHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: refusalPartnerMsg, conversationId: 'c1', threadId: null, senderLabel: 'MBot',
    }));
    assert.match(refusalHtml, /data-testid="runtime-status-notice"/);
    assert.match(refusalHtml, /model refusal policy/);

    await i18n.changeLanguage('zh-CN');
    const zhFastHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: makeSys('m4', 'fast_mode_disabled'), conversationId: 'c1', threadId: null, senderLabel: 'System',
    }));
    assert.match(zhFastHtml, /关闭极速模式/);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('i18n parity, zero hardcoded CJK, line/AST budgets, and CSS tokens pass across A-189 touched files', () => {
  for (const ns of ['composer.json', 'providers.json', 'chat.json']) {
    const en = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US', ns), 'utf8')) as Record<string, unknown>;
    const zh = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN', ns), 'utf8')) as Record<string, unknown>;
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? collectKeys(v as Record<string, unknown>, `${prefix}${k}.`)
          : [`${prefix}${k}`],
      ).sort();
    assert.deepEqual(collectKeys(en), collectKeys(zh), `${ns} locale key parity mismatch`);
  }

  const touchedSourceFiles = [
    'src/types/engines.ts',
    'src/types/index.ts',
    'src/types/settings.ts',
    'src/store/daemonStorePhase4.ts',
    'src/store/daemonStorePhase5.ts',
    'src/store/daemonStorePhase6.ts',
    'src/features/model-selector/modelSelectorCompatibility.ts',
    'src/features/model-selector/modelSelectorMeta.ts',
    'src/features/model-selector/modelSelectorModel.ts',
    'src/features/model-selector/EffortSlider.tsx',
    'src/features/model-selector/ModelSelectorFooter.tsx',
    'src/features/model-selector/ModelSelectorItems.tsx',
    'src/features/model-selector/UnifiedModelSelector.tsx',
    'src/features/composer/useComposerRuntimeSlot.ts',
    'src/features/home/homeModel.ts',
    'src/features/home/useHeroComposerState.ts',
    'src/features/home/HeroComposer.tsx',
    'src/features/partners/partnerEditorModel.ts',
    'src/features/chat/RuntimeStatusNotice.tsx',
    'src/features/chat/MessageBubble.tsx',
  ];

  const cjkRe = /[\u4e00-\u9fff]/;
  for (const rel of touchedSourceFiles) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n');
    const lineCount = lines.length - (content.endsWith('\n') ? 1 : 0);
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    assert.equal(content.includes('/Users/'), false, `${rel} contains D7 path`);
    for (const [idx, line] of lines.entries()) {
      if (line.includes('i18n-ignore')) continue;
      assert.equal(cjkRe.test(line), false, `${rel}:${idx + 1} contains hardcoded CJK`);
    }
  }

  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set<string>(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]!));
  for (const cssRel of [
    'src/features/model-selector/modelSelector.css',
    'src/features/model-selector/modelSelectorTrigger.css',
    'src/features/model-selector/modelSelectorMobile.css',
    'src/features/model-selector/effortSlider.css',
  ]) {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, cssRel), 'utf8');
    for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi)) {
      const token = m[1]!;
      assert.ok(definedTokens.has(token) || token.startsWith('--mbot-'), `${cssRel} uses undefined token ${token}`);
    }
  }
  const partnerBarCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/model-selector/modelSelectorPartnerBar.css'), 'utf8');
  const fastModeBlock = partnerBarCss.slice(partnerBarCss.indexOf('.mbot-msel-fastmode-pill-btn'));
  for (const m of fastModeBlock.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi)) {
    const token = m[1]!;
    assert.ok(definedTokens.has(token) || token.startsWith('--mbot-'), `modelSelectorPartnerBar.css fastmode uses undefined token ${token}`);
  }

  const isFnNode = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (c: ts.Node): void => {
      if (c !== fnNode && isFnNode(c)) return;
      if (ts.isIfStatement(c) || ts.isForStatement(c) || ts.isForInStatement(c) || ts.isForOfStatement(c)
        || ts.isWhileStatement(c) || ts.isDoStatement(c) || ts.isCaseClause(c) || ts.isCatchClause(c) || ts.isConditionalExpression(c)) cc += 1;
      else if (ts.isBinaryExpression(c) && (c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || c.operatorToken.kind === ts.SyntaxKind.BarBarToken || c.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) cc += 1;
      ts.forEachChild(c, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };
  for (const rel of ['src/features/chat/RuntimeStatusNotice.tsx', 'src/features/model-selector/ModelSelectorFooter.tsx']) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const sf = ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const check = (node: ts.Node): void => {
      if (isFnNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        assert.ok(end - start + 1 <= 50, `${rel}:${start} exceeded 50 lines (${end - start + 1})`);
        assert.ok(countCc(node) <= 10, `${rel}:${start} exceeded CC 10 (${countCc(node)})`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
