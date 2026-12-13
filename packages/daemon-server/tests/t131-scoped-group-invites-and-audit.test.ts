/**
 * Purpose: Automated verification suite for Track T131 scoped single-group invite links and remote session audit/bulk-revoke.
 * Context: Tests GroupInviteStore SHA-256 + timing-safe lookup, RemoteAuthSessionStore scope & revokeOtherSessions, enforceScopedSessionRoute, and HTTP routes.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t131-scoped-group-invites-and-audit.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  type DaemonServiceFacade,
  type PostConversationMessageInput,
  type UpdateWorkbenchSettingsInput,
} from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { GroupInviteStore } from '../src/http/group-invite-store.ts';
import { enforceScopedSessionRoute } from '../src/http/remote-access-guard.ts';
import { RemoteAuthSessionStore } from '../src/http/remote-auth-store.ts';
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

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = body ? (JSON.parse(body) as Record<string, unknown>) : {};
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookie: string | string[] | undefined): string {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(first, 'Expected Set-Cookie header');
  return first.split(';')[0];
}

function createFakeFacade(settingsStore: WorkbenchSettingsStore, stateDir: string): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: 0,
      partnerCount: 0,
      stateDir,
      broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 },
    }),
    getSettings: () => settingsStore.getSettings(),
    updateSettings: (input: UpdateWorkbenchSettingsInput) => settingsStore.updateSettings(input),
    listPartners: () => [],
    listConversations: () => [],
    getConversation: (id: string) =>
      id === 'conv_a' || id === 'conv_b'
        ? {
            id,
            kind: 'group',
            title: `Group ${id}`,
            replyMode: 'mentioned',
            cwd: stateDir,
            keepAlive: true,
            members: [],
            archivedAt: null,
            trashedAt: null,
            createdAt: '2026-12-13T00:00:00.000Z',
            updatedAt: '2026-12-13T00:00:00.000Z',
          }
        : undefined,
    listPendingPermissions: () => [],
    listMessages: () => [],
    postMessage: async (input: PostConversationMessageInput) => ({
      userMessage: {
        rowId: 1,
        id: 'msg_1',
        streamSeq: 1,
        conversationId: input.conversationId,
        threadId: null,
        senderKind: 'user',
        senderId: 'guest',
        content: input.content ?? '',
        mentions: [],
        createdAt: '2026-12-13T00:00:00.000Z',
      },
      dispatches: [],
    }),
    getConversationBlackboard: (conversationId: string) => ({
      conversationId,
      revision: 1,
      distillMode: 'auto',
      entries: [],
      affairs: [],
      digests: { global: [], workspace: [], group: [] },
      updatedAt: '2026-12-13T00:00:00.000Z',
    }),
    askSideQuestion: async (conversationId: string, body: { question: string }) => ({
      conversationId,
      answer: `Ack: ${body.question}`,
      citations: [],
    }),
  } as unknown as DaemonServiceFacade;
}

describe('Track T131: Scoped Single-Group Invites & Active Session Audit/Bulk-Revoke', () => {
  it('persists hashed tokens, enforces TTL/maxUses/revocation, and reloads cleanly in GroupInviteStore', () => {
    const dir = makeTempDir('t131-invites-');
    let clockMs = Date.UTC(2026, 11, 13, 0, 0, 0);
    const store = new GroupInviteStore({ stateDir: dir, now: () => clockMs });

    const issued = store.createInvite({
      conversationId: 'conv_alpha',
      role: 'read_only',
      ttlMinutes: 10,
      maxUses: 2,
      label: 'External Reviewer',
    });
    assert.ok(issued.token.length >= 24);
    assert.equal(issued.invite.conversationId, 'conv_alpha');
    assert.equal(issued.invite.role, 'read_only');
    assert.equal(issued.invite.usedCount, 0);
    assert.equal(issued.invite.maxUses, 2);

    const diskPath = path.join(dir, 'group-invites.json');
    assert.equal(fs.existsSync(diskPath), true);
    const rawDisk = fs.readFileSync(diskPath, 'utf8');
    assert.equal(rawDisk.includes(issued.token), false, 'Plaintext invite token must never be persisted');
    assert.equal(fs.statSync(diskPath).mode & 0o777, 0o600);

    assert.equal(store.listInvites().length, 1);
    assert.equal(store.listInvites('conv_alpha').length, 1);
    assert.equal(store.listInvites('conv_beta').length, 0);

    const wrongRedeem = store.redeemInvite('invalid-token-value');
    assert.deepEqual(wrongRedeem, { ok: false, reason: 'INVITE_NOT_FOUND' });

    const r1 = store.redeemInvite(issued.token);
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.invite.usedCount, 1);

    const r2 = store.redeemInvite(issued.token);
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.invite.usedCount, 2);

    const r3 = store.redeemInvite(issued.token);
    assert.deepEqual(r3, { ok: false, reason: 'INVITE_EXHAUSTED' });

    // Reload from disk preserves usedCount
    const reloaded = new GroupInviteStore({ stateDir: dir, now: () => clockMs });
    assert.equal(reloaded.listInvites('conv_alpha')[0]?.usedCount, 2);
    assert.deepEqual(reloaded.redeemInvite(issued.token), { ok: false, reason: 'INVITE_EXHAUSTED' });

    // Expiry check via clock advance
    const expIssued = reloaded.createInvite({ conversationId: 'conv_alpha', role: 'collaborator', ttlMinutes: 5, maxUses: 5 });
    clockMs += 5 * 60_000 + 1;
    assert.deepEqual(reloaded.redeemInvite(expIssued.token), { ok: false, reason: 'INVITE_EXPIRED' });
    assert.equal(reloaded.listInvites('conv_alpha').some((item) => item.id === expIssued.invite.id), false);

    // Revocation check
    const revIssued = reloaded.createInvite({ conversationId: 'conv_beta', role: 'collaborator', ttlMinutes: 60, maxUses: 3 });
    assert.equal(reloaded.revokeInvite(revIssued.invite.id), true);
    assert.equal(reloaded.revokeInvite(revIssued.invite.id), false);
    assert.deepEqual(reloaded.redeemInvite(revIssued.token), { ok: false, reason: 'INVITE_REVOKED' });
    assert.equal(reloaded.listInvites('conv_beta').length, 0);
  });

  it('persists session scope and revokes other sessions in RemoteAuthSessionStore', () => {
    const dir = makeTempDir('t131-sessions-');
    let clockMs = Date.UTC(2026, 11, 13, 1, 0, 0);
    const authStore = new RemoteAuthSessionStore({ stateDir: dir, now: () => clockMs });

    const inv = authStore.invites.createInvite({ conversationId: 'conv_a', role: 'read_only' });
    assert.equal(path.basename(authStore.invites.filePath ?? ''), 'group-invites.json');

    const ownerSess = authStore.createSession({ userAgent: 'macOS Safari', remoteIp: '198.51.100.10' });
    const guestSess = authStore.createSession({
      userAgent: 'iPhone Safari',
      remoteIp: '198.51.100.20',
      scope: { conversationId: 'conv_a', role: 'read_only', inviteId: inv.invite.id },
    });
    const otherOwnerSess = authStore.createSession({ userAgent: 'Linux Chrome', remoteIp: '198.51.100.30' });

    const reloaded = new RemoteAuthSessionStore({ stateDir: dir, now: () => clockMs });
    const summaries = reloaded.listSessions(ownerSess.id);
    assert.equal(summaries.length, 3);
    const guestSummary = summaries.find((s) => s.id === guestSess.id);
    assert.deepEqual(guestSummary?.scope, { conversationId: 'conv_a', role: 'read_only', inviteId: inv.invite.id });

    const revoked = reloaded.revokeOtherSessions(ownerSess.id);
    assert.equal(revoked, 2);
    assert.ok(reloaded.validateSessionToken(ownerSess.token));
    assert.equal(reloaded.validateSessionToken(guestSess.token), null);
    assert.equal(reloaded.validateSessionToken(otherOwnerSess.token), null);
    assert.equal(reloaded.revokeOtherSessions(ownerSess.id), 0);
  });

  it('enforces scoped route rules accurately for read_only and collaborator roles', () => {
    const readOnly = { conversationId: 'conv_a', role: 'read_only' as const, inviteId: 'inv_1' };
    const collab = { conversationId: 'conv_a', role: 'collaborator' as const, inviteId: 'inv_2' };

    for (const p of ['/api/auth/status', '/api/auth/logout', '/api/auth/sse-ticket', '/api/health']) {
      assert.deepEqual(enforceScopedSessionRoute('POST', p, readOnly), { allowed: true });
      assert.deepEqual(enforceScopedSessionRoute('GET', p, collab), { allowed: true });
    }
    assert.deepEqual(enforceScopedSessionRoute('GET', '/api/events', readOnly), { allowed: true });

    for (const p of ['/api/conversations/conv_a', '/api/conversations/conv_a/messages', '/api/conversations/conv_a/blackboard']) {
      assert.deepEqual(enforceScopedSessionRoute('GET', p, readOnly), { allowed: true });
      assert.deepEqual(enforceScopedSessionRoute('GET', p, collab), { allowed: true });
    }

    const roMsg = enforceScopedSessionRoute('POST', '/api/conversations/conv_a/messages', readOnly);
    assert.equal(roMsg.allowed, false);
    if (!roMsg.allowed) assert.equal(roMsg.code, 'SCOPED_INVITE_READ_ONLY');

    const roBtw = enforceScopedSessionRoute('POST', '/api/conversations/conv_a/btw', readOnly);
    assert.equal(roBtw.allowed, false);
    if (!roBtw.allowed) assert.equal(roBtw.code, 'SCOPED_INVITE_READ_ONLY');

    assert.deepEqual(enforceScopedSessionRoute('POST', '/api/conversations/conv_a/messages', collab), { allowed: true });
    assert.deepEqual(enforceScopedSessionRoute('POST', '/api/conversations/conv_a/btw', collab), { allowed: true });

    for (const forbidden of [
      { m: 'GET', p: '/api/conversations/conv_b' },
      { m: 'GET', p: '/api/conversations/conv_b/messages' },
      { m: 'GET', p: '/api/settings' },
      { m: 'GET', p: '/api/partners' },
      { m: 'GET', p: '/api/auth/invites' },
      { m: 'GET', p: '/api/runtime/status' },
      { m: 'GET', p: '/api/workspaces/dirs' },
    ]) {
      const res = enforceScopedSessionRoute(forbidden.m, forbidden.p, collab);
      assert.equal(res.allowed, false, `Expected ${forbidden.m} ${forbidden.p} to be forbidden`);
      if (!res.allowed) assert.equal(res.code, 'SCOPED_INVITE_FORBIDDEN');
    }
  });

  it('enforces scoped guest invite routes and bulk revoke-others over HTTP', async () => {
    const dir = makeTempDir('t131-http-');
    const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    settingsStore.updateSettings({
      remoteAccess: {
        allowedDomains: ['mbot.example.com'],
        publicBaseUrl: 'https://mbot.example.com',
        password: 'master-password',
      },
    });
    const server = createDaemonHttpServer(createFakeFacade(settingsStore, dir), {
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      webUiDistDir: false,
    });
    const addr = await server.start();

    try {
      // 1. Issue read_only and collaborator invites from local loopback
      const roIssue = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites',
        body: { conversationId: 'conv_a', role: 'read_only', ttlMinutes: 60, maxUses: 2, label: 'Reader' },
      });
      assert.equal(roIssue.status, 201);
      const roData = roIssue.json.data as { token: string; invitePath: string; inviteUrl: string | null; invite: { id: string } };
      assert.ok(roData.token.length >= 8);
      assert.equal(roData.inviteUrl, `https://mbot.example.com${roData.invitePath}`);

      const collabIssue = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites',
        body: { conversationId: 'conv_a', role: 'collaborator', ttlMinutes: 60, maxUses: 1 },
      });
      assert.equal(collabIssue.status, 201);
      const collabData = collabIssue.json.data as { token: string; invite: { id: string } };

      const listed = await rawHttpRequest({ port: addr.port, path: '/api/auth/invites?conversationId=conv_a' });
      assert.equal(listed.status, 200);
      assert.equal((listed.json.data as unknown[]).length, 2);

      // 2. Redeem read_only invite remotely (exempt endpoint, sets scoped HttpOnly cookie)
      const roRedeem = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites/redeem',
        headers: { Host: 'mbot.example.com', 'User-Agent': 'Guest Reader' },
        body: { token: roData.token },
      });
      assert.equal(roRedeem.status, 200);
      const roCookie = extractCookiePair(roRedeem.headers['set-cookie']);
      assert.deepEqual((roRedeem.json.data as { session: { scope: unknown } }).session.scope, {
        conversationId: 'conv_a',
        role: 'read_only',
        inviteId: roData.invite.id,
      });

      // Read allowed routes on conv_a -> 200
      for (const p of ['/api/conversations/conv_a', '/api/conversations/conv_a/messages', '/api/conversations/conv_a/blackboard']) {
        const res = await rawHttpRequest({ port: addr.port, path: p, headers: { Host: 'mbot.example.com', Cookie: roCookie } });
        assert.equal(res.status, 200, `Expected 200 on ${p}`);
      }

      // Mutation on conv_a -> 403 SCOPED_INVITE_READ_ONLY
      const roPost = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/conversations/conv_a/messages',
        headers: { Host: 'mbot.example.com', Cookie: roCookie },
        body: { content: 'Should fail' },
      });
      assert.equal(roPost.status, 403);
      assert.equal((roPost.json.error as { code: string }).code, 'SCOPED_INVITE_READ_ONLY');

      // Other conversation / settings / invites -> 403 SCOPED_INVITE_FORBIDDEN
      for (const p of ['/api/conversations/conv_b', '/api/settings', '/api/partners', '/api/auth/invites']) {
        const res = await rawHttpRequest({ port: addr.port, path: p, headers: { Host: 'mbot.example.com', Cookie: roCookie } });
        assert.equal(res.status, 403, `Expected 403 on ${p}`);
        assert.equal((res.json.error as { code: string }).code, 'SCOPED_INVITE_FORBIDDEN');
      }

      // 3. Redeem collaborator invite -> POST messages & btw succeed on conv_a, other routes forbidden
      const collabRedeem = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites/redeem',
        headers: { Host: 'mbot.example.com', 'User-Agent': 'Guest Collab' },
        body: { token: collabData.token },
      });
      assert.equal(collabRedeem.status, 200);
      const collabCookie = extractCookiePair(collabRedeem.headers['set-cookie']);

      const collabPost = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/conversations/conv_a/messages',
        headers: { Host: 'mbot.example.com', Cookie: collabCookie },
        body: { content: 'Hello from collaborator' },
      });
      assert.equal(collabPost.status, 200);

      const collabBtw = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/conversations/conv_a/btw',
        headers: { Host: 'mbot.example.com', Cookie: collabCookie },
        body: { question: 'Status check?' },
      });
      assert.equal(collabBtw.status, 200);

      const collabSettings = await rawHttpRequest({
        port: addr.port,
        path: '/api/settings',
        headers: { Host: 'mbot.example.com', Cookie: collabCookie },
      });
      assert.equal(collabSettings.status, 403);
      assert.equal((collabSettings.json.error as { code: string }).code, 'SCOPED_INVITE_FORBIDDEN');

      // 4. Master login + DELETE /api/auth/sessions revokes others while keeping current session
      const masterLogin = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: 'mbot.example.com', 'User-Agent': 'Owner Browser' },
        body: { password: 'master-password' },
      });
      assert.equal(masterLogin.status, 200);
      const ownerCookie = extractCookiePair(masterLogin.headers['set-cookie']);
      const ownerSessionId = (masterLogin.json.data as { session: { id: string } }).session.id;

      const bulkRevoke = await rawHttpRequest({
        port: addr.port,
        method: 'DELETE',
        path: '/api/auth/sessions',
        headers: { Host: 'mbot.example.com', Cookie: ownerCookie },
      });
      assert.equal(bulkRevoke.status, 200);
      assert.deepEqual(bulkRevoke.json.data, { revokedCount: 2, keptSessionId: ownerSessionId });

      // Owner session still works; guest sessions now return 401
      const ownerPartners = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: 'mbot.example.com', Cookie: ownerCookie },
      });
      assert.equal(ownerPartners.status, 200);

      const revokedGuest = await rawHttpRequest({
        port: addr.port,
        path: '/api/conversations/conv_a',
        headers: { Host: 'mbot.example.com', Cookie: roCookie },
      });
      assert.equal(revokedGuest.status, 401);

      // 5. Revoke remaining invite -> subsequent redeem fails with INVITE_REVOKED
      const revokeInv = await rawHttpRequest({
        port: addr.port,
        method: 'DELETE',
        path: `/api/auth/invites/${encodeURIComponent(roData.invite.id)}`,
      });
      assert.equal(revokeInv.status, 200);
      assert.equal((revokeInv.json.data as { revoked: boolean }).revoked, true);

      const postRevokeRedeem = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/invites/redeem',
        headers: { Host: 'mbot.example.com' },
        body: { token: roData.token },
      });
      assert.equal(postRevokeRedeem.status, 401);
      assert.equal((postRevokeRedeem.json.error as { code: string }).code, 'INVITE_REVOKED');
    } finally {
      await server.stop();
    }
  });
});
