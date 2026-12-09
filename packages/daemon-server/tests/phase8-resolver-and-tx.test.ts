/**
 * Purpose: Unit and HTTP integration tests for Phase 8 SessionIdResolver, BlackboardTransactionDispatcher, and session_epochs.harness.
 * Context: Verifies forward/reverse session resolution across epochs & harnesses, Three-Gate dispatch & trimming, and HTTP routes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/phase8-resolver-and-tx.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  BlackboardTransactionDispatcher,
  CompanionDistillerService,
  EpochStore,
  GroupBlackboardStore,
  SessionIdResolver,
  type CompanionSessionRunner,
} from '../src/blackboard/index.ts';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { initializeBlackboardSchema } from '../src/db/blackboard-schema.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';

function seedPartnerAndConversation(store: DaemonSqliteStore, conversationId: string): void {
  const now = '2026-12-04T00:00:00.000Z';
  for (const [partnerId, harness] of [
    ['coder', 'agy'],
    ['reviewer', 'claude-code'],
    ['legacy-bot', 'claude-code'],
  ] as const) {
    store.upsertPartner({
      partnerId,
      name: partnerId,
      description: `Partner ${partnerId}`,
      defaultHarness: harness,
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: `sha_${partnerId}`,
      updatedAt: now,
    });
  }
  store.createConversation({
    id: conversationId,
    kind: 'group',
    title: 'Phase 8 Group',
    replyMode: 'mentioned',
    cwd: '/repo/phase8',
    keepAlive: true,
    members: [
      { conversationId, partnerId: 'coder', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId, partnerId: 'reviewer', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      { conversationId, partnerId: 'legacy-bot', harness: 'claude-code', role: 'specialist', position: 2, lastSeenSeq: 0 },
    ],
    createdAt: now,
    updatedAt: now,
  });
}

function createHttpTestFacade(store: DaemonSqliteStore, bbStore: GroupBlackboardStore): DaemonServiceFacade {
  return new Proxy(
    {
      store,
      blackboardStore: bbStore,
      db: store.db,
      sessionIdResolver: undefined,
      transactionDispatcher: undefined,
      getHealth: () => ({ ok: true as const, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        return () => {
          throw new Error(`Unexpected facade call in test: ${String(prop)}`);
        };
      },
    },
  ) as unknown as DaemonServiceFacade;
}

describe('Phase 8 session_epochs.harness & SessionIdResolver', () => {
  it('migrates legacy session_epochs without harness column and persists harness across epochs', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_epochs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, partner_id TEXT NOT NULL,
        epoch_no INTEGER NOT NULL, external_session_id TEXT, context_tokens INTEGER NOT NULL DEFAULT 0,
        start_entry_seq INTEGER NOT NULL DEFAULT 0, end_entry_seq INTEGER,
        handoff_packet_json TEXT, status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL, closed_at TEXT
      );
      INSERT INTO session_epochs (id, conversation_id, partner_id, epoch_no, external_session_id, status, created_at)
      VALUES ('ep_legacy', 'conv-mig', 'coder', 0, 'legacy-ext-0', 'closed', '2026-12-01T00:00:00.000Z');
    `);

    initializeBlackboardSchema(db);
    initializeBlackboardSchema(db);

    const cols = (db.prepare('PRAGMA table_info(session_epochs)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes('harness'));

    const epochs = new EpochStore(db);
    const e1 = epochs.ensureActiveEpoch('conv-mig', 'coder', 10, 'agy');
    assert.equal(e1.epochNo, 1);
    assert.equal(e1.harness, 'agy');

    const updated = epochs.updateEpochTokens(e1.id, 12_500, 'agy-ext-1');
    assert.equal(updated?.harness, 'agy');
    assert.equal(updated?.externalSessionId, 'agy-ext-1');

    const e2 = epochs.rotateEpoch({
      conversationId: 'conv-mig',
      partnerId: 'coder',
      endEntrySeq: 25,
      nextExternalSessionId: 'cc-ext-2',
      nextHarness: 'claude-code',
    });
    assert.equal(e2.epochNo, 2);
    assert.equal(e2.harness, 'claude-code');

    const listed = epochs.listEpochs('conv-mig', 'coder');
    assert.deepEqual(
      listed.map((e) => [e.epochNo, e.externalSessionId, e.harness, e.status]),
      [
        [0, 'legacy-ext-0', null, 'closed'],
        [1, 'agy-ext-1', 'agy', 'closed'],
        [2, 'cc-ext-2', 'claude-code', 'active'],
      ],
    );
    db.close();
  });

  it('resolves multi-partner and cross-harness sessions forward and backward with deduplication', () => {
    const store = new DaemonSqliteStore(':memory:');
    seedPartnerAndConversation(store, 'conv-multi');
    const epochs = new EpochStore(store.db);
    const resolver = new SessionIdResolver(store.db);

    // Coder Epoch 0 on AGY -> rotated to Epoch 1 on Claude Code
    const coderE0 = epochs.ensureActiveEpoch('conv-multi', 'coder', 0, 'agy');
    epochs.updateEpochTokens(coderE0.id, 240_000, 'agy_sess_001');
    const coderE1 = epochs.rotateEpoch({
      conversationId: 'conv-multi',
      partnerId: 'coder',
      endEntrySeq: 12,
      nextExternalSessionId: 'cc_sess_002',
      nextHarness: 'claude-code',
    });
    epochs.updateEpochTokens(coderE1.id, 4_200, 'cc_sess_002', { harness: 'claude-code' });

    // Current active scope session in partner_thread_sessions overlaps coder Epoch 1 (must deduplicate)
    store.upsertPartnerScopeSession({
      conversationId: 'conv-multi',
      threadId: null,
      partnerId: 'coder',
      harness: 'claude-code',
      daemonSessionId: 'daemon_coder_active',
      externalSessionId: 'cc_sess_002',
      runtimeEpochSha256: 'sha_coder',
      updatedAt: '2026-12-04T00:05:00.000Z',
    });

    // Reviewer only exists in partner_thread_sessions (no session_epochs row)
    store.upsertPartnerScopeSession({
      conversationId: 'conv-multi',
      threadId: null,
      partnerId: 'reviewer',
      harness: 'claude-code',
      daemonSessionId: 'daemon_reviewer_1',
      externalSessionId: 'cc_rev_900',
      runtimeEpochSha256: 'sha_reviewer',
      updatedAt: '2026-12-04T00:06:00.000Z',
    });

    // Legacy epoch without harness -> falls back to conversation_members / partners.default_harness
    const legacyEp = epochs.ensureActiveEpoch('conv-multi', 'legacy-bot', 0);
    epochs.updateEpochTokens(legacyEp.id, 500, 'cc_legacy_77');

    const sessions = resolver.resolveConversationSessions('conv-multi');
    assert.equal(sessions.length, 4);

    const coderSessions = sessions.filter((s) => s.partnerId === 'coder');
    assert.equal(coderSessions.length, 2);
    assert.equal(coderSessions[0].externalSessionId, 'agy_sess_001');
    assert.equal(coderSessions[0].harness, 'agy');
    assert.equal(coderSessions[0].status, 'closed');
    assert.equal(coderSessions[0].daemonSessionId, null);

    assert.equal(coderSessions[1].externalSessionId, 'cc_sess_002');
    assert.equal(coderSessions[1].harness, 'claude-code');
    assert.equal(coderSessions[1].status, 'active');
    assert.equal(coderSessions[1].daemonSessionId, 'daemon_coder_active');
    assert.equal(coderSessions[1].epochNo, 1);

    const rev = sessions.find((s) => s.partnerId === 'reviewer');
    assert.equal(rev?.externalSessionId, 'cc_rev_900');
    assert.equal(rev?.harness, 'claude-code');
    assert.equal(rev?.daemonSessionId, 'daemon_reviewer_1');

    const leg = sessions.find((s) => s.partnerId === 'legacy-bot');
    assert.equal(leg?.harness, 'claude-code');

    // Reverse lookups
    const revAgy = resolver.resolveByExternalSessionId('agy_sess_001');
    assert.equal(revAgy?.conversationId, 'conv-multi');
    assert.equal(revAgy?.partnerId, 'coder');
    assert.equal(revAgy?.harness, 'agy');
    assert.equal(revAgy?.epochNo, 0);

    const revCc = resolver.resolveByExternalSessionId('cc_sess_002');
    assert.equal(revCc?.conversationId, 'conv-multi');
    assert.equal(revCc?.daemonSessionId, 'daemon_coder_active');
    assert.equal(revCc?.harness, 'claude-code');
    assert.equal(revCc?.epochNo, 1);

    const revPtsOnly = resolver.resolveByExternalSessionId('cc_rev_900');
    assert.equal(revPtsOnly?.conversationId, 'conv-multi');
    assert.equal(revPtsOnly?.partnerId, 'reviewer');
    assert.equal(revPtsOnly?.harness, 'claude-code');

    assert.equal(resolver.resolveByExternalSessionId('nonexistent-id'), null);
    assert.equal(resolver.resolveByExternalSessionId('   '), null);
    store.close();
  });
});

describe('Phase 8 BlackboardTransactionDispatcher', () => {
  it('accepts user & partner transactions, trims >2400 char payloads, and respects Three-Gate skips', async () => {
    const store = new DaemonSqliteStore(':memory:');
    seedPartnerAndConversation(store, 'conv-tx');
    const bb = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);
    const dispatcher = new BlackboardTransactionDispatcher({ store: bb, epochStore: epochs });

    const r1 = await dispatcher.dispatch({
      conversationId: 'conv-tx',
      sender: { kind: 'user', id: 'user' },
      content: 'Implement the Phase 8 ID resolver and transaction API.',
      rawMessageId: 'msg-u1',
      cwd: '/repo/phase8',
    });
    assert.equal(r1.accepted, true);
    assert.equal(r1.entrySeq, 1);
    assert.equal(r1.trimmed, false);
    assert.equal(r1.inferredIntent, null);

    const longBody = `START_HEADER ${'x'.repeat(2_500)} END_FOOTER`;
    const r2 = await dispatcher.dispatch({
      conversationId: 'conv-tx',
      sender: { kind: 'partner', id: 'coder' },
      content: longBody,
      rawMessageId: 'msg-p1',
      cwd: '/repo/phase8',
      externalSessionId: 'cc_tx_1',
      harness: 'claude-code',
      toolFootprint: 'edit:2,test:1',
    });
    assert.equal(r2.accepted, true);
    assert.equal(r2.entrySeq, 2);
    assert.equal(r2.trimmed, true);
    assert.ok(r2.fact?.includes('edit:2,test:1'));

    const entries = bb.listEntries('conv-tx', { order: 'asc' });
    assert.equal(entries.length, 2);
    assert.equal(entries[0].actorId, 'user');
    assert.equal(entries[0].rawMessageId, 'msg-u1');
    assert.equal(entries[1].actorId, 'partner:coder');
    assert.equal(entries[1].cwd, '/repo/phase8');

    // Session provenance recorded in EpochStore
    const activeEpoch = epochs.getActiveEpoch('conv-tx', 'coder');
    assert.equal(activeEpoch?.externalSessionId, 'cc_tx_1');
    assert.equal(activeEpoch?.harness, 'claude-code');

    // Gate 2: non-primary sessionRole is skipped
    const skippedRole = await dispatcher.dispatch({
      conversationId: 'conv-tx',
      sender: { kind: 'partner', id: 'coder' },
      content: 'Internal subagent trace',
      sessionRole: 'subagent',
    });
    assert.equal(skippedRole.accepted, false);
    assert.equal(skippedRole.skippedReason, 'session_role_blocked:subagent');

    // Gate 3: distill_mode = 'off' is skipped
    bb.setConversationDistillMode('conv-tx', 'off');
    const skippedOff = await dispatcher.dispatch({
      conversationId: 'conv-tx',
      sender: { kind: 'user', id: 'user' },
      content: 'Should not distill when mode is off',
    });
    assert.equal(skippedOff.accepted, false);
    assert.equal(skippedOff.skippedReason, 'distill_mode_off');
    assert.equal(bb.listEntries('conv-tx').length, 2);
    store.close();
  });

  it('delegates to CompanionDistillerService when configured', async () => {
    const store = new DaemonSqliteStore(':memory:');
    seedPartnerAndConversation(store, 'conv-comp');
    const bb = new GroupBlackboardStore(store.db);
    const runner: CompanionSessionRunner = {
      async runTurn() {
        return {
          companionSessionId: 'comp_1',
          outputText: JSON.stringify({
            fact: 'Verified SessionIdResolver unit suite.',
            inferred_intent: 'Proceed to HTTP routes',
            anchors: ['packages/daemon-server/src/blackboard/session-id-resolver.ts'],
          }),
        };
      },
    };
    const companion = new CompanionDistillerService({ runner });
    const dispatcher = new BlackboardTransactionDispatcher({ store: bb, companionDistiller: companion });

    const res = await dispatcher.dispatch({
      conversationId: 'conv-comp',
      sender: { kind: 'partner', id: 'reviewer' },
      content: 'All unit assertions for SessionIdResolver passed.',
      rawMessageId: 'msg-c1',
    });
    assert.equal(res.accepted, true);
    assert.equal(res.fact, 'Verified SessionIdResolver unit suite.');
    assert.equal(res.inferredIntent, 'Proceed to HTTP routes');

    const stored = bb.getRawEntry('conv-comp', 'E-1');
    assert.equal(stored?.fact, 'Verified SessionIdResolver unit suite.');
    assert.equal(stored?.inferredIntent, 'Proceed to HTTP routes');
    assert.deepEqual(stored?.touchedFiles, ['packages/daemon-server/src/blackboard/session-id-resolver.ts']);
    store.close();
  });
});

describe('Phase 8 Blackboard Transaction & Session Resolver HTTP Routes', () => {
  it('serves POST /api/blackboard/transactions, GET /api/conversations/:id/sessions, and GET /api/sessions/resolve/:externalSessionId', async () => {
    const store = new DaemonSqliteStore(':memory:');
    seedPartnerAndConversation(store, 'conv-http');
    const bb = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);

    const ep0 = epochs.ensureActiveEpoch('conv-http', 'coder', 0, 'agy');
    epochs.updateEpochTokens(ep0.id, 200_000, 'agy-http-0');
    const ep1 = epochs.rotateEpoch({
      conversationId: 'conv-http',
      partnerId: 'coder',
      endEntrySeq: 5,
      nextExternalSessionId: 'cc-http-1',
      nextHarness: 'claude-code',
    });
    epochs.updateEpochTokens(ep1.id, 1_500, 'cc-http-1', { harness: 'claude-code' });

    const server = createDaemonHttpServer(createHttpTestFacade(store, bb), { webUiDistDir: false });
    const addr = await server.start();
    try {
      // 1. POST /api/blackboard/transactions
      const txRes = await fetch(`${addr.baseUrl}/api/blackboard/transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'conv-http',
          sender: { kind: 'user', id: 'user' },
          content: 'Check HTTP transaction endpoint',
          rawMessageId: 'http-msg-1',
          cwd: '/repo/phase8',
        }),
      });
      assert.equal(txRes.status, 201);
      const txJson = (await txRes.json()) as {
        ok: boolean;
        data: { accepted: boolean; entrySeq: number; trimmed: boolean };
      };
      assert.equal(txJson.ok, true);
      assert.equal(txJson.data.accepted, true);
      assert.equal(txJson.data.entrySeq, 1);
      assert.equal(txJson.data.trimmed, false);

      // 2. Invalid POST returns 400 VALIDATION_ERROR
      const badTx = await fetch(`${addr.baseUrl}/api/blackboard/transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'conv-http', sender: { kind: 'user', id: 'user' }, content: '   ' }),
      });
      assert.equal(badTx.status, 400);
      const badJson = (await badTx.json()) as { ok: boolean; error: { code: string } };
      assert.equal(badJson.ok, false);
      assert.equal(badJson.error.code, 'VALIDATION_ERROR');

      // 3. GET /api/conversations/:id/sessions
      const sessRes = await fetch(`${addr.baseUrl}/api/conversations/conv-http/sessions`);
      assert.equal(sessRes.status, 200);
      const sessJson = (await sessRes.json()) as {
        ok: boolean;
        data: {
          conversationId: string;
          sessions: Array<{ externalSessionId: string; harness: string; epochNo: number; status: string }>;
        };
      };
      assert.equal(sessJson.ok, true);
      assert.equal(sessJson.data.conversationId, 'conv-http');
      assert.deepEqual(
        sessJson.data.sessions.map((s) => [s.epochNo, s.externalSessionId, s.harness, s.status]),
        [
          [0, 'agy-http-0', 'agy', 'closed'],
          [1, 'cc-http-1', 'claude-code', 'active'],
        ],
      );

      // 4. GET /api/sessions/resolve/:externalSessionId (found & 404)
      const revRes = await fetch(`${addr.baseUrl}/api/sessions/resolve/agy-http-0`);
      assert.equal(revRes.status, 200);
      const revJson = (await revRes.json()) as {
        ok: boolean;
        data: { session: { conversationId: string; partnerId: string; harness: string; epochNo: number } };
      };
      assert.equal(revJson.ok, true);
      assert.equal(revJson.data.session.conversationId, 'conv-http');
      assert.equal(revJson.data.session.partnerId, 'coder');
      assert.equal(revJson.data.session.harness, 'agy');
      assert.equal(revJson.data.session.epochNo, 0);

      const missingRes = await fetch(`${addr.baseUrl}/api/sessions/resolve/does-not-exist`);
      assert.equal(missingRes.status, 404);
      const missingJson = (await missingRes.json()) as { ok: boolean; error: { code: string } };
      assert.equal(missingJson.ok, false);
      assert.equal(missingJson.error.code, 'NOT_FOUND');
    } finally {
      await server.stop();
      store.close();
    }
  });
});
