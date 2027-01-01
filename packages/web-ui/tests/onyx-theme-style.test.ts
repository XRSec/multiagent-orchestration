/**
 * Purpose: Unit, CSS token, i18n parity, and React SSR tests for the optional AGY Onyx theme style preset.
 * Context: Verifies tokens-onyx.css, tokens.css (--card-edge & @import), store/themeStyle.ts, App.tsx sync, and ThemeStyleSettingsCard.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/onyx-theme-style.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { i18n } from '../src/i18n/index.ts';
import {
  THEME_STYLE_STORAGE_KEY,
  applyDocumentThemeStyle,
  getThemeStyle,
  normalizeThemeStyle,
  setThemeStyle,
  subscribeThemeStyle,
} from '../src/store/themeStyle.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function createFakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

function installMockGlobals(storage: Storage | null, dataset: Record<string, string> | null): () => void {
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  if (storage) {
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  } else {
    delete (globalThis as Record<string, unknown>).localStorage;
  }
  if (dataset) {
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: { dataset } },
      configurable: true,
      writable: true,
    });
  } else {
    delete (globalThis as Record<string, unknown>).document;
  }
  return () => {
    if (prevStorageDesc) Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevDocDesc) Object.defineProperty(globalThis, 'document', prevDocDesc);
    else delete (globalThis as Record<string, unknown>).document;
  };
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...flattenKeys(v as Record<string, unknown>, key));
    else out.push(key);
  }
  return out.sort();
}

test('themeStyle store defaults to cindy, normalizes inputs, persists to mbot.themeStyle, and syncs document dataset', () => {
  assert.equal(THEME_STYLE_STORAGE_KEY, 'mbot.themeStyle');
  assert.equal(normalizeThemeStyle(undefined), 'cindy');
  assert.equal(normalizeThemeStyle('unknown'), 'cindy');
  assert.equal(normalizeThemeStyle('onyx'), 'onyx');

  const cleanupNoGlobals = installMockGlobals(null, null);
  try {
    assert.equal(getThemeStyle(), 'cindy');
    assert.equal(applyDocumentThemeStyle(), 'cindy');
    assert.equal(setThemeStyle('onyx'), 'onyx');
    assert.equal(getThemeStyle(), 'onyx');
    assert.equal(setThemeStyle('cindy'), 'cindy');
    assert.equal(getThemeStyle(), 'cindy');
  } finally {
    cleanupNoGlobals();
  }

  const fakeStorage = createFakeStorage();
  const fakeDataset: Record<string, string> = {};
  const cleanupMocks = installMockGlobals(fakeStorage, fakeDataset);
  const events: string[] = [];
  const unsubscribe = subscribeThemeStyle(() => { events.push(getThemeStyle()); });
  try {
    assert.equal(getThemeStyle(), 'cindy');
    assert.equal(applyDocumentThemeStyle(), 'cindy');
    assert.equal(fakeDataset.themeStyle, 'cindy');

    assert.equal(setThemeStyle('onyx'), 'onyx');
    assert.equal(fakeStorage.getItem('mbot.themeStyle'), 'onyx');
    assert.equal(fakeDataset.themeStyle, 'onyx');
    assert.equal(getThemeStyle(), 'onyx');

    fakeStorage.setItem('mbot.themeStyle', 'invalid-preset');
    assert.equal(getThemeStyle(), 'cindy');

    assert.equal(setThemeStyle('cindy'), 'cindy');
    assert.equal(fakeStorage.getItem('mbot.themeStyle'), 'cindy');
    assert.equal(fakeDataset.themeStyle, 'cindy');
    assert.deepEqual(events, ['onyx', 'cindy']);

    unsubscribe();
    setThemeStyle('onyx');
    assert.deepEqual(events, ['onyx', 'cindy']);
  } finally {
    setThemeStyle('cindy');
    unsubscribe();
    cleanupMocks();
  }
});

test('tokens.css imports tokens-onyx.css and defines Cindy --card-edge while tokens-onyx.css matches Onyx Light & Dark specs', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const onyxCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens-onyx.css'), 'utf8');

  const importIdx = tokensCss.indexOf("@import './tokens-onyx.css';");
  const rootIdx = tokensCss.indexOf(':root,');
  assert.ok(importIdx >= 0, 'tokens.css must import ./tokens-onyx.css');
  assert.ok(importIdx < rootIdx, '@import must precede :root rules in tokens.css');

  const lightMatch = tokensCss.match(/\[data-theme='light'\]\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  const darkMatch = tokensCss.match(/\[data-theme='dark'\]\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(lightMatch, /--card-edge:\s*rgba\(0,\s*0,\s*0,\s*0\.08\)/);
  assert.match(darkMatch, /--card-edge:\s*rgba\(255,\s*255,\s*255,\s*0\.09\)/);

  const onyxLightBlock = onyxCss.match(/:root\[data-theme-style='onyx'\],\s*\[data-theme='light'\]\[data-theme-style='onyx'\]\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  const onyxDarkBlock = onyxCss.match(/\[data-theme='dark'\]\[data-theme-style='onyx'\]\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(onyxLightBlock.length > 0, 'Missing Onyx light block');
  assert.ok(onyxDarkBlock.length > 0, 'Missing Onyx dark block');

  const requiredLightTokens = [
    '--bg-app: #fafafa;',
    '--bg-sidebar: #f3f3f3;',
    '--bg-surface: #ffffff;',
    '--bg-elevated: #ffffff;',
    '--bg-chip: rgb(10 10 12 / 0.045);',
    '--bg-hover: rgb(10 10 12 / 0.05);',
    '--bg-active: rgb(10 10 12 / 0.08);',
    '--text-primary: #0a0a0c;',
    '--text-secondary: #52525b;',
    '--text-tertiary: #71717a;',
    '--text-placeholder: rgb(10 10 12 / 0.34);',
    '--border-subtle: rgb(10 10 12 / 0.06);',
    '--border-strong: rgb(10 10 12 / 0.12);',
    '--card-edge: rgb(10 10 12 / 0.08);',
    '--sidebar-item-active-bg: #eaecef;',
    '--sidebar-search-bg: #ffffff;',
    '--code-bg: #f8f9fb;',
    '--code-header-bg: #f1f3f6;',
    '--code-border: rgb(10 10 12 / 0.07);',
    '--focus-ring: #2f75c3;',
    '--focus-ring-soft: rgb(47 117 195 / 0.42);',
    '--accent-cta-bg: #0a0a0c;',
    '--accent-cta-hover: #27272a;',
    '--accent-cta-fg: #ffffff;',
    '--segmented-selected-bg: #ffffff;',
    '--segmented-selected-border: rgb(10 10 12 / 0.08);',
  ];
  for (const token of requiredLightTokens) {
    assert.ok(onyxLightBlock.includes(token), `Onyx light block missing token: ${token}`);
  }

  const requiredDarkTokens = [
    '--bg-app: #070708;',
    '--bg-sidebar: #121216;',
    '--bg-surface: #070708;',
    '--bg-elevated: #131317;',
    '--bg-chip: rgb(255 255 255 / 0.06);',
    '--bg-hover: rgb(255 255 255 / 0.06);',
    '--bg-active: rgb(255 255 255 / 0.10);',
    '--text-primary: rgba(255, 255, 255, 0.92);',
    '--text-secondary: #a8a9b2;',
    '--text-tertiary: #87888f;',
    '--text-placeholder: rgb(255 255 255 / 0.34);',
    '--border-subtle: rgb(255 255 255 / 0.06);',
    '--border-strong: rgb(255 255 255 / 0.13);',
    '--card-edge: rgb(255 255 255 / 0.08);',
    '--sidebar-nav-text: #d4d4dc;',
    '--sidebar-list-muted: #71727a;',
    '--sidebar-item-active-bg: #1e1e24;',
    '--sidebar-search-bg: #17171c;',
    '--code-bg: #111115;',
    '--code-header-bg: #17171c;',
    '--code-border: rgb(255 255 255 / 0.08);',
    '--focus-ring: #2f71e3;',
    '--focus-ring-soft: rgb(47 113 227 / 0.45);',
    '--accent-cta-bg: #ffffff;',
    '--accent-cta-hover: #e4e4e7;',
    '--accent-cta-fg: #070708;',
    '--segmented-selected-bg: #23232a;',
    '--segmented-selected-border: rgb(255 255 255 / 0.11);',
  ];
  for (const token of requiredDarkTokens) {
    assert.ok(onyxDarkBlock.includes(token), `Onyx dark block missing token: ${token}`);
  }
});

test('App.tsx syncs applyDocumentThemeStyle in useDaemonShellLifecycle and GeneralSettingsSection mounts ThemeStyleSettingsCard', () => {
  const appSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  const lifecycleBlock = appSource.match(/function useDaemonShellLifecycle[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(appSource, /from '\.\/store\/themeStyle\.ts'/);
  assert.match(lifecycleBlock, /useThemeStyle\(\)/);
  assert.match(lifecycleBlock, /applyDocumentThemeStyle\(/);

  const generalSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/GeneralSettingsSection.tsx'), 'utf8');
  assert.match(generalSource, /from '\.\/ThemeStyleSettingsCard\.tsx'/);
  assert.match(generalSource, /<ThemeStyleSettingsCard\s*\/>/);
});

test('ThemeStyleSettingsCard SSR renders localized Theme Style and Color Mode pills with existing classes and i18n parity', async () => {
  const zhSettings = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/settings.json'), 'utf8'));
  const enSettings = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US/settings.json'), 'utf8'));
  assert.deepEqual(flattenKeys(zhSettings.general.appearance), flattenKeys(enSettings.general.appearance));

  ensureTsxHooks();
  const { ThemeStyleSettingsCard } = await import('../src/features/settings/ThemeStyleSettingsCard.tsx');
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('en-US');
    const enHtml = renderToStaticMarkup(React.createElement(ThemeStyleSettingsCard));
    assert.match(enHtml, /class="mbot-settings-card"/);
    assert.match(enHtml, /class="mbot-settings-card__title"/);
    assert.match(enHtml, /class="mbot-settings-card__desc"/);
    assert.match(enHtml, /class="mbot-compact-choice"/);
    assert.match(enHtml, /class="mbot-option-bar"/);
    assert.match(enHtml, /class="mbot-option-pill mbot-option-pill--active"/);
    assert.match(enHtml, /Cindy Warm Ivory/);
    assert.match(enHtml, /AGY Onyx/);
    assert.match(enHtml, />Light</);
    assert.match(enHtml, />Dark</);

    await i18n.changeLanguage('zh-CN');
    const zhHtml = renderToStaticMarkup(React.createElement(ThemeStyleSettingsCard));
    assert.match(zhHtml, /外观与主题风格/);
    assert.match(zhHtml, /Cindy 暖象牙/);
    assert.match(zhHtml, /AGY Onyx/);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});
