/**
 * Purpose: Comprehensive backend integration & unit tests for Track T110 Feishu webhook & per-chat notifications.
 * Context: Verifies HMAC-SHA256 v2 signing, interactive cards, 3-tier notification policy, legacy muted sync, and outbound binding.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t110-feishu-webhook-and-chat-notifications.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:crypto, node:http), @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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
  buildFeishuWebhookBody,
  computeFeishuWebhookSign,
} from '../src/callbacks/feishu-webhook.ts';
import {
  resolveConversationNotificationConfig,
  syncConversationNotificationMeta,
  type CallbackDeliveryRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
} from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService, NotificationService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface ScriptedSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  emit(ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text: string): void;
  failTurn(message: string): void;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePartner(partnersRootDir: string, id: string, opts?: { delegatesTo?: string[] }): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id, name: `Name-${id}`, description: `Partner ${id}`, defaultHarness: 'agy', modelTier: 'flash',
    nativeTools: ['read_file', 'write_file'], skills: [], mcpServers: [],
    ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
  }));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createHoldableAdapter(harness: HarnessId, controls: ScriptedSessionControl[]): HarnessAdapter {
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
          ...ev, seq: ++evSeq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(),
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
          sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness,
          cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          sentTexts.push(text);
          state = 'running';
          emit({ kind: 'turn_started', turnId: tid, promptText: text });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function httpJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts?: { body?: unknown },
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: opts?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function startMockFeishuServer(handler?: (body: Record<string, unknown>, callIndex: number) => { status?: number; payload: unknown }) {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    requests.push({ headers: req.headers, body });
    const result = handler ? handler(body, requests.length) : { status: 200, payload: { code: 0, msg: 'success' } };
    res.statusCode = result.status ?? 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result.payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/open-apis/bot/v2/hook/mock`, requests };
}

async function startRig(controls: ScriptedSessionControl[]) {
  const workspaceRoot = mkTempDir('mbot-t110-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  stateDirs.push(stateDir);
  writePartner(partnersRootDir, 'lead', { delegatesTo: ['subagent1'] });
  writePartner(partnersRootDir, 'subagent1');
  writePartner(partnersRootDir, 'worker1');

  const adapter = createHoldableAdapter('agy', controls);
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
  return { workspaceRoot, stateDir, service, addr };
}

describe('Track T110: Feishu Custom Bot Webhook & Per-Conversation Notification Settings', () => {
  it('computes Feishu v2 HMAC-SHA256 sign, formats interactive cards (green/red/orange + deep link), and validates responses', async () => {
    const ts = '1700000000';
    const secret = 'feishu-sec-abc';
    const expectedSign = createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
    assert.equal(computeFeishuWebhookSign(ts, secret), expectedSign);

    const longBody = `${'HEAD-'.repeat(400)}\n${'TAIL-'.repeat(400)}`;
    const completedBody = buildFeishuWebhookBody({
      secret,
      nowMs: Number(ts) * 1000,
      publicBaseUrl: 'https://mbot.example.com///',
      payload: {
        source: 'mbot', callbackId: 'cb_1', label: 'Build', status: 'completed',
        summary: longBody, conversationId: 'conv_abc 1', runId: null, hop: 1,
        timestamp: new Date().toISOString(), eventKind: 'completed',
        conversationTitle: 'Core Squad', partnerName: 'Lead', touchedFilesCount: 3, bodyText: longBody,
      },
    }) as { timestamp: string; sign: string; msg_type: string; card: { header: { template: string; title: { content: string } }; elements: Array<Record<string, unknown>> } };

    assert.equal(completedBody.timestamp, ts);
    assert.equal(completedBody.sign, expectedSign);
    assert.equal(completedBody.msg_type, 'interactive');
    assert.equal(completedBody.card.header.template, 'green');
    assert.equal(completedBody.card.header.title.content, '[MBot] Core Squad · 已完成');
    const mdContent = String(completedBody.card.elements[0].content);
    assert.ok(mdContent.length <= 2500, `Expected <= 2500 chars, got ${mdContent.length}`);
    assert.ok(mdContent.includes('伙伴: Lead') && mdContent.includes('变更文件: 3'));
    assert.equal(completedBody.card.elements.length, 2);
    const btnUrl = ((completedBody.card.elements[1].actions as Array<{ url: string }>)[0]).url;
    assert.equal(btnUrl, 'https://mbot.example.com/?conv=conv_abc%201');

    const errCard = buildFeishuWebhookBody({
      payload: {
        source: 'mbot', callbackId: 'cb_2', label: null, status: 'failed',
        summary: 'err', conversationId: 'conv_2', runId: null, hop: 1,
        timestamp: new Date().toISOString(), eventKind: 'turn_error', conversationTitle: 'DM Chat', bodyText: 'boom',
      },
    }) as { timestamp?: string; sign?: string; card: { header: { template: string; title: { content: string } }; elements: unknown[] } };
    assert.equal(errCard.timestamp, undefined);
    assert.equal(errCard.sign, undefined);
    assert.equal(errCard.card.header.template, 'red');
    assert.equal(errCard.card.header.title.content, '[MBot] DM Chat · 执行异常');
    assert.equal(errCard.card.elements.length, 1);

    const permCard = buildFeishuWebhookBody({
      payload: {
        source: 'mbot', callbackId: 'cb_3', label: 'bash', status: 'failed',
        summary: 'perm', conversationId: 'conv_3', runId: null, hop: 1,
        timestamp: new Date().toISOString(), eventKind: 'permission_request', bodyText: 'allow?',
      },
    }) as { card: { header: { template: string; title: { content: string } } } };
    assert.equal(permCard.card.header.template, 'orange');
    assert.equal(permCard.card.header.title.content, '[MBot] bash · 需人工确认');

    // End-to-end Feishu HTTP response validation + retry + test/retry routes + zero partner tool leak
    let callMode: 'fail_app_code' | 'flaky_503' | 'legacy_ok' = 'fail_app_code';
    const feishuMock = await startMockFeishuServer((_body, idx) => {
      if (callMode === 'fail_app_code') return { status: 200, payload: { code: 19021, msg: 'sign match fail' } };
      if (callMode === 'flaky_503' && idx === 2) return { status: 503, payload: { code: 99, msg: 'busy' } };
      return { status: 200, payload: { StatusCode: 0, StatusMessage: 'success' } };
    });

    const controls: ScriptedSessionControl[] = [];
    const { workspaceRoot, service, addr } = await startRig(controls);
    const putRes = await httpJson(addr.baseUrl, 'PUT', '/api/settings', {
      body: {
        remoteAccess: { publicBaseUrl: 'https://remote.mbot.test' },
        callbacks: {
          enabled: true,
          channels: [{
            id: 'feishu_dev', name: 'Dev Group', kind: 'feishu_webhook',
            enabled: true, webhookUrl: feishuMock.url, secret: 'hook-secret-1',
          }],
        },
      },
    });
    assert.equal(putRes.status, 200);
    assert.equal(service.capabilityRegistry.listMcpServers().length, 0);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'partners', 'lead', 'mcp.json')), false);

    // 1) Non-zero Feishu code fails without blind retries & records delivery error
    const failTest = await httpJson<{ ok: boolean; data: { delivery: CallbackDeliveryRecord } }>(
      addr.baseUrl, 'POST', '/api/callbacks/test', { body: { channel: 'feishu_dev', message: 'Hello Feishu' } },
    );
    assert.equal(failTest.status, 200);
    assert.equal(failTest.json.data.delivery.status, 'failed');
    assert.match(failTest.json.data.delivery.errorMessage ?? '', /19021.*sign match fail/);
    assert.equal(feishuMock.requests.length, 1);
    const firstReq = feishuMock.requests[0].body as { timestamp: string; sign: string };
    assert.equal(firstReq.sign, computeFeishuWebhookSign(firstReq.timestamp, 'hook-secret-1'));

    // 2) Manual retry succeeds with StatusCode === 0
    callMode = 'legacy_ok';
    const retryRes = await httpJson<{ ok: boolean; data: { delivery: CallbackDeliveryRecord } }>(
      addr.baseUrl, 'POST', `/api/callbacks/deliveries/${failTest.json.data.delivery.id}/retry`,
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.data.delivery.status, 'delivered');

    // 3) Explicit per-request callback on HTTP 503 retries and succeeds
    callMode = 'flaky_503';
    const conv = await service.createConversation({ kind: 'dm', title: 'Feishu Explicit', cwd: workspaceRoot, members: [{ partnerId: 'worker1' }] });
    await service.postMessage({
      conversationId: conv.id, content: 'Run explicit Feishu', callerKind: 'api',
      callback: { channel: 'feishu_dev', label: 'Deploy' },
    });
    await waitFor(() => controls.length >= 1 && controls[0]!.sentTexts.length >= 1, 4000, 'worker1 session turn');
    controls[0].finishTurn('Explicit Feishu complete');
    await waitFor(() => service.listCallbackDeliveries(10).some((d) => d.label === 'Deploy' && d.status === 'delivered'), 4000, 'explicit feishu delivery');
    const deliveredCard = feishuMock.requests[feishuMock.requests.length - 1].body as { card: { elements: Array<{ actions?: Array<{ url: string }> }> } };
    assert.equal(deliveredCard.card.elements[1].actions?.[0].url, `https://remote.mbot.test/?conv=${encodeURIComponent(conv.id)}`);
  });

  it('enforces 3-tier NotificationService filtering and keeps meta.notifications <-> meta.muted in sync across PATCH routes', async () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const emitted: DaemonStreamEnvelope[] = [];
    const notifService = new NotificationService({
      store,
      emitStreamEvent: (ev) => {
        const env: DaemonStreamEnvelope = { seq: emitted.length + 1, conversationId: ev.conversationId, threadId: ev.threadId, timestamp: ev.timestamp ?? new Date().toISOString(), payload: ev.payload };
        emitted.push(env);
        return env;
      },
    });
    store.upsertPartner({ partnerId: 'p1', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'e1', updatedAt: '2026-12-11T00:00:00.000Z' });
    const baseConv = { kind: 'dm' as const, replyMode: 'all' as const, cwd: os.tmpdir(), keepAlive: true, members: [{ conversationId: 'c_alerts', partnerId: 'p1', harness: 'agy' as const, role: 'lead' as const, position: 0, lastSeenSeq: 0 }], createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z' };
    store.createConversation({ ...baseConv, id: 'c_alerts', title: 'Alerts Only', meta: { notifications: { level: 'alerts_only', outboundChannelIds: [] } } });
    store.createConversation({ ...baseConv, id: 'c_muted_new', title: 'Muted New', members: [{ ...baseConv.members[0], conversationId: 'c_muted_new' }], meta: { notifications: { level: 'muted', outboundChannelIds: [] } } });
    store.createConversation({ ...baseConv, id: 'c_muted_legacy', title: 'Muted Legacy', members: [{ ...baseConv.members[0], conversationId: 'c_muted_legacy' }], meta: { muted: true } });

    // alerts_only suppresses partner_reply & routine, allows turn_error, permission_request, and system
    assert.equal(notifService.publish({ kind: 'partner_reply', title: 'Alpha', body: 'reply', conversationId: 'c_alerts' }).published, false);
    assert.equal(notifService.publish({ kind: 'routine', title: 'Routine', body: 'ran', conversationId: 'c_alerts' }).published, false);
    assert.equal(notifService.publish({ kind: 'turn_error', title: 'Error', body: 'failed', conversationId: 'c_alerts' }).published, true);
    assert.equal(notifService.publish({ kind: 'permission_request', title: 'Perm', body: 'ask', conversationId: 'c_alerts' }).published, true);
    assert.equal(notifService.publish({ kind: 'system', title: 'Sys', body: 'ok', conversationId: 'c_alerts' }).published, true);

    // muted (new & legacy) suppresses ALL
    for (const cid of ['c_muted_new', 'c_muted_legacy']) {
      assert.equal(notifService.publish({ kind: 'turn_error', title: 'Error', body: 'failed', conversationId: cid }).published, false);
      assert.equal(notifService.publish({ kind: 'permission_request', title: 'Perm', body: 'ask', conversationId: cid }).published, false);
    }

    // Pure helper checks
    assert.deepEqual(resolveConversationNotificationConfig({ muted: true }), { level: 'muted', outboundChannelIds: [] });
    const syncedUnmute = syncConversationNotificationMeta(
      { muted: true, notifications: { level: 'muted', outboundChannelIds: ['feishu_1'] } },
      { muted: null },
    );
    assert.equal(syncedUnmute.muted, undefined);
    assert.deepEqual(syncedUnmute.notifications, { level: 'all', outboundChannelIds: ['feishu_1'] });

    // HTTP PATCH /api/conversations/:id & PATCH /api/conversations/:id/group-settings sync
    const controls: ScriptedSessionControl[] = [];
    const { workspaceRoot: ws2, service, addr } = await startRig(controls);
    const dm = await service.createConversation({ kind: 'dm', title: 'DM Sync', cwd: ws2, members: [{ partnerId: 'worker1' }] });
    const grp = await service.createConversation({ kind: 'group', title: 'Group Sync', cwd: ws2, members: [{ partnerId: 'lead', role: 'lead' }, { partnerId: 'worker1', role: 'specialist' }] });

    const dmMute = await httpJson<{ data: ConversationRecord }>(addr.baseUrl, 'PATCH', `/api/conversations/${dm.id}`, {
      body: { meta: { notifications: { level: 'muted', outboundChannelIds: ['feishu_1', ' feishu_1 '] } } },
    });
    assert.equal(dmMute.status, 200);
    assert.equal(dmMute.json.data.meta?.muted, true);
    assert.deepEqual(dmMute.json.data.meta?.notifications, { level: 'muted', outboundChannelIds: ['feishu_1'] });

    const dmUnmuteLegacy = await httpJson<{ data: ConversationRecord }>(addr.baseUrl, 'PATCH', `/api/conversations/${dm.id}`, {
      body: { meta: { muted: false } },
    });
    assert.equal(dmUnmuteLegacy.status, 200);
    assert.equal('muted' in (dmUnmuteLegacy.json.data.meta ?? {}), false);
    assert.deepEqual(dmUnmuteLegacy.json.data.meta?.notifications, { level: 'all', outboundChannelIds: ['feishu_1'] });

    const grpMute = await httpJson<{ data: ConversationRecord }>(addr.baseUrl, 'PATCH', `/api/conversations/${grp.id}/group-settings`, {
      body: { notifications: { level: 'muted', outboundChannelIds: ['feishu_g'] } },
    });
    assert.equal(grpMute.status, 200);
    assert.equal(grpMute.json.data.meta?.muted, true);
    assert.deepEqual(grpMute.json.data.meta?.notifications, { level: 'muted', outboundChannelIds: ['feishu_g'] });

    const grpAlerts = await httpJson<{ data: ConversationRecord }>(addr.baseUrl, 'PATCH', `/api/conversations/${grp.id}/group-settings`, {
      body: { notifications: { level: 'alerts_only', outboundChannelIds: ['feishu_g'] } },
    });
    assert.equal(grpAlerts.status, 200);
    assert.equal('muted' in (grpAlerts.json.data.meta ?? {}), false);
    assert.deepEqual(grpAlerts.json.data.meta?.notifications, { level: 'alerts_only', outboundChannelIds: ['feishu_g'] });
  });

  it('pushes outbound Feishu cards ONLY on final completion, enforces level gating, and deduplicates explicit callbacks', async () => {
    const feishuMock = await startMockFeishuServer();
    const controls: ScriptedSessionControl[] = [];
    const { workspaceRoot, service, addr } = await startRig(controls);

    // Note: global callbacks.enabled is FALSE — outbound bindings depend only on individual channel.enabled
    await httpJson(addr.baseUrl, 'PUT', '/api/settings', {
      body: {
        callbacks: {
          enabled: false,
          channels: [{
            id: 'feishu_bound', name: 'Bound Feishu', kind: 'feishu_webhook',
            enabled: true, webhookUrl: feishuMock.url,
          }],
        },
      },
    });

    // 1) Group chat: intermediate dispatch_job blocks outbound until Lead Turn 2 settles
    const group = await service.createConversation({
      kind: 'group', title: 'Outbound Group', cwd: workspaceRoot,
      members: [{ partnerId: 'lead', role: 'lead' }, { partnerId: 'worker1', role: 'specialist' }],
    });
    await service.groupSettings.updateGroupSettings(group.id, {
      notifications: { level: 'all', outboundChannelIds: ['feishu_bound'] },
    });

    await service.postMessage({ conversationId: group.id, content: '@lead Ship feature X', callerKind: 'human' });
    await waitFor(() => controls.some((c) => c.request.artifact.partnerId === 'lead' && c.sentTexts.length >= 1), 4000, 'lead turn 1');
    const leadCtrl = controls.find((c) => c.request.artifact.partnerId === 'lead')!;
    const dispatchRes = await service.dispatchQueueService.dispatchJob(
      { conversationId: group.id, threadId: null, partnerId: 'lead' },
      { target: 'subagent1', mode: 'read_only', title: 'Implement X', brief: 'Implement src/x.ts' },
    );
    assert.equal(dispatchRes.ok, true);
    leadCtrl.finishTurn('Dispatched subagent1 to implement X.');
    await sleep(90);
    assert.equal(feishuMock.requests.length, 0, 'Must NOT push intermediate dispatch ack while job is active');

    // Complete worker dispatch job -> triggers wake -> Lead Turn 2 posts final completion
    await waitFor(() => controls.length >= 2 && controls[1]!.sentTexts.length >= 1, 4000, 'subagent1 turn');
    const workerCtrl = controls[1]!;
    workerCtrl.finishTurn('Implemented src/x.ts');
    await waitFor(() => leadCtrl.sentTexts.length >= 2, 4000, 'lead wake turn 2');
    leadCtrl.finishTurn('Final group summary: feature X shipped.');

    await waitFor(() => feishuMock.requests.length === 1, 4000, 'final group outbound feishu card');
    const grpCard = feishuMock.requests[0].body as { card: { header: { template: string }; elements: Array<{ content: string }> } };
    assert.equal(grpCard.card.header.template, 'green');
    assert.match(grpCard.card.elements[0].content, /Final group summary: feature X shipped\./);

    // 2) DM chat with alerts_only: skips normal reply, forwards permission_request (orange) & turn_error (red)
    const dm = await service.createConversation({ kind: 'dm', title: 'Alerts DM', cwd: workspaceRoot, members: [{ partnerId: 'worker1' }] });
    await service.updateConversation(dm.id, {
      meta: { notifications: { level: 'alerts_only', outboundChannelIds: ['feishu_bound'] } },
    });
    const beforeDmCount = feishuMock.requests.length;
    const controlsBeforeDm = controls.length;
    await service.postMessage({ conversationId: dm.id, content: 'Quick check', callerKind: 'human' });
    await waitFor(() => controls.length > controlsBeforeDm && controls[controls.length - 1]!.sentTexts.length >= 1, 4000, 'dm turn 1');
    const dmCtrl = controls[controls.length - 1]!;
    dmCtrl.finishTurn('Everything fine.');
    await sleep(90);
    assert.equal(feishuMock.requests.length, beforeDmCount, 'alerts_only must skip normal partner_reply');

    // Real interactive permission_request -> orange card
    dmCtrl.emit({
      kind: 'permission_requested', turnId: 'turn_perm', requestId: 'req_perm_1',
      toolName: 'bash', summary: 'Run deploy script', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await waitFor(() => feishuMock.requests.length === beforeDmCount + 1, 4000, 'permission_request outbound card');
    const permPush = feishuMock.requests[feishuMock.requests.length - 1].body as { card: { header: { template: string } } };
    assert.equal(permPush.card.header.template, 'orange');

    // Terminal turn_error -> red card
    await service.postMessage({ conversationId: dm.id, content: 'Trigger error', callerKind: 'human' });
    await waitFor(() => dmCtrl.sentTexts.length >= 2, 4000, 'dm turn 2 started');
    dmCtrl.failTurn('Database connection refused');
    await waitFor(() => feishuMock.requests.length === beforeDmCount + 2, 4000, 'turn_error outbound card');
    const errPush = feishuMock.requests[feishuMock.requests.length - 1].body as { card: { header: { template: string } } };
    assert.equal(errPush.card.header.template, 'red');

    // Muted DM suppresses even turn_error and permission_request
    await service.updateConversation(dm.id, {
      meta: { notifications: { level: 'muted', outboundChannelIds: ['feishu_bound'] } },
    });
    const mutedCount = feishuMock.requests.length;
    dmCtrl.emit({
      kind: 'permission_requested', turnId: 'turn_perm_2', requestId: 'req_perm_muted',
      toolName: 'bash', summary: 'Should be muted', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await sleep(80);
    assert.equal(feishuMock.requests.length, mutedCount, 'muted must suppress outbound permission_request');

    // 3) Deduplication: explicit callback + bound outbound channel for SAME channelId sends only 1 card
    const extraBodies: unknown[] = [];
    const extraServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      extraBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      res.end('ok');
    });
    await new Promise<void>((resolve) => extraServer.listen(0, '127.0.0.1', () => resolve()));
    const extraPort = (extraServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => extraServer.close(() => resolve())));

    await httpJson(addr.baseUrl, 'PUT', '/api/settings', {
      body: {
        callbacks: {
          enabled: true,
          channels: [
            { id: 'feishu_bound', name: 'Bound Feishu', kind: 'feishu_webhook', enabled: true, webhookUrl: feishuMock.url },
            { id: 'wh_extra', name: 'Extra Hook', kind: 'webhook', enabled: true, url: `http://127.0.0.1:${extraPort}/hook` },
          ],
        },
      },
    });
    const dedupeConv = await service.createConversation({ kind: 'dm', title: 'Dedupe DM', cwd: workspaceRoot, members: [{ partnerId: 'worker1' }] });
    await service.updateConversation(dedupeConv.id, {
      meta: { notifications: { level: 'all', outboundChannelIds: ['feishu_bound', 'wh_extra'] } },
    });
    const countBeforeDedupe = feishuMock.requests.length;
    const controlsBeforeDedupe = controls.length;
    await service.postMessage({
      conversationId: dedupeConv.id, content: 'Run dedupe task', callerKind: 'api',
      callback: { channel: 'feishu_bound', label: 'ExplicitAndBound' },
    });
    await waitFor(() => controls.length > controlsBeforeDedupe && controls[controls.length - 1]!.sentTexts.length >= 1, 4000, 'dedupe worker turn');
    const dedupeCtrl = controls[controls.length - 1]!;
    dedupeCtrl.finishTurn('Dedupe result');
    await waitFor(() => extraBodies.length === 1 && feishuMock.requests.length === countBeforeDedupe + 1, 4000, 'deduped callbacks');
    await sleep(80);
    assert.equal(feishuMock.requests.length, countBeforeDedupe + 1, 'Same channel must not receive duplicate card');
    assert.equal(extraBodies.length, 1, 'Other bound channel must still receive outbound delivery');
  });
});
