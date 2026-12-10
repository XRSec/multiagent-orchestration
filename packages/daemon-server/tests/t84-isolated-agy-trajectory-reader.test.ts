/**
 * Purpose: Unit and integration tests for T84 isolated Antigravity account pool trajectory discovery and safe inline fallback.
 * Context: Verifies stateDir-based AGY accounts/home scanning, HTTP /api/messages/:id/trajectory resolution, and buildCompletedTurnMeta disk-readability guards.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t84-isolated-agy-trajectory-reader.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:assert/strict, and node:sqlite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HarnessSessionHandle, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonServiceFacade, DaemonStreamEnvelope, ListMessagesInput } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  buildCompletedTurnMeta,
  TrajectoryCacheReader,
  type MessageTrajectoryReadResult,
  type MessageTrajectoryRef,
  type SessionTrajectoryReadResult,
} from '../src/imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../src/imports/types.ts';
import { createScopeTurnEventHandler } from '../src/orchestrator/scope-turn-handler.ts';

function writeIsolatedAgyTranscript(
  variantRootDir: string,
  sessionId: string,
  lines: readonly Record<string, unknown>[],
): string {
  const filePath = path.join(variantRootDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return filePath;
}

function makeAgyTranscriptLines(thinking: string, command: string, reply: string): Record<string, unknown>[] {
  return [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-09T10:00:00.000Z', content: 'Inspect isolated session' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-09T10:00:01.000Z',
      thinking,
      tool_calls: [{ name: 'run_command', args: { CommandLine: command } }],
      content: reply,
    },
  ];
}

function createMinimalHttpFacade(store: DaemonSqliteStore): DaemonServiceFacade {
  return {
    store,
    getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    listConversations: () => store.listConversations(),
    getConversation: (id: string) => store.getConversation(id),
    listMessages: (input: ListMessagesInput) => store.listMessages(input),
    listPendingPermissions: (cid?: string) => store.listPendingPermissionTickets(cid),
    listThreads: (cid: string) => store.listThreads(cid),
    subscribeStream: () => () => {},
    close: async () => {},
  } as unknown as DaemonServiceFacade;
}

test('TrajectoryCacheReader discovers isolated AGY accounts and home transcripts under stateDir and serves HTTP routes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t84-agy-'));
  const stateDir = path.join(tmpRoot, 'state');
  const emptyDir = path.join(tmpRoot, 'empty-gemini');
  fs.mkdirSync(emptyDir, { recursive: true });

  const sessionId1 = 'agy-acc1-session';
  const sessionId2 = 'agy-home-session';
  const accountCliDir = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acc1', '.gemini', 'antigravity-cli');
  const homeCliDir = path.join(stateDir, 'engines', 'antigravity', 'home', '.gemini', 'antigravity-cli');
  writeIsolatedAgyTranscript(
    accountCliDir,
    sessionId1,
    makeAgyTranscriptLines('Thinking in isolated account pool', 'git status', 'Account pool reply'),
  );
  writeIsolatedAgyTranscript(
    homeCliDir,
    sessionId2,
    makeAgyTranscriptLines('Thinking in isolated home', 'ls -la', 'Home pool reply'),
  );

  const store = new DaemonSqliteStore(':memory:');
  const server = createDaemonHttpServer(createMinimalHttpFacade(store), {
    stateDir,
    importSourceRoots: { geminiRootDir: emptyDir },
  });
  try {
    const reader = new TrajectoryCacheReader({ roots: { stateDir, geminiRootDir: emptyDir } });
    const res1 = reader.readSessionTrajectory({ harness: 'agy', externalSessionId: sessionId1 });
    assert.equal(res1.available, true);
    assert.equal(res1.reason, undefined);
    assert.equal(res1.trajectory?.thinking, 'Thinking in isolated account pool');
    assert.equal(res1.trajectory?.toolCalls.length, 1);
    assert.equal(res1.trajectory?.toolCalls[0]?.toolName, 'run_command');

    const res2 = reader.readSessionTrajectory({ harness: 'agy', externalSessionId: sessionId2 });
    assert.equal(res2.available, true);
    assert.equal(res2.reason, undefined);
    assert.equal(res2.trajectory?.thinking, 'Thinking in isolated home');
    assert.equal(res2.trajectory?.toolCalls.length, 1);

    // Even when explicitAntigravityOnly would otherwise be true, stateDir must still be scanned.
    const explicitReader = new TrajectoryCacheReader({ roots: { stateDir, antigravityCliDir: emptyDir } });
    assert.equal(explicitReader.readSessionTrajectory({ harness: 'agy', externalSessionId: sessionId1 }).available, true);

    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_t84_http',
      kind: 'dm',
      title: 'Isolated AGY',
      replyMode: 'all',
      cwd: '/tmp/repo',
      keepAlive: true,
      dedicatedPartnerId: 'cindy',
      members: [{ conversationId: 'conv_t84_http', partnerId: 'cindy', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    store.appendMessage({
      id: 'msg_t84_acc1',
      streamSeq: 1,
      conversationId: 'conv_t84_http',
      senderKind: 'partner',
      senderId: 'cindy',
      content: 'Account pool reply',
      turnId: 'turn_1',
      meta: {
        trajectoryRef: { harness: 'agy', externalSessionId: sessionId1, turnId: 'turn_1', agyAccountId: 'agy-acc1' },
      },
    });
    store.appendMessage({
      id: 'msg_t84_home',
      streamSeq: 2,
      conversationId: 'conv_t84_http',
      senderKind: 'partner',
      senderId: 'cindy',
      content: 'Home pool reply',
      turnId: 'turn_2',
      meta: {
        trajectoryRef: { harness: 'agy', externalSessionId: sessionId2, turnId: 'turn_2' },
      },
    });

    const { baseUrl } = await server.start();
    const httpAcc = ((await (await fetch(`${baseUrl}/api/messages/msg_t84_acc1/trajectory`)).json()) as {
      data: MessageTrajectoryReadResult;
    }).data;
    assert.equal(httpAcc.available, true);
    assert.equal(httpAcc.source, 'raw_session');
    assert.equal(httpAcc.trajectory?.thinking, 'Thinking in isolated account pool');
    assert.equal(httpAcc.trajectory?.toolCalls.length, 1);

    const httpHome = ((await (await fetch(`${baseUrl}/api/messages/msg_t84_home/trajectory`)).json()) as {
      data: MessageTrajectoryReadResult;
    }).data;
    assert.equal(httpHome.available, true);
    assert.equal(httpHome.trajectory?.thinking, 'Thinking in isolated home');

    const sessRes = ((await (await fetch(`${baseUrl}/api/sessions/trajectory?harness=agy&externalSessionId=${sessionId1}`)).json()) as {
      data: SessionTrajectoryReadResult;
    }).data;
    assert.equal(sessRes.available, true);
    assert.equal(sessRes.turns[0]?.content, 'Account pool reply');
  } finally {
    await server.stop();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildCompletedTurnMeta enforces disk-readability guard, compact fallback, agyAccountId persistence, and subagent retention', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t84-meta-'));
  const stateDir = path.join(tmpRoot, 'state');
  const emptyDir = path.join(tmpRoot, 'empty-gemini');
  fs.mkdirSync(emptyDir, { recursive: true });

  const presentSessionId = 'agy-present-1';
  const accountCliDir = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acc1', '.gemini', 'antigravity-cli');
  writeIsolatedAgyTranscript(
    accountCliDir,
    presentSessionId,
    makeAgyTranscriptLines('Persisted thinking', 'pwd', 'Done'),
  );

  const nonSubagentTrajectory: MessageTrajectoryMeta = {
    thinking: 'Compact thinking',
    durationMs: 500,
    toolCalls: [
      {
        toolCallId: 'tc_big',
        canonicalName: 'bash',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'cat huge.log' },
        status: 'completed',
        output: 'z'.repeat(6000),
      },
    ],
  };

  const subagentTrajectory: MessageTrajectoryMeta = {
    thinking: 'Lead thinking',
    durationMs: 900,
    toolCalls: [
      ...nonSubagentTrajectory.toolCalls,
      {
        toolCallId: 'tc_sub',
        canonicalName: 'Agent',
        kind: 'native',
        toolName: 'Agent',
        arguments: { subagent_type: 'lo-worker' },
        status: 'completed',
        subagent: { agentId: 'sub_1', subagentType: 'lo-worker', depth: 1, status: 'completed', finalOutput: 'Subagent done' },
      },
    ],
  };

  try {
    const dedicatedStore = {
      getConversation: () => ({ cwd: '/repo', dedicatedPartnerId: 'cindy' }),
    };

    // 1) Raw transcript NOT on disk -> keeps compact embedded trajectory even for dedicatedPartnerId and truncates >4KB output.
    const fallbackMeta = buildCompletedTurnMeta({
      store: dedicatedStore,
      conversationId: 'conv_1',
      partnerId: 'cindy',
      harness: 'agy',
      externalSessionId: 'missing-agy-session',
      turnId: 'turn_missing',
      trajectory: nonSubagentTrajectory,
      agyAccountId: 'agy-acc1',
      roots: { stateDir, geminiRootDir: emptyDir },
    });
    const embeddedFallback = fallbackMeta.trajectory as MessageTrajectoryMeta | undefined;
    assert.ok(embeddedFallback);
    assert.equal(embeddedFallback.thinking, 'Compact thinking');
    const truncated = String(embeddedFallback.toolCalls[0]?.output ?? '');
    assert.ok(truncated.length < 4200 && truncated.endsWith('...[truncated]'));
    assert.equal((fallbackMeta.trajectoryRef as MessageTrajectoryRef).agyAccountId, 'agy-acc1');

    // 2) Raw transcript IS on disk under isolated stateDir and !hasSubagent -> omits embedded trajectory and persists agyAccountId.
    const omittedMeta = buildCompletedTurnMeta({
      store: dedicatedStore,
      conversationId: 'conv_1',
      partnerId: 'cindy',
      harness: 'agy',
      externalSessionId: presentSessionId,
      turnId: 'turn_present',
      trajectory: nonSubagentTrajectory,
      agyAccountId: 'agy-acc1',
      roots: { stateDir, geminiRootDir: emptyDir },
    });
    assert.equal(omittedMeta.trajectory, undefined);
    assert.equal((omittedMeta.trajectoryRef as MessageTrajectoryRef).agyAccountId, 'agy-acc1');

    // 3) hasSubagent === true -> retains compact embedded trajectory even when rawOnDisk is true.
    const retainedSubagentMeta = buildCompletedTurnMeta({
      store: dedicatedStore,
      conversationId: 'conv_1',
      partnerId: 'cindy',
      harness: 'agy',
      externalSessionId: presentSessionId,
      turnId: 'turn_sub',
      trajectory: subagentTrajectory,
      agyAccountId: 'agy-acc1',
      roots: { stateDir, geminiRootDir: emptyDir },
    });
    const retainedSub = retainedSubagentMeta.trajectory as MessageTrajectoryMeta | undefined;
    assert.ok(retainedSub);
    assert.equal(retainedSub.toolCalls.length, 2);
    assert.ok(String(retainedSub.toolCalls[0]?.output ?? '').endsWith('...[truncated]'));
    assert.equal(retainedSub.toolCalls[1]?.subagent?.finalOutput, 'Subagent done');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createScopeTurnEventHandler forwards stateDir and target.agyAccountId into buildCompletedTurnMeta', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t84-handler-'));
  const stateDir = path.join(tmpRoot, 'state');
  const emptyDir = path.join(tmpRoot, 'empty-gemini');
  fs.mkdirSync(emptyDir, { recursive: true });
  const extSessionId = 'agy-handler-present';
  writeIsolatedAgyTranscript(
    path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acc2', '.gemini', 'antigravity-cli'),
    extSessionId,
    makeAgyTranscriptLines('Handler thinking', 'echo hi', 'Handler reply'),
  );

  const store = new DaemonSqliteStore(':memory:');
  try {
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_t84_handler',
      kind: 'dm',
      title: 'Handler',
      replyMode: 'all',
      cwd: '/tmp/repo',
      keepAlive: true,
      dedicatedPartnerId: 'cindy',
      members: [{ conversationId: 'conv_t84_handler', partnerId: 'cindy', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    let seq = 1;
    const handler = createScopeTurnEventHandler({
      store,
      trajectoryRoots: { stateDir, geminiRootDir: emptyDir },
      emitStreamEvent: (input): DaemonStreamEnvelope => ({
        seq: seq++,
        timestamp: input.timestamp ?? now,
        conversationId: input.conversationId,
        threadId: input.threadId,
        payload: input.payload,
      }),
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: seq++ }),
      onTurnSettled: () => {},
    });

    const target = {
      scopeKey: 'conv_t84_handler::main::cindy',
      conversationId: 'conv_t84_handler',
      threadId: null,
      partnerId: 'cindy',
      harness: 'agy' as const,
      agyAccountId: 'agy-acc2',
      activeTurn: null,
      handle: {
        sessionId: 'ds_t84',
        externalSessionId: extSessionId,
        snapshot: { runtimeEpochSha256: 'sha_t84' },
        getState: () => ({ latestSeq: 1 }),
      } as unknown as HarnessSessionHandle,
    };

    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_t84', turnId: 't_h1', partnerId: 'cindy', timestamp: '2026-12-09T10:00:00.000Z', kind: 'turn_started', promptText: 'hi' },
      { seq: 2, sessionId: 'ds_t84', turnId: 't_h1', partnerId: 'cindy', timestamp: '2026-12-09T10:00:01.000Z', kind: 'text_delta', delta: 'Handler reply' },
      { seq: 3, sessionId: 'ds_t84', turnId: 't_h1', partnerId: 'cindy', timestamp: '2026-12-09T10:00:02.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    for (const ev of events) handler(target, ev);

    const msgs = store.listMessages({ conversationId: 'conv_t84_handler' });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.meta?.trajectory, undefined);
    assert.deepEqual(msgs[0]?.meta?.trajectoryRef, {
      harness: 'agy',
      externalSessionId: extSessionId,
      turnId: 't_h1',
      cwd: '/tmp/repo',
      agyAccountId: 'agy-acc2',
    });
  } finally {
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
