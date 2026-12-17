/**
 * Purpose: Unit tests for Track T184 UiLocale wire contracts and WorkbenchSettingsStore persistence.
 * Context: Verifies UI_LOCALES, UiLocaleSchema, WorkbenchSettingsSchema, legacy fallback, atomic updates, and invalid locale rejection.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t184-locale-settings.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:test, zod, and ../src/contracts.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ZodError } from 'zod';
import {
  UI_LOCALES,
  UiLocaleSchema,
  UpdateWorkbenchSettingsInputSchema,
  WorkbenchSettingsSchema,
  type UiLocale,
} from '../src/contracts.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const tempDirs: string[] = [];

function createSandbox(): { root: string; stateDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't184-locale-'));
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  tempDirs.push(root);
  return { root, stateDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T184 UiLocale contracts & WorkbenchSettingsStore persistence', () => {
  it('exports frozen UI_LOCALES and validates WorkbenchSettings / UpdateWorkbenchSettingsInput schemas', () => {
    assert.deepEqual(UI_LOCALES, ['system', 'zh-CN', 'en-US']);
    for (const locale of UI_LOCALES) {
      assert.equal(UiLocaleSchema.parse(locale), locale);
      assert.equal(UpdateWorkbenchSettingsInputSchema.parse({ locale }).locale, locale);
    }
    assert.equal(UpdateWorkbenchSettingsInputSchema.parse({}).locale, undefined);
    assert.throws(() => UiLocaleSchema.parse('fr-FR'), ZodError);
    assert.throws(() => UpdateWorkbenchSettingsInputSchema.parse({ locale: 'ja-JP' }), ZodError);

    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const parsed = WorkbenchSettingsSchema.parse(store.getSettings());
    assert.equal(parsed.locale, 'system');
  });

  it('defaults fresh store locale to system and migrates legacy settings.json without locale', () => {
    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    assert.equal(store.getSettings().locale, 'system');

    fs.writeFileSync(
      path.join(sb.stateDir, 'settings.json'),
      JSON.stringify({
        defaultCwd: sb.root,
        permissionPolicy: 'ask',
        defaultHarness: 'agy',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const legacy = store.getSettings();
    assert.equal(legacy.locale, 'system');
    assert.equal(WorkbenchSettingsSchema.parse(legacy).locale, 'system');
  });

  it('persists locale updates atomically, preserves across unrelated updates, and rejects invalid locales', () => {
    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });

    const updatedEn = store.updateSettings({ locale: 'en-US' });
    assert.equal(updatedEn.locale, 'en-US');

    const rawOnDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8')) as { locale?: unknown };
    assert.equal(rawOnDisk.locale, 'en-US');

    const reloaded = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    assert.equal(reloaded.getSettings().locale, 'en-US');

    const preserved = reloaded.updateSettings({ defaultHarness: 'claude-code' });
    assert.equal(preserved.locale, 'en-US');

    const updatedZh = reloaded.updateSettings({ locale: 'zh-CN' });
    assert.equal(updatedZh.locale, 'zh-CN');

    const resetSystem = reloaded.updateSettings({ locale: 'system' });
    assert.equal(resetSystem.locale, 'system');

    assert.throws(
      () => reloaded.updateSettings({ locale: 'es-ES' as UiLocale }),
      ZodError,
    );
    assert.equal(reloaded.getSettings().locale, 'system');
  });
});
