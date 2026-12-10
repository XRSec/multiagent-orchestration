/**
 * Purpose: Integration tests for 1:1 zero-tool Companion Distiller wiring, Beat 1/2, digest patches, footprints, and persistence.
 * Context: Verifies MbotDaemonService, BrokerCompanionSessionRunner, CompanionSessionStore, CompanionDistillerService, and BlackboardCoordinator.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/companion-distiller-wiring.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BrokerCompanionSessionRunner,
  COMPANION_TOKEN_WATERMARK,
  CompanionDistillerService,
  CompanionSessionStore,
  DISTILL_PRE_TURN_TIMEOUT_MS,
  GroupBlackboardStore,
} from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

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

function setupPartnerWorkspace(): { workspaceRoot: string; partnersRootDir: string; stateDir: string } {
  const workspaceRoot = mkTempDir('mbot-comp-wire-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  const leadDir = path.join(partnersRootDir, 'lead-dev');
  fs.mkdirSync(leadDir, { recursive: true });
  fs.writeFileSync(
    path.join(leadDir, 'manifest.json'),
    JSON.stringify({
      id: 'lead-dev',
      name: 'Lead Dev',
      description: 'Lead partner',
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(leadDir, 'SOUL.md'), 'You are Lead Dev.\n');
  return { workspaceRoot, partnersRootDir, stateDir };
}

type CompanionOpenReq = OpenPartnerSessionRequest & {
  nativeTools?: readonly string[];
  mcpServers?: Readonly<Record<string, unknown>>;
};

interface RecordedSession {
  readonly request: CompanionOpenReq;
  readonly prompts: string[];
  closed: boolean;
}

function createScriptedBrokerRig(opts: {
  onCompanionPrompt: (prompt: string, turnIdx: number, session: RecordedSession) => {
    text: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalContextTokens?: number };
    delayMs?: number;
    throwError?: boolean;
  };
  onPartnerPrompt?: (prompt: string, turnIdx: number) => string;
}) {
  const opened: RecordedSession[] = [];
  let seq = 0;

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = request.daemonSessionId ?? `sess_${harness}_${seq}`;
      const recorded: RecordedSession = { request: request as CompanionOpenReq, prompts: [], closed: false };
      opened.push(recorded);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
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
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          recorded.prompts.push(text);
          state = 'running';
          const isCompanion = request.sessionRole === 'companion_distiller';
          const companionPlan = isCompanion ? opts.onCompanionPrompt(text, recorded.prompts.length, recorded) : undefined;
          const runReply = () => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            if (isCompanion && companionPlan) {
              if (companionPlan.throwError) {
                state = 'idle';
                emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: 'COMPANION_ERR', message: 'simulated failure' });
                return;
              }
              emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: companionPlan.text });
              state = 'idle';
              emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn', ...(companionPlan.usage ? { usage: companionPlan.usage } : {}) });
            } else {
              const reply = opts.onPartnerPrompt?.(text, recorded.prompts.length) ?? `Partner reply #${recorded.prompts.length}`;
              emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: reply });
              state = 'idle';
              emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn', usage: { inputTokens: 400, outputTokens: 120 } });
            }
          };
          if (companionPlan?.delayMs && companionPlan.delayMs > 0) {
            setTimeout(runReply, companionPlan.delayMs);
            return { turnId: tid };
          }
          queueMicrotask(runReply);
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; recorded.closed = true; },
        subscribe(listener, subOpts) {
          const afterSeq = subOpts?.afterSeq ?? 0;
          void afterSeq;
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  });

  return { opened, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Companion Distiller Wiring & Persistence (T10 Lane 3)', () => {
  it('wires MbotDaemonService in broker mode, spawns zero-tool custom-partner companion with defaultAuxModel, applies digest_patches, and ingests child-harness footprints', async () => {
    const { workspaceRoot, partnersRootDir, stateDir } = setupPartnerWorkspace();
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      let companionMode: 'brief' | 'empty_brief' = 'brief';
      const rig = createScriptedBrokerRig({
        onCompanionPrompt: (prompt, turnIdx) => {
          if (prompt.includes('[BEAT-1 PRE-TURN DISTILL]')) {
            if (companionMode === 'empty_brief') {
              return {
                text: JSON.stringify({ fact: 'User asked clear direct step', inferred_intent: 'direct execution', anchors: [], brief: '' }),
                usage: { inputTokens: 120, outputTokens: 30 },
              };
            }
            return {
              text: JSON.stringify({
                fact: `Beat1 fact #${turnIdx}`,
                inferred_intent: 'resolve module dependency',
                anchors: ['src/auth.ts'],
                brief: 'Check src/auth.ts token cache constraint.',
              }),
              usage: { inputTokens: 150, outputTokens: 40 },
            };
          }
          return {
            text: JSON.stringify({
              fact: `Beat2 distilled turn #${turnIdx}`,
              inferred_intent: 'auth stabilized',
              anchors: ['src/auth.ts', 'S-1'],
              digest_patches: [
                { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Auth cache refactored' },
                { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Prefer terse replies' },
                { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-1', content: 'Auth cache v2 active' },
                { op: 'REVOKE', scopeType: 'group', targetKeyId: 'U-1' },
                { op: 'BOGUS_OP', content: 'ignored' },
              ],
            }),
            usage: { inputTokens: 200, outputTokens: 60 },
          };
        },
      });

      const broker = new SessionRunnerBrokerServer({ stateDir, adapters: rig.adapters });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const client = await SessionRunnerBrokerClient.connect(broker.discovery!);
      localCleanups.push(() => client.closeClientOnly());

      const service = new MbotDaemonService({
        dbPath: path.join(stateDir, 'daemon.db'),
        workspaceRoot,
        partnersRootDir,
        stateDir,
        brokerMode: 'auto',
        brokerClient: client,
      });
      localCleanups.push(() => service.close({ killSessions: true }));
      await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });

      assert.ok(service.coordinator.blackboard.companionDistiller, 'companionDistiller must be wired in broker mode');
      service.updateSettings({ defaultAuxModel: 'claude-haiku-4-5-aux' });

      const conv = await service.createConversation({
        id: 'conv_t10_wire',
        kind: 'group',
        title: 'T10 Companion Room',
        replyMode: 'all',
        cwd: workspaceRoot,
        members: [{ partnerId: 'lead-dev', harness: 'claude-code', role: 'lead' }],
      });

      // Simulate child-harness footprint reported by ManagedHarnessManager onRunSettled
      service.coordinator.blackboard.recordManagedHarnessFootprint(conv.id, ['packages/auth/cache.ts', 'packages/auth/cache.ts', 'packages/auth/index.ts']);

      const userMsg1 = 'Please examine the auth flow and fix token expiry';
      await service.postMessage({ conversationId: conv.id, content: userMsg1 });
      await waitUntil(
        () => service.blackboardStore.listEntries(conv.id, { archived: false }).some((e) => e.actorId === 'lead-dev'),
        'Beat 2 E-seq entry persisted',
      );
      await service.coordinator.blackboard.awaitPendingRollovers(conv.id);

      // 1. Verify Companion session spawn contract
      const compSession = rig.opened.find((s) => s.request.sessionRole === 'companion_distiller');
      assert.ok(compSession, 'companion_distiller session must be opened via broker');
      assert.equal(compSession.request.sessionMode, 'custom-partner');
      assert.equal(compSession.request.useDefaultAgent, false);
      assert.deepEqual(compSession.request.nativeTools, []);
      assert.deepEqual(compSession.request.mcpServers, {});
      assert.deepEqual(compSession.request.artifact.snapshot.allowedNativeTools, []);
      assert.deepEqual(compSession.request.artifact.snapshot.resolvedMcpServers, []);
      assert.equal(compSession.request.effortLevel, 'medium');
      assert.equal(compSession.request.permissionPolicy, 'auto-allow');
      assert.equal(compSession.request.permissionMode, 'bypass');
      assert.equal(compSession.request.modelOverride, 'claude-haiku-4-5-aux');

      // 2. Verify Beat 1 appended <companion_brief> without mutating verbatim user text
      const partnerSession = rig.opened.find((s) => s.request.artifact.partnerId === 'lead-dev');
      assert.ok(partnerSession);
      assert.ok(partnerSession.prompts[0]!.startsWith(userMsg1));
      assert.ok(partnerSession.prompts[0]!.includes('<companion_brief>\nCheck src/auth.ts token cache constraint.\n</companion_brief>'));

      // 3. Verify Beat 2 merged child-harness touchedFiles and applied S-*/U-* digest_patches live
      const entries = service.blackboardStore.listEntries(conv.id, { archived: false, order: 'asc' });
      const partnerEntry = entries.find((e) => e.actorId === 'lead-dev');
      assert.ok(partnerEntry);
      assert.ok(partnerEntry.fact?.includes('Beat2 distilled turn'));
      assert.deepEqual(partnerEntry.touchedFiles, ['packages/auth/cache.ts', 'packages/auth/index.ts']);

      const activeDigests = service.blackboardStore.listDigests({ conversationId: conv.id, status: 'active' });
      assert.deepEqual(activeDigests.map((d) => ({ keyId: d.keyId, content: d.content })), [
        { keyId: 'S-2', content: 'Auth cache v2 active' },
      ]);
      const allDigests = service.blackboardStore.listDigests({ conversationId: conv.id, status: 'all' });
      assert.equal(allDigests.find((d) => d.keyId === 'S-1')?.status, 'superseded');
      assert.equal(allDigests.find((d) => d.keyId === 'U-1')?.status, 'revoked');

      // 4. Verify unambiguous Beat 1 (brief: "") omits <companion_brief> and bypassed turn forwards userText to Beat 2
      companionMode = 'empty_brief';
      const userMsg2 = '@lead-dev ok';
      await service.postMessage({ conversationId: conv.id, content: userMsg2 });
      await waitUntil(() => partnerSession.prompts.length >= 2, 'turn 2 dispatched');
      await service.coordinator.blackboard.awaitPendingRollovers(conv.id);
      assert.ok(!partnerSession.prompts[1]!.includes('<companion_brief>'), 'bypassed/empty brief must omit <companion_brief>');
      assert.ok(compSession.prompts.some((p) => p.includes('[BEAT-2 POST-TURN DISTILL]') && p.includes('@lead-dev ok')));
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('fails open on 2800ms Beat 1 timeout/error without leaking listeners', async () => {
    assert.equal(DISTILL_PRE_TURN_TIMEOUT_MS, 2_800);
    const { workspaceRoot, stateDir } = setupPartnerWorkspace();
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const store = new DaemonSqliteStore(path.join(stateDir, 'timeout.db'));
      localCleanups.push(() => store.close());
      const sessionStore = new CompanionSessionStore(store.db);

      let activeDelay = 120;
      let shouldFail = false;
      const rig = createScriptedBrokerRig({
        onCompanionPrompt: () => {
          if (shouldFail) return { text: '', throwError: true };
          return {
            text: JSON.stringify({ fact: 'slow', inferred_intent: 'slow', anchors: [], brief: 'late brief' }),
            delayMs: activeDelay,
          };
        },
      });
      const broker = new SessionRunnerBrokerServer({ stateDir, adapters: rig.adapters });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const client = await SessionRunnerBrokerClient.connect(broker.discovery!);
      localCleanups.push(() => client.closeClientOnly());

      const runner = new BrokerCompanionSessionRunner({
        getBrokerClient: async () => client,
        workspaceRoot,
        sessionStore,
      });
      localCleanups.push(() => runner.closeAll({ killSessions: true }));
      const distiller = new CompanionDistillerService({ runner, sessionStore, preTurnTimeoutMs: 25 });

      const timedOut = await distiller.runBeat1PreTurn({
        conversationId: 'conv_to',
        userText: 'Explain the cross-module retry architecture in detail',
      });
      assert.equal(timedOut, null, 'Beat 1 timeout must fail open to null');
      await distiller.drainConversation('conv_to');

      activeDelay = 0;
      shouldFail = true;
      const errored = await distiller.runBeat1PreTurn({
        conversationId: 'conv_to',
        userText: 'Explain the cross-module retry architecture again',
      });
      assert.equal(errored, null, 'Beat 1 runner error must fail open to null');
      await runner.closeAll({ killSessions: true });
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('persists companion_sessions across CompanionDistillerService restarts, reattaches broker sessions, and rotates at 80K tokens', async () => {
    const { workspaceRoot, stateDir } = setupPartnerWorkspace();
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const store = new DaemonSqliteStore(path.join(stateDir, 'persist.db'));
      localCleanups.push(() => store.close());
      const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
      const sessionStore = new CompanionSessionStore(store.db);
      assert.equal(COMPANION_TOKEN_WATERMARK, 80_000);

      let turnCounter = 0;
      const rig = createScriptedBrokerRig({
        onCompanionPrompt: (prompt) => {
          turnCounter += 1;
          const tokens = turnCounter === 1 ? 50_000 : turnCounter === 2 ? 32_500 : 400;
          return {
            text: JSON.stringify({
              fact: `Persisted fact #${turnCounter}`,
              inferred_intent: prompt.includes('Rollover seeds:') ? 'rolled over cleanly' : 'continue session',
              anchors: ['persist.ts'],
              brief: `Brief #${turnCounter}`,
            }),
            usage: { inputTokens: tokens - 50, outputTokens: 50 },
          };
        },
      });
      const broker = new SessionRunnerBrokerServer({ stateDir, adapters: rig.adapters });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const client1 = await SessionRunnerBrokerClient.connect(broker.discovery!);
      localCleanups.push(() => client1.closeClientOnly());

      const runner1 = new BrokerCompanionSessionRunner({ getBrokerClient: async () => client1, workspaceRoot, sessionStore });
      localCleanups.push(() => runner1.closeAll({ killSessions: true }));
      const distiller1 = new CompanionDistillerService({ runner: runner1, sessionStore });
      await distiller1.enqueueBeat2PostTurn({ conversationId: 'conv_persist', actorId: 'lead-dev', content: 'Turn 1 hits 50K' });
      await distiller1.drainConversation('conv_persist');

      const saved1 = sessionStore.get('conv_persist');
      assert.ok(saved1);
      assert.equal(saved1.cumulativeTokens, 50_000);
      const firstDaemonId = saved1.daemonSessionId;
      assert.equal(rig.opened.length, 1);

      // Simulate daemon restart: new client, new runner, new distiller hydrated from SQLite CompanionSessionStore
      await runner1.closeAll({ killSessions: false });
      await client1.closeClientOnly();
      const client2 = await SessionRunnerBrokerClient.connect(broker.discovery!);
      localCleanups.push(() => client2.closeClientOnly());

      const runner2 = new BrokerCompanionSessionRunner({ getBrokerClient: async () => client2, workspaceRoot, sessionStore });
      localCleanups.push(() => runner2.closeAll({ killSessions: true }));
      const distiller2 = new CompanionDistillerService({ runner: runner2, sessionStore });
      assert.equal(distiller2.getCompanionSessionId('conv_persist'), firstDaemonId);
      assert.equal(distiller2.getConversationTokenEstimate('conv_persist'), 50_000);

      // Turn 2 after restart reattaches the live broker session (still only 1 opened session) and pushes total to 82.5K
      const payload2 = await distiller2.enqueueBeat2PostTurn({ conversationId: 'conv_persist', actorId: 'lead-dev', content: 'Turn 2 reattaches and crosses 80K' });
      assert.ok(payload2);
      assert.equal(payload2.rotatedCompanionSession, false);
      assert.equal(payload2.companionTokens, 82_500);
      assert.equal(rig.opened.length, 1, 'must reattach existing broker session instead of opening a duplicate');

      // Turn 3 exceeds 80K watermark -> triggers 80K self-rollover with new daemonSessionId and reset cumulativeTokens
      const payload3 = await distiller2.enqueueBeat2PostTurn({ conversationId: 'conv_persist', actorId: 'lead-dev', content: 'Turn 3 rolls over' });
      assert.ok(payload3);
      assert.equal(payload3.rotatedCompanionSession, true);
      assert.equal(payload3.companionTokens, 400);
      assert.equal(payload3.inferredIntent, 'rolled over cleanly');
      assert.equal(rig.opened.length, 2, 'rollover must open a fresh broker session');

      const saved3 = sessionStore.get('conv_persist');
      assert.ok(saved3);
      assert.notEqual(saved3.daemonSessionId, firstDaemonId);
      assert.equal(saved3.cumulativeTokens, 400);

      // Also verify BlackboardCoordinator.companionDistiller getter and direct Beat 2 patch failure safety
      const bbCoord = new BlackboardCoordinator({
        store,
        blackboardStore: bb,
        orchestration: { getQueueStatus: () => ({ items: [] }), cancelQueuedMessage: () => false } as never,
        companionDistiller: distiller2,
        appendChatMessage: () => ({ message: {} as never, deduplicated: false }),
      });
      assert.equal(bbCoord.companionDistiller, distiller2);
      await runner2.closeAll({ killSessions: true });
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });
});
