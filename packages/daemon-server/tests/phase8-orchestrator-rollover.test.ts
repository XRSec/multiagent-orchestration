/**
 * Purpose: Integration tests for Phase 8 orchestrator wiring, token telemetry, KV delta invariance, companion beats, and 180K/250K rollovers.
 * Context: Verifies perception-distiller, session-lease-helper, scope-turn-handler, runtime-mcp-host, blackboard-coordinator, and conversation-coordinator.
 * Exports/Usage: Executed by `node --test packages/daemon-server/tests/phase8-orchestrator-rollover.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createCodemodeToolsApi } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
  TurnUsageMetrics,
} from '@multiagent/agent-bridge/contracts';
import {
  CompanionDistillerService,
  type CompanionSessionRunner,
  type CompanionSessionTurnInput,
} from '../src/blackboard/companion-distiller.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import type { EpochHandoffPacket } from '../src/blackboard/handoff-packet.ts';
import {
  DEFAULT_HOT_LEASE_TTL_MS,
  GroupBlackboardStore,
  assembleBlackboardOutboundPrompt,
  recordPostTurnEntry,
} from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { createBlackboardReader } from '../src/orchestrator/runtime-mcp-host.ts';
import { evaluatePartnerSessionLease } from '../src/orchestrator/session-lease-helper.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupWorkspace(): { workspaceRoot: string; partnersRootDir: string; stateDir: string } {
  const root = makeTempDir('mbot-p8-orch-');
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  const leadDir = path.join(partnersRootDir, 'lead-dev');
  fs.mkdirSync(leadDir, { recursive: true });
  fs.writeFileSync(
    path.join(leadDir, 'manifest.json'),
    JSON.stringify({
      id: 'lead-dev',
      name: 'Lead Dev',
      description: 'Lead orchestrator',
      defaultHarness: 'agy',
      modelTier: 'flash',
      defaultModel: 'gemini-4-neon',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(leadDir, 'SOUL.md'), 'You are Lead Dev.\n');
  return { workspaceRoot: root, partnersRootDir, stateDir };
}

interface FakeRecordedSession {
  readonly sessionId: string;
  readonly resumeExternalSessionId?: string;
  readonly prompts: string[];
  completedCount: number;
}

function createScriptedAdapters(nextUsage: () => TurnUsageMetrics | undefined) {
  const sessions: FakeRecordedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const partnerId = request.artifact.partnerId;
      const recorded: FakeRecordedSession = {
        sessionId,
        resumeExternalSessionId: request.resumeExternalSessionId,
        prompts: [],
        completedCount: 0,
      };
      sessions.push(recorded);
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
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          recorded.prompts.push(text);
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            emit({
              kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts,
              delta: `Implemented checkpoint #${recorded.prompts.length} cleanly.`,
            });
            state = 'idle';
            const usage = nextUsage();
            emit({
              kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts,
              stopReason: 'end_turn', ...(usage ? { usage } : {}),
            });
            recorded.completedCount += 1;
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  return { sessions, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

function createFakeCompanionRunner(options?: { delayMs?: number }): {
  runner: CompanionSessionRunner;
  calls: CompanionSessionTurnInput[];
} {
  const calls: CompanionSessionTurnInput[] = [];
  let seq = 0;
  const runner: CompanionSessionRunner = {
    async runTurn(input) {
      calls.push(input);
      if (options?.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      seq += 1;
      const isBeat1 = input.prompt.includes('Beat 1');
      const outputText = JSON.stringify({
        fact: isBeat1 ? `User requested step ${seq}` : `Partner completed step ${seq}`,
        inferredIntent: isBeat1 ? 'advance phase 8 wiring' : 'deliver tested module',
        anchors: ['phase8', `step-${seq}`],
        brief: isBeat1 ? `Peer context brief #${seq}` : '',
      });
      return { companionSessionId: input.companionSessionId ?? `comp_${seq}`, outputText, estimatedTokens: 400 };
    },
  };
  return { runner, calls };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Phase 8 Orchestrator Wiring, Telemetry & Rolling Epochs', () => {
  it('accumulates cursor tokens and keeps active --resume sessions in delta mode across >20m idle and >80K tokens', () => {
    const { workspaceRoot, stateDir } = setupWorkspace();
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_delta', kind: 'group', title: 'Delta Room', replyMode: 'all', cwd: workspaceRoot, keepAlive: true,
      members: [{ conversationId: 'conv_delta', partnerId: 'lead-dev', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });

    recordPostTurnEntry(bb, {
      conversationId: 'conv_delta', actorId: 'lead-dev', summary: 'short summary',
      rawBytes: 120, updateCursorPartnerId: 'lead-dev',
      usage: { inputTokens: 1_200, cacheReadInputTokens: 48_000, cacheCreationInputTokens: 800, outputTokens: 250 },
    });
    const afterUsage = bb.getCursor('conv_delta', 'lead-dev');
    assert.equal(afterUsage?.estimatedTokens, 50_000);

    recordPostTurnEntry(bb, {
      conversationId: 'conv_delta', actorId: 'lead-dev', summary: 'second turn without usage',
      rawBytes: 80, updateCursorPartnerId: 'lead-dev', deltaTokensEstimate: 70_000,
    });
    const afterDelta = bb.getCursor('conv_delta', 'lead-dev');
    assert.equal(afterDelta?.estimatedTokens, 120_000);

    // >25 minutes idle and 120K tokens must NOT evict an active --resume session
    const futureMs = (afterDelta?.lastTurnAtMs ?? Date.now()) + DEFAULT_HOT_LEASE_TTL_MS + 15 * 60_000;
    const lease = evaluatePartnerSessionLease({
      blackboardStore: bb, conversationId: 'conv_delta', partnerId: 'lead-dev',
      cached: { harness: 'agy', cwd: workspaceRoot, state: 'idle', runtimeEpochSha256: 'sha1' },
      currentRuntimeEpochSha256: 'sha1', harness: 'agy', effectiveCwd: workspaceRoot, nowMs: futureMs,
    });
    assert.equal(lease.action, 'reuse_hot_lease');

    const assembled = assembleBlackboardOutboundPrompt({
      userText: 'Continue', conversationId: 'conv_delta', partnerId: 'lead-dev',
      store: bb, hasActiveEngineSession: true, nowMs: futureMs,
    });
    assert.equal(assembled.mode, 'delta');
    assert.ok(assembled.prompt.includes('<group_blackboard mode="delta"'));
    store.close();
  });

  it('runs Beat 1 <companion_brief> without mutating verbatim text, fails open on timeout, and runs Beat 2 + Three-Gate isolation', async () => {
    const { workspaceRoot, partnersRootDir, stateDir } = setupWorkspace();
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const fakeCompanion = createFakeCompanionRunner();
    const companion = new CompanionDistillerService({ runner: fakeCompanion.runner, preTurnTimeoutMs: 500 });
    const rig = createScriptedAdapters(() => ({
      inputTokens: 1_000, cacheReadInputTokens: 48_500, cacheCreationInputTokens: 500, outputTokens: 180,
    }));
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot,
      companionDistiller: companion,
      poolConfig: { workspaceRoot, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });

    try {
      const conv = await coordinator.createConversation({
        id: 'conv_beats', kind: 'group', title: 'Beats Room', replyMode: 'all', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-dev', role: 'lead' }],
      });

      const userText = 'Please wire Beat 1 and Beat 2 into ConversationCoordinator';
      await coordinator.postMessage({ conversationId: conv.id, content: userText });
      await waitUntil(() => rig.sessions.length === 1 && rig.sessions[0]!.completedCount === 1, 'turn 1 completed');
      await coordinator.blackboard.awaitPendingRollovers(conv.id);

      const prompt0 = rig.sessions[0]!.prompts[0]!;
      assert.ok(prompt0.startsWith(userText), 'verbatim userText must stay untouched at start');
      assert.ok(prompt0.includes('<companion_brief>'), 'Beat 1 companion_brief must be appended');
      assert.equal(bb.getCursor(conv.id, 'lead-dev')?.estimatedTokens, 50_000);
      assert.equal(coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'lead-dev')?.contextTokens, 50_000);

      const entries = bb.listEntries(conv.id, { archived: false, order: 'asc' });
      assert.ok(entries.some((e) => e.actorId === 'user' && e.fact?.includes('User requested')));
      assert.ok(entries.some((e) => e.actorId === 'lead-dev' && e.fact?.includes('Partner completed') && e.cwd === conv.cwd));

      // Three-Gate Isolation (T82): distill_mode='off' skips Companion LLM while still persisting deterministic E-seq entries
      bb.setConversationDistillMode(conv.id, 'off');
      const callsBeforeOff = fakeCompanion.calls.length;
      const entriesBeforeOff = bb.listEntries(conv.id, { archived: false }).length;
      await coordinator.postMessage({ conversationId: conv.id, content: 'Off-mode secret turn' });
      await waitUntil(() => rig.sessions[0]!.completedCount === 2, 'turn 2 completed');
      await coordinator.blackboard.awaitPendingRollovers(conv.id);
      assert.equal(fakeCompanion.calls.length, callsBeforeOff);
      assert.equal(bb.listEntries(conv.id, { archived: false }).length, entriesBeforeOff + 1);
      assert.ok(!rig.sessions[0]!.prompts[1]!.includes('<companion_brief>'));

      // Three-Gate Isolation: sessionRole='subagent' skips companion distiller
      const subRes = await coordinator.blackboard.runPreTurnPerception({
        conversation: conv, threadId: null, userText: 'Subagent task', explicitMentions: [], sessionRole: 'subagent',
      });
      assert.equal(subRes.companionBrief, null);
      assert.equal(fakeCompanion.calls.length, callsBeforeOff);

      // Beat 1 Fail-Open Timeout
      bb.setConversationDistillMode(conv.id, 'auto');
      const slowRunner = createFakeCompanionRunner({ delayMs: 120 });
      const timeoutCompanion = new CompanionDistillerService({ runner: slowRunner.runner, preTurnTimeoutMs: 20 });
      const timeoutBb = new BlackboardCoordinator({
        store, blackboardStore: bb, orchestration: coordinator.sessionPool.orchestration, companionDistiller: timeoutCompanion,
        appendChatMessage: (msg) => coordinator.appendChatMessage(msg),
      });
      const timedOutPre = await timeoutBb.runPreTurnPerception({
        conversation: conv, threadId: null, userText: 'Fail-open check', explicitMentions: [], rawMessageId: 'msg_timeout',
      });
      assert.equal(timedOutPre.companionBrief, null);
    } finally {
      await coordinator.close({ killSessions: true });
      store.close();
    }
  });

  it('pre-warms 3-Layer Handoff at 300K without rotating, rolls over at 400K, and hydrates Epoch 1 Turn 0 once', async () => {
    const { workspaceRoot, partnersRootDir, stateDir } = setupWorkspace();
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const fakeCompanion = createFakeCompanionRunner();
    const companion = new CompanionDistillerService({ runner: fakeCompanion.runner, preTurnTimeoutMs: 500 });
    let nextUsage: TurnUsageMetrics = { inputTokens: 305_000, cacheReadInputTokens: 0, outputTokens: 200 };
    const rig = createScriptedAdapters(() => nextUsage);
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot,
      companionDistiller: companion,
      poolConfig: { workspaceRoot, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });

    try {
      const conv = await coordinator.createConversation({
        id: 'conv_roll', kind: 'group', title: 'Rollover Room', replyMode: 'all', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-dev', role: 'lead' }],
      });
      bb.applyDigestPatches(conv.id, [{ op: 'ADD', scopeType: 'group', prefix: 'G', content: 'Preserve KV prefix invariants' }]);

      // Turn 1 -> 305K: soft pre-warm only, NO rotation
      await coordinator.postMessage({ conversationId: conv.id, content: 'Turn at 305K' });
      await waitUntil(() => rig.sessions.length === 1 && rig.sessions[0]!.completedCount === 1, '305K turn');
      await coordinator.blackboard.awaitPendingRollovers(conv.id);

      const epoch0Prewarm = coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'lead-dev');
      assert.equal(epoch0Prewarm?.epochNo, 0);
      assert.equal(epoch0Prewarm?.status, 'active');
      assert.equal(bb.getGroupLeaseEpoch(conv.id), 0);
      assert.ok(epoch0Prewarm?.handoffPacketJson, '300K pre-warm must persist handoffPacketJson');
      const prewarmPacket = JSON.parse(epoch0Prewarm!.handoffPacketJson!) as EpochHandoffPacket;
      assert.ok(prewarmPacket.l1VerbatimPins.some((p) => p.includes('Preserve KV prefix invariants')));

      // Turn 2 -> 405K: hard rollover -> closes Epoch 0, opens Epoch 1 without bumping group-wide lease epoch (T113 Pillar 1)
      nextUsage = { inputTokens: 405_000, cacheReadInputTokens: 0, outputTokens: 300 };
      await coordinator.postMessage({ conversationId: conv.id, content: 'Turn hitting 405K' });
      await waitUntil(() => rig.sessions[0]!.completedCount === 2, '405K turn');
      await coordinator.blackboard.awaitPendingRollovers(conv.id);

      const epochsAfter255 = coordinator.blackboard.epochStore.listEpochs(conv.id, 'lead-dev');
      assert.equal(epochsAfter255.length, 2);
      assert.equal(epochsAfter255[0]!.status, 'closed');
      assert.equal(epochsAfter255[1]!.epochNo, 1);
      assert.equal(epochsAfter255[1]!.status, 'active');
      assert.equal(epochsAfter255[1]!.contextTokens, 0);
      assert.equal(bb.getGroupLeaseEpoch(conv.id), 0);

      // Epoch 1 Turn 0 -> fresh session (no resumeExternalSessionId), handoff_carried + <epoch_handoff> (zero double-injection)
      nextUsage = { inputTokens: 4_000, cacheReadInputTokens: 0, outputTokens: 100 };
      await coordinator.postMessage({ conversationId: conv.id, content: 'Epoch 1 Turn 0 start' });
      await waitUntil(() => rig.sessions.length === 2 && rig.sessions[1]!.completedCount === 1, 'epoch 1 turn 0');
      await coordinator.blackboard.awaitPendingRollovers(conv.id);

      assert.equal(rig.sessions[1]!.resumeExternalSessionId, undefined);
      const epoch1Turn0 = rig.sessions[1]!.prompts[0]!;
      assert.ok(epoch1Turn0.includes('<group_blackboard mode="handoff_carried"'));
      assert.equal(epoch1Turn0.includes('<group_blackboard mode="snapshot"'), false);
      assert.ok(epoch1Turn0.includes('<epoch_handoff version="1" epoch_no="1"'));
      assert.ok(epoch1Turn0.includes('Preserve KV prefix invariants'));
      assert.ok(epoch1Turn0.includes('Turn hitting 405K'));

      // Epoch 1 Turn 1 -> delta mode, NO repeated <epoch_handoff>
      await coordinator.postMessage({ conversationId: conv.id, content: 'Epoch 1 Turn 1 continue' });
      await waitUntil(() => rig.sessions[1]!.completedCount === 2, 'epoch 1 turn 1');
      const epoch1Turn1 = rig.sessions[1]!.prompts[1]!;
      assert.ok(epoch1Turn1.includes('<group_blackboard mode="delta"'));
      assert.ok(!epoch1Turn1.includes('<epoch_handoff'));
    } finally {
      await coordinator.close({ killSessions: true });
      store.close();
    }
  });

  it('exposes peer_activity via createBlackboardReader and CodemodeToolsApi excluding current and off rooms', async () => {
    const { workspaceRoot, stateDir } = setupWorkspace();
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const now = new Date().toISOString();
    for (const [id, title, mode] of [
      ['conv_a', 'Room A', 'auto'],
      ['conv_b', 'Room B', 'auto'],
      ['conv_off', 'Private Room', 'off'],
    ] as const) {
      store.createConversation({
        id, kind: 'group', title, replyMode: 'all', cwd: workspaceRoot, keepAlive: true,
        members: [{ conversationId: id, partnerId: 'lead-dev', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
        archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      if (mode === 'off') bb.setConversationDistillMode(id, 'off');
    }

    bb.appendEntry({
      conversationId: 'conv_b', actorId: 'lead-dev', cwd: workspaceRoot,
      summary: 'Refactored auth', fact: 'Refactored auth token cache', inferredIntent: 'stabilize login',
      rawBytes: 200, touchedFiles: ['src/auth.ts'],
    });
    bb.appendEntry({
      conversationId: 'conv_off', actorId: 'lead-dev', cwd: workspaceRoot,
      summary: 'Secret', fact: 'Should never leak', rawBytes: 100,
    });

    const reader = createBlackboardReader(bb);
    const direct = await reader.peerActivity!({ cwd: workspaceRoot, excludeConversationId: 'conv_a' });
    assert.equal(direct.length, 1);
    assert.equal(direct[0]!.conversationId, 'conv_b');
    assert.equal(direct[0]!.fact, 'Refactored auth token cache');

    const cap = new CapabilityRegistryService(stateDir);
    const snapshot: PartnerRuntimeSnapshot = {
      partnerId: 'lead-dev',
      harness: 'agy',
      soulSha256: 'sha_test',
      allowedNativeTools: ['read_file'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'sha',
      createdAt: now,
    };
    const tools = createCodemodeToolsApi({
      partnerId: 'lead-dev', conversationId: 'conv_a', workspaceRoot,
      skillsRootDir: cap.skillsDir, snapshot, blackboard: reader,
    });
    const toolRes = await tools.peer_activity({ cwd: workspaceRoot });
    assert.equal(toolRes.items.length, 1);
    assert.equal(toolRes.items[0]!.conversationId, 'conv_b');
    store.close();
  });
});
