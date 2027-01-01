/**
 * Purpose: Unit tests for A-176 memory-curator group digest validation & non-destructive byte-budgeted delta pagination.
 * Context: Verifies patchGroupDigests Zod tolerances/rejections, non-destructive offset/cursor pagination, forward-skip guard, byte-budgeting, single-item truncation, and watermark gate.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/a176-memory-curation-pagination-and-patches.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { MAX_EVIDENCE_ITEM_CHARS } from '../src/blackboard/memory-curation-pagination.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { bindCuration } from '../src/orchestrator/runtime-curation-binding.ts';
import { MemoryCurationSeeder } from '../src/scheduler/memory-curation-seeder.ts';

const CURATOR = 'memory-curator';
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

interface DeltaPage {
  evidence: Array<{ id: string; content: string; kind: string }>;
  memories?: Array<{ keyId: string; content: string; status: string }>;
  budget: {
    activeCount: number;
    activeBytes: number;
    softLimitBytes: number;
    hardLimitBytes: number;
    overSoftLimit: boolean;
    overHardLimit: boolean;
  };
  snapshotBound: string;
  lastEvidenceId: string;
  offset: number;
  nextOffset: number;
  total: number;
  hasMore: boolean;
  hasBacklog: boolean;
  remainingCount: number;
  truncatedCount: number;
}

function setupFixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a176-'));
  const store = new DaemonSqliteStore(path.join(stateDir, 'test.sqlite'));
  cleanups.push(() => {
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const { db } = store;
  const board = new GroupBlackboardStore(db, { mbotDir: stateDir });
  new GroupAffairsStore(db);
  const now = '2025-01-01T00:00:00.000Z';
  for (const partnerId of [CURATOR, 'alice']) {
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
  store.createConversation({
    id: 'group1',
    kind: 'group',
    title: 'group1',
    cwd: stateDir,
    meta: {},
    replyMode: 'all',
    keepAlive: false,
    createdAt: now,
    updatedAt: now,
    members: [{ conversationId: 'group1', partnerId: 'alice', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const seeder = new MemoryCurationSeeder({ store, stateDir, workspaceRoot: stateDir });
  seeder.seedAll();
  db.exec("BEGIN; UPDATE routines SET created_at='2025-01-01T00:00:00.000Z'; COMMIT");

  const bindRun = (convId: string) => {
    store.createConversation({
      id: convId,
      kind: 'dm',
      title: convId,
      cwd: stateDir,
      meta: { origin: 'routine', initiatorId: 'rtn_mem_group_group1', ephemeral: true },
      replyMode: 'all',
      keepAlive: false,
      createdAt: now,
      updatedAt: now,
      members: [{ conversationId: convId, partnerId: CURATOR, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });
    return bindCuration(board, { partnerId: CURATOR, conversationId: convId })!;
  };

  return { store, board, stateDir, bindRun };
}

describe('A-176: memory-curator group digest patches & non-destructive byte-budgeted delta pagination', () => {
  it('accepts valid ADD/SUPERSEDE/REVOKE, tolerates harmless prefix:"S" on SUPERSEDE/REVOKE, and rejects invalid scope/prefix/keyId', async () => {
    const { board, bindRun } = setupFixture();
    const api = bindRun('run_patches');

    await api.curation_patch_group_digests({
      patches: [
        { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Rule one' },
        { op: 'ADD', scopeType: 'group', keyId: 'S-custom', content: 'Rule custom' },
      ],
    });
    const afterAdd = board.listDigests({ scopeType: 'group', conversationId: 'group1', status: 'active' });
    assert.equal(afterAdd.length, 2);

    await api.curation_patch_group_digests({
      patches: [
        { op: 'SUPERSEDE', scopeType: 'group', prefix: 'S', targetKeyId: 'S-custom', newKeyId: 'S-custom-v2', content: 'Rule custom v2' } as never,
        { op: 'REVOKE', scopeType: 'group', prefix: 'S', targetKeyId: 'S-1' } as never,
      ],
    });
    const afterMutate = board.listDigests({ scopeType: 'group', conversationId: 'group1', status: 'active' });
    assert.deepEqual(afterMutate.map((d) => [d.keyId, d.content]), [['S-custom-v2', 'Rule custom v2']]);

    await assert.rejects(
      () => api.curation_patch_group_digests({ patches: [{ op: 'ADD', scopeType: 'group', prefix: 'U', content: 'bad' }] as never }),
      /Expected signature: curation_patch_group_digests/,
    );
    await assert.rejects(
      () => api.curation_patch_group_digests({ patches: [{ op: 'SUPERSEDE', scopeType: 'group', prefix: 'U', targetKeyId: 'S-custom-v2', content: 'bad' }] as never }),
      /Expected signature: curation_patch_group_digests/,
    );
    await assert.rejects(
      () => api.curation_patch_group_digests({ patches: [{ op: 'ADD', scopeType: 'global', keyId: 'S-2', content: 'bad' }] as never }),
      /Expected signature: curation_patch_group_digests/,
    );
    await assert.rejects(
      () => api.curation_patch_group_digests({ patches: [{ op: 'REVOKE', scopeType: 'group', targetKeyId: 'S-custom-v2', keyId: 'S-custom-v2' }] as never }),
      /must use "targetKeyId" instead of "keyId"/,
    );
    await assert.rejects(
      () => api.curation_patch_group_digests({ patches: [{ op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-custom-v2', keyId: 'S-x', content: 'bad' }] as never }),
      /must use "targetKeyId" instead of "keyId"/,
    );
  });

  it('supports non-destructive cursor/offset re-reads, blocks forward skip, and gates advanceWatermark on highWaterOffset === total', async () => {
    const { store, bindRun } = setupFixture();
    for (let i = 0; i < 5; i += 1) {
      store.appendMessage({
        streamSeq: i + 1,
        conversationId: 'group1',
        senderKind: 'user',
        senderId: 'user',
        content: `message-${i}`,
        createdAt: `2025-02-01T00:00:0${i}.000Z`,
      });
    }
    const api = bindRun('run_paging');

    await assert.rejects(
      () => api.curation_read_delta({ offset: 1 }),
      /\[CURATION_SCOPE_FORBIDDEN\]/,
    );

    const p1 = (await api.curation_read_delta({ limit: 2 })) as DeltaPage;
    assert.equal(p1.offset, 0);
    assert.equal(p1.nextOffset, 2);
    assert.equal(p1.total, 5);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.truncatedCount, 0);
    assert.deepEqual(p1.evidence.map((e) => e.content), ['message-0', 'message-1']);

    await assert.rejects(() => api.curation_read_delta({ offset: 3 }), /\[CURATION_SCOPE_FORBIDDEN\]/);
    await assert.rejects(() => api.curation_advance_watermark(), /\[CURATION_SCOPE_FORBIDDEN\]/);

    const reread = (await api.curation_read_delta({ offset: 0, limit: 1 })) as DeltaPage;
    assert.equal(reread.offset, 0);
    assert.equal(reread.nextOffset, 1);
    assert.equal(reread.hasMore, true);
    assert.deepEqual(reread.evidence.map((e) => e.content), ['message-0']);

    const p2 = (await api.curation_read_delta({ offset: 2, limit: 2 })) as DeltaPage;
    assert.equal(p2.offset, 2);
    assert.equal(p2.nextOffset, 4);
    assert.equal(p2.hasMore, true);
    assert.deepEqual(p2.evidence.map((e) => e.content), ['message-2', 'message-3']);

    const p3 = (await api.curation_read_delta({ limit: 10 })) as DeltaPage;
    assert.equal(p3.offset, 4);
    assert.equal(p3.nextOffset, 5);
    assert.equal(p3.hasMore, false);
    assert.deepEqual(p3.evidence.map((e) => e.content), ['message-4']);

    const verifyReread = (await api.curation_read_delta({ offset: 1, limit: 2 })) as DeltaPage;
    assert.equal(verifyReread.offset, 1);
    assert.equal(verifyReread.nextOffset, 3);
    assert.deepEqual(verifyReread.evidence.map((e) => e.content), ['message-1', 'message-2']);

    const adv = (await api.curation_advance_watermark({ snapshotBound: p1.snapshotBound })) as { advanced: boolean };
    assert.equal(adv.advanced, true);
  });

  it('splits large evidence under byte budget (< 40 KB) and truncates a single oversized item to guarantee forward progress', async () => {
    const { store, bindRun } = setupFixture();
    const huge = 'X'.repeat(60_000);
    store.appendMessage({
      streamSeq: 1,
      conversationId: 'group1',
      senderKind: 'user',
      senderId: 'user',
      content: huge,
      createdAt: '2025-02-01T00:00:01.000Z',
    });
    for (let i = 2; i <= 26; i += 1) {
      store.appendMessage({
        streamSeq: i,
        conversationId: 'group1',
        senderKind: 'user',
        senderId: 'user',
        content: `M${i}-${'A'.repeat(900)}`,
        createdAt: `2025-02-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      });
    }

    const api = bindRun('run_budget');
    const seenContents: string[] = [];
    let totalTruncated = 0;
    let pages = 0;
    let hasMore = true;
    while (hasMore) {
      const page = (await api.curation_read_delta({ maxBytes: 12_000 })) as DeltaPage;
      const serializedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      assert.ok(serializedBytes < 40_000, `Page ${pages} exceeded 40 KB: ${serializedBytes}`);
      assert.ok(serializedBytes <= 12_000, `Page ${pages} exceeded maxBytes=12000: ${serializedBytes}`);
      assert.ok(page.evidence.length >= 1, 'Each non-terminal page must make forward progress');
      if (pages === 0) {
        assert.ok(Array.isArray(page.memories));
        assert.equal(page.truncatedCount, 1);
        assert.ok(page.evidence[0]!.content.length <= MAX_EVIDENCE_ITEM_CHARS);
        assert.match(page.evidence[0]!.content, /\.\.\. \[TRUNCATED\]$/);
      } else {
        assert.equal(page.memories, undefined);
        assert.equal('memories' in page, false);
      }
      for (const item of page.evidence) seenContents.push(item.content);
      totalTruncated += page.truncatedCount;
      hasMore = page.hasMore;
      pages += 1;
      assert.ok(pages < 20, 'Pagination must terminate');
    }

    assert.equal(seenContents.length, 26);
    assert.equal(totalTruncated, 1);
    assert.ok(pages >= 3);

    const tightApi = bindRun('run_tight_multibyte');
    const tightPage = (await tightApi.curation_read_delta({ maxBytes: 4_000 })) as DeltaPage;
    assert.ok(tightPage.evidence.length >= 1);
    assert.ok(Buffer.byteLength(JSON.stringify(tightPage), 'utf8') <= 4_000);

    const clampedApi = bindRun('run_clamped_bounds');
    const clampedHigh = (await clampedApi.curation_read_delta({ limit: 999, maxBytes: 120_000 })) as DeltaPage;
    assert.ok(clampedHigh.evidence.length >= 1);
    assert.ok(Buffer.byteLength(JSON.stringify(clampedHigh), 'utf8') <= 40_000);
    const clampedLow = (await clampedApi.curation_read_delta({ offset: 0, maxBytes: 500 })) as DeltaPage;
    assert.ok(clampedLow.evidence.length >= 1);
    assert.ok(Buffer.byteLength(JSON.stringify(clampedLow), 'utf8') <= 4_000);
  });
});
