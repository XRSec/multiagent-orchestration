/**
 * Purpose: Phase 7 unit and integration tests for Capabilities Hub CRUD/Import, Group Blackboard, unified Group model, and Partner grants.
 * Context: Executes directly under Node >= 22.18 type stripping against a local mock HTTP server with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import {
  createBlankPartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  inferPartnerHarness,
} from '../src/features/partners/partnerEditorModel.ts';
import { getPartnerRosterStatus } from '../src/features/sidebar/sidebarSelectors.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  countActiveBlackboardDigests,
  isSoloGroupConversation,
  normalizeBlackboardSnapshot,
  type BlackboardDigestRecord,
  type BlackboardEntryRecord,
  type BlackboardSnapshot,
  type CapabilityMcpServerRecord,
  type CapabilitySkillRecord,
  type ConversationRecord,
  type PartnerDetailRecord,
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

function startPhase7MockServer() {
  const seen: string[] = [];
  const skills: CapabilitySkillRecord[] = [
    {
      id: 'dag-review',
      name: 'DAG Review',
      description: 'Review DAG contracts',
      contentSha256: 'abc12345def67890',
      resourceFiles: ['SKILL.md'],
    },
  ];
  const mcpServers: CapabilityMcpServerRecord[] = [
    { name: 'context7', transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
  ];
  const digests: BlackboardDigestRecord[] = [
    { keyId: 'S-contract', scopeType: 'group', content: 'Phase 7 API frozen', status: 'active', updatedAt: '2026-12-03T00:00:00Z' },
    { keyId: 'G-style', scopeType: 'global', content: 'Strict ESM', status: 'active', updatedAt: '2026-12-03T00:00:00Z' },
  ];
  let entries: BlackboardEntryRecord[] = [
    { seq: 2, partnerId: 'arch', summary: 'Designed Blackboard drawer', files: ['GroupBlackboardDrawer.tsx'], raw: { ok: true }, archived: false, createdAt: '2026-12-03T01:00:00Z' },
    { seq: 1, partnerId: 'arch', summary: 'Old archived event', archived: true, createdAt: '2026-12-03T00:30:00Z' },
  ];
  let leaseEpoch = 1;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/capabilities') {
        res.end(JSON.stringify({ ok: true, data: { skills, mcpServers } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/skills') {
        const created: CapabilitySkillRecord = {
          id: String(body.id),
          name: String(body.name),
          description: String(body.description ?? ''),
          contentSha256: 'newsha1234',
          resourceFiles: ['SKILL.md'],
        };
        skills.push(created);
        res.end(JSON.stringify({ ok: true, data: created }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/capabilities/skills/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const idx = skills.findIndex((s) => s.id === id);
        if (idx >= 0) skills.splice(idx, 1);
        res.end(JSON.stringify({ ok: true, data: { deleted: true } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/mcp') {
        const created: CapabilityMcpServerRecord = {
          name: String(body.name),
          transport: body.transport === 'http' ? 'http' : 'stdio',
          ...(body.url ? { url: String(body.url) } : { command: String(body.command ?? 'npx') }),
        };
        mcpServers.push(created);
        res.end(JSON.stringify({ ok: true, data: created }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/capabilities/mcp/')) {
        const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const idx = mcpServers.findIndex((m) => m.name === name);
        if (idx >= 0) mcpServers.splice(idx, 1);
        res.end(JSON.stringify({ ok: true, data: { deleted: true } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/capabilities/import-local') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            scanned: { skills, mcpServers },
            imported: { skills: body.dryRun ? [] : ['dag-review'], mcpServers: body.dryRun ? [] : ['context7'] },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/blackboard') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            conversationId: 'c-1',
            digests,
            entries: entries.filter((e) => !e.archived),
            watermark: { activeEntries: entries.filter((e) => !e.archived).length, highWatermark: 20, leaseEpoch },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/blackboard/entries') {
        const includeArchived = url.searchParams.get('includeArchived') === 'true';
        const filtered = includeArchived ? entries : entries.filter((e) => !e.archived);
        res.end(JSON.stringify({ ok: true, data: { entries: filtered, hasMore: false } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations/c-1/blackboard/digests') {
        const added: BlackboardDigestRecord = {
          keyId: String(body.keyId),
          scopeType: body.scopeType === 'global' ? 'global' : 'group',
          content: String(body.content),
          status: 'active',
          updatedAt: '2026-12-03T02:00:00Z',
        };
        digests.unshift(added);
        res.end(JSON.stringify({ ok: true, data: added }));
        return;
      }
      if (req.method === 'PATCH' && url.pathname.startsWith('/api/conversations/c-1/blackboard/digests/')) {
        const keyId = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const existing = digests.find((d) => d.keyId === keyId) ?? digests[0]!;
        const updated: BlackboardDigestRecord = {
          ...existing,
          content: body.content ? String(body.content) : existing.content,
          status: body.op === 'REVOKE' ? 'revoked' : 'active',
          updatedAt: '2026-12-03T02:05:00Z',
        };
        res.end(JSON.stringify({ ok: true, data: updated }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations/c-1/blackboard/compact') {
        const activeCount = entries.filter((e) => !e.archived).length;
        entries = entries.map((e) => ({ ...e, archived: true }));
        leaseEpoch += 1;
        res.end(JSON.stringify({
          ok: true,
          data: {
            archivedCount: activeCount,
            leaseEpoch,
            snapshot: {
              conversationId: 'c-1',
              digests,
              entries: [],
              watermark: { activeEntries: 0, highWatermark: 20, leaseEpoch },
            },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.end(JSON.stringify({ ok: true, data: { status: 'ok', activeSessions: 0, latestSeq: 0, broker: { healthy: true } } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: [] }));
    });
  });

  return { server, seen };
}

test('Phase 7 Capabilities CRUD + Local Scan/Import & Blackboard Digest/Stream/Compact lifecycle', async () => {
  await withIsolatedStorage(async () => {
    const { server, seen } = startPhase7MockServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const store = createDaemonStore({
        initialBaseUrl: baseUrl,
        createEventSource: (url) => new NoopEventSource(url),
        createClient: (url) => createDaemonClient(url),
      });

      const caps = await store.loadCapabilities();
      assert.equal(caps.skills.length, 1);
      assert.equal(caps.mcpServers.length, 1);

      await store.saveCapabilitySkill('create', { id: 'sec-audit', name: 'Security Audit', description: 'Check XSS' });
      assert.equal(store.getState().capabilities.skills.length, 2);
      await store.removeCapabilitySkill('sec-audit');
      assert.equal(store.getState().capabilities.skills.length, 1);

      await store.saveCapabilityMcp('create', { name: 'docs', transport: 'http', url: 'http://127.0.0.1:8787/mcp' });
      assert.equal(store.getState().capabilities.mcpServers.length, 2);
      await store.removeCapabilityMcp('docs');
      assert.equal(store.getState().capabilities.mcpServers.length, 1);

      const dry = await store.importLocalCapabilities({ dryRun: true });
      assert.equal(dry.imported.skills.length, 0);
      const imported = await store.importLocalCapabilities({ skillIds: ['dag-review'], mcpNames: ['context7'] });
      assert.deepEqual(imported.imported.skills, ['dag-review']);

      const bb = await store.loadConversationBlackboard('c-1');
      assert.equal(bb.digests.length, 2);
      assert.equal(bb.entries.length, 1);
      assert.equal(countActiveBlackboardDigests(bb).activeSuCount, 1);

      await store.addBlackboardDigest('c-1', { scopeType: 'group', keyId: 'U-pref', content: 'Use zh-CN UI', op: 'ADD' });
      assert.equal(countActiveBlackboardDigests(store.getState().blackboardByConv['c-1']).activeSuCount, 2);

      await store.patchBlackboardDigest('c-1', 'U-pref', { op: 'REVOKE', scopeType: 'group' });
      assert.equal(countActiveBlackboardDigests(store.getState().blackboardByConv['c-1']).activeSuCount, 1);

      const page = await store.loadMoreBlackboardEntries('c-1', { includeArchived: true, limit: 20 });
      assert.equal(page.entries.length, 2);

      const compactRes = await store.compactBlackboard('c-1');
      assert.equal(compactRes.archivedCount, 1);
      assert.equal(store.getState().blackboardByConv['c-1']?.watermark.leaseEpoch, 2);
      assert.ok(seen.some((s) => s.includes('/api/capabilities/import-local')));
      assert.ok(seen.some((s) => s.includes('/api/conversations/c-1/blackboard/compact')));
    } finally {
      server.close();
    }
  });
});

test('Unified Group model handles legacy dm and 1-member group seamlessly + Hub nav convergence', () => {
  const legacyDm: ConversationRecord = {
    id: 'c-dm',
    kind: 'dm',
    title: 'Legacy DM',
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: 'c-dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-03T00:00:00Z',
  };
  const soloGroup: ConversationRecord = { ...legacyDm, id: 'c-grp', kind: 'group', title: 'Solo Group', dedicatedPartnerId: 'alpha' };
  const multiGroup: ConversationRecord = {
    ...legacyDm,
    id: 'c-multi',
    kind: 'group',
    title: 'Multi Group',
    members: [
      ...legacyDm.members,
      { conversationId: 'c-multi', partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
  };

  assert.equal(isSoloGroupConversation(legacyDm, 'alpha'), true);
  assert.equal(isSoloGroupConversation(soloGroup, 'alpha'), true);
  assert.equal(isSoloGroupConversation(multiGroup, 'alpha'), false);

  const rosterStatus = getPartnerRosterStatus({
    partnerId: 'alpha',
    sortedConversations: [soloGroup, legacyDm],
    activeConversationId: null,
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(rosterStatus.latestDmId, 'c-grp');

  const store = createDaemonStore({ createEventSource: (url) => new NoopEventSource(url) });
  store.openPartnersAndCapabilitiesHub('capabilities');
  assert.equal(store.getState().activeNav, 'settings');
  assert.equal(store.getState().activeSettingsTab, 'capabilities');
  store.setActiveNav('partners');
  assert.equal(store.getState().activeSettingsTab, 'partners');
});

test('partnerEditorModel round-trips skillGrants ({ enabled, pinned }) and delegatesTo allowlist', () => {
  const detail: PartnerDetailRecord = {
    id: 'lead-dev',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'hash1',
    manifest: {
      id: 'lead-dev',
      name: 'Lead Dev',
      description: 'Coordinates implementation',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: ['dag-review'],
      mcpServers: [],
      skillGrants: { 'dag-review': { enabled: true, pinned: true }, 'sec-audit': { enabled: false } },
      delegatesTo: ['qa-bot', 'docs-bot'],
    },
    soulMarkdown: '# Lead',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };

  const draft = detailToPartnerDraft(detail);
  assert.deepEqual(draft.skillGrants['dag-review'], { enabled: true, pinned: true });
  assert.deepEqual(draft.delegatesTo, ['qa-bot', 'docs-bot']);

  const payload = draftToUpsertPartnerInput(
    {
      ...draft,
      skillGrants: { ...draft.skillGrants, 'sec-audit': { enabled: true, pinned: false } },
      delegatesTo: ['qa-bot'],
    },
    'edit',
  );
  assert.deepEqual(payload.skillGrants?.['sec-audit'], { enabled: true, pinned: false });
  assert.deepEqual(payload.delegatesTo, ['qa-bot']);
  assert.ok(payload.skills?.includes('sec-audit'));
  assert.ok(payload.skills?.includes('dag-review'));

  assert.equal(inferPartnerHarness('claude-sonnet-4-5', 'agy'), 'claude-code');
  assert.equal(inferPartnerHarness('opus-4', 'agy'), 'claude-code');
  assert.equal(inferPartnerHarness('gemini-2.5-pro', 'claude-code'), 'agy');
  assert.equal(inferPartnerHarness('', 'claude-code'), 'claude-code');

  const blank = createBlankPartnerDraft('agy');
  const claudePayload = draftToUpsertPartnerInput(
    { ...blank, name: 'Claude Partner', defaultModel: 'claude-opus-4-1', ultracode: true },
    'create',
  );
  assert.equal(claudePayload.defaultHarness, 'claude-code');
  assert.equal(claudePayload.ultracode, true);

  const agyPayload = draftToUpsertPartnerInput(
    { ...blank, name: 'Gemini Partner', defaultModel: 'gemini-2.5-flash', ultracode: true },
    'create',
  );
  assert.equal(agyPayload.defaultHarness, 'agy');
  assert.equal(agyPayload.ultracode, false);
});

test('normalizeBlackboardSnapshot handles backend { digests: { global, group }, unarchivedCount, leaseEpoch } and defensive counts', async () => {
  const backendPayload = {
    conversationId: 'c-backend',
    leaseEpoch: 4,
    unarchivedCount: 3,
    digests: {
      global: [
        { keyId: 'G-rule', scopeType: 'global', content: 'Use absolute paths', status: 'active', updatedAt: '2026-12-03T00:00:00Z' },
      ],
      group: [
        { keyId: 'S-api', scopeType: 'group', content: 'Normalize snapshot', status: 'active', updatedAt: '2026-12-03T01:00:00Z' },
        { keyId: 'U-old', scopeType: 'group', content: 'Old pref', status: 'superseded', updatedAt: '2026-12-03T00:30:00Z' },
      ],
    },
    entries: [
      { seq: 5, summary: 'Latest entry', archived: false, createdAt: '2026-12-03T01:05:00Z' },
    ],
    cursors: [],
  };

  const normalized = normalizeBlackboardSnapshot('c-fallback', backendPayload);
  assert.equal(normalized.conversationId, 'c-backend');
  assert.equal(normalized.digests.length, 3);
  assert.deepEqual(normalized.watermark, { activeEntries: 3, highWatermark: 20, leaseEpoch: 4 });
  assert.equal(normalized.entries.length, 1);

  const counts = countActiveBlackboardDigests(normalized);
  assert.equal(counts.activeSuCount, 1);
  assert.equal(counts.activeTotalCount, 2);
  assert.equal(counts.activeEntries, 3);

  const malformedCounts = countActiveBlackboardDigests(backendPayload as unknown as BlackboardSnapshot);
  assert.equal(malformedCounts.activeSuCount, 0);
  assert.equal(malformedCounts.activeTotalCount, 0);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/api/conversations/c-backend/blackboard') {
      res.end(JSON.stringify({ ok: true, data: backendPayload }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/conversations/c-backend/blackboard/digests') {
      res.end(JSON.stringify({
        ok: true,
        data: [
          ...backendPayload.digests.group,
          { keyId: 'U-new', scopeType: 'group', content: 'New pref', status: 'active', updatedAt: '2026-12-03T02:00:00Z' },
        ],
      }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === '/api/conversations/c-backend/blackboard/digests/U-new') {
      res.end(JSON.stringify({
        ok: true,
        data: [
          { keyId: 'U-new', scopeType: 'group', content: 'New pref', status: 'revoked', updatedAt: '2026-12-03T02:05:00Z' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/conversations/c-backend/blackboard/compact') {
      res.end(JSON.stringify({
        ok: true,
        data: { compacted: true, unarchivedCount: 0, foldedCount: 3, keptCount: 0, archivedEntryIds: ['e1', 'e2', 'e3'], patches: [], newLeaseEpoch: 5 },
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: {} }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const client = createDaemonClient(`http://127.0.0.1:${port}`);
  try {
    const snap = await client.getConversationBlackboard?.('c-backend');
    assert.ok(snap);
    assert.equal(snap.digests.length, 3);
    assert.equal(snap.watermark.leaseEpoch, 4);

    const added = await client.addBlackboardDigest?.('c-backend', { scopeType: 'group', keyId: 'U-new', content: 'New pref' });
    assert.equal(added?.keyId, 'U-new');
    assert.equal(added?.status, 'active');

    const patched = await client.patchBlackboardDigest?.('c-backend', 'U-new', { op: 'REVOKE', scopeType: 'group' });
    assert.equal(patched?.keyId, 'U-new');
    assert.equal(patched?.status, 'revoked');

    const compact = await client.compactBlackboard?.('c-backend');
    assert.equal(compact?.archivedCount, 3);
    assert.equal(compact?.leaseEpoch, 5);
  } finally {
    server.close();
  }
});
