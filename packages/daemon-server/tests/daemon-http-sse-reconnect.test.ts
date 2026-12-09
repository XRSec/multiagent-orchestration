/**
 * Purpose: Real HTTP + SSE end-to-end integration tests including Keep-Daemon-Alive disconnect/reconnect recovery.
 * Context: Exercises createMbotDaemon over TCP loopback, Host/CORS guards, permission pause/resume, steer/abort, and routines.
 * Exports/Usage: Executed via `node --test tests/daemon-http-sse-reconnect.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter, HarnessSessionHandle, NormalizedTurnEvent, OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type DaemonStreamEnvelope, type PermissionTicketRecord } from '../src/index.ts';

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;
interface ParsedSseEvent { id?: string; event: string; data: unknown; }

const tempDirs: string[] = [];

function createSandbox(): { workspaceRoot: string; partnersRootDir: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-http-sse-test-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'worker-alpha');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'worker-alpha', name: 'Worker Alpha', description: 'Interactive HTTP/SSE worker',
      modelTier: 'flash', nativeTools: ['bash'], skills: [], mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Execute tasks carefully and ask permission when needed.\n');
  return { workspaceRoot: root, partnersRootDir, dbPath: path.join(root, 'daemon.sqlite') };
}

function createPermissionRig() {
  const recordedSteers: string[] = [];
  let abortedCount = 0;
  let seqSeed = 0;

  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seqSeed += 1;
      const sessionId = `http_sess_${seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let pendingResolve: ((input: { optionId?: string; cancelled?: boolean }) => void) | null = null;
      let activeTurnId = '';

      const emit = (ev: TurnEventInput) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };

      return {
        sessionId, externalSessionId: `ext_${sessionId}`, partnerId, harness: 'agy', snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness: 'agy', cwd: request.cwd, state,
          activeTurnId: state === 'running' ? activeTurnId : undefined,
          latestSeq: seq, runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'Checking ' });
            if (text.includes('NEED_PERM')) {
              const reqId = `perm_${tid}`;
              emit({
                kind: 'permission_requested', sessionId, turnId: tid, partnerId, timestamp: ts,
                requestId: reqId, toolName: 'bash', summary: 'Run diagnostic command',
                options: [{ optionId: 'allow', name: 'Allow' }, { optionId: 'deny', name: 'Deny' }],
              });
              pendingResolve = ({ optionId, cancelled }) => {
                const now = new Date().toISOString();
                emit({
                  kind: 'permission_resolved', sessionId, turnId: tid, partnerId, timestamp: now,
                  requestId: reqId, outcome: cancelled ? 'cancelled' : 'selected', optionId,
                });
                emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: now, delta: 'done!' });
                state = 'idle';
                emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: now, stopReason: 'end_turn' });
              };
              return;
            }
            if (text.includes('HOLD_FOR_ABORT')) return;
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'OK' });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer({ text }) {
          if (state !== 'running') return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
          recordedSteers.push(text);
          return { outcome: 'injected' };
        },
        async respondPermission(input) {
          const resolve = pendingResolve;
          pendingResolve = null;
          resolve?.(input);
        },
        async updateSessionConfig() {},
        async abort() {
          abortedCount += 1;
          pendingResolve = null;
          if (state === 'running') {
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: activeTurnId, partnerId, timestamp: new Date().toISOString(), stopReason: 'cancelled' });
          }
        },
        async close() {
          pendingResolve = null;
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };

  return { adapter, recordedSteers, getAbortedCount: () => abortedCount };
}

function rawHttpRequest(options: {
  port: number; method: string; path: string; headers?: Record<string, string>; body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1', port: options.port, method: options.method, path: options.path,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSseFrame(frame: string): ParsedSseEvent | null {
  const lines = frame.split('\n').filter((l) => !l.startsWith(':') && l.trim().length > 0);
  if (lines.length === 0) return null;
  let id: string | undefined;
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('id: ')) id = line.slice(4).trim();
    else if (line.startsWith('event: ')) event = line.slice(7).trim();
    else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
  }
  return dataLines.length === 0 ? null : { id, event, data: JSON.parse(dataLines.join('\n')) as unknown };
}

function openSseClient(port: number, pathWithQuery: string, headers?: Record<string, string>) {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let reqRef: http.ClientRequest | undefined;
  let resRef: http.IncomingMessage | undefined;

  const ready = new Promise<void>((resolve, reject) => {
    reqRef = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathWithQuery, headers }, (res) => {
      resRef = res;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const parsed = parseSseFrame(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          if (parsed) {
            events.push(parsed);
            while (waiters.length > 0) waiters.shift()!();
          }
        }
      });
      resolve();
    });
    reqRef.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
    reqRef.end();
  });

  return {
    ready,
    events,
    async waitFor(predicate: (ev: ParsedSseEvent) => boolean, label: string): Promise<ParsedSseEvent> {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const found = events.find(predicate);
        if (found) return found;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 25);
          waiters.push(() => { clearTimeout(t); resolve(); });
        });
      }
      throw new Error(`Timed out waiting for SSE event: ${label}`);
    },
    abort() {
      resRef?.destroy();
      reqRef?.destroy();
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Daemon HTTP + SSE Keep-Daemon-Alive reconnect & REST endpoints', () => {
  it('enforces Host/CORS guards and recovers mid-turn permission state across SSE disconnect & reconnect', async () => {
    const { workspaceRoot, partnersRootDir, dbPath } = createSandbox();
    const rig = createPermissionRig();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, workspaceRoot, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    let client1: ReturnType<typeof openSseClient> | undefined;
    let client2: ReturnType<typeof openSseClient> | undefined;
    let client3: ReturnType<typeof openSseClient> | undefined;

    try {
      const addr = await daemon.start();
      const evilHost = await rawHttpRequest({ port: addr.port, method: 'GET', path: '/api/health', headers: { Host: 'evil.example.com' } });
      assert.equal(evilHost.status, 403);
      assert.equal((JSON.parse(evilHost.body) as { error: { code: string } }).error.code, 'FORBIDDEN_HOST');

      const preflight = await rawHttpRequest({ port: addr.port, method: 'OPTIONS', path: '/api/health', headers: { Origin: 'http://localhost:5173' } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:5173');

      const convRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_live', kind: 'dm', title: 'Live Session', cwd: workspaceRoot, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
      });
      assert.equal(convRes.status, 201);

      client1 = openSseClient(addr.port, '/api/events');
      await client1.ready;
      await client1.waitFor((e) => e.event === 'pending_permissions', 'initial pending_permissions');

      const postRes = await fetch(`${addr.baseUrl}/api/conversations/conv_live/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'NEED_PERM run diagnostic' }),
      });
      assert.equal(postRes.status, 200);

      const permEv = await client1.waitFor((e) => e.event === 'permission_ticket', 'client1 permission_ticket');
      const permEnvelope = permEv.data as DaemonStreamEnvelope;
      assert.equal(permEnvelope.payload.type, 'permission_ticket');
      const requestId = permEnvelope.payload.ticket.requestId;
      const lastSeenByClient1 = Number(permEv.id);
      assert.ok(lastSeenByClient1 >= 1);

      client1.abort();
      await new Promise((r) => setTimeout(r, 20));

      const healthBody = (await (await fetch(`${addr.baseUrl}/api/health`)).json()) as {
        ok: true; data: { activeSessions: number; keepDaemonAlive: boolean };
      };
      assert.equal(healthBody.data.keepDaemonAlive, true);
      assert.ok(healthBody.data.activeSessions >= 1);

      client2 = openSseClient(addr.port, `/api/events?afterSeq=${lastSeenByClient1 - 1}`);
      await client2.ready;
      const snapEv = await client2.waitFor((e) => e.event === 'pending_permissions', 'client2 pending_permissions');
      const snapTickets = (snapEv.data as { tickets: PermissionTicketRecord[] }).tickets;
      assert.equal(snapTickets.some((t) => t.requestId === requestId && t.status === 'pending'), true);

      const replayedTicket = await client2.waitFor(
        (e) => e.event === 'permission_ticket' && (e.data as DaemonStreamEnvelope).isReplay === true,
        'client2 replayed permission_ticket',
      );
      assert.equal((replayedTicket.data as DaemonStreamEnvelope).seq, lastSeenByClient1);

      client3 = openSseClient(addr.port, '/api/events', { 'Last-Event-ID': String(lastSeenByClient1 - 1) });
      await client3.ready;
      await client3.waitFor(
        (e) => e.event === 'permission_ticket' && (e.data as DaemonStreamEnvelope).seq === lastSeenByClient1,
        'client3 Last-Event-ID replay',
      );

      const respondRes = await fetch(`${addr.baseUrl}/api/permissions/${requestId}/respond`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ optionId: 'allow' }),
      });
      assert.equal(respondRes.status, 200);

      await client2.waitFor(
        (e) => e.event === 'permission_ticket' && ((e.data as DaemonStreamEnvelope).payload as { ticket: PermissionTicketRecord }).ticket.status === 'selected',
        'permission_ticket selected',
      );
      await client2.waitFor(
        (e) => e.event === 'turn_event' && ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string } }).event.kind === 'turn_completed',
        'turn_completed',
      );
      const finalMsg = await client2.waitFor(
        (e) => e.event === 'message_created' && ((e.data as DaemonStreamEnvelope).payload as { message: { senderKind: string } }).message.senderKind === 'partner',
        'final partner message_created',
      );
      assert.equal(((finalMsg.data as DaemonStreamEnvelope).payload as { message: { content: string } }).message.content, 'Checking done!');
    } finally {
      client1?.abort();
      client2?.abort();
      client3?.abort();
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('supports REST steer, abort, and routine CRUD + manual run over HTTP', async () => {
    const { workspaceRoot, partnersRootDir, dbPath } = createSandbox();
    const rig = createPermissionRig();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, workspaceRoot, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_ctrl', kind: 'dm', title: 'Control Room', cwd: workspaceRoot, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
      });

      await fetch(`${addr.baseUrl}/api/conversations/conv_ctrl/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'HOLD_FOR_ABORT' }),
      });
      await new Promise((r) => setTimeout(r, 25));

      const scope = daemon.service.store.getPartnerScopeSession('conv_ctrl', null, 'worker-alpha');
      assert.ok(scope);

      const steerRes = await fetch(`${addr.baseUrl}/api/sessions/${scope.daemonSessionId}/steer`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Focus on logs' }),
      });
      assert.equal(steerRes.status, 200);
      assert.equal(((await steerRes.json()) as { data: { outcome: string } }).data.outcome, 'injected');
      assert.deepEqual(rig.recordedSteers, ['Focus on logs']);

      const abortRes = await fetch(`${addr.baseUrl}/api/sessions/${scope.daemonSessionId}/abort`, { method: 'POST' });
      assert.equal(abortRes.status, 200);
      assert.equal(rig.getAbortedCount(), 1);

      const createRtnRes = await fetch(`${addr.baseUrl}/api/routines`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rtn_http', name: 'HTTP Triggered Check', partnerId: 'worker-alpha', conversationId: 'conv_ctrl',
          prompt: 'Quick check', scheduleKind: 'interval', intervalMs: 60_000, silentWhenIdle: false,
        }),
      });
      assert.equal(createRtnRes.status, 201);

      const runRtnRes = await fetch(`${addr.baseUrl}/api/routines/rtn_http/run`, { method: 'POST' });
      assert.equal(runRtnRes.status, 200);
      const runJson = (await runRtnRes.json()) as { data: { routine: { lastStatus: string }; suppressedIdle: boolean } };
      assert.equal(runJson.data.routine.lastStatus, 'completed');
      assert.equal(runJson.data.suppressedIdle, false);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('includes activeTurns in GET /api/conversations/:id while running and returns [] once settled', async () => {
    const { workspaceRoot, partnersRootDir, dbPath } = createSandbox();
    const rig = createPermissionRig();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, workspaceRoot, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter }, autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_active', kind: 'dm', title: 'Active Turns Check', cwd: workspaceRoot, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
      });

      const idleRes = await fetch(`${addr.baseUrl}/api/conversations/conv_active`);
      assert.equal(idleRes.status, 200);
      const idleJson = (await idleRes.json()) as { data: { activeTurns: unknown[] } };
      assert.deepEqual(idleJson.data.activeTurns, []);

      await fetch(`${addr.baseUrl}/api/conversations/conv_active/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'HOLD_FOR_ABORT' }),
      });
      await new Promise((r) => setTimeout(r, 25));

      const runningRes = await fetch(`${addr.baseUrl}/api/conversations/conv_active`);
      assert.equal(runningRes.status, 200);
      const runningJson = (await runningRes.json()) as {
        data: { activeTurns: Array<{ conversationId: string; partnerId: string; status: string; daemonSessionId: string }> };
      };
      assert.equal(runningJson.data.activeTurns.length, 1);
      assert.equal(runningJson.data.activeTurns[0].conversationId, 'conv_active');
      assert.equal(runningJson.data.activeTurns[0].partnerId, 'worker-alpha');
      assert.equal(runningJson.data.activeTurns[0].status, 'running');

      const abortRes = await fetch(`${addr.baseUrl}/api/sessions/${runningJson.data.activeTurns[0].daemonSessionId}/abort`, { method: 'POST' });
      assert.equal(abortRes.status, 200);
      await new Promise((r) => setTimeout(r, 25));

      const settledRes = await fetch(`${addr.baseUrl}/api/conversations/conv_active`);
      assert.equal(settledRes.status, 200);
      const settledJson = (await settledRes.json()) as { data: { activeTurns: unknown[] } };
      assert.deepEqual(settledJson.data.activeTurns, []);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
