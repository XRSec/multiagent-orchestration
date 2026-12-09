/**
 * Purpose: Unit and HTTP/SSE integration tests for Track T36 group settings and membership management.
 * Context: Exercises ConversationMemberStore, GroupSettingsService, and HTTP routes PATCH group-settings / POST+PATCH+DELETE members.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t36-group-settings.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  GroupSettingsError,
  createMbotDaemon,
  DaemonSqliteStore,
  type ConversationRecord,
  type DaemonStreamEnvelope,
} from '../src/index.ts';
import { ConversationMemberStore } from '../src/db/conversation-member-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writePartnerManifest(partnersRootDir: string, id: string, defaultHarness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Test partner ${id}`,
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createStubHarness(harness: HarnessId, closedSessions: string[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `stub_${harness}_${request.artifact.partnerId}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let state: 'idle' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const id = turnId ?? `turn_${seq}`;
          const ts = new Date().toISOString();
          for (const listener of listeners) {
            listener({ seq: 1, kind: 'turn_started', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            listener({ seq: 2, kind: 'text_delta', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            listener({ seq: 3, kind: 'turn_completed', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          }
          return { turnId: id };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {
          state = 'closed';
          closedSessions.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw) as Record<string, unknown> });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSseReader(baseUrl: string): Promise<{ events: DaemonStreamEnvelope[]; close: () => void }> {
  return new Promise((resolve, reject) => {
    const events: DaemonStreamEnvelope[] = [];
    const req = http.get(new URL('/api/events', baseUrl), (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLines = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());
          if (dataLines.length === 0) continue;
          events.push(JSON.parse(dataLines.join('\n')) as DaemonStreamEnvelope);
        }
      });
      resolve({
        events,
        close: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

async function waitForEvent(
  events: readonly DaemonStreamEnvelope[],
  predicate: (ev: DaemonStreamEnvelope) => boolean,
  timeoutMs = 2000,
): Promise<DaemonStreamEnvelope> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for SSE event');
}

describe('ConversationMemberStore unit tests', () => {
  it('updates group title/replyMode and rejects dm or missing conversations', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const memberStore = new ConversationMemberStore(store);

    const now = new Date().toISOString();
    store.createConversation({
      id: 'grp-1',
      kind: 'group',
      title: 'Original',
      replyMode: 'mentioned',
      cwd: '/tmp/grp-1',
      keepAlive: true,
      members: [{ conversationId: 'grp-1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'dm-1',
      kind: 'dm',
      title: 'DM',
      replyMode: 'all',
      cwd: '/tmp/dm-1',
      keepAlive: true,
      members: [{ conversationId: 'dm-1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });

    const updated = memberStore.updateGroupSettings('grp-1', { title: 'Renamed Group', replyMode: 'all' });
    assert.equal(updated.title, 'Renamed Group');
    assert.equal(updated.replyMode, 'all');

    assert.throws(
      () => memberStore.updateGroupSettings('dm-1', { title: 'Nope' }),
      (err: unknown) => err instanceof GroupSettingsError && err.status === 400,
    );
    assert.throws(
      () => memberStore.updateGroupSettings('missing', { title: 'Nope' }),
      (err: unknown) => err instanceof GroupSettingsError && err.status === 404,
    );
  });

  it('handles addMember idempotency, lead swapping, role updates, deterministic succession, and LAST_MEMBER_FORBIDDEN', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const memberStore = new ConversationMemberStore(store);
    const now = new Date().toISOString();

    store.createConversation({
      id: 'grp-2',
      kind: 'group',
      title: 'Team',
      replyMode: 'mentioned',
      cwd: '/tmp/grp-2',
      keepAlive: true,
      members: [
        { conversationId: 'grp-2', partnerId: 'p-lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'grp-2', partnerId: 'p-spec-a', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });

    // Idempotent duplicate add
    const dup = memberStore.addMember('grp-2', { partnerId: 'p-spec-a', harness: 'agy' });
    assert.equal(dup.added, false);
    assert.equal(dup.conversation.members.length, 2);

    // Add new member as lead -> swaps prior lead to specialist
    const addedLead = memberStore.addMember('grp-2', { partnerId: 'p-spec-b', harness: 'claude-code', role: 'lead' });
    assert.equal(addedLead.added, true);
    assert.equal(addedLead.conversation.members.find((m) => m.partnerId === 'p-spec-b')?.role, 'lead');
    assert.equal(addedLead.conversation.members.find((m) => m.partnerId === 'p-lead')?.role, 'specialist');

    // Demoting sole lead promotes lowest-position remaining member (p-lead at pos 0)
    const demoted = memberStore.updateMember('grp-2', 'p-spec-b', { role: 'specialist' });
    assert.equal(demoted.conversation.members.find((m) => m.partnerId === 'p-spec-b')?.role, 'specialist');
    assert.equal(demoted.conversation.members.find((m) => m.partnerId === 'p-lead')?.role, 'lead');

    // Remove sole lead (p-lead) -> promotes lowest-position remaining member (p-spec-a at pos 1)
    const afterLeadRemoved = memberStore.removeMember('grp-2', 'p-lead');
    assert.equal(afterLeadRemoved.members.length, 2);
    assert.equal(afterLeadRemoved.members.find((m) => m.partnerId === 'p-spec-a')?.role, 'lead');

    // Remove specialist p-spec-b -> leaves 1 member (p-spec-a)
    const oneLeft = memberStore.removeMember('grp-2', 'p-spec-b');
    assert.equal(oneLeft.members.length, 1);

    // Remove last member -> throws 400 LAST_MEMBER_FORBIDDEN
    assert.throws(
      () => memberStore.removeMember('grp-2', 'p-spec-a'),
      (err: unknown) => err instanceof GroupSettingsError && err.status === 400 && err.code === 'LAST_MEMBER_FORBIDDEN',
    );
  });
});

describe('Track T36 Group Settings HTTP + SSE integration', () => {
  it('supports PATCH group-settings, POST/PATCH/DELETE members with SSE broadcasts, session cleanup, and LAST_MEMBER_FORBIDDEN', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t36-http-'));
    tempDirs.push(root);
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartnerManifest(partnersRootDir, 'alpha', 'agy');
    writePartnerManifest(partnersRootDir, 'beta', 'claude-code');
    writePartnerManifest(partnersRootDir, 'gamma', 'agy');

    const closedSessions: string[] = [];
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      adapters: {
        agy: createStubHarness('agy', closedSessions),
        'claude-code': createStubHarness('claude-code', closedSessions),
      },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    const sse = await openSseReader(addr.baseUrl);
    cleanups.push(() => sse.close());

    // Create a group conversation and a DM conversation
    const groupCreate = await httpJson(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'Initial Group',
      replyMode: 'mentioned',
      cwd: root,
      members: [
        { partnerId: 'alpha', role: 'lead' },
        { partnerId: 'beta', role: 'specialist' },
      ],
    });
    assert.equal(groupCreate.status, 201);
    const groupId = (groupCreate.json.data as ConversationRecord).id;

    const dmCreate = await httpJson(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'dm',
      title: 'Private DM',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    assert.equal(dmCreate.status, 201);
    const dmId = (dmCreate.json.data as ConversationRecord).id;

    // 1. PATCH /api/conversations/:id/group-settings
    const patchSettings = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {
      title: 'Updated Squad',
      replyMode: 'all',
    });
    assert.equal(patchSettings.status, 200);
    const patchedConv = patchSettings.json.data as ConversationRecord;
    assert.equal(patchedConv.title, 'Updated Squad');
    assert.equal(patchedConv.replyMode, 'all');

    const sseAfterPatch = await waitForEvent(
      sse.events,
      (ev) => ev?.payload?.type === 'conversation_upserted' && ev.payload.conversation.title === 'Updated Squad',
    );
    assert.equal(sseAfterPatch.conversationId, groupId);

    // Reject DM conversation and empty body
    const dmPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${dmId}/group-settings`, { title: 'Bad' });
    assert.equal(dmPatch.status, 400);
    const emptyPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {});
    assert.equal(emptyPatch.status, 400);

    // 2. POST /api/conversations/:id/members (registered + dynamic reload + duplicate + unknown 404)
    const addGamma = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/members`, {
      partnerId: 'gamma',
      role: 'specialist',
    });
    assert.equal(addGamma.status, 200);
    assert.equal((addGamma.json.data as ConversationRecord).members.length, 3);
    await waitForEvent(
      sse.events,
      (ev) => ev?.payload?.type === 'conversation_upserted' && ev.payload.conversation.members.some((m) => m.partnerId === 'gamma'),
    );

    // Dynamic manifest added after startup triggers reloadPartners() once
    writePartnerManifest(partnersRootDir, 'delta', 'claude-code');
    const addDelta = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/members`, {
      partnerId: 'delta',
    });
    assert.equal(addDelta.status, 200);
    const deltaMember = (addDelta.json.data as ConversationRecord).members.find((m) => m.partnerId === 'delta');
    assert.equal(deltaMember?.harness, 'claude-code');
    assert.equal(deltaMember?.role, 'specialist');

    // Duplicate add is idempotent
    const dupGamma = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/members`, { partnerId: 'gamma' });
    assert.equal(dupGamma.status, 200);
    assert.equal((dupGamma.json.data as ConversationRecord).members.length, 4);

    // Unknown partner returns 404
    const unknownAdd = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/members`, { partnerId: 'ghost-partner' });
    assert.equal(unknownAdd.status, 404);

    // 3. PATCH /api/conversations/:id/members/:partnerId
    const promoteBeta = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/members/beta`, {
      role: 'lead',
      harness: 'agy',
    });
    assert.equal(promoteBeta.status, 200);
    const betaPromotedConv = promoteBeta.json.data as ConversationRecord;
    assert.equal(betaPromotedConv.members.find((m) => m.partnerId === 'beta')?.role, 'lead');
    assert.equal(betaPromotedConv.members.find((m) => m.partnerId === 'beta')?.harness, 'agy');
    assert.equal(betaPromotedConv.members.find((m) => m.partnerId === 'alpha')?.role, 'specialist');

    // Demoting sole lead (beta) promotes lowest-position remaining member (alpha)
    const demoteBeta = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/members/beta`, {
      role: 'specialist',
    });
    assert.equal(demoteBeta.status, 200);
    const betaDemotedConv = demoteBeta.json.data as ConversationRecord;
    assert.equal(betaDemotedConv.members.find((m) => m.partnerId === 'beta')?.role, 'specialist');
    assert.equal(betaDemotedConv.members.find((m) => m.partnerId === 'alpha')?.role, 'lead');

    // Open a pooled session for gamma via postMessage, then remove gamma and confirm session closed best-effort
    const msgRes = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/messages`, {
      content: '@gamma ping',
    });
    assert.equal(msgRes.status, 200);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).some((s) => s.partnerId === 'gamma'), true);

    // 4. DELETE /api/conversations/:id/members/:partnerId
    const delGamma = await httpJson(addr.baseUrl, 'DELETE', `/api/conversations/${groupId}/members/gamma`);
    assert.equal(delGamma.status, 200);
    assert.equal((delGamma.json.data as ConversationRecord).members.length, 3);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).some((s) => s.partnerId === 'gamma'), false);
    assert.ok(closedSessions.some((id) => id.includes('gamma')));

    // Delete delta (specialist)
    const delDelta = await httpJson(addr.baseUrl, 'DELETE', `/api/conversations/${groupId}/members/delta`);
    assert.equal(delDelta.status, 200);

    // Delete alpha (sole lead) -> beta automatically promoted to lead
    const delAlpha = await httpJson(addr.baseUrl, 'DELETE', `/api/conversations/${groupId}/members/alpha`);
    assert.equal(delAlpha.status, 200);
    const afterAlphaDel = delAlpha.json.data as ConversationRecord;
    assert.equal(afterAlphaDel.members.length, 1);
    assert.equal(afterAlphaDel.members[0]?.partnerId, 'beta');
    assert.equal(afterAlphaDel.members[0]?.role, 'lead');

    await waitForEvent(
      sse.events,
      (ev) =>
        ev?.payload?.type === 'conversation_upserted' &&
        ev.payload.conversation.members.length === 1 &&
        ev.payload.conversation.members[0]?.partnerId === 'beta' &&
        ev.payload.conversation.members[0]?.role === 'lead',
    );

    // Delete beta (LAST remaining member) -> HTTP 400 LAST_MEMBER_FORBIDDEN
    const delLast = await httpJson(addr.baseUrl, 'DELETE', `/api/conversations/${groupId}/members/beta`);
    assert.equal(delLast.status, 400);
    assert.equal(delLast.json.ok, false);
    assert.equal((delLast.json.error as { code?: string }).code, 'LAST_MEMBER_FORBIDDEN');
  });
});
