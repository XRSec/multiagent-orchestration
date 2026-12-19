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

function seedMessages(store: DaemonSqliteStore): void {
  const now = '2026-12-19T00:00:00.000Z';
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
  store.appendMessage({
    id: 'msg_a2',
    streamSeq: 2,
    conversationId: 'conv_a',
    senderKind: 'partner',
    senderId: 'p1',
    content: 'NO_REPLY',
  });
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

  const thr = store.createThread({ id: 'thr_a1', conversationId: 'conv_a', threadRootId: rootA.id, title: 'Topic 1' });
  store.appendMessage({
    id: 'msg_t1',
    streamSeq: 5,
    conversationId: 'conv_a',
    threadId: thr.id,
    senderKind: 'user',
    senderId: 'human',
    content: 'Thread only 远程解锁 token foo.bar()',
  });
  store.appendMessage({
    id: 'msg_b1',
    streamSeq: 6,
    conversationId: 'conv_b',
    senderKind: 'user',
    senderId: 'human',
    content: 'Conv B secret 远程解锁 foo.bar()',
  });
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

  it('enforces remote auth and scoped invite isolation on GET /api/conversations/:id/messages?q=...', async () => {
    const dir = makeTempDir('scoped-search-http-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    seedMessages(store);
    const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    settingsStore.updateSettings({
      remoteAccess: {
        allowedDomains: ['mbot.example.com'],
        publicBaseUrl: 'https://mbot.example.com',
        password: 'master-password',
      },
    });
    const server = createDaemonHttpServer(createSearchFacade(store, settingsStore, dir), {
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      webUiDistDir: false,
    });
    const addr = await server.start();
    try {
      const unauth = await rawHttpRequest({ port: addr.port, path: '/api/conversations/conv_a/messages?q=foo.bar()' });
      assert.equal(unauth.status, 401);

      const issue = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites',
        headers: { Host: `127.0.0.1:${addr.port}`, Origin: `http://127.0.0.1:${addr.port}` },
        body: { conversationId: 'conv_a', role: 'read_only', label: 'Guest' },
      });
      assert.equal(issue.status, 201);
      const token = ((issue.json.data as { token: string }).token);

      const redeem = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites/redeem',
        body: { token },
      });
      assert.equal(redeem.status, 200);
      const cookie = String(redeem.headers['set-cookie']?.[0] ?? '').split(';')[0];

      const allowed = await rawHttpRequest({
        port: addr.port,
        path: `/api/conversations/conv_a/messages?q=${encodeURIComponent('远程解锁')}`,
        headers: { Cookie: cookie },
      });
      assert.equal(allowed.status, 200);
      const allowedData = allowed.json.data as { matches: Array<{ messageId: string }> };
      assert.deepEqual(allowedData.matches.map((m) => m.messageId), ['msg_a1', 'msg_a4']);

      const forbidden = await rawHttpRequest({
        port: addr.port,
        path: `/api/conversations/conv_b/messages?q=${encodeURIComponent('远程解锁')}`,
        headers: { Cookie: cookie },
      });
      assert.equal(forbidden.status, 403);
      assert.equal((forbidden.json.error as { code: string }).code, 'SCOPED_INVITE_FORBIDDEN');
    } finally {
      await server.stop();
      store.db.close();
    }
  });
});
