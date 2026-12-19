/**
 * Purpose: Unit and HTTP/SSE integration tests for Track T73 Part A centralized NotificationService.
 * Context: Verifies filtering, muted/trashed suppression, TTL dedupe, stream envelope hooks, POST /api/notifications, and live-only SSE.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t73-unified-notifications.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/index.ts, ../src/orchestrator/notification-service.ts, and ../src/db/sqlite-store.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createDaemonHttpServer,
  createMbotDaemon,
  DaemonSqliteStore,
  NotificationService,
  type DaemonServiceFacade,
  type DaemonStreamEnvelope,
  type NotificationStreamPayload,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

function createTempSandbox(prefix: string): { root: string; dbPath: string; partnersRootDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'helper-bot');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'helper-bot',
      name: 'Helper Bot',
      description: 'T73 test partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Be helpful.\n');
  return { root, dbPath: path.join(root, 'daemon.sqlite'), partnersRootDir };
}

function createMemoryServiceHarness(options?: { dedupeTtlMs?: number; initialNow?: number }) {
  const store = new DaemonSqliteStore(':memory:');
  cleanups.push(() => store.close());
  let currentNow = options?.initialNow ?? 1_700_000_000_000;
  let seq = 0;
  const emitted: DaemonStreamEnvelope[] = [];
  const service = new NotificationService({
    store,
    dedupeTtlMs: options?.dedupeTtlMs,
    now: () => currentNow,
    emitStreamEvent: (input) => {
      const env: DaemonStreamEnvelope = {
        seq: ++seq,
        conversationId: input.conversationId,
        threadId: input.threadId,
        timestamp: input.timestamp ?? new Date(currentNow).toISOString(),
        payload: input.payload,
      };
      emitted.push(env);
      return env;
    },
  });
  return {
    store,
    service,
    emitted,
    advanceTime: (ms: number) => {
      currentNow += ms;
    },
  };
}

function seedPartnerAndConversation(
  store: DaemonSqliteStore,
  options?: {
    conversationId?: string;
    kind?: 'dm' | 'group';
    dedicatedPartnerId?: string | null;
    title?: string;
    muted?: boolean;
    trashedAt?: string | null;
    partnerId?: string;
    partnerName?: string;
  },
) {
  const nowIso = '2026-12-09T04:00:00.000Z';
  const partnerId = options?.partnerId ?? 'partner-alpha';
  const conversationId = options?.conversationId ?? 'conv-1';
  store.upsertPartner({
    partnerId,
    name: options?.partnerName ?? 'Alpha Engineer',
    description: 'Test partner',
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha256-test',
    updatedAt: nowIso,
  });
  store.createConversation({
    id: conversationId,
    kind: options?.kind ?? 'dm',
    title: options?.title ?? 'Release Checklist',
    replyMode: 'all',
    cwd: os.tmpdir(),
    keepAlive: true,
    ...(options?.dedicatedPartnerId !== undefined ? { dedicatedPartnerId: options.dedicatedPartnerId } : {}),
    members: [{ conversationId, partnerId, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    meta: options?.muted ? { muted: true } : {},
    trashedAt: options?.trashedAt ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  return { partnerId, conversationId };
}

function openSseReader(url: string): {
  events: ParsedSseEvent[];
  waitForEvent: (predicate: (ev: ParsedSseEvent) => boolean, timeoutMs?: number) => Promise<ParsedSseEvent>;
  close: () => void;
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
        const data = JSON.parse(dataLines.join('\n')) as unknown;
        events.push({ id, event, data });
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
  const close = () => {
    closed = true;
    req.destroy();
  };
  cleanups.push(close);

  async function waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<ParsedSseEvent> {
    if (reqError) throw reqError;
    const existing = events.find(predicate);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (reqError) throw reqError;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 40);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (reqError) throw reqError;
      const matched = events.find(predicate);
      if (matched) return matched;
    }
    throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms (received: ${events.map((e) => e.event).join(', ')})`);
  }

  return { events, waitForEvent, close };
}

describe('T73 unified backend notifications', () => {
  it('NotificationService.publish filters NO_REPLY, blank fields, muted/trashed conversations, and deduplicates within TTL', () => {
    const { store, service, emitted, advanceTime } = createMemoryServiceHarness({ dedupeTtlMs: 3_000 });
    seedPartnerAndConversation(store, { conversationId: 'conv-muted', muted: true });
    seedPartnerAndConversation(store, { conversationId: 'conv-trashed', partnerId: 'p2', trashedAt: '2026-12-09T03:00:00.000Z' });
    seedPartnerAndConversation(store, { conversationId: 'conv-active', partnerId: 'p3' });

    assert.deepEqual(service.publish({ title: '   ', body: 'hello' }), { published: false, notification: null });
    assert.deepEqual(service.publish({ title: 'Notice', body: '  \n\t ' }), { published: false, notification: null });
    assert.deepEqual(service.publish({ title: 'Notice', body: ' NO_REPLY \n' }), { published: false, notification: null });
    assert.deepEqual(service.publish({ title: 'Muted', body: 'Ping', conversationId: 'conv-muted' }), {
      published: false,
      notification: null,
    });
    assert.deepEqual(service.publish({ title: 'Trashed', body: 'Ping', conversationId: 'conv-trashed' }), {
      published: false,
      notification: null,
    });
    assert.equal(emitted.length, 0);

    const longBody = `Line1\n\n   Line2   ${'x'.repeat(160)}`;
    const first = service.publish({
      kind: 'partner_reply',
      title: `  ${'T'.repeat(130)}  `,
      body: longBody,
      conversationId: 'conv-active',
      threadId: 'thread 1',
      partnerId: 'p3',
      dedupeKey: 'msg:1',
    });
    assert.equal(first.published, true);
    assert.ok(first.notification);
    assert.ok(first.notification.id.startsWith('notif_'));
    assert.equal(first.notification.kind, 'partner_reply');
    assert.equal(first.notification.title.length, 120);
    assert.ok(first.notification.title.endsWith('…'));
    assert.ok(first.notification.body.length <= 140);
    assert.ok(first.notification.body.endsWith('…'));
    assert.ok(first.notification.body.startsWith('Line1 Line2 '));
    assert.equal(first.notification.deepLink, '?conv=conv-active&thread=thread%201');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.payload.type, 'notification');

    // Duplicate dedupeKey within TTL is suppressed
    advanceTime(2_999);
    assert.deepEqual(
      service.publish({ title: 'Again', body: 'World', conversationId: 'conv-active', dedupeKey: 'msg:1' }),
      { published: false, notification: null },
    );
    assert.equal(emitted.length, 1);

    // Allowed again once TTL expires
    advanceTime(1);
    const afterTtl = service.publish({
      title: 'Again',
      body: 'World',
      conversationId: 'conv-active',
      dedupeKey: 'msg:1',
    });
    assert.equal(afterTtl.published, true);
    assert.equal(afterTtl.notification?.deepLink, '?conv=conv-active');
    assert.equal(emitted.length, 2);
  });

  it('NotificationService.handleStreamEnvelope converts live events and skips replay, NO_REPLY, resolved tickets, user messages, and idle routines', () => {
    const { store, service, emitted } = createMemoryServiceHarness();
    const { partnerId, conversationId } = seedPartnerAndConversation(store, {
      conversationId: 'conv-stream',
      title: 'Nightly Sync',
      partnerId: 'partner-alpha',
      partnerName: 'Alpha Bot',
    });
    store.createRoutine({
      id: 'routine-1',
      name: 'Daily Digest',
      partnerId,
      harness: 'agy',
      conversationId,
      threadId: null,
      prompt: 'Check status',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      enabled: true,
      persistentSession: false,
      silentWhenIdle: true,
      createdAt: '2026-12-09T04:00:00.000Z',
      updatedAt: '2026-12-09T04:00:00.000Z',
    });

    // Skip replay, notification loop, resolved permission, user message, NO_REPLY, and suppressedIdle routine
    assert.equal(
      service.handleStreamEnvelope({
        seq: 1,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        isReplay: true,
        payload: {
          type: 'message_created',
          message: {
            rowId: 1,
            id: 'm-replay',
            streamSeq: 1,
            conversationId,
            threadId: null,
            senderKind: 'partner',
            senderId: partnerId,
            content: 'Replayed reply',
            mentions: [],
            createdAt: '2026-12-09T04:00:00.000Z',
          },
        },
      }),
      null,
    );
    assert.equal(
      service.handleStreamEnvelope({
        seq: 2,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        payload: {
          type: 'notification',
          notification: { id: 'n-loop', kind: 'system', title: 'Loop', body: 'Guard', createdAt: '2026-12-09T04:00:00.000Z' },
        },
      }),
      null,
    );
    assert.equal(
      service.handleStreamEnvelope({
        seq: 3,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        payload: {
          type: 'permission_ticket',
          ticket: {
            requestId: 'req-done',
            daemonSessionId: 'ds-1',
            conversationId,
            threadId: null,
            partnerId,
            toolName: 'bash',
            summary: 'Run tests',
            options: [],
            status: 'selected',
            selectedOptionId: 'allow',
            createdAt: '2026-12-09T04:00:00.000Z',
          },
        },
      }),
      null,
    );
    assert.equal(
      service.handleStreamEnvelope({
        seq: 4,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        payload: {
          type: 'message_created',
          message: {
            rowId: 2,
            id: 'm-user',
            streamSeq: 4,
            conversationId,
            threadId: null,
            senderKind: 'user',
            senderId: 'user',
            content: 'Hello partner',
            mentions: [],
            createdAt: '2026-12-09T04:00:00.000Z',
          },
        },
      }),
      null,
    );
    assert.equal(
      service.handleStreamEnvelope({
        seq: 5,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        payload: {
          type: 'message_created',
          message: {
            rowId: 3,
            id: 'm-noreply',
            streamSeq: 5,
            conversationId,
            threadId: null,
            senderKind: 'partner',
            senderId: partnerId,
            content: 'NO_REPLY',
            mentions: [],
            createdAt: '2026-12-09T04:00:00.000Z',
          },
        },
      }),
      null,
    );
    assert.equal(
      service.handleStreamEnvelope({
        seq: 6,
        conversationId,
        timestamp: '2026-12-09T04:00:00.000Z',
        payload: { type: 'routine_triggered', routineId: 'routine-1', conversationId, suppressedIdle: true },
      }),
      null,
    );
    assert.equal(emitted.length, 0);

    // 1. Live pending permission_ticket
    const permRes = service.handleStreamEnvelope({
      seq: 7,
      conversationId,
      threadId: 'th-1',
      timestamp: '2026-12-09T04:00:01.000Z',
      payload: {
        type: 'permission_ticket',
        ticket: {
          requestId: 'req-1',
          daemonSessionId: 'ds-1',
          conversationId,
          threadId: 'th-1',
          partnerId,
          toolName: 'bash',
          summary: 'git status',
          options: [{ optionId: 'allow', name: 'Allow' }],
          status: 'pending',
          createdAt: '2026-12-09T04:00:01.000Z',
        },
      },
    });
    assert.equal(permRes?.published, true);
    assert.equal(permRes?.notification?.kind, 'permission_request');
    assert.equal(permRes?.notification?.title, 'MBot 权限确认');
    assert.equal(permRes?.notification?.body, 'Alpha Bot 请求 bash: git status');
    assert.equal(permRes?.notification?.messageId, undefined);
    assert.equal(permRes?.notification?.deepLink, `?conv=${conversationId}&thread=th-1`);

    // 2. Live partner message_created
    const msgRes = service.handleStreamEnvelope({
      seq: 8,
      conversationId,
      timestamp: '2026-12-09T04:00:02.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 4,
          id: 'm-ok',
          streamSeq: 8,
          conversationId,
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: '  Build succeeded cleanly.  ',
          mentions: [],
          createdAt: '2026-12-09T04:00:02.000Z',
        },
      },
    });
    assert.equal(msgRes?.published, true);
    assert.equal(msgRes?.notification?.kind, 'partner_reply');
    assert.equal(msgRes?.notification?.title, 'Alpha Bot');
    assert.equal(msgRes?.notification?.body, 'Build succeeded cleanly.');
    assert.equal(msgRes?.notification?.messageId, 'm-ok');
    assert.equal(msgRes?.notification?.deepLink, `?conv=${conversationId}&msg=m-ok`);

    // 3. Live partner turn_error
    const errRes = service.handleStreamEnvelope({
      seq: 9,
      conversationId,
      timestamp: '2026-12-09T04:00:03.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 5,
          id: 'm-err',
          streamSeq: 9,
          conversationId,
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: 'Process exited with code 1',
          mentions: [],
          meta: { kind: 'turn_error' },
          createdAt: '2026-12-09T04:00:03.000Z',
        },
      },
    });
    assert.equal(errRes?.published, true);
    assert.equal(errRes?.notification?.kind, 'turn_error');
    assert.equal(errRes?.notification?.title, 'Alpha Bot 执行异常');
    assert.equal(errRes?.notification?.body, 'Process exited with code 1');
    assert.equal(errRes?.notification?.messageId, 'm-err');
    assert.equal(errRes?.notification?.deepLink, `?conv=${conversationId}&msg=m-err`);

    // 4. Live routine_triggered (suppressedIdle: false)
    const routineRes = service.handleStreamEnvelope({
      seq: 10,
      conversationId,
      timestamp: '2026-12-09T04:00:04.000Z',
      payload: { type: 'routine_triggered', routineId: 'routine-1', conversationId, suppressedIdle: false },
    });
    assert.equal(routineRes?.published, true);
    assert.equal(routineRes?.notification?.kind, 'routine');
    assert.equal(routineRes?.notification?.title, '定时任务已触发');
    assert.equal(routineRes?.notification?.body, 'Nightly Sync');
    assert.equal(routineRes?.notification?.messageId, undefined);
    assert.equal(routineRes?.notification?.deepLink, `?conv=${conversationId}`);
    assert.equal(emitted.length, 4);
  });

  it('NotificationService displays group title with partner-attributed body for group chats while keeping partner titles for DMs and dedicated chats', () => {
    const { store, service } = createMemoryServiceHarness();
    const { partnerId, conversationId: groupId } = seedPartnerAndConversation(store, {
      conversationId: 'conv-group-core',
      kind: 'group',
      title: 'MBot 研发群',
      partnerId: 'lead-orchestrator',
      partnerName: 'Lead Orchestrator',
    });
    seedPartnerAndConversation(store, {
      conversationId: 'conv-dedicated-1',
      kind: 'group',
      dedicatedPartnerId: partnerId,
      title: 'Lead Dedicated Room',
      partnerId,
      partnerName: 'Lead Orchestrator',
    });
    seedPartnerAndConversation(store, {
      conversationId: 'conv-group-same-name',
      kind: 'group',
      title: 'Lead Orchestrator',
      partnerId,
      partnerName: 'Lead Orchestrator',
    });
    seedPartnerAndConversation(store, {
      conversationId: 'conv-group-blank',
      kind: 'group',
      title: '   ',
      partnerId,
      partnerName: 'Lead Orchestrator',
    });
    store.createRoutine({
      id: 'routine-group-1',
      name: '每日构建巡检',
      partnerId,
      harness: 'agy',
      conversationId: groupId,
      threadId: null,
      prompt: 'Check CI',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      enabled: true,
      persistentSession: false,
      silentWhenIdle: false,
      createdAt: '2026-12-09T04:00:00.000Z',
      updatedAt: '2026-12-09T04:00:00.000Z',
    });

    const replyRes = service.handleStreamEnvelope({
      seq: 1,
      conversationId: groupId,
      timestamp: '2026-12-09T04:01:00.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 1,
          id: 'm-grp-reply',
          streamSeq: 1,
          conversationId: groupId,
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: '全量验收通过。',
          mentions: [],
          createdAt: '2026-12-09T04:01:00.000Z',
        },
      },
    });
    assert.equal(replyRes?.published, true);
    assert.equal(replyRes?.notification?.title, 'MBot 研发群');
    assert.equal(replyRes?.notification?.body, 'Lead Orchestrator: 全量验收通过。');

    const errRes = service.handleStreamEnvelope({
      seq: 2,
      conversationId: groupId,
      timestamp: '2026-12-09T04:01:01.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 2,
          id: 'm-grp-err',
          streamSeq: 2,
          conversationId: groupId,
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: 'Command timed out',
          mentions: [],
          meta: { kind: 'turn_error' },
          createdAt: '2026-12-09T04:01:01.000Z',
        },
      },
    });
    assert.equal(errRes?.published, true);
    assert.equal(errRes?.notification?.title, 'MBot 研发群 执行异常');
    assert.equal(errRes?.notification?.body, 'Lead Orchestrator: Command timed out');

    const permRes = service.handleStreamEnvelope({
      seq: 3,
      conversationId: groupId,
      timestamp: '2026-12-09T04:01:02.000Z',
      payload: {
        type: 'permission_ticket',
        ticket: {
          requestId: 'req-grp-1',
          daemonSessionId: 'ds-grp',
          conversationId: groupId,
          threadId: null,
          partnerId,
          toolName: 'bash',
          summary: 'npm run verify',
          options: [{ optionId: 'allow', name: 'Allow' }],
          status: 'pending',
          createdAt: '2026-12-09T04:01:02.000Z',
        },
      },
    });
    assert.equal(permRes?.published, true);
    assert.equal(permRes?.notification?.title, 'MBot 研发群 · 权限确认');
    assert.equal(permRes?.notification?.body, 'Lead Orchestrator 请求 bash: npm run verify');

    const routineRes = service.handleStreamEnvelope({
      seq: 4,
      conversationId: groupId,
      timestamp: '2026-12-09T04:01:03.000Z',
      payload: { type: 'routine_triggered', routineId: 'routine-group-1', conversationId: groupId, suppressedIdle: false },
    });
    assert.equal(routineRes?.published, true);
    assert.equal(routineRes?.notification?.title, 'MBot 研发群 · 定时任务已触发');
    assert.equal(routineRes?.notification?.body, '每日构建巡检');

    // Dedicated 1:1 partner chat (even with kind='group') keeps partner name as title
    const dedicatedRes = service.handleStreamEnvelope({
      seq: 5,
      conversationId: 'conv-dedicated-1',
      timestamp: '2026-12-09T04:01:04.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 3,
          id: 'm-ded-reply',
          streamSeq: 5,
          conversationId: 'conv-dedicated-1',
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: 'Direct reply',
          mentions: [],
          createdAt: '2026-12-09T04:01:04.000Z',
        },
      },
    });
    assert.equal(dedicatedRes?.notification?.title, 'Lead Orchestrator');
    assert.equal(dedicatedRes?.notification?.body, 'Direct reply');

    // Group whose title matches the speaker avoids redundant "Partner: ..." prefix
    const sameNameRes = service.handleStreamEnvelope({
      seq: 6,
      conversationId: 'conv-group-same-name',
      timestamp: '2026-12-09T04:01:05.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 4,
          id: 'm-same-name',
          streamSeq: 6,
          conversationId: 'conv-group-same-name',
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: 'No duplicate prefix',
          mentions: [],
          createdAt: '2026-12-09T04:01:05.000Z',
        },
      },
    });
    assert.equal(sameNameRes?.notification?.title, 'Lead Orchestrator');
    assert.equal(sameNameRes?.notification?.body, 'No duplicate prefix');

    // Group with blank title gracefully falls back to partner name
    const blankTitleRes = service.handleStreamEnvelope({
      seq: 7,
      conversationId: 'conv-group-blank',
      timestamp: '2026-12-09T04:01:06.000Z',
      payload: {
        type: 'message_created',
        message: {
          rowId: 5,
          id: 'm-blank-title',
          streamSeq: 7,
          conversationId: 'conv-group-blank',
          threadId: null,
          senderKind: 'partner',
          senderId: partnerId,
          content: 'Fallback body',
          mentions: [],
          createdAt: '2026-12-09T04:01:06.000Z',
        },
      },
    });
    assert.equal(blankTitleRes?.notification?.title, 'Lead Orchestrator');
    assert.equal(blankTitleRes?.notification?.body, 'Fallback body');
  });

  it('POST /api/notifications validates input, delivers live-only SSE notifications without persisting to replay table, and returns 501 when unsupported', async () => {
    const sandbox = createTempSandbox('mbot-t73-http-');
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sandbox.dbPath,
      stateDir: path.join(sandbox.root, '.mbot'),
      workspaceRoot: sandbox.root,
      partnersRootDir: sandbox.partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const addr = await daemon.start();
    const sse1 = openSseReader(`${addr.baseUrl}/api/events`);
    await sse1.waitForEvent((ev) => ev.event === 'pending_permissions');

    // Invalid body -> 400
    const badRes = await fetch(`${addr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '   ', body: 'hello' }),
    });
    assert.equal(badRes.status, 400);

    // Valid body -> 200 & live SSE event
    const okRes = await fetch(`${addr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'system',
        title: 'MBot 测试通知',
        body: '双层通知通道已就绪（后端统一调度）。',
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      data: { published: boolean; notification: { id: string; kind: string; title: string; body: string } | null };
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.data.published, true);
    assert.equal(okJson.data.notification?.title, 'MBot 测试通知');

    const sseNotice = await sse1.waitForEvent((ev) => ev.event === 'notification');
    const sseEnv = sseNotice.data as DaemonStreamEnvelope;
    assert.equal(sseEnv.payload.type, 'notification');
    const sseNotification = (sseEnv.payload as NotificationStreamPayload).notification;
    assert.equal(sseNotification.id, okJson.data.notification?.id);
    assert.equal(sseNotification.messageId, undefined);
    assert.equal(sseNotification.deepLink, undefined);

    // NO_REPLY via REST -> 200 { published: false, notification: null }
    const noReplyRes = await fetch(`${addr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Skip', body: 'NO_REPLY' }),
    });
    assert.equal(noReplyRes.status, 200);
    const noReplyJson = (await noReplyRes.json()) as { ok: boolean; data: { published: boolean; notification: null } };
    assert.deepEqual(noReplyJson, { ok: true, data: { published: false, notification: null } });

    // Reconnecting with afterSeq=0 MUST NOT replay past notifications
    const sseReplay = openSseReader(`${addr.baseUrl}/api/events?afterSeq=0`);
    await sseReplay.waitForEvent((ev) => ev.event === 'pending_permissions');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sseReplay.events.some((ev) => ev.event === 'notification'), false);
    const persisted = daemon.service.store.listStreamEventsAfter(0);
    assert.equal(persisted.some((ev) => ev.payload.type === 'notification'), false);

    // Automatic stream hook via MbotDaemonService coordinator
    const conv = await daemon.service.createConversation({
      kind: 'dm',
      title: 'Live Hook Check',
      cwd: sandbox.root,
      members: [{ partnerId: 'helper-bot', harness: 'agy', role: 'lead' }],
    });
    daemon.service.coordinator.emitStreamEvent({
      conversationId: conv.id,
      payload: {
        type: 'permission_ticket',
        ticket: {
          requestId: 'req-e2e-1',
          daemonSessionId: 'ds-e2e',
          conversationId: conv.id,
          threadId: null,
          partnerId: 'helper-bot',
          toolName: 'read_file',
          summary: 'Inspect README.md',
          options: [{ optionId: 'allow', name: 'Allow' }],
          status: 'pending',
          createdAt: new Date().toISOString(),
        },
      },
    });
    const autoNotice = await sseReplay.waitForEvent(
      (ev) =>
        ev.event === 'notification' &&
        ((ev.data as DaemonStreamEnvelope).payload as NotificationStreamPayload).notification.kind === 'permission_request',
    );
    const autoPayload = (autoNotice.data as DaemonStreamEnvelope).payload as NotificationStreamPayload;
    assert.equal(autoPayload.notification.title, 'MBot 权限确认');
    assert.equal(autoPayload.notification.body, 'Helper Bot 请求 read_file: Inspect README.md');
    assert.equal(autoPayload.notification.messageId, undefined);
    assert.equal(autoPayload.notification.deepLink, `?conv=${conv.id}`);

    // Facade without publishNotification -> 501
    const minimalFacade = {
      getHealth: () => daemon.service.getHealth(),
      getSettings: () => daemon.service.getSettings(),
      listPendingPermissions: () => [],
      subscribeStream: () => () => {},
    } as unknown as DaemonServiceFacade;
    const minimalServer = createDaemonHttpServer(minimalFacade, {
      host: '127.0.0.1',
      port: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => minimalServer.stop());
    const minimalAddr = await minimalServer.start();
    const res501 = await fetch(`${minimalAddr.baseUrl}/api/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', body: 'Hello' }),
    });
    assert.equal(res501.status, 501);
  });
});
