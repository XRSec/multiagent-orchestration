/**
 * Purpose: Track T54 regression suite covering blackboard fidelity, real epoch rollover (120K/160K), stale-turn reconciler, AGY brain GC, and Neon Direct-First partner config.
 * Context: Verifies P0-1..P0-4, P1-1..P1-3, and P2-2 end-to-end with zero external dependencies or temp process leaks.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t54-blackboard-fidelity-epoch-and-gc.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { extractAcpTurnUsage } from '../../agent-bridge/src/harness/agy-session-helpers.ts';
import { extractClaudeTurnUsage } from '../../agent-bridge/src/harness/claude-session-helpers.ts';
import {
  EPOCH_HARD_ROLLOVER_TOKENS,
  EPOCH_SOFT_PREWARM_TOKENS,
} from '../src/blackboard/companion-distiller.ts';
import {
  COMPANION_SYSTEM_PROMPT,
  buildBeat2Prompt,
} from '../src/blackboard/companion-distiller-prompts.ts';
import { compactAndLearn } from '../src/blackboard/compact-learn.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import {
  DISTILL_TRIM_HEAD_CHARS,
  DISTILL_TRIM_PASS_THROUGH_CHARS,
  DISTILL_TRIM_TAIL_CHARS,
  trimMessageForDistiller,
} from '../src/blackboard/message-trimmer.ts';
import { recordPostTurnEntry } from '../src/blackboard/perception-distiller.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { cleanupOrphanAgyBrainDirs } from '../src/engines/agy-brain-gc.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import {
  collectActiveAffairHints,
  extractTouchedFiles,
} from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { readLatestAgyContextTokens } from '../src/orchestrator/epoch-usage-helper.ts';
import {
  STALE_TURN_ERROR_CODE,
  reconcileStaleStreamTurns,
} from '../src/orchestrator/stale-turn-reconciler.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Track T54 (P0-1): Tail-Weighted Message Trimmer', () => {
  it('passes <= 2400 chars verbatim and preserves final verdict heading on 14KB partner replies', () => {
    assert.equal(DISTILL_TRIM_PASS_THROUGH_CHARS, 2_400);
    assert.equal(DISTILL_TRIM_HEAD_CHARS, 300);
    assert.equal(DISTILL_TRIM_TAIL_CHARS, 1_800);

    const short = 'x'.repeat(2_400);
    assert.equal(trimMessageForDistiller(short, 'm-short').truncated, false);

    const opening = '已启动 2 路只读侦察，正在排查 T50 与 T51 规格。' + '侦察中继日志。'.repeat(180);
    const middle = '\n## 中间阶段进度\n' + '子代理运行细节与中间输出。'.repeat(1_200);
    const finalVerdict = '\n## 最终交付与验收结论\nTrack T50 与 Track T51 均已通过独立验证：`npm run verify` EXIT 0（978/978 测试全绿 + Vite build 成功），并落盘 `.mbot/dev-blackboard/events.jsonl` 第 166 行。\n' + '明细核验项通过。'.repeat(40);
    const full = `${opening}${middle}${finalVerdict}`;
    assert.ok(full.length > 14_000);

    const trimmed = trimMessageForDistiller(full, 'msg-805');
    assert.equal(trimmed.truncated, true);
    assert.ok(trimmed.text.includes('## 最终交付与验收结论'));
    assert.ok(trimmed.text.includes('Track T50 与 Track T51 均已通过独立验证'));
    assert.ok(trimmed.text.includes('msg-805'));
    assert.ok(!trimmed.text.includes('## 中间阶段进度'));
  });
});

describe('Track T54 (P0-2): Uppercase Path & Recursive Subagent Touched-Files Extraction', () => {
  it('extracts Path/AbsolutePath/targetPath from write/edit calls including nested subagent toolCalls while excluding read_file', () => {
    const tracker = createActiveTurnTracker({ turnId: 'turn-t54-paths' });
    const ts = new Date().toISOString();
    tracker.trajectory.applyEvent({
      seq: 1, sessionId: 's1', turnId: 'turn-t54-paths', partnerId: 'lead-orchestrator', timestamp: ts,
      kind: 'tool_call',
      call: {
        toolCallId: 'tc-read', canonicalName: 'read_file', kind: 'native', toolName: 'read_file',
        arguments: { Path: '/repo/src/readonly-ignored.ts' }, status: 'completed',
      },
    });
    tracker.trajectory.applyEvent({
      seq: 2, sessionId: 's1', turnId: 'turn-t54-paths', partnerId: 'lead-orchestrator', timestamp: ts,
      kind: 'tool_call',
      call: {
        toolCallId: 'tc-edit', canonicalName: 'edit_file', kind: 'native', toolName: 'edit_file',
        arguments: { Path: '/repo/src/edited-upper.ts' }, status: 'completed',
      },
    });
    tracker.trajectory.applyEvent({
      seq: 3, sessionId: 's1', turnId: 'turn-t54-paths', partnerId: 'lead-orchestrator', timestamp: ts,
      kind: 'tool_call',
      call: {
        toolCallId: 'tc-sub', canonicalName: 'invoke_subagent', kind: 'native', toolName: 'invoke_subagent',
        arguments: { Role: 'worker' }, status: 'completed',
        subagent: {
          subagentType: 'worker', harness: 'agy', depth: 1, status: 'completed',
          toolCalls: [
            {
              toolCallId: 'child-read', canonicalName: 'view_file', kind: 'native', toolName: 'view_file',
              arguments: { AbsolutePath: '/repo/src/child-read-ignored.ts' }, status: 'completed',
            },
            {
              toolCallId: 'child-write', canonicalName: 'write_file', kind: 'native', toolName: 'write_file',
              arguments: { AbsolutePath: '/repo/src/child-written.ts' }, status: 'completed',
            },
            {
              toolCallId: 'child-patch', canonicalName: 'apply_patch', kind: 'native', toolName: 'apply_patch',
              arguments: { targetPath: '/repo/src/child-patched.ts' }, status: 'completed',
            },
          ],
        },
      },
    });

    const touched = extractTouchedFiles(tracker);
    assert.deepEqual(touched, [
      '/repo/src/edited-upper.ts',
      '/repo/src/child-written.ts',
      '/repo/src/child-patched.ts',
    ]);
  });
});

describe('Track T54 (P0-3): Real Context-Token Reporting, AGY Transcript Fallback & Epoch Sync', () => {
  it('enforces 120K/160K rollover thresholds and extracts ACP & Claude usage metrics', () => {
    assert.equal(EPOCH_SOFT_PREWARM_TOKENS, 120_000);
    assert.equal(EPOCH_HARD_ROLLOVER_TOKENS, 160_000);

    const acpUsage = extractAcpTurnUsage({ usage: { input_tokens: 12_500, cache_read_tokens: 118_000, output_tokens: 900 } });
    assert.deepEqual(acpUsage, {
      inputTokens: 12_500,
      cacheReadInputTokens: 118_000,
      outputTokens: 900,
      totalContextTokens: 130_500,
    });

    const claudeUsage = extractClaudeTurnUsage({
      type: 'assistant',
      message: { usage: { input_tokens: 4_000, cache_read_input_tokens: 140_000, cache_creation_input_tokens: 2_000, output_tokens: 600 } },
    });
    assert.deepEqual(claudeUsage, {
      inputTokens: 4_000,
      cacheReadInputTokens: 140_000,
      cacheCreationInputTokens: 2_000,
      outputTokens: 600,
      totalContextTokens: 146_000,
    });
  });

  it('reads latest PLANNER_RESPONSE tokens from AGY transcript.jsonl and rotates epoch on externalSessionId drift', () => {
    const stateDir = makeTempDir('mbot-t54-epoch-');
    const brainLogs = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acc1', '.gemini', 'antigravity-cli', 'brain', 'ext-sess-1', '.system_generated', 'logs');
    fs.mkdirSync(brainLogs, { recursive: true });
    fs.writeFileSync(
      path.join(brainLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1_000, cache_read_tokens: 40_000, output_tokens: 300 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5_200, cache_read_tokens: 132_800, output_tokens: 750 }),
      ].join('\n'),
      'utf8',
    );

    const fallback = readLatestAgyContextTokens({ stateDir, agyAccountId: 'agy-acc1', externalSessionId: 'ext-sess-1' });
    assert.equal(fallback?.totalContextTokens, 138_000);

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-t54', kind: 'group', title: 'T54', replyMode: 'mentioned', cwd: stateDir, keepAlive: true,
      members: [{ conversationId: 'conv-t54', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    store.upsertPartnerScopeSession({
      scopeKey: 'conv-t54::main::lead-orchestrator',
      conversationId: 'conv-t54', threadId: null, partnerId: 'lead-orchestrator', harness: 'agy',
      daemonSessionId: 'ds-1', externalSessionId: 'ext-sess-1', agyAccountId: 'agy-acc1',
      runtimeEpochSha256: 'sha-1', updatedAt: now,
    });
    const bb = new GroupBlackboardStore(store.db);
    const epochStore = new EpochStore(store.db);
    const coord = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration: new PartnerOrchestrationHub(), epochStore, stateDir,
      appendChatMessage: () => { throw new Error('unused'); },
    });

    // Turn 1: no explicit usage -> falls back to AGY transcript.jsonl (138,000 >= 120,000 prewarm)
    coord.recordTurnCompletion({
      conversationId: 'conv-t54', partnerId: 'lead-orchestrator', harness: 'agy',
      settled: createActiveTurnTracker({ turnId: 't1' }), replyText: 'Short reply', suppressedNoReply: false,
    });
    const epoch0 = epochStore.getActiveEpoch('conv-t54', 'lead-orchestrator');
    assert.equal(epoch0?.epochNo, 0);
    assert.equal(epoch0?.externalSessionId, 'ext-sess-1');
    assert.equal(epoch0?.contextTokens, 138_000);

    // Turn 2: externalSessionId changes to ext-sess-2 -> closes epoch 0 and opens epoch 1 synced to ext-sess-2
    store.upsertPartnerScopeSession({
      scopeKey: 'conv-t54::main::lead-orchestrator',
      conversationId: 'conv-t54', threadId: null, partnerId: 'lead-orchestrator', harness: 'agy',
      daemonSessionId: 'ds-2', externalSessionId: 'ext-sess-2', agyAccountId: 'agy-acc1',
      runtimeEpochSha256: 'sha-2', updatedAt: new Date().toISOString(),
    });
    coord.recordTurnCompletion({
      conversationId: 'conv-t54', partnerId: 'lead-orchestrator', harness: 'agy',
      settled: createActiveTurnTracker({ turnId: 't2' }), replyText: 'Fresh session reply', suppressedNoReply: false,
      usage: { inputTokens: 8_000, cacheReadInputTokens: 12_000, totalContextTokens: 20_000 },
    });
    const epochs = epochStore.listEpochs('conv-t54', 'lead-orchestrator');
    assert.equal(epochs.length, 2);
    assert.equal(epochs[0]?.status, 'closed');
    assert.equal(epochs[0]?.externalSessionId, 'ext-sess-1');
    assert.equal(epochs[1]?.status, 'active');
    assert.equal(epochs[1]?.epochNo, 1);
    assert.equal(epochs[1]?.externalSessionId, 'ext-sess-2');
    assert.equal(epochs[1]?.contextTokens, 20_000);
  });
});

describe('Track T54 (P1-1 & P1-2): Active Affairs Prompt Injection & Zero False U-* Promotion', () => {
  it('injects active affairs into buildBeat2Prompt and never auto-promotes U-* from routine task wording during compactAndLearn', async () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db);
    const affairsStore = new GroupAffairsStore(store.db);
    affairsStore.applyAffairPatches('conv-aff', [
      { action: 'ADD', status: 'in_progress', title: 'Track T54 Blackboard Fidelity', owner: 'lead-orchestrator' },
    ]);
    const hints = collectActiveAffairHints(affairsStore, 'conv-aff');
    assert.equal(hints.length, 1);
    assert.match(hints[0] ?? '', /^A-1 \[in_progress; owner=lead-orchestrator\] Track T54 Blackboard Fidelity$/);

    const prompt = buildBeat2Prompt({ actorId: 'lead-orchestrator', activeAffairs: hints }, 'Done.', []);
    assert.ok(prompt.includes('Active affairs:\n- A-1 [in_progress; owner=lead-orchestrator] Track T54 Blackboard Fidelity'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('affair_patches'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Beat 2 Affair ADD'));

    for (let i = 1; i <= 36; i += 1) {
      recordPostTurnEntry(bb, {
        conversationId: 'conv-compact', actorId: 'user',
        summary: `Turn ${i}: 执行要求 always verify prefer strict 约定`,
        rawBytes: 64, touchedFiles: [`f${i}.ts`],
      });
    }
    const res = await compactAndLearn({ conversationId: 'conv-compact', store: bb });
    assert.equal(res.compacted, true);
    const uDigests = bb.listDigests({ conversationId: 'conv-compact', scopeType: 'group', status: 'active' }).filter((d) => d.keyId.startsWith('U-'));
    assert.equal(uDigests.length, 0);
  });
});

describe('Track T54 (P1-3 & P2-2): Stale-Turn Reconciler & AGY Brain Orphan GC', () => {
  it('settles orphaned >5m stream_events turns & zombie running tools while preserving live and fresh turns', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const nowMs = Date.parse('2026-12-08T10:00:00.000Z');
    const oldTs = '2026-12-08T09:40:00.000Z';
    const freshTs = '2026-12-08T09:58:00.000Z';

    // 1. Stale dead turn with hanging invoke_subagent
    store.appendStreamEvent({
      conversationId: 'c1', timestamp: oldTs,
      payload: { type: 'turn_event', daemonSessionId: 'dead-sess', event: { seq: 1, sessionId: 'dead-sess', turnId: 'stale-turn', partnerId: 'lead-orchestrator', timestamp: oldTs, kind: 'turn_started', promptText: 'go' } },
    });
    store.appendStreamEvent({
      conversationId: 'c1', timestamp: oldTs,
      payload: {
        type: 'turn_event', daemonSessionId: 'dead-sess',
        event: {
          seq: 2, sessionId: 'dead-sess', turnId: 'stale-turn', partnerId: 'lead-orchestrator', timestamp: oldTs, kind: 'tool_call',
          call: { toolCallId: 'tc-zombie', canonicalName: 'invoke_subagent', kind: 'native', toolName: 'invoke_subagent', arguments: {}, status: 'running', subagent: { subagentType: 'worker', harness: 'agy', depth: 1, status: 'running' } },
        },
      },
    });
    // 2. Old turn but session is still LIVE in broker -> must NOT be settled
    store.appendStreamEvent({
      conversationId: 'c1', timestamp: oldTs,
      payload: { type: 'turn_event', daemonSessionId: 'live-sess', event: { seq: 1, sessionId: 'live-sess', turnId: 'live-turn', partnerId: 'lead-orchestrator', timestamp: oldTs, kind: 'turn_started', promptText: 'live' } },
    });
    // 3. Dead session but fresh (<5m) -> must NOT be settled yet
    store.appendStreamEvent({
      conversationId: 'c1', timestamp: freshTs,
      payload: { type: 'turn_event', daemonSessionId: 'fresh-sess', event: { seq: 1, sessionId: 'fresh-sess', turnId: 'fresh-turn', partnerId: 'lead-orchestrator', timestamp: freshTs, kind: 'turn_started', promptText: 'fresh' } },
    });

    const emitted: Array<{ type: string; kind?: string; turnId?: string; code?: string; status?: string }> = [];
    const result = reconcileStaleStreamTurns({
      store,
      liveDaemonSessionIds: new Set(['live-sess']),
      nowMs,
      emitStreamEvent: (input) => {
        const env = store.appendStreamEvent(input);
        if (input.payload.type === 'turn_event') {
          const ev = input.payload.event;
          emitted.push({
            type: input.payload.type, kind: ev.kind, turnId: ev.turnId,
            code: ev.kind === 'turn_error' ? ev.code : undefined,
            status: ev.kind === 'tool_call_update' ? ev.call.status : undefined,
          });
        }
        return env;
      },
    });

    assert.deepEqual(result.settledTurnIds, ['stale-turn']);
    assert.deepEqual(result.settledToolCallIds, ['tc-zombie']);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0]?.kind, 'tool_call_update');
    assert.equal(emitted[0]?.status, 'failed');
    assert.equal(emitted[1]?.kind, 'turn_error');
    assert.equal(emitted[1]?.code, STALE_TURN_ERROR_CODE);

    // Re-running is idempotent
    const second = reconcileStaleStreamTurns({
      store, liveDaemonSessionIds: new Set(['live-sess']), nowMs,
      emitStreamEvent: (input) => store.appendStreamEvent(input),
    });
    assert.deepEqual(second.settledTurnIds, []);
  });

  it('preserves active sessions, their subagent children, and fresh dirs while dry-run/deleting >7d orphan brain dirs', () => {
    const stateDir = makeTempDir('mbot-t54-gc-');
    const brainRoot = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini', 'antigravity-cli', 'brain');
    fs.mkdirSync(brainRoot, { recursive: true });

    const nowMs = Date.parse('2026-12-08T10:00:00.000Z');
    const oldDate = new Date(nowMs - 10 * 86_400_000);
    const freshDate = new Date(nowMs - 2 * 86_400_000);

    // Active parent referencing child-referenced via descriptor
    const parentSubDir = path.join(brainRoot, 'active-parent', '.system_generated', 'subagents');
    fs.mkdirSync(parentSubDir, { recursive: true });
    fs.writeFileSync(path.join(parentSubDir, 'sub1.json'), JSON.stringify({ conversationId: 'child-referenced' }));
    fs.utimesSync(path.join(brainRoot, 'active-parent'), oldDate, oldDate);

    // Child referenced by active parent (even if old -> MUST preserve)
    fs.mkdirSync(path.join(brainRoot, 'child-referenced'), { recursive: true });
    fs.utimesSync(path.join(brainRoot, 'child-referenced'), oldDate, oldDate);

    // Fresh unreferenced orphan (< 7d -> MUST preserve)
    fs.mkdirSync(path.join(brainRoot, 'orphan-fresh'), { recursive: true });
    fs.utimesSync(path.join(brainRoot, 'orphan-fresh'), freshDate, freshDate);

    // Expired unreferenced orphan (> 7d -> MUST delete)
    const expiredDir = path.join(brainRoot, 'orphan-expired');
    fs.mkdirSync(expiredDir, { recursive: true });
    fs.writeFileSync(path.join(expiredDir, 'trace.txt'), 'x'.repeat(256));
    fs.utimesSync(expiredDir, oldDate, oldDate);

    // Symlink escape pointing outside brain root -> MUST NOT delete
    const outsideDir = makeTempDir('mbot-t54-outside-');
    fs.symlinkSync(outsideDir, path.join(brainRoot, 'symlink-escape'));

    const dry = cleanupOrphanAgyBrainDirs({
      stateDir, activeExternalSessionIds: ['active-parent'], maxAgeDays: 7, dryRun: true, nowMs,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.orphanDirs.length, 1);
    assert.equal(dry.orphanDirs[0]?.brainId, 'orphan-expired');
    assert.equal(dry.deletedCount, 0);
    assert.equal(fs.existsSync(expiredDir), true);

    const applied = cleanupOrphanAgyBrainDirs({
      stateDir, activeExternalSessionIds: ['active-parent'], maxAgeDays: 7, dryRun: false, nowMs,
    });
    assert.equal(applied.deletedCount, 1);
    assert.ok(applied.reclaimedBytes >= 256);
    assert.equal(fs.existsSync(expiredDir), false);
    assert.equal(fs.existsSync(path.join(brainRoot, 'active-parent')), true);
    assert.equal(fs.existsSync(path.join(brainRoot, 'child-referenced')), true);
    assert.equal(fs.existsSync(path.join(brainRoot, 'orphan-fresh')), true);
    assert.equal(fs.existsSync(outsideDir), true);
  });
});

describe('Track T54 (P0-4): Lead-Orchestrator Pure-Dispatcher Manifest & SOUL Parity', () => {
  it('equips bundled & active lead-orchestrator as read-only pure dispatcher (no write/edit/run_command/define_subagent), mbotControlEnabled, and D7/D11-clean SOUL.md', () => {
    const manifestPaths = [
      'packages/daemon-server/bundled-partners/lead-orchestrator/manifest.json',
      '.mbot/partners/lead-orchestrator/manifest.json',
    ];
    for (const rel of manifestPaths) {
      const abs = path.join(REPO_ROOT, rel);
      if (rel.startsWith('.mbot/') && !fs.existsSync(abs)) continue;
      const m = JSON.parse(fs.readFileSync(abs, 'utf8')) as {
        defaultHarness?: string; defaultModel?: string; defaultEffort?: string;
        mbotControlEnabled?: boolean; nativeTools?: string[];
      };
      assert.equal(m.defaultHarness, 'agy', rel);
      assert.equal(m.defaultModel, 'gemini-4-neon', rel);
      assert.equal(m.defaultEffort, 'high', rel);
      assert.equal(m.mbotControlEnabled, true, rel);
      const tools = m.nativeTools ?? [];
      for (const required of ['read_file', 'list_dir', 'find_by_name', 'grep_search', 'ask_question']) {
        assert.ok(tools.includes(required), `${rel} missing ${required}`);
      }
      for (const forbidden of ['write_file', 'edit_file', 'run_command', 'define_subagent']) {
        assert.equal(tools.includes(forbidden), false, `${rel} must not include ${forbidden}`);
      }
    }

    const bundledSoul = fs.readFileSync(path.join(REPO_ROOT, 'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md'), 'utf8');
    const activeSoulPath = path.join(REPO_ROOT, '.mbot/partners/lead-orchestrator/SOUL.md');
    if (fs.existsSync(activeSoulPath)) {
      assert.equal(bundledSoul, fs.readFileSync(activeSoulPath, 'utf8'), 'Bundled and active lead-orchestrator SOUL.md must match');
    }
    assert.equal(/\/Users\//.test(bundledSoul), false, 'D7 violation');
    assert.ok(bundledSoul.includes('Two-Tier'));
    assert.ok(bundledSoul.includes('Pure Dispatcher'));
    assert.ok(bundledSoul.includes('tools.dispatch_job'));
    assert.ok(bundledSoul.includes('invoke_subagent'));
    assert.ok(bundledSoul.includes('lead-code'));
    assert.ok(bundledSoul.includes('MAX_SUBAGENTS <= 2'));
    assert.ok(bundledSoul.includes('120K / 160K'));
    assert.ok(bundledSoul.includes('tools.workflow_activate'));
    assert.ok(bundledSoul.includes('tools.workflow_advance'));
    assert.ok(bundledSoul.includes('verdict: "passed"'));
  });
});
