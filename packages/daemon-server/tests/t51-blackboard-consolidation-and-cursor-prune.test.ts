/**
 * Purpose: Verification suite for Track T51 Blackboard digest consolidation and orphan cursor pruning.
 * Context: Tests MAX_ACTIVE_GROUP_STATE_DIGESTS cap, mechanical Folded E-.. elimination, and cursor cleanup on member removal.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t51-blackboard-consolidation-and-cursor-prune.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BLACKBOARD_FOLD_COUNT,
  GroupBlackboardStore,
  MAX_ACTIVE_GROUP_STATE_DIGESTS,
  buildDistilledFoldSummary,
  compactAndLearn,
  isMechanicalFoldedDigest,
  recordPostTurnEntry,
} from '../src/blackboard/index.ts';
import {
  DaemonSqliteStore,
  MbotDaemonService,
  buildGroupSettingsRoutes,
  type HttpRouteHelpers,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestPartnerManifest(partnersRootDir: string, id: string): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Test partner ${id}`,
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function seedThreeMemberGroup(store: DaemonSqliteStore, convId: string, cwd: string): void {
  const now = new Date().toISOString();
  store.createConversation({
    id: convId,
    kind: 'group',
    title: 'T51 Group',
    replyMode: 'mentioned',
    cwd,
    keepAlive: true,
    members: [
      { conversationId: convId, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: convId, partnerId: 'mocode', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      { conversationId: convId, partnerId: 'mtcode', harness: 'agy', role: 'specialist', position: 2, lastSeenSeq: 0 },
    ],
    createdAt: now,
    updatedAt: now,
  });
}

async function invokeDeleteMemberRoute(
  service: MbotDaemonService,
  conversationId: string,
  partnerId: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let capturedStatus = 0;
  let capturedBody: Record<string, unknown> = {};
  const helpers: HttpRouteHelpers = {
    route: (method, pathSpec, handler) => ({
      method,
      pattern: new RegExp(`^${pathSpec}$`),
      paramNames: [],
      handler,
    }),
    sendJson: (_res, status, body) => {
      capturedStatus = status;
      capturedBody = body as Record<string, unknown>;
    },
    readJsonBody: async () => ({}),
    parseSchema: (schema, raw) => schema.parse(raw),
  };
  const routes = buildGroupSettingsRoutes(service, helpers);
  const deleteRoute = routes.find((r) => r.method === 'DELETE');
  assert.ok(deleteRoute, 'expected DELETE /api/conversations/:id/members/:partnerId route');
  await deleteRoute.handler(
    { req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://127.0.0.1/api/conversations/${conversationId}/members/${partnerId}`) },
    { id: conversationId, partnerId },
  );
  return { status: capturedStatus, body: capturedBody };
}

describe('T51 Suite 1: Digest Consolidation & Mechanical Noise Elimination', () => {
  it('enforces MAX_ACTIVE_GROUP_STATE_DIGESTS = 5 and detects mechanical folded digests', () => {
    assert.equal(MAX_ACTIVE_GROUP_STATE_DIGESTS, 5);
    assert.equal(isMechanicalFoldedDigest('Folded E-1..E-20 (20 turns); files=[none]'), true);
    assert.equal(isMechanicalFoldedDigest('Folded E-5 (1 turn); files=[foo.ts]'), true);
    assert.equal(isMechanicalFoldedDigest('E-1..E-20 milestone: Auth guard shipped [files: auth.ts]'), false);
  });

  it('drops mechanical Folded E-.. digests and consolidates 10 active S-* digests down to <= 5', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqlite.close());
    const bb = new GroupBlackboardStore(sqlite.db);
    const convId = 'conv-t51-consolidate';

    bb.applyDigestPatches(convId, [
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Folded E-1..E-20 (20 turns); files=[none]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-2', content: 'Auth middleware implemented [files: auth.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-3', content: 'SQLite schema migration added [files: schema.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-4', content: 'Folded E-21..E-40 (20 turns); files=[none]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-5', content: 'SSE event stream wired [files: sse.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-6', content: 'Session lease recovery verified [files: lease.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-7', content: 'Affair OCC conflict guard added [files: occ.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-8', content: 'Worker receipt bridge enabled [files: bridge.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-9', content: 'Group settings route validated [files: routes.ts]' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-10', content: 'Digest consolidator wired [files: digest-consolidator.ts]' },
    ]);

    recordPostTurnEntry(bb, {
      conversationId: convId,
      actorId: 'lead-orchestrator',
      summary: 'Final verification turn [files: digest-consolidator.ts]',
      touchedFiles: ['packages/daemon-server/src/blackboard/digest-consolidator.ts'],
      rawBytes: 64,
    });

    const result = await compactAndLearn({
      conversationId: convId,
      store: bb,
      force: true,
      distiller: () => [],
    });

    assert.equal(result.compacted, true);
    const activeGroupStates = bb
      .listDigests({ scopeType: 'group', conversationId: convId, status: 'active' })
      .filter((d) => d.keyId.startsWith('S-'));

    assert.ok(activeGroupStates.length <= MAX_ACTIVE_GROUP_STATE_DIGESTS);
    assert.equal(activeGroupStates.length, MAX_ACTIVE_GROUP_STATE_DIGESTS);
    assert.equal(activeGroupStates.some((d) => isMechanicalFoldedDigest(d.content)), false);

    const baseline = activeGroupStates.find((d) => d.content.startsWith('Consolidated state ('));
    assert.ok(baseline, 'expected consolidated baseline digest for older meaningful S-* entries');
    assert.match(baseline.content, /S-2\.\.S-6/);
    assert.match(baseline.content, /Auth middleware implemented/);
    assert.match(baseline.content, /SQLite schema migration added/);

    const revoked = bb.listDigests({ scopeType: 'group', conversationId: convId, status: 'revoked' });
    assert.ok(revoked.some((d) => d.keyId === 'S-1'));
    assert.ok(revoked.some((d) => d.keyId === 'S-4'));
  });

  it('produces non-mechanical heuristic fold summaries preserving highlights and touched files across 25+ entries', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqlite.close());
    const bb = new GroupBlackboardStore(sqlite.db);
    const convId = 'conv-t51-heuristic';

    for (let i = 1; i <= 25; i += 1) {
      recordPostTurnEntry(bb, {
        conversationId: convId,
        actorId: i % 2 === 0 ? 'mocode' : 'mtcode',
        summary: `Implemented step ${i} parser validation`,
        touchedFiles: [`packages/daemon-server/src/blackboard/module-${(i % 4) + 1}.ts`],
        rawBytes: 48,
      });
    }

    const entries = bb.listEntries(convId, { archived: false, order: 'asc' });
    const directSummary = buildDistilledFoldSummary(
      entries.slice(0, BLACKBOARD_FOLD_COUNT),
      ['packages/daemon-server/src/blackboard/module-1.ts', 'packages/daemon-server/src/blackboard/module-2.ts'],
    );
    assert.ok(directSummary);
    assert.equal(directSummary.includes('Folded E-'), false);
    assert.equal(directSummary.includes('files=[none]'), false);
    assert.match(directSummary, /Implemented step 1 parser validation/);

    const result = await compactAndLearn({
      conversationId: convId,
      store: bb,
      force: true,
    });

    assert.equal(result.compacted, true);
    assert.equal(result.foldedCount, BLACKBOARD_FOLD_COUNT);
    assert.equal(result.keptCount, 5);

    const activeStates = bb
      .listDigests({ scopeType: 'group', conversationId: convId, status: 'active' })
      .filter((d) => d.keyId.startsWith('S-'));
    assert.equal(activeStates.length, 1);
    const summary = activeStates[0]!.content;
    assert.equal(summary.includes('Folded E-'), false);
    assert.equal(summary.includes('files=[none]'), false);
    assert.equal(isMechanicalFoldedDigest(summary), false);
    assert.match(summary, /E-1\.\.E-20 milestone:/);
    assert.match(summary, /Implemented step 1 parser validation/);
    assert.match(summary, /module-1\.ts/);
  });
});

describe('T51 Suite 2: Orphan Cursor Cleanup on Member Removal & Compaction Self-Healing', () => {
  it('deletes member cursors, protects __group_epoch__, prunes orphans, and self-heals on compactAndLearn', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqlite.close());
    const convId = 'conv-t51-cursors-unit';
    const now = new Date().toISOString();
    sqlite.createConversation({
      id: convId,
      kind: 'group',
      title: 'Cursor Unit Group',
      replyMode: 'mentioned',
      cwd: '/tmp/t51-unit',
      keepAlive: true,
      members: [
        { conversationId: convId, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: convId, partnerId: 'mocode', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });

    const bb = new GroupBlackboardStore(sqlite.db);
    bb.incrementGroupLeaseEpoch(convId);
    bb.upsertCursor({ conversationId: convId, partnerId: 'lead-orchestrator', lastSeenEntrySeq: 3 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mocode', lastSeenEntrySeq: 2 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mtcode', lastSeenEntrySeq: 1 });

    // Refuses to delete __group_epoch__ sentinel
    assert.equal(bb.deleteCursor(convId, '__group_epoch__'), false);
    assert.equal(bb.getGroupLeaseEpoch(convId), 1);

    // Deletes target cursor while keeping other active cursors
    assert.equal(bb.deleteCursor(convId, 'mtcode'), true);
    assert.equal(bb.getCursor(convId, 'mtcode'), undefined);
    assert.equal(bb.getCursor(convId, 'lead-orchestrator')?.lastSeenEntrySeq, 3);
    assert.equal(bb.getCursor(convId, 'mocode')?.lastSeenEntrySeq, 2);

    // pruneOrphanCursors removes cursors absent from conversation_members
    bb.upsertCursor({ conversationId: convId, partnerId: 'ghost-orphan', lastSeenEntrySeq: 5 });
    const pruned = bb.pruneOrphanCursors(convId);
    assert.deepEqual(pruned, ['ghost-orphan']);
    assert.equal(bb.getCursor(convId, 'ghost-orphan'), undefined);
    assert.equal(bb.getGroupLeaseEpoch(convId), 1);

    // compactAndLearn self-heals lingering orphan cursors
    bb.upsertCursor({ conversationId: convId, partnerId: 'stale-cursor', lastSeenEntrySeq: 4 });
    recordPostTurnEntry(bb, { conversationId: convId, actorId: 'mocode', summary: 'Trigger compact', rawBytes: 24 });
    const compactRes = await compactAndLearn({ conversationId: convId, store: bb, force: true });
    assert.equal(compactRes.compacted, true);
    assert.deepEqual(compactRes.prunedCursors, ['stale-cursor']);
    assert.equal(bb.getCursor(convId, 'stale-cursor'), undefined);
    assert.equal(bb.getCursor(convId, 'lead-orchestrator')?.lastSeenEntrySeq, 3);
    assert.equal(bb.getCursor(convId, 'mocode')?.lastSeenEntrySeq, 2);
  });

  it('prunes removed member cursor immediately via MbotDaemonService.groupSettings.removeGroupMember', async () => {
    const root = createTempRoot('mbot-t51-service-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writeTestPartnerManifest(partnersRootDir, 'lead-orchestrator');
    writeTestPartnerManifest(partnersRootDir, 'mocode');
    writeTestPartnerManifest(partnersRootDir, 'mtcode');

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      autoStartScheduler: false,
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const convId = 'conv-t51-service-group';
    seedThreeMemberGroup(service.store, convId, root);

    const bb = service.blackboardStore;
    bb.upsertCursor({ conversationId: convId, partnerId: 'lead-orchestrator', lastSeenEntrySeq: 10 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mocode', lastSeenEntrySeq: 8 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mtcode', lastSeenEntrySeq: 6 });

    const updated = await service.groupSettings.removeGroupMember(convId, 'mtcode');
    assert.deepEqual(
      updated.members.map((m) => m.partnerId).sort(),
      ['lead-orchestrator', 'mocode'],
    );
    assert.equal(bb.getCursor(convId, 'mtcode'), undefined);
    assert.equal(bb.getCursor(convId, 'lead-orchestrator')?.lastSeenEntrySeq, 10);
    assert.equal(bb.getCursor(convId, 'mocode')?.lastSeenEntrySeq, 8);
  });

  it('prunes removed member cursor on DELETE /api/conversations/:id/members/:partnerId route dispatch', async () => {
    const root = createTempRoot('mbot-t51-http-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writeTestPartnerManifest(partnersRootDir, 'lead-orchestrator');
    writeTestPartnerManifest(partnersRootDir, 'mocode');
    writeTestPartnerManifest(partnersRootDir, 'mtcode');

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      autoStartScheduler: false,
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const convId = 'conv-t51-http-group';
    seedThreeMemberGroup(service.store, convId, root);

    const bb = service.blackboardStore;
    bb.upsertCursor({ conversationId: convId, partnerId: 'lead-orchestrator', lastSeenEntrySeq: 12 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mocode', lastSeenEntrySeq: 9 });
    bb.upsertCursor({ conversationId: convId, partnerId: 'mtcode', lastSeenEntrySeq: 7 });

    const res = await invokeDeleteMemberRoute(service, convId, 'mtcode');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(bb.getCursor(convId, 'mtcode'), undefined);
    assert.equal(bb.getCursor(convId, 'lead-orchestrator')?.lastSeenEntrySeq, 12);
    assert.equal(bb.getCursor(convId, 'mocode')?.lastSeenEntrySeq, 9);
  });
});
