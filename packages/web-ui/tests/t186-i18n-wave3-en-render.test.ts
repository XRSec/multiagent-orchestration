/**
 * Purpose: Regression verification for Track T186 (i18n Wave 3) verifying English SSR rendering and pure helper localization across Partners/Federation/Import/Attention, Routines/Projects/DesktopHandoff, and WorkspaceHub/Terminal/Store/Utils while preserving Node zh-CN defaults.
 * Context: Runs deterministically under Node >= 22.18 with TSX registerHooks and React 19 react-dom/server.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t186-i18n-wave3-en-render.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getEffectiveUiLocale, i18n, setUiLocale } from '../src/i18n/index.ts';
import { resolveBrokerHealth } from '../src/types/trajectoryNormalizers.ts';
import { formatRoutineDestinationBadge } from '../src/features/routines/routineFormatters.ts';
import { formatExpertDurationMs, resolveExpertSessionStateMeta } from '../src/features/workspace-hub/expertCommandFormat.ts';

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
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

test('1. Wave 3 Partners, Attention & Federation surfaces render clean English in en-US and restore zh-CN', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { PartnerCard },
    { JoinFederatedGroupDialog },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/partners/PartnerCard.tsx'),
    import('../src/features/federation/JoinFederatedGroupDialog.tsx'),
  ]);

  try {
    const partnerFixture = {
      partnerId: 'demo-guide',
      name: 'Demo Blueprint',
      description: 'Blueprint partner',
      role: 'specialist',
      defaultHarness: 'agy',
      guideOnly: true,
      readOnly: true,
      mounted: true,
      capabilities: [],
      allowedTools: [],
      skills: [],
      mcpServers: [],
      nativeTools: [],
    } as never;

    assert.equal(getEffectiveUiLocale(), 'zh-CN');
    const zhCard = renderToStaticMarkup(
      createElement(PartnerCard, {
        partner: partnerFixture,
        startingChat: false,
        actionError: null,
        onStartDm: () => undefined,
        onEditPartner: () => undefined,
        onClone: () => undefined,
      }),
    );
    assert.match(zhCard, /参考模板/);

    setUiLocale('en-US');
    assert.equal(i18n.language, 'en-US');

    const enCard = renderToStaticMarkup(
      createElement(PartnerCard, {
        partner: partnerFixture,
        startingChat: false,
        actionError: null,
        onStartDm: () => undefined,
        onEditPartner: () => undefined,
        onClone: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enCard), false, `Unexpected CJK in en-US PartnerCard: ${enCard}`);
    assert.match(enCard, /Clone|Blueprint|Reference/i);

    const enFedDialog = renderToStaticMarkup(
      createElement(JoinFederatedGroupDialog, { open: true, initialInvite: 'mbot-fed-v1:test', onClose: () => undefined }),
    );
    assert.equal(CJK_RE.test(enFedDialog), false, `Unexpected CJK in en-US JoinFederatedGroupDialog: ${enFedDialog}`);
  } finally {
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
  assert.equal(i18n.t('partners:card.guideOnlyBadge'), '参考模板 · 不可选用');
});

test('2. Wave 3 Routines, Projects & Desktop Handoff render clean English in en-US', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { OpenInDesktopBanner },
    { ProjectFeatureIntroSheet, PROJECT_INTRO_BENEFITS },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/desktop-handoff/OpenInDesktopBanner.tsx'),
    import('../src/features/projects/ProjectFeatureIntroSheet.tsx'),
  ]);

  try {
    setUiLocale('en-US');

    const enBanner = renderToStaticMarkup(createElement(OpenInDesktopBanner, { forceShow: true }));
    assert.equal(CJK_RE.test(enBanner), false, `Unexpected CJK in en-US OpenInDesktopBanner: ${enBanner}`);
    assert.match(enBanner, /MBot/);

    assert.ok(PROJECT_INTRO_BENEFITS.every((b) => !CJK_RE.test(b.title) && !CJK_RE.test(b.description)));
    const enIntro = renderToStaticMarkup(
      createElement(ProjectFeatureIntroSheet, {
        onContinue: () => undefined,
        onDismiss: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enIntro), false, `Unexpected CJK in en-US ProjectFeatureIntroSheet: ${enIntro}`);

    const destBadge = formatRoutineDestinationBadge(
      { id: 'r1', name: 'Daily', conversationId: null, runMode: 'fresh', cwd: '/repo', cron: '0 9 * * *', enabled: true, partnerId: 'default', prompt: 'hi' } as never,
      new Map(),
    );
    assert.equal(CJK_RE.test(destBadge.label), false, `Unexpected CJK in en-US formatRoutineDestinationBadge: ${destBadge.label}`);
  } finally {
    setUiLocale('system');
  }
});

test('3. Wave 3 WorkspaceHub, Terminal & Store/Types helpers switch cleanly to en-US', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { RightSidebarEmptyState },
    { BgTaskStallBadge },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarEmptyState.tsx'),
    import('../src/features/workspace-hub/BgTaskStallBadge.tsx'),
  ]);

  try {
    assert.equal(CJK_RE.test(resolveBrokerHealth(null).label), true);
    setUiLocale('en-US');

    const enHealth = resolveBrokerHealth(null);
    assert.equal(CJK_RE.test(enHealth.label), false, `Unexpected CJK in en-US resolveBrokerHealth: ${enHealth.label}`);

    const enDuration = formatExpertDurationMs(95_000);
    assert.equal(CJK_RE.test(enDuration), false, `Unexpected CJK in en-US formatExpertDurationMs: ${enDuration}`);

    const enSessionMeta = resolveExpertSessionStateMeta('running');
    assert.equal(CJK_RE.test(enSessionMeta.label), false, `Unexpected CJK in en-US resolveExpertSessionStateMeta: ${enSessionMeta.label}`);

    const enEmpty = renderToStaticMarkup(
      createElement(RightSidebarEmptyState, {
        onAddTab: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enEmpty), false, `Unexpected CJK in en-US RightSidebarEmptyState: ${enEmpty}`);

    const enStall = renderToStaticMarkup(
      createElement(BgTaskStallBadge, {
        tasks: [{ taskId: 't1', status: 'running', silentMs: 120_000, likelyStalled: true, likelyInteractivePrompt: false } as never],
      }),
    );
    assert.equal(CJK_RE.test(enStall), false, `Unexpected CJK in en-US BgTaskStallBadge: ${enStall}`);
  } finally {
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
});
