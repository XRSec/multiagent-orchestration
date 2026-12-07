/**
 * Purpose: Unit and live HTTP mock integration tests for SOUL.md detail loading, Two-Stage Trash Bin, Archive/Rename, Universal Model Override, and Antigravity display unification.
 * Context: Runs directly under Node >= 22.18 native .ts type stripping with zero .tsx imports, zero > 50L functions, and zero host paths.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui test`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { resolveHeroLaunchSummary, resolveHeroSubmissionSpec } from '../src/features/home/homeModel.ts';
import { formatSourceMicroTag } from '../src/features/import/importModalModel.ts';
import {
  isDefaultInheritModelId,
  resolveModelRowTrailingTuple,
  resolveSelectorTriggerSummary,
} from '../src/features/model-selector/modelSelectorModel.ts';
import {
  createBlankPartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  isCustomDeletablePartner,
} from '../src/features/partners/partnerEditorModel.ts';
import { partitionConversationsByLifecycle } from '../src/features/sidebar/sidebarShortcutsModel.ts';
import {
  formatImportMicroBadge,
  resolvePartnerLaunchHint,
} from '../src/features/sidebar/sidebarSelectors.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  createEmptyEngineStatus,
  readConversationRuntime,
  resolveConversationLaunchInfo,
  type CatalogModelEntry,
  type ConversationRecord,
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

function makePartnerDetail(id: string, soulMarkdown: string): PartnerDetailRecord {
  return {
    id,
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    sourceDir: `partners/${id}`,
    defaultHarness: 'agy',
    runtimeEpochSha256: 'epoch-sha-001',
    soulMarkdown,
    mcpConfig: { servers: {} },
    mountedSkills: [],
    manifest: {
      id,
      name: '架构审计官',
      description: '专注边界审查',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    },
  };
}

function makeSampleConversation(
  id: string,
  title: string,
  opts: { archivedAt?: string | null; trashedAt?: string | null } = {},
): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title,
    replyMode: 'all',
    cwd: '~/workspace/mbot',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'arch-auditor', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    archivedAt: opts.archivedAt ?? null,
    trashedAt: opts.trashedAt ?? null,
    modelOverride: null,
    effortLevel: 'high',
    ultracode: false,
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-03T00:05:00Z',
  };
}

function handlePartnerMockRoute(
  method: string,
  pathname: string,
  bodyText: string,
  state: { soulText: string },
): unknown {
  if (pathname === '/api/partners' && method === 'GET') {
    return [{ partnerId: 'arch-auditor', name: '架构审计官', description: '专注边界审查', defaultHarness: 'agy', modelTier: 'pro', allowedTools: ['read_file'], skills: [], mcpServers: [], runtimeEpochSha256: 'epoch-sha-001', updatedAt: '2026-12-03T00:00:00Z' }];
  }
  if (method === 'POST' && pathname === '/api/partners/reload') {
    return [{ partnerId: 'arch-auditor', name: '架构审计官', description: '专注边界审查', defaultHarness: 'agy', modelTier: 'pro', allowedTools: ['read_file'], skills: [], mcpServers: [], runtimeEpochSha256: 'epoch-sha-002', updatedAt: '2026-12-03T00:10:00Z' }];
  }
  if (method === 'GET' && pathname === '/api/partners/arch-auditor/detail') {
    return makePartnerDetail('arch-auditor', state.soulText);
  }
  if (method === 'PUT' && pathname === '/api/partners/arch-auditor') {
    state.soulText = (JSON.parse(bodyText) as { soulMarkdown: string }).soulMarkdown;
    return makePartnerDetail('arch-auditor', state.soulText);
  }
  if (method === 'POST' && pathname === '/api/engines/antigravity/reset-auth') {
    return {
      agy: { ...createEmptyEngineStatus('agy'), installed: true, loggedIn: false, authSource: 'unauthenticated' },
      claude: { ...createEmptyEngineStatus('claude-code'), installed: true, loggedIn: true, authSource: 'env-override' },
    };
  }
  return undefined;
}

function handleConversationDeleteRoute(
  url: URL,
  state: { conversations: ConversationRecord[] },
): unknown {
  if (url.pathname === '/api/conversations/trash') {
    const purgedIds = state.conversations.filter((c) => Boolean(c.trashedAt)).map((c) => c.id);
    state.conversations = state.conversations.filter((c) => !c.trashedAt);
    return { purgedIds, purgedCount: purgedIds.length };
  }
  const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
  const permanent = url.searchParams.get('permanent') === 'true';
  const idx = state.conversations.findIndex((c) => c.id === id);
  const existing = state.conversations[idx];
  if (!permanent && existing && !existing.trashedAt) {
    const trashed = { ...existing, trashedAt: '2026-12-03T01:10:00Z' };
    state.conversations[idx] = trashed;
    return { deletedId: id, mode: 'trashed', conversation: trashed };
  }
  state.conversations = state.conversations.filter((c) => c.id !== id);
  return { deletedId: id, mode: 'permanent' };
}

function handleConversationMockRoute(
  method: string,
  url: URL,
  bodyText: string,
  state: { conversations: ConversationRecord[] },
): unknown {
  if (method === 'GET' && url.pathname === '/api/conversations') return state.conversations;
  if (!url.pathname.startsWith('/api/conversations/')) return undefined;
  if (method === 'DELETE') return handleConversationDeleteRoute(url, state);
  const parts = url.pathname.split('/');
  const id = decodeURIComponent(parts[3] ?? '');
  if (method === 'GET') {
    if (parts.length === 5) return [];
    const found = state.conversations.find((c) => c.id === id);
    return found ? { ...found, pendingPermissions: [] } : undefined;
  }
  if (method !== 'PATCH') return undefined;
  const idx = state.conversations.findIndex((c) => c.id === id);
  const base = state.conversations[idx]!;
  if (url.pathname.endsWith('/runtime')) {
    const p = JSON.parse(bodyText) as Record<string, unknown>;
    const updated: ConversationRecord = {
      ...base,
      runtimeConfig: {
        ...(base.runtimeConfig ?? {}),
        modelOverride: p.modelOverride as string | null,
        effortLevel: p.effortLevel as ConversationRecord['effortLevel'],
        ultracode: Boolean(p.ultracode),
        ...(typeof p.harness === 'string' ? { harness: p.harness as 'agy' | 'claude-code' } : {}),
      },
      members: typeof p.harness === 'string' ? base.members.map((m, i) => (i === 0 ? { ...m, harness: p.harness as 'agy' | 'claude-code' } : m)) : base.members,
    };
    delete (updated as unknown as Record<string, unknown>).modelOverride;
    delete (updated as unknown as Record<string, unknown>).effortLevel;
    delete (updated as unknown as Record<string, unknown>).ultracode;
    state.conversations[idx] = updated;
    return updated;
  }
  const p = JSON.parse(bodyText) as { title?: string; archived?: boolean; trashed?: boolean };
  const updated: ConversationRecord = {
    ...base,
    ...(p.title !== undefined ? { title: p.title } : {}),
    ...(p.archived !== undefined ? { archivedAt: p.archived ? '2026-12-03T01:00:00Z' : null } : {}),
    ...(p.trashed !== undefined ? { trashedAt: p.trashed ? '2026-12-03T01:05:00Z' : null } : {}),
  };
  state.conversations[idx] = updated;
  return updated;
}

function startPolishMockServer(state: {
  soulText: string;
  conversations: ConversationRecord[];
  seen: string[];
}) {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      state.seen.push(`${method} ${url.pathname}${url.search}`);
      res.setHeader('Content-Type', 'application/json');
      const data =
        handlePartnerMockRoute(method, url.pathname, bodyText, state) ??
        handleConversationMockRoute(method, url, bodyText, state);
      if (data !== undefined) {
        res.end(JSON.stringify({ ok: true, data }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
    });
  });
}

test('Partner SOUL.md reads GET /api/partners/:id/detail, syncs cache on save/reload, and guards built-in partner deletion', async () => {
  const mockState = { soulText: '# Charter v1\nVerify every boundary.', conversations: [], seen: [] as string[] };
  const server = startPolishMockServer(mockState);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const client = createDaemonClient(baseUrl);
    assert.equal((await client.getPartnerSoul?.('arch-auditor'))?.content, '# Charter v1\nVerify every boundary.');

    const store = createDaemonStore({ initialBaseUrl: baseUrl, createClient: () => client, createEventSource: (u) => new NoopEventSource(u) });
    assert.equal(await store.loadPartnerSoul('arch-auditor'), '# Charter v1\nVerify every boundary.');

    await store.savePartner('edit', {
      id: 'arch-auditor', name: '架构审计官', description: '专注边界审查', modelTier: 'pro',
      nativeTools: ['read_file'], soulMarkdown: '# Charter v2\nUpdated live.',
    }, 'arch-auditor');
    assert.equal(store.getState().partnerSoulCache['arch-auditor'], '# Charter v2\nUpdated live.');

    mockState.soulText = '# Charter v3\nReloaded from disk.';
    await store.reloadPartners();
    assert.equal(store.getState().partnerSoulCache['arch-auditor'], undefined);
    assert.equal(await store.loadPartnerSoul('arch-auditor'), '# Charter v3\nReloaded from disk.');

    assert.equal(isCustomDeletablePartner({ partnerId: 'default' }), false);
    assert.equal(isCustomDeletablePartner({ partnerId: 'default', builtIn: true, readOnly: false }), false);
    assert.equal(isCustomDeletablePartner({ partnerId: 'default-agy' }), false);
    assert.equal(isCustomDeletablePartner({ partnerId: 'default-claude' }), false);
    assert.equal(isCustomDeletablePartner({ partnerId: 'arch-auditor', builtIn: false, readOnly: false }), true);
    store.disconnectSse();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Two-Stage Trash Bin (trash -> restore -> permanent delete / empty trash) & Archive/Rename lifecycle', async () => {
  const mockState = {
    soulText: '# Soul',
    conversations: [
      makeSampleConversation('c-active', '主对话'),
      makeSampleConversation('c-arch', '归档对话', { archivedAt: '2026-12-01T00:00:00Z' }),
      makeSampleConversation('c-trash-seed', '旧垃圾', { trashedAt: '2026-12-01T02:00:00Z' }),
    ],
    seen: [] as string[],
  };
  const server = startPolishMockServer(mockState);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const split = partitionConversationsByLifecycle(mockState.conversations);
    assert.deepEqual(split.active.map((c) => c.id), ['c-active']);
    assert.deepEqual(split.archived.map((c) => c.id), ['c-arch']);
    assert.deepEqual(split.trashed.map((c) => c.id), ['c-trash-seed']);

    const client = createDaemonClient(baseUrl);
    const store = createDaemonStore({ initialBaseUrl: baseUrl, createClient: () => client, createEventSource: (u) => new NoopEventSource(u) });
    await store.refreshConversations();
    await store.selectConversation('c-active');

    await store.renameConversation('c-active', '重构方案');
    assert.equal(store.getState().conversations.find((c) => c.id === 'c-active')?.title, '重构方案');

    await store.trashConversation('c-active');
    assert.equal(store.getState().activeConversationId, null);
    assert.equal(Boolean(store.getState().conversations.find((c) => c.id === 'c-active')?.trashedAt), true);

    await store.restoreConversation('c-active');
    assert.equal(store.getState().conversations.find((c) => c.id === 'c-active')?.trashedAt, null);

    await store.trashConversation('c-arch');
    await store.deleteConversation('c-arch', { permanent: true });
    assert.equal(store.getState().conversations.some((c) => c.id === 'c-arch'), false);

    const purgedCount = await store.emptyConversationTrash();
    assert.equal(purgedCount, 1);
    assert.equal(store.getState().conversations.some((c) => c.id === 'c-trash-seed'), false);
    store.disconnectSse();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Optional Default/Inherit (null) model, Universal Model Override, and unified Antigravity display labels', () => {
  assert.equal(createBlankPartnerDraft('agy').defaultModel, '');
  const clearedEditPayload = draftToUpsertPartnerInput(
    { ...detailToPartnerDraft(makePartnerDetail('arch-auditor', '# Soul')), defaultModel: '' },
    'edit',
  );
  assert.equal(clearedEditPayload.defaultModel, null);

  const catalog: CatalogModelEntry[] = [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', engine: 'agy', isOrchestrator: false, effortLevels: ['medium', 'high'], supportsUltracode: false, available: true },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', engine: 'claude-code', isOrchestrator: false, effortLevels: ['medium', 'high', 'max'], supportsUltracode: true, available: true },
  ];
  assert.equal(isDefaultInheritModelId(null), true);
  assert.equal(resolveSelectorTriggerSummary('agy', null, catalog, '跟随默认').displayName, '跟随默认');
  assert.equal(resolveModelRowTrailingTuple(catalog[0]!).engineBadge, 'Antigravity');

  const partners: RegisteredPartnerRecord[] = [
    { partnerId: 'arch-auditor', name: '架构审计官', description: '', defaultHarness: 'agy', modelTier: 'pro', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: '1', updatedAt: '' },
  ];
  assert.equal(resolvePartnerLaunchHint(partners[0]!).harnessBadge, 'Antigravity');
  assert.equal(resolveHeroLaunchSummary(undefined, 'agy').pillLabel, 'Antigravity · MBot');
  assert.deepEqual(formatSourceMicroTag('antigravity', 'Antigravity'), { label: 'Antigravity', tone: 'accent' });
  assert.equal(formatImportMicroBadge('antigravity-cli'), 'Antigravity');
  const cliConv = makeSampleConversation('c-cli', 'CLI Imported');
  cliConv.meta = { importedFrom: { source: 'antigravity-cli', externalId: 'ext-1' } };
  assert.equal(resolveConversationLaunchInfo(cliConv, partners).importSourceLabel, 'Antigravity');

  const crossSpec = resolveHeroSubmissionSpec({
    engineOverride: 'claude-code',
    selectedPartnerIds: ['arch-auditor'], partners, defaultHarness: 'agy',
    modelOverride: 'claude-opus-4-6', effortLevel: 'max', ultracode: true,
  });
  assert.equal(crossSpec.activeEngine, 'claude-code');
  assert.equal(crossSpec.members[0]?.harness, 'claude-code');
  assert.equal(crossSpec.modelOverride, 'claude-opus-4-6');
});

test('patchConversationRuntime updates cross-engine harness and resets modelOverride to null via /runtime', async () => {
  const mockState = { soulText: '# Soul', conversations: [makeSampleConversation('c-partner', '伙伴单聊')], seen: [] as string[] };
  const server = startPolishMockServer(mockState);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const client = createDaemonClient(baseUrl);
    const store = createDaemonStore({ initialBaseUrl: baseUrl, createClient: () => client, createEventSource: (u) => new NoopEventSource(u) });
    await store.refreshConversations();

    const overridden = await store.patchConversationRuntime('c-partner', {
      modelOverride: 'claude-opus-4-6', effortLevel: 'max', ultracode: true, harness: 'claude-code',
    });
    assert.equal(readConversationRuntime(overridden!).modelOverride, 'claude-opus-4-6');
    assert.equal(overridden?.runtimeConfig?.modelOverride, 'claude-opus-4-6');
    assert.equal(overridden?.modelOverride, 'claude-opus-4-6');
    assert.equal(overridden?.members[0]?.harness, 'claude-code');

    const reset = await store.patchConversationRuntime('c-partner', {
      modelOverride: null, effortLevel: 'high', ultracode: false, harness: 'agy',
    });
    assert.equal(reset?.runtimeConfig?.modelOverride, null);
    assert.equal(reset?.modelOverride, null);
    assert.equal(reset?.members[0]?.harness, 'agy');

    const resetStatus = await store.resetAntigravityOAuth();
    assert.equal(resetStatus.loggedIn, false);
    assert.equal(store.getState().enginesStatus.agy.loggedIn, false);
    assert.equal(store.getState().enginesStatus.claude.loggedIn, true);
    store.disconnectSse();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});
