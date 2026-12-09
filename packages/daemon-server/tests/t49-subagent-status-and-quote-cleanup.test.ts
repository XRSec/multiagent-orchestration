/**
 * Purpose: Unit and route integration tests for Track T49 AGY subagent terminal status, batch status route, and path-arg quote cleanup.
 * Context: Verifies immediate completed detection within RUNNING_MTIME_WINDOW_MS, POST /api/subagents/agy-status-batch, and normalizeToolCall path sanitization.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t49-subagent-status-and-quote-cleanup.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import type { HttpRouteHelpers, RouteDef } from '../src/http/settings-partner-routes.ts';
import { buildSubagentSessionRoutes } from '../src/http/subagent-session-routes.ts';
import {
  parseAgySubagentTranscriptJsonl,
  resolveAgySubagentSession,
} from '../src/imports/agy-subagent-resolver.ts';
import { normalizeToolCall } from '../src/imports/tool-normalize.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t49-agy-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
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

describe('T49 Suite 1: Immediate completed status on finished AGY subagent transcripts', () => {
  it('marks ageMs === 0 transcript with zero pending tools and final model response as completed', () => {
    const nowMs = Date.now();
    const jsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-08T07:00:00Z', content: 'Inspect route handler' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:00:01Z',
        tool_calls: [{ id: 'tc_read', name: 'read_file', args: { Path: 'src/routes.ts' } }],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T07:00:02Z', content: 'file contents' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:00:05Z',
        model: 'gemini-3-flash',
        content: 'Inspection complete.',
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');

    const parsed = parseAgySubagentTranscriptJsonl(jsonl, { mtimeMs: nowMs, nowMs });
    assert.equal(parsed.isLikelyRunning, false);
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.finalOutput, 'Inspection complete.');
    assert.equal(parsed.toolCalls.length, 1);
    assert.equal(parsed.toolCalls[0].status, 'completed');
  });

  it('marks ageMs === 0 transcript with completed send_message handoff and no trailing text as completed', () => {
    const nowMs = Date.now();
    const jsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-08T07:01:00Z', content: 'Execute task and hand off' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:01:02Z',
        tool_calls: [
          {
            id: 'tc_send',
            name: 'send_message',
            args: { Recipient: 'parent-agent', Message: 'Handoff summary ready.' },
          },
        ],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T07:01:03Z', content: 'Message delivered' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');

    const parsed = parseAgySubagentTranscriptJsonl(jsonl, { mtimeMs: nowMs, nowMs });
    assert.equal(parsed.finalOutput, undefined);
    assert.equal(parsed.isLikelyRunning, false);
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.toolCalls[0].toolName, 'send_message');
    assert.equal(parsed.toolCalls[0].status, 'completed');
  });

  it('keeps transcript with open pending tool call inside RUNNING_MTIME_WINDOW_MS as running', () => {
    const nowMs = Date.now();
    const root = makeTempDir();
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const parentId = 'parent-open-tool';
    const childId = 'child-open-tool';

    writeDescriptor(agyRoot, parentId, childId, { typeName: 'lo-implementer', role: '[t49-open] Running' });
    const transcriptPath = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(transcriptPath, [
      { type: 'USER_INPUT', created_at: '2026-12-08T07:02:00Z', content: 'Run verification' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:02:01Z',
        tool_calls: [{ id: 'tc_pending', name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
    ]);

    const parsed = parseAgySubagentTranscriptJsonl(fs.readFileSync(transcriptPath, 'utf8'), {
      mtimeMs: nowMs - 1_000,
      nowMs,
    });
    assert.equal(parsed.isLikelyRunning, true);
    assert.equal(parsed.status, 'running');

    const resolved = resolveAgySubagentSession({
      parentExternalSessionId: parentId,
      roleLabel: '[t49-open] Running',
      agyRoots: [agyRoot],
    });
    assert.equal(resolved.available, true);
    assert.equal(resolved.isLikelyRunning, true);
    assert.equal(resolved.status, 'running');
  });
});

describe('T49 Suite 2: POST /api/subagents/agy-status-batch route handler', () => {
  it('returns completed and running batch entries with accurate toolCallId and childConversationId', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const accountId = 'agy-acc-t49';
    const agyRoot = path.join(stateDir, 'engines', 'antigravity', 'accounts', accountId, '.gemini', 'antigravity-cli');
    const parentExtId = 'parent-ext-t49-batch';
    const doneChildId = 'child-t49-done';
    const activeChildId = 'child-t49-active';

    writeDescriptor(agyRoot, parentExtId, doneChildId, { typeName: 'lo-implementer', role: '[t49-done] Worker' });
    writeJsonl(path.join(agyRoot, 'brain', doneChildId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T07:10:00Z', content: 'Finish T49 worker' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:10:02Z',
        tool_calls: [{ id: 'tc_inner_1', name: 'send_message', args: { Recipient: 'parent', Message: 'Done' } }],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-12-08T07:10:04Z', content: 'Delivered' },
    ]);

    writeDescriptor(agyRoot, parentExtId, activeChildId, { typeName: 'lo-verifier', role: '[t49-active] Verifier' });
    writeJsonl(path.join(agyRoot, 'brain', activeChildId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-12-08T07:11:00Z', content: 'Verify T49 worker' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T07:11:01Z',
        tool_calls: [{ id: 'tc_inner_2', name: 'run_command', args: { CommandLine: 'npm run verify' } }],
      },
    ]);

    const store = new DaemonSqliteStore(':memory:');
    store.createConversation({
      id: 'conv-t49-batch',
      kind: 'dm',
      title: 'T49 Batch Conv',
      replyMode: 'all',
      cwd: root,
      keepAlive: false,
      members: [],
      createdAt: '2026-12-08T07:10:00Z',
      updatedAt: '2026-12-08T07:10:00Z',
    });
    store.upsertPartnerScopeSession({
      conversationId: 'conv-t49-batch',
      threadId: null,
      partnerId: 'p1',
      harness: 'agy',
      daemonSessionId: 'ds-t49',
      externalSessionId: parentExtId,
      agyAccountId: accountId,
      runtimeEpochSha256: 'epoch-t49',
      updatedAt: '2026-12-08T07:10:00Z',
    });

    const mockFacade = {
      getSettings: () => ({ defaultCwd: root }),
      store,
      engineService: { agyAccountPool: { stateDir } },
    } as unknown as DaemonServiceFacade;
    const harness = createRouteHarness({
      items: [
        { conversationId: 'conv-t49-batch', toolCallId: 'tc_parent_done', role: '[t49-done] Worker' },
        { conversationId: 'conv-t49-batch', toolCallId: 'tc_parent_active', role: '[t49-active] Verifier' },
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
            completedAt?: string;
            durationMs?: number;
          }>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.statuses.length, 2);

      const doneEntry = body.data.statuses[0];
      assert.equal(doneEntry.toolCallId, 'tc_parent_done');
      assert.equal(doneEntry.childConversationId, doneChildId);
      assert.equal(doneEntry.status, 'completed');
      assert.equal(doneEntry.isLikelyRunning, false);
      assert.equal(doneEntry.toolCallCount, 1);
      assert.equal(doneEntry.completedAt, '2026-12-08T07:10:04Z');
      assert.equal(doneEntry.durationMs, 4_000);

      const activeEntry = body.data.statuses[1];
      assert.equal(activeEntry.toolCallId, 'tc_parent_active');
      assert.equal(activeEntry.childConversationId, activeChildId);
      assert.equal(activeEntry.status, 'running');
      assert.equal(activeEntry.isLikelyRunning, true);
    } finally {
      store.close();
    }
  });
});

describe('T49 Suite 3: tool-normalize path-argument stray-quote cleanup', () => {
  it('strips surrounding single and double quotes from path arguments while preserving non-path args', () => {
    const doubleQuoted = normalizeToolCall({
      toolCallId: 'tc_q1',
      rawName: 'read_file',
      rawArgs: {
        Path: '"packages/web-ui/src/features/settings/smartRoutes.css"',
        CommandLine: '"echo keep-quotes"',
        Note: "'also untouched'",
      },
    });
    assert.equal(doubleQuoted.arguments.Path, 'packages/web-ui/src/features/settings/smartRoutes.css');
    assert.equal(doubleQuoted.arguments.CommandLine, '"echo keep-quotes"');
    assert.equal(doubleQuoted.arguments.Note, "'also untouched'");

    const singleAndTrailingQuoted = normalizeToolCall({
      toolCallId: 'tc_q2',
      rawName: 'write_to_file',
      rawArgs: JSON.stringify({
        TargetFile: "'src/foo/bar.ts'",
        file_path: 'smartRoutes.css"',
        DirectoryPath: ' "packages/daemon-server/src" ',
        Query: '"search literal"',
      }),
    });
    assert.equal(singleAndTrailingQuoted.arguments.TargetFile, 'src/foo/bar.ts');
    assert.equal(singleAndTrailingQuoted.arguments.file_path, 'smartRoutes.css');
    assert.equal(singleAndTrailingQuoted.arguments.DirectoryPath, 'packages/daemon-server/src');
    assert.equal(singleAndTrailingQuoted.arguments.Query, '"search literal"');
  });
});
