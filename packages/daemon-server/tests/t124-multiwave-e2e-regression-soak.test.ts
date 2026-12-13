/**
 * Purpose: End-to-end multi-wave integration & rollback-soak regression suite covering Waves 1-3 (Tracks T116-T123).
 * Context: Exercises real integrated modules (Git rollback guard + undo ref, SQLite FTS5 /api/search, needs_attention + bg cleanup, OSC parser + AGY title sanitizer).
 * Exports/Usage: Executed via `node --import tsx --test tests/t124-multiwave-e2e-regression-soak.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite, node:http), git CLI, @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  SubagentChildToolCall,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import {
  shouldDispatchNotificationForLevel,
  type ConversationRecord,
  type DaemonServiceFacade,
} from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import {
  createBgTaskTracker,
  hasActiveBlockingBgTasks,
  listSettledBgTasks,
  markTasksAbortedForSession,
  reconcileStaleRunningTasks,
  recordRunningBgTask,
} from '../src/imports/agy-bg-task-tracker.ts';
import { sanitizeImportedSessionTitle } from '../src/imports/antigravity-title-sanitizer.ts';
import {
  captureHiddenGitCheckpoint,
  previewRestoreFromHiddenGitCheckpoint,
  restoreFilesFromHiddenGitCheckpoint,
} from '../src/orchestrator/git-ref-checkpoint.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { MAX_OSC_BUFFER_BYTES, OscStreamParser, type OscParsedEvent } from '../src/terminal/osc-parser.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface ScriptedControl {
  readonly sentTexts: string[];
  emit(ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text: string): void;
  failTurn(message: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string, initialFiles: Record<string, string>): void {
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 't124@mbot.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'MBot T124'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePartner(partnersRootDir: string, id: string): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id, name: `Name-${id}`, description: `Partner ${id}`, defaultHarness: 'agy', modelTier: 'flash',
    nativeTools: ['read_file', 'write_file', 'ask_question'], skills: [], mcpServers: [],
  }));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createScriptedAdapter(harness: HarnessId, controls: ScriptedControl[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `sess_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId = '';
      const sentTexts: string[] = [];
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        const stamped = {
          ...ev, seq: ++evSeq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      const ctrl: ScriptedControl = {
        sentTexts,
        emit,
        finishTurn(text: string) {
          const tid = activeTurnId || `turn_${turnSeq}`;
          emit({ kind: 'text_delta', turnId: tid, delta: text });
          state = 'idle';
          emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn' });
        },
        failTurn(message: string) {
          const tid = activeTurnId || `turn_${turnSeq}`;
          state = 'idle';
          emit({ kind: 'turn_error', turnId: tid, code: 'TURN_FAILED', message });
        },
      };
      controls.push(ctrl);
      return createSessionHandle(request, sessionId, listeners, () => ({ state, evSeq }), (nextState, tid) => {
        state = nextState;
        if (tid) activeTurnId = tid;
      }, () => ++turnSeq, sentTexts, emit);
    },
  };
}

function createSessionHandle(
  request: OpenPartnerSessionRequest,
  sessionId: string,
  listeners: Set<(ev: NormalizedTurnEvent) => void>,
  readMeta: () => { state: 'idle' | 'running' | 'closed'; evSeq: number },
  setMeta: (state: 'idle' | 'running' | 'closed', tid?: string) => void,
  nextTurn: () => number,
  sentTexts: string[],
  emit: ScriptedControl['emit'],
): HarnessSessionHandle {
  return {
    sessionId,
    externalSessionId: `ext_${sessionId}`,
    partnerId: request.artifact.partnerId,
    harness: request.artifact.harness,
    snapshot: request.artifact.snapshot,
    getState: () => {
      const { state, evSeq } = readMeta();
      return {
        sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness,
        cwd: request.cwd, state, latestSeq: evSeq,
        runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
        driftDetected: false, updatedAt: new Date().toISOString(),
      };
    },
    async sendPrompt({ turnId, text }) {
      const tid = turnId ?? `turn_${nextTurn()}`;
      sentTexts.push(text);
      setMeta('running', tid);
      emit({ kind: 'turn_started', turnId: tid, promptText: text });
      return { turnId: tid };
    },
    async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
    async respondPermission() {},
    async updateSessionConfig() {},
    async abort() { setMeta('idle'); },
    async close() { setMeta('closed'); listeners.clear(); },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

async function startMockWebhookServer() {
  const requests: Array<{ body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    requests.push({ body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/hook`, requests };
}

function feedByteByByte(parser: OscStreamParser, seq: string): OscParsedEvent[] {
  const collected: OscParsedEvent[] = [];
  for (const ch of seq) {
    const out = parser.feed(ch);
    if (out.length > 0) collected.push(...out);
  }
  return collected;
}

describe('T124 Wave 4: Multi-Wave End-to-End Regression & Rollback Soak Suite', () => {
  it('verifies full safe rollback guard, untracked collision refusal, and preRestoreRef undo loop (T117 + T121)', async () => {
    const repoDir = makeTempDir('mbot-t124-git-');
    initGitRepo(repoDir, {
      'safe.ts': 'export const stage = "checkpoint";\n',
      'collision.txt': 'checkpoint-committed-content\n',
    });

    const cp = await captureHiddenGitCheckpoint({
      repoRoot: repoDir,
      conversationId: 'conv-t124-undo',
      userMessageId: 'u-1',
      phase: 'pre',
    });
    assert.equal(cp.ok, true);

    fs.writeFileSync(path.join(repoDir, 'safe.ts'), 'export const stage = "mutated";\n');
    execFileSync('git', ['rm', '--cached', 'collision.txt'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'collision.txt'), 'valuable-untracked-draft\n');
    fs.writeFileSync(path.join(repoDir, 'turn-added.ts'), 'export const added = true;\n');

    const targetPaths = ['safe.ts', 'collision.txt', 'turn-added.ts'];
    const preview = await previewRestoreFromHiddenGitCheckpoint(repoDir, cp.refName, targetPaths);
    assert.equal(preview.ok, false);
    assert.deepEqual(preview.wouldRestore, ['safe.ts']);
    assert.deepEqual(preview.missingInRef, ['turn-added.ts']);
    assert.equal(preview.conflicts.find((c) => c.path === 'collision.txt')?.reason, 'untracked_collision');

    const defaultRes = await restoreFilesFromHiddenGitCheckpoint(repoDir, cp.refName, targetPaths);
    assert.equal(defaultRes.ok, false);
    assert.deepEqual(defaultRes.failed, ['collision.txt']);
    assert.equal(fs.readFileSync(path.join(repoDir, 'collision.txt'), 'utf8'), 'valuable-untracked-draft\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'safe.ts'), 'utf8'), 'export const stage = "checkpoint";\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'turn-added.ts')), false);

    fs.writeFileSync(path.join(repoDir, 'safe.ts'), 'export const stage = "pre-restore-state";\n');
    fs.writeFileSync(path.join(repoDir, 'turn-added.ts'), 'export const added = "keep-for-undo";\n');

    const forcedRes = await restoreFilesFromHiddenGitCheckpoint(repoDir, cp.refName, targetPaths, {
      forceOverwriteUntracked: true,
      capturePreRestoreRef: true,
      conversationId: 'conv-t124-undo',
    });
    assert.equal(forcedRes.ok, true);
    assert.ok(forcedRes.preRestoreRef, 'Expected preRestoreRef safety ref');
    assert.match(forcedRes.preRestoreRef!, /^refs\/mbot\/checkpoints\/conv-t124-undo\/pre-restore-/);
    assert.equal(fs.readFileSync(path.join(repoDir, 'collision.txt'), 'utf8'), 'checkpoint-committed-content\n');

    const undoRes = await restoreFilesFromHiddenGitCheckpoint(repoDir, forcedRes.preRestoreRef!, targetPaths, {
      forceOverwriteUntracked: true,
    });
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'safe.ts'), 'utf8'), 'export const stage = "pre-restore-state";\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'collision.txt'), 'utf8'), 'valuable-untracked-draft\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'turn-added.ts'), 'utf8'), 'export const added = "keep-for-undo";\n');
  });

  it('exercises real DaemonSqliteStore + HTTP /api/search for accent folding, CJK, blackboard, empty short-circuit, and archive filter (T123)', async () => {
    const tmpDir = makeTempDir('mbot-t124-search-');
    const store = new DaemonSqliteStore(path.join(tmpDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const blackboard = new GroupBlackboardStore(store.db);

    const now = '2026-12-12T12:00:00.000Z';
    store.createConversation({
      id: 'conv-active', kind: 'group', replyMode: 'all', title: 'Wave 4 Active Search',
      cwd: tmpDir, keepAlive: true, members: [], createdAt: now, updatedAt: now,
    });
    store.createConversation({
      id: 'conv-archived', kind: 'group', replyMode: 'all', title: 'Archived Espresso Archive',
      cwd: tmpDir, keepAlive: false, members: [], archivedAt: '2026-12-11T00:00:00.000Z',
      createdAt: now, updatedAt: '2026-12-11T00:00:00.000Z',
    });
    store.createConversation({
      id: 'conv-trashed', kind: 'group', replyMode: 'all', title: 'Trashed Conversation',
      cwd: tmpDir, keepAlive: false, members: [], trashedAt: '2026-12-11T00:00:00.000Z',
      createdAt: now, updatedAt: '2026-12-11T00:00:00.000Z',
    });

    store.appendMessage({
      id: 'm-cafe', streamSeq: 1, conversationId: 'conv-active', senderKind: 'user', senderId: 'human',
      content: 'Meet at the café for final soak review', createdAt: '2026-12-12T12:01:00.000Z',
    });
    store.appendMessage({
      id: 'm-cjk', streamSeq: 2, conversationId: 'conv-active', senderKind: 'partner', senderId: 'lead',
      content: '已验证终端回撤保护机制', createdAt: '2026-12-12T12:02:00.000Z',
    });
    store.appendMessage({
      id: 'm-arch', streamSeq: 1, conversationId: 'conv-archived', senderKind: 'user', senderId: 'human',
      content: 'Archived legacy quantum espresso notes', createdAt: '2026-12-11T00:01:00.000Z',
    });
    store.appendMessage({
      id: 'm-trash', streamSeq: 1, conversationId: 'conv-trashed', senderKind: 'user', senderId: 'human',
      content: 'Trashed legacy quantum espresso secret', createdAt: '2026-12-11T00:02:00.000Z',
    });

    blackboard.appendEntry({
      conversationId: 'conv-active',
      actorId: 'partner:lead',
      summary: 'Blackboard rollback soak status',
      fact: 'FTS5 search and preRestoreRef verified',
      inferredIntent: 'Wave 4 release readiness',
    });

    const facade = {
      getHealth: () => ({ ok: true, stateDir: tmpDir }),
      listSettings: () => ({}),
      getSettings: () => ({}),
      listPartners: () => [],
      listConversations: () => store.listConversations(),
      listRoutines: () => [],
      listPendingPermissions: () => [],
      store,
    } as unknown as DaemonServiceFacade;
    const httpServer = createDaemonHttpServer(facade, { host: '127.0.0.1', port: 0, webUiDistDir: false });
    const addr = await httpServer.start();
    cleanups.push(() => httpServer.stop());

    const cafeJson = await (await fetch(`${addr.baseUrl}/api/search?q=cafe`)).json() as {
      ok: boolean;
      data: { hits: Array<{ id: string; conversationId: string; routePath: string }> };
    };
    assert.equal(cafeJson.ok, true);
    assert.ok(cafeJson.data.hits.some((h) => h.id === 'm-cafe' && h.routePath === '/chat/conv-active'));

    const cjkJson = await (await fetch(`${addr.baseUrl}/api/search?q=${encodeURIComponent('回撤')}`)).json() as {
      data: { hits: Array<{ id: string }> };
    };
    assert.ok(cjkJson.data.hits.some((h) => h.id === 'm-cjk'));

    const bbJson = await (await fetch(`${addr.baseUrl}/api/search?q=preRestoreRef&scope=blackboard`)).json() as {
      data: { hits: Array<{ kind: string; conversationId: string }> };
    };
    assert.ok(bbJson.data.hits.some((h) => h.kind === 'blackboard' && h.conversationId === 'conv-active'));

    const emptyJson = await (await fetch(`${addr.baseUrl}/api/search?q=%20%20!!!`)).json() as {
      ok: boolean;
      data: { hits: unknown[] };
    };
    assert.equal(emptyJson.ok, true);
    assert.deepEqual(emptyJson.data.hits, []);

    const noArch = await (await fetch(`${addr.baseUrl}/api/search?q=quantum&includeArchived=false`)).json() as {
      data: { hits: unknown[] };
    };
    assert.equal(noArch.data.hits.length, 0);

    const withArch = await (await fetch(`${addr.baseUrl}/api/search?q=quantum&includeArchived=true`)).json() as {
      data: { hits: Array<{ id: string; archived: boolean }> };
    };
    assert.equal(withArch.data.hits.length, 1);
    assert.equal(withArch.data.hits[0]?.id, 'm-arch');
    assert.equal(withArch.data.hits[0]?.archived, true);
  });

  it('enforces needs_attention notification filtering and deterministic stale bg-task settlement (T120)', async () => {
    const feishuMock = await startMockWebhookServer();
    const workspaceRoot = makeTempDir('mbot-t124-t120-');
    const partnersRootDir = path.join(workspaceRoot, 'partners');
    const stateDir = path.join(workspaceRoot, '.mbot');
    stateDirs.push(stateDir);
    writePartner(partnersRootDir, 'worker1');

    const controls: ScriptedControl[] = [];
    const adapter = createScriptedAdapter('agy', controls);
    const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters: { agy: adapter, 'claude-code': adapter } });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);

    const service = new MbotDaemonService({
      partnersRootDir, workspaceRoot, stateDir, brokerClient,
      enforceClaudeAvailability: false, callbackRetryDelaysMs: [10, 20], callbackSettleDebounceMs: 20,
    });
    await service.reloadPartners();
    const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false });
    const addr = await httpServer.start();
    cleanups.push(async () => {
      await httpServer.stop();
      await service.close({ killSessions: true });
    });

    await fetch(`${addr.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callbacks: {
          enabled: false,
          channels: [{ id: 'feishu_t124', name: 'T124 Feishu', kind: 'feishu_webhook', enabled: true, webhookUrl: feishuMock.url }],
        },
      }),
    });

    const grp = await service.createConversation({
      kind: 'group', title: 'T124 Needs Attention', cwd: workspaceRoot, members: [{ partnerId: 'worker1', role: 'lead' }],
    });
    const patchRes = await fetch(`${addr.baseUrl}/api/conversations/${grp.id}/group-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifications: { level: 'needs_attention', outboundChannelIds: ['feishu_t124'] } }),
    });
    assert.equal(patchRes.status, 200);

    await service.postMessage({ conversationId: grp.id, content: 'Routine turn', callerKind: 'human' });
    await waitFor(() => controls.length >= 1 && controls[0]!.sentTexts.length >= 1, 4000, 'routine turn');
    controls[0]!.finishTurn('Routine completion.');
    await sleep(90);
    assert.equal(feishuMock.requests.length, 0, 'Routine turn_completed must be suppressed under needs_attention');

    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'turn_completed' }), false);
    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'turn_completed', attentionNeeded: true }), true);
    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'permission_request' }), true);
    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'turn_error' }), true);

    await service.postMessage({ conversationId: grp.id, content: 'Needs human action', callerKind: 'human' });
    await waitFor(() => controls[0]!.sentTexts.length >= 2, 4000, 'attention turn');
    controls[0]!.emit({
      kind: 'permission_requested', turnId: 'turn_perm', requestId: 'req_t124',
      toolName: 'run_command', summary: 'npm run build', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await waitFor(() => feishuMock.requests.length === 1, 4000, 'permission notification');
    controls[0]!.failTurn('Simulated turn failure');
    await waitFor(() => feishuMock.requests.length === 2, 4000, 'turn_error notification');

    const tracker = createBgTaskTracker();
    const bgToolA: SubagentChildToolCall = {
      toolCallId: 'tc-a', canonicalName: 'run_command', kind: 'native', toolName: 'run_command',
      arguments: { CommandLine: 'npm test' }, status: 'running', subagent: { status: 'running', toolCalls: [] },
    };
    const bgToolB: SubagentChildToolCall = {
      toolCallId: 'tc-b', canonicalName: 'run_command', kind: 'native', toolName: 'run_command',
      arguments: { CommandLine: 'node dev.mjs', is_daemon: true }, status: 'running',
    };
    recordRunningBgTask(tracker, { status: 'RUNNING', content: 'Tool is running as a background task with task id: bg-a' }, bgToolA, 'tests', 4000, {
      sessionId: 'sess-crash', scopeKey: 'c1::main::w1', nowMs: 1_000,
    });
    recordRunningBgTask(tracker, { status: 'RUNNING', content: 'Tool is running as a background task with task id: bg-b' }, bgToolB, 'dev', 4000, {
      sessionId: 'sess-stale', scopeKey: 'c2::main::w1', nowMs: 2_000,
    });
    assert.equal(hasActiveBlockingBgTasks(tracker), true);

    const aborted = markTasksAbortedForSession(tracker, { sessionId: 'sess-crash', reason: 'abnormal_exit', finishedAt: '2026-12-12T12:10:00.000Z' });
    assert.equal(aborted.length, 1);
    assert.equal(bgToolA.status, 'failed');
    assert.equal(bgToolA.subagent?.status, 'failed');

    const stale = reconcileStaleRunningTasks(tracker, { liveSessionIds: new Set(['other-live']), reason: 'disconnect', nowMs: 9_000 });
    assert.equal(stale.length, 1);
    assert.equal(bgToolB.status, 'failed');
    assert.equal(hasActiveBlockingBgTasks(tracker), false);
    assert.equal(listSettledBgTasks(tracker).length, 2);
  });

  it('streams byte-fragmented OSC 7 / OSC 9;4 sequences and sanitizes nested XML + ZWJ emoji titles (T117 + T119)', () => {
    const parser = new OscStreamParser();
    const cwdEvents = feedByteByByte(parser, '\x1b]7;file://localhost/tmp/wave%204/my%20app\x07');
    assert.deepEqual(cwdEvents, [{ type: 'cwd', cwd: '/tmp/wave 4/my app' }]);

    const progressSeq = [
      '\x1b]9;4;1;25\x07',
      '\x1b]9;4;2;80\x1b\\',
      '\x1b]9;4;3\x07',
      '\x1b]9;4;4;55\x1b\\',
      '\x1b]9;4;0\x07',
    ].join('');
    const progressEvents = feedByteByByte(parser, progressSeq);
    assert.deepEqual(progressEvents, [
      { type: 'progress', progress: { state: 'normal', progress: 25 } },
      { type: 'progress', progress: { state: 'error', progress: 80 } },
      { type: 'progress', progress: { state: 'indeterminate', progress: null } },
      { type: 'progress', progress: { state: 'paused', progress: 55 } },
      { type: 'progress', progress: { state: 'hidden', progress: null } },
    ]);

    const overflowRecovery = `\x1b]7;file:///tmp/${'x'.repeat(MAX_OSC_BUFFER_BYTES + 128)}\x07\x1b]2;Clean Recovery\x07`;
    assert.deepEqual(feedByteByByte(parser, overflowRecovery), [{ type: 'title', title: 'Clean Recovery' }]);

    const nestedTitle = [
      '[MBot Context] conv=conv-1',
      '<group_blackboard mode="delta"><epoch_handoff>old context</epoch_handoff></group_blackboard>',
      '<group_roster>members</group_roster>',
      '<task_brief>dispatch</task_brief>',
      '<USER_REQUEST>👨‍👩‍👧‍👦 Family Sync 🚀✨</USER_REQUEST>',
    ].join('\n');
    assert.equal(sanitizeImportedSessionTitle(nestedTitle, 'fallback-id'), '👨‍👩‍👧‍👦 Family Sync 🚀✨');

    const truncatedZwj = sanitizeImportedSessionTitle(nestedTitle, 'fallback-id', 5);
    assert.equal(truncatedZwj, '👨‍👩‍👧‍👦 Fa…');
    assert.equal(sanitizeImportedSessionTitle('👨‍👩‍👧‍👦🚀✨', 'fallback-id', 2), '👨‍👩‍👧‍👦…');
    assert.equal(sanitizeImportedSessionTitle('<group_blackboard>unclosed garbage', 'fallback-id'), 'fallback-id');
  });
});
