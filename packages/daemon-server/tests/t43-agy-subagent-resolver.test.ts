/**
 * Purpose: Unit and HTTP integration tests for Track T43 AGY native subagent disk transcript resolver and route.
 * Context: Covers descriptor fast path, JSONL schema parsing, >2MB tail cap, path-traversal guard, and POST /api/subagents/agy-session.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t43-agy-subagent-resolver.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  parseAgySubagentTranscriptJsonl,
  resolveAgySubagentSession,
} from '../src/imports/agy-subagent-resolver.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t43-agy-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[], trailingIncomplete = ''): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n' + trailingIncomplete;
  fs.writeFileSync(filePath, body, 'utf8');
}

function writeDescriptor(
  rootDir: string,
  parentId: string,
  childId: string,
  descriptor: { typeName?: string; role?: string },
  state = 'SUBAGENT_STATE_COMPLETED',
): string {
  const filePath = path.join(rootDir, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ conversationId: childId, subagentDescriptor: descriptor, state }),
    'utf8',
  );
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T43 AGY native subagent resolver', () => {
  it('resolves child conversationId via descriptor JSON fast path (exact & [job_id] prefix match)', () => {
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const parentId = 'parent-conv-1';
    const childExact = 'child-exact-111';
    const childPrefix = 'child-prefix-222';

    writeDescriptor(agyRoot, parentId, childExact, { typeName: 'lo-scout', role: 'lo-scout · Recon' });
    writeJsonl(path.join(agyRoot, 'brain', childExact, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T01:00:00Z', content: 'Recon exact' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-08T01:00:05Z', model: 'gemini-3-flash', content: 'Exact done' },
    ]);

    writeDescriptor(agyRoot, parentId, childPrefix, { typeName: 'lo-implementer', role: '[t43-lane-1] Implement resolver' });
    writeJsonl(path.join(agyRoot, 'brain', childPrefix, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T01:01:00Z', content: 'Implement resolver' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-08T01:01:10Z', model: 'gemini-4-hydrogen', content: 'Prefix done' },
    ]);

    const exactSnap = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: 'lo-scout · Recon',
      agyRoots: [agyRoot],
    });
    assert.equal(exactSnap.available, true);
    assert.equal(exactSnap.childConversationId, childExact);
    assert.equal(exactSnap.finalOutput, 'Exact done');
    assert.equal(exactSnap.model, 'gemini-3-flash');

    const prefixSnap = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: '[t43-lane-1] Worker lane',
      agyRoots: [agyRoot],
    });
    assert.equal(prefixSnap.available, true);
    assert.equal(prefixSnap.childConversationId, childPrefix);
    assert.equal(prefixSnap.finalOutput, 'Prefix done');
  });

  it('falls back to promptSnippet scan in USER_INPUT when no descriptor matches', () => {
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const childId = 'child-prompt-fallback-99';
    const promptText = 'Analyze multi-account isolation invariants across daemon-server and web-ui carefully.';
    writeJsonl(path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T02:00:00Z', content: promptText },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-08T02:00:08Z', model: 'gemini-3-flash', content: 'Fallback matched' },
    ]);

    const snap = resolveAgySubagentSession({
      promptSnippet: '  Analyze   multi-account isolation invariants across daemon-server and web-ui carefully. ',
      agyRoots: [agyRoot],
    });
    assert.equal(snap.available, true);
    assert.equal(snap.childConversationId, childId);
    assert.equal(snap.prompt, promptText);
    assert.equal(snap.finalOutput, 'Fallback matched');
  });

  it('parses USER_INPUT, PLANNER_RESPONSE, GENERIC DONE/ERROR correlation, and caps finalOutput at 12,000 chars', () => {
    const hugeOutput = 'A'.repeat(15_000);
    const hugeToolOut = 'B'.repeat(5_500);
    const lines = [
      { type: 'USER_INPUT', created_at: '2026-12-08T03:00:00Z', content: 'Inspect repo and run tests' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T03:00:02Z',
        model: 'gemini-4-hydrogen-tiered-high',
        thinking: 'Checking files first',
        tool_calls: [
          { id: 'tc_1', name: 'read_file', args: { Path: '/tmp/a.ts' } },
          { id: 'tc_2', name: 'run_command', arguments: { CommandLine: 'npm test', toolSummary: 'Run test suite' } },
        ],
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-08T03:00:04Z',
        content: `Created At: 2026-12-08T03:00:02Z\nCompleted At: 2026-12-08T03:00:04Z\n${hugeToolOut}`,
      },
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-08T03:00:06Z',
        error: 'Exit code 1',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T03:00:10Z',
        model: 'gemini-4-hydrogen-tiered-high',
        thought: 'Summarizing failure and output',
        response: hugeOutput,
      },
    ];
    const parsed = parseAgySubagentTranscriptJsonl(lines.map((l) => JSON.stringify(l)).join('\n'), {
      mtimeMs: 1000,
      nowMs: 60_000,
    });
    assert.equal(parsed.prompt, 'Inspect repo and run tests');
    assert.equal(parsed.model, 'gemini-4-hydrogen-tiered-high');
    assert.equal(parsed.startedAt, '2026-12-08T03:00:00Z');
    assert.equal(parsed.completedAt, '2026-12-08T03:00:10Z');
    assert.equal(parsed.durationMs, 10_000);
    assert.match(parsed.thinking ?? '', /Checking files first/);
    assert.match(parsed.thinking ?? '', /Summarizing failure and output/);
    assert.equal(parsed.toolCalls.length, 2);
    assert.equal(parsed.toolCalls[0].toolCallId, 'tc_1');
    assert.equal(parsed.toolCalls[0].status, 'completed');
    assert.equal((parsed.toolCalls[0].output ?? '').length, 4_000);
    assert.equal(parsed.toolCalls[1].toolCallId, 'tc_2');
    assert.equal(parsed.toolCalls[1].summary, 'Run test suite');
    assert.equal(parsed.toolCalls[1].status, 'failed');
    assert.equal(parsed.toolCalls[1].output, 'Exit code 1');
    assert.equal(parsed.finalOutput?.length, 12_000);
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.isLikelyRunning, false);

    const failedParsed = parseAgySubagentTranscriptJsonl(
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:00:00Z', tool_calls: [{ name: 'run_command', args: {} }] }),
        JSON.stringify({ type: 'GENERIC', status: 'ERROR', created_at: '2026-12-08T03:00:02Z', error: 'Boom' }),
      ].join('\n'),
    );
    assert.equal(failedParsed.status, 'failed');
    assert.equal(failedParsed.toolCalls[0].status, 'failed');
  });

  it('reads bounded >2MB tail cleanly without crashing and drops partial first line', () => {
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const parentId = 'parent-huge';
    const childId = 'child-huge-2mb';
    writeDescriptor(agyRoot, parentId, childId, { role: 'huge-worker' });
    const logPath = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    const padLine = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T04:00:00Z',
      thinking: 'X'.repeat(4000),
    }) + '\n';
    const repeatCount = Math.ceil((2.3 * 1024 * 1024) / padLine.length);
    const fd = fs.openSync(logPath, 'w');
    try {
      for (let i = 0; i < repeatCount; i += 1) fs.writeSync(fd, padLine);
      fs.writeSync(
        fd,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T04:05:00Z',
          model: 'gemini-4-neon',
          content: 'Tail survived cleanly',
        }) + '\n',
      );
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(fs.statSync(logPath).size > 2 * 1024 * 1024);

    const snap = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: 'huge-worker',
      agyRoots: [agyRoot],
    });
    assert.equal(snap.available, true);
    assert.equal(snap.finalOutput, 'Tail survived cleanly');
    assert.equal(snap.model, 'gemini-4-neon');
  });

  it('rejects path-traversal segments and symlink escapes outside owning root', () => {
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(agyRoot, 'brain'), { recursive: true });

    const badParent = resolveAgySubagentSession({
      parentExternalSessionId: '../../etc',
      roleLabel: 'evil',
      agyRoots: [agyRoot],
    });
    assert.equal(badParent.available, false);
    assert.match(badParent.reason ?? '', /Invalid/);

    const badAccount = resolveAgySubagentSession({
      agyAccountId: '../outside',
      roleLabel: 'evil',
      stateDir: root,
    });
    assert.equal(badAccount.available, false);
    assert.match(badAccount.reason ?? '', /Invalid/);

    const secretOutside = path.join(root, 'outside-secret.jsonl');
    fs.writeFileSync(secretOutside, JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'LEAKED' }) + '\n', 'utf8');
    const parentId = 'parent-sym';
    const childId = 'child-sym';
    writeDescriptor(agyRoot, parentId, childId, { role: 'sym-role' });
    const logsDir = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.symlinkSync(secretOutside, path.join(logsDir, 'transcript.jsonl'));

    const symSnap = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: 'sym-role',
      agyRoots: [agyRoot],
    });
    assert.equal(symSnap.available, false);
  });

  it('serves POST /api/subagents/agy-session with SQLite partner_thread_sessions auto-fill and Zod validation', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const accountId = 'agy-acc-1';
    const agyRoot = path.join(stateDir, 'engines', 'antigravity', 'accounts', accountId, '.gemini', 'antigravity-cli');
    const parentExtId = 'parent-ext-http';
    const childId = 'child-ext-http';

    writeDescriptor(agyRoot, parentExtId, childId, { typeName: 'lo-implementer', role: '[t43] Route Test' });
    writeJsonl(path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T05:00:00Z', content: 'Run HTTP test' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-08T05:00:04Z', model: 'gemini-3-flash', content: 'AGY HTTP OK' },
    ]);

    const store = new DaemonSqliteStore(':memory:');
    store.createConversation({
      id: 'conv-t43',
      kind: 'dm',
      title: 'T43 Conv',
      replyMode: 'all',
      cwd: root,
      keepAlive: false,
      members: [],
      createdAt: '2026-12-08T05:00:00Z',
      updatedAt: '2026-12-08T05:00:00Z',
    });
    store.upsertPartnerScopeSession({
      conversationId: 'conv-t43',
      threadId: null,
      partnerId: 'p1',
      harness: 'agy',
      daemonSessionId: 'ds-1',
      externalSessionId: parentExtId,
      agyAccountId: accountId,
      runtimeEpochSha256: 'epoch-1',
      updatedAt: '2026-12-08T05:00:00Z',
    });

    const mockFacade = {
      getSettings: () => ({ defaultCwd: root }),
      store,
      engineService: { agyAccountPool: { stateDir } },
    } as unknown as DaemonServiceFacade;
    const server = createDaemonHttpServer(mockFacade, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    try {
      const okRes = await fetch(`${addr.baseUrl}/api/subagents/agy-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'conv-t43', roleLabel: '[t43] Route Test' }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        data: { available: boolean; childConversationId?: string; accountId?: string; finalOutput?: string; status?: string };
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.data.available, true);
      assert.equal(okBody.data.childConversationId, childId);
      assert.equal(okBody.data.accountId, accountId);
      assert.equal(okBody.data.finalOutput, 'AGY HTTP OK');
      assert.equal(okBody.data.status, 'completed');

      const badRes = await fetch(`${addr.baseUrl}/api/subagents/agy-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 12345 }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await server.stop();
      store.close();
    }
  });

  it('resolves historical AGY subagent sessions via messageId trajectoryRef and session_epochs fallback after epoch rollover', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const accountId = 'agy-acc-hist';
    const agyRoot = path.join(stateDir, 'engines', 'antigravity', 'accounts', accountId, '.gemini', 'antigravity-cli');
    const oldParentExtId = 'parent-ext-old-epoch';
    const newParentExtId = 'parent-ext-new-epoch';
    const childId = 'child-ext-old-epoch';

    writeDescriptor(agyRoot, oldParentExtId, childId, { typeName: 'lead-code', role: 'Backend Historical Worker' });
    writeJsonl(path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-09T04:04:00Z', content: 'Run historical worker' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-09T04:05:00Z', model: 'gemini-3-flash', content: 'HISTORICAL_AGY_OK' },
    ]);

    const store = new DaemonSqliteStore(':memory:');
    store.createConversation({
      id: 'conv-t43-hist',
      kind: 'group',
      title: 'T43 Historical Group',
      replyMode: 'lead',
      cwd: root,
      keepAlive: true,
      members: [],
      createdAt: '2026-12-09T04:00:00Z',
      updatedAt: '2026-12-09T04:00:00Z',
    });
    // Current active session has rolled over to a newer epoch
    store.upsertPartnerScopeSession({
      conversationId: 'conv-t43-hist',
      threadId: null,
      partnerId: 'lead-orchestrator',
      harness: 'agy',
      daemonSessionId: 'ds-new',
      externalSessionId: newParentExtId,
      agyAccountId: accountId,
      runtimeEpochSha256: 'epoch-new',
      updatedAt: '2026-12-10T10:00:00Z',
    });
    const histMsg = store.appendMessage({
      streamSeq: 1,
      conversationId: 'conv-t43-hist',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead-orchestrator',
      content: 'Historical subagent dispatch',
      meta: {
        trajectoryRef: {
          harness: 'agy',
          externalSessionId: oldParentExtId,
          agyAccountId: accountId,
        },
      },
      createdAt: '2026-12-09T04:05:00Z',
    });
    store.database
      .prepare('INSERT INTO session_epochs (id, conversation_id, partner_id, epoch_no, external_session_id, harness, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ep-old', 'conv-t43-hist', 'lead-orchestrator', 1, oldParentExtId, 'agy', 'closed', '2026-12-09T04:00:00Z');

    const mockFacade = {
      getSettings: () => ({ defaultCwd: root }),
      store,
      engineService: { agyAccountPool: { stateDir } },
    } as unknown as DaemonServiceFacade;
    const server = createDaemonHttpServer(mockFacade, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    try {
      // 1. Direct lookup via messageId resolves oldParentExtId immediately
      const byMsgRes = await fetch(`${addr.baseUrl}/api/subagents/agy-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'conv-t43-hist', messageId: histMsg.message.id, roleLabel: 'Backend Historical Worker' }),
      });
      assert.equal(byMsgRes.status, 200);
      const byMsgBody = (await byMsgRes.json()) as { ok: boolean; data: { available: boolean; childConversationId?: string; finalOutput?: string } };
      assert.equal(byMsgBody.data.available, true);
      assert.equal(byMsgBody.data.childConversationId, childId);
      assert.equal(byMsgBody.data.finalOutput, 'HISTORICAL_AGY_OK');

      // 2. Even without messageId, session_epochs fallback finds oldParentExtId
      const byEpochRes = await fetch(`${addr.baseUrl}/api/subagents/agy-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'conv-t43-hist', roleLabel: 'Backend Historical Worker' }),
      });
      assert.equal(byEpochRes.status, 200);
      const byEpochBody = (await byEpochRes.json()) as { ok: boolean; data: { available: boolean; childConversationId?: string; finalOutput?: string } };
      assert.equal(byEpochBody.data.available, true);
      assert.equal(byEpochBody.data.childConversationId, childId);
      assert.equal(byEpochBody.data.finalOutput, 'HISTORICAL_AGY_OK');
    } finally {
      await server.stop();
      store.close();
    }
  });
});
