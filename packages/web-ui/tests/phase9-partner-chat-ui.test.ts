/**
 * Purpose: Deterministic unit and integration tests for Phase 9 partner chat UX (dedicated chats, pagination, summaries, trajectory cache).
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or browser globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/phase9-partner-chat-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts, ../src/features/sidebar/sidebarSelectors.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createDaemonClient, type DaemonApiClient } from '../src/api/daemonClient.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import {
  excludeDedicatedPartnerChats,
  formatProcessSummaryLine,
  getBoundPartnerConversationIds,
  getPartnerRosterStatus,
  isDedicatedPartnerChat,
  matchesDedicatedPartner,
} from '../src/features/sidebar/sidebarSelectors.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type MessagePageResult,
  type RegisteredPartnerRecord,
  type SessionTrajectoryResponse,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeConv(id: string, overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'mentioned',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-04T09:00:00Z',
    updatedAt: '2026-12-04T10:00:00Z',
    ...overrides,
  };
}

function makeMsg(rowId: number, overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId,
    id: `msg-${rowId}`,
    streamSeq: rowId,
    conversationId: 'c1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: `Message ${rowId}`,
    mentions: [],
    createdAt: `2026-12-04T10:${String(rowId).padStart(2, '0')}:00Z`,
    ...overrides,
  };
}

function createStubClient(overrides: Partial<DaemonApiClient> = {}): DaemonApiClient {
  const unimpl = async () => {
    throw new Error('not implemented');
  };
  return {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: () => 'http://127.0.0.1:4310/api/events',
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    listPartners: async () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [makeConv('c1')],
    createConversation: async () => makeConv('c1'),
    getConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: async () => ({ outcome: 'injected' }),
    abortSession: async () => ({ aborted: true }),
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: async () => ({ deleted: true }),
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    ...overrides,
  };
}

async function withMockServer(
  handler: (url: URL, req: http.IncomingMessage) => { status?: number; body: unknown },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const out = handler(url, req);
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test('dedicated partner chats are excluded from main lists while prioritized in partner roster', () => {
  const regular = makeConv('c-regular');
  const soloDm = makeConv('c-solo', { updatedAt: '2026-12-04T11:00:00Z' });
  const dedicatedAlpha = makeConv('c-alpha-ded', { dedicatedPartnerId: 'alpha', updatedAt: '2026-12-04T10:30:00Z' });
  const dedicatedDefault = makeConv('c-default-ded', {
    dedicatedPartnerId: 'default-claude',
    members: [{ conversationId: 'c-default-ded', partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });

  assert.equal(isDedicatedPartnerChat(regular), false);
  assert.equal(isDedicatedPartnerChat(dedicatedAlpha), true);
  assert.equal(matchesDedicatedPartner(dedicatedDefault, 'default-agy'), true);
  assert.equal(matchesDedicatedPartner(dedicatedAlpha, 'beta'), false);

  const visibleInMain = excludeDedicatedPartnerChats([regular, soloDm, dedicatedAlpha, dedicatedDefault]);
  assert.deepEqual(visibleInMain.map((c) => c.id), ['c-regular', 'c-solo']);

  const status = getPartnerRosterStatus({
    partnerId: 'alpha',
    sortedConversations: [soloDm, dedicatedAlpha, regular],
    activeConversationId: null,
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(status.latestDmId, 'c-alpha-ded');
});

function makePartner(partnerId: string, defaultHarness: 'agy' | 'claude-code' = 'agy'): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId === 'default-agy' ? 'MBot' : partnerId,
    description: '',
    defaultHarness,
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha256',
    updatedAt: '2026-12-04T09:00:00Z',
  };
}

test('strict dedicatedPartnerId isolation keeps imported/solo task chats in All Conversations and unbound from roster', () => {
  const partners = [makePartner('default-agy'), makePartner('lead-orchestrator')];
  const regularMbotTask = makeConv('c-mbot-task', {
    title: 'Code Review',
    updatedAt: '2026-12-04T12:00:00Z',
    members: [{ conversationId: 'c-mbot-task', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const importedOrchTask = makeConv('c-rebat-imported', {
    title: 'Rebat...',
    updatedAt: '2026-12-04T11:00:00Z',
    meta: { importedFrom: { source: 'antigravity', externalId: 'ext-1' } },
    members: [{ conversationId: 'c-rebat-imported', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const multiGroup = makeConv('c-team-group', {
    title: 'Architecture Review',
    updatedAt: '2026-12-04T10:30:00Z',
    members: [
      { conversationId: 'c-team-group', partnerId: 'default-agy', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'c-team-group', partnerId: 'lead-orchestrator', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
  });
  const dedicatedOrch = makeConv('c-orch-ded', {
    title: 'lead-orchestrator',
    dedicatedPartnerId: 'lead-orchestrator',
    updatedAt: '2026-12-04T10:00:00Z',
    members: [{ conversationId: 'c-orch-ded', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });

  const sortedAll = [regularMbotTask, importedOrchTask, multiGroup, dedicatedOrch];
  const mbotWithoutDed = getPartnerRosterStatus({
    partnerId: 'default-agy',
    sortedConversations: [regularMbotTask, importedOrchTask, multiGroup],
    activeConversationId: 'c-rebat-imported',
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(mbotWithoutDed.latestDmId, null);

  const orchWithoutDed = getPartnerRosterStatus({
    partnerId: 'lead-orchestrator',
    sortedConversations: [regularMbotTask, importedOrchTask, multiGroup],
    activeConversationId: 'c-rebat-imported',
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(orchWithoutDed.latestDmId, null);

  const orchWithDed = getPartnerRosterStatus({
    partnerId: 'lead-orchestrator',
    sortedConversations: sortedAll,
    activeConversationId: 'c-rebat-imported',
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(orchWithDed.latestDmId, 'c-orch-ded');

  const boundIds = getBoundPartnerConversationIds(partners, sortedAll);
  assert.deepEqual([...boundIds], ['c-orch-ded']);

  const visibleInMain = excludeDedicatedPartnerChats(sortedAll);
  assert.deepEqual(
    visibleInMain.map((c) => c.id),
    ['c-mbot-task', 'c-rebat-imported', 'c-team-group'],
  );
});

test('sidebar and partners launch strictly match dedicatedPartnerId and omit engine badges', () => {
  const rosterSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/PartnersRosterSection.tsx'), 'utf8');
  const rowSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ConversationRow.tsx'), 'utf8');
  const paneSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarPane.tsx'), 'utf8');
  const partnersSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/PartnersView.tsx'), 'utf8');

  assert.doesNotMatch(rosterSrc, /harnessBadge|<Badge\b/);
  assert.doesNotMatch(rowSrc, /importBadge|formatImportMicroBadge|<Badge\b/);
  assert.doesNotMatch(paneSrc, /isSoloGroupConversation/);
  assert.doesNotMatch(partnersSrc, /isSoloGroupConversation/);
  assert.match(paneSrc, /excludeDedicatedPartnerChats\(sortedAll\)/);
});

test('formatProcessSummaryLine formats structured summaries, inline trajectories, and ref fallbacks', () => {
  const fromCounts = makeMsg(1, {
    meta: { processSummary: { filesRead: 3, commandsRun: 2, failedTools: 1, toolCount: 6, durationMs: 4200 } },
  });
  assert.equal(formatProcessSummaryLine(fromCounts), '读了 3 个文件 · 运行 2 条命令 · 1 条失败 · 4.2s');

  const fromLabel = makeMsg(2, {
    meta: { processSummary: { label: 'Read 2 files · 1 command', durationMs: 1800 } },
  });
  assert.equal(formatProcessSummaryLine(fromLabel), 'Read 2 files · 1 command · 1.8s');

  const fromInlineTrajectory = makeMsg(3, {
    meta: {
      trajectory: {
        thinking: 'Checking files',
        durationMs: 2500,
        toolCalls: [
          { toolCallId: 't1', toolName: 'read_file', status: 'succeeded' },
          { toolCallId: 't2', toolName: 'view_file', status: 'succeeded' },
          { toolCallId: 't3', toolName: 'bash', status: 'failed' },
        ],
      },
    },
  });
  assert.equal(formatProcessSummaryLine(fromInlineTrajectory), '读了 2 个文件 · 运行 1 条命令 · 1 条失败 · 2.5s');

  const fromRefOnly = makeMsg(4, {
    meta: { trajectoryRef: { harness: 'claude-code', externalSessionId: 'sess-123' } },
  });
  assert.equal(formatProcessSummaryLine(fromRefOnly), '查看执行过程');

  assert.equal(formatProcessSummaryLine(makeMsg(5)), null);
});

test('daemonStore opens latest page (limit 30) and lazy-loads older messages with deduplication and concurrency guard', async () => {
  const pageCalls: Array<{ latest?: boolean; beforeRowId?: number; limit?: number }> = [];
  let releaseOlder!: (page: MessagePageResult) => void;
  const olderPromise = new Promise<MessagePageResult>((resolve) => { releaseOlder = resolve; });

  const stubClient = createStubClient({
    listMessagesPage: async (input) => {
      pageCalls.push({ latest: input.latest, beforeRowId: input.beforeRowId, limit: input.limit });
      if (input.latest) {
        return { messages: [makeMsg(31), makeMsg(32), makeMsg(33)], hasMore: true, oldestRowId: 31, newestRowId: 33 };
      }
      return olderPromise;
    },
  });

  const store = createDaemonStore({
    createClient: () => stubClient,
    createEventSource: () => ({
      readyState: 1, onopen: null, onerror: null,
      addEventListener: () => undefined, close: () => undefined,
    }),
  });

  await store.selectConversation('c1');
  assert.deepEqual(pageCalls[0], { latest: true, beforeRowId: undefined, limit: 30 });
  const scope = toScopeKey('c1', null);
  assert.deepEqual(store.getState().messagesByScope[scope].map((m) => m.rowId), [31, 32, 33]);
  assert.equal(store.getState().hasMoreOlderByScope[scope], true);
  assert.equal(store.getState().oldestRowIdByScope[scope], 31);

  const p1 = store.loadOlderMessages('c1', null);
  const p2 = store.loadOlderMessages('c1', null);
  assert.equal(store.getState().loadingOlderByScope[scope], true);
  assert.equal(pageCalls.length, 2);
  assert.deepEqual(pageCalls[1], { latest: undefined, beforeRowId: 31, limit: 30 });

  releaseOlder({ messages: [makeMsg(29), makeMsg(30), makeMsg(31)], hasMore: false, oldestRowId: 29, newestRowId: 31 });
  await Promise.all([p1, p2]);

  assert.deepEqual(store.getState().messagesByScope[scope].map((m) => m.rowId), [29, 30, 31, 32, 33]);
  assert.equal(store.getState().hasMoreOlderByScope[scope], false);
  assert.equal(store.getState().loadingOlderByScope[scope], false);
  assert.equal(store.getState().oldestRowIdByScope[scope], 29);

  await store.loadOlderMessages('c1', null);
  assert.equal(pageCalls.length, 2);
});

test('createDaemonClient sends pagination params and caches trajectory responses by message and session key', async () => {
  const hitCounts = { messages: 0, msgTraj: 0, sessTraj: 0 };
  let lastMessagesQuery = '';

  await withMockServer(
    (url) => {
      if (url.pathname === '/api/conversations/c1/messages') {
        hitCounts.messages += 1;
        lastMessagesQuery = url.search;
        return { body: { ok: true, data: { messages: [makeMsg(10)], hasMore: true, oldestRowId: 10, newestRowId: 10 } } };
      }
      if (url.pathname === '/api/messages/msg-10/trajectory') {
        hitCounts.msgTraj += 1;
        const payload: SessionTrajectoryResponse = {
          available: true,
          harness: 'claude-code',
          externalSessionId: 'cc-1',
          trajectory: { thinking: 'plan', toolCalls: [] },
        };
        return { body: { ok: true, data: payload } };
      }
      if (url.pathname === '/api/sessions/trajectory') {
        hitCounts.sessTraj += 1;
        const payload: SessionTrajectoryResponse = {
          available: false,
          harness: url.searchParams.get('harness') ?? 'agy',
          externalSessionId: url.searchParams.get('externalSessionId') ?? '',
          reason: 'expired',
        };
        return { body: { ok: true, data: payload } };
      }
      return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } } };
    },
    async (baseUrl) => {
      const client = createDaemonClient(baseUrl);
      const latestPage = await client.listMessagesPage({ conversationId: 'c1', latest: true, limit: 30 });
      assert.equal(lastMessagesQuery, '?latest=1&limit=30');
      assert.equal(latestPage.hasMore, true);
      assert.equal(latestPage.messages.length, 1);

      await client.listMessagesPage({ conversationId: 'c1', beforeRowId: 10, limit: 30 });
      assert.equal(lastMessagesQuery, '?beforeRowId=10&limit=30');
      assert.equal(hitCounts.messages, 2);

      const t1 = await client.fetchMessageTrajectory('msg-10');
      const t2 = await client.fetchMessageTrajectory('msg-10');
      assert.equal(hitCounts.msgTraj, 1);
      assert.equal(t1.available, true);
      assert.equal(t2.externalSessionId, 'cc-1');

      const s1 = await client.fetchSessionTrajectory('agy', 'agy-9');
      const s2 = await client.fetchSessionTrajectory('agy', 'agy-9');
      assert.equal(hitCounts.sessTraj, 1);
      assert.equal(s1.available, false);
      assert.equal(s2.reason, 'expired');
    },
  );
});
