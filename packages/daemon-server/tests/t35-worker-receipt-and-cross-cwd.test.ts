/**
 * Purpose: Tests for Track T35 Pillar 4 (cross-cwd board_read guard) and Pillar 5 (affairKey persistence & worker/verifier receipts).
 * Context: Verifies ManagedHarnessStore affair_key migration, recordManagedHarnessReceipt/recordWorkerReceiptFromRun, and RuntimeMcpHost cross-cwd rules.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t35-worker-receipt-and-cross-cwd.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite) and @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
} from '@multiagent/agent-bridge/contracts';
import { GroupAffairsStore, GroupBlackboardStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import type { ManagedHarnessRunRecord } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  BlackboardCoordinator,
  MbotDaemonService,
  RuntimeMcpHost,
  recordManagedHarnessReceipt,
  wireWorkflowBlackboardSubsystem,
} from '../src/orchestrator/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSnapshot(partnerId: string): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: `soul-${partnerId}`,
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: `epoch-${partnerId}`,
    createdAt: '2026-12-07T00:00:00.000Z',
  };
}

function writePartnerFixture(partnersRootDir: string, partnerId: string, extra: Record<string, unknown> = {}): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Test partner ${partnerId}`,
      modelTier: 'pro',
      defaultHarness: 'claude-code',
      mainAgent: true,
      subagent: true,
      inheritCustomizations: false,
      nativeTools: ['Read'],
      skillMode: 'allowlist',
      skills: [],
      mcpMode: 'allowlist',
      mcpServers: [],
      ...extra,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\n`, 'utf8');
}

function makeRunRecord(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'lead',
    daemonSessionId: 'ds-1',
    externalSessionId: 'ext-1',
    harness: 'claude-code',
    role: 'worker',
    title: 'Implement module',
    cwd: '/tmp/ws',
    requestedModel: null,
    resolvedModel: 'auto/gemini-4-hydrogen',
    modelSource: 'harness-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'completed',
    brokerManaged: true,
    prompt: 'Do task',
    thinkingBuffer: '',
    textBuffer: 'Worker finished task',
    toolCalls: [],
    finalOutput: 'Implemented src/a.ts cleanly',
    errorMessage: null,
    contextTokens: 120,
    startedAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:01:00.000Z',
    completedAt: '2026-12-07T00:01:00.000Z',
    durationMs: 1000,
    affairKey: 'A-1',
    ...overrides,
  };
}

function createFakeAdapter(harness: HarnessId): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${Math.random().toString(16).slice(2, 8)}`;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      let seq = 0;
      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = {
          ...partial,
          seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const l of listeners) l(ev);
      };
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
          state: 'idle',
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? 'turn-1';
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          emit({
            kind: 'tool_call',
            call: {
              toolCallId: 'tc-write-1',
              canonicalName: 'Write',
              kind: 'edit',
              toolName: 'Write',
              arguments: { file_path: 'src/delivered.ts' },
              status: 'completed',
            },
          });
          emit({ kind: 'text_delta', turnId, delta: 'Delivered src/delivered.ts' });
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 80 } });
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

describe('T35 Pillar 5: affairKey persistence & worker/verifier receipts', () => {
  it('migrates legacy managed_harness_runs, persists affairKey, and records worker/verifier receipts', () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());

    // Simulate legacy table lacking affair_key, notify_on_complete, completion_notified_at
    db.exec(`
      CREATE TABLE managed_harness_runs (
        run_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_partner_id TEXT NOT NULL,
        daemon_session_id TEXT NOT NULL,
        external_session_id TEXT,
        harness TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        requested_model TEXT,
        resolved_model TEXT NOT NULL,
        model_source TEXT NOT NULL,
        effort_level TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_managed INTEGER NOT NULL DEFAULT 1,
        prompt TEXT NOT NULL,
        thinking_buffer TEXT NOT NULL DEFAULT '',
        text_buffer TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        final_output TEXT,
        error_message TEXT,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER,
        launch_command_json TEXT
      );
    `);

    const store = new ManagedHarnessStore(db);
    const workerRun = makeRunRecord({ runId: 'run-worker-1', affairKey: 'A-1' });
    store.upsertRun(workerRun);
    assert.equal(store.getRun('run-worker-1')?.affairKey, 'A-1');
    assert.equal(store.listRuns('conv-1')[0]?.affairKey, 'A-1');

    const affairsStore = new GroupAffairsStore(db);
    affairsStore.applyAffairPatches('conv-1', [
      { action: 'ADD', affairKey: 'A-1', title: 'Build receipt bridge', status: 'in_progress', actorRole: 'lead' },
    ]);

    // Worker completion -> DeliverableReceipt + in_progress -> awaiting_verify (never done)
    const afterWorker = recordManagedHarnessReceipt({
      run: workerRun,
      affairsStore,
      touchedFiles: ['src/a.ts', 'tests/a.test.ts'],
    });
    assert.ok(afterWorker);
    assert.equal(afterWorker.status, 'awaiting_verify');
    assert.equal(afterWorker.verdict, 'pending');
    assert.equal(afterWorker.deliverables.length, 1);
    assert.equal(afterWorker.deliverables[0]?.runId, 'run-worker-1');
    assert.deepEqual(afterWorker.deliverables[0]?.files, ['src/a.ts', 'tests/a.test.ts']);

    // Failed worker -> records unresolvedRisks without advancing to awaiting_verify
    affairsStore.applyAffairPatches('conv-1', [
      { action: 'ADD', affairKey: 'A-2', title: 'Failing task', status: 'in_progress', actorRole: 'lead' },
    ]);
    const failedWorker = makeRunRecord({
      runId: 'run-worker-fail',
      affairKey: 'A-2',
      status: 'failed',
      finalOutput: null,
      errorMessage: 'Build exited with 1',
    });
    const afterFail = recordManagedHarnessReceipt({ run: failedWorker, affairsStore, touchedFiles: [] });
    assert.ok(afterFail);
    assert.equal(afterFail.status, 'in_progress');
    assert.deepEqual(afterFail.deliverables[0]?.unresolvedRisks, ['Build exited with 1']);

    // Verifier completion -> VerificationEvidence without forcing status = done
    const verifierPass = makeRunRecord({
      runId: 'run-verifier-1',
      role: 'lo-verifier',
      affairKey: 'A-1',
      status: 'completed',
      finalOutput: 'All tests passed',
    });
    const afterVerify = recordManagedHarnessReceipt({ run: verifierPass, affairsStore });
    assert.ok(afterVerify);
    assert.equal(afterVerify.status, 'awaiting_verify');
    assert.equal(afterVerify.verdict, 'passed');
    assert.equal(afterVerify.evidence.length, 1);
    assert.equal(afterVerify.evidence[0]?.verifierId, 'lo-verifier');
  });

  it('wires spawnManagedHarness affairKey through MbotDaemonService onRunSettled into GroupAffairsStore', async () => {
    const root = mkTempDir('mbot-t35-daemon-');
    const stateDir = path.join(root, 'state');
    const brokerStateDir = path.join(root, 'broker-state');
    const workspaceRoot = path.join(root, 'ws');
    const partnersRootDir = path.join(root, 'partners');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(brokerStateDir, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    writePartnerFixture(partnersRootDir, 'default');

    const brokerServer = new SessionRunnerBrokerServer({
      stateDir: brokerStateDir,
      adapters: { 'claude-code': createFakeAdapter('claude-code') },
    });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const discovery = readBrokerDiscoveryRecord(brokerStateDir);
    assert.ok(discovery);
    const brokerClient = await SessionRunnerBrokerClient.connect(discovery);
    cleanups.push(() => brokerClient.closeClientOnly());

    const service = new MbotDaemonService({
      dbPath: ':memory:',
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'auto',
      brokerClient,
      autoStartScheduler: false,
    });
    cleanups.push(() => service.close());

    const conv = await service.createConversation({
      kind: 'group',
      title: 'T35 Managed Receipt',
      cwd: workspaceRoot,
      members: [{ partnerId: 'default', harness: 'claude-code', role: 'lead' }],
    });
    service.workflowBlackboard.patchConversationAffairs(conv.id, [
      { action: 'ADD', affairKey: 'A-10', title: 'Deliver file', status: 'in_progress', actorRole: 'lead' },
    ]);

    const settled = await service.spawnManagedHarness({
      parentConversationId: conv.id,
      parentPartnerId: 'default',
      harness: 'claude-code',
      role: 'worker',
      prompt: 'Create delivered.ts',
      affairKey: 'A-10',
      wait: true,
    });
    assert.equal(settled.status, 'completed');
    assert.equal(settled.affairKey, 'A-10');

    const affair = service.workflowBlackboard.affairsStore.getAffairByKey(conv.id, 'A-10');
    assert.ok(affair);
    assert.equal(affair.status, 'awaiting_verify');
    assert.equal(affair.deliverables.length, 1);
    assert.deepEqual(affair.deliverables[0]?.files, ['src/delivered.ts']);
  });
});

describe('T35 Pillar 4: RuntimeMcpHost cross-cwd board_read guard', () => {
  it('allows same-cwd cross-conv reads, rejects cross-cwd for regular partners, and allows cross-cwd for @default', async () => {
    const root = mkTempDir('mbot-t35-cwd-');
    const wsAlpha = path.join(root, 'ws-alpha');
    const wsBeta = path.join(root, 'ws-beta');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const blackboardStore = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const capabilityRegistry = new CapabilityRegistryService(path.join(root, '.mbot'));
    const coordinator = new BlackboardCoordinator({
      store,
      blackboardStore,
      orchestration: {
        getQueueStatus: () => ({ items: [] }),
        cancelQueuedMessage: () => true,
      } as never,
      appendChatMessage: () => {
        throw new Error('unexpected appendChatMessage');
      },
    });
    const runtimeMcpHost = new RuntimeMcpHost({
      capabilityRegistry,
      blackboardStore,
    });
    cleanups.push(() => runtimeMcpHost.close());

    const wired = wireWorkflowBlackboardSubsystem({
      store,
      blackboardStore,
      blackboardCoordinator: coordinator,
      runtimeMcpHost,
      emitWorkflowUpdated: () => {},
    });
    assert.ok(wired.affairsStore);
    assert.ok(wired.workflowStore);
    assert.equal(typeof wired.resolveConversationCwd, 'function');

    const makeConv = (id: string, title: string, cwd: string) =>
      store.createConversation({
        id,
        kind: 'group',
        title,
        replyMode: 'all',
        cwd,
        keepAlive: true,
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
        members: [{ conversationId: id, partnerId: 'worker-bot', harness: 'claude-code', role: 'specialist', position: 0, lastSeenSeq: 0 }],
      });

    const convA1 = makeConv('conv-alpha-1', 'Alpha One', wsAlpha);
    const convA2 = makeConv('conv-alpha-2', 'Alpha Two', wsAlpha);
    const convBeta = makeConv('conv-beta-1', 'Beta One', wsBeta);

    wired.patchConversationAffairs(convA2.id, [
      { action: 'ADD', affairKey: 'A-1', title: 'Alpha2 affair', status: 'in_progress', actorRole: 'lead' },
    ]);
    wired.patchConversationAffairs(convBeta.id, [
      { action: 'ADD', affairKey: 'A-9', title: 'Beta affair', status: 'in_progress', actorRole: 'lead' },
    ]);

    const workerSession = await runtimeMcpHost.bindSession({
      partnerId: 'worker-bot',
      conversationId: convA1.id,
      workspaceRoot: wsAlpha,
      snapshot: makeSnapshot('worker-bot'),
      mbotControlEnabled: false,
    });
    const defaultSession = await runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: convA1.id,
      workspaceRoot: wsAlpha,
      snapshot: makeSnapshot('default'),
    });

    // 1) Same-cwd cross-conversation board_read ALLOWED for regular partner
    const sameCwdResult = await workerSession.tools.board_read!({
      conversationId: convA2.id,
      preset: 'affairs_only',
    });
    assert.equal(sameCwdResult.conversationId, convA2.id);

    // 2) Cross-cwd cross-conversation board_read REJECTED for regular partner (by conversationId & by cwd)
    await assert.rejects(
      () => workerSession.tools.board_read!({ conversationId: convBeta.id, preset: 'affairs_only' }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => workerSession.tools.board_read!({ cwd: wsBeta, preset: 'affairs_only' }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );

    // 3) Cross-cwd cross-conversation board_read ALLOWED for @default
    const defaultCrossCwd = await defaultSession.tools.board_read!({
      conversationId: convBeta.id,
      preset: 'affairs_only',
    });
    assert.equal(defaultCrossCwd.conversationId, convBeta.id);
  });
});
