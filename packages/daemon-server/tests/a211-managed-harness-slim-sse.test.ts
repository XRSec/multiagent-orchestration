/**
 * Purpose: Integration & unit tests for A-211 managed-harness slim SQL/REST/SSE, coalescing, gzip, dispatch pagination, project cache, and batched listConversations.
 * Context: Verifies Lane 1C throughput & payload reductions without breaking existing managed-harness contracts.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/daemon-server/tests/a211-managed-harness-slim-sse.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, node:zlib.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { HarnessAdapter, HarnessSessionHandle, NormalizedTurnEvent, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type DaemonServiceFacade,
  type DaemonStreamEnvelope,
  type ManagedHarnessRunRecord,
} from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { ProjectStore } from '../src/projects/project-store.ts';
import { buildProjectRoutes } from '../src/http/project-routes.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PartialTurnEvent = DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>;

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

function makeBulkyRun(runId: string, convId: string, overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  const bigOutput = 'X'.repeat(4000);
  const toolCalls = Array.from({ length: 40 }, (_, i) => ({
    toolCallId: `${runId}-tc-${i}`,
    canonicalName: 'native/Read',
    kind: 'native' as const,
    toolName: 'Read',
    arguments: { file_path: `src/file-${i}.ts`, extra: 'Y'.repeat(500) },
    status: 'completed' as const,
    summary: `Read src/file-${i}.ts`,
    output: bigOutput,
  }));
  return {
    runId,
    parentConversationId: convId,
    parentThreadId: null,
    parentPartnerId: 'lead',
    daemonSessionId: `ds-${runId}`,
    externalSessionId: `ext-${runId}`,
    harness: 'claude-code',
    role: 'lo-worker',
    title: `Run ${runId}`,
    cwd: '/tmp/workspace',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'partner-passive',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'completed',
    brokerManaged: true,
    prompt: 'P'.repeat(2000),
    thinkingBuffer: 'T'.repeat(8000),
    textBuffer: 'O'.repeat(8000),
    toolCalls,
    segments: [{ kind: 'text', text: 'S'.repeat(6000), startedAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:01:00.000Z' }],
    finalOutput: 'F'.repeat(8000),
    errorMessage: null,
    contextTokens: 5000,
    startedAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:01:00.000Z',
    completedAt: '2026-12-31T00:01:00.000Z',
    durationMs: 60_000,
    ...overrides,
  };
}

function httpGetRaw(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

describe('A-211 managed-harness slim projection, SSE coalescing, gzip, and slow endpoints', () => {
  it('listRunsSlim omits bulky blobs while preserving metadata and getRun returns full details', () => {
    const dir = mkTempDir('a211-store-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    cleanups.push(() => sqlite.close());
    const store = new ManagedHarnessStore(sqlite.db);

    store.upsertRun(makeBulkyRun('r-done-old', 'conv-1', { startedAt: '2026-12-31T00:00:00.000Z' }));
    store.upsertRun(makeBulkyRun('r-done-new', 'conv-1', { startedAt: '2026-12-31T00:02:00.000Z' }));
    store.upsertRun(makeBulkyRun('r-running', 'conv-1', { status: 'running', completedAt: null, durationMs: null, finalOutput: null, startedAt: '2026-12-31T00:01:00.000Z' }));

    const slim = store.listRunsSlim('conv-1', { limit: 2 });
    assert.equal(slim.length, 2);
    assert.deepEqual(slim.map((r) => r.runId), ['r-running', 'r-done-new']);
    assert.equal(slim[0]?.detailsOmitted, true);
    assert.equal(slim[0]?.toolCalls.length, 0);
    assert.equal(slim[0]?.toolCallCount, 40);
    assert.equal(slim[0]?.latestToolName, 'Read');
    assert.equal(slim[0]?.latestToolSummary, 'Read src/file-39.ts');
    assert.equal(slim[0]?.thinkingBuffer, '');
    assert.equal(slim[0]?.segments, undefined);
    assert.ok((slim[0]?.prompt.length ?? 0) <= 512);
    assert.ok((slim[0]?.textBuffer.length ?? 0) <= 2048);
    assert.ok((slim[1]?.finalOutput?.length ?? 0) <= 2048);

    const full = store.getRun('r-done-new');
    assert.equal(full?.toolCalls.length, 40);
    assert.equal(full?.thinkingBuffer.length, 8000);
    assert.equal(full?.finalOutput?.length, 8000);
    assert.equal(full?.segments?.length, 1);
  });

  it('REST bulk routes default to slim with limit and :runId returns full detail; gzip compresses JSON & static assets but never SSE', async () => {
    const dir = mkTempDir('a211-http-');
    const stateDir = path.join(dir, '.mbot');
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>' + 'A'.repeat(3000) + '</body></html>');
    fs.writeFileSync(path.join(distDir, 'assets', 'index-abcd1234.js'), 'console.log("' + 'B'.repeat(4000) + '");');

    const partnersDir = path.join(dir, 'partners');
    fs.mkdirSync(path.join(partnersDir, 'lead'), { recursive: true });
    fs.writeFileSync(path.join(partnersDir, 'lead', 'manifest.json'), JSON.stringify({
      id: 'lead',
      name: 'Lead',
      description: 'Lead partner',
      defaultHarness: 'claude-code',
      modelTier: 'pro',
      nativeTools: ['Read', 'Write'],
      skills: [],
      mcpServers: [],
    }));
    fs.writeFileSync(path.join(partnersDir, 'lead', 'SOUL.md'), 'You are lead.\n');

    const daemon = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      partnersRootDir: partnersDir,
      workspaceRoot: dir,
      stateDir,
      brokerMode: 'in-process',
    });
    cleanups.push(() => daemon.close({ killSessions: true }));

    const conv = await daemon.createConversation({
      kind: 'group',
      title: 'A-211 Test',
      cwd: dir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });
    for (let i = 0; i < 6; i += 1) {
      daemon.managedHarnessStore.upsertRun(makeBulkyRun(`run-${i}`, conv.id, { startedAt: `2026-12-31T00:0${i}:00.000Z` }));
    }

    const server = createDaemonHttpServer(daemon, { port: 0, webUiDistDir: distDir });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    // 1. Default slim bulk list + limit
    const slimRes = await httpGetRaw(`${addr.baseUrl}/api/conversations/${conv.id}/managed-harnesses?limit=3`, { 'Accept-Encoding': 'gzip' });
    assert.equal(slimRes.status, 200);
    assert.equal(slimRes.headers['content-encoding'], 'gzip');
    assert.match(String(slimRes.headers.vary), /Accept-Encoding/i);
    const slimJson = JSON.parse(gunzipSync(slimRes.body).toString('utf8')) as { ok: true; data: { runs: ManagedHarnessRunRecord[] } };
    assert.equal(slimJson.data.runs.length, 3);
    assert.equal(slimJson.data.runs[0]?.detailsOmitted, true);
    assert.equal(slimJson.data.runs[0]?.toolCalls.length, 0);
    assert.equal(slimJson.data.runs[0]?.toolCallCount, 40);

    // 2. ?includeDetails=1 returns full toolCalls
    const fullListRes = await httpGetRaw(`${addr.baseUrl}/api/managed-harnesses?conversationId=${conv.id}&includeDetails=1&limit=2`);
    const fullListJson = JSON.parse(fullListRes.body.toString('utf8')) as { ok: true; data: { runs: ManagedHarnessRunRecord[] } };
    assert.equal(fullListJson.data.runs.length, 2);
    assert.equal(fullListJson.data.runs[0]?.toolCalls.length, 40);

    // 3. GET /api/managed-harnesses/:runId always returns full detail
    const detailRes = await httpGetRaw(`${addr.baseUrl}/api/managed-harnesses/run-0`, { 'Accept-Encoding': 'gzip' });
    assert.equal(detailRes.headers['content-encoding'], 'gzip');
    const detailJson = JSON.parse(gunzipSync(detailRes.body).toString('utf8')) as { ok: true; data: { run: ManagedHarnessRunRecord } };
    assert.equal(detailJson.data.run.toolCalls.length, 40);
    assert.equal(detailJson.data.run.thinkingBuffer.length, 8000);

    // 4. Static JS asset >= 2KB gzipped
    const jsRes = await httpGetRaw(`${addr.baseUrl}/assets/index-abcd1234.js`, { 'Accept-Encoding': 'gzip' });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers['content-encoding'], 'gzip');
    assert.ok(gunzipSync(jsRes.body).toString('utf8').includes('console.log'));

    // 5. Small JSON < 2KB is NOT gzipped
    const healthRes = await httpGetRaw(`${addr.baseUrl}/api/health`, { 'Accept-Encoding': 'gzip' });
    assert.equal(healthRes.headers['content-encoding'], undefined);

    // 6. SSE stream is NEVER gzipped and initial managed_harnesses snapshot is slim
    const ssePayload = await new Promise<{ headers: http.IncomingHttpHeaders; runs: ManagedHarnessRunRecord[] }>((resolve, reject) => {
      const req = http.get(`${addr.baseUrl}/api/events?conversationId=${conv.id}`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const m = buf.match(/event: managed_harnesses\ndata: ([^\n]+)\n/);
          if (m) {
            req.destroy();
            resolve({ headers: res.headers, runs: (JSON.parse(m[1]!) as { runs: ManagedHarnessRunRecord[] }).runs });
          }
        });
      });
      req.on('error', (err) => { if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err); });
    });
    assert.equal(ssePayload.headers['content-encoding'], undefined);
    assert.equal(ssePayload.runs.length, 6);
    assert.equal(ssePayload.runs[0]?.detailsOmitted, true);
    assert.equal(ssePayload.runs[0]?.toolCalls.length, 0);
    assert.equal(ssePayload.runs[0]?.toolCallCount, 40);
  });

  it('ManagedHarnessManager debounces SQLite writes, keeps active run in memory, and emits coalesced slim SSE', async () => {
    const dir = mkTempDir('a211-mgr-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    cleanups.push(() => sqlite.close());
    const managedStore = new ManagedHarnessStore(sqlite.db);

    let upsertCount = 0;
    const origUpsert = managedStore.upsertRun.bind(managedStore);
    managedStore.upsertRun = (rec) => { upsertCount += 1; return origUpsert(rec); };

    const cleanupsLocal = cleanups; void cleanupsLocal;
    let emitEvent!: (partial: PartialTurnEvent) => void;
    let finishTurn!: () => void;
    const adapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(req: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
        const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
        let seq = 0;
        const emit = (partial: PartialTurnEvent) => {
          seq += 1;
          const ev = { ...partial, seq, sessionId: req.daemonSessionId ?? 'ds-1', partnerId: req.artifact.partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
          for (const l of listeners) l(ev);
        };
        emitEvent = emit;
        return {
          sessionId: req.daemonSessionId ?? 'ds-1',
          externalSessionId: 'ext-1',
          partnerId: req.artifact.partnerId,
          harness: 'claude-code',
          snapshot: req.artifact.snapshot,
          getState: () => ({
            sessionId: req.daemonSessionId ?? 'ds-1',
            partnerId: req.artifact.partnerId,
            harness: 'claude-code',
            cwd: dir,
            state: 'running',
            activeTurnId: 't-1',
            latestSeq: seq,
            runtimeEpochSha256: 'epoch-1',
            driftDetected: false,
            updatedAt: new Date().toISOString(),
          }),
          subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
          sendPrompt: () => new Promise<{ turnId: string }>((resolve) => {
            finishTurn = () => {
              emit({ kind: 'turn_completed', turnId: 't-1', stopReason: 'end_turn', usage: { totalContextTokens: 999 } });
              resolve({ turnId: 't-1' });
            };
          }),
          steer: async () => ({ ok: true, outcome: 'injected' }),
          abort: async () => undefined,
          close: async () => undefined,
          updateSessionConfig: async () => undefined,
          respondPermission: async () => undefined,
        };
      },
    };

    const sseRuns: ManagedHarnessRunRecord[] = [];
    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore: sqlite,
      workspaceRoot: dir,
      getBrokerClient: async () => ({ openSession: (req: OpenPartnerSessionRequest) => adapter.openSession(req), listSessions: async () => [], attachSession: async () => { throw new Error('unused'); } }) as never,
      emitStreamEvent: (ev) => {
        if (ev.payload.type === 'managed_harness_updated') sseRuns.push(ev.payload.run);
        return { seq: sseRuns.length, timestamp: new Date().toISOString(), ...ev } as DaemonStreamEnvelope;
      },
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-burst',
      parentPartnerId: 'lead',
      harness: 'claude-code',
      role: 'lo-worker',
      prompt: 'Burst test',
    });
    await new Promise((r) => setTimeout(r, 20));
    const upsertsAfterSpawn = upsertCount;

    // Burst 50 tool calls + big thinking/text deltas synchronously
    for (let i = 0; i < 50; i += 1) {
      emitEvent({ kind: 'thinking_delta', turnId: 't-1', delta: 'Z'.repeat(200) });
      emitEvent({
        kind: 'tool_call',
        turnId: 't-1',
        call: { toolCallId: `tc-${i}`, canonicalName: 'native/Read', kind: 'native', toolName: 'Read', arguments: { path: `f${i}.ts`, pad: 'Q'.repeat(400) }, status: 'completed', output: 'R'.repeat(1000), summary: `Read f${i}.ts` },
      });
    }
    emitEvent({ kind: 'text_delta', turnId: 't-1', delta: 'Tail output text' });

    // Immediately: SQLite did NOT rewrite 100 times synchronously, while in-memory getManagedHarness has all 50!
    assert.equal(upsertCount, upsertsAfterSpawn);
    assert.equal(manager.getManagedHarness(run.runId)?.toolCalls.length, 50);
    // SSE coalesced the burst (did not emit 101 events)
    assert.ok(sseRuns.length <= 3, `expected coalesced SSE <= 3, got ${sseRuns.length}`);

    // Wait for terminal finish -> immediate SQLite flush + immediate terminal slim SSE
    const waitDone = manager.waitManagedHarnesses([run.runId], 3000);
    finishTurn();
    const [settled] = await waitDone;
    assert.equal(settled?.status, 'completed');
    assert.equal(managedStore.getRun(run.runId)?.toolCalls.length, 50);

    const terminalSse = sseRuns[sseRuns.length - 1]!;
    assert.equal(terminalSse.status, 'completed');
    assert.equal(terminalSse.detailsOmitted, true);
    assert.equal(terminalSse.toolCallCount, 50);
    assert.equal(terminalSse.thinkingBuffer, '');
    assert.equal(terminalSse.segments, undefined);
    assert.ok(terminalSse.toolCalls.length <= 1);
    assert.ok(JSON.stringify(terminalSse).length < 6000);
  });

  it('paginates /dispatch-jobs, caches GET /api/projects, and batches listConversations', async () => {
    const dir = mkTempDir('a211-misc-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    cleanups.push(() => sqlite.close());

    // 1. Batched listConversations preserves members & runtimeConfig
    for (let i = 0; i < 5; i += 1) {
      sqlite.createConversation({
        id: `c-${i}`,
        kind: 'group',
        title: `Conv ${i}`,
        replyMode: 'mentioned',
        cwd: dir,
        keepAlive: true,
        members: [{ conversationId: `c-${i}`, partnerId: `p-${i}`, harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: i }],
        runtimeConfig: { modelOverride: `m-${i}` },
        createdAt: `2026-12-31T00:0${i}:00.000Z`,
        updatedAt: `2026-12-31T00:0${i}:00.000Z`,
      });
    }
    const convs = sqlite.listConversations();
    assert.equal(convs.length, 5);
    assert.equal(convs.find((c) => c.id === 'c-3')?.members[0]?.partnerId, 'p-3');
    assert.equal(convs.find((c) => c.id === 'c-3')?.runtimeConfig?.modelOverride, 'm-3');

    // 2. Dispatch pagination & Projects TTL cache over HTTP
    const fakeJobs = Array.from({ length: 140 }, (_, i) => ({
      id: `job-${i}`,
      conversationId: 'c-0',
      threadId: null,
      cwd: dir,
      parentPartnerId: 'lead',
      targetPartnerId: 'code',
      targetKind: 'partner' as const,
      runId: null,
      mode: 'write' as const,
      writePaths: [],
      delivery: 'new' as const,
      status: i < 2 ? 'running' : 'completed',
      title: `Job ${i}`,
      brief: 'B',
      affairKey: null,
      waveId: null,
      wakePolicy: 'each' as const,
      blockedByJobIds: [],
      priority: 0,
      resultSummary: null,
      errorMessage: null,
      createdAt: `2026-12-31T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      updatedAt: `2026-12-31T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      completedAt: i < 2 ? null : `2026-12-31T01:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    }));

    let projectListCalls = 0;
    const projectStore = new ProjectStore({ db: sqlite.db, stateDir: dir });
    const fakeService = {
      listProjects: async () => { projectListCalls += 1; return { projects: [], defaultCreationRoot: dir }; },
      createProject: async () => ({ id: 'p1', name: 'P1', rootPath: dir, extraDirs: [], icon: null, instructions: '', worktreeEnabled: false, defaultBaseBranch: null, pinned: false, createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z', registered: true, trees: [], conversationCount: 0, runningConversationCount: 0, reused: false }),
    };
    const stubFacade = {
      store: sqlite,
      getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, stateDir: dir }),
      listPartners: () => [],
      listConversations: () => convs,
      listPendingPermissions: () => [],
      listRoutines: () => [],
      listActiveTurns: () => [],
      subscribeStream: () => () => {},
      getConversationDispatchJobs: (conversationId: string) => ({ conversationId, jobs: fakeJobs, pendingQuestions: [], verifyLock: null }),
    } as unknown as DaemonServiceFacade;

    const routes = buildProjectRoutes(stubFacade, {
      route: (method, pathSpec, handler) => ({ method, pattern: new RegExp(`^${pathSpec.replace(/:([a-zA-Z0-9_]+)/g, '([^/]+)')}$`), paramNames: [], handler }),
      sendJson: () => {},
      readJsonBody: async () => ({}),
      parseSchema: (_s, raw) => raw as never,
    }, { store: projectStore, service: fakeService as never });
    assert.ok(routes.length > 0);

    const server = createDaemonHttpServer(stubFacade, { port: 0, stateDir: dir, webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const dispatchRes = await httpGetRaw(`${addr.baseUrl}/api/conversations/c-0/dispatch-jobs`);
    const dispatchJson = JSON.parse(dispatchRes.body.toString('utf8')) as { ok: true; data: { jobs: Array<{ id: string; status: string }> } };
    assert.equal(dispatchJson.data.jobs.length, 100);
    assert.equal(dispatchJson.data.jobs.filter((j) => j.status === 'running').length, 2);

    const dispatchAllRes = await httpGetRaw(`${addr.baseUrl}/api/conversations/c-0/dispatch-jobs?all=1`);
    const dispatchAllJson = JSON.parse(dispatchAllRes.body.toString('utf8')) as { ok: true; data: { jobs: Array<{ id: string }> } };
    assert.equal(dispatchAllJson.data.jobs.length, 140);

    // Direct test of projectRoutes caching
    const listRoute = routes.find((r) => r.method === 'GET' && r.pattern.source === '^\\/api\\/projects$')!;
    const createRoute = routes.find((r) => r.method === 'POST' && r.pattern.source === '^\\/api\\/projects$')!;
    const noopRes = { headersSent: true, writableEnded: true } as unknown as http.ServerResponse;
    await listRoute.handler({ req: {} as http.IncomingMessage, res: noopRes, url: new URL('http://127.0.0.1/api/projects') }, {});
    await listRoute.handler({ req: {} as http.IncomingMessage, res: noopRes, url: new URL('http://127.0.0.1/api/projects') }, {});
    assert.equal(projectListCalls, 1);

    await createRoute.handler({ req: {} as http.IncomingMessage, res: noopRes, url: new URL('http://127.0.0.1/api/projects') }, {});
    await listRoute.handler({ req: {} as http.IncomingMessage, res: noopRes, url: new URL('http://127.0.0.1/api/projects') }, {});
    assert.equal(projectListCalls, 2);
  });
});
