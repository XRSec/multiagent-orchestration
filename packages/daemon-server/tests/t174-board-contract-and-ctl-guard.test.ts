/**
 * Purpose: Regression suite for Track T174 (A-125): lean affairs_only alignment, cwd/scout prompt discipline, health busy counters, and mbot-ctl active-work guard.
 * Context: Verifies Phase 2 audit fixes across agent-bridge codemode schemas/projection, daemon-server orchestrator prompts/health, and scripts/mbot-ctl.mjs.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t174-board-contract-and-ctl-guard.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:sqlite, node:http, node:test).
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  CODEMODE_TOOL_SCHEMAS,
  createCodemodeBoardTools,
  InMemoryBlackboardReader,
} from '@multiagent/agent-bridge';
import { projectBlackboardPayload } from '../src/blackboard/blackboard-projection.ts';
import type { DispatchJobRecord } from '../src/contracts-dispatch.ts';
import {
  buildPartnerDispatchPrompt,
  buildSubagentDispatchPrompt,
} from '../src/orchestrator/dispatch-queue-helpers.ts';
import { buildDaemonHealthWithRuntime } from '../src/orchestrator/runtime-control-service.ts';
import { SCOUT_READONLY_RUNTIME_NOTE } from '../src/orchestrator/scout-readonly-binding.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const { projectBoardPayload } = (await import(
  pathToFileURL(path.join(REPO_ROOT, 'packages/agent-bridge/src/codemode/board-tools-read.ts')).href
)) as {
  projectBoardPayload: (
    payload: Record<string, unknown>,
    options?: { fields?: readonly string[]; excludeFields?: readonly string[]; preset?: string },
  ) => Record<string, unknown>;
};
const { evaluateActiveWorkGuard, runCtlCommand } = (await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts/mbot-ctl.mjs')).href
)) as {
  evaluateActiveWorkGuard: (
    health: Record<string, unknown> | null,
    options?: { force?: boolean },
  ) => { allowed: boolean; busy: boolean; forced: boolean; message: string | null };
  runCtlCommand: (
    args?: readonly string[],
    overrides?: Record<string, unknown>,
  ) => Promise<boolean>;
};
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  process.exitCode = undefined;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeSampleAffairsBoard(): Record<string, unknown> {
  return {
    conversationId: 'conv-t174',
    leaseEpoch: 2,
    boardRevision: 9,
    updatedAt: '2026-12-16T00:00:00.000Z',
    digests: { global: [{ keyId: 'G-1', content: 'ESM' }], workspace: [], group: [] },
    entries: [{ entrySeq: 1, summary: 'Bulk entry' }],
    affairs: {
      inProgress: [{ affairKey: 'A-125', status: 'in_progress', title: 'Track T174' }],
      awaitingVerify: [{ affairKey: 'A-124', status: 'awaiting_verify', title: 'Track T173' }],
      todo: [{ affairKey: 'A-126', status: 'todo', title: 'Next' }],
      done: [{ affairKey: 'A-100', status: 'done', title: 'Old done' }],
      dropped: [{ affairKey: 'A-99', status: 'dropped', title: 'Old dropped' }],
    },
    workflow: {
      activeRun: { runId: 'run-1', status: 'running' },
      recentRuns: [{ runId: 'run-0', status: 'completed' }],
    },
  };
}

function makeSampleDispatchJob(overrides: Partial<DispatchJobRecord> = {}): DispatchJobRecord {
  return {
    id: 'djob-t174',
    conversationId: 'conv-t174',
    threadId: null,
    cwd: '/tmp/sample-workspace/sub repo',
    parentPartnerId: 'lead-orchestrator',
    targetPartnerId: 'lead-code',
    targetKind: 'subagent',
    runId: null,
    mode: 'write',
    writePaths: ['packages/daemon-server/src/contracts.ts'],
    delivery: 'new',
    status: 'running',
    title: 'Sample T174 job',
    brief: 'Implement slice cleanly.',
    affairKey: 'A-125',
    waveId: 'wave-1',
    wakePolicy: 'on_error_or_wave_idle',
    blockedByJobIds: [],
    priority: 100,
    resultSummary: null,
    errorMessage: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

async function startMockHealthServer(healthPayload: Record<string, unknown>): Promise<{ port: number; stateDir: string }> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t174-ctl-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: healthPayload }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return { port, stateDir };
}

describe('Track T174: Lean affairs_only Contract & Tool Prompt Hygiene', () => {
  it('aligns board-tools-read and blackboard-projection affairs_only to active buckets only', async () => {
    const payload = makeSampleAffairsBoard();
    const daemonProjected = projectBlackboardPayload(payload, { preset: 'affairs_only' });
    const bridgeProjected = projectBoardPayload(payload, { preset: 'affairs_only' });

    assert.deepEqual(Object.keys(daemonProjected).sort(), Object.keys(bridgeProjected).sort());
    assert.deepEqual(
      Object.keys(daemonProjected.affairs as Record<string, unknown>).sort(),
      ['awaitingVerify', 'inProgress', 'todo'],
    );
    assert.deepEqual(
      Object.keys(bridgeProjected.affairs as Record<string, unknown>).sort(),
      ['awaitingVerify', 'inProgress', 'todo'],
    );
    assert.equal('done' in (bridgeProjected.affairs as Record<string, unknown>), false);
    assert.equal('dropped' in (bridgeProjected.affairs as Record<string, unknown>), false);
    assert.equal('recentRuns' in (bridgeProjected.workflow as Record<string, unknown>), false);

    const explicitDone = projectBoardPayload(payload, { fields: ['affairs.done'] });
    assert.equal(((explicitDone.affairs as Record<string, unknown>).done as unknown[]).length, 1);

    const reader = new InMemoryBlackboardReader();
    const tools = createCodemodeBoardTools('conv-mem-t174', reader);
    const inMemAffairs = await tools.board_read({ preset: 'affairs_only' });
    assert.deepEqual(
      Object.keys(inMemAffairs.affairs as Record<string, unknown>).sort(),
      ['awaitingVerify', 'inProgress', 'todo'],
    );
  });

  it('documents bucketed affairs_only and dispatch_job forceRetry in schemas and descriptor', () => {
    const boardSchema = CODEMODE_TOOL_SCHEMAS.board_read;
    assert.match(boardSchema.description, /affairs_only/);
    assert.match(boardSchema.description, /inProgress/);
    assert.match(boardSchema.description, /affairs\.done/);
    assert.match(boardSchema.description, /full/);

    const dispatchSchema = CODEMODE_TOOL_SCHEMAS.dispatch_job;
    assert.match(dispatchSchema.signature, /forceRetry/);
    const dispatchProps = (dispatchSchema.inputSchema as { properties: Record<string, unknown> }).properties;
    assert.deepEqual(dispatchProps.forceRetry, { type: 'boolean' });

    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /affairs_only.*inProgress.*awaitingVerify.*todo/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /affairs\.done/);
  });

  it('fixes ghost preset in lead-orchestrator SOUL and enforces cwd/scout discipline', () => {
    const leadOrchSoul = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md'),
      'utf8',
    );
    assert.equal(leadOrchSoul.includes('lead_overview'), false);
    assert.match(leadOrchSoul, /preset:\s*"affairs_only"/);

    const leadCodeSoul = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/daemon-server/bundled-partners/lead-code/SOUL.md'),
      'utf8',
    );
    assert.match(leadCodeSoul, /Workspace root \(cwd\)/);
    assert.match(leadCodeSoul, /unencoded paths|%20/);
    assert.match(leadCodeSoul, /EndLine >= StartLine/);
    assert.equal(/[\u4e00-\u9fff]/.test(leadCodeSoul), false);

    const subagentPrompt = buildSubagentDispatchPrompt(makeSampleDispatchJob());
    const partnerPrompt = buildPartnerDispatchPrompt(makeSampleDispatchJob({ targetKind: 'partner', targetPartnerId: 'reviewer' }));
    for (const prompt of [subagentPrompt, partnerPrompt]) {
      assert.match(prompt, /Workspace root \(cwd\): \/tmp\/sample-workspace\/sub repo/);
      assert.match(prompt, /%20/);
      assert.match(prompt, /EndLine >= StartLine/);
    }

    assert.match(SCOUT_READONLY_RUNTIME_NOTE, /run_readonly_cmd/);
    assert.match(SCOUT_READONLY_RUNTIME_NOTE, /find/);
    assert.match(SCOUT_READONLY_RUNTIME_NOTE, /discover file paths first/i);
  });
});

describe('Track T174: Daemon Health Busy Counters & mbot-ctl Guard', () => {
  it('separates idle warm sessions from true in-flight runningTurns, activeManagedRuns, and activeDispatchJobs', () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());

    const idleHealth = buildDaemonHealthWithRuntime(
      { ok: true, keepDaemonAlive: true, activeSessions: 2, latestSeq: 5, partnerCount: 3 },
      {
        sessionPool: {
          isBrokerBacked: false,
          stateDir: os.tmpdir(),
          activeSessionCount: 3,
          listLiveDaemonSessionIds: () => ['s-1', 's-2', 's-3'],
          listActiveTurnSnapshots: () => [],
        },
        managedHarnessManager: {
          listManagedHarnesses: () => [{ status: 'completed' } as never],
        },
        db,
      },
    );
    assert.equal(idleHealth.activeSessions, 3);
    assert.equal(idleHealth.runningTurns, 0);
    assert.equal(idleHealth.activeManagedRuns, 0);
    assert.equal(idleHealth.activeDispatchJobs, 0);

    db.exec('CREATE TABLE group_dispatch_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO group_dispatch_jobs (id, status) VALUES (?, ?)');
    for (const [id, status] of [
      ['j1', 'running'],
      ['j2', 'queued'],
      ['j3', 'waiting_lead_answer'],
      ['j4', 'blocked_by_conflict'],
      ['j5', 'completed'],
      ['j6', 'cancelled'],
    ]) {
      insert.run(id, status);
    }

    const busyHealth = buildDaemonHealthWithRuntime(
      { ok: true, keepDaemonAlive: true, activeSessions: 3, latestSeq: 8, partnerCount: 3 },
      {
        sessionPool: {
          isBrokerBacked: false,
          stateDir: os.tmpdir(),
          activeSessionCount: 3,
          listLiveDaemonSessionIds: () => ['s-1', 's-2', 's-3'],
          listActiveTurnSnapshots: () => [{ turnId: 't-1' }, { turnId: 't-2' }],
        },
        managedHarnessManager: {
          listManagedHarnesses: () => [{ status: 'running' } as never, { status: 'failed' } as never],
        },
        db,
      },
    );
    assert.equal(busyHealth.runningTurns, 2);
    assert.equal(busyHealth.activeManagedRuns, 1);
    assert.equal(busyHealth.activeDispatchJobs, 4);
  });

  it('evaluates active work guard cleanly across idle warm sessions, busy work, and --force', () => {
    assert.equal(evaluateActiveWorkGuard(null, { force: false }).allowed, true);
    assert.equal(
      evaluateActiveWorkGuard({ activeSessions: 5, runningTurns: 0, activeManagedRuns: 0, activeDispatchJobs: 0 }).allowed,
      true,
    );

    const blocked = evaluateActiveWorkGuard({ activeSessions: 2, runningTurns: 1, activeManagedRuns: 2, activeDispatchJobs: 3 });
    assert.equal(blocked.allowed, false);
    assert.match(blocked.message ?? '', /runningTurns=1/);
    assert.match(blocked.message ?? '', /activeManagedRuns=2/);
    assert.match(blocked.message ?? '', /activeDispatchJobs=3/);
    assert.match(blocked.message ?? '', /--force/);

    const forced = evaluateActiveWorkGuard({ runningTurns: 1, activeManagedRuns: 0, activeDispatchJobs: 0 }, { force: true });
    assert.equal(forced.allowed, true);
    assert.equal(forced.forced, true);
    assert.match(forced.message ?? '', /WARNING: --force/);
  });

  it('guards kill, restart-daemon, and restart-desktop against busy work while allowing idle warm sessions and --force', async () => {
    const idleSrv = await startMockHealthServer({
      daemonPid: 99999,
      activeSessions: 4,
      runningTurns: 0,
      activeManagedRuns: 0,
      activeDispatchJobs: 0,
    });
    for (const cmd of ['kill', 'restart-daemon', 'restart-desktop'] as const) {
      let stopped = false;
      const ok = await runCtlCommand([cmd], {
        stateDir: idleSrv.stateDir,
        port: idleSrv.port,
        dryRunLaunch: true,
        stopTargets: async () => { stopped = true; },
      });
      assert.equal(ok, true, `${cmd} should allow stop/restart when only idle warm sessions exist`);
      assert.equal(stopped, true);
    }

    const busySrv = await startMockHealthServer({
      daemonPid: 99999,
      activeSessions: 2,
      runningTurns: 1,
      activeManagedRuns: 1,
      activeDispatchJobs: 2,
    });
    for (const cmd of ['kill', 'restart-daemon', 'restart-desktop'] as const) {
      let stopped = false;
      process.exitCode = undefined;
      const blocked = await runCtlCommand([cmd], {
        stateDir: busySrv.stateDir,
        port: busySrv.port,
        dryRunLaunch: true,
        stopTargets: async () => { stopped = true; },
      });
      assert.equal(blocked, false, `${cmd} must refuse when active work is running`);
      assert.equal(process.exitCode, 1);
      assert.equal(stopped, false);

      process.exitCode = undefined;
      const forced = await runCtlCommand([cmd, '--force'], {
        stateDir: busySrv.stateDir,
        port: busySrv.port,
        dryRunLaunch: true,
        stopTargets: async () => { stopped = true; },
      });
      assert.equal(forced, true, `${cmd} --force must proceed`);
      assert.equal(stopped, true);
    }

    await assert.rejects(
      () => execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts/mbot-ctl.mjs'), 'kill'], {
        env: { ...process.env, MBOT_DAEMON_PORT: String(busySrv.port), MBOT_STATE_DIR: busySrv.stateDir },
      }),
      (err: unknown) => {
        const e = err as { code?: number; stderr?: string };
        return e.code === 1 && /runningTurns=1/.test(e.stderr ?? '') && /--force/.test(e.stderr ?? '');
      },
    );
  });
});
