/**
 * Purpose: Verification suite for T184 Web UI i18next foundation, locale dictionaries, formatters, settings sync, and GeneralSettingsSection language switcher.
 * Context: Runs deterministically under Node >= 22.18 native type stripping with TSX registerHooks and React SSR.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t184-i18n-foundation.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  I18N_NAMESPACES,
  compareLocaleText,
  formatLocaleDateTime,
  formatLocaleTime,
  getEffectiveUiLocale,
  getUiLocale,
  i18n,
  resolveEffectiveLocale,
  setUiLocale,
  subscribeUiLocale,
} from '../src/i18n/index.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import {
  UI_LOCALES,
  createDefaultWorkbenchSettings,
  mergeWorkbenchSettings,
  normalizeWorkbenchSettings,
  type WorkbenchSettings,
} from '../src/types/settings.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

function collectLeafKeysAndVars(node: unknown, prefix = ''): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!node || typeof node !== 'object' || Array.isArray(node)) return result;
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      const vars = [...value.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]).sort();
      result.set(fullKey, vars);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [nestedKey, nestedVars] of collectLeafKeysAndVars(value, fullKey)) {
        result.set(nestedKey, nestedVars);
      }
    }
  }
  return result;
}

test('1. Default Node locale resolves to zh-CN and resolveEffectiveLocale handles browser variants', () => {
  assert.equal(getUiLocale(), 'system');
  assert.equal(getEffectiveUiLocale(), 'zh-CN');
  assert.equal(resolveEffectiveLocale('system'), 'zh-CN');
  assert.equal(resolveEffectiveLocale('system', 'en-US'), 'en-US');
  assert.equal(resolveEffectiveLocale('system', 'en-GB'), 'en-US');
  assert.equal(resolveEffectiveLocale('system', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(resolveEffectiveLocale('system', 'zh-TW'), 'zh-CN');
  assert.equal(resolveEffectiveLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveEffectiveLocale('en-US', 'zh-CN'), 'en-US');
  assert.equal(i18n.language, 'zh-CN');
  assert.equal(i18n.t('common:save'), '保存');
});

test('2. setUiLocale switches i18n.t synchronously and GeneralSettingsSection renders English via SSR', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GeneralSettingsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/GeneralSettingsSection.tsx'),
  ]);

  let notifications = 0;
  const unsubscribe = subscribeUiLocale(() => {
    notifications += 1;
  });

  try {
    const zhHtml = renderToStaticMarkup(createElement(GeneralSettingsSection, { showDesktopWebLaunch: false }));
    assert.match(zhHtml, /data-testid="general-language-card"/);
    assert.match(zhHtml, /data-testid="locale-option-system"/);
    assert.match(zhHtml, /data-testid="locale-option-zh-CN"/);
    assert.match(zhHtml, /data-testid="locale-option-en-US"/);
    assert.match(zhHtml, /界面语言/);
    assert.match(zhHtml, /跟随系统/);

    const effective = setUiLocale('en-US');
    assert.equal(effective, 'en-US');
    assert.equal(notifications, 1);
    assert.equal(i18n.language, 'en-US');
    assert.equal(i18n.t('common:save'), 'Save');
    assert.equal(i18n.t('settings:general.language.title'), 'Interface Language');

    const enHtml = renderToStaticMarkup(createElement(GeneralSettingsSection, { showDesktopWebLaunch: false }));
    assert.match(enHtml, /Interface Language/);
    assert.match(enHtml, /Follow System/);
    assert.match(enHtml, /aria-checked="true"[^>]*data-testid="locale-option-en-US"/);
  } finally {
    unsubscribe();
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
  assert.equal(i18n.language, 'zh-CN');
  assert.equal(i18n.t('common:save'), '保存');
});

test('3. formatLocaleTime, formatLocaleDateTime, and compareLocaleText work in both zh-CN and en-US', () => {
  const sample = new Date('2026-12-17T09:05:00.000Z');
  try {
    setUiLocale('zh-CN');
    const zhTime = formatLocaleTime(sample, { timeZone: 'UTC' });
    const zhDateTime = formatLocaleDateTime(sample, { timeZone: 'UTC' });
    assert.ok(zhTime.includes('09:05'), `Expected 09:05 in zhTime, got: ${zhTime}`);
    assert.ok(zhDateTime.includes('2026') && zhDateTime.includes('09:05'), `Unexpected zhDateTime: ${zhDateTime}`);
    assert.equal(formatLocaleTime('invalid-date'), '');
    assert.equal(formatLocaleDateTime('invalid-date'), '');
    assert.equal(compareLocaleText('a', 'b') < 0, true);

    setUiLocale('en-US');
    const enTime = formatLocaleTime(sample, { timeZone: 'UTC' });
    const enDateTime = formatLocaleDateTime(sample, { timeZone: 'UTC' });
    assert.ok(enTime.length > 0);
    assert.ok(enDateTime.includes('2026'));
    assert.equal(compareLocaleText('alpha', 'beta') < 0, true);
  } finally {
    setUiLocale('system');
  }
});

test('4. WorkbenchSettings contract and daemonStorePhase5 sync locale safely', async () => {
  assert.deepEqual(UI_LOCALES, ['system', 'zh-CN', 'en-US']);
  const defaults = createDefaultWorkbenchSettings();
  assert.equal(defaults.locale, 'system');

  assert.equal(normalizeWorkbenchSettings({ locale: 'en-US' }).locale, 'en-US');
  assert.equal(normalizeWorkbenchSettings({ locale: 'zh-CN' }).locale, 'zh-CN');
  assert.equal(normalizeWorkbenchSettings({ locale: 'fr-FR' }).locale, 'system');
  assert.equal(normalizeWorkbenchSettings({}).locale, 'system');

  const mergedEn = mergeWorkbenchSettings(defaults, { locale: 'en-US' });
  assert.equal(mergedEn.locale, 'en-US');
  const preserved = mergeWorkbenchSettings(mergedEn, { defaultCwd: '/tmp/ws' });
  assert.equal(preserved.locale, 'en-US');

  let remoteSettings: WorkbenchSettings = { ...createDefaultWorkbenchSettings(), locale: 'en-US' };
  const store = createDaemonStore({
    createClient: () =>
      ({
        getSettings: async () => remoteSettings,
        updateSettings: async (patch: Record<string, unknown>) => {
          remoteSettings = mergeWorkbenchSettings(remoteSettings, patch);
          return remoteSettings;
        },
      }) as never,
    createEventSource: () => ({ addEventListener() {}, removeEventListener() {}, close() {} }) as never,
  });

  try {
    await store.hydrateSettings();
    assert.equal(store.getState().settings.locale, 'en-US');
    assert.equal(getEffectiveUiLocale(), 'en-US');

    await store.saveSettings({ locale: 'system' });
    assert.equal(store.getState().settings.locale, 'system');
    assert.equal(getUiLocale(), 'system');
    assert.equal(getEffectiveUiLocale(), 'zh-CN');
  } finally {
    store.disconnectSse();
    setUiLocale('system');
  }
});

test('5. All 10 namespaces exist in zh-CN and en-US with 100% key parity, placeholder parity, and clean budgets', () => {
  assert.equal(I18N_NAMESPACES.length, 10);
  for (const ns of I18N_NAMESPACES) {
    const zhPath = path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN', `${ns}.json`);
    const enPath = path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US', `${ns}.json`);
    assert.equal(fs.existsSync(zhPath), true, `Missing ${zhPath}`);
    assert.equal(fs.existsSync(enPath), true, `Missing ${enPath}`);
    const zhMap = collectLeafKeysAndVars(JSON.parse(fs.readFileSync(zhPath, 'utf8')));
    const enMap = collectLeafKeysAndVars(JSON.parse(fs.readFileSync(enPath, 'utf8')));
    assert.deepEqual([...zhMap.keys()].sort(), [...enMap.keys()].sort(), `Key mismatch in namespace ${ns}`);
    for (const [key, vars] of zhMap) {
      assert.deepEqual(enMap.get(key), vars, `Interpolation mismatch for ${ns}:${key}`);
    }
  }

  for (const rel of ['src/i18n/index.ts', 'src/i18n/formatters.ts', 'src/i18n/types.ts', 'src/main.tsx']) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    assert.equal(/[\u4e00-\u9fff]/.test(content), false, `${rel} must not contain hardcoded CJK`);
  }

  for (const rel of [
    'src/types/settings.ts',
    'src/store/daemonStorePhase5.ts',
    'src/features/settings/GeneralSettingsSection.tsx',
    'src/i18n/index.ts',
    'src/i18n/formatters.ts',
    'src/i18n/types.ts',
    'src/main.tsx',
  ]) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    assert.equal(/\/Users\//.test(content), false, `${rel} must not contain D7 home path`);
    const lines = content.trimEnd().split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
  }
});
