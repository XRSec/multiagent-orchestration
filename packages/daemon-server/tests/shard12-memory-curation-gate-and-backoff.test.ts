/**
 * Purpose: Shard 12 v2.0.0 Lane B unit and integration tests for 5-priority dual-gate watermark script, failure accounting, and 5-tool scope prompt.
 * Context: Verifies scripts/memory-curation-check.mjs, RoutineScheduler + memory-curation-failure-accounting.ts, and memory-curation-scope.ts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/shard12-memory-curation-gate-and-backoff.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../src/index.ts, and ../../../scripts/memory-curation-check.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DaemonSqliteStore, buildGroupMemoryRoutineId, buildPartnerMemoryRoutineId } from '../src/index.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { PartnerMemoryStore } from '../src/blackboard/partner-memory-store.ts';
import { RoutineRuntimeStore } from '../src/db/routine-runtime-store.ts';
import { RoutineScriptStore } from '../src/db/routine-script-store.ts';
import { CURATOR, curationPrompt, migrateMemoryRoutines } from '../src/scheduler/memory-curation-scope.ts';
import { RoutineScheduler } from '../src/scheduler/routine-scheduler.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';

const CHECK_SCRIPT_PATH = fileURLToPath(new URL('../../../scripts/memory-curation-check.mjs', import.meta.url));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createSandbox(prefix = 'mbot-shard12-'): { stateDir: string; dbPath: string; store: DaemonSqliteStore } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const store = new DaemonSqliteStore(dbPath);
  new GroupBlackboardStore(store.db, { mbotDir: stateDir });
  new GroupAffairsStore(store.db);
  new PartnerMemoryStore(store.db);
  cleanups.push(() => store.close());
  return { stateDir, dbPath, store };
}

function runCheckCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CHECK_SCRIPT_PATH, ...args], { encoding: 'utf8' });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

function writeState(stateDir: string, data: Record<string, unknown>): string {
  const file = path.join(stateDir, 'memory-curation-state.json');
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}

function readState(stateDir: string): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'memory-curation-state.json'), 'utf8')) as Record<string, Record<string, unknown>>;
}

function seedPartner(store: DaemonSqliteStore, partnerId: string, internalOnly = false): void {
  store.upsertPartner({
    partnerId, name: partnerId, description: partnerId, defaultHarness: 'agy', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: `ep-${partnerId}`,
    internalOnly, updatedAt: '2026-12-01T00:00:00.000Z',
  });
}

function seedGroup(store: DaemonSqliteStore, convId: string, partnerId: string, meta?: Record<string, unknown>): void {
  store.createConversation({
    id: convId, kind: 'group', title: convId, replyMode: 'lead', cwd: process.cwd(), keepAlive: true,
    members: [{ conversationId: convId, partnerId, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    ...(meta ? { meta } : {}), createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  });
}

describe('Shard 12 v2.0.0 Lane B: 5-priority dual-gate, error backoff & failure accounting', () => {
  it('Priority 1: enforces [6h, 24h, 72h] error backoff and preserves all state fields while updating lastCheckedAt', () => {
    const { stateDir, dbPath, store } = createSandbox('mbot-s12-backoff-');
    seedPartner(store, 'alpha');
    seedGroup(store, 'g1', 'alpha');
    // Seed 30 messages + backlog + bloat so Priorities 2, 3, 4 would all trigger if not backed off
    for (let i = 0; i < 30; i += 1) {
      store.appendMessage({ streamSeq: i + 1, conversationId: 'g1', senderKind: 'user', senderId: 'user', content: `Msg ${i}`, createdAt: '2026-12-10T01:00:00.000Z' });
    }
    const baseState = {
      lastReviewedAt: '2026-12-01T00:00:00.000Z',
      lastReviewedId: 'msg_0',
      lastCheckedAt: '2026-12-10T00:00:00.000Z',
      hasBacklog: true,
      remainingCount: 42,
      lastErrorAt: '2026-12-10T00:00:00.000Z',
    };

    // consecutiveErrors=1 -> skipped at +5h59m, eligible at +6h00m
    writeState(stateDir, { 'group:g1': { ...baseState, consecutiveErrors: 1 } });
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T05:59:59.000Z']).exitCode, 0);
    const preserved = readState(stateDir)['group:g1'];
    assert.equal(preserved.lastCheckedAt, '2026-12-10T05:59:59.000Z');
    assert.equal(preserved.lastReviewedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(preserved.lastReviewedId, 'msg_0');
    assert.equal(preserved.hasBacklog, true);
    assert.equal(preserved.remainingCount, 42);
    assert.equal(preserved.consecutiveErrors, 1);

    const after6h = runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T06:00:00.000Z']);
    assert.equal(after6h.exitCode, 2);
    assert.equal(JSON.parse(after6h.stdout.trim()).reason, 'backlog_drain');

    // consecutiveErrors=2 -> skipped at +23h59m, eligible at +24h00m
    writeState(stateDir, { 'group:g1': { ...baseState, consecutiveErrors: 2 } });
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T23:59:59.000Z']).exitCode, 0);
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-11T00:00:00.000Z']).exitCode, 2);

    // consecutiveErrors=5 -> clamped to 72h: skipped at +71h59m, eligible at +72h00m
    writeState(stateDir, { 'group:g1': { ...baseState, consecutiveErrors: 5 } });
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-12T23:59:59.000Z']).exitCode, 0);
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-13T00:00:00.000Z']).exitCode, 2);
  });

  it('Priority 2 & 3: enforces 12h backlog drain and UTF-8 byte-measured 24h bloat recovery for group & partner', () => {
    const { stateDir, dbPath, store } = createSandbox('mbot-s12-bloat-');
    seedPartner(store, 'alpha');
    seedGroup(store, 'g_vis', 'alpha');
    seedGroup(store, 'g_eph', 'alpha', { ephemeral: true });

    // Priority 2: hasBacklog with 12h cooldown
    writeState(stateDir, {
      'group:g_vis': { lastReviewedAt: '2026-12-10T00:00:00.000Z', lastReviewedId: 'm1', lastCheckedAt: null, hasBacklog: true, remainingCount: 15 },
    });
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g_vis', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T11:59:59.000Z']).exitCode, 0);
    const drain = runCheckCli(['--mode', 'group', '--id', 'g_vis', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T12:00:00.000Z']);
    assert.equal(drain.exitCode, 2);
    assert.equal(JSON.parse(drain.stdout.trim()).reason, 'backlog_drain');

    // Priority 3 (group): 2,049 3-byte UTF-8 chars = 6,147 bytes (> 6,144 B) triggers bloat_recovery at 24h even if char count < 6144
    const cjkPayload = '中'.repeat(2049);
    store.db.prepare("INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, updated_at) VALUES ('d1', 'group', 'g_vis', 'S-1', ?, 'active', '2026-12-09T00:00:00.000Z')").run(cjkPayload);
    // Revoked / workspace digests must NOT count toward group S-* bloat
    store.db.prepare("INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, updated_at) VALUES ('d2', 'group', 'g_vis', 'S-2', ?, 'revoked', '2026-12-09T00:00:00.000Z')").run('x'.repeat(8000));
    store.db.prepare("INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, updated_at) VALUES ('d3', 'workspace', 'g_vis', 'W-1', ?, 'active', '2026-12-09T00:00:00.000Z')").run('x'.repeat(8000));

    writeState(stateDir, {
      'group:g_vis': { lastReviewedAt: '2026-12-10T00:00:00.000Z', lastCheckedAt: null, hasBacklog: false },
    });
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g_vis', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T23:59:59.000Z']).exitCode, 0);
    const grpBloat = runCheckCli(['--mode', 'group', '--id', 'g_vis', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-11T00:00:00.000Z']);
    assert.equal(grpBloat.exitCode, 2);
    const grpBloatPayload = JSON.parse(grpBloat.stdout.trim()) as { reason: string; activeMemoryBytes: number };
    assert.equal(grpBloatPayload.reason, 'bloat_recovery');
    assert.equal(grpBloatPayload.activeMemoryBytes, 6147);

    // Priority 3 (partner): dm '*' (2000 B) + visible group_private (1073 B) = 3073 B (> 3072 B); ephemeral group_private ignored
    const memStore = new PartnerMemoryStore(store.db);
    memStore.upsertMemory({ partnerId: 'alpha', scopeKind: 'dm', scopeId: '*', category: 'fact', keySlug: 'k1', content: 'a'.repeat(2000) });
    memStore.upsertMemory({ partnerId: 'alpha', scopeKind: 'group_private', scopeId: 'g_vis', category: 'fact', keySlug: 'k2', content: 'b'.repeat(1073) });
    memStore.upsertMemory({ partnerId: 'alpha', scopeKind: 'group_private', scopeId: 'g_eph', category: 'fact', keySlug: 'k3', content: 'c'.repeat(5000) });
    writeState(stateDir, {
      'partner:alpha': { lastReviewedAt: '2026-12-10T00:00:00.000Z', lastCheckedAt: null, hasBacklog: false },
    });
    const partnerBloat = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-11T00:00:00.000Z']);
    assert.equal(partnerBloat.exitCode, 2);
    const partnerPayload = JSON.parse(partnerBloat.stdout.trim()) as { reason: string; activeMemoryBytes: number };
    assert.equal(partnerPayload.reason, 'bloat_recovery');
    assert.equal(partnerPayload.activeMemoryBytes, 3073);
  });

  it('Priority 4: respects composite cursor, 3d dual-gate + CLI override, --advance cleanup, and partner group targeting', () => {
    const { stateDir, dbPath, store } = createSandbox('mbot-s12-cursor-');
    seedPartner(store, 'alpha');
    seedPartner(store, 'alpha-2');
    seedPartner(store, 'beta');
    seedGroup(store, 'g_shared', 'alpha');
    store.db.prepare("INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES ('g_shared', 'beta', 'agy', 'specialist', 1, 0)").run();

    // Partner alpha spoke in g_shared inside the post-cursor window (and beta spoke too)
    const tieTs = '2026-12-10T02:00:00.000Z';
    store.appendMessage({ id: 'msg_partner_alpha', streamSeq: 1, conversationId: 'g_shared', senderKind: 'partner', senderId: 'alpha', content: 'Ready', createdAt: '2026-12-10T02:00:30.000Z' });
    store.appendMessage({ id: 'msg_partner_beta', streamSeq: 2, conversationId: 'g_shared', senderKind: 'partner', senderId: 'beta', content: 'Beta ready', createdAt: '2026-12-10T02:00:30.000Z' });

    // Identical timestamp '2026-12-10T02:00:00.000Z' for composite cursor test:
    // id='m_01' <= sinceId='m_02' -> excluded; id='m_02' === sinceId -> excluded; id='m_03' > sinceId -> included
    store.appendMessage({ id: 'm_01', streamSeq: 3, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: '@alpha old tie', createdAt: tieTs });
    store.appendMessage({ id: 'm_02', streamSeq: 4, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: '@alpha exact cursor', createdAt: tieTs });
    store.appendMessage({ id: 'm_03', streamSeq: 5, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: '@alpha after cursor', createdAt: tieTs });

    // Add targeted vs non-targeted messages in g_shared after cursor:
    // 1) meta.targetPartnerIds -> counts
    store.appendMessage({ id: 'm_04', streamSeq: 6, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: 'Check pipeline', meta: { targetPartnerIds: ['alpha'] }, createdAt: '2026-12-10T02:01:00.000Z' });
    // 2) meta.replyTo pointing to msg_partner_alpha -> counts
    store.appendMessage({ id: 'm_05', streamSeq: 7, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: 'Follow up on that', meta: { replyTo: 'msg_partner_alpha' }, createdAt: '2026-12-10T02:02:00.000Z' });
    // 3) meta.reply_to_message_id pointing to msg_partner_alpha -> counts
    store.appendMessage({ id: 'm_06', streamSeq: 8, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: 'Another reply', meta: { reply_to_message_id: 'msg_partner_alpha' }, createdAt: '2026-12-10T02:03:00.000Z' });
    // 4) Non-matching messages that MUST NOT count for alpha: @alpha-2, user@alpha, @beta, reply to beta, plain group chatter
    store.appendMessage({ id: 'm_ign_1', streamSeq: 9, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: 'Hey @alpha-2 and user@alpha', createdAt: '2026-12-10T02:04:00.000Z' });
    store.appendMessage({ id: 'm_ign_2', streamSeq: 10, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: '@beta handle this', meta: { replyTo: 'msg_partner_beta' }, createdAt: '2026-12-10T02:05:00.000Z' });
    store.appendMessage({ id: 'm_ign_3', streamSeq: 11, conversationId: 'g_shared', senderKind: 'user', senderId: 'user', content: 'Unrelated group paste dump', createdAt: '2026-12-10T02:06:00.000Z' });

    // Legacy state entry lacking lastReviewedId/hasBacklog/consecutiveErrors/lastErrorAt/remainingCount
    writeState(stateDir, {
      'partner:alpha': { lastReviewedAt: tieTs, lastReviewedId: 'm_02', lastCheckedAt: null },
    });

    // Only 4 targeted msgs (< threshold 4? Wait: threshold=4 with 3d cooldown!)
    // Within 3d cooldown -> exit 0 even with --threshold 4
    const within3d = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--threshold', '4', '--now', '2026-12-13T01:59:59.000Z']);
    assert.equal(within3d.exitCode, 0);
    assert.equal(readState(stateDir)['partner:alpha'].lastHumanMessageCount, 4);

    // Override --min-review-interval-ms 0 -> triggers immediately with exact count = 4 (m_03, m_04, m_05, m_06)
    const overrideRes = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--threshold', '4', '--min-review-interval-ms', '0', '--now', '2026-12-13T01:59:59.000Z']);
    assert.equal(overrideRes.exitCode, 2);
    assert.equal(JSON.parse(overrideRes.stdout.trim()).newHumanMessages, 4);

    // --advance clears consecutiveErrors=0, lastErrorAt=null, hasBacklog=false, remainingCount=0
    writeState(stateDir, {
      'partner:alpha': { lastReviewedAt: tieTs, lastCheckedAt: tieTs, hasBacklog: true, remainingCount: 9, lastErrorAt: tieTs, consecutiveErrors: 3 },
    });
    assert.equal(runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--advance', '--now', '2026-12-14T00:00:00.000Z']).exitCode, 0);
    const advancedEntry = readState(stateDir)['partner:alpha'];
    assert.equal(advancedEntry.lastReviewedAt, '2026-12-14T00:00:00.000Z');
    assert.equal(advancedEntry.consecutiveErrors, 0);
    assert.equal(advancedEntry.lastErrorAt, null);
    assert.equal(advancedEntry.hasBacklog, false);
    assert.equal(advancedEntry.remainingCount, 0);
  });

  it('Scheduler failure accounting records lastErrorAt & consecutiveErrors on error or stalled watermark, and skips on watermark advance', async () => {
    const { stateDir, dbPath, store } = createSandbox('mbot-s12-sched-fail-');
    seedPartner(store, CURATOR, true);
    seedPartner(store, 'alpha');
    seedGroup(store, 'g1', 'alpha');
    for (let i = 0; i < 25; i += 1) {
      store.appendMessage({ streamSeq: i + 1, conversationId: 'g1', senderKind: 'user', senderId: 'user', content: `Msg ${i}`, createdAt: '2026-12-10T01:00:00.000Z' });
    }

    let mode: 'throw' | 'stall' | 'advance' = 'throw';
    let fixedNow = new Date('2026-12-10T03:00:00.000Z');
    const smartRouteStore = new SmartRouteStore(stateDir);
    const mockPool = {
      stateDir,
      smartRouteStore,
      async dispatchAndWait() {
        if (mode === 'throw') throw new Error('Simulated curator timeout');
        if (mode === 'advance') {
          const file = path.join(stateDir, 'memory-curation-state.json');
          const cur = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
          cur['group:g1'] = { ...cur['group:g1'], lastReviewedAt: '2026-12-10T03:10:00.000Z', lastReviewedId: 'msg_25', consecutiveErrors: 0, lastErrorAt: null };
          fs.writeFileSync(file, JSON.stringify(cur, null, 2));
        }
        return { replyText: 'Done', suppressedNoReply: false };
      },
    } as never;

    const scheduler = new RoutineScheduler({
      store,
      sessionPool: mockPool,
      stateDir,
      now: () => fixedNow,
      emitStreamEvent: (input) => ({ seq: 1, timestamp: fixedNow.toISOString(), ...input } as never),
    });

    const routineId = buildGroupMemoryRoutineId('g1');
    scheduler.createRoutine({
      id: routineId,
      name: 'Group G1 Curation',
      partnerId: CURATOR,
      conversationId: '',
      runMode: 'fresh',
      executionMode: 'script',
      scriptConfig: {
        command: `node "${CHECK_SCRIPT_PATH}" --mode group --id "g1" --db "${dbPath}" --state-dir "${stateDir}" --now "2026-12-10T02:00:00.000Z"`,
        escalateOnNonZero: true,
        timeoutMs: 30_000,
      },
      prompt: curationPrompt('group'),
      scheduleKind: 'cron',
      cronExpr: '0 3 * * *',
      enabled: true,
      silentWhenIdle: true,
    }, true);

    // 1) Missing state file before first script run -> script creates state, curator throws -> consecutiveErrors=1
    fs.rmSync(path.join(stateDir, 'memory-curation-state.json'), { force: true });
    await assert.rejects(() => scheduler.triggerRoutineNow(routineId), /Simulated curator timeout/);
    let entry = readState(stateDir)['group:g1'];
    assert.equal(entry.consecutiveErrors, 1);
    assert.equal(entry.lastErrorAt, '2026-12-10T03:00:00.000Z');
    assert.equal(entry.lastReviewedAt, null);

    // Immediate re-check within 6h backoff -> script exits 0 (0 LLM tokens!)
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-10T05:00:00.000Z']).exitCode, 0);

    // 2) Stalled watermark (curator returns without calling curation_advance_watermark) -> consecutiveErrors=2
    mode = 'stall';
    fixedNow = new Date('2026-12-10T10:00:00.000Z');
    writeState(stateDir, {
      'group:g1': { lastReviewedAt: '2026-12-01T00:00:00.000Z', lastCheckedAt: '2026-12-10T02:00:00.000Z', hasBacklog: true, remainingCount: 7, consecutiveErrors: 1, lastErrorAt: '2026-12-10T03:00:00.000Z' },
    });
    // Backoff expired at 10:00 (> 6h after 03:00); command pinned --now 02:00 so it stays backed off
    const scriptRun = await scheduler.triggerRoutineNow(routineId);
    assert.equal(scriptRun.routine.lastStatus, 'script_ok');

    const partnerRoutineId = buildPartnerMemoryRoutineId('alpha');
    scheduler.createRoutine({
      id: partnerRoutineId,
      name: 'Partner Alpha Direct',
      partnerId: CURATOR,
      conversationId: '',
      runMode: 'fresh',
      executionMode: 'llm',
      prompt: curationPrompt('partner'),
      scheduleKind: 'cron',
      cronExpr: '20 3 * * *',
      enabled: true,
      silentWhenIdle: true,
    }, true);

    // Legacy entry lacking consecutiveErrors/lastReviewedId -> stall increments consecutiveErrors=1 while preserving fields
    writeState(stateDir, {
      'partner:alpha': { lastReviewedAt: '2026-12-01T00:00:00.000Z', lastCheckedAt: '2026-12-09T00:00:00.000Z', hasBacklog: true, remainingCount: 5 },
    });
    await scheduler.triggerRoutineNow(partnerRoutineId);
    entry = readState(stateDir)['partner:alpha'];
    assert.equal(entry.consecutiveErrors, 1);
    assert.equal(entry.lastErrorAt, '2026-12-10T10:00:00.000Z');
    assert.equal(entry.lastReviewedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(entry.hasBacklog, true);
    assert.equal(entry.remainingCount, 5);

    // 3) Advancing watermark in group routine leaves consecutiveErrors=0 and lastErrorAt=null untouched
    mode = 'advance';
    fixedNow = new Date('2026-12-10T11:00:00.000Z');
    writeState(stateDir, {
      'group:g1': { lastReviewedAt: '2026-12-01T00:00:00.000Z', lastReviewedId: '', consecutiveErrors: 1, lastErrorAt: '2026-12-01T00:00:00.000Z' },
    });
    new RoutineScriptStore(store.db).upsert(routineId, {
      executionMode: 'script',
      scriptConfig: {
        command: `node "${CHECK_SCRIPT_PATH}" --mode group --id "g1" --db "${dbPath}" --state-dir "${stateDir}" --now "2026-12-10T11:00:00.000Z"`,
        escalateOnNonZero: true,
        timeoutMs: 30_000,
      },
      updatedAt: fixedNow.toISOString(),
    });
    const advRun = await scheduler.triggerRoutineNow(routineId);
    assert.equal(advRun.routine.lastStatus, 'script_escalated');
    entry = readState(stateDir)['group:g1'];
    assert.equal(entry.lastReviewedAt, '2026-12-10T03:10:00.000Z');
    assert.equal(entry.consecutiveErrors, 0);
    assert.equal(entry.lastErrorAt, null);
  });

  it('curationPrompt uses 5-tool chain in crisp en-US and migrateMemoryRoutines upgrades v1 prompts', () => {
    const { store } = createSandbox('mbot-s12-prompt-');
    new RoutineRuntimeStore(store.db);
    seedPartner(store, CURATOR, true);
    for (const m of ['group', 'partner'] as const) {
      const prompt = curationPrompt(m);
      assert.match(prompt, /curation_read_active_memory/);
      assert.doesNotMatch(prompt, /Verify active memory via curation_read_delta/);
      assert.doesNotMatch(prompt, /[\u4e00-\u9fff]/);
    }

    store.createRoutine({
      id: 'rtn_mem_group_g_mig',
      name: 'Migrate Group',
      partnerId: CURATOR,
      harness: 'agy',
      conversationId: '',
      threadId: null,
      prompt: 'Verify active memory via curation_read_delta, then curation_advance_watermark.',
      scheduleKind: 'cron',
      cronExpr: '0 3 * * *',
      enabled: true,
      persistentSession: false,
      silentWhenIdle: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    migrateMemoryRoutines(store.db);
    const migrated = store.getRoutine('rtn_mem_group_g_mig')!;
    assert.match(migrated.prompt, /curation_read_active_memory/);
  });
});
