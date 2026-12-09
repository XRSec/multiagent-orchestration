/**
 * Purpose: HTTP route and store integration tests for Track T36 group settings and conversation member CRUD.
 * Context: Verifies PATCH /group-settings, POST/PATCH/DELETE /members, Lead promotion/swap, LAST_MEMBER_FORBIDDEN, session cleanup, and SSE conversation_upserted.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t36-group-settings-routes.test.ts`.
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
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  GroupSettingsError,
  type ConversationRecord,
  type DaemonStreamEnvelope,
} from '../src/contracts.ts';
import { ConversationMemberStore } from '../src/db/conversation-member-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createMbotDaemon } from '../src/index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t36-routes-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createStubAdapter(harness: 'agy' | 'claude-code') {
  const closedSessionIds: string[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t36_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() {
          state = 'closed';
          closedSessionIds.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
  return { adapter, closedSessionIds };
}

function writePartnerManifest(partnersRootDir: string, partnerId: string, defaultHarness: 'agy' | 'claude-code'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Test partner ${partnerId}`,
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; data?: T }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, data: json.data as T | undefined };
}

function openSseListener(baseUrl: string, conversationId: string): {
  events: DaemonStreamEnvelope[];
  close: () => void;
} {
  const events: DaemonStreamEnvelope[] = [];
  const req = http.get(`${baseUrl}/api/events?conversationId=${encodeURIComponent(conversationId)}`, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf('\n\n');
      while (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          events.push(JSON.parse(dataLine.slice(6)) as DaemonStreamEnvelope);
        }
        idx = buf.indexOf('\n\n');
      }
    });
  });
  return {
    events,
    close: () => req.destroy(),
  };
}

describe('Track T36 Pillar 1: Group Settings & Member CRUD Routes', () => {
  it('verifies ConversationMemberStore lead promotion, demotion, and LAST_MEMBER_FORBIDDEN invariants', () => {
    const store = new DaemonSqliteStore(':memory:');
    try {
      const memberStore = new ConversationMemberStore(store);
      const now = new Date().toISOString();
      store.createConversation({
        id: 'conv_unit_1',
        kind: 'group',
        title: 'Unit Group',
        replyMode: 'mentioned',
        cwd: os.tmpdir(),
        keepAlive: false,
        members: [
          { conversationId: 'conv_unit_1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        ],
        createdAt: now,
        updatedAt: now,
      });

      const added = memberStore.addMember('conv_unit_1', { partnerId: 'beta', harness: 'claude-code' });
      assert.equal(added.added, true);
      assert.equal(added.conversation.members.length, 2);

      // Idempotent duplicate add with role promotion
      const dupLead = memberStore.addMember('conv_unit_1', { partnerId: 'beta', harness: 'claude-code', role: 'lead' });
      assert.equal(dupLead.added, false);
      assert.equal(dupLead.conversation.members.find((m) => m.partnerId === 'beta')?.role, 'lead');
      assert.equal(dupLead.conversation.members.find((m) => m.partnerId === 'alpha')?.role, 'specialist');

      // Demoting sole lead promotes remaining lowest-position member
      const demoted = memberStore.updateMember('conv_unit_1', 'beta', { role: 'specialist' });
      assert.equal(demoted.conversation.members.find((m) => m.partnerId === 'alpha')?.role, 'lead');
      assert.equal(demoted.conversation.members.find((m) => m.partnerId === 'beta')?.role, 'specialist');

      const oneLeft = memberStore.removeMember('conv_unit_1', 'beta');
      assert.equal(oneLeft.members.length, 1);

      assert.throws(
        () => memberStore.removeMember('conv_unit_1', 'alpha'),
        (err: unknown) => err instanceof GroupSettingsError && err.status === 400 && err.code === 'LAST_MEMBER_FORBIDDEN',
      );
    } finally {
      store.close();
    }
  });

  it('serves HTTP group-settings & member CRUD routes, swaps Lead, enforces LAST_MEMBER_FORBIDDEN, closes sessions, and emits SSE conversation_upserted', async () => {
    const sb = createSandbox();
    const rigAgy = createStubAdapter('agy');
    const rigClaude = createStubAdapter('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.root,
      brokerMode: 'in-process',
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      registerAgentsJson: 'none',
    });

    writePartnerManifest(sb.partnersRootDir, 'architect', 'claude-code');
    writePartnerManifest(sb.partnersRootDir, 'coder', 'agy');
    writePartnerManifest(sb.partnersRootDir, 'reviewer', 'claude-code');

    const streamEvents: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => streamEvents.push(env));

    try {
      const addr = await daemon.start();
      const created = await daemon.service.createConversation({
        kind: 'group',
        title: 'Initial Team',
        replyMode: 'mentioned',
        cwd: sb.root,
        members: [
          { partnerId: 'architect', role: 'lead' },
          { partnerId: 'coder', role: 'specialist' },
        ],
      });

      const sse = openSseListener(addr.baseUrl, created.id);
      await new Promise((r) => setTimeout(r, 40));

      try {
        // 1. PATCH /api/conversations/:id/group-settings
        const patchSettings = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'PATCH',
          `/api/conversations/${created.id}/group-settings`,
          { title: '  Renamed Team  ', replyMode: 'all' },
        );
        assert.equal(patchSettings.status, 200);
        assert.equal(patchSettings.data?.title, 'Renamed Team');
        assert.equal(patchSettings.data?.replyMode, 'all');

        // 2. POST /api/conversations/:id/members
        const addMember = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'POST',
          `/api/conversations/${created.id}/members`,
          { partnerId: 'reviewer' },
        );
        assert.equal(addMember.status, 200);
        assert.equal(addMember.data?.members.length, 3);
        assert.equal(addMember.data?.members.find((m) => m.partnerId === 'reviewer')?.harness, 'claude-code');

        // Unregistered partner returns 404
        const unknownPartner = await apiJson(addr.baseUrl, 'POST', `/api/conversations/${created.id}/members`, {
          partnerId: 'nonexistent-bot',
        });
        assert.equal(unknownPartner.status, 404);

        // 3. PATCH /api/conversations/:id/members/:partnerId (promote specialist to Lead -> swaps prior Lead)
        const promoteReviewer = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'PATCH',
          `/api/conversations/${created.id}/members/reviewer`,
          { role: 'lead' },
        );
        assert.equal(promoteReviewer.status, 200);
        assert.equal(promoteReviewer.data?.members.find((m) => m.partnerId === 'reviewer')?.role, 'lead');
        assert.equal(promoteReviewer.data?.members.find((m) => m.partnerId === 'architect')?.role, 'specialist');

        // Wake reviewer session so DELETE verifies best-effort scope session closure
        await apiJson(addr.baseUrl, 'POST', `/api/conversations/${created.id}/messages`, {
          content: '@reviewer say hi',
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(rigClaude.closedSessionIds.length, 0);

        // 4. DELETE /api/conversations/:id/members/:partnerId (removing sole Lead auto-promotes remaining member)
        const delLead = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'DELETE',
          `/api/conversations/${created.id}/members/reviewer`,
        );
        assert.equal(delLead.status, 200);
        assert.equal(delLead.data?.members.length, 2);
        assert.equal(delLead.data?.members.find((m) => m.partnerId === 'architect')?.role, 'lead');
        assert.equal(rigClaude.closedSessionIds.length, 1);

        // Remove coder -> only architect remains
        const delCoder = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'DELETE',
          `/api/conversations/${created.id}/members/coder`,
        );
        assert.equal(delCoder.status, 200);
        assert.equal(delCoder.data?.members.length, 1);

        // Removing last member returns 400 LAST_MEMBER_FORBIDDEN
        const delLast = await apiJson(
          addr.baseUrl,
          'DELETE',
          `/api/conversations/${created.id}/members/architect`,
        );
        assert.equal(delLast.status, 400);
        const errObj = delLast.json.error as { code?: string; message?: string } | undefined;
        assert.equal(errObj?.code, 'LAST_MEMBER_FORBIDDEN');

        // Verify SSE conversation_upserted broadcasts
        await new Promise((r) => setTimeout(r, 40));
        const upsertedFromStream = streamEvents.filter(
          (e) => e.conversationId === created.id && e.payload.type === 'conversation_upserted',
        );
        assert.ok(upsertedFromStream.length >= 6, `Expected >= 6 conversation_upserted events, got ${upsertedFromStream.length}`);
        const upsertedFromSse = sse.events.filter((e) => e?.payload?.type === 'conversation_upserted');
        assert.ok(upsertedFromSse.length >= 5, `Expected >= 5 live HTTP SSE conversation_upserted events, got ${upsertedFromSse.length}`);
      } finally {
        sse.close();
      }
    } finally {
      unsub();
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('persists replyMode via PATCH /api/conversations/:id and emits SSE conversation_upserted', async () => {
    const sb = createSandbox();
    const rigAgy = createStubAdapter('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.root,
      brokerMode: 'in-process',
      adapters: { agy: rigAgy.adapter },
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      registerAgentsJson: 'none',
    });

    writePartnerManifest(sb.partnersRootDir, 'coder', 'agy');

    try {
      const addr = await daemon.start();
      const created = await daemon.service.createConversation({
        kind: 'group',
        title: 'Meta Patch Group',
        replyMode: 'mentioned',
        cwd: sb.root,
        members: [{ partnerId: 'coder', role: 'lead' }],
      });

      const sse = openSseListener(addr.baseUrl, created.id);
      await new Promise((r) => setTimeout(r, 40));

      try {
        const patched = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'PATCH',
          `/api/conversations/${created.id}`,
          { replyMode: 'all' },
        );
        assert.equal(patched.status, 200);
        assert.equal(patched.data?.replyMode, 'all');

        const fetched = await apiJson<ConversationRecord>(
          addr.baseUrl,
          'GET',
          `/api/conversations/${created.id}`,
        );
        assert.equal(fetched.status, 200);
        assert.equal(fetched.data?.replyMode, 'all');

        await new Promise((r) => setTimeout(r, 40));
        const upsertedEvent = sse.events.find(
          (e) =>
            e?.payload?.type === 'conversation_upserted' &&
            e.payload.conversation.id === created.id &&
            e.payload.conversation.replyMode === 'all',
        );
        assert.ok(upsertedEvent, 'Expected SSE conversation_upserted with replyMode="all"');
      } finally {
        sse.close();
      }
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
