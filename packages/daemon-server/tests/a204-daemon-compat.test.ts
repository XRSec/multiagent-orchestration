/**
 * Purpose: Regression tests for A-204 Plan B daemon-server compatibility updates (Items 1-5).
 * Context: Verifies running-task wake hints, live AGY steps.metadata usage fallback, Smart Route refusal & 400 access denial, truncated Claude JSONL, MCP exclusion, and worktree binding guards.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/a204-daemon-compat.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite), git CLI, and ../src/*.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type { HarnessSessionHandle, NormalizedTurnEvent, TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import type { ManagedHarnessRunRecord } from '../src/contracts.ts';
import type { DispatchJobRecord } from '../src/contracts-dispatch.ts';
import type { SmartRouteRecord } from '../src/contracts-settings.ts';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { AgyAccountPool } from '../src/engines/agy-account-pool.ts';
import { EngineConfigStore } from '../src/engines/index.ts';
import { findNextRouteFailoverTarget } from '../src/engines/model-harness-router.ts';
import { buildSmartRouteSourceKey, isRecoverableRoutingError } from '../src/engines/smart-route-resolver.ts';
import { parseClaudeSession, scanClaudeCandidates } from '../src/imports/claude-source.ts';
import { classifyAgyAccountError, isMcpStartupError, recordPassiveAgyAccountFailure } from '../src/orchestrator/agy-account-failover.ts';
import { buildDispatchJobResponse } from '../src/orchestrator/dispatch-queue-helpers.ts';
import { DispatchQueueService } from '../src/orchestrator/dispatch-queue-service.ts';
import { assertWorktreeBindingConsistency, createIsolatedWorktree, verifyWorktreeBindingConsistency } from '../src/orchestrator/git-worktree-manager.ts';
import { applyTurnEventToRun } from '../src/orchestrator/managed-harness-event-helpers.ts';
import { toManagedSpawnResult, toManagedWaitSummary } from '../src/orchestrator/managed-harness-helpers.ts';
import { ORCHESTRATOR_RUNNING_TASK_NEXT } from '../src/orchestrator/running-task-wake-hint.ts';
import { createScopeTurnEventHandler, getTurnUsage, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';
import { VerifyLockManager } from '../src/orchestrator/verify-lock.ts';
import { resolveLiveAgyTurnUsage } from '../src/usage/agy-live-usage-fallback.ts';
import { readAgyLatestStepUsageFromDb } from '../src/usage/agy-usage-reader.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = 'mbot-a204-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeJob(overrides: Partial<DispatchJobRecord> = {}): DispatchJobRecord {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    id: 'djob-1', conversationId: 'conv-1', threadId: null, cwd: '/tmp/repo',
    parentPartnerId: 'lead', targetPartnerId: 'lead-code', targetKind: 'subagent',
    runId: 'run-1', mode: 'write', writePaths: ['src/a.ts'], delivery: 'new',
    status: 'running', title: 'Job', brief: 'Do work', affairKey: null,
    waveId: null, wakePolicy: 'each', blockedByJobIds: [], priority: 100,
    resultSummary: null, errorMessage: null, createdAt: now, updatedAt: now, completedAt: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    runId: 'run-1', parentConversationId: 'conv-1', parentThreadId: null, parentPartnerId: 'lead',
    daemonSessionId: 'ds-1', externalSessionId: 'ext-1', harness: 'agy', role: 'coder',
    title: 'Run', cwd: '/tmp/repo', resolvedModel: 'gemini-3-flash-preview', modelSource: 'explicit',
    effortLevel: 'high', permissionMode: 'bypass', status: 'running', brokerManaged: true,
    prompt: 'hi', thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null,
    errorMessage: null, contextTokens: 0, startedAt: now, updatedAt: now, completedAt: null,
    durationMs: null, notifyOnComplete: true, wakePolicy: 'each',
    ...overrides,
  };
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) { bytes.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  bytes.push(Number(v));
  return bytes;
}

function protoVarint(field: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint(field * 8), ...encodeVarint(value)]);
}

function protoBytes(field: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([...encodeVarint(field * 8 + 2), ...encodeVarint(payload.length), ...payload]);
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

function buildStepBlob(input: number, cacheRead: number, cacheCreation: number, output: number): Uint8Array {
  const usage = concat(
    protoVarint(1, 1525), protoVarint(2, input), protoVarint(3, output),
    ...(cacheCreation > 0 ? [protoVarint(4, cacheCreation)] : []),
    ...(cacheRead > 0 ? [protoVarint(5, cacheRead)] : []),
  );
  const modelMsg = protoVarint(1, 1525);
  return concat(protoBytes(9, usage), protoBytes(24, modelMsg));
}

function writeStepsDb(dbPath: string, rows: Array<{ idx: number; metadata: Uint8Array | null }>): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
    const stmt = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
    for (const r of rows) stmt.run(r.idx, r.metadata);
  } finally {
    db.close();
  }
}

describe('Item 1: Running-task next wake hint on async dispatch & harness responses', () => {
  it('attaches next only when non-terminal and auto-wake is enabled', async () => {
    for (const status of ['running', 'queued', 'blocked_by_conflict', 'waiting_lead_answer'] as const) {
      const res = buildDispatchJobResponse(makeJob({ status, wakePolicy: 'each' }));
      assert.equal(res.next, ORCHESTRATOR_RUNNING_TASK_NEXT);
      assert.equal(res.jobId, 'djob-1');
    }
    assert.equal('next' in buildDispatchJobResponse(makeJob({ status: 'running', wakePolicy: 'never' })), false);
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      assert.equal('next' in buildDispatchJobResponse(makeJob({ status, wakePolicy: 'each' })), false);
    }

    const store = new DaemonSqliteStore(':memory:');
    const jobStore = new DispatchJobStore(store.db);
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-wake', kind: 'group', title: 'Wake', replyMode: 'lead', cwd: '/tmp/repo',
      keepAlive: true, members: [{ conversationId: 'conv-wake', partnerId: 'lead', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    const runningJob = jobStore.createJob({
      conversationId: 'conv-wake', threadId: null, cwd: '/tmp/repo', parentPartnerId: 'lead',
      targetPartnerId: 'lead-code', targetKind: 'subagent', mode: 'read_only', writePaths: [],
      delivery: 'new', status: 'running', title: 'T1', brief: 'B1', wakePolicy: 'each',
    });
    const neverJob = jobStore.createJob({
      conversationId: 'conv-wake', threadId: null, cwd: '/tmp/repo', parentPartnerId: 'lead',
      targetPartnerId: 'lead-code', targetKind: 'subagent', mode: 'read_only', writePaths: [],
      delivery: 'new', status: 'running', title: 'T2', brief: 'B2', wakePolicy: 'never',
    });
    const doneJob = jobStore.createJob({
      conversationId: 'conv-wake', threadId: null, cwd: '/tmp/repo', parentPartnerId: 'lead',
      targetPartnerId: 'lead-code', targetKind: 'subagent', mode: 'read_only', writePaths: [],
      delivery: 'new', status: 'completed', title: 'T3', brief: 'B3', wakePolicy: 'each',
    });
    const svc = new DispatchQueueService({
      store, jobStore, verifyLock: new VerifyLockManager(),
      sessionPool: { registry: { isPartnerControlEnabled: () => false } } as never,
      managedHarnessManager: {} as never,
      emitStreamEvent: (e) => ({ seq: 1, timestamp: now, ...e }),
    });
    const st1 = await svc.manageJob({ conversationId: 'conv-wake', threadId: null, partnerId: 'lead' }, { action: 'status', jobId: runningJob.id });
    assert.equal(st1.next, ORCHESTRATOR_RUNNING_TASK_NEXT);
    const st2 = await svc.manageJob({ conversationId: 'conv-wake', threadId: null, partnerId: 'lead' }, { action: 'status', jobId: neverJob.id });
    assert.equal('next' in st2, false);
    const st3 = await svc.manageJob({ conversationId: 'conv-wake', threadId: null, partnerId: 'lead' }, { action: 'status', jobId: doneJob.id });
    assert.equal('next' in st3, false);
    store.close();

    assert.equal((toManagedSpawnResult(makeRun()) as { next?: string }).next, ORCHESTRATOR_RUNNING_TASK_NEXT);
    assert.equal((toManagedWaitSummary(makeRun()) as { next?: string }).next, ORCHESTRATOR_RUNNING_TASK_NEXT);
    assert.equal('next' in toManagedSpawnResult(makeRun({ notifyOnComplete: false })), false);
    assert.equal('next' in toManagedWaitSummary(makeRun({ wakePolicy: 'never' })), false);
    assert.equal('next' in toManagedSpawnResult(makeRun({ status: 'completed' })), false);
    assert.equal('next' in toManagedWaitSummary(makeRun({ status: 'failed' })), false);
  });
});

describe('Item 2: Live AGY turn usage fallback via steps.metadata protobuf', () => {
  it('fills missing, zero, or partial continuation usage in managed-harness and scope turns, failing open on errors', () => {
    const tmp = makeTempDir();
    const stateDir = path.join(tmp, 'state');
    const geminiDir = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini');
    const dbPath = path.join(geminiDir, 'antigravity-cli', 'conversations', 'agy-ext-1.db');
    writeStepsDb(dbPath, [
      { idx: 1, metadata: buildStepBlob(400, 1000, 0, 120) },
      { idx: 2, metadata: buildStepBlob(600, 11400, 200, 280) },
      { idx: 3, metadata: Uint8Array.from([0x08, 0x01]) }, // trailing step with no usage
    ]);

    const latest = readAgyLatestStepUsageFromDb(dbPath);
    assert.deepEqual(latest, {
      inputTokens: 600, outputTokens: 280, cacheReadInputTokens: 11400, cacheCreationInputTokens: 200, totalContextTokens: 12200,
    });
    assert.equal(readAgyLatestStepUsageFromDb(path.join(tmp, 'missing.db')), undefined);

    const corruptPath = path.join(tmp, 'corrupt.db');
    fs.writeFileSync(corruptPath, 'not-sqlite', 'utf8');
    assert.equal(readAgyLatestStepUsageFromDb(corruptPath), undefined);

    // Managed harness: missing usage
    const baseRun = makeRun({ externalSessionId: 'agy-ext-1', geminiDir, agyAccountId: 'acc-1', contextTokens: 1400 });
    const completedMissing = applyTurnEventToRun(baseRun, {
      seq: 1, sessionId: 'ds-1', partnerId: 'coder', turnId: 't1', timestamp: '2026-12-30T00:01:00.000Z',
      kind: 'turn_completed', stopReason: 'end_turn', finalText: 'done',
    });
    assert.equal(completedMissing.contextTokens, 12200);

    // Managed harness: continuation partial/0 usage
    const completedZero = applyTurnEventToRun(baseRun, {
      seq: 2, sessionId: 'ds-1', partnerId: 'coder', turnId: 't2', timestamp: '2026-12-30T00:02:00.000Z',
      kind: 'turn_completed', stopReason: 'end_turn', finalText: 'done',
      usage: { inputTokens: 0, outputTokens: 55, totalContextTokens: 0 },
    });
    assert.equal(completedZero.contextTokens, 12200);

    // Fail open when DB missing
    const missingDbRun = makeRun({ externalSessionId: 'does-not-exist', geminiDir, contextTokens: 500 });
    const completedFallbackOpen = applyTurnEventToRun(missingDbRun, {
      seq: 3, sessionId: 'ds-1', partnerId: 'coder', turnId: 't3', timestamp: '2026-12-30T00:03:00.000Z',
      kind: 'turn_completed', stopReason: 'end_turn', finalText: 'ok',
    });
    assert.equal(completedFallbackOpen.contextTokens, 500);

    // Partial continuation resolved via resolveLiveAgyTurnUsage
    const partialMerged = resolveLiveAgyTurnUsage({
      harness: 'agy', externalSessionId: 'agy-ext-1', geminiDir,
      explicitUsage: { inputTokens: 500, outputTokens: 300, totalContextTokens: 500 },
      priorContextTokens: 1400,
    });
    assert.equal(partialMerged?.totalContextTokens, 12200);
    assert.equal(partialMerged?.outputTokens, 300);

    // Scope turn handler wiring
    const store = new DaemonSqliteStore(':memory:');
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-agy', kind: 'dm', title: 'AGY', replyMode: 'all', cwd: '/tmp/repo', keepAlive: true,
      members: [{ conversationId: 'conv-agy', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    let settledUsage: TurnUsageMetrics | undefined;
    let capturedUsage: TurnUsageMetrics | undefined;
    const handler = createScopeTurnEventHandler({
      store, stateDir,
      emitStreamEvent: (e) => ({ seq: 1, timestamp: now, ...e }),
      appendChatMessage: () => ({ message: { id: 'm1', rowId: 1, streamSeq: 1, conversationId: 'conv-agy', threadId: null, senderKind: 'partner', senderId: 'default', content: 'ok', mentions: [], createdAt: now }, deduplicated: false }),
      onTurnSettled: (_t, s, outcome) => {
        capturedUsage = getTurnUsage(s);
        if (outcome.kind === 'completed') settledUsage = outcome.usage;
      },
    });
    const fakeHandle = {
      sessionId: 'ds-scope-1', externalSessionId: 'agy-ext-1',
      snapshot: { runtimeEpochSha256: 'sha' },
      getState: () => ({ state: 'idle', latestSeq: 1 }),
    } as unknown as HarnessSessionHandle;
    const target: ScopeTurnTarget = {
      scopeKey: 'conv-agy::default', conversationId: 'conv-agy', threadId: null, partnerId: 'default',
      harness: 'agy', agyAccountId: 'acc-1', handle: fakeHandle, activeTurn: null,
    };
    const evBase = { sessionId: 'ds-scope-1', partnerId: 'default', turnId: 'turn-1', timestamp: now };
    handler(target, { ...evBase, seq: 1, kind: 'turn_started', promptText: 'hi' } as NormalizedTurnEvent);
    handler(target, { ...evBase, seq: 2, kind: 'turn_completed', stopReason: 'end_turn', finalText: 'hello', usage: { totalContextTokens: 0 } } as NormalizedTurnEvent);
    assert.equal(settledUsage?.totalContextTokens, 12200);
    assert.equal(capturedUsage?.cacheReadInputTokens, 11400);
    store.close();
  });
});

describe('Item 3: Smart Route refusal non-recoverable & HTTP 400 model access denial', () => {
  it('blocks refusal failover without matching session_login_refusal, and recovers on 400 model-access denials', () => {
    const routes: SmartRouteRecord[] = [{
      id: 'r1', name: 'R1', strategy: 'ordered', updatedAt: '2026-12-30T00:00:00.000Z',
      sources: [
        { engine: 'claude-code', providerId: 'p1', modelId: 'claude-opus-4-6' },
        { engine: 'agy', modelId: 'gemini-3-flash-preview' },
      ],
    }];
    const k0 = buildSmartRouteSourceKey(routes[0].sources[0]);

    for (const [code, msg] of [
      ['refusal', 'Model refused request'],
      ['error_during_execution', 'Turn ended with stop_reason: refusal'],
      ['error_during_execution', '{"stop_reason":"refusal","message":"Policy blocked"}'],
      ['content_refusal', 'Blocked by content refusal'],
    ] as const) {
      assert.equal(isRecoverableRoutingError(code, msg), false, `Expected non-recoverable: ${code} ${msg}`);
      assert.equal(findNextRouteFailoverTarget({ routeModelId: 'route:r1', visitedKeys: new Set(), currentSourceKey: k0 }, routes, { code, message: msg }), null);
    }

    assert.equal(isRecoverableRoutingError('SESSION_LOGIN_REFUSAL', '401 Unauthorized: session_login_refusal'), true);
    assert.equal(isRecoverableRoutingError('session_login_refusal', 'Authentication required'), true);

    for (const [code, msg] of [
      ['MODEL_ACCESS_DENIED', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Account denied"}}'],
      ['error_during_execution', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your organization does not have access to claude-opus-4-6"}}'],
      ['HTTP_400', 'invalid_request_error: User is not authorized to use model claude-opus-4-6'],
      ['invalid_request_error', 'HTTP 400: The model claude-opus-4-6 is not enabled for your organization'],
    ] as const) {
      assert.equal(isRecoverableRoutingError(code, msg), true, `Expected recoverable: ${code} ${msg}`);
      const next = findNextRouteFailoverTarget({ routeModelId: 'route:r1', visitedKeys: new Set(), currentSourceKey: k0 }, routes, { code, message: msg });
      assert.ok(next);
      assert.equal(next.nextTarget.engine, 'agy');
    }

    assert.equal(
      isRecoverableRoutingError('error_during_execution', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"The model claude-sonnet-4-6 does not support thinking"}}'),
      false,
    );
  });
});

describe('Item 4: Claude .jsonl import tolerates truncated trailing half-line', () => {
  it('parses valid preceding lines without crashing when EOF has incomplete JSON', () => {
    const tmp = makeTempDir();
    const projectDir = path.join(tmp, 'proj-a');
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionPath = path.join(projectDir, 'sess-trunc.jsonl');
    const line1 = JSON.stringify({ type: 'user', timestamp: '2026-12-30T00:00:00.000Z', message: { role: 'user', content: 'First prompt' } });
    const line2 = JSON.stringify({ type: 'assistant', timestamp: '2026-12-30T00:00:05.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'First reply' }] } });
    const halfLine = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tex';
    fs.writeFileSync(sessionPath, `${line1}\n${line2}\n${halfLine}`, 'utf8');

    const candidates = scanClaudeCandidates(tmp);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.summary.stepCount, 2);
    const bundle = parseClaudeSession(candidates[0]!);
    assert.equal(bundle.messages.length, 2);
    assert.equal(bundle.messages[0]!.content, 'First prompt');
    assert.equal(bundle.messages[1]!.content, 'First reply');
  });
});

describe('Item 5: AGY MCP startup exclusion & worktree repo/baseRef consistency guard', () => {
  it('excludes MCP startup errors from AGY account cooldown while preserving quota/429 failover', () => {
    const tmp = makeTempDir();
    const stateDir = path.join(tmp, 'state');
    const pool = new AgyAccountPool({ stateDir, store: new EngineConfigStore(stateDir) });
    const { account: acc } = pool.upsertImportedAccount({
      accountId: 'acc-1',
      token: { auth_method: 'consumer', id_token_email: 'a@example.com', token: { access_token: 'ya29.a', token_type: 'Bearer', refresh_token: '1//a', expiry: '1970-01-01T00:00:00Z' } },
    });

    for (const mcpErr of [
      '-32000 Failed to start MCP server "context7": spawn npx ENOENT',
      'MCP server "github" handshake timeout after 5000ms (-32000)',
      'MCP transport closed during initialize',
      'Invalid mcpServers config: 429 from external MCP registry',
      'Stdio MCP process error: unauthorized',
    ]) {
      assert.equal(isMcpStartupError(mcpErr), true);
      assert.equal(classifyAgyAccountError(mcpErr), null);
      assert.equal(recordPassiveAgyAccountFailure(pool, acc.id, mcpErr), false);
      assert.equal(pool.listAccounts()[0]!.status, 'ready');
    }

    assert.equal(classifyAgyAccountError('Your usage limit has been reached')?.kind, 'cooldown');
    assert.equal(recordPassiveAgyAccountFailure(pool, acc.id, '429 Too Many Requests: retry after 60s'), true);
    assert.equal(pool.listAccounts()[0]!.status, 'cooldown');
  });

  it('verifies repoDir + baseRef + branch consistency for reused/restored worktree bindings', async () => {
    const tmp = makeTempDir();
    const initRepo = (name: string) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { encoding: 'utf8' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
      execFileSync('git', ['-C', dir, 'add', '.']);
      execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);
      return fs.realpathSync(dir);
    };

    const repoA = initRepo('repo-a');
    const repoB = initRepo('repo-b');
    const wt = await createIsolatedWorktree({ repoRoot: repoA, baseRef: 'main', branchName: 'feat/reuse', taskLabel: 'reuse' });

    // Create a divergent branch on repoA not an ancestor of wt
    execFileSync('git', ['-C', repoA, 'checkout', '--orphan', 'unrelated']);
    fs.writeFileSync(path.join(repoA, 'OTHER.md'), 'other\n');
    execFileSync('git', ['-C', repoA, 'add', '.']);
    execFileSync('git', ['-C', repoA, 'commit', '-m', 'unrelated']);
    execFileSync('git', ['-C', repoA, 'checkout', 'main']);

    // Commit inside wt: main is still ancestor
    fs.writeFileSync(path.join(wt.path, 'WORK.md'), 'work\n');
    execFileSync('git', ['-C', wt.path, 'add', '.']);
    execFileSync('git', ['-C', wt.path, 'commit', '-m', 'work']);

    const ok = await assertWorktreeBindingConsistency({ repoDir: repoA, worktreePath: wt.path, baseRef: 'main', branchName: 'feat/reuse' });
    assert.equal(ok.ok, true);
    assert.equal(ok.branch, 'feat/reuse');

    const wrongRepo = await verifyWorktreeBindingConsistency({ repoDir: repoB, worktreePath: wt.path, baseRef: 'main' });
    assert.equal(wrongRepo.ok, false);
    assert.equal(wrongRepo.reason, 'repo_mismatch');

    const wrongBase = await verifyWorktreeBindingConsistency({ repoDir: repoA, worktreePath: wt.path, baseRef: 'unrelated' });
    assert.equal(wrongBase.ok, false);
    assert.equal(wrongBase.reason, 'base_ref_mismatch');

    const wrongBranch = await verifyWorktreeBindingConsistency({ repoDir: repoA, worktreePath: wt.path, baseRef: 'main', branchName: 'feat/other' });
    assert.equal(wrongBranch.ok, false);
    assert.equal(wrongBranch.reason, 'branch_mismatch');

    await assert.rejects(() => assertWorktreeBindingConsistency({ repoDir: repoB, worktreePath: wt.path }), /WORKTREE_BINDING_MISMATCH|belongs to/);
  });
});
