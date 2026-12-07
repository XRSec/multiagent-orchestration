/**
 * Purpose: Unit & integration tests for Track T17 Pillar B (Companion SOTA Prompt, _think stripping, scope guard, active digests, Beat 1 late backfill, effortLevel='medium').
 * Context: Verifies companion-distiller-prompts.ts, companion-distiller.ts, companion-session-runner.ts, and blackboard-coordinator.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/companion-prompt-sota.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { SessionRunnerBrokerClient, SessionRunnerBrokerServer } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BrokerCompanionSessionRunner,
  CompanionDistillerService,
  GroupBlackboardStore,
  type CompanionSessionRunner,
} from '../src/blackboard/index.ts';
import {
  COMPANION_SYSTEM_PROMPT,
  buildBeat1Prompt,
  buildBeat2Prompt,
  normalizeTouchedFilesForPrompt,
  parseCompanionOutput,
  parseDigestPatches,
} from '../src/blackboard/companion-distiller-prompts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { collectActiveGroupDigestHints } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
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

describe('T17 Pillar B: Companion SOTA Prompt & Parser', () => {
  it('defines right-altitude COMPANION_SYSTEM_PROMPT with _think, role attribution, scope guard, and structured inferred_intent', () => {
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('"_think"'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('记录……的状态'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('汇报了……的结果'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('scopeType: "group"'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('目标:'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('隐含偏好:'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('遗留风险:'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('预测下步:'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Beat 1'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Beat 2 BAD:'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Beat 2 GOOD:'));
  });

  it('strips _think from parsed output while preserving structured fields and patches', () => {
    const raw = [
      '```json',
      JSON.stringify({
        _think: 'Internal reasoning that must never be stored or exposed.',
        fact: 'Switched cache backend to SQLite TTL.',
        inferred_intent: '目标: 移除 Redis 依赖 | 隐含偏好: 保持本地零配置 | 预测下步: 跑回归测试',
        anchors: ['src/cache.ts', 'S-2'],
        brief: 'Use SQLite TTL per U-1.',
        digest_patches: [{ op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Cache uses SQLite TTL' }],
      }),
      '```',
    ].join('\n');

    const parsed = parseCompanionOutput(raw, 'fallback');
    assert.equal(parsed.source, 'companion');
    assert.equal('_think' in parsed, false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, '_think'), false);
    assert.equal(parsed.fact, 'Switched cache backend to SQLite TTL.');
    assert.equal(parsed.inferredIntent, '目标: 移除 Redis 依赖 | 隐含偏好: 保持本地零配置 | 预测下步: 跑回归测试');
    assert.equal(parsed.brief, 'Use SQLite TTL per U-1.');
    assert.deepEqual(parsed.digestPatches, [{ op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Cache uses SQLite TTL' }]);
  });

  it('clamps all S-*/U-* patches to scopeType: group and allows G-* global', () => {
    const patches = parseDigestPatches([
      { op: 'ADD', scopeType: 'global', prefix: 'S', content: 'Polluting state' },
      { op: 'ADD', scopeType: 'global', prefix: 'U', content: 'Polluting user pref' },
      { op: 'ADD', scopeType: 'global', keyId: 'S-7', content: 'Explicit S key' },
      { op: 'SUPERSEDE', scopeType: 'global', targetKeyId: 'S-1', content: 'Updated state' },
      { op: 'REVOKE', scopeType: 'global', targetKeyId: 'U-2' },
      { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Node >= 22.18 ESM' },
      { op: 'SUPERSEDE', scopeType: 'global', targetKeyId: 'G-1', content: 'Node >= 22.18 ESM strict' },
    ]);

    assert.equal(patches.length, 7);
    assert.equal(patches[0]?.scopeType, 'group');
    assert.equal(patches[1]?.scopeType, 'group');
    assert.equal(patches[2]?.scopeType, 'group');
    assert.equal(patches[3]?.scopeType, 'group');
    assert.equal(patches[4]?.scopeType, 'group');
    assert.equal(patches[5]?.scopeType, 'global');
    assert.equal(patches[6]?.scopeType, 'global');
  });

  it('injects active group digests into Beat 1/2 prompts and normalizes relative touchedFiles (deduped, max 12)', () => {
    const digests = Array.from({ length: 14 }, (_, i) => `S-${i + 1}: milestone ${i + 1}`);
    const beat1 = buildBeat1Prompt('Refactor those files', undefined, [], digests);
    assert.ok(beat1.includes('"_think": string'));
    assert.ok(beat1.includes('Active group digests:'));
    assert.ok(beat1.includes('- S-1: milestone 1'));
    assert.ok(beat1.includes('- S-10: milestone 10'));
    assert.ok(!beat1.includes('S-11: milestone 11'));

    const cwd = '/repo/mbot';
    const rawFiles = [
      '/repo/mbot/packages/daemon-server/src/a.ts',
      './packages/daemon-server/src/a.ts',
      'packages/daemon-server/src/a.ts',
      ...Array.from({ length: 15 }, (_, i) => `/repo/mbot/src/file-${i}.ts`),
    ];
    const normalized = normalizeTouchedFilesForPrompt(rawFiles, cwd);
    assert.equal(normalized.length, 12);
    assert.equal(normalized[0], 'packages/daemon-server/src/a.ts');
    assert.equal(normalized[1], 'src/file-0.ts');

    const beat2 = buildBeat2Prompt(
      { actorId: 'lead-dev', cwd, touchedFiles: rawFiles, activeDigests: digests },
      'Done refactoring.',
      [],
      'Refactor those files',
    );
    assert.ok(beat2.includes('"_think": string'));
    assert.ok(beat2.includes('Active group digests:'));
    assert.ok(beat2.includes('Touched files: packages/daemon-server/src/a.ts, src/file-0.ts'));
    assert.ok(!beat2.includes('/repo/mbot/packages/daemon-server/src/a.ts'));
  });
});

describe('T17 Pillar B: Beat 1 Late Backfill & Coordinator Wiring', () => {
  it('returns null at Beat 1 timeout and invokes onLateResult asynchronously without unhandled rejections', async () => {
    let onLateCalls = 0;
    let latePayloadFact = '';
    let lateTimedOutFlag: boolean | undefined;

    const slowRunner: CompanionSessionRunner = {
      async runTurn(input) {
        await new Promise((r) => setTimeout(r, 80));
        return {
          companionSessionId: 'comp-late',
          outputText: JSON.stringify({
            _think: 'Slow cold-start reasoning completed.',
            fact: 'User asked to audit MCP auth boundary.',
            inferred_intent: '目标: 核查 MCP 权限边界',
            anchors: ['mbot-mcp-routes.ts'],
            brief: '',
          }),
          estimatedTokens: input.prompt.length,
        };
      },
    };

    const distiller = new CompanionDistillerService({ runner: slowRunner, preTurnTimeoutMs: 20 });
    const immediate = await distiller.runBeat1PreTurn({
      conversationId: 'conv-late-1',
      userText: 'Audit the MCP auth boundary and check loopback enforcement.',
      onLateResult: (brief) => {
        onLateCalls += 1;
        latePayloadFact = brief.fact;
        lateTimedOutFlag = brief.timedOut;
      },
    });
    assert.equal(immediate, null);
    await distiller.drainConversation('conv-late-1');
    assert.equal(onLateCalls, 1);
    assert.equal(latePayloadFact, 'User asked to audit MCP auth boundary.');
    assert.equal(lateTimedOutFlag, true);

    // Fast turn must NOT fire onLateResult
    const fastRunner: CompanionSessionRunner = {
      async runTurn() {
        return {
          companionSessionId: 'comp-fast',
          outputText: JSON.stringify({ _think: 'Fast', fact: 'Fast fact', inferred_intent: '', anchors: [], brief: '' }),
        };
      },
    };
    let fastLateCalls = 0;
    const fastDistiller = new CompanionDistillerService({ runner: fastRunner, preTurnTimeoutMs: 500 });
    const fastRes = await fastDistiller.runBeat1PreTurn({
      conversationId: 'conv-fast-1',
      userText: 'Check fast path execution',
      onLateResult: () => { fastLateCalls += 1; },
    });
    assert.ok(fastRes);
    assert.equal(fastRes.timedOut, false);
    assert.equal(fastLateCalls, 0);

    // Error after timeout must not produce unhandled rejection
    const failLateRunner: CompanionSessionRunner = {
      async runTurn() {
        await new Promise((r) => setTimeout(r, 50));
        throw new Error('late boom');
      },
    };
    const failDistiller = new CompanionDistillerService({ runner: failLateRunner, preTurnTimeoutMs: 15 });
    const failRes = await failDistiller.runBeat1PreTurn({
      conversationId: 'conv-fail-1',
      userText: 'Trigger late failure safely',
      onLateResult: () => { throw new Error('should not be reached'); },
    });
    assert.equal(failRes, null);
    await failDistiller.drainConversation('conv-fail-1');
  });

  it('wires active group digests into Beat 1/2 and backfills late Beat 1 user entry via BlackboardCoordinator', async () => {
    const dir = mkTempDir('mbot-t17-coord-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: dir });

    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-sota',
      kind: 'group',
      title: 'SOTA Test',
      replyMode: 'all',
      cwd: dir,
      keepAlive: true,
      createdAt: now,
      updatedAt: now,
      members: [{ conversationId: 'conv-sota', partnerId: 'lead-dev', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });
    bb.applyDigestPatches('conv-sota', [
      { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Global invariant' },
      { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Group state S-1' },
      { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Group pref U-1' },
    ]);

    const hints = collectActiveGroupDigestHints(bb, 'conv-sota');
    assert.deepEqual(hints, ['S-1: Group state S-1', 'U-1: Group pref U-1']);

    const seenPrompts: string[] = [];
    const runner: CompanionSessionRunner = {
      async runTurn(input) {
        seenPrompts.push(input.prompt);
        const isBeat1 = input.prompt.includes('[BEAT-1 PRE-TURN DISTILL]');
        if (isBeat1) await new Promise((r) => setTimeout(r, 70));
        return {
          companionSessionId: 'comp-coord',
          outputText: JSON.stringify({
            _think: 'Verified prompt context.',
            fact: isBeat1 ? 'Late Beat 1 user fact persisted.' : 'Beat 2 partner fact persisted.',
            inferred_intent: '目标: 验证晚到回写与活跃摘要注入',
            anchors: ['S-1'],
            brief: '',
          }),
        };
      },
    };
    const distiller = new CompanionDistillerService({ runner, preTurnTimeoutMs: 20 });
    const coord = new BlackboardCoordinator({
      store,
      blackboardStore: bb,
      orchestration: { getQueueStatus: () => ({ items: [] }), cancelQueuedMessage: () => false } as never,
      companionDistiller: distiller,
      appendChatMessage: () => ({ message: {} as never, deduplicated: false }),
    });

    const conv = store.getConversation('conv-sota')!;
    const perception = await coord.runPreTurnPerception({
      conversation: conv,
      threadId: null,
      userText: 'Update S-1 after checking the active group digests.',
      explicitMentions: [],
      rawMessageId: 'msg-u-1',
    });
    assert.equal(perception.companionBrief, null);

    await coord.awaitPendingRollovers('conv-sota');
    const entriesAfterBeat1 = bb.listEntries('conv-sota', { archived: false, order: 'asc' });
    assert.equal(entriesAfterBeat1.length, 1);
    assert.equal(entriesAfterBeat1[0]?.actorId, 'user');
    assert.equal(entriesAfterBeat1[0]?.fact, 'Late Beat 1 user fact persisted.');
    assert.ok(seenPrompts[0]?.includes('S-1: Group state S-1'));
    assert.ok(seenPrompts[0]?.includes('U-1: Group pref U-1'));

    coord.recordTurnCompletion({
      conversationId: 'conv-sota',
      partnerId: 'lead-dev',
      settled: null,
      replyText: 'Updated S-1.',
      suppressedNoReply: false,
    });
    await coord.awaitPendingRollovers('conv-sota');
    assert.ok(seenPrompts[1]?.includes('S-1: Group state S-1'));
  });

  it('opens BrokerCompanionSessionRunner sessions with effortLevel=medium', async () => {
    const dir = mkTempDir('mbot-t17-effort-');
    const opened: OpenPartnerSessionRequest[] = [];
    const adapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(request): Promise<HarnessSessionHandle> {
        opened.push(request);
        const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
        let evSeq = 0;
        const emit = (ev: Record<string, unknown>) => {
          const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
          for (const fn of [...listeners]) fn(full);
        };
        return {
          sessionId: request.daemonSessionId ?? 'sess-1',
          externalSessionId: 'ext-1',
          partnerId: request.artifact.partnerId,
          harness: 'claude-code' as HarnessId,
          snapshot: request.artifact.snapshot,
          getState: () => ({
            sessionId: request.daemonSessionId ?? 'sess-1',
            partnerId: request.artifact.partnerId,
            harness: 'claude-code',
            cwd: request.cwd,
            state: 'idle',
            latestSeq: evSeq,
            runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
            driftDetected: false,
            updatedAt: new Date().toISOString(),
          }),
          async sendPrompt({ turnId }) {
            queueMicrotask(() => {
              const ts = new Date().toISOString();
              emit({ kind: 'turn_started', sessionId: 'sess-1', turnId: turnId ?? 't1', partnerId: request.artifact.partnerId, timestamp: ts });
              emit({ kind: 'text_delta', sessionId: 'sess-1', turnId: turnId ?? 't1', partnerId: request.artifact.partnerId, timestamp: ts, delta: '{"_think":"ok","fact":"ok","inferred_intent":"","anchors":[]}' });
              emit({ kind: 'turn_completed', sessionId: 'sess-1', turnId: turnId ?? 't1', partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
            });
            return { turnId: turnId ?? 't1' };
          },
          async steer() { return { outcome: 'injected' }; },
          async respondPermission() {},
          async updateSessionConfig() {},
          async abort() {},
          async close() {},
          subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        };
      },
    };

    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const broker = new SessionRunnerBrokerServer({ stateDir: dir, adapters: { agy: adapter, 'claude-code': adapter } });
      await broker.start();
      localCleanups.push(() => broker.shutdown({ killSessions: true }));
      const client = await SessionRunnerBrokerClient.connect(broker.discovery!);
      localCleanups.push(() => client.closeClientOnly());

      const runner = new BrokerCompanionSessionRunner({ getBrokerClient: async () => client, workspaceRoot: dir });
      localCleanups.push(() => runner.closeAll({ killSessions: true }));

      await runner.runTurn({ conversationId: 'conv-effort', companionSessionId: null, prompt: 'ping' });
      assert.equal(opened.length, 1);
      assert.equal(opened[0]?.effortLevel, 'medium');
    } finally {
      await runCleanups(localCleanups, [dir]);
    }
  });
});
