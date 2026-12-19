/**
 * Purpose: Regression tests for composite-PK pending_queue_items migration, scope-isolated recovery, dual-busy semantics, and trusted provenance isolation.
 * Context: Verifies legacy DB upgrade, dual-busy cancel/recover/edit/drain, topic/DM queue controls, and GET/SSE/action isolation of internal traffic.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/pending-queue-scope-recovery.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite), @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  ClaudeCodeHarnessAdapter,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
} from '@multiagent/agent-bridge';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type DaemonStreamEnvelope,
  type MessageDispatchResult,
} from '../src/index.ts';
import { PendingQueueStore } from '../src/db/pending-queue-store.ts';
import { buildScopeKey, DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { PeerCommsService } from '../src/orchestrator/peer-comms-service.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      try { await fn(); } catch { /* ignore cleanup errors */ }
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox(partnerIds: readonly string[] = ['alpha', 'beta']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-pending-scope-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const id of partnerIds) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      id,
      name: id,
      description: id,
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }));
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
  }
  return { root, partnersRootDir, workspaceDir, dbPath: path.join(root, '.mbot', 'daemon.db'), stateDir: path.join(root, '.mbot') };
}

function createScriptedClaudeTransport() {
  const sentFramesBySession: Array<Array<Record<string, unknown>>> = [];
  const frameHandlersBySession: Array<Set<(frame: Record<string, unknown>) => void>> = [];
  const closeHandlersBySession: Array<Set<(info: ClaudeTransportCloseInfo) => void>> = [];

  const factory: ClaudeStreamTransportFactory = async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
    const closeHandlers = new Set<(info: ClaudeTransportCloseInfo) => void>();
    sentFramesBySession.push(sentFrames);
    frameHandlersBySession.push(frameHandlers);
    closeHandlersBySession.push(closeHandlers);
    const transport: ClaudeStreamTransport = {
      pid: 53000 + sentFramesBySession.length,
      async send(frame) {
        sentFrames.push(frame);
      },
      onFrame(handler) {
        frameHandlers.add(handler);
        return () => frameHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      async close() {},
    };
    return transport;
  };

  return {
    sentFramesBySession,
    factory,
    getUserPrompts(sessionIndex = 0): Array<Record<string, unknown>> {
      return (sentFramesBySession[sessionIndex] ?? []).filter((f) => f.type === 'user');
    },
    emitFrame(frame: Record<string, unknown>, sessionIndex = 0) {
      for (const h of [...(frameHandlersBySession[sessionIndex] ?? [])]) h(frame);
    },
    completeTurn(text: string, sessionIndex = 0) {
      this.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }, sessionIndex);
      this.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' }, sessionIndex);
    },
    parkOnAskUser(requestId: string, sessionIndex = 0) {
      this.emitFrame({
        type: 'control_request',
        request_id: requestId,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          tool_use_id: `tu_${requestId}`,
          input: { questions: [{ question: 'Proceed?', header: 'Gate', options: [{ label: 'yes' }] }] },
        },
      }, sessionIndex);
    },
  };
}

async function startTestDaemon(sandbox: ReturnType<typeof createSandbox>) {
  const bucket = new McpToolResultBucket();
  const mcp = new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });
  const claudeMock = createScriptedClaudeTransport();
  const service = new MbotDaemonService({
    dbPath: sandbox.dbPath,
    stateDir: sandbox.stateDir,
    partnersRootDir: sandbox.partnersRootDir,
    workspaceRoot: sandbox.workspaceDir,
    registerAgentsJson: 'none',
    brokerMode: 'in-process',
    enforceClaudeAvailability: false,
    autoStartScheduler: false,
    autoStartAgyUsageRefresher: false,
    permissionPolicy: 'auto-allow',
    adapters: {
      'claude-code': new ClaudeCodeHarnessAdapter({ transportFactory: claudeMock.factory, mcpLifecycleManager: mcp }),
    },
  });
  const server = createDaemonHttpServer(service, { port: 0, closeFacadeOnStop: true });
  const addr = await server.start();
  cleanups.push(() => server.stop());

  const events: DaemonStreamEnvelope[] = [];
  const unsub = service.subscribeStream((env) => events.push(env));
  cleanups.push(() => unsub());

  const api = async <T>(method: string, routePath: string, body?: unknown) => {
    const res = await fetch(`${addr.baseUrl}${routePath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  };

  return { service, claudeMock, events, api, stop: () => server.stop() };
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 3_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('PendingQueueStore legacy migration, scope isolation, and internal provenance', () => {
  it('1. Migrates legacy single-PK pending_queue_items atomically and idempotently, preserving data & indexes', () => {
    const sandbox = createSandbox();
    const store = new DaemonSqliteStore(sandbox.dbPath);
    const now = '2026-01-01T00:00:00.000Z';
    store.createConversation({
      id: 'conv_mig',
      kind: 'group',
      title: 'Migration Group',
      replyMode: 'all',
      cwd: sandbox.workspaceDir,
      keepAlive: true,
      members: [
        { conversationId: 'conv_mig', partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv_mig', partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    store.appendMessage({
      id: 'msg-user-1',
      streamSeq: 1,
      conversationId: 'conv_mig',
      senderKind: 'user',
      senderId: 'user',
      content: 'Clean user prompt',
      createdAt: now,
    });
    store.appendMessage({
      id: 'msg-sys-1',
      streamSeq: 2,
      conversationId: 'conv_mig',
      senderKind: 'system',
      senderId: 'alpha',
      content: '<cross_domain_dispatch>secret</cross_domain_dispatch>',
      createdAt: now,
    });

    // Seed legacy schema (message_id TEXT PRIMARY KEY) + custom index + legacy rows
    store.db.exec(`
      CREATE TABLE pending_queue_items (
        message_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        position INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'queue',
        state TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_pending_queue_scope_pos ON pending_queue_items(scope_key, position ASC);
      CREATE INDEX idx_pending_queue_custom_test ON pending_queue_items(updated_at DESC);
    `);
    const scopeAlpha = buildScopeKey('conv_mig', null, 'alpha');
    const scopeBeta = buildScopeKey('conv_mig', null, 'beta');
    const attJson = JSON.stringify([{ id: 'att-1', name: 'shot.png', mimeType: 'image/png', dataBase64: 'AAAA' }]);
    store.db.prepare(`
      INSERT INTO pending_queue_items (message_id, scope_key, position, sender_id, text, attachments_json, delivery_mode, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('msg-user-1', scopeAlpha, 0, 'user', 'Clean user prompt\n\n<group_blackboard mode="delta"></group_blackboard>', attJson, 'steer', 'queued', now, now);
    store.db.prepare(`
      INSERT INTO pending_queue_items (message_id, scope_key, position, sender_id, text, attachments_json, delivery_mode, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('msg-peer-1', scopeBeta, 0, 'alpha', '<peer_message from="@alpha">internal</peer_message>', null, 'queue', 'dispatching', now, now);
    store.db.prepare(`
      INSERT INTO pending_queue_items (message_id, scope_key, position, sender_id, text, attachments_json, delivery_mode, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('msg-sys-1', scopeBeta, 1, 'alpha', '<cross_domain_dispatch>secret</cross_domain_dispatch>', null, 'queue', 'queued', now, now);
    store.close();

    // Reopen with PendingQueueStore -> atomic migration
    const reopenedDb = new DatabaseSync(sandbox.dbPath);
    cleanups.push(() => reopenedDb.close());
    const queueStore = new PendingQueueStore(reopenedDb);

    // Idempotent second bootstrap
    const queueStore2 = new PendingQueueStore(reopenedDb);

    const tableInfo = reopenedDb.prepare('PRAGMA table_info(pending_queue_items)').all() as Array<{ name: string; pk: number }>;
    const pkCols = tableInfo.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    assert.deepEqual(pkCols, ['scope_key', 'message_id']);
    assert.equal(tableInfo.some((c) => c.name === 'visibility'), true);
    assert.equal(tableInfo.some((c) => c.name === 'display_text'), true);

    const indexes = reopenedDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_queue_items'")
      .all() as Array<{ name: string }>;
    assert.equal(indexes.some((i) => i.name === 'idx_pending_queue_scope_pos'), true);
    assert.equal(indexes.some((i) => i.name === 'idx_pending_queue_custom_test'), true);

    const migrated = queueStore2.listAll();
    assert.equal(migrated.length, 3);
    const userRow = migrated.find((r) => r.messageId === 'msg-user-1')!;
    assert.equal(userRow.visibility, 'user');
    assert.equal(userRow.displayText, 'Clean user prompt');
    assert.equal(userRow.deliveryMode, 'steer');
    assert.equal(userRow.attachments?.length, 1);
    const peerRow = migrated.find((r) => r.messageId === 'msg-peer-1')!;
    assert.equal(peerRow.visibility, 'internal');
    assert.equal(peerRow.state, 'dispatching');
    const sysRow = migrated.find((r) => r.messageId === 'msg-sys-1')!;
    assert.equal(sysRow.visibility, 'internal');

    // Composite PK now allows the same messageId in both alpha and beta scopes independently
    queueStore.replaceScopeQueue(scopeBeta, [
      {
        messageId: 'msg-user-1',
        senderId: 'user',
        recipientId: scopeBeta,
        text: 'Clean user prompt',
        deliveryMode: 'steer',
        createdAt: now,
        updatedAt: now,
      },
    ]);
    assert.equal(queueStore.listScope(scopeAlpha).some((r) => r.messageId === 'msg-user-1'), true);
    assert.equal(queueStore.listScope(scopeBeta).some((r) => r.messageId === 'msg-user-1'), true);
  });

  it('2. Dual-busy cancel one, recover other across restart, and drain once without losing shared/delivered history', async () => {
    const sandbox = createSandbox(['alpha', 'beta']);
    const d1 = await startTestDaemon(sandbox);
    const conv = await d1.service.createConversation({
      kind: 'group',
      title: 'Dual Recovery Group',
      replyMode: 'all',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await d1.api('POST', `/api/conversations/${conv.id}/messages`, { content: 'Start both' });
    await waitFor(() => (d1.claudeMock.getUserPrompts(0).length === 1 && d1.claudeMock.getUserPrompts(1).length === 1 ? true : undefined), 'both started');
    d1.claudeMock.parkOnAskUser('req-alpha-1', 0);
    d1.claudeMock.parkOnAskUser('req-beta-1', 1);
    await waitFor(
      () => (d1.events.filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending').length >= 2 ? true : undefined),
      'both parked',
    );

    const dualSteer = await d1.api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: 'Shared queued steer', deliveryMode: 'steer' },
    );
    assert.equal(dualSteer.status, 200);
    const sharedMsg = dualSteer.json.data!.userMessage;
    assert.equal(dualSteer.json.data!.dispatches.filter((d) => d.action === 'queued').length, 2);
    assert.equal(d1.service.pendingQueueStore.listAll().length, 2);

    // Cancel alpha's copy only -> beta's copy & shared userMessage survive
    const cancelRes = await d1.api<{ cancelled: boolean; items: ConversationQueueItem[] }>(
      'DELETE',
      `/api/conversations/${conv.id}/queue/${sharedMsg.id}?recipientId=alpha`,
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.data?.cancelled, true);
    assert.deepEqual(cancelRes.json.data?.items.map((i) => [i.recipientId, i.messageId]), [['beta', sharedMsg.id]]);
    assert.equal(d1.service.store.getMessageById(sharedMsg.id)?.meta?.queuedPending, true);

    // Simulate daemon restart on same SQLite DB -> recoverPendingQueues() must recover ONLY beta and drain once
    await d1.stop();
    const d2 = await startTestDaemon(sandbox);
    await d2.service.reconcileBrokerSessions();

    await waitFor(() => (d2.claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'beta recovered & drained once');
    assert.equal(d2.claudeMock.sentFramesBySession.length, 1, 'cancelled alpha scope must not be recovered or woken');
    d2.claudeMock.completeTurn('Beta recovered reply', 0);
    await waitFor(() => (d2.service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'recovered turn settled');

    assert.equal(d2.service.pendingQueueStore.listAll().length, 0);
    const persisted = d2.service.store.getMessageById(sharedMsg.id)!;
    assert.equal(persisted.meta?.queuedPending, undefined);
    assert.equal(typeof persisted.meta?.deliveredAt, 'string');
  });

  it('3. Dual-busy first drain preserves delivered history on second cancel; independent edits stay scope-isolated; exactly-once reanchor on dual drain', async () => {
    const sandbox = createSandbox(['alpha', 'beta']);
    const d = await startTestDaemon(sandbox);
    const conv = await d.service.createConversation({
      kind: 'group',
      title: 'Dual Drain & Edit',
      replyMode: 'all',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await d.api('POST', `/api/conversations/${conv.id}/messages`, { content: 'Turn 1' });
    await waitFor(() => (d.claudeMock.getUserPrompts(0).length === 1 && d.claudeMock.getUserPrompts(1).length === 1 ? true : undefined), 'both busy');
    d.claudeMock.parkOnAskUser('req-a-1', 0);
    d.claudeMock.parkOnAskUser('req-b-1', 1);
    await waitFor(
      () => (d.events.filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending').length >= 2 ? true : undefined),
      'both permissions',
    );

    const dual1 = await d.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: 'Original dual 1', deliveryMode: 'steer',
    });
    const msg1 = dual1.json.data!.userMessage;
    const dual2 = await d.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: 'Original dual 2', deliveryMode: 'steer',
    });
    const msg2 = dual2.json.data!.userMessage;

    // Edit alpha's copy of msg1 -> beta retains Original dual 1
    const patchAlpha = await d.api<{ item: ConversationQueueItem; items: ConversationQueueItem[] }>(
      'PATCH',
      `/api/conversations/${conv.id}/queue/${msg1.id}`,
      { recipientId: 'alpha', text: 'Edited alpha 1' },
    );
    assert.equal(patchAlpha.status, 200);
    assert.equal(patchAlpha.json.data?.item.recipientId, 'alpha');
    assert.equal(patchAlpha.json.data?.item.text, 'Edited alpha 1');
    const betaItem = patchAlpha.json.data?.items.find((i) => i.recipientId === 'beta' && i.messageId === msg1.id);
    assert.equal(betaItem?.text, 'Original dual 1');

    // Complete alpha turn 1 -> alpha drains Edited alpha 1 & Original dual 2, re-anchoring msg1 & msg2 ONCE
    const tickets = d.events
      .filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending')
      .map((e) => (e.payload.type === 'permission_ticket' ? e.payload.ticket : null))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    await d.api('POST', `/api/permissions/${tickets.find((t) => t.partnerId === 'alpha')!.requestId}/respond`, { answers: { 'Proceed?': 'yes' } });
    d.claudeMock.completeTurn('Alpha T1', 0);
    await waitFor(() => (d.claudeMock.getUserPrompts(0).length === 2 ? true : undefined), 'alpha drained msg1');
    const alphaMsg1Prompt = JSON.stringify(d.claudeMock.getUserPrompts(0)[1]);
    assert.match(alphaMsg1Prompt, /Edited alpha 1/);
    d.claudeMock.completeTurn('Alpha T2', 0);
    await waitFor(() => (d.claudeMock.getUserPrompts(0).length === 3 ? true : undefined), 'alpha drained msg2');
    d.claudeMock.completeTurn('Alpha T3', 0);

    // msg1 is already delivered by alpha; cancelling beta's copy of msg1 MUST NOT delete delivered user history!
    const cancelBeta1 = await d.api<{ cancelled: boolean; items: ConversationQueueItem[] }>(
      'DELETE',
      `/api/conversations/${conv.id}/queue/${msg1.id}?recipientId=beta`,
    );
    assert.equal(cancelBeta1.status, 200);
    assert.equal(cancelBeta1.json.data?.cancelled, true);
    assert.ok(d.service.store.getMessageById(msg1.id), 'delivered shared user message must never be deleted');

    const msg2RowIdBeforeBeta = d.service.store.getMessageById(msg2.id)!.rowId;
    const msg2CreatedEventsBefore = d.events.filter(
      (e) => e.payload.type === 'message_created' && e.payload.message.id === msg2.id,
    ).length;

    // Now complete beta turn 1 -> beta drains msg2 ONCE without re-anchoring msg2 a second time
    await d.api('POST', `/api/permissions/${tickets.find((t) => t.partnerId === 'beta')!.requestId}/respond`, { answers: { 'Proceed?': 'yes' } });
    d.claudeMock.completeTurn('Beta T1', 1);
    await waitFor(() => (d.claudeMock.getUserPrompts(1).length === 2 ? true : undefined), 'beta drained msg2');
    d.claudeMock.completeTurn('Beta T2', 1);
    await waitFor(() => (d.service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'all turns settled');

    assert.equal(d.service.store.getMessageById(msg2.id)!.rowId, msg2RowIdBeforeBeta, 'second drain must not re-anchor already delivered msg2');
    const msg2CreatedEventsAfter = d.events.filter(
      (e) => e.payload.type === 'message_created' && e.payload.message.id === msg2.id,
    ).length;
    assert.equal(msg2CreatedEventsAfter, msg2CreatedEventsBefore, 'second drain must not emit duplicate message_created');
  });

  it('4. Trusted provenance isolates internal traffic (GET/SSE/actions) while allowing user literal XML, topic/DM controls, and internal scheduling', async () => {
    const sandbox = createSandbox(['alpha', 'beta']);
    const d = await startTestDaemon(sandbox);
    const conv = await d.service.createConversation({
      kind: 'group',
      title: 'Provenance & Topic Isolation',
      replyMode: 'mentioned',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });

    // Root message to anchor topic thread
    const rootPost = await d.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: '@alpha root init',
      mentions: ['alpha'],
    });
    await waitFor(() => (d.claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'root turn');
    d.claudeMock.completeTurn('Root done', 0);
    await waitFor(() => (d.service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'root settled');

    const topic = d.service.createThread({
      id: 'thr_secret_topic',
      conversationId: conv.id,
      threadRootId: rootPost.json.data!.userMessage.id,
      title: 'Secret Topic Title',
    });

    // Start active turn on alpha in topic thread and park on AskUserQuestion
    await d.api('POST', `/api/conversations/${conv.id}/messages`, {
      threadId: topic.id,
      content: '@alpha start topic',
      mentions: ['alpha'],
    });
    await waitFor(() => (d.claudeMock.getUserPrompts(1).length === 1 ? true : undefined), 'topic turn 1');
    d.claudeMock.parkOnAskUser('req-topic-1', 1);
    const permEv = await waitFor(
      () => d.events.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'),
      'topic perm',
    );
    const topicReqId = permEv.payload.type === 'permission_ticket' ? permEv.payload.ticket.requestId : '';

    // 1) Queue an internal plain-text wake/handoff/peer item directly via PeerCommsService and dispatchTaskHandoff
    const peerComms = new PeerCommsService({
      store: d.service.store,
      sessionPool: d.service.coordinator.sessionPool,
      coordinator: d.service.coordinator,
    });
    const peerRes = await peerComms.sendToPeer(
      { conversationId: conv.id, threadId: topic.id, partnerId: 'beta' },
      { target: 'alpha', message: 'PLAIN INTERNAL SECRET WITHOUT XML TAGS', deliveryMode: 'steer' },
    );
    assert.equal(peerRes.wakeKind, 'queued');

    const handoff = await d.service.createTaskHandoff({
      conversationId: conv.id,
      threadId: topic.id,
      fromPartnerId: 'beta',
      toPartnerId: 'alpha',
      objective: 'INTERNAL HANDOFF SECRET',
      deliveryMode: 'queue',
    });
    assert.equal(handoff.status, 'queued');
    assert.ok(handoff.queuedMessageId);

    // 2) Queue TWO user messages in the topic, one containing literal <peer_message> text!
    const literalXmlContent = '@alpha inspect <peer_message from="@x">user-owned-text</peer_message>';
    const u1 = await d.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      threadId: topic.id,
      content: literalXmlContent,
      mentions: ['alpha'],
      deliveryMode: 'steer',
    });
    const u2 = await d.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      threadId: topic.id,
      content: '@alpha second topic user item',
      mentions: ['alpha'],
      deliveryMode: 'steer',
    });
    const u1Id = u1.json.data!.userMessage.id;
    const u2Id = u2.json.data!.userMessage.id;

    // GET /queue for topic must expose ONLY u1 & u2 (with clean text, zero [Thread "Secret Topic Title"], zero internal items)
    const topicQueue = await d.api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue?threadId=${topic.id}`);
    assert.equal(topicQueue.status, 200);
    assert.deepEqual(
      topicQueue.json.data?.items.map((i) => [i.messageId, i.position, i.text]),
      [
        [u1Id, 0, literalXmlContent],
        [u2Id, 1, '@alpha second topic user item'],
      ],
    );

    // Main queue must remain isolated (empty)
    const mainQueue = await d.api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(mainQueue.json.data?.items.length, 0);

    // SSE queue_updated must NEVER include any internal items or Secret Topic Title prefix
    const queueUpdatedEvents = d.events.filter((e) => e.payload.type === 'queue_updated');
    for (const ev of queueUpdatedEvents) {
      if (ev.payload.type !== 'queue_updated') continue;
      for (const item of ev.payload.items) {
        assert.equal(item.text.includes('PLAIN INTERNAL SECRET'), false);
        assert.equal(item.text.includes('INTERNAL HANDOFF SECRET'), false);
        assert.equal(item.text.includes('Secret Topic Title'), false);
        assert.equal(item.text.includes('<group_blackboard'), false);
      }
    }

    // Internal queue item MUST NOT be actionable via PATCH / DELETE / promote / move
    const internalId = handoff.queuedMessageId!;
    const patchInternal = await d.api('PATCH', `/api/conversations/${conv.id}/queue/${internalId}`, {
      recipientId: 'alpha', text: 'tamper', threadId: topic.id,
    });
    assert.equal(patchInternal.status, 404);
    const moveInternal = await d.api('POST', `/api/conversations/${conv.id}/queue/${internalId}/move`, {
      recipientId: 'alpha', newIndex: 0, threadId: topic.id,
    });
    assert.equal(moveInternal.status, 404);
    const promoteInternal = await d.api('POST', `/api/conversations/${conv.id}/queue/${internalId}/promote`, {
      recipientId: 'alpha', threadId: topic.id,
    });
    assert.equal(promoteInternal.status, 404);
    const delInternal = await d.api<{ cancelled: boolean }>('DELETE', `/api/conversations/${conv.id}/queue/${internalId}?recipientId=alpha&threadId=${topic.id}`);
    assert.equal(delInternal.status, 200);
    assert.equal(delInternal.json.data?.cancelled, false);

    // User move & edit on topic queue works relative to user-visible positions even with internal items ahead in raw hub
    const moveU2 = await d.api<{ items: ConversationQueueItem[] }>('POST', `/api/conversations/${conv.id}/queue/${u2Id}/move`, {
      recipientId: 'alpha', newIndex: 0, threadId: topic.id,
    });
    assert.equal(moveU2.status, 200);
    assert.deepEqual(moveU2.json.data?.items.map((i) => i.messageId), [u2Id, u1Id]);

    const editU2 = await d.api<{ item: ConversationQueueItem }>('PATCH', `/api/conversations/${conv.id}/queue/${u2Id}`, {
      recipientId: 'alpha', text: '@alpha second topic edited', threadId: topic.id,
    });
    assert.equal(editU2.status, 200);
    assert.equal(editU2.json.data?.item.text, '@alpha second topic edited');

    // Answer permission & settle Turn 1 -> ALL 4 items (2 internal + 2 user) drain internally in schedule order!
    await d.api('POST', `/api/permissions/${topicReqId}/respond`, { answers: { 'Proceed?': 'yes' } });
    d.claudeMock.completeTurn('Topic T1', 1);
    for (let turn = 2; turn <= 5; turn += 1) {
      await waitFor(() => (d.claudeMock.getUserPrompts(1).length >= turn ? true : undefined), `topic turn ${turn}`);
      d.claudeMock.completeTurn(`Topic T${turn}`, 1);
    }
    await waitFor(() => (d.service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'topic queue drained');
    const allPromptsText = d.claudeMock.getUserPrompts(1).map((p) => JSON.stringify(p)).join('\n');
    assert.match(allPromptsText, /PLAIN INTERNAL SECRET WITHOUT XML TAGS/);
    assert.match(allPromptsText, /INTERNAL HANDOFF SECRET/);
    assert.match(allPromptsText, /@alpha second topic edited/);
    assert.match(allPromptsText, /user-owned-text/);
  });

  it('5. DM controls remain intact and internal queued items survive restart hidden from GET/SSE yet drain internally', async () => {
    const sandbox = createSandbox(['alpha']);
    const d1 = await startTestDaemon(sandbox);
    const dm = await d1.service.createConversation({
      kind: 'dm',
      title: 'DM & Internal Recovery',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
    });

    await d1.api('POST', `/api/conversations/${dm.id}/messages`, { content: 'DM Turn 1' });
    await waitFor(() => (d1.claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'dm turn 1');

    // Enqueue 2 DM user items + 1 internal task handoff item
    const q1 = await d1.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${dm.id}/messages`, { content: 'DM queued 1' });
    const q2 = await d1.api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${dm.id}/messages`, { content: 'DM queued 2' });
    const handoff = await d1.service.createTaskHandoff({
      conversationId: dm.id,
      fromPartnerId: 'alpha',
      toPartnerId: 'alpha',
      objective: 'INTERNAL DM HANDOFF SURVIVES RESTART',
      deliveryMode: 'queue',
    });
    assert.equal(handoff.status, 'queued');

    // DM controls: list, edit, move, cancel
    const dmList = await d1.api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${dm.id}/queue`);
    assert.equal(dmList.status, 200);
    assert.deepEqual(
      dmList.json.data?.items.map((i) => i.messageId),
      [q1.json.data!.userMessage.id, q2.json.data!.userMessage.id],
    );
    const dmMove = await d1.api<{ items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${dm.id}/queue/${q2.json.data!.userMessage.id}/move`,
      { recipientId: 'alpha', newIndex: 0 },
    );
    assert.deepEqual(
      dmMove.json.data?.items.map((i) => i.messageId),
      [q2.json.data!.userMessage.id, q1.json.data!.userMessage.id],
    );
    const dmEdit = await d1.api<{ item: ConversationQueueItem }>(
      'PATCH',
      `/api/conversations/${dm.id}/queue/${q2.json.data!.userMessage.id}`,
      { recipientId: 'alpha', text: 'DM queued 2 edited' },
    );
    assert.equal(dmEdit.json.data?.item.text, 'DM queued 2 edited');
    const dmCancel = await d1.api<{ cancelled: boolean; items: ConversationQueueItem[] }>(
      'DELETE',
      `/api/conversations/${dm.id}/queue/${q1.json.data!.userMessage.id}?recipientId=alpha`,
    );
    assert.equal(dmCancel.json.data?.cancelled, true);
    assert.equal(dmCancel.json.data?.items.length, 1);

    // Close and reopen on same DB -> BOTH DM user item and internal handoff item must recover; internal remains hidden from GET/SSE!
    await d1.stop();
    const d2 = await startTestDaemon(sandbox);
    await d2.service.reconcileBrokerSessions();

    await waitFor(() => (d2.claudeMock.getUserPrompts(0).length >= 1 ? true : undefined), 'recovered DM turn 1');
    d2.claudeMock.completeTurn('Recovered DM user reply', 0);
    await waitFor(() => (d2.claudeMock.getUserPrompts(0).length >= 2 ? true : undefined), 'recovered internal handoff drained');
    d2.claudeMock.completeTurn('Recovered DM internal reply', 0);
    await waitFor(() => (d2.service.listActiveTurns(dm.id).length === 0 ? true : undefined), 'recovered DM settled');

    const recoveredPrompts = d2.claudeMock.getUserPrompts(0).map((p) => JSON.stringify(p)).join('\n');
    assert.match(recoveredPrompts, /DM queued 2 edited/);
    assert.match(recoveredPrompts, /INTERNAL DM HANDOFF SURVIVES RESTART/);
    for (const ev of d2.events) {
      if (ev.payload.type !== 'queue_updated') continue;
      assert.equal(ev.payload.items.some((i) => i.text.includes('INTERNAL DM HANDOFF')), false);
    }
    assert.equal(d2.service.listConversationQueue(dm.id).length, 0);
    assert.equal(d2.service.pendingQueueStore.listAll().length, 0);
  });
});
