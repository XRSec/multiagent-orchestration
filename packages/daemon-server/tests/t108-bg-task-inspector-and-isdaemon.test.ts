/**
 * Purpose: Unit & route tests for Track T108 Pillars 1, 2, 4 (daemon), and 5 (IsDaemon, bg-task inspector, autoResolved suppression, SOUL).
 * Context: Verifies standing-service classification, bounded 2KB log inspection, path traversal guards, force-stop escape hatch, and zero notifications on autoResolved.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t108-bg-task-inspector-and-isdaemon.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { HarnessSessionHandle, SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { DaemonServiceFacade, DaemonStreamEnvelope } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import type { HttpRouteHelpers, RouteDef } from '../src/http/settings-partner-routes.ts';
import { buildSubagentSessionRoutes } from '../src/http/subagent-session-routes.ts';
import { inspectBgTaskLog } from '../src/imports/agy-bg-task-inspector.ts';
import { classifyBgTaskKind, extractBgTaskLogPath } from '../src/imports/agy-bg-task-tracker.ts';
import {
  parseAgySubagentTranscriptJsonl as parseFromResolver,
  resolveAgySubagentSession,
} from '../src/imports/agy-subagent-resolver.ts';
import { parseAgySubagentTranscriptJsonl as parseFromParser } from '../src/imports/agy-subagent-transcript-parser.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { NotificationService } from '../src/orchestrator/notification-service.ts';
import { createScopeTurnEventHandler, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'mbot-t108-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createRouteHarness(stateDir?: string, agyRoots?: readonly string[]) {
  let capturedStatus = 0;
  let capturedBody: unknown;
  const routes: RouteDef[] = [];
  const helpers: HttpRouteHelpers = {
    route(method, pathSpec, handler) {
      const paramNames: string[] = [];
      const regexSrc = pathSpec.replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => {
        paramNames.push(name);
        return '([^/]+)';
      });
      const def: RouteDef = { method, pattern: new RegExp(`^${regexSrc}$`), paramNames, handler };
      routes.push(def);
      return def;
    },
    sendJson(_res, status, body) {
      capturedStatus = status;
      capturedBody = body;
    },
    async readJsonBody() {
      return {};
    },
    parseSchema(schema, raw) {
      return schema.parse(raw);
    },
  };
  const facade = {} as DaemonServiceFacade;
  buildSubagentSessionRoutes(facade, helpers, { stateDir, agyRoots });
  return {
    async invoke(method: string, urlPath: string) {
      const url = new URL(`http://127.0.0.1${urlPath}`);
      const match = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
      assert.ok(match, `Expected route for ${method} ${url.pathname}`);
      await match.handler({ req: {} as IncomingMessage, res: {} as ServerResponse, url }, {});
      return { status: capturedStatus, body: capturedBody as Record<string, unknown> };
    },
  };
}

describe('T108 Pillar 1: IsDaemon and standing-service classification', () => {
  it('classifies IsDaemon flags and dev/watch servers as service while keeping finite commands as task', () => {
    assert.equal(classifyBgTaskKind({ CommandLine: 'node server.js', IsDaemon: true }), 'service');
    assert.equal(classifyBgTaskKind({ command: 'custom-daemon', is_daemon: true }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'pnpm dev' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'npm run dev -- --port 5173' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'npx vite --host' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'next dev' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'tauri dev' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'docker compose up' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'tail -f logs/daemon.log' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'nodemon src/index.ts' }), 'service');
    assert.equal(classifyBgTaskKind({ CommandLine: 'vitest --watch' }), 'service');

    assert.equal(classifyBgTaskKind({ CommandLine: 'npm test' }), 'task');
    assert.equal(classifyBgTaskKind({ CommandLine: 'cargo test --workspace' }), 'task');
    assert.equal(classifyBgTaskKind({ CommandLine: 'node --test --test-timeout=60000 tests/a.test.ts' }), 'task');
    assert.equal(classifyBgTaskKind({ CommandLine: 'vite build' }), 'task');
    assert.equal(classifyBgTaskKind(undefined), 'task');
  });

  it('allows completed subagent with active IsDaemon/vite service to settle as completed while pinning finite task as running', () => {
    const nowMs = Date.parse('2026-12-12T00:05:00.000Z');
    const serviceJsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-12T00:00:00.000Z', content: 'Start dev server and summarize' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T00:00:01.000Z',
        tool_calls: [{ id: 'tc-svc', name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }],
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-12T00:00:02.000Z',
        content: 'Tool is running as a background task with task id: conv-1/svc-1\nTask logs are available at: file:///tmp/svc-1.log',
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T00:00:04.000Z',
        content: 'Dev server is up on port 5173.',
      },
    ].map((s) => JSON.stringify(s)).join('\n');

    for (const parser of [parseFromResolver, parseFromParser]) {
      const parsed = parser(serviceJsonl, { mtimeMs: nowMs - 60_000, nowMs });
      assert.equal(parsed.status, 'completed');
      assert.equal(parsed.isLikelyRunning, false);
      assert.equal(parsed.activeBgTasks?.length, 1);
      assert.equal(parsed.activeBgTasks?.[0]?.kind, 'service');
      assert.equal(parsed.activeBgTasks?.[0]?.likelyStalled, false);
    }

    const taskJsonl = [
      { type: 'USER_INPUT', created_at: '2026-12-12T00:00:00.000Z', content: 'Run cargo test' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T00:00:01.000Z',
        tool_calls: [{ id: 'tc-test', name: 'run_command', args: { CommandLine: 'cargo test' } }],
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-12T00:00:02.000Z',
        content: 'Tool is running as a background task with task id: conv-1/task-2',
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-12T00:00:04.000Z',
        content: 'Waiting for cargo test.',
      },
    ].map((s) => JSON.stringify(s)).join('\n');

    for (const parser of [parseFromResolver, parseFromParser]) {
      const parsed = parser(taskJsonl, { mtimeMs: nowMs - 300_000, nowMs });
      assert.equal(parsed.status, 'running');
      assert.equal(parsed.isLikelyRunning, true);
      assert.equal(parsed.activeBgTasks?.[0]?.kind, 'task');
      assert.equal(parsed.activeBgTasks?.[0]?.likelyStalled, true);
    }
  });

  it('extracts filesystem path from file:// background log notice', () => {
    const logPath = path.join(os.tmpdir(), 'task-logs', 't108.log');
    const url = pathToFileURL(logPath).href;
    const extracted = extractBgTaskLogPath(`Task logs are available at: ${url}.`);
    assert.equal(extracted, logPath);
  });
});

describe('T108 Pillar 2: Bounded 2KB log inspector, path traversal guard, route, and abort escape hatch', () => {
  it('reads only trailing 2 KB, strips ANSI, detects silence stall and interactive prompts, and blocks path traversal', () => {
    const allowedDir = makeTempDir('mbot-t108-logs-');
    const outsideDir = makeTempDir('mbot-t108-outside-');
    const logFile = path.join(allowedDir, 'bg-task.log');
    const outsideFile = path.join(outsideDir, 'secret.log');
    fs.writeFileSync(outsideFile, 'secret\n', 'utf8');

    const fillerLines = Array.from({ length: 120 }, (_, idx) => `filler-line-${String(idx).padStart(3, '0')}-${'x'.repeat(80)}`);
    const content = [
      ...fillerLines,
      '\x1b[33mInstalling dependencies...\x1b[0m',
      'Warning: peer dependency mismatch',
      'Continue? (y/n)',
    ].join('\n');
    fs.writeFileSync(logFile, content, 'utf8');
    const mtimeMs = Date.parse('2026-12-12T00:00:00.000Z');
    fs.utimesSync(logFile, new Date(mtimeMs), new Date(mtimeMs));

    const stalled = inspectBgTaskLog(logFile, {
      allowedRoots: [allowedDir],
      nowMs: mtimeMs + 240_000,
    });
    assert.equal(stalled.available, true);
    assert.equal(stalled.likelyStalled, true);
    assert.equal(stalled.likelyInteractivePrompt, true);
    assert.equal(stalled.silentMs, 240_000);
    assert.ok(stalled.tailLines.length <= 6);
    assert.equal(stalled.tailLines.at(-1), 'Continue? (y/n)');
    assert.equal(stalled.tailLines.includes('Installing dependencies...'), true);
    assert.equal(stalled.tailLines.some((l) => l.includes('filler-line-000')), false);

    const fresh = inspectBgTaskLog(logFile, {
      allowedRoots: [allowedDir],
      nowMs: mtimeMs + 5_000,
    });
    assert.equal(fresh.likelyStalled, false);

    const traversal = inspectBgTaskLog(path.join(allowedDir, '..', path.basename(outsideDir), 'secret.log'), {
      allowedRoots: [allowedDir],
    });
    assert.equal(traversal.available, false);
    assert.equal(traversal.reason, 'Path outside allowed log roots');

    const etcRes = inspectBgTaskLog('/etc/passwd', { allowedRoots: [allowedDir] });
    assert.equal(etcRes.available, false);
    assert.equal(etcRes.reason, 'Path outside allowed log roots');
  });

  it('surfaces activeBgTasks on resolveAgySubagentSession and serves GET /api/subagents/bg-task-log safely', async () => {
    const root = makeTempDir('mbot-t108-agy-');
    const agyRoot = path.join(root, '.gemini', 'antigravity-cli');
    const parentId = 'parent-t108';
    const childId = 'child-t108';
    const descPath = path.join(agyRoot, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`);
    const transcriptPath = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    const bgLogPath = path.join(agyRoot, 'brain', childId, '.system_generated', 'logs', 'bg-1.log');
    fs.mkdirSync(path.dirname(descPath), { recursive: true });
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(descPath, JSON.stringify({ conversationId: childId, subagentDescriptor: { role: 'worker' } }));
    fs.writeFileSync(bgLogPath, 'Running build\nOverwrite? [y/N]\n', 'utf8');
    fs.writeFileSync(
      transcriptPath,
      [
        { type: 'USER_INPUT', created_at: '2026-12-12T00:00:00.000Z', content: 'Build project' },
        { type: 'PLANNER_RESPONSE', created_at: '2026-12-12T00:00:01.000Z', tool_calls: [{ id: 'tc-1', name: 'run_command', args: { CommandLine: 'npm run build' } }] },
        { type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-12T00:00:02.000Z', content: `Tool is running as a background task with task id: task-bg-1\nTask logs are available at: ${pathToFileURL(bgLogPath).href}` },
      ].map((s) => JSON.stringify(s)).join('\n'),
    );

    const snap = resolveAgySubagentSession({ agyRoots: [agyRoot], parentExternalSessionId: parentId, roleLabel: 'worker' });
    assert.equal(snap.available, true);
    assert.equal(snap.status, 'running');
    assert.equal(snap.activeBgTasks?.length, 1);
    assert.equal(snap.activeBgTasks?.[0]?.likelyInteractivePrompt, true);
    assert.deepEqual(snap.activeBgTasks?.[0]?.tailLines, ['Running build', 'Overwrite? [y/N]']);

    const harness = createRouteHarness(root, [agyRoot]);
    const okRes = await harness.invoke('GET', `/api/subagents/bg-task-log?path=${encodeURIComponent(bgLogPath)}`);
    assert.equal(okRes.status, 200);
    assert.equal((okRes.body.data as { likelyInteractivePrompt: boolean }).likelyInteractivePrompt, true);

    const badRes = await harness.invoke('GET', `/api/subagents/bg-task-log?path=${encodeURIComponent('/etc/passwd')}`);
    assert.equal(badRes.status, 403);
  });

  it('allows ManagedHarnessManager.abortManagedHarness to abort active handles even with stale terminal store status', async () => {
    const sqliteStore = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqliteStore.close());
    const managedStore = new ManagedHarnessStore(sqliteStore.database);
    let abortedCount = 0;
    const fakeHandle = {
      sessionId: 'ds-stale',
      partnerId: 'lead-code',
      harness: 'claude-code',
      snapshot: { sessionId: 'ds-stale', state: 'running', isTurnRunning: true, latestSeq: 1, runtimeEpochSha256: 'sha' },
      getState: () => ({ sessionId: 'ds-stale', state: 'running', isTurnRunning: false, latestSeq: 1, runtimeEpochSha256: 'sha' }),
      sendPrompt: async () => ({ turnId: 't1' }),
      steer: async () => ({ outcome: 'injected' as const }),
      respondPermission: async () => undefined,
      updateSessionConfig: async () => undefined,
      abort: async () => { abortedCount += 1; },
      close: async () => undefined,
      subscribe: () => () => undefined,
    } as unknown as HarnessSessionHandle;

    const fakeBroker = {
      openSession: async () => fakeHandle,
      attachSession: async () => ({ handle: fakeHandle, descriptor: { daemonSessionId: 'ds-stale', state: 'running' }, currentTurnEvents: [] }),
      listSessions: async () => [],
    } as unknown as SessionRunnerBrokerClient;

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: makeTempDir('mbot-t108-mgr-'),
      getBrokerClient: async () => fakeBroker,
      emitStreamEvent: (i) => ({ seq: 1, conversationId: i.conversationId, threadId: i.threadId, timestamp: '', payload: i.payload }),
    });

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-abort',
      harness: 'claude-code',
      prompt: 'Run long task',
      role: 'worker',
    });
    managedStore.upsertRun({ ...run, status: 'completed' });
    await manager.abortManagedHarness(run.runId);
    assert.equal(abortedCount, 1);
  });
});

describe('T108 Pillar 4 & 5: autoResolved notification suppression and SOUL hygiene', () => {
  it('publishes 0 notifications and 0 pending tickets for autoResolved: true while still alerting on interactive ask requests', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    store.upsertPartner({
      partnerId: 'lead-code', name: 'Lead Code', description: 'Worker',
      defaultHarness: 'agy', modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [],
      runtimeEpochSha256: 'sha', updatedAt: '2026-12-12T00:00:00.000Z',
    });
    const nowIso = '2026-12-12T00:00:00.000Z';
    store.createConversation({
      id: 'conv-p4', kind: 'dm', title: 'Test', replyMode: 'all', cwd: '/tmp', keepAlive: true, members: [],
      createdAt: nowIso, updatedAt: nowIso,
    });

    let seq = 0;
    const emitted: DaemonStreamEnvelope[] = [];
    const notifications = new NotificationService({
      store,
      emitStreamEvent: (input) => {
        const env: DaemonStreamEnvelope = { seq: ++seq, conversationId: input.conversationId, threadId: input.threadId, timestamp: input.timestamp ?? '', payload: input.payload };
        emitted.push(env);
        return env;
      },
    });
    const handler = createScopeTurnEventHandler({
      store,
      emitStreamEvent: (input) => {
        const env: DaemonStreamEnvelope = { seq: ++seq, conversationId: input.conversationId, threadId: input.threadId, timestamp: input.timestamp ?? '', payload: input.payload };
        emitted.push(env);
        notifications.handleStreamEnvelope(env);
        return env;
      },
      appendChatMessage: () => { throw new Error('unexpected'); },
      onTurnSettled: () => undefined,
    });
    const target = {
      scopeKey: 'conv-p4::root::lead-code',
      conversationId: 'conv-p4',
      threadId: null,
      partnerId: 'lead-code',
      harness: 'agy',
      handle: { sessionId: 'ds-p4', getState: () => ({ latestSeq: 1 }) } as unknown as HarnessSessionHandle,
      activeTurn: null,
    } as ScopeTurnTarget;

    handler(target, {
      seq: 1, sessionId: 'ds-p4', turnId: 'turn-1', partnerId: 'lead-code', timestamp: '2026-12-12T00:00:01.000Z',
      kind: 'permission_requested', requestId: 'req-auto', toolName: 'run_command', summary: 'npm test',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }], autoResolved: true,
    });

    assert.equal(store.getPermissionTicket('req-auto'), undefined);
    assert.equal(emitted.filter((e) => e.payload.type === 'permission_ticket').length, 0);
    assert.equal(emitted.filter((e) => e.payload.type === 'notification').length, 0);
    assert.equal(emitted.filter((e) => e.payload.type === 'turn_event').length, 1);

    handler(target, {
      seq: 2, sessionId: 'ds-p4', turnId: 'turn-1', partnerId: 'lead-code', timestamp: '2026-12-12T00:00:02.000Z',
      kind: 'permission_requested', requestId: 'req-ask', toolName: 'run_command', summary: 'rm -rf tmp',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    assert.equal(store.getPermissionTicket('req-ask')?.status, 'pending');
    const notifs = emitted.filter((e) => e.payload.type === 'notification');
    assert.equal(notifs.length, 1);
    assert.equal((notifs[0]?.payload as { notification: { title: string } }).notification.title, 'MBot 权限确认');
  });

  it('documents BypassSandbox: true first-attempt rule in bundled and workspace SOUL.md files (D7/D11 clean)', () => {
    const files = [
      'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md',
      'packages/daemon-server/bundled-partners/lead-code/SOUL.md',
      '.mbot/partners/lead-orchestrator/SOUL.md',
      '.mbot/partners/lead-code/SOUL.md',
    ];
    for (const rel of files) {
      const abs = path.join(REPO_ROOT, rel);
      if (rel.startsWith('.mbot/') && !fs.existsSync(abs)) continue;
      const content = fs.readFileSync(abs, 'utf8');
      assert.match(content, /BypassSandbox:\s*true/, `${rel} must document BypassSandbox: true`);
      assert.equal(/\/Users\//.test(content), false, `${rel} must remain D7 clean`);
    }
  });
});
