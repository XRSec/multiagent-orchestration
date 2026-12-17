/**
 * Purpose: Regression verification for Track T187 (i18n Wave 4) verifying English SSR rendering and pure helper localization across Settings core and Providers/SmartRoutes surfaces while preserving Node zh-CN defaults.
 * Context: Runs deterministically under Node >= 22.18 with TSX registerHooks and React 19 react-dom/server.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t187-i18n-wave4-en-render.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getEffectiveUiLocale, i18n, setUiLocale } from '../src/i18n/index.ts';
import { formatAgyAccountPoolStatus } from '../src/features/settings/smartRouteTopologyModel.ts';
import { formatPassiveSummary } from '../src/features/settings/providerAvailability.ts';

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

test('1. Wave 4 Settings Core components render clean English in en-US and restore zh-CN', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { IdleReleaseSettingsCard, IDLE_RELEASE_FIELDS },
    { DaemonHostBanner },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/IdleReleaseSettingsCard.tsx'),
    import('../src/features/settings/DaemonHostBanner.tsx'),
  ]);

  const idleFixture = { primaryMinutes: 15, automatedMinutes: 3, companionMinutes: 5, maxIdleResident: 8 };

  try {
    assert.equal(getEffectiveUiLocale(), 'zh-CN');
    const zhIdle = renderToStaticMarkup(
      createElement(IdleReleaseSettingsCard, { idleRelease: idleFixture, onUpdate: () => undefined }),
    );
    assert.match(zhIdle, /空闲会话回收/);

    setUiLocale('en-US');
    assert.equal(i18n.language, 'en-US');

    assert.ok(IDLE_RELEASE_FIELDS.every((f) => !CJK_RE.test(f.title) && !CJK_RE.test(f.desc)));
    const enIdle = renderToStaticMarkup(
      createElement(IdleReleaseSettingsCard, { idleRelease: idleFixture, onUpdate: () => undefined }),
    );
    assert.equal(CJK_RE.test(enIdle), false, `Unexpected CJK in en-US IdleReleaseSettingsCard: ${enIdle}`);
    assert.match(enIdle, /Idle|LRU/i);

    const enBanner = renderToStaticMarkup(
      createElement(DaemonHostBanner, { isRemote: false, daemonBaseUrl: 'http://127.0.0.1:4310' }),
    );
    assert.equal(CJK_RE.test(enBanner), false, `Unexpected CJK in en-US DaemonHostBanner: ${enBanner}`);
  } finally {
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
  assert.equal(i18n.t('settings:idleRelease.title'), '空闲会话回收');
});

test('2. Wave 4 Providers & SmartRoutes components and helpers render clean English in en-US', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { QuotaBar, formatQuotaRemainingLabel, formatQuotaResetTimeLabel },
    { ProviderModelRowItem },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/QuotaBar.tsx'),
    import('../src/features/settings/ProviderModelRowItem.tsx'),
  ]);

  try {
    assert.equal(CJK_RE.test(formatQuotaRemainingLabel(null)), true);
    setUiLocale('en-US');

    const enRemaining = formatQuotaRemainingLabel(72);
    assert.equal(CJK_RE.test(enRemaining), false, `Unexpected CJK in en-US formatQuotaRemainingLabel: ${enRemaining}`);
    const enReset = formatQuotaResetTimeLabel(null);
    assert.equal(CJK_RE.test(enReset), false, `Unexpected CJK in en-US formatQuotaResetTimeLabel: ${enReset}`);

    const enPoolStatus = formatAgyAccountPoolStatus({
      accounts: [{ id: 'a1', email: 'a@example.com', status: 'active', quotaGroups: [] }],
    } as never);
    assert.equal(CJK_RE.test(enPoolStatus.label), false, `Unexpected CJK in en-US pool status: ${enPoolStatus.label}`);

    const enPassive = formatPassiveSummary({
      fallbackEnabled: true,
      fallbackOrder: ['agy', 'claude-code'],
      cooldownSeconds: 180,
    } as never, true);
    assert.equal(CJK_RE.test(enPassive), false, `Unexpected CJK in en-US formatPassiveSummary: ${enPassive}`);

    const enQuotaBar = renderToStaticMarkup(createElement(QuotaBar, { usedPercent: 40, showRemaining: true }));
    assert.equal(CJK_RE.test(enQuotaBar), false, `Unexpected CJK in en-US QuotaBar: ${enQuotaBar}`);

    const enModelRow = renderToStaticMarkup(
      createElement(ProviderModelRowItem, {
        model: { id: 'gemini-3-flash-free', displayName: 'Gemini 3 Flash', enabled: true, source: 'fetched' },
        busy: false,
        onToggle: () => undefined,
        onRename: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enModelRow), false, `Unexpected CJK in en-US ProviderModelRowItem: ${enModelRow}`);
  } finally {
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
});
