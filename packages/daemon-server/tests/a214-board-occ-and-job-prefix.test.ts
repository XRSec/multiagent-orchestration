/**
 * Purpose: Unit & integration tests for A-214 P0 audit denominator, dispatch jobId prefix resolution, and persistent OCC 3-way merge.
 * Context: Verifies scripts/tool-failure-audit.mjs, dispatch-job-prefix.ts, dispatch-queue-service.ts, group-affairs-store.ts, and blackboard-routes.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a214-board-occ-and-job-prefix.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { createCodemodeDispatchTools } from '@multiagent/agent-bridge';
import type { HarnessAdapter, HarnessSessionHandle, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
// @ts-expect-error -- untyped ESM CLI script without .d.ts
import { collectToolFailureAudit, parseToolAuditArgs } from '../../../scripts/tool-failure-audit.mjs';
import { AffairRevisionConflictError } from '../src/blackboard/affair-occ-merge.ts';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { createMbotDaemon } from '../src/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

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

function makeFakeAdapter(): HarnessAdapter {
  let idx = 0;
  return {
    id: 'claude-code',
    async openSession(req: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = req.daemonSessionId ?? `sess-${++idx}`;
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: req.artifact.partnerId,
        harness: 'claude-code',
        snapshot: req.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: req.artifact.partnerId, harness: 'claude-code', cwd: req.cwd,
          state: 'idle', latestSeq: 0, runtimeEpochSha256: req.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt() { return { turnId: 'turn-1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {},
        subscribe() { return () => {}; },
      };
    },
  };
}

function writePartnerFixture(root: string, id: string, delegatesTo?: string[]): void {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id, name: id, description: id, defaultHarness: 'claude-code', modelTier: 'pro',
      nativeTools: ['Read'], skills: [], mcpServers: [], ...(delegatesTo ? { delegatesTo } : {}),
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

describe('A-214 P0 Audit Denominator, JobId Prefix Resolution, and Persistent OCC', () => {
  it('includes bare "mbot_codemode" and "codemode" calls in sqliteCodemodeCalls denominator', () => {
    const root = mkTempDir('a214-audit-');
    const dbPath = path.join(root, 'daemon.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE messages (row_id INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, conversation_id TEXT, sender_id TEXT, created_at TEXT, meta_json TEXT);
      CREATE TABLE managed_harness_runs (run_id TEXT PRIMARY KEY, parent_conversation_id TEXT, role TEXT, title TEXT, tool_calls_json TEXT, started_at TEXT);
    `);
    db.prepare('INSERT INTO conversations VALUES (?, ?)').run('conv-1', 'Audit Conv');
    db.prepare('INSERT INTO messages (id, conversation_id, sender_id, created_at, meta_json) VALUES (?, ?, ?, ?, ?)').run(
      'm1', 'conv-1', 'lead', '2026-12-30T10:00:00Z',
      JSON.stringify({
        trajectory: {
          toolCalls: [
            { toolCallId: 'c1', toolName: 'mbot_codemode', status: 'completed', arguments: { code: 'return 1;' }, outputPreview: '1' },
            { toolCallId: 'c2', toolName: 'mbot_codemode', status: 'completed', arguments: { code: 'bad()' }, outputPreview: 'Encountered error in step execution: ReferenceError: bad is not defined' },
            { toolCallId: 'c3', toolName: 'codemode', status: 'completed', arguments: { code: 'return 2;' }, outputPreview: '2' },
          ],
        },
      }),
    );
    db.prepare('INSERT INTO managed_harness_runs VALUES (?, ?, ?, ?, ?, ?)').run(
      'run-1', 'conv-1', 'lead-code', 'Child',
      JSON.stringify([
        { toolCallId: 'c4', toolName: 'call_mcp_tool', status: 'completed', arguments: { ServerName: 'mbot-runtime', ToolName: 'mbot_codemode', Arguments: { code: 'return 3;' } }, outputPreview: '3' },
      ]),
      '2026-12-30T10:05:00Z',
    );
    db.close();

    const opts = parseToolAuditArgs(['--since', '2026-12-29T00:00:00Z', '--until', '2026-12-31T23:59:59Z', '--db', dbPath, '--no-raw-agy', '--no-write']);
    const report = collectToolFailureAudit(opts);
    assert.equal(report.totals.sqliteCodemodeCalls, 4);
    assert.equal(report.totals.sqliteCodemodeFailures, 1);
  });

  it('resolves unique short jobId prefixes in manage_job (incl. "get" alias) & reply_lead, and errors clearly on ambiguity/missing', async () => {
    const root = mkTempDir('a214-prefix-');
    const partnersDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writePartnerFixture(partnersDir, 'lead', ['lead-code', 'worker-a']);
    writePartnerFixture(partnersDir, 'worker-a');

    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir: partnersDir,
      workspaceRoot: workspace,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      adapters: { 'claude-code': makeFakeAdapter() },
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const service = daemon.service;
    const convA = await service.createConversation({
      kind: 'group', title: 'Conv A', cwd: workspace, distillMode: 'off',
      members: [
        { partnerId: 'lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'worker-a', harness: 'claude-code', role: 'specialist' },
      ],
    });
    const convB = await service.createConversation({
      kind: 'group', title: 'Conv B', cwd: workspace, distillMode: 'off',
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });

    const jobStore = new DispatchJobStore(service.store.db);
    jobStore.createJob({
      id: 'djob_e962a7db-1111-4000-8000-000000000001',
      conversationId: convA.id, cwd: workspace, parentPartnerId: 'lead', targetPartnerId: 'worker-a',
      targetKind: 'partner', mode: 'read_only', delivery: 'new', status: 'running', title: 'Job A1', brief: 'Brief A1',
    });
    jobStore.createJob({
      id: 'djob_e962a7db-2222-4000-8000-000000000002',
      conversationId: convB.id, cwd: workspace, parentPartnerId: 'lead', targetPartnerId: 'worker-a',
      targetKind: 'partner', mode: 'read_only', delivery: 'new', status: 'running', title: 'Job B1', brief: 'Brief B1',
    });
    jobStore.createJob({
      id: 'djob_deadbeef-1111-4000-8000-000000000003',
      conversationId: convA.id, cwd: workspace, parentPartnerId: 'lead', targetPartnerId: 'worker-a',
      targetKind: 'partner', mode: 'read_only', delivery: 'queue', status: 'queued', title: 'Job A2', brief: 'Brief A2',
    });
    jobStore.createJob({
      id: 'djob_deadbeef-2222-4000-8000-000000000004',
      conversationId: convA.id, cwd: workspace, parentPartnerId: 'lead', targetPartnerId: 'worker-a',
      targetKind: 'partner', mode: 'read_only', delivery: 'queue', status: 'queued', title: 'Job A3', brief: 'Brief A3',
    });

    const leadTools = createCodemodeDispatchTools(
      service.dispatchQueueService.createToolBridge({ conversationId: convA.id, threadId: null, partnerId: 'lead' }),
    );
    const workerTools = createCodemodeDispatchTools(
      service.dispatchQueueService.createToolBridge({ conversationId: convA.id, threadId: null, partnerId: 'worker-a' }),
    );

    // Unique prefix in convA works with "get" alias even though convB also has djob_e962a7db-...
    const st = await leadTools.manage_job({ action: 'get', jobId: 'djob_e962a7db' });
    assert.equal((st.job as { id: string }).id, 'djob_e962a7db-1111-4000-8000-000000000001');

    // Unique prefix works in reply_lead
    const reply = await workerTools.reply_lead({ jobId: 'djob_e962a7db', summary: 'Completed via short prefix', status: 'completed' });
    assert.equal(reply.notified, true);
    assert.equal(reply.jobId, 'djob_e962a7db-1111-4000-8000-000000000001');

    // Ambiguous prefix lists candidates instead of guessing
    await assert.rejects(
      () => leadTools.manage_job({ action: 'status', jobId: 'djob_deadbeef' }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('[DISPATCH_JOB_AMBIGUOUS]') &&
        err.message.includes('djob_deadbeef-1111') &&
        err.message.includes('djob_deadbeef-2222'),
    );

    // Missing prefix preserves [DISPATCH_JOB_NOT_FOUND] with guidance
    await assert.rejects(
      () => leadTools.manage_job({ action: 'status', jobId: 'djob_00000000' }),
      /\[DISPATCH_JOB_NOT_FOUND\].*manage_job\(\{ action: "list" \}\)/,
    );
  });

  it('persists per-field revisions across GroupAffairsStore instances and exposes 409 conflictField via HTTP route', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqlite.close());

    // Store instance 1 creates A-1 (rev 1) and updates `stage` (rev 2)
    const store1 = new GroupAffairsStore(sqlite.db);
    store1.applyAffairPatches('conv-persist', [{ action: 'ADD', title: 'Persist OCC', status: 'in_progress' }]);
    store1.applyAffairPatches('conv-persist', [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'implement' }]);

    // Fresh store instance 2 (simulating daemon restart / runtime-blackboard-reader fallback) auto-merges orthogonal field
    const store2 = new GroupAffairsStore(sqlite.db);
    store2.applyAffairPatches('conv-persist', [{
      action: 'UPDATE', affairKey: 'A-1', actorRole: 'lead', expectedRevision: 1, assignee: 'lead-code', files: ['a.ts'],
    }]);
    const rec3 = store2.getAffairByKey('conv-persist', 'A-1')!;
    assert.equal(rec3.revision, 3);
    assert.equal(rec3.stage, 'implement');
    assert.equal(rec3.assignee, 'lead-code');

    // Fresh store instance 3 still detects true same-field conflict on `stage`
    const store3 = new GroupAffairsStore(sqlite.db);
    assert.throws(
      () => store3.applyAffairPatches('conv-persist', [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'verify' }]),
      (err: unknown) => err instanceof AffairRevisionConflictError && err.conflictField === 'stage' && err.latestRecord.revision === 3,
    );

    // End-to-end daemon HTTP route /api/conversations/:id/blackboard/affairs/patch returns 200 on merge and 409 with conflictField on clash
    const root = mkTempDir('a214-http-');
    const partnersDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writePartnerFixture(partnersDir, 'lead');

    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir: partnersDir,
      workspaceRoot: workspace,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      adapters: { 'claude-code': makeFakeAdapter() },
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const conv = await daemon.service.createConversation({
      kind: 'group', title: 'HTTP OCC', cwd: workspace, distillMode: 'off',
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });
    const patchUrl = `${addr.baseUrl}/api/conversations/${conv.id}/blackboard/affairs/patch`;
    const postPatch = (patches: unknown[]) =>
      fetch(patchUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patches }) });

    assert.equal((await postPatch([{ action: 'ADD', title: 'HTTP Task', status: 'in_progress' }])).status, 200);
    assert.equal((await postPatch([{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'implement' }])).status, 200);

    const okMerge = await postPatch([{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, owner: 'lead', fromEntries: ['E-9'] }]);
    assert.equal(okMerge.status, 200);

    const conflictResp = await postPatch([{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'verify' }]);
    assert.equal(conflictResp.status, 409);
    const conflictJson = (await conflictResp.json()) as { code: string; conflictField?: string; latestRecord?: { revision: number } };
    assert.equal(conflictJson.code, 'REVISION_CONFLICT');
    assert.equal(conflictJson.conflictField, 'stage');
    assert.equal(conflictJson.latestRecord?.revision, 3);
  });
});
