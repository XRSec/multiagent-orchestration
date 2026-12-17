/**
 * Purpose: Unit tests for searchable/filterable SlotModelPickerPopover, [1m] slot toggles, and fullscreen SettingsView layout invariants.
 * Context: Runs directly under Node >= 22.18 type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, ../src/features/settings/slotModelPickerModel.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyAllSlots1mPatch,
  applySlot1mSuffix,
  areAllPopulatedSlots1m,
  buildSlotFilterTabs,
  clampActiveModelIndex,
  classifySlotModelFamily,
  filterSlotPickerModels,
  hasAnyPopulatedSlot1m,
  hasSlot1mSuffix,
  isSlotModelSelected,
  stripSlot1mSuffix,
} from '../src/features/settings/slotModelPickerModel.ts';
import type { ClaudeProviderModelEntry } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_MODELS: readonly ClaudeProviderModelEntry[] = [
  { id: 'auto/gemini-4-hydrogen[1m]', displayName: 'Gemini 4 Hydrogen', enabled: true, source: 'discovered' },
  { id: 'agy/gemini-4-neon', displayName: 'Gemini 4 Neon', enabled: true, source: 'discovered' },
  { id: 'agy/claude-opus-5-5', displayName: 'Claude Opus 5.5', enabled: true, source: 'discovered' },
  { id: 'agy/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', enabled: false, source: 'discovered' },
  { id: 'colab/Qwen/Qwen2.5-Coder-7B', displayName: 'Qwen 2.5 Coder', enabled: true, source: 'manual' },
];

test('slotModelPickerModel classifies families, filters models, and toggles [1m] context suffixes', () => {
  assert.equal(classifySlotModelFamily(SAMPLE_MODELS[0]!), 'gemini');
  assert.equal(classifySlotModelFamily(SAMPLE_MODELS[2]!), 'claude');
  assert.equal(classifySlotModelFamily(SAMPLE_MODELS[4]!), 'other');

  const tabs = buildSlotFilterTabs(SAMPLE_MODELS);
  assert.deepEqual(
    tabs.map((t) => [t.id, t.count]),
    [['all', 5], ['enabled', 4], ['gemini', 2], ['claude', 2], ['other', 1]],
  );

  assert.equal(filterSlotPickerModels(SAMPLE_MODELS, '', 'enabled').length, 4);
  assert.deepEqual(filterSlotPickerModels(SAMPLE_MODELS, 'hydrogen 1m', 'gemini').map((m) => m.id), ['auto/gemini-4-hydrogen[1m]']);
  assert.equal(clampActiveModelIndex(-1, 3), 0);
  assert.equal(clampActiveModelIndex(5, 3), 2);
  assert.equal(clampActiveModelIndex(0, 0), -1);

  assert.equal(stripSlot1mSuffix('agy/gemini-4-neon[1m]'), 'agy/gemini-4-neon');
  assert.equal(hasSlot1mSuffix('agy/gemini-4-neon[1m]'), true);
  assert.equal(applySlot1mSuffix('agy/gemini-4-neon', true), 'agy/gemini-4-neon[1m]');
  assert.equal(applySlot1mSuffix('agy/gemini-4-neon[1m]', false), 'agy/gemini-4-neon');
  assert.equal(isSlotModelSelected('agy/gemini-4-neon', 'agy/gemini-4-neon[1m]'), true);

  const initialSlots = {
    sonnetModel: 'agy/gemini-4-neon',
    opusModel: 'agy/gemini-4-carbon[1m]',
    fableModel: 'auto/gemini-4-hydrogen',
    haikuModel: '',
    subagentModel: 'auto/gemini-4-hydrogen',
    defaultModel: 'auto/gemini-4-hydrogen',
  };
  assert.equal(areAllPopulatedSlots1m(initialSlots), false);
  assert.equal(hasAnyPopulatedSlot1m(initialSlots), true);
  const enabledAll = applyAllSlots1mPatch(initialSlots, true);
  assert.equal(areAllPopulatedSlots1m(enabledAll), true);
  assert.equal(enabledAll.haikuModel, '');
  const disabledAll = applyAllSlots1mPatch(enabledAll, false);
  assert.equal(hasAnyPopulatedSlot1m(disabledAll), false);
});

test('Fullscreen SettingsView overlay, top 返回对话 header, 1M toggles, and SlotModelPickerPopover adhere to <= 500 line budget', () => {
  const appSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/SettingsView.tsx'), 'utf8');
  const formSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/CustomProviderConfigForm.tsx'), 'utf8');

  const settingsZh = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/settings.json'), 'utf8');
  const providersZh = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/providers.json'), 'utf8');

  assert.match(appSrc, /mbot-settings-overlay/);
  assert.match(appSrc, /\.mbot-slot-picker-popover/);
  assert.match(settingsSrc, /mbot-settings-topbar/);
  assert.match(settingsSrc, /view\.topBar\.backToChat/);
  assert.match(settingsZh, /返回对话/);
  assert.match(formSrc, /<SlotModelPickerPopover\b/);
  assert.match(formSrc, /claude\.slots\.enable1mLabel/);
  assert.match(providersZh, /启用 1M/);

  const checkedFiles = [
    'src/App.tsx',
    'src/features/settings/SettingsView.tsx',
    'src/features/settings/settings.css',
    'src/features/settings/CustomProviderConfigForm.tsx',
    'src/features/settings/SlotModelPickerPopover.tsx',
    'src/features/settings/slotModelPickerModel.ts',
    'src/features/settings/slotModelPicker.css',
  ];
  for (const rel of checkedFiles) {
    const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
  }
});
