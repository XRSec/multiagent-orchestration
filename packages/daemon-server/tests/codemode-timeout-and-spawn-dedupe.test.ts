/**
 * Purpose: Unit and integration tests for RuntimeMcpHost codemode timeout forwarding and 15s ManagedHarness spawn deduplication.
 * Context: Covers Track T21 Pillar A (65_000ms RuntimeMcpHost/MbotRuntimeMcpServer default and managed-harness-dedupe.ts guard).
 * Exports/Usage: Executed via `node --test tests/codemode-timeout-and-spawn-dedupe.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/orchestrator/runtime-mcp-host.ts, ../src/orchestrator/managed-harness-dedupe.ts.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
  type ManagedHarnessToolBridge,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import type { ManagedHarnessRunRecord } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  DEFAULT_SPAWN_DEDUPE_WINDOW_MS,
  findRecentDuplicateRunningHarness,
} from '../src/orchestrator/managed-harness-dedupe.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { RuntimeMcpHost } from '../src/orchestrator/runtime-mcp-host.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(stopReason?: string, totalContextTokens?: number): void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSnapshot(): PartnerRuntimeSnapshot {
  return {
    partnerId: 'mtcode',
    harness: 'claude-code',
    soulSha256: 'soul-sha',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'epoch-1',
    createdAt: new Date().toISOString(),
  };
}

function makeRunRecord(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'mtcode',
    daemonSessionId: 'ds-1',
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lo-worker',
    title: 'Implement Feature A',
    cwd: '/tmp/ws',
    requestedModel: null,
    resolvedModel: 'auto/gemini-4-hydrogen',
    modelSource: 'harness-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'running',
    brokerManaged: true,
    prompt: 'Do task',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-06T12:00:00.000Z',
    updatedAt: '2026-12-06T12:00:00.000Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

function invokeExternalRpc(
  host: RuntimeMcpHost,
  token: string,
  rpcBody: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter() as EventEmitter & {
      method: string;
      url: string;
      headers: Record<string, string>;
      destroy: () => void;
    };
    req.method = 'POST';
    req.url = `/mcp/runtime/${token}`;
    req.headers = { 'content-type': 'application/json' };
    req.destroy = () => {};

    let statusCode = 200;
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      end(chunk?: string | Buffer) {
        try {
          const text = typeof chunk === 'string' ? chunk : chunk ? chunk.toString('utf8') : '{}';
          resolve({ status: statusCode, body: JSON.parse(text) as Record<string, unknown> });
        } catch (err) {
          reject(err);
        }
      },
    } as unknown as ServerResponse;

    void host.handleExternalHttpRequest(req as unknown as IncomingMessage, res, token).catch(reject);
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(rpcBody), 'utf8'));
      req.emit('end');
    });
  });
}

function createFakeAdapter(
  harness: HarnessId,
  controls: FakeSessionControl[],
  options?: { holdTurn?: boolean },
): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? 'sess-1';
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      const ctrl: FakeSessionControl = {
        request,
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
        finishTurn(stopReason = 'end_turn', totalContextTokens = 100) {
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
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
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
          if (!options?.holdTurn) {
            ctrl.emit({ kind: 'text_delta', turnId, delta: `Echo: ${input.text}` });
            ctrl.finishTurn('end_turn', 100);
          }
          return { turnId };
        },
        async steer() {
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

describe('RuntimeMcpHost codemode timeout forwarding', () => {
  it('defaults MbotRuntimeMcpServer timeout to 65_000ms and respects custom codemodeTimeoutMs override', async (t) => {
    assert.equal(DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS, 65_000);
    const tmp = mkTempDir('rmh-timeout-');
    const sqlite = new DaemonSqliteStore(path.join(tmp, 'daemon.sqlite'));
    cleanups.push(() => sqlite.close());
    const blackboardStore = new GroupBlackboardStore(sqlite.db, { mbotDir: tmp });
    const capabilityRegistry = new CapabilityRegistryService(tmp);

    const hangingBridge: ManagedHarnessToolBridge = {
      spawnHarness: async () => { throw new Error('unused'); },
      waitHarnesses: async () => new Promise(() => {}),
      listHarnesses: async () => [],
      readHarness: async () => { throw new Error('unused'); },
      steerHarness: async () => ({ runId: 'r', ok: false, outcome: 'not_running' }),
      abortHarness: async () => ({ runId: 'r', ok: true, status: 'aborted' }),
    };

    // 1) Custom codemodeTimeoutMs is forwarded to MbotRuntimeMcpServer
    const customHost = new RuntimeMcpHost({
      capabilityRegistry,
      blackboardStore,
      codemodeTimeoutMs: 75,
      createHarnessBridge: () => hangingBridge,
    });
    customHost.attachExternalBaseUrl('http://127.0.0.1:4310/mcp/runtime');
    cleanups.push(() => customHost.close());
    const customBound = await customHost.bindSession({
      partnerId: 'mtcode',
      conversationId: 'conv-custom',
      workspaceRoot: tmp,
      snapshot: makeSnapshot(),
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const customPending = invokeExternalRpc(customHost, customBound.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.wait_harness({ runIds: ["r-1"] });' },
        },
      });
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      t.mock.timers.tick(75);
      const customRes = await customPending;
      assert.equal(customRes.status, 200);
      const result = customRes.body.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? '', /timed out after 75ms/);
    } finally {
      t.mock.timers.reset();
    }

    // 2) Default RuntimeMcpHost uses 65_000ms (survives past 10_000ms and times out at 65_000ms)
    const defaultHost = new RuntimeMcpHost({
      capabilityRegistry,
      blackboardStore,
      createHarnessBridge: () => hangingBridge,
    });
    defaultHost.attachExternalBaseUrl('http://127.0.0.1:4310/mcp/runtime');
    cleanups.push(() => defaultHost.close());
    const defaultBound = await defaultHost.bindSession({
      partnerId: 'mtcode',
      conversationId: 'conv-default',
      workspaceRoot: tmp,
      snapshot: makeSnapshot(),
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let settled = false;
      const defaultPending = invokeExternalRpc(defaultHost, defaultBound.token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.wait_harness({ runIds: ["r-1"] });' },
        },
      }).then((res) => {
        settled = true;
        return res;
      });
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      t.mock.timers.tick(45_000);
      await new Promise((r) => queueMicrotask(() => r(undefined)));
      assert.equal(settled, false, '45s chunk wait must not prematurely time out at 10s or 45s');
      t.mock.timers.tick(20_000);
      const defaultRes = await defaultPending;
      const result = defaultRes.body.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? '', /timed out after 65000ms/);
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe('findRecentDuplicateRunningHarness', () => {
  it('matches case-insensitive trimmed titles within 15s and rejects non-matching or expired runs', () => {
    assert.equal(DEFAULT_SPAWN_DEDUPE_WINDOW_MS, 15_000);
    const baseMs = Date.parse('2026-12-06T12:00:10.000Z');
    const active = makeRunRecord({
      runId: 'run-active',
      title: 'Implement Feature A',
      startedAt: '2026-12-06T12:00:00.000Z',
    });

    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: '  implement feature a  ',
      }, baseMs)?.runId,
      'run-active',
    );

    // Empty / whitespace / undefined title is never deduped
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: '   ',
      }, baseMs),
      undefined,
    );
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
      }, baseMs),
      undefined,
    );

    // Different role / conversation / title do not match
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-scout',
        title: 'Implement Feature A',
      }, baseMs),
      undefined,
    );
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-2',
        role: 'lo-worker',
        title: 'Implement Feature A',
      }, baseMs),
      undefined,
    );
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: 'Implement Feature B',
      }, baseMs),
      undefined,
    );

    // Non-running status ignored
    assert.equal(
      findRecentDuplicateRunningHarness([makeRunRecord({ status: 'completed' })], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: 'Implement Feature A',
      }, baseMs),
      undefined,
    );

    // Outside 15s window (15_001ms elapsed) ignored; exact 15_000ms matched
    const startMs = Date.parse(active.startedAt);
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: 'Implement Feature A',
      }, startMs + 15_000)?.runId,
      'run-active',
    );
    assert.equal(
      findRecentDuplicateRunningHarness([active], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: 'Implement Feature A',
      }, startMs + 15_001),
      undefined,
    );

    // Multiple matches pick most recently started
    const older = makeRunRecord({ runId: 'run-older', startedAt: '2026-12-06T12:00:00.000Z' });
    const newer = makeRunRecord({ runId: 'run-newer', startedAt: '2026-12-06T12:00:06.000Z' });
    assert.equal(
      findRecentDuplicateRunningHarness([older, newer], {
        parentConversationId: 'conv-1',
        role: 'lo-worker',
        title: 'Implement Feature A',
      }, baseMs)?.runId,
      'run-newer',
    );
  });

  it('scopes deduplication by harness and parentThreadId when provided', () => {
    const baseMs = Date.parse('2026-12-06T12:00:10.000Z');
    const threadedClaude = makeRunRecord({
      runId: 'run-claude-t1',
      harness: 'claude-code',
      parentThreadId: 'thread-1',
      title: 'Task A',
      startedAt: '2026-12-06T12:00:00.000Z',
    });
    const rootAgy = makeRunRecord({
      runId: 'run-agy-root',
      harness: 'agy',
      parentThreadId: null,
      title: 'Task A',
      startedAt: '2026-12-06T12:00:02.000Z',
    });

    // Exact harness + parentThreadId matches
    assert.equal(
      findRecentDuplicateRunningHarness([threadedClaude, rootAgy], {
        parentConversationId: 'conv-1',
        parentThreadId: 'thread-1',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs)?.runId,
      'run-claude-t1',
    );

    // Distinct harness does not collide
    assert.equal(
      findRecentDuplicateRunningHarness([threadedClaude], {
        parentConversationId: 'conv-1',
        parentThreadId: 'thread-1',
        harness: 'agy',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs),
      undefined,
    );

    // Distinct parentThreadId (including null vs string) does not collide
    assert.equal(
      findRecentDuplicateRunningHarness([threadedClaude], {
        parentConversationId: 'conv-1',
        parentThreadId: 'thread-2',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs),
      undefined,
    );
    assert.equal(
      findRecentDuplicateRunningHarness([threadedClaude], {
        parentConversationId: 'conv-1',
        parentThreadId: null,
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs),
      undefined,
    );
    assert.equal(
      findRecentDuplicateRunningHarness([rootAgy], {
        parentConversationId: 'conv-1',
        parentThreadId: null,
        harness: 'agy',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs)?.runId,
      'run-agy-root',
    );
    assert.equal(
      findRecentDuplicateRunningHarness([rootAgy], {
        parentConversationId: 'conv-1',
        parentThreadId: 'thread-1',
        harness: 'agy',
        role: 'lo-worker',
        title: 'Task A',
      }, baseMs),
      undefined,
    );
  });
});

describe('ManagedHarnessManager 15s duplicate-spawn guard', () => {
  it('reuses active running run within 15s (wait: false & wait: true) and spawns normally when distinct, completed, or expired', async () => {
    const tmp = mkTempDir('mhm-dedupe-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
      localCleanups.push(() => sqliteStore.close());
      const managedStore = new ManagedHarnessStore(sqliteStore.db);

      const controls: FakeSessionControl[] = [];
      const broker = new SessionRunnerBrokerServer({
        stateDir,
        adapters: { 'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }) },
      });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const discovery = readBrokerDiscoveryRecord(stateDir)!;
      const client = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => client.closeClientOnly());

      const manager = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        getBrokerClient: async () => client,
        emitStreamEvent: (ev) => ({
          seq: 1,
          timestamp: ev.timestamp ?? new Date().toISOString(),
          conversationId: ev.conversationId,
          threadId: ev.threadId,
          payload: ev.payload,
        }),
      });
      localCleanups.push(() => manager.closeAll({ killSessions: true }));

      // 1) Initial spawn
      const first = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Lane 1 Task',
        prompt: 'Execute lane 1',
      });
      assert.equal(controls.length, 1);

      // 2) Duplicate within 15s (wait: false, case/whitespace variant) returns same run without opening a second process
      const dupNoWait = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: '  lane 1 task ',
        prompt: 'Retry lane 1',
        wait: false,
      });
      assert.equal(dupNoWait.runId, first.runId);
      assert.equal(controls.length, 1);

      // 3) Duplicate within 15s (wait: true) attaches to the same run and returns settled output
      const dupWaitPromise = manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Lane 1 Task',
        prompt: 'Wait on lane 1',
        wait: true,
        timeoutMs: 5_000,
      });
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Finished lane 1' });
      controls[0]!.finishTurn('end_turn', 321);
      const dupSettled = await dupWaitPromise;
      assert.equal(dupSettled.runId, first.runId);
      assert.equal(dupSettled.status, 'completed');
      assert.equal(dupSettled.finalOutput, 'Finished lane 1');
      assert.equal(controls.length, 1);

      // 4) After completion, same title spawns a fresh run
      const afterComplete = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Lane 1 Task',
        prompt: 'Run again after completion',
      });
      assert.notEqual(afterComplete.runId, first.runId);
      assert.equal(controls.length, 2);

      // 5) Distinct title or role spawns separately
      const distinctTitle = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Lane 2 Task',
        prompt: 'Run lane 2',
      });
      assert.notEqual(distinctTitle.runId, afterComplete.runId);
      assert.equal(controls.length, 3);

      const distinctRole = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-scout',
        title: 'Lane 1 Task',
        prompt: 'Scout lane 1',
      });
      assert.notEqual(distinctRole.runId, afterComplete.runId);
      assert.equal(controls.length, 4);

      // 6) Outside 15s window (backdate startedAt by 20s) spawns a new run
      const stale = managedStore.getRun(afterComplete.runId)!;
      managedStore.upsertRun({
        ...stale,
        startedAt: new Date(Date.now() - 20_000).toISOString(),
      });
      const afterWindow = await manager.spawnManagedHarness({
        parentConversationId: 'conv-dedupe',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Lane 1 Task',
        prompt: 'Run after 15s dedupe window',
      });
      assert.notEqual(afterWindow.runId, afterComplete.runId);
      assert.equal(controls.length, 5);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('does not collide across distinct harnesses or parentThreadIds within 15s while reusing exact scope', async () => {
    const tmp = mkTempDir('mhm-dedupe-scope-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
      localCleanups.push(() => sqliteStore.close());
      const managedStore = new ManagedHarnessStore(sqliteStore.db);

      const controls: FakeSessionControl[] = [];
      const broker = new SessionRunnerBrokerServer({
        stateDir,
        adapters: {
          'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
          agy: createFakeAdapter('agy', controls, { holdTurn: true }),
        },
      });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const discovery = readBrokerDiscoveryRecord(stateDir)!;
      const client = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => client.closeClientOnly());

      const manager = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        getBrokerClient: async () => client,
        getCachedCatalog: () => ({
          models: [{
            id: 'gemini-2.5-pro',
            name: 'Gemini 2.5 Pro',
            engine: 'agy',
            isOrchestrator: false,
            effortLevels: ['low', 'medium', 'high'],
            supportsUltracode: false,
            available: true,
            enabled: true,
          }],
          agyModes: [],
          fetchedAt: new Date().toISOString(),
          fromCache: true,
        }),
        emitStreamEvent: (ev) => ({
          seq: 1,
          timestamp: ev.timestamp ?? new Date().toISOString(),
          conversationId: ev.conversationId,
          threadId: ev.threadId,
          payload: ev.payload,
        }),
      });
      localCleanups.push(() => manager.closeAll({ killSessions: true }));

      // 1) Claude Code in thread-a
      const claudeThreadA = await manager.spawnManagedHarness({
        parentConversationId: 'conv-scope',
        parentThreadId: 'thread-a',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
        prompt: 'Run claude in thread-a',
      });
      assert.equal(claudeThreadA.harness, 'claude-code');
      assert.equal(claudeThreadA.parentThreadId, 'thread-a');
      assert.equal(controls.length, 1);

      // 2) Distinct harness ('agy') in same conversation/thread/role/title does NOT collide
      const agyThreadA = await manager.spawnManagedHarness({
        parentConversationId: 'conv-scope',
        parentThreadId: 'thread-a',
        harness: 'agy',
        role: 'lo-worker',
        title: 'Task A',
        prompt: 'Run agy in thread-a',
      });
      assert.notEqual(agyThreadA.runId, claudeThreadA.runId);
      assert.equal(agyThreadA.harness, 'agy');
      assert.equal(controls.length, 2);

      // 3) Distinct parentThreadId ('thread-b' and null) with same harness does NOT collide
      const claudeThreadB = await manager.spawnManagedHarness({
        parentConversationId: 'conv-scope',
        parentThreadId: 'thread-b',
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
        prompt: 'Run claude in thread-b',
      });
      assert.notEqual(claudeThreadB.runId, claudeThreadA.runId);
      assert.equal(claudeThreadB.parentThreadId, 'thread-b');
      assert.equal(controls.length, 3);

      const claudeRoot = await manager.spawnManagedHarness({
        parentConversationId: 'conv-scope',
        parentThreadId: null,
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Task A',
        prompt: 'Run claude in root thread',
      });
      assert.notEqual(claudeRoot.runId, claudeThreadA.runId);
      assert.equal(claudeRoot.parentThreadId, null);
      assert.equal(controls.length, 4);

      // 4) Matching parentThreadId + resolved harness (even via inferred model) DOES reuse running run
      const reusedAgy = await manager.spawnManagedHarness({
        parentConversationId: 'conv-scope',
        parentThreadId: 'thread-a',
        model: 'gemini-2.5-pro',
        role: 'lo-worker',
        title: '  task a ',
        prompt: 'Retry agy in thread-a',
      });
      assert.equal(reusedAgy.runId, agyThreadA.runId);
      assert.equal(controls.length, 4);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });
});
