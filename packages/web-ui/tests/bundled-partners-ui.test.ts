/**
 * Purpose: Unit and source-contract tests for Track T14 bundled partners REST client, store actions, delete policy, and UI dialog helpers.
 * Context: Executes directly under Node >= 22.18 type stripping without DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/bundled-partners-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listBundledPartners, restoreBundledPartners } from '../src/api/bundledPartnersClient.ts';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { i18n } from '../src/i18n/index.ts';
import {
  canSubmitBundledRestore,
  getBundledRestoreHint,
  getInitialSelectedBundledIds,
  isCustomDeletablePartner,
  resolveBundledSelectionOnOverwriteToggle,
  resolveEligibleRestorePartnerIds,
} from '../src/features/partners/partnerEditorModel.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import type {
  BundledPartnerTemplateSummary,
  RegisteredPartnerRecord,
  RestoreBundledPartnersResult,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makePartner(partnerId: string, overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId === 'default' ? 'MBot' : partnerId,
    description: `${partnerId} description`,
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha-123',
    updatedAt: '2026-12-05T10:00:00.000Z',
    builtIn: false,
    readOnly: false,
    ...overrides,
  };
}

function makeSummary(
  id: string,
  installed: boolean,
  isProtected = false,
): BundledPartnerTemplateSummary {
  return {
    id,
    name: id === 'default' ? 'MBot' : id === 'track-dispatcher' ? '调度管家' : id,
    description: `${id} summary`,
    protected: isProtected,
    installed,
  };
}

test('listBundledPartners and restoreBundledPartners handle REST contracts and DaemonApiError envelopes', async () => {
  const summaries: BundledPartnerTemplateSummary[] = [
    makeSummary('default', true, true),
    makeSummary('mtcode-demo', false, false),
    makeSummary('lead-orchestrator', true, false),
    makeSummary('track-dispatcher', false, false),
  ];
  const calls: Array<{ url: string; method: string; body?: string }> = [];

  const fetched = await listBundledPartners({
    baseUrl: 'http://127.0.0.1:4310/',
    fetch: async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true, data: { items: summaries } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  assert.equal(calls[0]?.url, 'http://127.0.0.1:4310/api/partners/bundled');
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(fetched.length, 4);
  assert.equal(fetched[1]?.id, 'mtcode-demo');

  const restoreResult: RestoreBundledPartnersResult = {
    restoredIds: ['mtcode-demo', 'track-dispatcher'],
    skippedIds: ['default', 'lead-orchestrator'],
    bundledIds: ['default', 'mtcode-demo', 'lead-orchestrator', 'track-dispatcher'],
    partners: [
      makePartner('default', { builtIn: true }),
      makePartner('mtcode-demo'),
      makePartner('lead-orchestrator'),
      makePartner('track-dispatcher'),
    ],
  };

  const restored = await restoreBundledPartners(
    { partnerIds: ['mtcode-demo', 'track-dispatcher'], overwriteExisting: false },
    {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async (input, init) => {
        calls.push({ url: String(input), method: init?.method ?? 'GET', body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ ok: true, data: restoreResult }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );

  assert.equal(calls[1]?.url, 'http://127.0.0.1:4310/api/partners/restore-bundled');
  assert.equal(calls[1]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), {
    partnerIds: ['mtcode-demo', 'track-dispatcher'],
    overwriteExisting: false,
  });
  assert.deepEqual(restored.restoredIds, ['mtcode-demo', 'track-dispatcher']);

  await assert.rejects(
    () =>
      restoreBundledPartners(
        { partnerIds: ['unknown'] },
        {
          baseUrl: 'http://127.0.0.1:4310',
          fetch: async () =>
            new Response(JSON.stringify({ ok: false, error: { code: 'INVALID_PARTNER', message: 'unknown partner' } }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
      ),
    (err: unknown) => err instanceof DaemonApiError && err.status === 400 && err.code === 'INVALID_PARTNER',
  );

  await assert.rejects(
    () =>
      listBundledPartners({
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () => new Response('not-json', { status: 502 }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 502 && err.code === 'INVALID_RESPONSE',
  );
});

test('daemonStore.listBundledPartners and restoreBundledPartners update reactive store partners state', async () => {
  const summaries = [makeSummary('default', true, true), makeSummary('mtcode-demo', false, false)];
  const restorePayload: RestoreBundledPartnersResult = {
    restoredIds: ['mtcode-demo'],
    skippedIds: [],
    bundledIds: ['default', 'mtcode-demo'],
    partners: [makePartner('default', { builtIn: true }), makePartner('mtcode-demo')],
  };

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/api/partners/bundled')) {
        return new Response(JSON.stringify({ ok: true, data: { items: summaries } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/partners/restore-bundled')) {
        return new Response(JSON.stringify({ ok: true, data: restorePayload }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: url } }), { status: 404 });
    },
  });

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  const listed = await store.listBundledPartners();
  assert.equal(listed.length, 2);
  assert.equal(notifications, 0);

  const result = await store.restoreBundledPartners({ partnerIds: ['mtcode-demo'], overwriteExisting: false });
  assert.deepEqual(result.restoredIds, ['mtcode-demo']);
  assert.equal(notifications, 1);
  assert.deepEqual(
    store.getState().partners.map((p) => p.partnerId),
    ['default', 'mtcode-demo'],
  );
  unsubscribe();
});

test('isCustomDeletablePartner protects only default/MBot and allows deleting mtcode, lead-orchestrator, track-dispatcher, and custom partners', () => {
  assert.equal(isCustomDeletablePartner({ partnerId: 'default' }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'default-agy' }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'default-claude' }), false);
  assert.equal(isCustomDeletablePartner({ id: 'default', builtIn: false, readOnly: false }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'custom', builtIn: true }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'custom', readOnly: true }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'custom', useDefaultAgent: true }), false);
  assert.equal(isCustomDeletablePartner({ partnerId: 'mtcode-demo', builtIn: false, readOnly: false, guideOnly: true }), false);
  assert.equal(isCustomDeletablePartner({ id: 'mtcode-demo', builtIn: false, readOnly: false, manifest: { guideOnly: true } }), false);

  assert.equal(isCustomDeletablePartner({ partnerId: 'mtcode', builtIn: false, readOnly: false }), true);
  assert.equal(isCustomDeletablePartner({ partnerId: 'lead-orchestrator', builtIn: false, readOnly: false }), true);
  assert.equal(isCustomDeletablePartner({ partnerId: 'track-dispatcher', builtIn: false, readOnly: false }), true);
  assert.equal(isCustomDeletablePartner({ id: 'my-reviewer', builtIn: false, readOnly: false }), true);
});

test('bundled partner selection helpers default to missing-only and handle overwriteExisting mode cleanly', () => {
  const partialMissing: BundledPartnerTemplateSummary[] = [
    makeSummary('default', true, true),
    makeSummary('mtcode-demo', false, false),
    makeSummary('lead-orchestrator', true, false),
    makeSummary('track-dispatcher', false, false),
  ];

  assert.deepEqual(getInitialSelectedBundledIds(partialMissing), ['mtcode-demo', 'track-dispatcher']);
  assert.deepEqual(
    resolveEligibleRestorePartnerIds(partialMissing, ['default', 'mtcode-demo'], false),
    ['mtcode-demo'],
  );
  assert.equal(canSubmitBundledRestore(partialMissing, ['default'], false), false);
  assert.match(getBundledRestoreHint(partialMissing, ['default'], false) ?? '', /覆盖并重置/);
  assert.equal(canSubmitBundledRestore(partialMissing, ['default'], true), true);
  assert.equal(getBundledRestoreHint(partialMissing, ['default'], true), null);
  assert.equal(canSubmitBundledRestore(partialMissing, [], false), false);
  assert.match(getBundledRestoreHint(partialMissing, [], false) ?? '', /至少选择一位/);

  const allInstalled: BundledPartnerTemplateSummary[] = [
    makeSummary('default', true, true),
    makeSummary('mtcode-demo', true, false),
    makeSummary('lead-orchestrator', true, false),
    makeSummary('track-dispatcher', true, false),
  ];
  assert.deepEqual(getInitialSelectedBundledIds(allInstalled), []);
  const afterOverwriteOn = resolveBundledSelectionOnOverwriteToggle(allInstalled, [], true);
  assert.deepEqual(afterOverwriteOn, ['default', 'mtcode-demo', 'lead-orchestrator', 'track-dispatcher']);
  assert.equal(canSubmitBundledRestore(allInstalled, afterOverwriteOn, true), true);
  assert.equal(canSubmitBundledRestore(allInstalled, afterOverwriteOn, false), false);
});

test('PartnerRosterRail, PartnersView, RestoreBundledPartnersDialog, and owned source files satisfy UI contracts and <= 500L limit', () => {
  const railSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/PartnerRosterRail.tsx'), 'utf8');
  const viewSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/PartnersView.tsx'), 'utf8');
  const dialogSrc = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/features/partners/RestoreBundledPartnersDialog.tsx'),
    'utf8',
  );

  assert.equal(railSrc.includes('RotateCcw'), true);
  assert.equal(railSrc.includes("t('roster.restoreBundled')"), true);
  assert.equal(i18n.t('partners:roster.restoreBundled'), '恢复内置');
  assert.equal(railSrc.includes('restore-bundled-partners-btn'), true);

  assert.equal(viewSrc.includes('RestoreBundledPartnersDialog'), true);
  assert.equal(viewSrc.includes('onRestoreBundled'), true);
  assert.equal(viewSrc.includes('reloadDetail()'), true);

  assert.equal(dialogSrc.includes('listBundledPartners'), true);
  assert.equal(dialogSrc.includes('restoreBundledPartners'), true);
  assert.equal(dialogSrc.includes("t('bundled.installedBadge')"), true);
  assert.equal(i18n.t('partners:bundled.installedBadge'), '已安装');
  assert.equal(dialogSrc.includes("t('bundled.notInstalledBadge')"), true);
  assert.equal(i18n.t('partners:bundled.notInstalledBadge'), '未安装（可恢复）');
  assert.equal(dialogSrc.includes("t('bundled.protectedBadge')"), true);
  assert.equal(i18n.t('partners:bundled.protectedBadge'), '默认不可删');
  assert.equal(dialogSrc.includes("t('bundled.overwriteCheckboxLabel')"), true);
  assert.equal(i18n.t('partners:bundled.overwriteCheckboxLabel'), '覆盖并重置已存在的内置伙伴为出厂配置');
  assert.equal(dialogSrc.includes('showToast'), true);

  const ownedNonTestFiles = [
    'src/types/bundledPartners.ts',
    'src/types/index.ts',
    'src/api/bundledPartnersClient.ts',
    'src/store/daemonStorePartnerActions.ts',
    'src/store/daemonStore.ts',
    'src/features/partners/RestoreBundledPartnersDialog.tsx',
    'src/features/partners/PartnerRosterRail.tsx',
    'src/features/partners/PartnersView.tsx',
    'src/features/partners/partnerEditorModel.ts',
    'src/features/partners/partners.css',
  ];

  for (const rel of ownedNonTestFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} has ${lineCount} lines (> 500)`);
  }
});
