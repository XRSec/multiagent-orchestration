/**
 * Purpose: Deterministic unit tests for Track T13B ManagedHarnessManager reconcile hardening.
 * Context: Verifies running status preservation on BROKER_LIVE_UNREACHABLE, clean reattach on recovery, and failure only against confirmed healthy Broker.
 * Exports/Usage: Executed via `node --test tests/managed-harness-reconcile-guard.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/db/*, and ../src/orchestrator/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BrokerLiveUnreachableError,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createDefaultBuiltInArtifact,
  type HarnessAdapter,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge';
import type { ManagedHarnessRunRecord } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { isTransientBrokerDisconnectError } from '../src/orchestrator/managed-harness-helpers.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeControl {
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(stopReason?: string, totalContextTokens?: number): void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createHoldTurnAdapter(controls: FakeControl[]): HarnessAdapter {
  return {
    id: 'claude-code',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? 'sess-1';
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      const ctrl: FakeControl = {
        emit(partial) {
          seq += 1;
          const ev = {
            ...partial,
            seq,
            sessionId,
            partnerId: request.artifact.partnerId,
            timestamp: new Date().toISOString(),
          } as NormalizedTurnEvent;
          for (const l of listeners) l(ev);
        },
        finishTurn(stopReason = 'end_turn', totalContextTokens = 640) {
          const turnId = activeTurnId ?? 'turn-1';
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_completed', turnId, stopReason, usage: { totalContextTokens } });
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'claude-code',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'claude-code',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? 'turn-1';
          state = 'running';
          activeTurnId = turnId;
          ctrl.emit({ kind: 'turn_started', turnId, promptText: input.text });
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; activeTurnId = undefined; },
        subscribe(listener, opts) {
          if (opts?.afterSeq === undefined) listeners.add(listener);
          else listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() { state = 'closed'; listeners.clear(); },
      };
    },
  };
}

function buildSeededRunningRun(runId: string, daemonSessionId: string, cwd: string): ManagedHarnessRunRecord {
  const now = new Date().toISOString();
  return {
    runId,
    parentConversationId: 'conv-guard',
    parentThreadId: null,
    parentPartnerId: 'default',
    daemonSessionId,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lo-worker',
    title: 'Survive transient broker outage',
    cwd,
    requestedModel: null,
    resolvedModel: 'auto/gemini-4-hydrogen',
    modelSource: 'harness-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'running',
    brokerManaged: true,
    prompt: 'Keep running across transient unreachable error',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    durationMs: null,
  };
}

describe('Track T13B ManagedHarnessManager reconcile guards', () => {
  it('recognizes BROKER_LIVE_UNREACHABLE and socket-closed patterns as transient disconnect errors', () => {
    assert.equal(isTransientBrokerDisconnectError(new BrokerLiveUnreachableError(12345)), true);
    assert.equal(isTransientBrokerDisconnectError({ code: 'BROKER_LIVE_UNREACHABLE' }), true);
    assert.equal(
      isTransientBrokerDisconnectError(new Error('Live SessionRunnerBroker (pid=99) is temporarily unreachable; refusing to clobber active sessions')),
      true,
    );
    assert.equal(isTransientBrokerDisconnectError(new Error('Broker client socket closed')), true);
    assert.equal(isTransientBrokerDisconnectError(new Error('Fatal schema mismatch')), false);
  });

  it('preserves running status on transient BROKER_LIVE_UNREACHABLE and reattaches + settles on recovery', async () => {
    const tmp = mkTempDir('mhm-guard-reattach-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
      localCleanups.push(() => sqliteStore.close());
      const managedStore = new ManagedHarnessStore(sqliteStore.db);

      const controls: FakeControl[] = [];
      const server = new SessionRunnerBrokerServer({
        stateDir,
        adapters: { 'claude-code': createHoldTurnAdapter(controls) },
      });
      const discovery = await server.start();
      localCleanups.push(() => server.shutdown({ killSessions: true }));
      const seedClient = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => seedClient.closeClientOnly());

      const daemonSessionId = 'daemon-sess-live-1';
      const seedHandle = await seedClient.openSession({
        daemonSessionId,
        sessionId: daemonSessionId,
        artifact: createDefaultBuiltInArtifact({ partnerId: 'worker', harness: 'claude-code' }),
        cwd: tmp,
      });
      await seedHandle.sendPrompt({ turnId: 'turn-1', text: 'Run work' });
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Before outage. ' });
      await new Promise((r) => setTimeout(r, 30));
      await seedClient.closeClientOnly();
      await new Promise((r) => setTimeout(r, 60));

      const run = buildSeededRunningRun('run-live-1', daemonSessionId, tmp);
      managedStore.upsertRun(run);

      let brokerReachable = false;
      let recoveredClient: SessionRunnerBrokerClient | undefined;
      const manager = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        emitStreamEvent: (input) => ({
          seq: 1,
          timestamp: input.timestamp ?? new Date().toISOString(),
          conversationId: input.conversationId,
          threadId: input.threadId ?? null,
          payload: input.payload,
        }),
        getBrokerClient: async () => {
          if (!brokerReachable) {
            throw new BrokerLiveUnreachableError(discovery.pid, new Error('connect ECONNREFUSED'));
          }
          if (!recoveredClient) {
            recoveredClient = await SessionRunnerBrokerClient.connect(discovery);
            localCleanups.push(() => recoveredClient!.closeClientOnly());
          }
          return recoveredClient;
        },
      });
      localCleanups.push(() => manager.closeAll({ killSessions: true }));

      // Step 1: Transient BROKER_LIVE_UNREACHABLE must NOT mark running run as failed.
      const countDuringOutage = await manager.reconcileRunningHarnesses();
      assert.equal(countDuringOutage, 0);
      assert.equal(managedStore.getRun(run.runId)?.status, 'running');

      // Step 2: Buffer another chunk while still disconnected, then recover Broker reachability.
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'During outage. ' });
      await new Promise((r) => setTimeout(r, 30));

      brokerReachable = true;
      const countRecovered = await manager.reconcileRunningHarnesses();
      assert.equal(countRecovered, 1);

      const mid = managedStore.getRun(run.runId);
      assert.equal(mid?.status, 'running');
      assert.equal(mid?.textBuffer, 'Before outage. During outage. ');

      // Step 3: Live completion after reattach settles cleanly.
      const waitDone = manager.waitManagedHarnesses([run.runId], 5_000);
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'After recovery.' });
      controls[0]!.finishTurn('end_turn', 888);
      const [settled] = await waitDone;
      assert.equal(settled?.status, 'completed');
      assert.equal(settled?.finalOutput, 'Before outage. During outage. After recovery.');
      assert.equal(settled?.contextTokens, 888);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('marks missing or closed sessions as failed only when connected to a confirmed healthy Broker', async () => {
    const tmp = mkTempDir('mhm-guard-healthy-miss-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
      localCleanups.push(() => sqliteStore.close());
      const managedStore = new ManagedHarnessStore(sqliteStore.db);

      const controls: FakeControl[] = [];
      const server = new SessionRunnerBrokerServer({
        stateDir,
        adapters: { 'claude-code': createHoldTurnAdapter(controls) },
      });
      const discovery = await server.start();
      localCleanups.push(() => server.shutdown({ killSessions: true }));
      const client = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => client.closeClientOnly());

      const closedHandle = await client.openSession({
        daemonSessionId: 'daemon-closed-1',
        sessionId: 'daemon-closed-1',
        artifact: createDefaultBuiltInArtifact({ partnerId: 'worker', harness: 'claude-code' }),
        cwd: tmp,
      });
      await closedHandle.close();

      managedStore.upsertRun(buildSeededRunningRun('run-absent', 'daemon-absent-1', tmp));
      managedStore.upsertRun(buildSeededRunningRun('run-closed', 'daemon-closed-1', tmp));

      const manager = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        emitStreamEvent: (input) => ({
          seq: 1,
          timestamp: input.timestamp ?? new Date().toISOString(),
          conversationId: input.conversationId,
          threadId: input.threadId ?? null,
          payload: input.payload,
        }),
        getBrokerClient: async () => client,
      });
      localCleanups.push(() => manager.closeAll({ killSessions: true }));

      const reconciled = await manager.reconcileRunningHarnesses();
      assert.equal(reconciled, 0);
      assert.equal(managedStore.getRun('run-absent')?.status, 'failed');
      assert.match(managedStore.getRun('run-absent')?.errorMessage ?? '', /Broker session no longer active/);
      assert.equal(managedStore.getRun('run-closed')?.status, 'failed');
      assert.match(managedStore.getRun('run-closed')?.errorMessage ?? '', /Broker session no longer active/);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });
});
