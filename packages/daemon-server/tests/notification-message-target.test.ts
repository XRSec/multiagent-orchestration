/**
 * Purpose: End-to-end and unit verification for authoritative message_created messageId and msg deepLink propagation.
 * Context: Covers real MbotDaemonService producer -> SSE wire serialization, root/topic scope, absent IDs, special chars, filters, and Feishu preservation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/notification-message-target.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts, ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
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
} from '@multiagent/agent-bridge/contracts';
import {
  createDaemonHttpServer,
  DaemonSqliteStore,
  MbotDaemonService,
  NotificationService,
  type DaemonStreamEnvelope,
  type NotificationRecord,
  type NotificationStreamPayload,
} from '../src/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface ScriptedSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  emit(ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text: string): void;
  failTurn(message: string): void;
}

interface ParsedSseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePartner(partnersRootDir: string, id: string, name = `Name-${id}`): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name,
      description: `Partner ${id}`,
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createScriptedAdapter(harness: HarnessId, controls: ScriptedSessionControl[]): HarnessAdapter {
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
          ...ev,
          seq: ++evSeq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      const ctrl: ScriptedSessionControl = {
        request,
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
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: request.artifact.harness,
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          sentTexts.push(text);
          state = 'running';
          emit({ kind: 'turn_started', turnId: tid, promptText: text });
          return { turnId: tid };
        },
        async steer() {
          return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
        },
        async close() {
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
}

function openSseReader(url: string): {
  events: ParsedSseEvent[];
  waitForEvent: (predicate: (ev: ParsedSseEvent) => boolean, timeoutMs?: number) => Promise<ParsedSseEvent>;
} {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let closed = false;
  let reqError: Error | null = null;
  const req = http.get(url, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        idx = buffer.indexOf('\n\n');
        const lines = block.split('\n').filter((l) => !l.startsWith(':'));
        if (lines.length === 0) continue;
        let id: string | undefined;
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        events.push({ id, event, data: JSON.parse(dataLines.join('\n')) as unknown });
        for (const notify of waiters.splice(0)) notify();
      }
    });
  });
  req.on('error', (err) => {
    if (!closed) {
      reqError = err;
      for (const notify of waiters.splice(0)) notify();
    }
  });
  cleanups.push(() => {
    closed = true;
    req.destroy();
  });

  async function waitForEvent(predicate: (ev: ParsedSseEvent) => boolean, timeoutMs = 4_000): Promise<ParsedSseEvent> {
    if (reqError) throw reqError;
    const existing = events.find(predicate);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (reqError) throw reqError;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (reqError) throw reqError;
      const matched = events.find(predicate);
      if (matched) return matched;
    }
    throw new Error(`Timed out waiting for SSE event (received: ${events.map((e) => e.event).join(', ')})`);
  }

  return { events, waitForEvent };
}

async function startMockFeishuServer() {
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/open-apis/bot/v2/hook/mock`, requests };
}

async function startDaemonRig(controls: ScriptedSessionControl[]) {
  const workspaceRoot = mkTempDir('mbot-notif-target-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  stateDirs.push(stateDir);
  writePartner(partnersRootDir, 'worker1', 'Worker Alpha');

  const adapter = createScriptedAdapter('agy', controls);
  const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters: { agy: adapter, 'claude-code': adapter } });
  await brokerServer.start();
  cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
  const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);

  const service = new MbotDaemonService({
    partnersRootDir,
    workspaceRoot,
    stateDir,
    brokerClient,
    enforceClaudeAvailability: false,
    callbackRetryDelaysMs: [15, 30],
    callbackSettleDebounceMs: 25,
  });
  await service.reloadPartners();
  const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false });
  const addr = await httpServer.start();
  cleanups.push(async () => {
    await httpServer.stop();
    await service.close({ killSessions: true });
  });
  return { workspaceRoot, service, addr };
}

function asNotification(ev: ParsedSseEvent): NotificationRecord {
  const env = ev.data as DaemonStreamEnvelope;
  assert.equal(env.payload.type, 'notification');
  return (env.payload as NotificationStreamPayload).notification;
}

describe('A-154 daemon notification message target propagation', () => {
  it('propagates authoritative messageId and encoded msg deepLink from real producer through SSE for root, topic, and turn_error while preserving permissions and Feishu', async () => {
    const feishuMock = await startMockFeishuServer();
    const controls: ScriptedSessionControl[] = [];
    const { workspaceRoot, service, addr } = await startDaemonRig(controls);

    await fetch(`${addr.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remoteAccess: { publicBaseUrl: 'https://remote.mbot.test' },
        callbacks: {
          enabled: false,
          channels: [{ id: 'feishu_dev', name: 'Feishu Dev', kind: 'feishu_webhook', enabled: true, webhookUrl: feishuMock.url }],
        },
      }),
    });

    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Target Propagation DM',
      cwd: workspaceRoot,
      members: [{ partnerId: 'worker1' }],
      meta: { notifications: { level: 'all', outboundChannelIds: ['feishu_dev'] } },
    });

    const sse = openSseReader(`${addr.baseUrl}/api/events`);
    await sse.waitForEvent((ev) => ev.event === 'pending_permissions');

    // 1. Real root partner_reply -> serialized SSE notification carries exact DB message.id & ?conv=...&msg=...
    await service.postMessage({ conversationId: conv.id, content: 'Hello root', callerKind: 'human' });
    await waitFor(() => controls.length >= 1 && controls[0]!.sentTexts.length >= 1, 4_000, 'root turn prompt');
    controls[0]!.finishTurn('Root reply complete');

    const rootEv = await sse.waitForEvent(
      (ev) => ev.event === 'notification' && asNotification(ev).kind === 'partner_reply' && asNotification(ev).threadId === null,
    );
    const rootNotif = asNotification(rootEv);
    const rootPartnerMsgs = service.store.listMessages({ conversationId: conv.id, threadId: null }).filter((m) => m.senderKind === 'partner');
    assert.equal(rootPartnerMsgs.length, 1);
    const rootMsgId = rootPartnerMsgs[0]!.id;
    assert.equal(rootNotif.conversationId, conv.id);
    assert.equal(rootNotif.threadId, null);
    assert.equal(rootNotif.messageId, rootMsgId);
    assert.equal(rootNotif.deepLink, `?conv=${encodeURIComponent(conv.id)}&msg=${encodeURIComponent(rootMsgId)}`);

    // Feishu outbound behavior preserved: button url stays ?conv=<id>
    await waitFor(() => feishuMock.requests.length === 1, 4_000, 'feishu root card');
    const feishuCard = feishuMock.requests[0] as { card: { elements: Array<{ actions?: Array<{ url: string }> }> } };
    assert.equal(feishuCard.card.elements[1]?.actions?.[0]?.url, `https://remote.mbot.test/?conv=${encodeURIComponent(conv.id)}`);

    // 2. Real topic/thread partner_reply -> serialized SSE notification carries threadId, messageId, and ?conv=...&thread=...&msg=...
    const topic = service.createThread({ conversationId: conv.id, threadRootId: rootMsgId, title: 'Topic A' });
    await service.postMessage({ conversationId: conv.id, threadId: topic.id, content: 'Hello topic', callerKind: 'human' });
    await waitFor(() => controls.length >= 2 && controls[1]!.sentTexts.length >= 1, 4_000, 'topic turn prompt');
    controls[1]!.finishTurn('Topic reply complete');

    const topicEv = await sse.waitForEvent(
      (ev) => ev.event === 'notification' && asNotification(ev).kind === 'partner_reply' && asNotification(ev).threadId === topic.id,
    );
    const topicNotif = asNotification(topicEv);
    const topicPartnerMsgs = service.store.listMessages({ conversationId: conv.id, threadId: topic.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(topicPartnerMsgs.length, 1);
    const topicMsgId = topicPartnerMsgs[0]!.id;
    assert.equal(topicNotif.conversationId, conv.id);
    assert.equal(topicNotif.threadId, topic.id);
    assert.equal(topicNotif.messageId, topicMsgId);
    assert.equal(
      topicNotif.deepLink,
      `?conv=${encodeURIComponent(conv.id)}&thread=${encodeURIComponent(topic.id)}&msg=${encodeURIComponent(topicMsgId)}`,
    );

    // 3. Real permission_requested -> legacy non-message notification has NO messageId and NO msg= param
    controls[1]!.emit({
      kind: 'permission_requested',
      turnId: 'turn_perm_1',
      requestId: 'req_perm_1',
      toolName: 'bash',
      summary: 'ls -la',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const permEv = await sse.waitForEvent(
      (ev) => ev.event === 'notification' && asNotification(ev).kind === 'permission_request',
    );
    const permNotif = asNotification(permEv);
    assert.equal('messageId' in permNotif, false);
    assert.equal(permNotif.deepLink, `?conv=${encodeURIComponent(conv.id)}&thread=${encodeURIComponent(topic.id)}`);

    // 4. alerts_only filter: suppresses partner_reply (even with real message.id) while allowing turn_error with real messageId
    await service.updateConversation(conv.id, { meta: { notifications: { level: 'alerts_only', outboundChannelIds: [] } } });
    const notifCountBeforeAlertsOnly = sse.events.filter((e) => e.event === 'notification').length;
    await service.postMessage({ conversationId: conv.id, content: 'Should suppress reply', callerKind: 'human' });
    await waitFor(() => controls[0]!.sentTexts.length >= 2, 4_000, 'alerts_only reply prompt');
    controls[0]!.finishTurn('Suppressed under alerts_only');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sse.events.filter((e) => e.event === 'notification').length, notifCountBeforeAlertsOnly);

    await service.postMessage({ conversationId: conv.id, content: 'Trigger error', callerKind: 'human' });
    await waitFor(() => controls[0]!.sentTexts.length >= 3, 4_000, 'alerts_only error prompt');
    controls[0]!.failTurn('Upstream crash');
    const errEv = await sse.waitForEvent(
      (ev) => ev.event === 'notification' && asNotification(ev).kind === 'turn_error',
    );
    const errNotif = asNotification(errEv);
    const errMsgs = service.store
      .listMessages({ conversationId: conv.id, threadId: null })
      .filter((m) => m.senderKind === 'partner' && m.meta?.kind === 'turn_error');
    assert.equal(errMsgs.length, 1);
    assert.equal(errNotif.messageId, errMsgs[0]!.id);
    assert.equal(errNotif.deepLink, `?conv=${encodeURIComponent(conv.id)}&msg=${encodeURIComponent(errMsgs[0]!.id)}`);

    // 5. POST /api/notifications validates blank messageId (400) and propagates explicit messageId over SSE
    const badRest = await fetch(`${addr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad', body: 'Blank messageId', conversationId: conv.id, messageId: '   ' }),
    });
    assert.equal(badRest.status, 400);

    const okRest = await fetch(`${addr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'system',
        title: 'Direct target',
        body: 'Jump to specific message',
        conversationId: conv.id,
        threadId: topic.id,
        messageId: topicMsgId,
      }),
    });
    assert.equal(okRest.status, 200);
    const restEv = await sse.waitForEvent(
      (ev) => ev.event === 'notification' && asNotification(ev).kind === 'system' && asNotification(ev).messageId === topicMsgId,
    );
    assert.equal(
      asNotification(restEv).deepLink,
      `?conv=${encodeURIComponent(conv.id)}&thread=${encodeURIComponent(topic.id)}&msg=${encodeURIComponent(topicMsgId)}`,
    );
  });

  it('never infers missing messageId on blank/absent message.id or missing conversationId, and omits orphan msg=', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const emitted: DaemonStreamEnvelope[] = [];
    const service = new NotificationService({
      store,
      emitStreamEvent: (input) => {
        const env: DaemonStreamEnvelope = {
          seq: emitted.length + 1,
          conversationId: input.conversationId,
          threadId: input.threadId,
          timestamp: input.timestamp ?? '2026-12-19T00:00:00.000Z',
          payload: input.payload,
        };
        emitted.push(env);
        return env;
      },
    });
    const nowIso = '2026-12-19T00:00:00.000Z';
    store.upsertPartner({
      partnerId: 'p1',
      name: 'Alpha',
      description: 'Test',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha',
      updatedAt: nowIso,
    });
    store.createConversation({
      id: 'conv-absent',
      kind: 'dm',
      title: 'Absent ID Check',
      replyMode: 'all',
      cwd: os.tmpdir(),
      keepAlive: true,
      members: [{ conversationId: 'conv-absent', partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    // Seed an existing partner message in SQLite to prove NotificationService never infers it when message.id is absent
    store.appendMessage({
      id: 'msg-existing-in-db',
      streamSeq: 1,
      conversationId: 'conv-absent',
      threadId: null,
      senderKind: 'partner',
      senderId: 'p1',
      content: 'Earlier message',
      createdAt: nowIso,
    });
    store.createThread({
      id: 'th-absent',
      conversationId: 'conv-absent',
      threadRootId: 'msg-existing-in-db',
      title: 'Topic',
      createdAt: nowIso,
    });

    const missingCases = ['', '   ', undefined as unknown as string];
    for (let i = 0; i < missingCases.length; i += 1) {
      const res = service.handleStreamEnvelope({
        seq: i + 2,
        conversationId: 'conv-absent',
        threadId: 'th-absent',
        timestamp: nowIso,
        payload: {
          type: 'message_created',
          message: {
            rowId: i + 2,
            id: missingCases[i],
            streamSeq: i + 2,
            conversationId: 'conv-absent',
            threadId: 'th-absent',
            senderKind: 'partner',
            senderId: 'p1',
            content: `Reply without id #${i}`,
            mentions: [],
            createdAt: nowIso,
          },
        },
      });
      assert.equal(res?.published, true);
      assert.ok(res?.notification);
      assert.equal('messageId' in res.notification, false);
      assert.equal(res.notification.deepLink, '?conv=conv-absent&thread=th-absent');
    }
    assert.equal(emitted.length, 3, 'blank-id notifications must not collide on an empty dedupeKey');

    // Orphan messageId without conversationId must emit neither messageId nor deepLink
    const orphan = service.publish({ kind: 'system', title: 'Orphan', body: 'No conv', messageId: 'msg-orphan' });
    assert.equal(orphan.published, true);
    assert.ok(orphan.notification);
    assert.equal('messageId' in orphan.notification, false);
    assert.equal('deepLink' in orphan.notification, false);
  });

  it('canonically encodes special characters in conv, thread, and msg params compatible with Web workbench routing', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const service = new NotificationService({
      store,
      emitStreamEvent: (input) => ({
        seq: 1,
        conversationId: input.conversationId,
        threadId: input.threadId,
        timestamp: input.timestamp ?? '2026-12-19T00:00:00.000Z',
        payload: input.payload,
      }),
    });

    const specialConvId = 'conv/a b&c=1#2';
    const specialThreadId = 'th+1?x=2%3';
    const specialMsgId = 'msg:4/5?k=v&z=中文 100%';
    const res = service.handleStreamEnvelope({
      seq: 1,
      conversationId: specialConvId,
      threadId: specialThreadId,
      timestamp: '2026-12-19T00:00:00.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 1,
          id: specialMsgId,
          streamSeq: 1,
          conversationId: specialConvId,
          threadId: specialThreadId,
          senderKind: 'partner',
          senderId: 'partner-x',
          content: 'Encoded target check',
          mentions: [],
          createdAt: '2026-12-19T00:00:00.000Z',
        },
      },
    });
    assert.equal(res?.published, true);
    const notif = res?.notification;
    assert.ok(notif);
    assert.equal(notif.conversationId, specialConvId);
    assert.equal(notif.threadId, specialThreadId);
    assert.equal(notif.messageId, specialMsgId);

    const expectedDeepLink =
      `?conv=${encodeURIComponent(specialConvId)}` +
      `&thread=${encodeURIComponent(specialThreadId)}` +
      `&msg=${encodeURIComponent(specialMsgId)}`;
    assert.equal(notif.deepLink, expectedDeepLink);

    // Verify Web URL parser compatibility (same URL + URLSearchParams decoding used by workbenchRouter/notificationNavigation)
    const parsed = new URL(notif.deepLink!, 'https://mbot.invalid');
    assert.equal(parsed.pathname, '/');
    assert.equal(parsed.searchParams.get('conv'), specialConvId);
    assert.equal(parsed.searchParams.get('thread'), specialThreadId);
    assert.equal(parsed.searchParams.get('msg'), specialMsgId);

    // Verify canonical /chat/:convId?thread=...&msg=... round-trip encoding matches Web buildWorkbenchRouteUrl
    const canonicalWebUrl =
      `/chat/${encodeURIComponent(parsed.searchParams.get('conv')!)}` +
      `?thread=${encodeURIComponent(parsed.searchParams.get('thread')!)}` +
      `&msg=${encodeURIComponent(parsed.searchParams.get('msg')!)}`;
    const parsedCanonical = new URL(canonicalWebUrl, 'https://mbot.invalid');
    const pathSegments = parsedCanonical.pathname.split('/').filter(Boolean);
    assert.equal(pathSegments[0], 'chat');
    assert.equal(decodeURIComponent(pathSegments[1]!), specialConvId);
    assert.equal(parsedCanonical.searchParams.get('thread'), specialThreadId);
    assert.equal(parsedCanonical.searchParams.get('msg'), specialMsgId);
  });
});
