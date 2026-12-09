/**
 * Purpose: Regression tests for Track T53 turn-segments in-place deduplication and AGY subagent status settlement/batch route.
 * Context: Verifies appendEventToSegments, TurnTrajectoryAccumulator, parseAgySubagentTranscriptJsonl, resolveAgySubagentSession, and POST /api/subagents/agy-status-batch.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t53-turn-segments-and-subagent-status.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { NormalizedToolCall, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import type { HttpRouteHelpers, RouteDef } from '../src/http/settings-partner-routes.ts';
import { buildSubagentSessionRoutes } from '../src/http/subagent-session-routes.ts';
import {
  parseAgySubagentTranscriptJsonl,
  resolveAgySubagentSession,
} from '../src/imports/agy-subagent-resolver.ts';
import { appendEventToSegments, type TurnTrajectorySegment } from '../src/orchestrator/turn-segments.ts';
import { TurnTrajectoryAccumulator } from '../src/orchestrator/turn-trajectory.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t53-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
}

function writeDescriptor(
  rootDir: string,
  parentId: string,
  childId: string,
  descriptor: { typeName?: string; role?: string },
): void {
  const filePath = path.join(rootDir, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ conversationId: childId, subagentDescriptor: descriptor, state: 'SUBAGENT_STATE_COMPLETED' }),
    'utf8',
  );
}

function makeToolCall(
  toolCallId: string,
  status: NormalizedToolCall['status'],
  output?: unknown,
): NormalizedToolCall {
  return {
    toolCallId,
    canonicalName: 'native:invoke_subagent',
    kind: 'native',
    toolName: 'invoke_subagent',
    arguments: { SubagentName: 'lo-implementer' },
    status,
    ...(output !== undefined ? { output } : {}),
  };
}

function makeTurnEvent(
  seq: number,
  timestamp: string,
  payload:
    | { kind: 'turn_started'; promptText: string }
    | { kind: 'text_delta'; delta: string }
    | { kind: 'thinking_delta'; delta: string }
    | { kind: 'tool_call'; call: NormalizedToolCall }
    | { kind: 'tool_call_update'; call: NormalizedToolCall },
): NormalizedTurnEvent {
  return {
    seq,
    sessionId: 'sess-t53',
    turnId: 'turn-t53',
    partnerId: 'partner-t53',
    timestamp,
    ...payload,
  };
}

function createRouteHarness(payload: unknown) {
  let capturedStatus = 0;
  let capturedBody: unknown;
  const routeDefs = new Map<string, RouteDef['handler']>();
  const helpers: HttpRouteHelpers = {
    route(method, pathSpec, handler) {
      routeDefs.set(`${method} ${pathSpec}`, handler);
      return { method, pattern: new RegExp(`^${pathSpec}$`), paramNames: [], handler };
    },
    sendJson(_res, status, body) {
      capturedStatus = status;
      capturedBody = body;
    },
    async readJsonBody() {
      return payload;
    },
    parseSchema(schema, raw) {
      return schema.parse(raw);
    },
  };
  return {
    helpers,
    async invoke(method: string, pathSpec: string) {
      const handler = routeDefs.get(`${method} ${pathSpec}`);
      assert.ok(handler, `Expected route ${method} ${pathSpec}`);
      await handler(
        { req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://127.0.0.1${pathSpec}`) },
        {},
      );
      return { status: capturedStatus, body: capturedBody };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T53 Suite 1: appendEventToSegments in-place tool_call_update deduplication', () => {
  it('updates existing tools segment in-place on late tool_call_update without appending trailing tools segment', () => {
    const events: NormalizedTurnEvent[] = [
      makeTurnEvent(1, '2026-12-08T08:00:00.000Z', {
        kind: 'tool_call',
        call: makeToolCall('tc_sub_1', 'pending'),
      }),
      makeTurnEvent(2, '2026-12-08T08:00:01.000Z', {
        kind: 'text_delta',
        delta: '已并行派出子代理。',
      }),
      makeTurnEvent(3, '2026-12-08T08:00:02.000Z', {
        kind: 'tool_call_update',
        call: makeToolCall('tc_sub_1', 'running'),
      }),
      makeTurnEvent(4, '2026-12-08T08:00:03.000Z', {
        kind: 'thinking_delta',
        delta: '核对最终交付结果。',
      }),
      makeTurnEvent(5, '2026-12-08T08:00:04.000Z', {
        kind: 'text_delta',
        delta: 'Track T53 已完成验收。',
      }),
      makeTurnEvent(6, '2026-12-08T08:00:05.000Z', {
        kind: 'tool_call_update',
        call: makeToolCall('tc_sub_1', 'completed', 'done'),
      }),
    ];

    let segments: TurnTrajectorySegment[] = [];
    for (const event of events) {
      segments = appendEventToSegments(segments, event);
    }

    assert.deepEqual(
      segments.map((seg) => seg.kind),
      ['tools', 'text', 'thinking', 'text'],
    );
    assert.equal(segments[0].kind, 'tools');
    assert.deepEqual(segments[0].callIds, ['tc_sub_1']);
    assert.equal(segments[0].startedAt, '2026-12-08T08:00:00.000Z');
    assert.equal(segments[0].updatedAt, '2026-12-08T08:00:05.000Z');
    assert.equal(segments[1].kind, 'text');
    assert.equal(segments[1].text, '已并行派出子代理。');
    assert.equal(segments[3].kind, 'text');
    assert.equal(segments[3].text, 'Track T53 已完成验收。');
  });

  it('merges consecutive text deltas and settles original tool status to completed in TurnTrajectoryAccumulator', () => {
    const acc = new TurnTrajectoryAccumulator();
    const events: NormalizedTurnEvent[] = [
      makeTurnEvent(1, '2026-12-08T08:01:00.000Z', { kind: 'turn_started', promptText: 'Check T53' }),
      makeTurnEvent(2, '2026-12-08T08:01:01.000Z', {
        kind: 'tool_call',
        call: makeToolCall('tc_sub_merge', 'pending'),
      }),
      makeTurnEvent(3, '2026-12-08T08:01:02.000Z', {
        kind: 'text_delta',
        delta: '正在处理中...',
      }),
      makeTurnEvent(4, '2026-12-08T08:01:03.000Z', {
        kind: 'tool_call_update',
        call: makeToolCall('tc_sub_merge', 'running'),
      }),
      makeTurnEvent(5, '2026-12-08T08:01:04.000Z', {
        kind: 'text_delta',
        delta: '最终结论：全部通过。',
      }),
      makeTurnEvent(6, '2026-12-08T08:01:05.000Z', {
        kind: 'tool_call_update',
        call: makeToolCall('tc_sub_merge', 'completed', 'verified'),
      }),
    ];

    for (const event of events) {
      acc.applyEvent(event);
    }

    const { trajectory } = acc.buildMeta('2026-12-08T08:01:06.000Z');
    assert.ok(trajectory.segments);
    assert.deepEqual(
      trajectory.segments.map((seg) => seg.kind),
      ['tools', 'text'],
    );
    assert.equal(trajectory.segments[0].kind, 'tools');
    assert.deepEqual(trajectory.segments[0].callIds, ['tc_sub_merge']);
    assert.equal(trajectory.segments[0].updatedAt, '2026-12-08T08:01:05.000Z');
    assert.equal(trajectory.segments[1].kind, 'text');
    assert.equal(trajectory.segments[1].text, '正在处理中...最终结论：全部通过。');
    assert.equal(trajectory.toolCalls?.length, 1);
    assert.equal(trajectory.toolCalls?.[0].toolCallId, 'tc_sub_merge');
    assert.equal(trajectory.toolCalls?.[0].status, 'completed');
    assert.equal(trajectory.toolCalls?.[0].output, 'verified');
  });

  it('creates a new tools segment for a genuinely new tool_call after text_delta and updates it in-place', () => {
    const events: NormalizedTurnEvent[] = [
      makeTurnEvent(1, '2026-12-08T08:02:00.000Z', {
        kind: 'tool_call',
        call: makeToolCall('tc_first', 'running'),
      }),
      makeTurnEvent(2, '2026-12-08T08:02:01.000Z', {
        kind: 'text_delta',
        delta: '第一阶段完成，继续下一步。',
      }),
      makeTurnEvent(3, '2026-12-08T08:02:02.000Z', {
        kind: 'tool_call',
        call: makeToolCall('tc_second', 'running'),
      }),
      makeTurnEvent(4, '2026-12-08T08:02:03.000Z', {
        kind: 'text_delta',
        delta: '全部结束。',
      }),
      makeTurnEvent(5, '2026-12-08T08:02:04.000Z', {
        kind: 'tool_call_update',
        call: makeToolCall('tc_second', 'completed'),
      }),
    ];

    let segments: TurnTrajectorySegment[] = [];
    for (const event of events) {
      segments = appendEventToSegments(segments, event);
    }

    assert.deepEqual(
      segments.map((seg) => seg.kind),
      ['tools', 'text', 'tools', 'text'],
    );
    assert.equal(segments[0].kind, 'tools');
    assert.deepEqual(segments[0].callIds, ['tc_first']);
    assert.equal(segments[2].kind, 'tools');
    assert.deepEqual(segments[2].callIds, ['tc_second']);
    assert.equal(segments[2].updatedAt, '2026-12-08T08:02:04.000Z');
  });
});

describe('T53 Suite 2: AGY subagent status settlement', () => {
  it('resolves transcript ending with final assistant response as completed with isLikelyRunning=false', () => {
    const nowMs = Date.now();
    const jsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:10:00Z', content: 'Audit routes' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:10:01Z',
        tool_calls: [{ id: 'tc_1', name: 'read_file', args: { Path: 'src/http/subagent-session-routes.ts' } }],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T08:10:02Z', content: 'ok' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:10:04Z',
        model: 'gemini-3-flash',
        content: 'Final audit verdict ready.',
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');

    const parsed = parseAgySubagentTranscriptJsonl(jsonl, { mtimeMs: nowMs, nowMs });
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.isLikelyRunning, false);
    assert.equal(parsed.finalOutput, 'Final audit verdict ready.');
    assert.equal(parsed.toolCalls[0]?.status, 'completed');
  });

  it('resolves transcript ending with completed send_message handoff as completed with isLikelyRunning=false', () => {
    const nowMs = Date.now();
    const jsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:11:00Z', content: 'Implement and report' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:11:02Z',
        tool_calls: [
          {
            id: 'tc_send_1',
            name: 'send_message',
            args: { Recipient: 'parent-conv', Message: 'Handoff complete' },
          },
        ],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T08:11:03Z', content: 'Delivered' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');

    const parsed = parseAgySubagentTranscriptJsonl(jsonl, { mtimeMs: nowMs, nowMs });
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.isLikelyRunning, false);
    assert.equal(parsed.finalOutput, undefined);
    assert.equal(parsed.toolCalls[0]?.toolName, 'send_message');
    assert.equal(parsed.toolCalls[0]?.status, 'completed');
  });

  it('resolves active tool call with fresh mtime as running and settles stale transcript cleanly', () => {
    const nowMs = Date.now();
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const parentId = 'parent-t53-active';
    const childId = 'child-t53-active';

    writeDescriptor(agyRoot, parentId, childId, { typeName: 'lo-implementer', role: '[t53-worker] Active' });
    const transcriptPath = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(transcriptPath, [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:12:00Z', content: 'Run long verification' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:12:02Z',
        tool_calls: [{ id: 'tc_run_1', name: 'run_command', args: { CommandLine: 'npm run verify' } }],
      },
    ]);

    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const fresh = parseAgySubagentTranscriptJsonl(raw, { mtimeMs: nowMs - 1_500, nowMs });
    assert.equal(fresh.status, 'running');
    assert.equal(fresh.isLikelyRunning, true);

    const stale = parseAgySubagentTranscriptJsonl(raw, { mtimeMs: nowMs - 30_000, nowMs });
    assert.equal(stale.status, 'completed');
    assert.equal(stale.isLikelyRunning, false);

    const resolvedFresh = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: '[t53-worker] Active',
      agyRoots: [agyRoot],
    });
    assert.equal(resolvedFresh.available, true);
    assert.equal(resolvedFresh.status, 'running');
    assert.equal(resolvedFresh.isLikelyRunning, true);
  });

  it('settles errored transcript as failed with isLikelyRunning=false', () => {
    const nowMs = Date.now();
    const jsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:13:00Z', content: 'Run failing step' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:13:01Z',
        tool_calls: [{ id: 'tc_fail', name: 'run_command', args: { CommandLine: 'false' } }],
      },
      { type: 'ERROR_MESSAGE', created_at: '2026-12-08T08:13:02Z', error: 'Command exited with 1' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');

    const parsed = parseAgySubagentTranscriptJsonl(jsonl, { mtimeMs: nowMs - 20_000, nowMs });
    assert.equal(parsed.status, 'failed');
    assert.equal(parsed.isLikelyRunning, false);
    assert.equal(parsed.toolCalls[0]?.status, 'failed');
  });
});

describe('T53 Suite 3: POST /api/subagents/agy-status-batch settlement and edge cases', () => {
  it('resolves batch statuses via conversationId and messageId hints without hanging finished tasks', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const accountId = 'agy-acc-t53';
    const agyRoot = path.join(stateDir, 'engines', 'antigravity', 'accounts', accountId, '.gemini', 'antigravity-cli');
    const parentExtId = 'parent-ext-t53-batch';
    const doneChildId = 'child-t53-done';
    const handoffChildId = 'child-t53-handoff';
    const runningChildId = 'child-t53-running';

    writeDescriptor(agyRoot, parentExtId, doneChildId, { typeName: 'lo-implementer', role: '[t53-done] Done' });
    writeJsonl(path.join(agyRoot, 'brain', doneChildId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:20:00Z', content: 'Finish work' },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-08T08:20:03Z', content: 'All done.' },
    ]);

    writeDescriptor(agyRoot, parentExtId, handoffChildId, { typeName: 'lo-verifier', role: '[t53-handoff] Verify' });
    writeJsonl(path.join(agyRoot, 'brain', handoffChildId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:21:00Z', content: 'Verify and send_message' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:21:02Z',
        tool_calls: [{ id: 'tc_sm', name: 'send_message', args: { Recipient: 'parent', Message: 'PASS' } }],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T08:21:04Z', content: 'Sent' },
    ]);

    writeDescriptor(agyRoot, parentExtId, runningChildId, { typeName: 'lo-scout', role: '[t53-run] Scout' });
    writeJsonl(path.join(agyRoot, 'brain', runningChildId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T08:22:00Z', content: 'Scan repo' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T08:22:01Z',
        tool_calls: [{ id: 'tc_scan', name: 'run_command', args: { CommandLine: 'rg -n foo' } }],
      },
    ]);

    const store = new DaemonSqliteStore(':memory:');
    store.createConversation({
      id: 'conv-t53-batch',
      kind: 'dm',
      title: 'T53 Batch Conv',
      replyMode: 'all',
      cwd: root,
      keepAlive: false,
      members: [],
      createdAt: '2026-12-08T08:20:00Z',
      updatedAt: '2026-12-08T08:20:00Z',
    });
    store.upsertPartnerScopeSession({
      conversationId: 'conv-t53-batch',
      threadId: null,
      partnerId: 'p1',
      harness: 'agy',
      daemonSessionId: 'ds-t53',
      externalSessionId: parentExtId,
      agyAccountId: accountId,
      runtimeEpochSha256: 'epoch-t53',
      updatedAt: '2026-12-08T08:20:00Z',
    });
    store.appendMessage({
      id: 'msg-t53-batch',
      streamSeq: 1,
      conversationId: 'conv-t53-batch',
      senderId: 'p1',
      senderKind: 'partner',
      content: 'Delegated work',
      meta: { trajectoryRef: { harness: 'agy', externalSessionId: parentExtId } },
      createdAt: '2026-12-08T08:20:00Z',
    });

    const mockFacade = {
      getSettings: () => ({ defaultCwd: root }),
      store,
      engineService: { agyAccountPool: { stateDir } },
    } as unknown as DaemonServiceFacade;

    const harness = createRouteHarness({
      items: [
        { conversationId: 'conv-t53-batch', toolCallId: 'tc_p_1', role: '[t53-done] Done' },
        { messageId: 'msg-t53-batch', toolCallId: 'tc_p_2', role: '[t53-handoff] Verify' },
        { conversationId: 'conv-t53-batch', toolCallId: 'tc_p_3', role: '[t53-run] Scout' },
        { conversationId: 'conv-missing', toolCallId: 'tc_p_missing', role: '[t53-missing] None' },
      ],
    });
    buildSubagentSessionRoutes(mockFacade, harness.helpers, { stateDir });

    try {
      const res = await harness.invoke('POST', '/api/subagents/agy-status-batch');
      assert.equal(res.status, 200);
      const body = res.body as {
        ok: boolean;
        data: {
          statuses: Array<{
            toolCallId?: string;
            childConversationId?: string;
            status: string;
            isLikelyRunning: boolean;
            toolCallCount: number;
          }>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.statuses.length, 4);

      assert.equal(body.data.statuses[0].toolCallId, 'tc_p_1');
      assert.equal(body.data.statuses[0].childConversationId, doneChildId);
      assert.equal(body.data.statuses[0].status, 'completed');
      assert.equal(body.data.statuses[0].isLikelyRunning, false);

      assert.equal(body.data.statuses[1].toolCallId, 'tc_p_2');
      assert.equal(body.data.statuses[1].childConversationId, handoffChildId);
      assert.equal(body.data.statuses[1].status, 'completed');
      assert.equal(body.data.statuses[1].isLikelyRunning, false);
      assert.equal(body.data.statuses[1].toolCallCount, 1);

      assert.equal(body.data.statuses[2].toolCallId, 'tc_p_3');
      assert.equal(body.data.statuses[2].childConversationId, runningChildId);
      assert.equal(body.data.statuses[2].status, 'running');
      assert.equal(body.data.statuses[2].isLikelyRunning, true);

      assert.equal(body.data.statuses[3].toolCallId, 'tc_p_missing');
      assert.equal(body.data.statuses[3].status, 'pending');
      assert.equal(body.data.statuses[3].isLikelyRunning, false);
    } finally {
      store.close();
    }
  });

  it('handles empty items list and caps oversized batches (> 24 items) cleanly', async () => {
    const root = makeTempDir();
    const mockFacade = {
      getSettings: () => ({ defaultCwd: root }),
    } as unknown as DaemonServiceFacade;

    const emptyHarness = createRouteHarness({ items: [] });
    buildSubagentSessionRoutes(mockFacade, emptyHarness.helpers, { agyRoots: [root] });
    const emptyRes = await emptyHarness.invoke('POST', '/api/subagents/agy-status-batch');
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.body, { ok: true, data: { statuses: [] } });

    const oversizedItems = Array.from({ length: 25 }, (_, i) => ({ toolCallId: `tc_cap_${i}` }));
    const capHarness = createRouteHarness({ items: oversizedItems });
    buildSubagentSessionRoutes(mockFacade, capHarness.helpers, { agyRoots: [root] });
    await assert.rejects(
      () => capHarness.invoke('POST', '/api/subagents/agy-status-batch'),
      (err: unknown) => err instanceof Error && err.name === 'ZodError',
    );

    const invalidHarness = createRouteHarness({ items: [{ toolCallId: 12345 }] });
    buildSubagentSessionRoutes(mockFacade, invalidHarness.helpers, { agyRoots: [root] });
    await assert.rejects(
      () => invalidHarness.invoke('POST', '/api/subagents/agy-status-batch'),
      (err: unknown) => err instanceof Error && err.name === 'ZodError',
    );
  });
});
