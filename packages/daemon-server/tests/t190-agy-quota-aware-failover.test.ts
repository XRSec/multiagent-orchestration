/**
 * Purpose: Track T190 regression tests for managed AGY child harness pseudo-success detection and automatic account failover.
 * Context: Verifies standalone ⚠ pseudo-success + recoverable turn_error failover (max 2 retries under same runId), cooldowns, and lease safety.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t190-agy-quota-aware-failover.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts, ../src/orchestrator/managed-harness-failover.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamEnvelope, ManagedHarnessRunRecord, StoredAntigravityToken } from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { MAX_PASSIVE_COOLDOWN_MS } from '../src/engines/agy-passive-quota.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import {
  MAX_MANAGED_AGY_FAILOVER_RETRIES,
  detectManagedAgyRecoverableError,
} from '../src/orchestrator/managed-harness-failover.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ScriptedPartialEvent = DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: `ya29.${refreshToken}`,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

type ScriptedPromptHandler = (
  req: OpenPartnerSessionRequest,
  promptText: string,
  attempt: number,
  emit: (partial: ScriptedPartialEvent) => void,
) => void | Promise<void>;

function createScriptedAgyAdapter(onPrompt: ScriptedPromptHandler): {
  adapter: HarnessAdapter;
  openRequests: OpenPartnerSessionRequest[];
  closedSessionIds: string[];
} {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const closedSessionIds: string[] = [];
  let attempt = 0;
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${attempt + 1}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (partial: ScriptedPartialEvent) => {
        if (state === 'closed') return;
        if (partial.kind === 'turn_completed' || partial.kind === 'turn_error') state = 'idle';
        const stamped = {
          ...partial,
          seq: ++seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          attempt += 1;
          const myAttempt = attempt;
          const tid = turnId ?? `turn-${myAttempt}`;
          state = 'running';
          emit({ kind: 'turn_started', turnId: tid, promptText: text });
          await onPrompt(request, text, myAttempt, emit);
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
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
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
  return { adapter, openRequests, closedSessionIds };
}

async function setupManagerWithAgyAccounts(
  onPrompt: ScriptedPromptHandler,
  accountSpecs: Array<{ id: string; tier: string; isDefault?: boolean; remainingPercent?: number }>,
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t190-failover-'));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, '.mbot');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });

  const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
  cleanups.push(() => sqliteStore.close());
  const managedStore = new ManagedHarnessStore(sqliteStore.db);
  const engineService = new EngineService({
    stateDir,
    workspaceRoot: tmp,
    binaryOptions: { env: { PATH: binDir } },
  });

  const scripted = createScriptedAgyAdapter(onPrompt);
  const server = new SessionRunnerBrokerServer({ stateDir, adapters: { agy: scripted.adapter } });
  await server.start();
  cleanups.push(() => server.shutdown({ killSessions: true }));
  const discovery = readBrokerDiscoveryRecord(stateDir)!;
  const client = await SessionRunnerBrokerClient.connect(discovery);
  cleanups.push(() => client.closeClientOnly());

  const settledRuns: ManagedHarnessRunRecord[] = [];
  const streamEvents: DaemonStreamEnvelope[] = [];
  let seq = 0;
  const manager = new ManagedHarnessManager({
    managedStore,
    sqliteStore,
    workspaceRoot: tmp,
    stateDir,
    engineService,
    getBrokerClient: async () => client,
    emitStreamEvent: (ev) => {
      const envelope: DaemonStreamEnvelope = {
        seq: ++seq,
        timestamp: ev.timestamp ?? new Date().toISOString(),
        conversationId: ev.conversationId,
        threadId: ev.threadId,
        payload: ev.payload,
      };
      streamEvents.push(envelope);
      return envelope;
    },
    onRunSettled: (run) => { settledRuns.push(run); },
  });
  cleanups.push(() => manager.closeAll({ killSessions: true }));

  const pool = engineService.agyAccountPool;
  for (const spec of accountSpecs) {
    const acc = pool.upsertImportedAccount(
      { accountId: spec.id, token: makeToken(`1//0${spec.id}`, `${spec.id}@example.com`), subscriptionTier: spec.tier },
      { setDefault: spec.isDefault },
    ).account;
    if (spec.remainingPercent !== undefined) {
      engineService.configStore.updateAgyAccount(acc.id, {
        quotaGroups: [
          { groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-w', label: 'Weekly', window: 'weekly', remainingPercent: spec.remainingPercent, resetTime: null }] },
        ],
      });
    }
  }
  pool.updatePoolStrategy('order');

  return { manager, pool, scripted, settledRuns, streamEvents };
}

describe('Track T190: Managed AGY child harness pseudo-success & auto-failover', () => {
  it('detects standalone pseudo-success and recoverable turn_error while ignoring mixed prose and non-account errors', () => {
    assert.equal(MAX_MANAGED_AGY_FAILOVER_RETRIES, 2);

    const reachedMsg = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 160h10m36s.';
    const pseudoErr = detectManagedAgyRecoverableError(
      { harness: 'agy', textBuffer: reachedMsg },
      { kind: 'turn_completed', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', stopReason: 'end_turn' },
    );
    assert.match(pseudoErr ?? '', /Individual quota reached/);

    const mixedProse = detectManagedAgyRecoverableError(
      { harness: 'agy', textBuffer: `Task done.\n${reachedMsg}` },
      { kind: 'turn_completed', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', stopReason: 'end_turn' },
    );
    assert.equal(mixedProse, null);

    const recoverableTurnErr = detectManagedAgyRecoverableError(
      { harness: 'agy', textBuffer: '' },
      { kind: 'turn_error', seq: 2, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', code: '429', message: 'RESOURCE_EXHAUSTED' },
    );
    assert.equal(recoverableTurnErr, '429 RESOURCE_EXHAUSTED');

    const nonRecoverable = detectManagedAgyRecoverableError(
      { harness: 'agy', textBuffer: '' },
      { kind: 'turn_error', seq: 2, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', code: 'E_CRASH', message: 'segfault in tool' },
    );
    assert.equal(nonRecoverable, null);
  });

  it('auto-fails over from pseudo-success ⚠ quota reached onto a healthy account under the same runId', async () => {
    const { manager, pool, scripted, settledRuns, streamEvents } = await setupManagerWithAgyAccounts(
      async (_req, _prompt, attempt, emit) => {
        if (attempt === 1) {
          emit({
            kind: 'text_delta',
            turnId: 'turn-1',
            delta: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 160h10m36s.',
          });
          emit({ kind: 'turn_completed', turnId: 'turn-1', stopReason: 'end_turn', usage: { totalContextTokens: 50 } });
          return;
        }
        emit({ kind: 'text_delta', turnId: 'turn-2', delta: 'Recovered clean answer from acct-pro-2' });
        emit({ kind: 'turn_completed', turnId: 'turn-2', stopReason: 'end_turn', usage: { totalContextTokens: 200 } });
      },
      [
        { id: 'acct-free-1', tier: 'Antigravity Starter Quota', isDefault: true, remainingPercent: 100 },
        { id: 'acct-pro-2', tier: 'Google AI Pro', remainingPercent: 84 },
      ],
    );

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t190-1',
      parentPartnerId: 'lead',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'lo-worker',
      prompt: 'Check quota failover',
      wait: true,
      timeoutMs: 10_000,
    });

    assert.equal(run.status, 'completed');
    assert.equal(run.agyAccountId, 'acct-pro-2');
    assert.equal(run.finalOutput, 'Recovered clean answer from acct-pro-2');
    assert.equal(scripted.openRequests.length, 2);
    assert.notEqual(scripted.openRequests[0]?.geminiDir, scripted.openRequests[1]?.geminiDir);

    // Failed account cooled down with clamped 24h TTL and zero leaked leases
    const acct1 = pool.listAccounts().find((a) => a.id === 'acct-free-1')!;
    assert.equal(acct1.status, 'cooldown');
    const cooldownMs = Date.parse(acct1.cooldownUntil!) - Date.now();
    assert.ok(cooldownMs > MAX_PASSIVE_COOLDOWN_MS - 60_000 && cooldownMs <= MAX_PASSIVE_COOLDOWN_MS);
    assert.equal(pool.getActiveLeases('acct-free-1'), 0);
    assert.equal(pool.getActiveLeases('acct-pro-2'), 0);

    // Same runId used throughout; onRunSettled fired exactly once
    assert.equal(settledRuns.length, 1);
    assert.equal(settledRuns[0]?.runId, run.runId);
    const updatedEvents = streamEvents
      .filter((e) => e.payload.type === 'managed_harness_updated' && e.payload.run.runId === run.runId)
      .map((e) => (e.payload as { type: 'managed_harness_updated'; run: ManagedHarnessRunRecord }).run);
    assert.ok(updatedEvents.some((r) => r.status === 'running' && r.agyAccountId === 'acct-pro-2' && r.textBuffer === ''));
  });

  it('retries up to MAX_MANAGED_AGY_FAILOVER_RETRIES (2) across turn_error 429 + #3501 and succeeds on 3rd account', async () => {
    const { manager, pool, scripted, settledRuns } = await setupManagerWithAgyAccounts(
      async (_req, _prompt, attempt, emit) => {
        if (attempt === 1) {
          emit({ kind: 'turn_error', turnId: 't1', code: '429', message: 'RESOURCE_EXHAUSTED: retry after 60s' });
          return;
        }
        if (attempt === 2) {
          emit({ kind: 'turn_error', turnId: 't2', code: '403', message: 'SUBSCRIPTION_REQUIRED (#3501) https://example.test/verify' });
          return;
        }
        emit({ kind: 'text_delta', turnId: 't3', delta: 'Succeeded on 3rd account' });
        emit({ kind: 'turn_completed', turnId: 't3', stopReason: 'end_turn', usage: { totalContextTokens: 120 } });
      },
      [
        { id: 'acct-1', tier: 'Google AI Pro', isDefault: true, remainingPercent: 80 },
        { id: 'acct-2', tier: 'Google AI Pro', remainingPercent: 75 },
        { id: 'acct-3', tier: 'Google AI Pro', remainingPercent: 70 },
      ],
    );

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t190-2',
      parentPartnerId: 'lead',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'lo-worker',
      prompt: 'Three-hop retry',
      wait: true,
      timeoutMs: 10_000,
    });

    assert.equal(run.status, 'completed');
    assert.equal(run.agyAccountId, 'acct-3');
    assert.equal(run.finalOutput, 'Succeeded on 3rd account');
    assert.equal(scripted.openRequests.length, 3);
    assert.equal(pool.listAccounts().find((a) => a.id === 'acct-1')?.status, 'cooldown');
    assert.equal(pool.listAccounts().find((a) => a.id === 'acct-2')?.status, 'verification-required');
    assert.equal(pool.getActiveLeases('acct-1'), 0);
    assert.equal(pool.getActiveLeases('acct-2'), 0);
    assert.equal(pool.getActiveLeases('acct-3'), 0);
    assert.equal(settledRuns.length, 1);
  });

  it('stops after MAX_MANAGED_AGY_FAILOVER_RETRIES (2) when all accounts emit pseudo-success and marks failed (never completed)', async () => {
    const { manager, pool, scripted, settledRuns } = await setupManagerWithAgyAccounts(
      async (_req, _prompt, attempt, emit) => {
        emit({
          kind: 'text_delta',
          turnId: `t-${attempt}`,
          delta: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m.',
        });
        emit({ kind: 'turn_completed', turnId: `t-${attempt}`, stopReason: 'end_turn' });
      },
      [
        { id: 'acct-a', tier: 'Google AI Pro', isDefault: true, remainingPercent: 80 },
        { id: 'acct-b', tier: 'Google AI Pro', remainingPercent: 75 },
        { id: 'acct-c', tier: 'Google AI Pro', remainingPercent: 70 },
        { id: 'acct-d', tier: 'Google AI Pro', remainingPercent: 65 },
      ],
    );

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t190-3',
      parentPartnerId: 'lead',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'lo-worker',
      prompt: 'Exhausted pool test',
      wait: true,
      timeoutMs: 10_000,
    });

    assert.equal(scripted.openRequests.length, 3); // 1 initial + 2 retries
    assert.equal(run.status, 'failed');
    assert.match(run.errorMessage ?? '', /Individual quota reached/);
    assert.equal(settledRuns.length, 1);
    assert.equal(pool.getActiveLeases('acct-a'), 0);
    assert.equal(pool.getActiveLeases('acct-b'), 0);
    assert.equal(pool.getActiveLeases('acct-c'), 0);
  });

  it('marks pseudo-success as failed immediately when no replacement account exists', async () => {
    const { manager, pool, scripted } = await setupManagerWithAgyAccounts(
      async (_req, _prompt, _attempt, emit) => {
        emit({
          kind: 'text_delta',
          turnId: 't-only',
          delta: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 45m12s.',
        });
        emit({ kind: 'turn_completed', turnId: 't-only', stopReason: 'end_turn' });
      },
      [{ id: 'acct-solo', tier: 'Google AI Pro', isDefault: true, remainingPercent: 50 }],
    );

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t190-4',
      parentPartnerId: 'lead',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'lo-worker',
      prompt: 'Solo pseudo-success',
      wait: true,
      timeoutMs: 10_000,
    });

    assert.equal(scripted.openRequests.length, 1);
    assert.equal(run.status, 'failed');
    assert.match(run.errorMessage ?? '', /Individual quota reached/);
    assert.equal(pool.listAccounts().find((a) => a.id === 'acct-solo')?.status, 'cooldown');
    assert.equal(pool.getActiveLeases('acct-solo'), 0);
  });
});
