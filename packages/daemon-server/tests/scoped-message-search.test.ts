/**
 * Purpose: Unit and HTTP authorization tests for scoped literal and CJK full-history message lookup.
 * Context: Verifies GET /api/conversations/:id/messages?q=... isolates chats and topic/main scopes while honoring scoped guest invites.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/daemon-server/tests/scoped-message-search.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, ../src/db/sqlite-store.ts, ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { DaemonServiceFacade, UpdateWorkbenchSettingsInput } from '../src/contracts.ts';
import { searchScopedMessagesInDb } from '../src/db/scoped-message-search.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          Host: 'mbot.example.com',
          Origin: 'https://mbot.example.com',
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function seedGroupConversations(store: DaemonSqliteStore, now: string): void {
  store.createConversation({
    id: 'conv_a',
    kind: 'group',
    title: 'Conv A',
    replyMode: 'all',
    cwd: '/tmp/a',
    keepAlive: true,
    createdAt: now,
    updatedAt: now,
    members: [{ conversationId: 'conv_a', partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  store.createConversation({
    id: 'conv_b',
    kind: 'group',
    title: 'Conv B',
    replyMode: 'all',
    cwd: '/tmp/b',
    keepAlive: true,
    createdAt: now,
    updatedAt: now,
    members: [{ conversationId: 'conv_b', partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });

  const rootA = store.appendMessage({
    id: 'msg_a1',
    streamSeq: 1,
    conversationId: 'conv_a',
    senderKind: 'user',
    senderId: 'human',
    content: '检查 Screen Remote 的远程解锁功能: foo.bar() 100% a_b [ERROR] C++',
  }).message;
  store.appendMessage({ id: 'msg_a2', streamSeq: 2, conversationId: 'conv_a', senderKind: 'partner', senderId: 'p1', content: 'NO_REPLY' });
  store.appendMessage({
    id: 'msg_a3',
    streamSeq: 3,
    conversationId: 'conv_a',
    senderKind: 'user',
    senderId: 'human',
    content: 'queued 远程解锁',
    meta: { queuedPending: true },
  });
  store.appendMessage({
    id: 'msg_a4',
    streamSeq: 4,
    conversationId: 'conv_a',
    senderKind: 'partner',
    senderId: 'p1',
    content: 'Second 远程解锁 match and FOO.BAR() again',
  });

  const thrA = store.createThread({ id: 'thr_a1', conversationId: 'conv_a', threadRootId: rootA.id, title: 'Topic 1' });
  store.appendMessage({
    id: 'msg_t1',
    streamSeq: 5,
    conversationId: 'conv_a',
    threadId: thrA.id,
    senderKind: 'user',
    senderId: 'human',
    content: 'Thread only 远程解锁 token foo.bar()',
  });
  const rootB = store.appendMessage({
    id: 'msg_b1',
    streamSeq: 6,
    conversationId: 'conv_b',
    senderKind: 'user',
    senderId: 'human',
    content: 'Conv B secret 远程解锁 foo.bar()',
  }).message;
  const thrB = store.createThread({ id: 'thr_b1', conversationId: 'conv_b', threadRootId: rootB.id, title: 'Topic B' });
  store.appendMessage({
    id: 'msg_tb1',
    streamSeq: 7,
    conversationId: 'conv_b',
    threadId: thrB.id,
    senderKind: 'user',
    senderId: 'human',
    content: 'Conv B thread 远程解锁 secret',
  });
}

function seedDmConversation(store: DaemonSqliteStore, now: string): void {
  store.createConversation({
    id: 'conv_dm',
    kind: 'dm',
    title: 'DM P1',
    replyMode: 'all',
    cwd: '/tmp/dm',
    keepAlive: true,
    dedicatedPartnerId: 'p1',
    createdAt: now,
    updatedAt: now,
    members: [{ conversationId: 'conv_dm', partnerId: 'p1', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  store.appendMessage({
    id: 'msg_dm1',
    streamSeq: 8,
    conversationId: 'conv_dm',
    senderKind: 'user',
    senderId: 'human',
    content: 'DM 私有对话 远程解锁: foo.bar() 100% a_b [ERROR] C++',
  });
  store.appendMessage({
    id: 'msg_dm2',
    streamSeq: 9,
    conversationId: 'conv_dm',
    senderKind: 'partner',
    senderId: 'p1',
    content: 'DM partner reply 远程解锁 again',
  });
  store.appendMessage({ id: 'msg_dm3', streamSeq: 10, conversationId: 'conv_dm', senderKind: 'partner', senderId: 'p1', content: 'NO_REPLY' });
}

function seedMessages(store: DaemonSqliteStore): void {
  const now = '2026-12-19T00:00:00.000Z';
  seedGroupConversations(store, now);
  seedDmConversation(store, now);
}

function createSearchFacade(store: DaemonSqliteStore, settingsStore: WorkbenchSettingsStore, stateDir: string): DaemonServiceFacade {
  return {
    getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, stateDir }),
    listPartners: () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: async () => { throw new Error('unused'); },
    listConversations: () => store.listConversations(),
    createConversation: async () => { throw new Error('unused'); },
    getConversation: (id: string) => store.getConversation(id),
    updateConversation: async () => { throw new Error('unused'); },
    archiveConversation: async () => { throw new Error('unused'); },
    trashConversation: async () => { throw new Error('unused'); },
    restoreConversation: async () => { throw new Error('unused'); },
    deleteConversationPermanent: async () => { throw new Error('unused'); },
    updateConversationRuntimeConfig: async () => { throw new Error('unused'); },
    listThreads: (id: string) => store.listThreads(id),
    createThread: (input: { conversationId: string; threadRootId: string; title: string }) => store.createThread(input),
    listMessages: (input: { conversationId: string; threadId?: string | null; afterRowId?: number; limit?: number }) => store.listMessages(input),
    postMessage: async () => { throw new Error('unused'); },
    steerSession: async () => { throw new Error('unused'); },
    abortSession: async () => undefined,
    listPendingPermissions: () => [],
    respondPermission: async () => { throw new Error('unused'); },
    createTaskHandoff: async () => { throw new Error('unused'); },
    listTaskHandoffs: () => [],
    listRoutines: () => [],
    createRoutine: async () => { throw new Error('unused'); },
    updateRoutine: async () => { throw new Error('unused'); },
    deleteRoutine: async () => ({ deleted: false }),
    triggerRoutineNow: async () => { throw new Error('unused'); },
    scanImports: async () => [],
    executeImport: async () => { throw new Error('unused'); },
    getSettings: () => settingsStore.getSettings(),
    updateSettings: async (input: UpdateWorkbenchSettingsInput) => settingsStore.updateSettings(input),
    close: async () => undefined,
    store,
  } as unknown as DaemonServiceFacade;
}

async function withSearchServer(
  password: string,
  run: (ctx: { port: number; store: DaemonSqliteStore; settingsStore: WorkbenchSettingsStore }) => Promise<void>,
): Promise<void> {
  const dir = makeTempDir('scoped-search-http-');
  const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
  seedMessages(store);
  const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
  settingsStore.updateSettings({
    remoteAccess: { allowedDomains: ['mbot.example.com'], publicBaseUrl: 'https://mbot.example.com', password },
  });
  const server = createDaemonHttpServer(createSearchFacade(store, settingsStore, dir), {
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    webUiDistDir: false,
  });
  const addr = await server.start();
  try {
    await run({ port: addr.port, store, settingsStore });
  } finally {
    await server.stop();
    store.db.close();
  }
}

function searchIds(json: Record<string, unknown>): string[] {
  const data = json.data as { matches: Array<{ messageId: string }> };
  return data.matches.map((m) => m.messageId);
}

function errorCode(json: Record<string, unknown>): string {
  return (json.error as { code: string }).code;
}

describe('scoped-message-search', () => {
  it('matches Chinese and literal punctuation strings while isolating main, thread, and conversations', () => {
    const store = new DaemonSqliteStore(':memory:');
    seedMessages(store);

    const mainCjk = searchScopedMessagesInDb(store.db, { conversationId: 'conv_a', threadId: null, query: '远程解锁' });
    assert.equal(mainCjk.totalOccurrences, 2);
    assert.deepEqual(mainCjk.matches.map((m) => m.messageId), ['msg_a1', 'msg_a4']);

    const threadCjk = searchScopedMessagesInDb(store.db, { conversationId: 'conv_a', threadId: 'thr_a1', query: '远程解锁' });
    assert.equal(threadCjk.totalOccurrences, 1);
    assert.deepEqual(threadCjk.matches.map((m) => m.messageId), ['msg_t1']);

    for (const literal of ['foo.bar()', '100%', 'a_b', '[ERROR]', 'C++']) {
      const res = searchScopedMessagesInDb(store.db, { conversationId: 'conv_a', threadId: null, query: literal });
      assert.ok(res.matches.length >= 1, `Expected literal match for ${literal}`);
      assert.equal(res.matches[0]?.messageId, 'msg_a1');
    }

    const noReply = searchScopedMessagesInDb(store.db, { conversationId: 'conv_a', threadId: null, query: 'NO_REPLY' });
    assert.equal(noReply.matches.length, 0);

    const blank = searchScopedMessagesInDb(store.db, { conversationId: 'conv_a', threadId: null, query: '   ' });
    assert.equal(blank.matches.length, 0);
  });

  it('isolates kind: dm scoped search over HTTP + SQLite for CJK and literal queries', async () => {
    await withSearchServer('master-password', async ({ port, store }) => {
      assert.equal(store.getConversation('conv_dm')?.kind, 'dm');
      const auth = { Authorization: 'Bearer master-password' };

      const dmCjk = await rawHttpRequest({
        port,
        path: `/api/conversations/conv_dm/messages?q=${encodeURIComponent('远程解锁')}`,
        headers: auth,
      });
      assert.equal(dmCjk.status, 200);
      assert.equal((dmCjk.json.data as { totalOccurrences: number }).totalOccurrences, 2);
      assert.deepEqual(searchIds(dmCjk.json), ['msg_dm1', 'msg_dm2']);

      for (const literal of ['foo.bar()', '100%', 'a_b', '[ERROR]', 'C++']) {
        const res = await rawHttpRequest({
          port,
          path: `/api/conversations/conv_dm/messages?q=${encodeURIComponent(literal)}`,
          headers: auth,
        });
        assert.equal(res.status, 200);
        assert.deepEqual(searchIds(res.json), ['msg_dm1']);
      }

      const dmNoReply = await rawHttpRequest({ port, path: '/api/conversations/conv_dm/messages?q=NO_REPLY', headers: auth });
      assert.equal(dmNoReply.status, 200);
      assert.deepEqual(searchIds(dmNoReply.json), []);

      for (const otherConv of ['conv_a', 'conv_b']) {
        const leaked = await rawHttpRequest({
          port,
          path: `/api/conversations/${otherConv}/messages?q=${encodeURIComponent('私有对话')}`,
          headers: auth,
        });
        assert.equal(leaked.status, 200);
        assert.deepEqual(searchIds(leaked.json), []);
      }
    });
  });

  it('enforces scoped invite isolation across main, threadId, and other conversations on GET ?q=...', async () => {
    await withSearchServer('master-password', async ({ port }) => {
      const unauth = await rawHttpRequest({ port, path: '/api/conversations/conv_a/messages?q=foo.bar()' });
      assert.equal(unauth.status, 401);
      assert.equal(errorCode(unauth.json), 'AUTH_REQUIRED');

      const issue = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/auth/invites',
        headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` },
        body: { conversationId: 'conv_a', role: 'read_only', label: 'Guest' },
      });
      assert.equal(issue.status, 201);
      const token = (issue.json.data as { token: string }).token;

      const redeem = await rawHttpRequest({ port, method: 'POST', path: '/api/auth/invites/redeem', body: { token } });
      assert.equal(redeem.status, 200);
      const cookie = String(redeem.headers['set-cookie']?.[0] ?? '').split(';')[0];

      const allowedMain = await rawHttpRequest({
        port,
        path: `/api/conversations/conv_a/messages?q=${encodeURIComponent('远程解锁')}`,
        headers: { Cookie: cookie },
      });
      assert.equal(allowedMain.status, 200);
      assert.deepEqual(searchIds(allowedMain.json), ['msg_a1', 'msg_a4']);

      const allowedThread = await rawHttpRequest({
        port,
        path: `/api/conversations/conv_a/messages?threadId=thr_a1&q=${encodeURIComponent('远程解锁')}`,
        headers: { Cookie: cookie },
      });
      assert.equal(allowedThread.status, 200);
      assert.equal((allowedThread.json.data as { threadId: string | null }).threadId, 'thr_a1');
      assert.deepEqual(searchIds(allowedThread.json), ['msg_t1']);

      for (const pathItem of [
        `/api/conversations/conv_b/messages?q=${encodeURIComponent('远程解锁')}`,
        `/api/conversations/conv_b/messages?threadId=thr_b1&q=${encodeURIComponent('远程解锁')}`,
        `/api/conversations/conv_dm/messages?q=${encodeURIComponent('远程解锁')}`,
      ]) {
        const forbidden = await rawHttpRequest({ port, path: pathItem, headers: { Cookie: cookie } });
        assert.equal(forbidden.status, 403);
        assert.equal(errorCode(forbidden.json), 'SCOPED_INVITE_FORBIDDEN');
      }
    });
  });

  it('enforces remote Bearer auth, REMOTE_PASSWORD_NOT_SET, and FORBIDDEN_HOST on ?q=...', async () => {
    await withSearchServer('master-password', async ({ port, settingsStore }) => {
      const searchPath = `/api/conversations/conv_a/messages?q=${encodeURIComponent('foo.bar()')}`;
      const missingAuth = await rawHttpRequest({ port, path: searchPath });
      assert.equal(missingAuth.status, 401);
      assert.equal(errorCode(missingAuth.json), 'AUTH_REQUIRED');

      const wrongBearer = await rawHttpRequest({ port, path: searchPath, headers: { Authorization: 'Bearer wrong-password' } });
      assert.equal(wrongBearer.status, 401);
      assert.equal(errorCode(wrongBearer.json), 'AUTH_REQUIRED');

      const nonBearer = await rawHttpRequest({ port, path: searchPath, headers: { Authorization: 'Basic dXNlcjpwYXNz' } });
      assert.equal(nonBearer.status, 401);
      assert.equal(errorCode(nonBearer.json), 'AUTH_REQUIRED');

      const validBearer = await rawHttpRequest({ port, path: searchPath, headers: { Authorization: 'Bearer master-password' } });
      assert.equal(validBearer.status, 200);
      assert.deepEqual(searchIds(validBearer.json), ['msg_a1', 'msg_a4']);

      const badHost = await rawHttpRequest({
        port,
        path: searchPath,
        headers: { Host: 'evil.example.com', Authorization: 'Bearer master-password' },
      });
      assert.equal(badHost.status, 403);
      assert.equal(errorCode(badHost.json), 'FORBIDDEN_HOST');

      const badForwardedHost = await rawHttpRequest({
        port,
        path: searchPath,
        headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-Host': 'evil.example.com', Authorization: 'Bearer master-password' },
      });
      assert.equal(badForwardedHost.status, 403);
      assert.equal(errorCode(badForwardedHost.json), 'FORBIDDEN_HOST');

      settingsStore.updateSettings({ remoteAccess: { password: '' } });
      const noPwd = await rawHttpRequest({ port, path: searchPath, headers: { Authorization: 'Bearer master-password' } });
      assert.equal(noPwd.status, 403);
      assert.equal(errorCode(noPwd.json), 'REMOTE_PASSWORD_NOT_SET');

      const localOk = await rawHttpRequest({
        port,
        path: searchPath,
        headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` },
      });
      assert.equal(localOk.status, 200);
      assert.deepEqual(searchIds(localOk.json), ['msg_a1', 'msg_a4']);
    });
  });
});
