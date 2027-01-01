/**
 * Purpose: Comprehensive unit tests for Shard 12 v2.0.0 memory curation core behavior.
 * Context: Verifies 5th tool curation_read_active_memory, memory-deduplicated pagination + 8KB floor, distilled-first evidence selection, partner group isolation, 120-item/80KB micro-batching + composite cursor, and 12KB shrink-safe hard budget gate.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/shard12-memory-curation-core.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { CurationAdvanceWatermarkResult, CurationReadActiveMemoryResult, CurationReadDeltaResult } from '@multiagent/agent-bridge';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import {
  computeGroupBudgetSummary,
  isCuratedGroupDigestKey,
  simulateGroupDigestPatches,
} from '../src/blackboard/memory-curation-budget.ts';
import { MAX_EVIDENCE_ITEM_CHARS } from '../src/blackboard/memory-curation-pagination.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { bindCuration } from '../src/orchestrator/runtime-curation-binding.ts';
import { MemoryCurationSeeder } from '../src/scheduler/memory-curation-seeder.ts';

const CURATOR = 'memory-curator';
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setupFixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-shard12-'));
  const store = new DaemonSqliteStore(path.join(stateDir, 'test.sqlite'));
  cleanups.push(() => {
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const { db } = store;
  const board = new GroupBlackboardStore(db, { mbotDir: stateDir });
  const affairs = new GroupAffairsStore(db);
  const now = '2025-01-01T00:00:00.000Z';
  for (const partnerId of [CURATOR, 'alice', 'bob']) {
    store.upsertPartner({
      partnerId,
      name: partnerId,
      description: 'fixture',
      defaultHarness: 'agy',
      modelTier: 'inherit',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'fixture',
      updatedAt: now,
    });
  }
  const addConv = (
    id: string,
    kind: 'group' | 'dm',
    partnerIds: readonly string[],
    meta: Record<string, unknown> = {},
  ) => {
    store.createConversation({
      id,
      kind,
      title: id,
      cwd: stateDir,
      meta,
      replyMode: 'all',
      keepAlive: false,
      createdAt: now,
      updatedAt: now,
      members: partnerIds.map((partnerId, idx) => ({
        conversationId: id,
        partnerId,
        harness: 'agy',
        role: idx === 0 ? 'lead' : 'specialist',
        position: idx,
        lastSeenSeq: 0,
      })),
    });
  };
  addConv('group1', 'group', ['alice', 'bob']);
  const seeder = new MemoryCurationSeeder({ store, stateDir, workspaceRoot: stateDir });
  seeder.seedAll();
  db.exec("BEGIN; UPDATE routines SET created_at='2025-01-01T00:00:00.000Z'; COMMIT");

  const bindRun = (convId: string, initiatorId: string) => {
    addConv(convId, 'dm', [CURATOR], { origin: 'routine', initiatorId, ephemeral: true });
    return bindCuration(board, { partnerId: CURATOR, conversationId: convId })!;
  };

  return { store, db, board, affairs, stateDir, addConv, bindRun };
}

describe('Shard 12 v2.0.0: memory curation core', () => {
  it('deduplicates memories on offset > 0, guarantees 8 KB evidence floor on offset === 0, and exposes curation_read_active_memory', async () => {
    const { store, board, bindRun } = setupFixture();
    // Preload ~9,600 B of active S-* digests (8 * 1,200 B)
    for (let i = 1; i <= 8; i += 1) {
      board.applyDigestPatches('group1', [
        { op: 'ADD', scopeType: 'group', keyId: `S-${i}`, content: `D${i}-${'Z'.repeat(1_195)}` },
      ]);
    }
    for (let i = 1; i <= 20; i += 1) {
      store.appendMessage({
        streamSeq: i,
        conversationId: 'group1',
        senderKind: 'user',
        senderId: 'user',
        content: `E${i}-${'B'.repeat(750)}`,
        createdAt: `2025-02-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      });
    }

    const api = bindRun('run_dedup', 'rtn_mem_group_group1');
    // Offset 0 with maxBytes=12_000 and ~9,600 B memories must still guarantee >= 8_000 B for evidence
    const p0 = (await api.curation_read_delta({ maxBytes: 12_000 })) as CurationReadDeltaResult;
    assert.ok(Array.isArray(p0.memories));
    assert.equal(p0.budget.activeCount, 8);
    assert.equal(p0.budget.overSoftLimit, true);
    assert.equal(p0.budget.overHardLimit, false);
    assert.ok(p0.evidence.length >= 8, `Expected >= 8 items under 8 KB floor, got ${p0.evidence.length}`);
    assert.equal(p0.hasMore, true);

    // Subsequent page omits memories by default
    const p1 = (await api.curation_read_delta({ maxBytes: 12_000 })) as CurationReadDeltaResult;
    assert.equal(p1.memories, undefined);
    assert.equal('memories' in p1, false);
    assert.ok(p1.evidence.length >= 10);

    // Explicit includeMemories: true at offset > 0 attaches memories
    const p1WithMem = (await api.curation_read_delta({
      offset: p1.offset,
      maxBytes: 12_000,
      includeMemories: true,
    })) as CurationReadDeltaResult;
    assert.ok(Array.isArray(p1WithMem.memories));

    // Patch and verify via 5th tool curation_read_active_memory
    await api.curation_patch_group_digests({
      patches: [{ op: 'REVOKE', scopeType: 'group', targetKeyId: 'S-8' }],
    });
    const active = (await api.curation_read_active_memory()) as CurationReadActiveMemoryResult;
    assert.deepEqual(active.scope, { mode: 'group', targetId: 'group1' });
    assert.equal(active.budget.activeCount, 7);
    assert.equal((active.memories as unknown[]).length, 7);

    // Explicit includeMemories: false at offset 0 omits memories
    const rereadZeroNoMem = (await api.curation_read_delta({
      offset: 0,
      limit: 2,
      includeMemories: false,
    })) as CurationReadDeltaResult;
    assert.equal(rereadZeroNoMem.memories, undefined);
    assert.equal('memories' in rereadZeroNoMem, false);
  });

  it('enforces distilled-first evidence selection in group mode and drops digests & excluded origins', async () => {
    const { store, db, board, affairs, addConv, bindRun } = setupFixture();
    // Hidden/ephemeral/sourceSession/trashed/routine conversations must be excluded
    addConv('hidden_child', 'dm', ['alice'], { sourceGroupId: 'group1', hidden: true });
    addConv('ephem_child', 'dm', ['alice'], { sourceGroupId: 'group1', ephemeral: true });
    addConv('src_sess', 'dm', ['alice'], { sourceGroupId: 'group1', sourceSession: true });
    addConv('routine_child', 'dm', ['alice'], { sourceGroupId: 'group1', origin: 'routine' });
    addConv('trashed_child', 'dm', ['alice'], { sourceGroupId: 'group1' });
    db.prepare('UPDATE conversations SET trashed_at = ? WHERE id = ?').run('2025-02-01T00:00:00.000Z', 'trashed_child');

    // Add linked child with distill_mode='off' (partner raw messages kept!)
    addConv('fallback_off', 'dm', ['alice'], { sourceGroupId: 'group1' });
    board.setConversationDistillMode('fallback_off', 'off');
    board.appendEntry({
      conversationId: 'fallback_off',
      actorId: 'partner:alice',
      summary: 'entry-in-distill-off',
      createdAt: '2025-02-01T00:00:01.000Z',
    });
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'fallback_off',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'partner-raw-kept-distill-off',
      createdAt: '2025-02-01T00:00:02.000Z',
    });

    // group1 has entries, so partner raw messages in group1 MUST be dropped
    board.appendEntry({
      conversationId: 'group1',
      actorId: 'partner:alice',
      summary: 'distilled-entry-group1',
      createdAt: '2025-02-01T00:00:03.000Z',
    });
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'group1',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'partner-raw-should-be-dropped',
      createdAt: '2025-02-01T00:00:04.000Z',
    });
    // Human message with long fenced code block -> trimMessageForDistiller collapses it!
    store.appendMessage({
      streamSeq: 2,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: `Decision: use JWT\n\`\`\`ts\n${'const x = 1;\n'.repeat(120)}\`\`\`\nEnd rule.`,
      createdAt: '2025-02-01T00:00:05.000Z',
    });
    // Companion/routine callerKind & sourceSynced messages dropped
    store.appendMessage({
      streamSeq: 3,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'dropped-callerKind',
      meta: { callerKind: 'companion' },
      createdAt: '2025-02-01T00:00:06.000Z',
    });
    store.appendMessage({
      streamSeq: 4,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'dropped-sourceSynced',
      meta: { sourceSynced: true },
      createdAt: '2025-02-01T00:00:07.000Z',
    });
    // Excluded conversations messages
    for (const badConv of ['hidden_child', 'ephem_child', 'src_sess', 'routine_child', 'trashed_child']) {
      store.appendMessage({
        streamSeq: 1,
        conversationId: badConv,
        senderKind: 'user',
        senderId: 'user',
        content: `dropped-${badConv}`,
        createdAt: '2025-02-01T00:00:08.000Z',
      });
    }
    // Digests MUST be dropped; done affairs MUST be kept
    board.applyDigestPatches('group1', [{ op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'digest-dropped' }]);
    affairs.applyAffairPatches('group1', [
      { action: 'ADD', affairKey: 'A-1', title: 'Ship v2', status: 'done', outcome: 'Done cleanly' },
      { action: 'ADD', affairKey: 'A-2', title: 'WIP task', status: 'in_progress' },
    ]);

    const api = bindRun('run_group_ev', 'rtn_mem_group_group1');
    const page = (await api.curation_read_delta({ limit: 50 })) as CurationReadDeltaResult;
    const kindsAndContents = page.evidence.map((e) => [e.kind, e.content]);

    assert.equal(page.evidence.some((e) => String(e.content).includes('partner-raw-should-be-dropped')), false);
    assert.equal(page.evidence.some((e) => String(e.content).includes('digest-dropped')), false);
    assert.equal(page.evidence.some((e) => String(e.content).includes('dropped-')), false);
    assert.equal(page.evidence.some((e) => String(e.content).includes('WIP task')), false);

    assert.ok(kindsAndContents.some(([k, c]) => k === 'entry' && c === 'distilled-entry-group1'));
    assert.ok(kindsAndContents.some(([k, c]) => k === 'entry' && c === 'entry-in-distill-off'));
    assert.ok(kindsAndContents.some(([k, c]) => k === 'message' && c === 'partner-raw-kept-distill-off'));
    assert.ok(kindsAndContents.some(([k, c]) => k === 'done' && c === 'Ship v2'));

    const humanRow = page.evidence.find((e) => e.kind === 'message' && String(e.content).includes('Decision: use JWT'));
    assert.ok(humanRow);
    assert.match(String(humanRow.content), /\[code\/log omitted:/);
    assert.ok(String(humanRow.content).length <= MAX_EVIDENCE_ITEM_CHARS);
  });

  it('isolates partner evidence in DM and group rooms to own entries and directly targeted human messages', async () => {
    const { store, board, affairs, addConv, bindRun } = setupFixture();
    // DM with entries (self-reply dropped) and DM without entries (self-reply kept)
    addConv('dm_with_entries', 'dm', ['alice']);
    board.appendEntry({
      conversationId: 'dm_with_entries',
      actorId: 'partner:alice',
      summary: 'dm-entry-1',
      createdAt: '2025-02-01T00:00:01.000Z',
    });
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'dm_with_entries',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'dm-self-reply-dropped-when-entries-exist',
      createdAt: '2025-02-01T00:00:02.000Z',
    });

    addConv('dm_no_entries', 'dm', ['alice']);
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'dm_no_entries',
      senderKind: 'user',
      senderId: 'user',
      content: 'dm-human-msg',
      createdAt: '2025-02-01T00:00:03.000Z',
    });
    store.appendMessage({
      streamSeq: 2,
      conversationId: 'dm_no_entries',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'dm-self-reply-fallback-kept',
      createdAt: '2025-02-01T00:00:04.000Z',
    });

    // Group room: alice + bob (both prefixed partner:alice and bare alice actor_id)
    board.appendEntry({
      conversationId: 'group1',
      actorId: 'partner:alice',
      summary: 'alice-group-entry',
      createdAt: '2025-02-01T00:00:05.000Z',
    });
    board.appendEntry({
      conversationId: 'group1',
      actorId: 'alice',
      summary: 'alice-bare-actor-entry',
      createdAt: '2025-02-01T00:00:05.500Z',
    });
    board.appendEntry({
      conversationId: 'group1',
      actorId: 'bob',
      summary: 'bob-bare-actor-excluded',
      createdAt: '2025-02-01T00:00:05.800Z',
    });
    board.appendEntry({
      conversationId: 'group1',
      actorId: 'partner:bob',
      summary: 'bob-group-entry-excluded',
      createdAt: '2025-02-01T00:00:06.000Z',
    });
    // Group with distill_mode='off': fallback keeps alice's own reply
    addConv('group_distill_off', 'group', ['alice', 'bob'], { distillMode: 'off' });
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'group_distill_off',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'alice-distill-off-group-fallback-kept',
      createdAt: '2025-02-01T00:00:06.500Z',
    });
    const aliceReply = store.appendMessage({
      streamSeq: 1,
      conversationId: 'group1',
      senderKind: 'partner',
      senderId: 'alice',
      content: 'alice-group-raw-excluded',
      createdAt: '2025-02-01T00:00:07.000Z',
    });
    store.appendMessage({
      streamSeq: 2,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'unrelated group dump without mention',
      createdAt: '2025-02-01T00:00:08.000Z',
    });
    store.appendMessage({
      streamSeq: 3,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'hey @alice-v2 and foo@alice this is not for alice',
      createdAt: '2025-02-01T00:00:09.000Z',
    });
    store.appendMessage({
      streamSeq: 4,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'Please check this @alice!',
      createdAt: '2025-02-01T00:00:10.000Z',
    });
    store.appendMessage({
      streamSeq: 5,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'Targeted via meta array',
      meta: { targetPartnerIds: ['alice'] },
      createdAt: '2025-02-01T00:00:11.000Z',
    });
    store.appendMessage({
      streamSeq: 6,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: 'Replying directly to alice message',
      meta: { reply_to_message_id: aliceReply.message.id },
      createdAt: '2025-02-01T00:00:12.000Z',
    });
    board.applyDigestPatches('group1', [{ op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'group-digest-excluded' }]);
    affairs.applyAffairPatches('group1', [{ action: 'ADD', affairKey: 'A-1', title: 'group-affair-excluded', status: 'done' }]);

    const api = bindRun('run_partner_ev', 'rtn_mem_partner_alice');
    const page = (await api.curation_read_delta({ limit: 50 })) as CurationReadDeltaResult;
    const contents = page.evidence.map((e) => String(e.content));

    assert.deepEqual(contents, [
      'dm-entry-1',
      'dm-human-msg',
      'dm-self-reply-fallback-kept',
      'alice-group-entry',
      'alice-bare-actor-entry',
      'alice-distill-off-group-fallback-kept',
      'Please check this @alice!',
      'Targeted via meta array',
      'Replying directly to alice message',
    ]);
  });

  it('slices bounded 120-item / 80KB micro-batches with composite (stamp, id) cursor and lossless backlog drain', async () => {
    const { store, stateDir, bindRun } = setupFixture();
    // 150 messages sharing identical timestamp to prove composite cursor (stamp, id) has 0 skips/dupes
    const sameStamp = '2025-03-01T00:00:00.000Z';
    for (let i = 1; i <= 150; i += 1) {
      store.appendMessage({
        streamSeq: i,
        conversationId: 'group1',
        senderKind: 'user',
        senderId: 'user',
        content: `item-${String(i).padStart(3, '0')}`,
        createdAt: sameStamp,
      });
    }

    // Run 1: expects 120 items, hasBacklog = true, remainingCount = 30
    const api1 = bindRun('run_batch_1', 'rtn_mem_group_group1');
    const seenIds = new Set<string>();
    let hasMore = true;
    let firstSnap = '';
    let lastId1 = '';
    while (hasMore) {
      const page = (await api1.curation_read_delta({ limit: 70 })) as CurationReadDeltaResult;
      assert.equal(page.total, 120);
      assert.equal(page.hasBacklog, true);
      assert.equal(page.remainingCount, 30);
      firstSnap = page.snapshotBound;
      lastId1 = page.lastEvidenceId;
      for (const row of page.evidence) seenIds.add(String(row.id));
      hasMore = page.hasMore;
    }
    assert.equal(seenIds.size, 120);
    assert.equal(firstSnap, sameStamp);
    const adv1 = (await api1.curation_advance_watermark({ snapshotBound: firstSnap })) as CurationAdvanceWatermarkResult;
    assert.deepEqual(adv1, {
      advanced: true,
      lastReviewedAt: sameStamp,
      lastReviewedId: lastId1,
      hasBacklog: true,
      remainingCount: 30,
    });
    const saved1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'memory-curation-state.json'), 'utf8'))['group:group1'];
    assert.equal(saved1.consecutiveErrors, 0);
    assert.equal(saved1.lastErrorAt, null);
    assert.equal(saved1.hasBacklog, true);
    assert.equal(saved1.remainingCount, 30);

    // Run 2: drains remaining 30 items with zero overlap
    const api2 = bindRun('run_batch_2', 'rtn_mem_group_group1');
    const page2 = (await api2.curation_read_delta({ limit: 100 })) as CurationReadDeltaResult;
    assert.equal(page2.total, 30);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.hasBacklog, false);
    assert.equal(page2.remainingCount, 0);
    for (const row of page2.evidence) {
      assert.equal(seenIds.has(String(row.id)), false, `Duplicate row ${row.id}`);
      seenIds.add(String(row.id));
    }
    assert.equal(seenIds.size, 150);
    const adv2 = (await api2.curation_advance_watermark()) as CurationAdvanceWatermarkResult;
    assert.equal(adv2.hasBacklog, false);
    assert.equal(adv2.remainingCount, 0);

    // Part B: 80 KB micro-batch byte cap with < 120 items (fresh fixture)
    const fxB = setupFixture();
    for (let i = 1; i <= 100; i += 1) {
      const mm = String(Math.floor(i / 60)).padStart(2, '0');
      const ss = String(i % 60).padStart(2, '0');
      fxB.store.appendMessage({
        streamSeq: i,
        conversationId: 'group1',
        senderKind: 'user',
        senderId: 'user',
        content: `B${i}-${'W'.repeat(1_050)}`,
        createdAt: `2025-03-02T00:${mm}:${ss}.000Z`,
      });
    }
    const api3 = fxB.bindRun('run_batch_bytes', 'rtn_mem_group_group1');
    const byteBatchPage = (await api3.curation_read_delta({ limit: 10 })) as CurationReadDeltaResult;
    assert.ok(byteBatchPage.total < 100, `Expected 80KB cap < 100 items, got ${byteBatchPage.total}`);
    assert.ok(byteBatchPage.total >= 60, `Expected >= 60 items in 80KB batch, got ${byteBatchPage.total}`);
    assert.equal(byteBatchPage.hasBacklog, true);
    assert.equal(byteBatchPage.remainingCount, 100 - byteBatchPage.total);
  });

  it('enforces 1500-char item limit, 6KB soft warning, and 12KB shrink-always-allowed hard budget gate', async () => {
    const { board, stateDir, bindRun } = setupFixture();
    const api = bindRun('run_hard_budget', 'rtn_mem_group_group1');

    // Reject single item > 1,500 chars
    await assert.rejects(
      () => api.curation_patch_group_digests({
        patches: [{ op: 'ADD', scopeType: 'group', keyId: 'S-big', content: 'X'.repeat(1_501) }],
      }),
      /Validation failed/,
    );

    // Soft budget warning (> 6,144 B, <= 12,288 B)
    const softRes = (await api.curation_patch_group_digests({
      patches: Array.from({ length: 7 }, (_, i) => ({
        op: 'ADD' as const,
        scopeType: 'group' as const,
        keyId: `S-${i + 1}`,
        content: `R${i + 1}-${'A'.repeat(1_000)}`,
      })),
    })) as { digests: unknown[]; budget: { activeBytes: number; overSoftLimit: boolean; overHardLimit: boolean }; warnings?: string[] };
    assert.equal(softRes.budget.overSoftLimit, true);
    assert.equal(softRes.budget.overHardLimit, false);
    assert.ok((softRes.warnings?.length ?? 0) > 0);

    // Adding enough to cross 12,288 B must throw [CURATION_BUDGET_EXCEEDED] and leave SQLite & MEMORY.md intact
    const memPath = path.join(stateDir, 'groups/group1/MEMORY.md');
    const beforeMd = fs.readFileSync(memPath, 'utf8');
    const beforeActive = board.listDigests({ scopeType: 'group', conversationId: 'group1', status: 'active' });
    await assert.rejects(
      () => api.curation_patch_group_digests({
        patches: Array.from({ length: 6 }, (_, i) => ({
          op: 'ADD' as const,
          scopeType: 'group' as const,
          keyId: `S-${i + 20}`,
          content: `O${i}-${'B'.repeat(1_000)}`,
        })),
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /\[CURATION_BUDGET_EXCEEDED\]/);
        assert.match(err.message, /beforeBytes=/);
        assert.match(err.message, /projectedBytes=/);
        assert.match(err.message, /hardLimitBytes=12288/);
        return true;
      },
    );
    assert.equal(fs.readFileSync(memPath, 'utf8'), beforeMd);
    assert.equal(board.listDigests({ scopeType: 'group', conversationId: 'group1', status: 'active' }).length, beforeActive.length);

    // Pre-seed oversized group (> 12,288 B): growing further must fail, shrinking (even if still > 12,288 B) must succeed!
    for (let i = 10; i <= 16; i += 1) {
      board.applyDigestPatches('group1', [
        { op: 'ADD', scopeType: 'group', keyId: `S-${i}`, content: `L${i}-${'C'.repeat(1_100)}` },
      ]);
    }
    const oversizedBefore = await api.curation_read_active_memory() as CurationReadActiveMemoryResult;
    assert.equal(oversizedBefore.budget.overHardLimit, true);

    await assert.rejects(
      () => api.curation_patch_group_digests({
        patches: [{ op: 'ADD', scopeType: 'group', keyId: 'S-grow', content: 'grow-further' }],
      }),
      /\[CURATION_BUDGET_EXCEEDED\]/,
    );

    const shrinkRes = (await api.curation_patch_group_digests({
      patches: [{ op: 'REVOKE', scopeType: 'group', targetKeyId: 'S-16' }],
    })) as { budget: { activeBytes: number; overHardLimit: boolean } };
    assert.ok(shrinkRes.budget.activeBytes < oversizedBefore.budget.activeBytes);
    assert.equal(shrinkRes.budget.overHardLimit, true);

    // Partner budget summary & 1,500-char limit check
    const partnerApi = bindRun('run_partner_budget', 'rtn_mem_partner_alice');
    await assert.rejects(
      () => partnerApi.curation_patch_partner_memories({
        ops: [{ op: 'UPSERT', tier: 'dm', keyId: 'long', content: 'P'.repeat(1_501) }],
      }),
      /Validation failed/,
    );
    const partnerOk = (await partnerApi.curation_patch_partner_memories({
      ops: [
        { op: 'UPSERT', tier: 'dm', keyId: 'k1', content: 'A'.repeat(1_400) },
        { op: 'UPSERT', tier: 'dm', keyId: 'k2', content: 'B'.repeat(1_400) },
        { op: 'UPSERT', tier: 'dm', keyId: 'k3', content: 'C'.repeat(400) },
      ],
    })) as { budget: { activeBytes: number; softLimitBytes: number; hardLimitBytes: number; overSoftLimit: boolean; overHardLimit: boolean }; warnings?: string[] };
    assert.equal(partnerOk.budget.softLimitBytes, 3_072);
    assert.equal(partnerOk.budget.hardLimitBytes, 0);
    assert.equal(partnerOk.budget.overSoftLimit, true);
    assert.equal(partnerOk.budget.overHardLimit, false);
    assert.ok((partnerOk.warnings?.length ?? 0) > 0);
  });

  it('counts only S-* digests in group budget & patch simulation even with >30KB of G-*/U-* digests while keeping G-*/U-*/S-* in MEMORY.md', async () => {
    const { db, board, stateDir, bindRun } = setupFixture();

    assert.equal(isCuratedGroupDigestKey('S-1'), true);
    assert.equal(isCuratedGroupDigestKey('G-1'), false);
    assert.equal(isCuratedGroupDigestKey('U-1'), false);
    assert.equal(isCuratedGroupDigestKey('W-1'), false);
    assert.equal(isCuratedGroupDigestKey(undefined), false);

    // Pre-seed >30 KB of G-* and U-* digests in group scope + 375 B of S-1
    const guPatches: Array<{ op: 'ADD'; scopeType: 'group'; keyId: string; content: string }> = [];
    for (let i = 1; i <= 12; i += 1) {
      guPatches.push({ op: 'ADD', scopeType: 'group', keyId: `G-${i}`, content: `G${i}-${'G'.repeat(1_397)}` });
      guPatches.push({ op: 'ADD', scopeType: 'group', keyId: `U-${i}`, content: `U${i}-${'U'.repeat(1_397)}` });
    }
    const s1Content = 'S'.repeat(375);
    guPatches.push({ op: 'ADD', scopeType: 'group', keyId: 'S-1', content: s1Content });
    board.applyDigestPatches('group1', guPatches);

    const activeAll = board.listDigests({ scopeType: 'group', conversationId: 'group1', status: 'active' });
    assert.equal(activeAll.length, 25);

    const directSummary = computeGroupBudgetSummary(activeAll);
    assert.equal(directSummary.activeCount, 1);
    assert.equal(directSummary.activeBytes, 375);
    assert.equal(directSummary.overSoftLimit, false);
    assert.equal(directSummary.overHardLimit, false);

    const projected = simulateGroupDigestPatches(db, 'group1', activeAll, [
      { op: 'ADD', scopeType: 'group', content: 'A'.repeat(200) },
    ]);
    assert.equal(projected, 575);

    const api = bindRun('run_s_only_budget', 'rtn_mem_group_group1');
    const activeMem = (await api.curation_read_active_memory()) as CurationReadActiveMemoryResult;
    assert.equal(activeMem.budget.activeCount, 1);
    assert.equal(activeMem.budget.activeBytes, 375);
    assert.equal((activeMem.memories as unknown[]).length, 25);

    const patchRes = (await api.curation_patch_group_digests({
      patches: [{ op: 'ADD', scopeType: 'group', keyId: 'S-2', content: 'New durable S-2 rule' }],
    })) as { digests: Array<{ keyId: string }>; budget: { activeCount: number; activeBytes: number; overHardLimit: boolean } };
    assert.equal(patchRes.budget.activeCount, 2);
    assert.equal(patchRes.budget.activeBytes, 375 + Buffer.byteLength('New durable S-2 rule', 'utf8'));
    assert.equal(patchRes.budget.overHardLimit, false);
    assert.equal(patchRes.digests.length, 26);

    const memMd = fs.readFileSync(path.join(stateDir, 'groups/group1/MEMORY.md'), 'utf8');
    assert.match(memMd, /\*\*G-1\*\*:/);
    assert.match(memMd, /\*\*U-1\*\*:/);
    assert.match(memMd, /\*\*S-1\*\*:/);
    assert.match(memMd, /\*\*S-2\*\*:/);
  });
});
