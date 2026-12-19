/**
 * Purpose: Phase 5 unit and integration tests for SettingsView API/store state, Partner CRUD, sidebar shortcuts, and home cwd defaults.
 * Context: Executes directly under Node >= 22.18 type stripping with zero DOM dependencies and zero hardcoded host paths.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createDaemonClient, type DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  clonePartnerDraft,
  createBlankPartnerDraft,
  createMcpDraftRow,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  validatePartnerDraft,
} from '../src/features/partners/partnerEditorModel.ts';
import {
  buildSelectableHeroPartners,
  normalizePartnerId,
  reconcileSelectedPartnerIds,
  resolveDefaultPartnerIds,
  resolveHeroLaunchSummary,
  resolveHeroSubmissionSpec,
  resolveInitialWorkspaceCwd,
} from '../src/features/home/homeModel.ts';
import {
  getPartnerDisplayName,
  getPartnerRosterStatus,
} from '../src/features/sidebar/sidebarSelectors.ts';
import { toScopeKey } from '../src/types/index.ts';
import {
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
} from '../src/features/sidebar/sidebarShortcutsModel.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  normalizeWorkbenchSettings,
  mergeWorkbenchSettings,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
}

function withIsolatedStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function samplePartnerDetail(id = 'arch-reviewer'): PartnerDetailRecord {
  return {
    id,
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    sourceDir: `partners/${id}`,
    defaultHarness: 'agy',
    runtimeEpochSha256: 'deadbeef1234567890',
    manifest: {
      id,
      name: '架构评审官',
      description: '专注 DAG 边界与契约审查',
      modelTier: 'pro',
      harnessModels: { agy: 'gemini-2.5-pro', 'claude-code': 'claude-sonnet-4-5' },
      nativeTools: ['read_file', 'grep_search'],
      skills: ['deep-research'],
      mcpServers: ['docs-http', 'fs-stdio'],
      tags: ['architecture'],
    },
    soulMarkdown: '# Role\nReview contracts strictly.',
    mcpConfig: {
      servers: {
        'docs-http': { type: 'http', url: 'http://127.0.0.1:8787/mcp', warmup: true },
        'fs-stdio': { type: 'stdio', command: 'npx', args: ['-y', 'mcp-fs', '.'], cwd: '/workspace/mbot' },
      },
    },
    mountedSkills: [{ name: 'deep-research', relativePath: 'skills/deep-research/SKILL.md' }],
  };
}

test('createDaemonClient sends GET/PUT /api/settings and Partner detail/CRUD requests cleanly', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seen.push(`${req.method} ${url.pathname}`);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            defaultCwd: '/workspace/mbot',
            permissionPolicy: 'ask',
            defaultHarness: 'agy',
            sidebarShortcuts: { partners: false, importSession: false, routines: false },
            updatedAt: '2026-12-02T15:00:00Z',
          },
        }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        const patch = JSON.parse(bodyText) as Record<string, unknown>;
        res.end(JSON.stringify({
          ok: true,
          data: {
            defaultCwd: patch.defaultCwd ?? '/workspace/mbot',
            permissionPolicy: patch.permissionPolicy ?? 'auto-allow',
            defaultHarness: patch.defaultHarness ?? 'claude-code',
            sidebarShortcuts: { partners: true, importSession: false, routines: true },
            updatedAt: '2026-12-02T15:05:00Z',
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/partners/arch-reviewer/detail') {
        res.end(JSON.stringify({ ok: true, data: samplePartnerDetail('arch-reviewer') }));
        return;
      }
      if ((req.method === 'POST' && url.pathname === '/api/partners') || (req.method === 'PUT' && url.pathname === '/api/partners/arch-reviewer')) {
        const payload = JSON.parse(bodyText) as { name: string };
        const detail = samplePartnerDetail('arch-reviewer');
        res.end(JSON.stringify({ ok: true, data: { ...detail, manifest: { ...detail.manifest, name: payload.name } } }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/partners/arch-reviewer') {
        res.end(JSON.stringify({ ok: true, data: { deletedId: 'arch-reviewer' } }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = createDaemonClient(`http://127.0.0.1:${port}`);
    const initial = await client.getSettings();
    assert.equal(initial.defaultCwd, '/workspace/mbot');
    assert.deepEqual(initial.sidebarShortcuts, { partners: false, importSession: false, routines: false });

    const updated = await client.updateSettings({
      permissionPolicy: 'auto-allow',
      defaultHarness: 'claude-code',
      sidebarShortcuts: { partners: true, routines: true },
    });
    assert.equal(updated.permissionPolicy, 'auto-allow');
    assert.equal(updated.sidebarShortcuts.partners, true);

    const detail = await client.getPartnerDetail('arch-reviewer');
    assert.equal(detail.soulMarkdown.includes('Review contracts'), true);

    const created = await client.createPartner({
      id: 'arch-reviewer',
      name: '新建评审官',
      description: 'Desc',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      soulMarkdown: '# Soul',
    });
    assert.equal(created.manifest.name, '新建评审官');

    const edited = await client.updatePartner('arch-reviewer', {
      name: '更新评审官',
      description: 'Desc',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      soulMarkdown: '# Updated',
    });
    assert.equal(edited.manifest.name, '更新评审官');

    const deleted = await client.deletePartner('arch-reviewer');
    assert.equal(deleted.deletedId, 'arch-reviewer');

    assert.deepEqual(seen, [
      'GET /api/settings',
      'PUT /api/settings',
      'GET /api/partners/arch-reviewer/detail',
      'POST /api/partners',
      'PUT /api/partners/arch-reviewer',
      'DELETE /api/partners/arch-reviewer',
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('daemonStore Phase 5 actions manage settings tabs, persist settings, and execute Partner CRUD with legacy fallback', async () => {
  await withIsolatedStorage(async () => {
    const partners: RegisteredPartnerRecord[] = [
      {
        partnerId: 'default-agy',
        name: 'AGY Default',
        description: 'Built-in',
        defaultHarness: 'agy',
        modelTier: 'inherit',
        allowedTools: ['read_file'],
        skills: [],
        mcpServers: [],
        runtimeEpochSha256: 'sha-builtin',
        updatedAt: '2026-12-02T12:00:00Z',
        useDefaultAgent: true,
      },
    ];
    const unimpl = async () => { throw new Error('unexpected'); };
    const stubClient: DaemonApiClient = {
      baseUrl: 'http://127.0.0.1:4310',
      buildEventsUrl: () => 'http://127.0.0.1:4310/api/events',
      getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length }),
      listPartners: async () => [...partners],
      reloadPartners: async () => [...partners],
      setPartnerDefaultHarness: unimpl,
      listConversations: async () => [],
      createConversation: unimpl,
      getConversation: unimpl,
      listThreads: async () => [],
      createThread: unimpl,
      listMessages: async () => [],
      postMessage: unimpl,
      steerSession: unimpl,
      abortSession: unimpl,
      listPendingPermissions: async () => [],
      respondPermission: unimpl,
      createTaskHandoff: unimpl,
      listTaskHandoffs: async () => [],
      listRoutines: async () => [],
      createRoutine: unimpl,
      updateRoutine: unimpl,
      deleteRoutine: unimpl,
      triggerRoutineNow: unimpl,
      scanImports: async () => [],
      executeImport: unimpl,
      createPartner: async (input) => {
        const detail = samplePartnerDetail(input.id ?? 'custom-p');
        partners.push({
          partnerId: detail.id,
          name: input.name,
          description: input.description,
          defaultHarness: input.defaultHarness ?? 'agy',
          modelTier: input.modelTier,
          allowedTools: [...input.nativeTools],
          skills: [],
          mcpServers: [],
          runtimeEpochSha256: detail.runtimeEpochSha256,
          updatedAt: '2026-12-02T15:10:00Z',
        });
        return { ...detail, soulMarkdown: input.soulMarkdown, manifest: { ...detail.manifest, name: input.name } };
      },
      deletePartner: async (deletedId) => {
        const idx = partners.findIndex((p) => p.partnerId === deletedId);
        if (idx >= 0) partners.splice(idx, 1);
        return { deletedId };
      },
    };

    const store = createDaemonStore({ createClient: () => stubClient, createEventSource: (u) => new NoopEventSource(u) });
    await store.bootstrap();
    assert.equal(store.getState().settings.permissionPolicy, 'ask');
    assert.equal(store.getState().settings.sidebarShortcuts.partners, false);

    store.openSettings('partners');
    assert.equal(store.getState().activeNav, 'settings');
    assert.equal(store.getState().activeSettingsTab, 'partners');
    store.closeSettings();
    assert.equal(store.getState().activeNav, 'chat');

    await store.saveSettings({ defaultCwd: '~/workspace/mbot', sidebarShortcuts: { routines: true } });
    assert.equal(store.getState().settings.defaultCwd, '~/workspace/mbot');
    assert.equal(store.getState().settings.sidebarShortcuts.routines, true);
    assert.equal(store.getState().settings.sidebarShortcuts.partners, false);
    assert.equal(store.getState().settings.defaultTaskPermissionMode, 'default');
    assert.equal(store.getState().settings.defaultPartnerPermissionMode, 'default');

    await store.saveSettings({
      defaultTaskPermissionMode: 'accept-edits',
      defaultPartnerPermissionMode: 'auto',
    });
    assert.equal(store.getState().settings.defaultTaskPermissionMode, 'accept-edits');
    assert.equal(store.getState().settings.defaultPartnerPermissionMode, 'auto');

    const builtInFallback = await store.fetchPartnerDetail('default-agy');
    assert.equal(builtInFallback?.builtIn, true);
    assert.equal(builtInFallback?.readOnly, false);

    const saved = await store.savePartner('create', {
      id: 'custom-p',
      name: '自定义专家',
      description: 'Specialist',
      modelTier: 'flash',
      nativeTools: ['read_file', 'edit_file'],
      soulMarkdown: '# Custom Soul',
    });
    assert.equal(saved.id, 'custom-p');
    assert.equal(store.getState().partners.some((p) => p.partnerId === 'custom-p'), true);
    assert.equal(store.getState().partnerSoulCache['custom-p'], '# Custom Soul');

    await store.removePartner('custom-p');
    assert.equal(store.getState().partners.some((p) => p.partnerId === 'custom-p'), false);
    store.disconnectSse();
  });
});

test('sidebar shortcuts visibility, settings health alert dot, partnerEditorModel, and home defaultCwd helpers', () => {
  assert.deepEqual(resolveVisibleSidebarShortcuts(), []);
  assert.deepEqual(resolveVisibleSidebarShortcuts({ partners: true, importSession: false, routines: true }), [
    'partners',
    'routines',
  ]);

  const healthyAlert = resolveSidebarSettingsAlert('connected', {
    ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: 5, partnerCount: 2,
  });
  assert.equal(healthyAlert.hasAlert, false);

  const offlineAlert = resolveSidebarSettingsAlert('offline', null);
  assert.equal(offlineAlert.hasAlert, true);
  assert.equal(offlineAlert.tone, 'danger');

  const degradedBrokerAlert = resolveSidebarSettingsAlert('connected', {
    ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 2, partnerCount: 1, brokerHealthy: false, brokerStatus: 'degraded',
  });
  assert.equal(degradedBrokerAlert.hasAlert, true);
  assert.equal(degradedBrokerAlert.tone, 'warn');

  const detail = samplePartnerDetail('arch-reviewer');
  const draft = detailToPartnerDraft(detail);
  assert.equal(draft.mcpRows.length, 2);
  assert.equal(validatePartnerDraft(draft, 'edit'), null);

  const cloned = clonePartnerDraft(detail);
  assert.equal(cloned.id, 'arch-reviewer-custom');
  assert.equal(validatePartnerDraft({ ...createBlankPartnerDraft(), name: '' }, 'create') !== null, true);

  const badMcpDraft = {
    ...cloned,
    mcpRows: [{ ...createMcpDraftRow('http'), name: 'broken-http', url: '' }],
  };
  assert.equal(validatePartnerDraft(badMcpDraft, 'create')?.includes('HTTP URL'), true);

  const upsert = draftToUpsertPartnerInput(draft, 'edit');
  assert.deepEqual(Object.keys(upsert.mcpConfig?.servers ?? {}), ['docs-http', 'fs-stdio']);
  assert.equal(upsert.harnessModels?.['claude-code'], 'claude-sonnet-4-5');

  assert.equal(resolveInitialWorkspaceCwd([], null, '~/workspace/preferred'), '~/workspace/preferred');
  const samplePartners: RegisteredPartnerRecord[] = [
    {
      partnerId: 'default-agy', name: 'AGY', description: '', defaultHarness: 'agy', modelTier: 'inherit',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '1', updatedAt: '',
    },
    {
      partnerId: 'claude-lead', name: 'Claude', description: '', defaultHarness: 'claude-code', modelTier: 'pro',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '2', updatedAt: '',
    },
  ];
  assert.deepEqual(resolveDefaultPartnerIds(samplePartners), ['default']);

  const unifiedPartners: RegisteredPartnerRecord[] = [
    {
      partnerId: 'default', name: 'MBot', description: '', defaultHarness: 'agy', modelTier: 'inherit',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '0', updatedAt: '', builtIn: true, readOnly: false,
    },
    ...samplePartners.filter((p) => p.partnerId !== 'default-agy'),
  ];
  assert.deepEqual(resolveDefaultPartnerIds(unifiedPartners), ['default']);
  assert.deepEqual(reconcileSelectedPartnerIds(['default-agy', 'claude-lead'], unifiedPartners), ['default', 'claude-lead']);
  assert.equal(normalizePartnerId('default-agy'), 'default');
  assert.equal(normalizePartnerId('default-claude'), 'default');

  const selectable = buildSelectableHeroPartners([
    {
      partnerId: 'default-agy', name: 'Antigravity 原生主代理', description: '', defaultHarness: 'agy', modelTier: 'inherit',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '0', updatedAt: '', useDefaultAgent: true,
    },
    {
      partnerId: 'default-claude', name: 'Claude Code 主代理', description: '', defaultHarness: 'claude-code', modelTier: 'inherit',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '1', updatedAt: '', useDefaultAgent: true,
    },
    ...samplePartners.filter((p) => p.partnerId !== 'default-agy'),
  ]);
  assert.deepEqual(selectable.map((p) => p.partnerId), ['default', 'claude-lead']);
  assert.equal(selectable[0]?.name, 'MBot');

  const syncedSpec = resolveHeroSubmissionSpec({
    engineOverride: 'claude-code',
    selectedPartnerIds: ['default-agy'],
    partners: selectable,
    defaultHarness: 'agy',
    modelOverride: 'claude-sonnet-4-5',
    effortLevel: 'high',
    ultracode: true,
  });
  assert.equal(syncedSpec.activeEngine, 'claude-code');
  assert.deepEqual(syncedSpec.members, [{ partnerId: 'default', harness: 'claude-code', role: 'lead' }]);
  assert.equal(syncedSpec.modelOverride, 'claude-sonnet-4-5');
  assert.equal(syncedSpec.ultracode, true);

  assert.equal(resolveHeroLaunchSummary(unifiedPartners[0], 'claude-code').agentBadge, 'MBot');
  assert.equal(getPartnerDisplayName('default-agy', unifiedPartners), 'MBot');
  assert.equal(getPartnerDisplayName('default-claude', unifiedPartners), 'MBot');
  assert.equal(
    getPartnerDisplayName('default-claude', [
      { ...unifiedPartners[0]!, partnerId: 'default-claude', name: 'Claude Code 主代理' },
    ]),
    'MBot',
  );

  // Dual default permission settings normalization & blank partner inheritance
  const legacyAuto = normalizeWorkbenchSettings({ permissionPolicy: 'auto-allow' });
  assert.equal(legacyAuto.defaultTaskPermissionMode, 'bypass');
  assert.equal(legacyAuto.defaultPartnerPermissionMode, 'bypass');
  const legacyAsk = normalizeWorkbenchSettings({ permissionPolicy: 'ask' });
  assert.equal(legacyAsk.defaultTaskPermissionMode, 'default');
  assert.equal(legacyAsk.defaultPartnerPermissionMode, 'default');
  const explicitDual = normalizeWorkbenchSettings({
    permissionPolicy: 'ask',
    defaultTaskPermissionMode: 'accept-edits',
    defaultPartnerPermissionMode: 'auto',
  });
  assert.equal(explicitDual.defaultTaskPermissionMode, 'accept-edits');
  assert.equal(explicitDual.defaultPartnerPermissionMode, 'auto');
  assert.equal(createBlankPartnerDraft('agy', explicitDual.defaultPartnerPermissionMode).defaultPermissionMode, 'auto');
  const rosterStatus = getPartnerRosterStatus({
    partnerId: 'default',
    sortedConversations: [
      {
        id: 'conv-legacy-dm',
        kind: 'group',
        title: 'Legacy AGY DM',
        dedicatedPartnerId: 'default-agy',
        cwd: '.',
        keepAlive: true,
        replyMode: 'all',
        archivedAt: null,
        trashedAt: null,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        members: [{ conversationId: 'conv-legacy-dm', partnerId: 'default-agy', role: 'lead', harness: 'agy', position: 0, lastSeenSeq: 0 }],
      },
    ],
    activeConversationId: null,
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: { [toScopeKey('conv-legacy-dm', null)]: [] },
    lastReadSeqByConv: {},
  });
  assert.equal(rosterStatus.latestDmId, 'conv-legacy-dm');
});


test('rollover settings default safely and survive unrelated saves', () => {
  const base = normalizeWorkbenchSettings({});
  assert.equal(base.contextRollover?.claudeProfile, 'balanced');
  for (const claudeProfile of ['compact', 'balanced', 'extended'] as const) {
    const changed = mergeWorkbenchSettings(base, { contextRollover: { claudeProfile } });
    const saved = normalizeWorkbenchSettings(mergeWorkbenchSettings(changed, { defaultHarness: 'agy' }));
    assert.deepEqual(saved.contextRollover, { claudeProfile });
  }
  assert.equal(normalizeWorkbenchSettings({ contextRollover: { claudeProfile: 'other' } }).contextRollover?.claudeProfile, 'balanced');
});


test('general settings offers all three localized Claude rollover choices and persists the selected profile', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  const card = read('features/settings/GeneralSettingsSection.tsx');
  assert.match(card, /persistPatch\(\{ contextRollover: \{ claudeProfile \} \}\)/);
  assert.match(card, /<ClaudeRolloverCard value=\{settings.contextRollover\?\.claudeProfile \?\? 'balanced'\} disabled=\{settingsSaving\}/);
  for (const locale of ['en-US', 'zh-CN']) {
    const copy = JSON.parse(read(`i18n/locales/${locale}/settings.json`)).general.rollover;
    assert.match(copy.title, /Claude Code/);
    assert.match(copy.hint, /78%/);
    for (const [profile, limit] of Object.entries({ compact: '200K', balanced: '400K', extended: '500K' })) {
      assert.ok(card.includes(`value: '${profile}', label: t('general.rollover.${profile}')`));
      assert.ok(copy[profile].includes(limit));
    }
  }
});
