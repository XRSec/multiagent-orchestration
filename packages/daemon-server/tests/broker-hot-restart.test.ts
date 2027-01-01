/**
 * Purpose: End-to-end tests proving SessionRunnerBroker survival across daemon-server hot restarts with zero event loss.
 * Context: Spawns detached SessionRunnerBroker + child ACP stdio script, stops daemon1 mid-turn, buffers chunks, reconnects daemon2 + SSE.
 * Exports/Usage: Executed via `node --test tests/broker-hot-restart.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { readBrokerDiscoveryRecord } from '@multiagent/agent-bridge';
import {
  createMbotDaemon,
  type ActivePartnerTurnSnapshot,
  type ChatMessageRecord,
  type DaemonStreamEnvelope,
  type PermissionTicketRecord,
} from '../src/index.ts';
import { terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    if (task) await task();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createFakeAcpChildScript(dir: string, signalFile: string, pidFile: string): string {
  const scriptPath = path.join(dir, 'fake-agy-hot-restart.mjs');
  const lines = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
    `const SIGNAL_FILE = ${JSON.stringify(signalFile)};`,
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'let pendingPromptId = null;',
    'let turnNumber = 0;',
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    "const sendUpdate = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ext-live-1', update } });",
    'const watchMiddleSignal = () => {',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(SIGNAL_FILE)) return;',
    '    clearInterval(timer);',
    "    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: ' Buffered middle thinking.' } });",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Part 2 ' } });",
    "    sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', name: 'read_file', status: 'completed', rawOutput: 'ok' });",
    '  }, 15);',
    '};',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    '  if (msg.id !== undefined && !msg.method) {',
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Part 3!' } });",
    "    if (pendingPromptId !== null) { send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } }); pendingPromptId = null; }",
    '    return;',
    '  }',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-live-1' } }); return; }",
    "  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    '    turnNumber += 1;',
    '    if (turnNumber === 1) {',
    '      pendingPromptId = msg.id;',
    "      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Initial thinking.' } });",
    "      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Part 1 ' } });",
    "      sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc_1', name: 'read_file', rawInput: { Path: 'src/index.ts' }, status: 'in_progress' });",
    "      send({ jsonrpc: '2.0', id: 'srv-perm-1', method: 'session/request_permission', params: { toolCall: { title: 'run_shell' }, options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }] } });",
    '      watchMiddleSignal();',
    '      return;',
    '    }',
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Turn 2 alive!' } });",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
    '  }',
    '});',
  ];
  fs.writeFileSync(scriptPath, lines.join('\n'), { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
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

function openSseClient(port: number, pathWithQuery: string) {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let reqRef: http.ClientRequest | undefined;
  let resRef: http.IncomingMessage | undefined;

  const ready = new Promise<void>((resolve, reject) => {
    reqRef = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathWithQuery }, (res) => {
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
    async waitFor(predicate: (ev: ParsedSseEvent) => boolean, label: string, timeoutMs = 4_000): Promise<ParsedSseEvent> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20);
          waiters.push(() => { clearTimeout(timer); resolve(); });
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

describe('Detached SessionRunnerBroker hot-restart survival & zero-loss SSE recovery', () => {
  it('keeps broker and child ACP process alive across daemon stop/restart and recovers mid-turn stream + permissions', async () => {
    const root = createTempDir('mbot-hot-restart-');
    const stateDir = path.join(root, '.mbot');
    const dbPath = path.join(stateDir, 'daemon.sqlite');
    const partnersRootDir = path.join(root, 'partners');
    const partnerDir = path.join(partnersRootDir, 'worker-alpha');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(
      path.join(partnerDir, 'manifest.json'),
      JSON.stringify({ id: 'worker-alpha', name: 'Worker Alpha', description: 'Broker test worker', modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Execute tasks reliably.\n');

    const signalFile = path.join(root, 'emit-middle.flag');
    const pidFile = path.join(root, 'child-acp.pid');
    const fakeAgyPath = createFakeAcpChildScript(root, signalFile, pidFile);

    const daemon1 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', brokerEnv: { MBOT_AGY_COMMAND: fakeAgyPath }, permissionPolicy: 'ask',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    let daemon1Active = true;
    let daemon2: ReturnType<typeof createMbotDaemon> | undefined;
    let sse1: ReturnType<typeof openSseClient> | undefined;
    let sse2: ReturnType<typeof openSseClient> | undefined;

    try {
      const addr1 = await daemon1.start();
      const convRes = await fetch(`${addr1.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_hot', kind: 'dm', title: 'Hot Restart', cwd: root, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
      });
      assert.equal(convRes.status, 201);

      sse1 = openSseClient(addr1.port, '/api/events?conversationId=conv_hot');
      await sse1.ready;
      await sse1.waitFor((e) => e.event === 'pending_permissions', 'sse1 pending_permissions');

      const postRes = await fetch(`${addr1.baseUrl}/api/conversations/conv_hot/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Run live hot-restart task' }),
      });
      assert.equal(postRes.status, 200);

      const permEv = await sse1.waitFor((e) => e.event === 'permission_ticket', 'sse1 permission_ticket');
      const permEnv = permEv.data as DaemonStreamEnvelope;
      assert.equal(permEnv.payload.type, 'permission_ticket');
      const requestId = permEnv.payload.ticket.requestId;
      const lastSeenSeq1 = Number(permEv.id);
      assert.ok(lastSeenSeq1 >= 1);

      const discovery = readBrokerDiscoveryRecord(stateDir);
      assert.ok(discovery && discovery.pid > 0);
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0);

      // Hot-stop daemon1 WITHOUT killSessions: broker + child ACP process MUST survive.
      sse1.abort();
      await daemon1.stop();
      daemon1Active = false;

      assert.equal(isPidAlive(discovery.pid), true, 'Broker process must survive daemon1.stop()');
      assert.equal(isPidAlive(childPid), true, 'Child ACP process must survive daemon1.stop()');

      // Emit middle thinking/text/tool updates while zero daemon-server processes are running.
      fs.writeFileSync(signalFile, 'emit', 'utf8');
      await new Promise((r) => setTimeout(r, 140));

      // Boot daemon2 against the same stateDir + SQLite DB.
      daemon2 = createMbotDaemon({
        host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
        brokerMode: 'auto', permissionPolicy: 'ask', autoStartScheduler: false, sseKeepaliveMs: 0,
      });
      const addr2 = await daemon2.start();
      assert.equal(readBrokerDiscoveryRecord(stateDir)?.pid, discovery.pid);

      sse2 = openSseClient(addr2.port, `/api/events?conversationId=conv_hot&afterSeq=${lastSeenSeq1}`);
      await sse2.ready;

      const snapEv = await sse2.waitFor((e) => e.event === 'pending_permissions', 'sse2 pending_permissions');
      const snapTickets = (snapEv.data as { tickets: PermissionTicketRecord[] }).tickets;
      assert.equal(snapTickets.some((t) => t.requestId === requestId && t.status === 'pending'), true);

      const activeSnapEv = await sse2.waitFor((e) => e.event === 'active_turns', 'sse2 active_turns');
      const activeSnapData = activeSnapEv.data as { turns: ActivePartnerTurnSnapshot[]; snapshotSeq?: number };
      assert.equal(typeof activeSnapData.snapshotSeq, 'number');
      const snapshotSeq = activeSnapData.snapshotSeq!;
      assert.ok(snapshotSeq >= lastSeenSeq1);
      assert.equal(activeSnapData.turns.length, 1);
      const snapTurn = activeSnapData.turns[0];
      assert.equal(snapTurn.snapshotSeq, snapshotSeq);

      // Middle buffered events are either already folded into active_turns (<= snapshotSeq)
      // or arrive live as post-snapshot turn_events (> snapshotSeq); redundant <= snapshotSeq replays must be skipped.
      if (!snapTurn.thinkingBuffer.includes('Buffered middle thinking')) {
        await sse2.waitFor(
          (e) => e.event === 'turn_event' && Number(e.id) > snapshotSeq
            && ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string; delta?: string } }).event.kind === 'thinking_delta'
            && Boolean(((e.data as DaemonStreamEnvelope).payload as { event: { delta?: string } }).event.delta?.includes('Buffered middle thinking')),
          'post-snapshot middle thinking_delta',
        );
      } else {
        assert.ok(snapTurn.thinkingBuffer.includes('Initial thinking.'));
        assert.ok(snapTurn.segments?.some((s) => s.kind === 'thinking' && s.text.includes('Buffered middle thinking')));
      }
      if (!snapTurn.textBuffer.includes('Part 2 ')) {
        await sse2.waitFor(
          (e) => e.event === 'turn_event' && Number(e.id) > snapshotSeq
            && ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string; delta?: string } }).event.kind === 'text_delta'
            && ((e.data as DaemonStreamEnvelope).payload as { event: { delta?: string } }).event.delta === 'Part 2 ',
          'post-snapshot middle text_delta',
        );
      } else {
        assert.ok(snapTurn.textBuffer.includes('Part 1 '));
        assert.ok(snapTurn.segments?.some((s) => s.kind === 'text' && s.text.includes('Part 2 ')));
      }
      if (snapTurn.toolCalls.tc_1?.status !== 'completed') {
        await sse2.waitFor(
          (e) => e.event === 'turn_event' && Number(e.id) > snapshotSeq
            && ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string; call?: { status: string } } }).event.kind === 'tool_call_update'
            && ((e.data as DaemonStreamEnvelope).payload as { event: { call?: { status: string } } }).event.call?.status === 'completed',
          'post-snapshot middle tool_call_update',
        );
      }

      const leakedReplayTurnEvents = sse2.events.filter(
        (e) => e.event === 'turn_event' && Number(e.id) <= snapshotSeq,
      );
      assert.deepEqual(leakedReplayTurnEvents, []);

      const approveRes = await fetch(`${addr2.baseUrl}/api/permissions/${requestId}/respond`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ optionId: 'allow_once' }),
      });
      assert.equal(approveRes.status, 200);

      await sse2.waitFor(
        (e) => e.event === 'turn_event' && Number(e.id) > snapshotSeq
          && ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string; delta?: string } }).event.kind === 'text_delta'
          && ((e.data as DaemonStreamEnvelope).payload as { event: { delta?: string } }).event.delta === 'Part 3!',
        'post-snapshot Part 3! text_delta',
      );

      const partnerMsgEv = await sse2.waitFor(
        (e) => e.event === 'message_created' && Number(e.id) > snapshotSeq
          && ((e.data as DaemonStreamEnvelope).payload as { message: ChatMessageRecord }).message.senderKind === 'partner',
        'final partner message_created',
      );
      const partnerMsg = ((partnerMsgEv.data as DaemonStreamEnvelope).payload as { message: ChatMessageRecord }).message;
      assert.equal(partnerMsg.content, 'Part 1 Part 2 Part 3!');

      const msgListRes = await fetch(`${addr2.baseUrl}/api/conversations/conv_hot/messages`);
      const msgListJson = (await msgListRes.json()) as { ok: true; data: ChatMessageRecord[] };
      const persistedReply = msgListJson.data.find((m) => m.id === partnerMsg.id);
      assert.ok(persistedReply);
      const trajectory = persistedReply.meta?.trajectory as {
        thinking?: string;
        startedAt?: string;
        completedAt?: string;
        durationMs?: number;
        toolCalls?: Array<{ toolCallId: string; status: string }>;
      };
      assert.ok(trajectory);
      assert.equal(trajectory.thinking, 'Initial thinking. Buffered middle thinking.');
      assert.ok(trajectory.startedAt && trajectory.completedAt);
      assert.equal(typeof trajectory.durationMs, 'number');
      assert.equal(trajectory.toolCalls?.length, 1);
      assert.equal(trajectory.toolCalls?.[0]?.status, 'completed');

      // Verify follow-up turn works on the same surviving broker session & child PID.
      const turn2Res = await fetch(`${addr2.baseUrl}/api/conversations/conv_hot/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Follow up turn' }),
      });
      assert.equal(turn2Res.status, 200);
      await sse2.waitFor(
        (e) => e.event === 'message_created' && ((e.data as DaemonStreamEnvelope).payload as { message: ChatMessageRecord }).message.content === 'Turn 2 alive!',
        'turn 2 reply',
      );
      assert.equal(isPidAlive(childPid), true);

      sse2.abort();
      await daemon2.stop({ killSessions: true });
      daemon2 = undefined;
      assert.equal(readBrokerDiscoveryRecord(stateDir), undefined);
    } finally {
      sse1?.abort();
      sse2?.abort();
      if (daemon2) await daemon2.stop({ killSessions: true }).catch(() => {});
      if (daemon1Active) await daemon1.stop({ killSessions: true }).catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    }
  });
});
