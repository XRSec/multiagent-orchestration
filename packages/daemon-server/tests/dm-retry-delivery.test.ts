/**
 * Purpose: Regression tests for Web Retry with clientMsgId reuse after proven pre-open failure and bounded retry coordination.
 * Context: Verifies real posting paths (service.postMessage & HTTP POST), concurrent retry safety, strict non-resend guards, and TTL/size bounds.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/dm-retry-delivery.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../src/index.ts, and ../src/orchestrator/dm-retry-delivery.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import type { DaemonStreamEnvelope } from '../src/contracts.ts';
import { createMbotDaemon } from '../src/index.ts';
import { ClientMessageRetryCoordinator } from '../src/orchestrator/dm-retry-delivery.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

type ScriptedOutcome =
  | { kind: 'ok'; reply: string; delayMs?: number }
  | { kind: 'turn_error_after_accept'; code: string; message: string };

type ScriptedOpenBehavior =
  | 'ok'
  | { kind: 'ok'; delayMs?: number }
  | { rejectMessage: string; delayMs?: number };

interface RecordedCalls {
  readonly openRequests: OpenPartnerSessionRequest[];
  readonly sentPrompts: string[];
}

function createScriptedAdapter(
  harness: HarnessId,
  outcomes: ScriptedOutcome[],
  calls: RecordedCalls,
  openBehaviors: ScriptedOpenBehavior[] = [],
): HarnessAdapter {
  let sessSeq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      calls.openRequests.push(request);
      const nextOpen = openBehaviors.shift() ?? 'ok';
      if (typeof nextOpen !== 'string' && nextOpen.delayMs) {
        await new Promise((r) => setTimeout(r, nextOpen.delayMs));
      }
      if (typeof nextOpen !== 'string' && 'rejectMessage' in nextOpen) {
        throw new Error(nextOpen.rejectMessage);
      }
      const sessionId = `sess_${harness}_${++sessSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId, externalSessionId: `ext_${sessionId}`, partnerId: request.artifact.partnerId, harness, snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          calls.sentPrompts.push(text);
          const tid = turnId ?? `turn_${harness}_${++turnSeq}`;
          const next = outcomes.shift() ?? { kind: 'ok', reply: `${harness}:ok` };
          state = 'running';
          const finish = () => {
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            if (next.kind === 'turn_error_after_accept') {
              state = 'idle';
              emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: next.code, message: next.message });
              return;
            }
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: next.reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
          };
          if (next.kind === 'ok' && next.delayMs) setTimeout(finish, next.delayMs);
          else queueMicrotask(finish);
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function seedPartner(partnersRootDir: string, partnerId: string, defaultHarness: HarnessId): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id: partnerId, name: partnerId, description: `Partner ${partnerId}`,
    defaultHarness, modelTier: 'inherit', nativeTools: ['read_file'], skills: [], mcpServers: [],
  }));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\n`);
}

function seedCredentials(daemon: ReturnType<typeof createMbotDaemon>): void {
  const now = new Date().toISOString();
  daemon.service.engineService?.configStore.upsertAgyAccount(
    {
      id: 'agy-retry-test', label: 'AGY Retry', email: 'agy@example.com', fingerprint: 'fp-retry',
      subscriptionTier: 'pro', paused: false, weight: 1, concurrencyLimit: null,
      verificationRequired: false, verificationUrl: null, quotaGroups: [], quotaUpdatedAt: now,
      cooldownUntil: null, lastError: null, createdAt: now, updatedAt: now,
    },
    { setDefault: true },
  );
  daemon.service.engineService?.configStore.upsertClaudeProvider(
    { id: 'relay-retry-test', name: 'Claude Retry', providerKind: 'custom', source: 'snippet', updatedAt: now },
    { activate: true },
  );
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms`);
}

function setupRig(opts: {
  prefix: string;
  agyOutcomes: ScriptedOutcome[];
  ccOutcomes: ScriptedOutcome[];
  agyOpenBehaviors?: ScriptedOpenBehavior[];
  ccOpenBehaviors?: ScriptedOpenBehavior[];
}) {
  const workspaceRoot = makeTempDir(`${opts.prefix}-ws-`);
  const partnersRootDir = makeTempDir(`${opts.prefix}-partners-`);
  const stateDir = makeTempDir(`${opts.prefix}-state-`);
  seedPartner(partnersRootDir, 'alpha', 'agy');
  seedPartner(partnersRootDir, 'beta', 'claude-code');
  const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
  const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
  const daemon = createMbotDaemon({
    workspaceRoot, partnersRootDir, stateDir, host: '127.0.0.1', port: 0, brokerMode: 'in-process',
    adapters: {
      agy: createScriptedAdapter('agy', opts.agyOutcomes, agyCalls, opts.agyOpenBehaviors),
      'claude-code': createScriptedAdapter('claude-code', opts.ccOutcomes, ccCalls, opts.ccOpenBehaviors),
    },
  });
  seedCredentials(daemon);
  return { workspaceRoot, daemon, agyCalls, ccCalls };
}

describe('Web Retry (clientMsgId) after pre-open failure & bounded retry guarantees', () => {
  it('retries same payload + clientMsgId after initial DB insert/broadcast and proven pre-open failure via service.postMessage and HTTP POST with 1 row & 1 handoff', async () => {
    const { workspaceRoot, daemon, ccCalls } = setupRig({
      prefix: 'web-retry-http',
      agyOutcomes: [{ kind: 'ok', reply: 'AGY_SEED_REPLY' }],
      ccOutcomes: [{ kind: 'ok', reply: 'CC_RETRY_DELIVERED' }, { kind: 'ok', reply: 'CC_WARM_FOLLOWUP' }],
      ccOpenBehaviors: [{ rejectMessage: 'ECONNREFUSED cc open rejected pre-open' }, 'ok'],
    });
    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((ev) => events.push(ev));
    try {
      const addr = await daemon.start();
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.createConversation({
        kind: 'dm', title: 'Web Retry HTTP', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SEED_TURN', clientMsgId: 'cmsg-seed' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_SEED_REPLY')));

      await daemon.service.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });

      const retryPayload = { content: 'WEB_RETRY_PROMPT', clientMsgId: 'cmsg-web-retry-1', senderId: 'operator' };
      // 1. Initial HTTP POST fails pre-open AFTER DB insert + message_created broadcast
      const failRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(retryPayload),
      });
      assert.equal(failRes.status, 500);
      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(ccCalls.sentPrompts.length, 0);

      const msgsAfterFail = daemon.service.store.listMessages({ conversationId: conv.id }).filter((m) => m.clientMsgId === 'cmsg-web-retry-1');
      assert.equal(msgsAfterFail.length, 1);
      const userMsgId = msgsAfterFail[0]!.id;
      const broadcastsAfterFail = events.filter((e) => e.payload.type === 'message_created' && e.payload.message.id === userMsgId);
      assert.equal(broadcastsAfterFail.length, 1);

      // 2. Web Retry with exact same payload & clientMsgId succeeds
      const okRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(retryPayload),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ok: true; data: { userMessage: { id: string }; dispatches: Array<{ action: string }> } };
      assert.equal(okBody.data.userMessage.id, userMsgId);
      assert.equal(okBody.data.dispatches[0]?.action, 'woken');
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_RETRY_DELIVERED')));

      assert.equal(ccCalls.openRequests.length, 2);
      assert.equal(ccCalls.sentPrompts.length, 1);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /AGY_SEED_REPLY/);

      // Exactly 1 retained user row and 1 message_created broadcast
      const rowCount = (daemon.service.store.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND client_msg_id = ?').get(conv.id, 'cmsg-web-retry-1') as { cnt: number }).cnt;
      assert.equal(rowCount, 1);
      assert.equal(events.filter((e) => e.payload.type === 'message_created' && e.payload.message.id === userMsgId).length, 1);

      // 3. Subsequent duplicate send with SAME clientMsgId MUST NOT resend (general dedup)
      const dupRes = await daemon.service.postMessage({ conversationId: conv.id, ...retryPayload });
      assert.equal(dupRes.userMessage.id, userMsgId);
      assert.deepEqual(dupRes.dispatches, []);
      assert.equal(ccCalls.sentPrompts.length, 1);

      // 4. Subsequent warm turn has no duplicate <epoch_handoff>
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'WARM_NEXT', clientMsgId: 'cmsg-warm-2' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_WARM_FOLLOWUP')));
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      unsub();
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('handles concurrent Promise.all Web Retries safely (1 retained row, 1 accepted send with handoff, deduped sibling)', async () => {
    // Subcase A: retry succeeds on slow open -> 1 accepted send, 1 deduped
    {
      const { workspaceRoot, daemon, ccCalls } = setupRig({
        prefix: 'web-retry-conc-ok',
        agyOutcomes: [{ kind: 'ok', reply: 'AGY_CONC_SEED' }],
        ccOutcomes: [{ kind: 'ok', reply: 'CC_CONC_RETRY_OK' }],
        ccOpenBehaviors: [{ rejectMessage: 'ECONNREFUSED initial open fail' }, { kind: 'ok', delayMs: 35 }],
      });
      try {
        await daemon.service.coordinator.reloadPartners();
        const conv = await daemon.service.createConversation({
          kind: 'dm', title: 'Concurrent Retry OK', partnerIds: ['alpha'],
          harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
        });
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SEED', clientMsgId: 'c-seed' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_CONC_SEED')));
        await daemon.service.updateConversationRuntimeConfig(conv.id, { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6' });

        const payload = { conversationId: conv.id, senderId: 'operator', content: 'CONC_RETRY_MSG', clientMsgId: 'c-conc-retry' };
        await assert.rejects(() => daemon.service.postMessage(payload), /initial open fail/);

        const [r1, r2] = await Promise.all([
          daemon.service.postMessage(payload),
          daemon.service.postMessage(payload),
        ]);
        assert.equal(r1.userMessage.id, r2.userMessage.id);
        const nonEmpty = [r1, r2].filter((r) => r.dispatches.length > 0);
        const empty = [r1, r2].filter((r) => r.dispatches.length === 0);
        assert.equal(nonEmpty.length, 1);
        assert.equal(empty.length, 1);

        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_CONC_RETRY_OK')));
        assert.equal(ccCalls.openRequests.length, 2);
        assert.equal(ccCalls.sentPrompts.length, 1);
        assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
        const cnt = (daemon.service.store.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND client_msg_id = ?').get(conv.id, 'c-conc-retry') as { cnt: number }).cnt;
        assert.equal(cnt, 1);
      } finally {
        await daemon.stop({ shutdownSessions: true });
      }
    }

    // Subcase B: slow second open rejects pre-open, concurrent third attempt succeeds -> 1 rejected, 1 accepted, 1 handoff
    {
      const { workspaceRoot, daemon, ccCalls } = setupRig({
        prefix: 'web-retry-conc-fail-ok',
        agyOutcomes: [{ kind: 'ok', reply: 'AGY_CONC_SEED2' }],
        ccOutcomes: [{ kind: 'ok', reply: 'CC_CONC_RECOVERED2' }],
        ccOpenBehaviors: [
          { rejectMessage: 'ECONNREFUSED initial fail' },
          { rejectMessage: 'ECONNREFUSED second slow fail', delayMs: 30 },
          'ok',
        ],
      });
      try {
        await daemon.service.coordinator.reloadPartners();
        const conv = await daemon.service.createConversation({
          kind: 'dm', title: 'Concurrent Retry Fail Then OK', partnerIds: ['alpha'],
          harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
        });
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SEED2', clientMsgId: 'c-seed2' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_CONC_SEED2')));
        await daemon.service.updateConversationRuntimeConfig(conv.id, { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6' });

        const payload = { conversationId: conv.id, senderId: 'operator', content: 'CONC_RETRY_MSG2', clientMsgId: 'c-conc-retry2' };
        await assert.rejects(() => daemon.service.postMessage(payload), /initial fail/);

        const settled = await Promise.allSettled([
          daemon.service.postMessage(payload),
          daemon.service.postMessage(payload),
        ]);
        assert.equal(settled.filter((s) => s.status === 'rejected').length, 1);
        assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_CONC_RECOVERED2')));
        assert.equal(ccCalls.openRequests.length, 3);
        assert.equal(ccCalls.sentPrompts.length, 1);
        assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      } finally {
        await daemon.stop({ shutdownSessions: true });
      }
    }
  });

  it('never resends accepted, ambiguous, altered, cross-scope, destination-changed, or partially delivered work', async () => {
    const { workspaceRoot, daemon, agyCalls, ccCalls } = setupRig({
      prefix: 'web-retry-guards',
      agyOutcomes: [
        { kind: 'ok', reply: 'AGY_ACCEPTED_OK' },
        { kind: 'turn_error_after_accept', code: 'UPSTREAM_ERR', message: 'Post-accept error' },
        { kind: 'ok', reply: 'AGY_GROUP_MEMBER_OK' },
      ],
      ccOutcomes: [],
      agyOpenBehaviors: [
        'ok', // for convAcc (accepted + post-accept error + obs)
        { rejectMessage: 'ECONNREFUSED pre-open 1' }, // for convFail
        'ok', // for group member alpha in partial delivery test
      ],
      ccOpenBehaviors: [
        { rejectMessage: 'ECONNREFUSED beta pre-open fail' },
      ],
    });
    // Replace ccOpenBehaviors cleanly: partial-delivery uses beta (claude-code) rejecting pre-open on first open
    ccCalls.openRequests.length = 0;

    try {
      await daemon.service.coordinator.reloadPartners();
      // 1. Accepted work & post-acceptance turn_error MUST NOT resend
      const convAcc = await daemon.service.createConversation({
        kind: 'dm', title: 'Accepted Guard', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      await daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'ACCEPTED_MSG', clientMsgId: 'c-acc' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: convAcc.id }).some((m) => m.content.includes('AGY_ACCEPTED_OK')));
      const dupAcc = await daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'ACCEPTED_MSG', clientMsgId: 'c-acc' });
      assert.deepEqual(dupAcc.dispatches, []);
      assert.equal(agyCalls.sentPrompts.length, 1);

      await daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'POST_ACCEPT_ERR', clientMsgId: 'c-post-err' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: convAcc.id }).some((m) => m.meta?.kind === 'turn_error'));
      const dupPostErr = await daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'POST_ACCEPT_ERR', clientMsgId: 'c-post-err' });
      assert.deepEqual(dupPostErr.dispatches, []);
      assert.equal(agyCalls.sentPrompts.length, 2);

      // 2. Ambiguous queue observer throw after enqueue MUST NOT resend
      const scopeAcc = `${convAcc.id}::main::alpha`;
      const orch = daemon.service.sessionPool.orchestration;
      orch.setQueuePaused(scopeAcc, true);
      let throwObs = true;
      orch.setMutationObserver(() => {
        if (throwObs) { throwObs = false; throw new Error('observer threw after enqueue'); }
      });
      await assert.rejects(
        () => daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'AMBIGUOUS_OBS', clientMsgId: 'c-ambig-obs' }),
        /observer threw after enqueue/,
      );
      orch.setMutationObserver(undefined);
      orch.setQueuePaused(scopeAcc, false);
      const dupObs = await daemon.service.postMessage({ conversationId: convAcc.id, senderId: 'operator', content: 'AMBIGUOUS_OBS', clientMsgId: 'c-ambig-obs' });
      assert.deepEqual(dupObs.dispatches, []);
      assert.equal(orch.getQueueStatus(scopeAcc).items.length, 1);

      // 3. Altered payload & cross-scope & destination-changed MUST NOT resend
      const convFail = await daemon.service.createConversation({
        kind: 'dm', title: 'Altered & Scope Guard', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      const rootMsg = daemon.service.coordinator.appendChatMessage({ conversationId: convFail.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = daemon.service.createThread({ id: 'thr_guard_a', conversationId: convFail.id, threadRootId: rootMsg.id, title: 'Guard Topic' });

      const baseReq = { conversationId: convFail.id, threadId: null as string | null, senderId: 'operator', content: 'ORIG_PAYLOAD', clientMsgId: 'c-guard-1' };
      await assert.rejects(() => daemon.service.postMessage(baseReq), /pre-open 1/);

      // Altered content
      assert.deepEqual((await daemon.service.postMessage({ ...baseReq, content: 'ALTERED_PAYLOAD' })).dispatches, []);
      // Altered deliveryMode / requestedSkills / harness override
      assert.deepEqual((await daemon.service.postMessage({ ...baseReq, deliveryMode: 'steer' })).dispatches, []);
      assert.deepEqual((await daemon.service.postMessage({ ...baseReq, requestedSkills: ['some-skill'] })).dispatches, []);
      assert.deepEqual((await daemon.service.postMessage({ ...baseReq, harness: 'claude-code' })).dispatches, []);
      // Cross-scope (main -> topic A)
      assert.deepEqual((await daemon.service.postMessage({ ...baseReq, threadId: thrA.id })).dispatches, []);
      assert.equal(agyCalls.openRequests.length, 2); // 1 for convAcc + 1 for initial convFail

      // Destination changed via runtimeConfig update -> original retry MUST NOT send to changed destination
      await daemon.service.updateConversationRuntimeConfig(convFail.id, { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6' });
      assert.deepEqual((await daemon.service.postMessage(baseReq)).dispatches, []);
      assert.equal(ccCalls.openRequests.length, 0);

      // 4. Partially delivered group (alpha succeeds, beta fails pre-open) MUST NOT resend
      const convGroup = await daemon.service.createConversation({
        kind: 'group', title: 'Partial Group Guard', replyMode: 'all', cwd: workspaceRoot,
        members: [{ partnerId: 'alpha', harness: 'agy', role: 'lead' }, { partnerId: 'beta', harness: 'claude-code', role: 'specialist' }],
      });
      await assert.rejects(
        () => daemon.service.postMessage({ conversationId: convGroup.id, senderId: 'operator', content: 'GROUP_PARTIAL', clientMsgId: 'c-partial' }),
        /beta pre-open fail/,
      );
      const sentBeforeGroupRetry = agyCalls.sentPrompts.length;
      const dupPartial = await daemon.service.postMessage({ conversationId: convGroup.id, senderId: 'operator', content: 'GROUP_PARTIAL', clientMsgId: 'c-partial' });
      assert.deepEqual(dupPartial.dispatches, []);
      assert.equal(agyCalls.sentPrompts.length, sentBeforeGroupRetry);
    } finally {
      daemon.service.sessionPool.orchestration.setMutationObserver(undefined);
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('ClientMessageRetryCoordinator enforces TTL expiration, bounded maxEntries eviction, and clean invalidation', async () => {
    let clock = 1_000;
    const tracker = new ClientMessageRetryCoordinator({ ttlMs: 500, maxEntries: 2, nowMs: () => clock });

    tracker.recordPreOpenFailure({
      conversationId: 'conv1', threadId: null, clientMsgId: 'm1', userMessageId: 'u1',
      payloadDigest: 'p1', destinationDigest: 'd1', effectiveMentions: ['alpha'],
    });
    tracker.recordPreOpenFailure({
      conversationId: 'conv1', threadId: null, clientMsgId: 'm2', userMessageId: 'u2',
      payloadDigest: 'p2', destinationDigest: 'd2', effectiveMentions: ['alpha'],
    });
    tracker.recordPreOpenFailure({
      conversationId: 'conv1', threadId: null, clientMsgId: 'm3', userMessageId: 'u3',
      payloadDigest: 'p3', destinationDigest: 'd3', effectiveMentions: ['alpha'],
    });

    // Bounded to maxEntries = 2 (m1 evicted)
    assert.equal(tracker.size, 2);
    assert.equal((await tracker.tryBeginRetry({ conversationId: 'conv1', clientMsgId: 'm1', userMessageId: 'u1', payloadDigest: 'p1', destinationDigest: 'd1' })).kind, 'deduplicated');

    // m2 claim & pre-open failure keeps m2 retryable before TTL
    const claim2 = await tracker.tryBeginRetry({ conversationId: 'conv1', clientMsgId: 'm2', userMessageId: 'u2', payloadDigest: 'p2', destinationDigest: 'd2' });
    assert.equal(claim2.kind, 'claimed');
    claim2.finish('pre_open_failed');

    // Advance past TTL -> m2 & m3 expire cleanly
    clock += 600;
    assert.equal(tracker.size, 0);
    assert.equal((await tracker.tryBeginRetry({ conversationId: 'conv1', clientMsgId: 'm2', userMessageId: 'u2', payloadDigest: 'p2', destinationDigest: 'd2' })).kind, 'deduplicated');

    // In-flight clearConversation resolves waiting callers safely as deduplicated
    tracker.recordPreOpenFailure({
      conversationId: 'conv2', threadId: null, clientMsgId: 'm4', userMessageId: 'u4',
      payloadDigest: 'p4', destinationDigest: 'd4', effectiveMentions: ['alpha'],
    });
    const claim4 = await tracker.tryBeginRetry({ conversationId: 'conv2', clientMsgId: 'm4', userMessageId: 'u4', payloadDigest: 'p4', destinationDigest: 'd4' });
    assert.equal(claim4.kind, 'claimed');
    const waiter = tracker.tryBeginRetry({ conversationId: 'conv2', clientMsgId: 'm4', userMessageId: 'u4', payloadDigest: 'p4', destinationDigest: 'd4' });
    tracker.clearConversation('conv2');
    assert.equal((await waiter).kind, 'deduplicated');
    claim4.finish('accepted');
    assert.equal(tracker.size, 0);
  });
});
