/**
 * Purpose: Track T179 Lane B unit & integration tests for zero-token watermark gate script, Scheme-A MemoryCurationSeeder, non-resurrection ledger, and cascade cleanup.
 * Context: Verifies scripts/memory-curation-check.mjs, MemoryCurationSeeder, RoutineScheduler deletion hooks, and MbotDaemonService wiring.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t179-memory-curation-scheduler.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DaemonSqliteStore,
  GROUP_CURATION_CRON,
  MEMORY_CURATION_LEDGER_FILENAME,
  MbotDaemonService,
  MemoryCurationSeeder,
  PARTNER_CURATION_CRON,
  buildGroupMemoryRoutineId,
  buildPartnerMemoryRoutineId,
  createMbotDaemon,
  isMemoryCurationRoutineId,
  type SeededMemoryRoutinesLedger,
} from '../src/index.ts';

const CHECK_SCRIPT_PATH = fileURLToPath(new URL('../../../scripts/memory-curation-check.mjs', import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!;
    await Promise.resolve(task()).catch(() => {});
  }
});

function createTempSandbox(prefix = 'mbot-t179-sched-'): {
  root: string;
  stateDir: string;
  partnersRootDir: string;
  dbPath: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function writePartnerFixture(partnersRootDir: string, partnerId: string, options?: { name?: string; guideOnly?: boolean }): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: options?.name ?? partnerId,
      description: 'Test partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      ...(options?.guideOnly !== undefined ? { guideOnly: options.guideOnly } : {}),
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'Be concise and accurate.\n');
}

function createScriptedAdapter(onPrompt?: (prompt: string) => string): HarnessAdapter {
  let sessionSeq = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t179_agy_${++sessionSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let turnCounter = 0;
      const emit = (ev: Record<string, unknown>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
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
          const tid = turnId ?? `turn_${++turnCounter}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const now = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
            const reply = onPrompt ? onPrompt(text) : 'NO_REPLY';
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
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

function seedGroupAndMessages(store: DaemonSqliteStore, convId: string, partnerId: string, humanCount: number, startIso: string): void {
  const now = startIso;
  store.upsertPartner({
    partnerId,
    name: 'Partner Alpha',
    description: 'Alpha',
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `epoch-${partnerId}`,
    updatedAt: now,
  });
  store.createConversation({
    id: convId,
    kind: 'group',
    title: 'Core Dev Group',
    replyMode: 'lead',
    cwd: process.cwd(),
    keepAlive: true,
    members: [{ conversationId: convId, partnerId, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
  const baseMs = Date.parse(startIso);
  for (let i = 0; i < humanCount; i += 1) {
    store.appendMessage({
      streamSeq: i + 1,
      conversationId: convId,
      senderKind: 'user',
      senderId: 'user',
      content: `Human msg #${i + 1}`,
      createdAt: new Date(baseMs + (i + 1) * 1000).toISOString(),
    });
  }
  store.appendMessage({
    streamSeq: humanCount + 1,
    conversationId: convId,
    senderKind: 'partner',
    senderId: partnerId,
    content: 'Partner reply should not count toward human threshold',
    createdAt: new Date(baseMs + (humanCount + 1) * 1000).toISOString(),
  });
}

describe('Track T179 Lane B: watermark script & Scheme-A memory curation scheduler', () => {
  it('(a) scripts/memory-curation-check.mjs enforces zero-token idle exit 0, threshold exit 2, blackboard delta & --advance', () => {
    const { stateDir, dbPath } = createTempSandbox('mbot-t179-cli-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());

    seedGroupAndMessages(store, 'conv_g1', 'alpha', 24, '2026-12-16T01:00:00.000Z');

    // 24 human messages (< 25 threshold) -> idle exit 0, silent stdout
    const idleRes = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T02:00:00.000Z']);
    assert.equal(idleRes.exitCode, 0);
    assert.equal(idleRes.stdout, '');

    const statePath = path.join(stateDir, 'memory-curation-state.json');
    const state1 = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, { lastReviewedAt: string | null; lastCheckedAt: string; lastHumanMessageCount: number }>;
    assert.equal(state1['group:conv_g1'].lastReviewedAt, null);
    assert.equal(state1['group:conv_g1'].lastCheckedAt, '2026-12-16T02:00:00.000Z');
    assert.equal(state1['group:conv_g1'].lastHumanMessageCount, 24);

    // 25th human message -> exit 2 with single-line JSON
    store.appendMessage({
      streamSeq: 26,
      conversationId: 'conv_g1',
      senderKind: 'user',
      senderId: 'user',
      content: 'Message 25',
      createdAt: '2026-12-16T02:05:00.000Z',
    });
    const escalateRes = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T02:10:00.000Z']);
    assert.equal(escalateRes.exitCode, 2);
    const payload = JSON.parse(escalateRes.stdout.trim()) as { shouldCurate: boolean; reason: string; mode: string; id: string; newHumanMessages: number; newDoneAffairs: number; newEntries: number };
    assert.equal(payload.shouldCurate, true);
    assert.equal(payload.reason, 'regular_dual_gate');
    assert.equal(payload.mode, 'group');
    assert.equal(payload.id, 'conv_g1');
    assert.equal(payload.newHumanMessages, 25);
    assert.equal(payload.newDoneAffairs, 0);
    assert.equal(payload.newEntries, 0);

    // --advance sets lastReviewedAt and resets subsequent check to idle
    const advRes = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--advance', '--now', '2026-12-16T02:15:00.000Z']);
    assert.equal(advRes.exitCode, 0);
    assert.equal(advRes.stdout, '');

    const afterAdv = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T02:16:00.000Z']);
    assert.equal(afterAdv.exitCode, 0);

    // New blackboard entry + small digest (< 6144 B) stay idle even after 7 days (legacy digest cooldown removed)
    store.db.prepare(
      "INSERT INTO group_blackboard_entries (id, conversation_id, entry_seq, actor_id, summary, created_at) VALUES ('ent_1', ?, 1, 'user', '1 msg', ?)",
    ).run('conv_g1', '2026-12-16T02:18:00.000Z');
    store.db.prepare(
      "INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, updated_at) VALUES (?, 'group', ?, 'S-1', 'Goal digest', 'active', ?)",
    ).run('dig_1', 'conv_g1', '2026-12-16T02:20:00.000Z');
    const digestAfterWeek = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-23T02:20:00.000Z']);
    assert.equal(digestAfterWeek.exitCode, 0);

    // 3 completed affairs trigger after MIN_REVIEW_INTERVAL_MS (3 days) elapsed
    for (let i = 1; i <= 3; i += 1) {
      store.db.prepare(
        "INSERT INTO group_blackboard_affairs (id, conversation_id, affair_key, status, title, updated_at, created_at) VALUES (?, ?, ?, 'done', ?, ?, ?)",
      ).run(`aff_${i}`, 'conv_g1', `A-${i}`, `Affair ${i}`, '2026-12-16T02:25:00.000Z', '2026-12-16T02:20:00.000Z');
    }
    const affairsBefore3d = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-18T02:20:00.000Z']);
    assert.equal(affairsBefore3d.exitCode, 0);
    const affairsAfter3d = runCheckCli(['--mode', 'group', '--id', 'conv_g1', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-19T02:20:00.000Z']);
    assert.equal(affairsAfter3d.exitCode, 2);
    const affairsPayload = JSON.parse(affairsAfter3d.stdout.trim()) as { newDoneAffairs: number; newHumanMessages: number };
    assert.equal(affairsPayload.newDoneAffairs, 3);
    assert.equal(affairsPayload.newHumanMessages, 0);
  });

  it('(b) scripts/memory-curation-check.mjs mode=partner counts targeted group messages + DM messages and skips trashed conversations', () => {
    const { stateDir, dbPath } = createTempSandbox('mbot-t179-partner-cli-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());

    const now = '2026-12-16T01:00:00.000Z';
    seedGroupAndMessages(store, 'conv_grp', 'alpha', 5, now); // 5 unrelated whole-group msgs (must be ignored)
    for (let i = 0; i < 12; i += 1) {
      store.appendMessage({
        streamSeq: 20 + i,
        conversationId: 'conv_grp',
        senderKind: 'user',
        senderId: 'user',
        content: `@alpha targeted group msg #${i + 1}`,
        createdAt: `2026-12-16T01:02:${String(i).padStart(2, '0')}.000Z`,
      });
    }
    store.createConversation({
      id: 'conv_dm',
      kind: 'dm',
      title: 'DM Alpha',
      replyMode: 'all',
      cwd: process.cwd(),
      keepAlive: true,
      members: [{ conversationId: 'conv_dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    for (let i = 0; i < 13; i += 1) {
      store.appendMessage({
        streamSeq: i + 1,
        conversationId: 'conv_dm',
        senderKind: 'user',
        senderId: 'user',
        content: `DM ${i + 1}`,
        createdAt: `2026-12-16T01:05:${String(i).padStart(2, '0')}.000Z`,
      });
    }
    store.createConversation({
      id: 'conv_trashed',
      kind: 'dm',
      title: 'Trashed DM',
      replyMode: 'all',
      cwd: process.cwd(),
      keepAlive: true,
      members: [{ conversationId: 'conv_trashed', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      trashedAt: '2026-12-16T01:10:00.000Z',
      createdAt: now,
      updatedAt: now,
    });
    store.appendMessage({ streamSeq: 1, conversationId: 'conv_trashed', senderKind: 'user', senderId: 'user', content: 'Ignored', createdAt: '2026-12-16T01:11:00.000Z' });

    const res = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir]);
    assert.equal(res.exitCode, 2);
    const parsed = JSON.parse(res.stdout.trim()) as {
      shouldCurate: boolean;
      newHumanMessages: number;
      dmHumanMessages: number;
      groupHumanMessages: number;
      conversationCount: number;
    };
    assert.equal(parsed.shouldCurate, true);
    assert.equal(parsed.dmHumanMessages, 13);
    assert.equal(parsed.groupHumanMessages, 12);
    assert.equal(parsed.newHumanMessages, 25);
    assert.equal(parsed.conversationCount, 2);
  });

  it('(b2) skips silent partners who never spoke in a group and anchors first-run baseline to routine created_at', () => {
    const { stateDir, dbPath } = createTempSandbox('mbot-t179-cindy-parity-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());
    const oldIso = '2026-12-10T01:00:00.000Z';
    seedGroupAndMessages(store, 'conv_old', 'alpha', 25, oldIso);
    store.upsertPartner({
      partnerId: 'lurker', name: 'Lurker', description: 'Silent', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'ep', updatedAt: oldIso,
    });

    store.db.prepare(
      "INSERT INTO conversation_members (conversation_id, partner_id, harness, role, position, last_seen_seq) VALUES ('conv_old', 'lurker', 'agy', 'specialist', 1, 0)",
    ).run();
    const lurkerRes = runCheckCli(['--mode', 'partner', '--id', 'lurker', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']);
    assert.equal(lurkerRes.exitCode, 0);

    store.createRoutine({
      id: buildGroupMemoryRoutineId('conv_old'), name: 'Old · 每日整理群记忆', partnerId: 'alpha', harness: 'agy',
      conversationId: 'conv_old', threadId: null, prompt: 'curate', scheduleKind: 'cron', cronExpr: GROUP_CURATION_CRON,
      enabled: true, persistentSession: false, silentWhenIdle: true,
      createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:00:00.000Z',
    });
    const oldGroupRes = runCheckCli(['--mode', 'group', '--id', 'conv_old', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']);
    assert.equal(oldGroupRes.exitCode, 0);
  });

  it('(b3) includes API/MCP tasks and non-sourceSynced continuations in source-sessions while filtering routine DMs & sourceSynced=true mirrors', () => {
    const { stateDir, dbPath } = createTempSandbox('mbot-t179-src-cont-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());
    const now = '2026-12-16T01:00:00.000Z';
    seedGroupAndMessages(store, 'conv_g_parent', 'alpha', 0, now);
    // 1) Routine DM with 25 messages -> MUST be excluded (exit 0)
    store.createConversation({
      id: 'conv_rtn_dm', kind: 'dm', title: 'Routine Run', replyMode: 'all', cwd: process.cwd(), keepAlive: true,
      members: [{ conversationId: 'conv_rtn_dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta: { origin: 'routine', initiatorId: 'rtn_1' }, createdAt: now, updatedAt: now,
    });
    // 2) Child source-session DM linked to conv_g_parent with ONLY sourceSynced=true mirrors -> MUST NOT count (exit 0)
    store.createConversation({
      id: 'conv_src_child', kind: 'dm', title: 'Alpha Source', replyMode: 'all', cwd: process.cwd(), keepAlive: true,
      members: [{ conversationId: 'conv_src_child', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta: { hiddenInSidebar: true, sourceGroupId: 'conv_g_parent', sourcePartnerId: 'alpha' }, createdAt: now, updatedAt: now,
    });
    for (let i = 0; i < 25; i += 1) {
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_rtn_dm', senderKind: 'user', senderId: 'user', content: `Rtn ${i}`, createdAt: '2026-12-16T01:05:00.000Z' });
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_src_child', senderKind: 'user', senderId: 'user', content: `Mirror ${i}`, meta: { sourceSynced: true }, createdAt: '2026-12-16T01:05:00.000Z' });
      store.appendMessage({ streamSeq: i + 26, conversationId: 'conv_src_child', senderKind: 'partner', senderId: 'alpha', content: `MirrorRep ${i}`, meta: { sourceSynced: true }, createdAt: '2026-12-16T01:06:00.000Z' });
    }
    assert.equal(runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']).exitCode, 0);
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'conv_g_parent', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']).exitCode, 0);

    // 3) Legacy 1+6 partner replies in conv_src_child stays idle (removed in v2.0.0); 25 real continuations trigger BOTH parent group & partner
    store.appendMessage({ streamSeq: 60, conversationId: 'conv_src_child', senderKind: 'user', senderId: 'user', content: 'Continue in source session', createdAt: '2026-12-16T02:00:00.000Z' });
    store.appendMessage({ streamSeq: 61, conversationId: 'conv_src_child', senderKind: 'user', senderId: 'user', content: 'Second follow-up', meta: { callerKind: 'mcp', callerId: 'gemini-architect' }, createdAt: '2026-12-16T02:01:00.000Z' });
    for (let i = 0; i < 6; i += 1) {
      store.appendMessage({ streamSeq: 62 + i, conversationId: 'conv_src_child', senderKind: 'partner', senderId: 'alpha', content: `Direct reply ${i}`, createdAt: '2026-12-16T02:02:00.000Z' });
    }
    assert.equal(runCheckCli(['--mode', 'group', '--id', 'conv_g_parent', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']).exitCode, 0);
    assert.equal(runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']).exitCode, 0);

    for (let i = 0; i < 23; i += 1) {
      store.appendMessage({ streamSeq: 70 + i, conversationId: 'conv_src_child', senderKind: 'user', senderId: 'user', content: `Continuation ${i}`, meta: { callerKind: 'mcp', callerId: 'gemini-architect' }, createdAt: '2026-12-16T02:05:00.000Z' });
    }
    const grpRes = runCheckCli(['--mode', 'group', '--id', 'conv_g_parent', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']);
    assert.equal(grpRes.exitCode, 2);
    const grpPayload = JSON.parse(grpRes.stdout.trim()) as { newHumanMessages: number; sourceSessionIds?: string[] };
    assert.equal(grpPayload.newHumanMessages, 25);
    assert.deepEqual(grpPayload.sourceSessionIds, ['conv_src_child']);

    const partnerRes = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir, '--now', '2026-12-16T03:30:00.000Z']);
    assert.equal(partnerRes.exitCode, 2);
    const partnerPayload = JSON.parse(partnerRes.stdout.trim()) as { newHumanMessages: number };
    assert.equal(partnerPayload.newHumanMessages, 25);
  });

  it('(c) Scheme-A seeder auto-provisions group & non-guideOnly partner routines and respects non-resurrection ledger', async () => {
    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t179-seed-');
    writePartnerFixture(partnersRootDir, 'alpha', { name: 'Alpha' });
    writePartnerFixture(partnersRootDir, 'guide-helper', { name: 'Guide Helper', guideOnly: true });

    const adapter = createScriptedAdapter(() => 'NO_REPLY');
    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const initialSeed = service.seedMemoryCurationRoutines();
    // default + alpha (guide-helper is skipped)
    assert.equal(initialSeed.partnersSeeded, 2);
    assert.equal(initialSeed.groupsSeeded, 0);

    assert.equal(isMemoryCurationRoutineId(buildPartnerMemoryRoutineId('alpha')), true);
    assert.equal(isMemoryCurationRoutineId(buildGroupMemoryRoutineId('conv_1')), true);
    assert.equal(isMemoryCurationRoutineId('rtn_other'), false);

    const alphaRoutine = service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('alpha'));
    assert.ok(alphaRoutine);
    assert.equal(alphaRoutine.name, 'Alpha · 每日整理记忆');
    assert.equal(alphaRoutine.cronExpr, PARTNER_CURATION_CRON);
    assert.equal(alphaRoutine.runMode, 'fresh');
    assert.equal(alphaRoutine.conversationId, '');
    assert.equal(alphaRoutine.silentWhenIdle, true);
    assert.equal(alphaRoutine.executionMode, 'script');
    assert.equal(alphaRoutine.scriptConfig?.escalateOnNonZero, true);
    assert.equal(alphaRoutine.scriptConfig?.timeoutMs, 30_000);
    assert.match(alphaRoutine.scriptConfig?.command ?? '', /--mode partner --id "alpha"/);

    assert.equal(service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('guide-helper')), undefined);

    // Creating a new partner via service auto-provisions partner routine; guideOnly skips
    await service.createPartner({
      id: 'beta',
      name: 'Beta',
      description: 'Beta partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: { servers: {} },
      soulMarkdown: 'Help cleanly.\n',
    } as never);
    assert.ok(service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('beta')));

    await service.createPartner({
      id: 'guide-two',
      name: 'Guide Two',
      description: 'Guide',
      modelTier: 'flash',
      guideOnly: true,
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: { servers: {} },
      soulMarkdown: 'Guide.\n',
    } as never);
    assert.equal(service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('guide-two')), undefined);

    // Creating a group auto-provisions group routine; DM & hidden groups are skipped
    const groupConv = await service.createConversation({
      id: 'conv_team',
      kind: 'group',
      title: 'Team Hub',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }, { partnerId: 'beta', role: 'specialist' }],
    });
    const groupRoutine = service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId(groupConv.id));
    assert.ok(groupRoutine);
    assert.equal(groupRoutine.name, 'Team Hub · 每日整理群记忆');
    assert.equal(groupRoutine.partnerId, 'memory-curator');
    assert.equal(groupRoutine.cronExpr, GROUP_CURATION_CRON);
    assert.equal(groupRoutine.runMode, 'fresh');
    assert.equal(groupRoutine.executionMode, 'script');
    assert.match(groupRoutine.scriptConfig?.command ?? '', /--mode group --id "conv_team"/);

    await service.createConversation({ id: 'conv_dm_skip', kind: 'dm', title: 'DM Skip', cwd: root, members: [{ partnerId: 'alpha' }] });
    assert.equal(service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId('conv_dm_skip')), undefined);

    await service.createConversation({
      id: 'conv_hidden_skip',
      kind: 'group',
      title: 'Hidden Skip',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
      meta: { hidden: true },
    });
    assert.equal(service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId('conv_hidden_skip')), undefined);

    // User deletes a memory curation routine -> ledger records deletion and prevents resurrection
    assert.equal(service.deleteRoutine(groupRoutine.id), true);
    const ledgerPath = path.join(stateDir, MEMORY_CURATION_LEDGER_FILENAME);
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as SeededMemoryRoutinesLedger;
    assert.ok(ledger.routines[groupRoutine.id]?.deletedByUserAt);

    const repeatSeed = service.seedMemoryCurationRoutines();
    assert.equal(repeatSeed.groupsSeeded, 0);
    assert.equal(repeatSeed.partnersSeeded, 0);
    assert.equal(service.listRoutines().find((r) => r.id === groupRoutine.id), undefined);
  });

  it('(d) cascade cleanup removes routines, ledger entries, MEMORY.md files, and partner_memories rows on permanent delete', async () => {
    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t179-cascade-');
    writePartnerFixture(partnersRootDir, 'alpha', { name: 'Alpha' });
    writePartnerFixture(partnersRootDir, 'beta', { name: 'Beta' });

    const adapter = createScriptedAdapter(() => 'NO_REPLY');
    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    service.seedMemoryCurationRoutines();

    const g1 = await service.createConversation({
      id: 'conv_del_1',
      kind: 'group',
      title: 'Delete Me',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }, { partnerId: 'beta', role: 'specialist' }],
    });
    const g2 = await service.createConversation({
      id: 'conv_keep_2',
      kind: 'group',
      title: 'Keep Me',
      cwd: root,
      members: [{ partnerId: 'beta', role: 'lead' }],
    });

    // Materialize memory mirror files & partner_memories rows (with scope_kind & scope_id)
    const g1Memory = path.join(stateDir, 'groups', g1.id, 'MEMORY.md');
    const g1AlphaMemory = path.join(stateDir, 'groups', g1.id, 'partners', 'alpha', 'MEMORY.md');
    const g2BetaMemory = path.join(stateDir, 'groups', g2.id, 'partners', 'beta', 'MEMORY.md');
    const betaDmMemory = path.join(stateDir, 'partners', 'beta', 'MEMORY.md');
    for (const filePath of [g1Memory, g1AlphaMemory, g2BetaMemory, betaDmMemory]) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '# Memory\n');
    }

    service.store.db.exec(`
      CREATE TABLE IF NOT EXISTS partner_memories (
        id TEXT PRIMARY KEY,
        partner_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL DEFAULT '*',
        category TEXT NOT NULL DEFAULT 'fact',
        key_slug TEXT NOT NULL DEFAULT 'k',
        content TEXT NOT NULL,
        scope_kind TEXT NOT NULL DEFAULT 'dm',
        scope_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '2026-12-16T00:00:00.000Z',
        updated_at TEXT NOT NULL DEFAULT '2026-12-16T00:00:00.000Z'
      );
    `);
    const insertMemSql = `
      INSERT INTO partner_memories (id, partner_id, workspace_root, category, key_slug, content, scope_kind, scope_id, created_at, updated_at)
      VALUES (?, ?, '*', 'fact', ?, ?, ?, ?, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
    `;
    service.store.db.prepare(insertMemSql).run('m1', 'alpha', 'k1', 'g1 alpha', 'group_private', g1.id);
    service.store.db.prepare(insertMemSql).run('m2', 'alpha', 'k2', 'alpha dm', 'dm', '*');
    service.store.db.prepare(insertMemSql).run('m3', 'beta', 'k3', 'g2 beta', 'group_private', g2.id);
    service.store.db.prepare(insertMemSql).run('m4', 'beta', 'k4', 'beta dm', 'dm', '*');

    // Soft-delete g1 to trash -> routine & files remain intact
    const softDel = await service.deleteConversation(g1.id);
    assert.equal(softDel.mode, 'trashed');
    assert.ok(service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId(g1.id)));
    assert.equal(fs.existsSync(g1Memory), true);

    // Permanent delete via emptyConversationTrash -> cascade cleans g1 routine, ledger, files, and group_private rows
    const purged = await service.emptyConversationTrash();
    assert.deepEqual(purged.purgedIds, [g1.id]);
    assert.equal(service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId(g1.id)), undefined);
    assert.equal(fs.existsSync(g1Memory), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'groups', g1.id, 'partners')), false);

    const ledgerAfterConvDel = JSON.parse(fs.readFileSync(path.join(stateDir, MEMORY_CURATION_LEDGER_FILENAME), 'utf8')) as SeededMemoryRoutinesLedger;
    assert.equal(ledgerAfterConvDel.routines[buildGroupMemoryRoutineId(g1.id)], undefined);

    const remainingRowsAfterConvDel = (service.store.db.prepare('SELECT id FROM partner_memories ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(remainingRowsAfterConvDel, ['m2', 'm3', 'm4']);

    // Permanent delete partner 'beta' -> cleans rtn_mem_partner_beta, files, and all beta rows
    const partnerDel = await service.deletePartner('beta');
    assert.equal(partnerDel.deleted, true);
    assert.equal(service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('beta')), undefined);
    assert.equal(fs.existsSync(betaDmMemory), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'groups', g2.id, 'partners', 'beta')), false);

    const ledgerAfterPartnerDel = JSON.parse(fs.readFileSync(path.join(stateDir, MEMORY_CURATION_LEDGER_FILENAME), 'utf8')) as SeededMemoryRoutinesLedger;
    assert.equal(ledgerAfterPartnerDel.routines[buildPartnerMemoryRoutineId('beta')], undefined);

    const remainingRowsAfterPartnerDel = (service.store.db.prepare('SELECT id FROM partner_memories ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(remainingRowsAfterPartnerDel, ['m2']);
  });

  it('(e) script routine trigger executes zero-token when idle and escalates with JSON alert when threshold reached, plus daemon startup seeding', async () => {
    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t179-e2e-');
    writePartnerFixture(partnersRootDir, 'alpha', { name: 'Alpha' });

    const seenPrompts: string[] = [];
    const adapter = createScriptedAdapter((prompt) => {
      seenPrompts.push(prompt);
      return 'Curated group memory.';
    });
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
      webUiDistDir: false,
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));

    await daemon.start();
    const { service } = daemon;

    // Startup seeded partner routine for alpha (and default)
    assert.ok(service.listRoutines().find((r) => r.id === buildPartnerMemoryRoutineId('alpha')));

    const group = await service.createConversation({
      id: 'conv_e2e_grp',
      kind: 'group',
      title: 'E2E Group',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    const groupRoutineId = buildGroupMemoryRoutineId(group.id);

    // Idle trigger (< 25 messages): script_ok, ZERO LLM prompts dispatched
    const idleRun = await service.triggerRoutineNow(groupRoutineId);
    assert.equal(idleRun.routine.lastStatus, 'script_ok');
    assert.equal(idleRun.suppressedIdle, true);
    assert.equal(seenPrompts.length, 0);

    // Insert 25 human messages -> script exits 2 -> escalates to fresh LLM turn with <routine_script_alert>
    for (let i = 0; i < 25; i += 1) {
      service.store.appendMessage({
        streamSeq: i + 1,
        conversationId: group.id,
        senderKind: 'user',
        senderId: 'user',
        content: `Msg ${i + 1}`,
        createdAt: new Date(Date.now() + (i + 1) * 1000).toISOString(),
      });
    }
    const escalatedRun = await service.triggerRoutineNow(groupRoutineId);
    const review = service.store.getConversation(escalatedRun.routine.autoConversationId!);
    assert.equal(review?.kind, 'dm');
    assert.equal(review?.meta?.ephemeral, true);
    assert.deepEqual(review?.meta?.curationScope, { mode: 'group', targetId: group.id });
    assert.deepEqual(review?.members.map(member => member.partnerId), ['memory-curator']);
    assert.deepEqual(service.store.getConversation(group.id)?.members.map(member => member.partnerId), ['alpha']);
    assert.equal(escalatedRun.routine.lastStatus, 'script_escalated');
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0], /<routine_script_alert/);
    assert.match(seenPrompts[0], /"shouldCurate":true/);
    assert.match(seenPrompts[0], /"newHumanMessages":25/);

    // Verify MemoryCurationSeeder fallback without scheduler also creates valid routines
    const standalone = createTempSandbox('mbot-t179-standalone-');
    const standaloneStore = new DaemonSqliteStore(standalone.dbPath);
    cleanups.push(() => standaloneStore.close());
    standaloneStore.upsertPartner({
      partnerId: 'solo',
      name: 'Solo',
      description: 'Solo',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'epoch-solo',
      updatedAt: new Date().toISOString(),
    });
    const standaloneSeeder = new MemoryCurationSeeder({
      store: standaloneStore,
      stateDir: standalone.stateDir,
      workspaceRoot: standalone.root,
      dbPath: standalone.dbPath,
    });
    const seeded = standaloneSeeder.seedMissingRoutines();
    assert.equal(seeded.partnersSeeded, 1);
    assert.ok(standaloneStore.getRoutine(buildPartnerMemoryRoutineId('solo')));
  });
});
