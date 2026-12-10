/**
 * Purpose: Integration and unit tests for Phase 9 dedicated partner chats, reverse cursor pagination, lightweight trajectoryRef, and LRU raw trajectory reader.
 * Context: Verifies schema migration, SQLite/HTTP pagination, scope-turn-handler meta compaction, and TrajectoryCacheReader cache invalidation/eviction.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/phase9-partner-chat-trajectory.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:sqlite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { HarnessSessionHandle, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import type {
  ChatMessageRecord,
  CreateConversationInput,
  DaemonServiceFacade,
  DaemonStreamEnvelope,
  ListMessagesInput,
  MessagesPageResult,
} from '../src/contracts.ts';
import { initializeDatabase } from '../src/db/schema.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { TrajectoryCacheReader, type MessageTrajectoryReadResult, type SessionTrajectoryReadResult } from '../src/imports/trajectory-cache-reader.ts';
import { createScopeTurnEventHandler } from '../src/orchestrator/scope-turn-handler.ts';

function writeClaudeSessionJsonl(filePath: string, lines: readonly Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

function writeAgyTranscriptJsonl(geminiRoot: string, sessionId: string, lines: readonly Record<string, unknown>[]): string {
  const filePath = path.join(geminiRoot, 'antigravity', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return filePath;
}

function makeSampleClaudeLines(sessionId: string, assistantText: string, extraTurn = false): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [
    { type: 'user', sessionId, cwd: '/tmp/proj', uuid: 'u1', timestamp: '2026-12-04T10:00:00.000Z', message: { role: 'user', content: 'Inspect foo.ts' } },
    {
      type: 'assistant', sessionId, uuid: 'a1', timestamp: '2026-12-04T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tc1', name: 'Read', input: { file_path: '/tmp/proj/foo.ts' } },
          { type: 'text', text: assistantText },
        ],
      },
    },
    {
      type: 'user', sessionId, uuid: 'u2', timestamp: '2026-12-04T10:00:02.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'export const x = 1;', is_error: false }] },
    },
  ];
  if (extraTurn) {
    rows.push(
      { type: 'user', sessionId, uuid: 'u3', timestamp: '2026-12-04T10:01:00.000Z', message: { role: 'user', content: 'Run check' } },
      { type: 'assistant', sessionId, uuid: 'a2', timestamp: '2026-12-04T10:01:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Second turn done' }] } },
    );
  }
  return rows;
}

function createMinimalHttpFacade(store: DaemonSqliteStore): DaemonServiceFacade {
  return {
    store,
    getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    listConversations: () => store.listConversations(),
    getConversation: (id: string) => store.getConversation(id),
    createConversation: async (input: CreateConversationInput) => store.createConversation({
      id: input.id ?? `conv_${Date.now()}`, kind: input.kind, title: input.title,
      replyMode: input.replyMode ?? 'all', cwd: input.cwd, keepAlive: input.keepAlive ?? true,
      dedicatedPartnerId: input.dedicatedPartnerId ?? null,
      members: (input.members ?? []).map((m, i: number) => ({
        conversationId: input.id ?? '', partnerId: m.partnerId, harness: m.harness ?? 'claude-code',
        role: m.role ?? 'specialist', position: i, lastSeenSeq: 0,
      })),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }),
    listMessages: (input: ListMessagesInput) => store.listMessages(input),
    listPendingPermissions: (cid?: string) => store.listPendingPermissionTickets(cid),
    listThreads: (cid: string) => store.listThreads(cid),
    subscribeStream: () => () => {},
    close: async () => {},
  } as unknown as DaemonServiceFacade;
}

test('dedicatedPartnerId schema migration, persistence, and HTTP filtering', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE conversations (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, reply_mode TEXT NOT NULL,
    cwd TEXT NOT NULL, keep_alive INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
  initializeDatabase(db);
  const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name?: string }>;
  assert.ok(cols.some((c) => c.name === 'dedicated_partner_id'));
  db.close();

  const store = new DaemonSqliteStore(':memory:');
  const facade = createMinimalHttpFacade(store);
  const server = createDaemonHttpServer(facade);
  const { baseUrl } = await server.start();
  try {
    const res1 = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'conv_ded', kind: 'dm', title: 'Cindy Private', cwd: '/tmp',
        dedicatedPartnerId: 'cindy',
        members: [{ partnerId: 'cindy', harness: 'claude-code', role: 'lead' }],
      }),
    });
    assert.equal(res1.status, 201);
    const json1 = (await res1.json()) as { ok: boolean; data: { dedicatedPartnerId: string | null } };
    assert.equal(json1.data.dedicatedPartnerId, 'cindy');

    await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'conv_normal', kind: 'dm', title: 'Normal Task', cwd: '/tmp',
        members: [{ partnerId: 'cindy', harness: 'claude-code', role: 'lead' }],
      }),
    });

    const filteredRes = await fetch(`${baseUrl}/api/conversations?dedicatedPartnerId=cindy`);
    const filteredJson = (await filteredRes.json()) as { data: Array<{ id: string }> };
    assert.deepEqual(filteredJson.data.map((c) => c.id), ['conv_ded']);

    const excludedRes = await fetch(`${baseUrl}/api/conversations?excludeDedicated=1`);
    const excludedJson = (await excludedRes.json()) as { data: Array<{ id: string }> };
    assert.deepEqual(excludedJson.data.map((c) => c.id), ['conv_normal']);
  } finally {
    await server.stop();
    store.close();
  }
});

test('reverse cursor pagination returns latest page, beforeRowId pages, and preserves legacy array response', async () => {
  const store = new DaemonSqliteStore(':memory:');
  const now = new Date().toISOString();
  store.createConversation({
    id: 'conv_page', kind: 'dm', title: 'Paginated', replyMode: 'all', cwd: '/tmp', keepAlive: true,
    members: [{ conversationId: 'conv_page', partnerId: 'p1', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now, updatedAt: now,
  });

  const ids: number[] = [];
  for (let i = 1; i <= 12; i += 1) {
    const res = store.appendMessage({
      id: `m_${i}`, streamSeq: i, conversationId: 'conv_page', senderKind: i % 2 === 1 ? 'user' : 'partner',
      senderId: i % 2 === 1 ? 'user' : 'p1', content: `Message ${i}`,
    });
    ids.push(res.message.rowId);
  }
  const thread = store.createThread({ id: 'thr_1', conversationId: 'conv_page', threadRootId: 'm_1', title: 'T1' });
  store.appendMessage({
    id: 'm_thr', streamSeq: 99, conversationId: 'conv_page', threadId: thread.id,
    senderKind: 'user', senderId: 'user', content: 'Thread msg',
  });

  const server = createDaemonHttpServer(createMinimalHttpFacade(store));
  const { baseUrl } = await server.start();
  try {
    const p1Res = await fetch(`${baseUrl}/api/conversations/conv_page/messages?latest=1&limit=5`);
    const p1 = ((await p1Res.json()) as { data: MessagesPageResult }).data;
    assert.equal(p1.hasMore, true);
    assert.deepEqual(p1.messages.map((m) => m.id), ['m_8', 'm_9', 'm_10', 'm_11', 'm_12']);
    assert.equal(p1.oldestRowId, ids[7]);
    assert.equal(p1.newestRowId, ids[11]);

    const p2Res = await fetch(`${baseUrl}/api/conversations/conv_page/messages?beforeRowId=${p1.oldestRowId}&limit=5`);
    const p2 = ((await p2Res.json()) as { data: MessagesPageResult }).data;
    assert.equal(p2.hasMore, true);
    assert.deepEqual(p2.messages.map((m) => m.id), ['m_3', 'm_4', 'm_5', 'm_6', 'm_7']);

    const p3Res = await fetch(`${baseUrl}/api/conversations/conv_page/messages?beforeRowId=${p2.oldestRowId}&limit=5`);
    const p3 = ((await p3Res.json()) as { data: MessagesPageResult }).data;
    assert.equal(p3.hasMore, false);
    assert.deepEqual(p3.messages.map((m) => m.id), ['m_1', 'm_2']);

    const legacyRes = await fetch(`${baseUrl}/api/conversations/conv_page/messages?afterRowId=0`);
    const legacy = ((await legacyRes.json()) as { data: ChatMessageRecord[] }).data;
    assert.ok(Array.isArray(legacy));
    assert.equal(legacy.length, 12);
  } finally {
    await server.stop();
    store.close();
  }
});

test('turn_completed stores verbatim content, processSummary, and trajectoryRef while omitting giant trajectory for dedicated chat', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-phase9-turn-'));
  const claudeProjectsDir = path.join(tmpDir, 'claude-projects');
  const store = new DaemonSqliteStore(':memory:');
  try {
    writeClaudeSessionJsonl(
      path.join(claudeProjectsDir, 'proj-demo', 'ext-claude-turn.jsonl'),
      makeSampleClaudeLines('ext-claude-turn', 'Final verbatim answer'),
    );
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_ded_turn', kind: 'dm', title: 'Dedicated', replyMode: 'all', cwd: '/repo/demo',
      keepAlive: true, dedicatedPartnerId: 'cindy',
      members: [{ conversationId: 'conv_ded_turn', partnerId: 'cindy', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    new EpochStore(store.db).ensureActiveEpoch('conv_ded_turn', 'cindy', 0, 'claude-code');

    const emitted: DaemonStreamEnvelope[] = [];
    let seq = 1;
    const handler = createScopeTurnEventHandler({
      store,
      trajectoryRoots: { claudeProjectsDir },
      emitStreamEvent: (input) => {
        const env: DaemonStreamEnvelope = { seq: seq++, timestamp: input.timestamp ?? now, conversationId: input.conversationId, threadId: input.threadId, payload: input.payload };
        emitted.push(env);
        return env;
      },
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: seq++ }),
      onTurnSettled: () => {},
    });

    const target = {
      scopeKey: 'conv_ded_turn::main::cindy', conversationId: 'conv_ded_turn', threadId: null,
      partnerId: 'cindy', harness: 'claude-code' as const, activeTurn: null,
      handle: {
        sessionId: 'ds_1', externalSessionId: 'ext-claude-turn',
        snapshot: { runtimeEpochSha256: 'sha_1' }, getState: () => ({ latestSeq: 1 }),
      } as unknown as HarnessSessionHandle,
    };

    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:00.000Z', kind: 'turn_started', promptText: 'check' },
      {
        seq: 2, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:00.200Z', kind: 'tool_call',
        call: { toolCallId: 'c1', canonicalName: 'read_file', kind: 'native', toolName: 'Read', status: 'running', arguments: { file_path: 'a.ts' } },
      },
      {
        seq: 3, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:00.400Z', kind: 'tool_call_update',
        call: { toolCallId: 'c1', canonicalName: 'read_file', kind: 'native', toolName: 'Read', status: 'completed', arguments: {}, output: 'ok' },
      },
      {
        seq: 4, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:00.600Z', kind: 'tool_call',
        call: { toolCallId: 'c2', canonicalName: 'bash', kind: 'native', toolName: 'Bash', status: 'failed', arguments: { command: 'npm test' } },
      },
      { seq: 5, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:00.800Z', kind: 'text_delta', delta: 'Final verbatim answer' },
      { seq: 6, sessionId: 'ds_1', turnId: 't_1', partnerId: 'cindy', timestamp: '2026-12-04T10:00:01.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    for (const ev of events) handler(target, ev);

    assert.equal(emitted.filter((e) => e.payload.type === 'turn_event').length, 6);
    const msgs = store.listMessages({ conversationId: 'conv_ded_turn' });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, 'Final verbatim answer');
    assert.equal(msgs[0].meta?.trajectory, undefined);
    assert.deepEqual(msgs[0].meta?.trajectoryRef, {
      harness: 'claude-code', externalSessionId: 'ext-claude-turn', turnId: 't_1', epochNo: 0, cwd: '/repo/demo',
    });
    assert.deepEqual(msgs[0].meta?.processSummary, {
      filesRead: 1, commandsRun: 1, failedTools: 1, toolCount: 2, durationMs: 1000,
      label: '读了 1 个文件 · 运行 1 条命令 · 1 条失败',
    });
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TrajectoryCacheReader caches hits, invalidates on mtime/size changes, evicts LRU, and serves HTTP trajectory routes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-traj-'));
  const claudeProjectsDir = path.join(tmpRoot, 'claude-projects');
  const geminiRoot = path.join(tmpRoot, 'gemini');
  const claudeFile1 = path.join(claudeProjectsDir, 'proj-1', 'ext-c1.jsonl');
  const claudeFile2 = path.join(claudeProjectsDir, 'proj-1', 'ext-c2.jsonl');
  const claudeFile3 = path.join(claudeProjectsDir, 'proj-1', 'ext-c3.jsonl');
  writeClaudeSessionJsonl(claudeFile1, makeSampleClaudeLines('ext-c1', 'Done C1'));
  writeClaudeSessionJsonl(claudeFile2, makeSampleClaudeLines('ext-c2', 'Done C2'));
  writeClaudeSessionJsonl(claudeFile3, makeSampleClaudeLines('ext-c3', 'Done C3'));
  writeAgyTranscriptJsonl(geminiRoot, 'ext-agy-1', [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T10:00:00.000Z', content: 'Check AGY' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-04T10:00:01.000Z',
      thinking: 'Inspecting workspace',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      content: 'AGY reply',
    },
  ]);

  const roots = { claudeProjectsDir, geminiRootDir: geminiRoot };
  const reader = new TrajectoryCacheReader({ maxEntries: 2, roots });
  const store = new DaemonSqliteStore(':memory:');
  const server = createDaemonHttpServer(createMinimalHttpFacade(store), { importSourceRoots: roots });
  try {
    const first = reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c1' });
    assert.equal(first.available, true);
    assert.equal(first.cacheHit, false);
    assert.equal(first.trajectory?.toolCalls.length, 1);

    const second = reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c1' });
    assert.equal(second.cacheHit, true);

    // Mutate file size/mtime -> invalidates cache
    writeClaudeSessionJsonl(claudeFile1, makeSampleClaudeLines('ext-c1', 'Done C1', true));
    const afterUpdate = reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c1' });
    assert.equal(afterUpdate.cacheHit, false);
    assert.equal(afterUpdate.turns.length, 2);

    // LRU eviction: c2 added, c1 promoted, c3 added -> c2 evicted, c1 still cached
    reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c2' });
    assert.equal(reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c1' }).cacheHit, true);
    reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c3' });
    assert.equal(reader.size, 2);
    assert.equal(reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c1' }).cacheHit, true);
    assert.equal(reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'ext-c2' }).cacheHit, false);

    // AGY + missing file fallback
    const agyRes = reader.readSessionTrajectory({ harness: 'agy', externalSessionId: 'ext-agy-1' });
    assert.equal(agyRes.available, true);
    assert.equal(agyRes.turns[0]?.content, 'AGY reply');
    const missing = reader.readSessionTrajectory({ harness: 'claude-code', externalSessionId: 'non-existent' });
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'raw_session_not_found');

    // HTTP endpoints
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_http_traj', kind: 'dm', title: 'T', replyMode: 'all', cwd: '/tmp', keepAlive: true,
      dedicatedPartnerId: 'cindy',
      members: [{ conversationId: 'conv_http_traj', partnerId: 'cindy', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    store.appendMessage({
      id: 'msg_ref_1', streamSeq: 1, conversationId: 'conv_http_traj', senderKind: 'partner', senderId: 'cindy',
      content: 'Done C1', turnId: 'daemon_turn_1',
      meta: { trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-c1', turnId: 'daemon_turn_1' } },
    });
    store.appendMessage({
      id: 'msg_ref_missing', streamSeq: 2, conversationId: 'conv_http_traj', senderKind: 'partner', senderId: 'cindy',
      content: 'Missing raw', turnId: 'daemon_turn_2',
      meta: { trajectoryRef: { harness: 'claude-code', externalSessionId: 'gone-session', turnId: 'daemon_turn_2' } },
    });

    const { baseUrl } = await server.start();
    const msgTrajRes = await fetch(`${baseUrl}/api/messages/msg_ref_1/trajectory`);
    assert.equal(msgTrajRes.status, 200);
    const msgTraj = ((await msgTrajRes.json()) as { data: MessageTrajectoryReadResult }).data;
    assert.equal(msgTraj.available, true);
    assert.equal(msgTraj.trajectory?.toolCalls[0]?.toolName, 'Read');

    const missRes = await fetch(`${baseUrl}/api/messages/msg_ref_missing/trajectory`);
    const missTraj = ((await missRes.json()) as { data: MessageTrajectoryReadResult }).data;
    assert.equal(missTraj.available, false);
    assert.equal(missTraj.reason, 'raw_session_not_found');

    const sessRes = await fetch(`${baseUrl}/api/sessions/trajectory?harness=claude-code&externalSessionId=ext-c1`);
    assert.equal(sessRes.status, 200);
    const sessData = ((await sessRes.json()) as { data: SessionTrajectoryReadResult }).data;
    assert.equal(sessData.available, true);
    assert.equal(sessData.turns.length, 2);

    const notFoundRes = await fetch(`${baseUrl}/api/messages/unknown_msg/trajectory`);
    assert.equal(notFoundRes.status, 404);
  } finally {
    await server.stop();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
