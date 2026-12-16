/**
 * Purpose: Integration tests for Track T17 & T24 :4310/mcp Streamable HTTP server, compact projection, prefix resolution, harness control, and caller gating.
 * Context: Verifies 7 static MCP tools, compact mbot_get_status projection vs includeRaw, short-prefix resolution, mbot_manage_harness, mbot_respond_permission, and companion auto-gating.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/mbot-mcp-and-caller-gating.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http), @multiagent/agent-bridge, @multiagent/daemon-server.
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
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  CompanionDistillerService,
  type CompanionSessionRunner,
  type CompanionSessionTurnInput,
} from '../src/blackboard/index.ts';
import type { ConversationRecord, ManagedHarnessRunRecord } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { truncateMcpText } from '../src/http/mbot-mcp-projection.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createScriptedAdapter(): HarnessAdapter {
  let seq = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `sess_t17_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const stamped = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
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
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'Ack: ok' });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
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

async function setupHarnessRig(customAdapter?: HarnessAdapter) {
  const workspaceRoot = mkTempDir('mbot-t17-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  const leadDir = path.join(partnersRootDir, 'mtcode');
  fs.mkdirSync(leadDir, { recursive: true });
  fs.writeFileSync(path.join(leadDir, 'manifest.json'), JSON.stringify({
    id: 'mtcode', name: 'MTCode', description: 'Lead coder', defaultHarness: 'agy', modelTier: 'flash',
    nativeTools: ['read_file'], skills: [], mcpServers: [],
  }));
  fs.writeFileSync(path.join(leadDir, 'SOUL.md'), 'You are MTCode.\n');

  const adapter = customAdapter ?? createScriptedAdapter();
  const brokerServer = new SessionRunnerBrokerServer({
    stateDir,
    adapters: { agy: adapter, 'claude-code': adapter },
  });
  await brokerServer.start();
  cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
  const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);
  cleanups.push(() => brokerClient.closeClientOnly());

  const service = new MbotDaemonService({
    partnersRootDir, workspaceRoot, stateDir, brokerMode: 'auto', brokerClient,
    adapters: { agy: adapter, 'claude-code': adapter },
  });
  await service.reloadPartners();
  const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, closeFacadeOnStop: true });
  const addr = await httpServer.start();
  cleanups.push(() => httpServer.stop());

  return { workspaceRoot, service, addr };
}

async function setupInProcessWithSpyDistiller() {
  const workspaceRoot = mkTempDir('mbot-t17-gate-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  const leadDir = path.join(partnersRootDir, 'mtcode');
  fs.mkdirSync(leadDir, { recursive: true });
  fs.writeFileSync(path.join(leadDir, 'manifest.json'), JSON.stringify({
    id: 'mtcode', name: 'MTCode', description: 'Lead coder', defaultHarness: 'agy', modelTier: 'flash',
    nativeTools: ['read_file'], skills: [], mcpServers: [],
  }));
  fs.writeFileSync(path.join(leadDir, 'SOUL.md'), 'You are MTCode.\n');

  const companionCalls: CompanionSessionTurnInput[] = [];
  const companionDistiller = new CompanionDistillerService({
    runner: {
      async runTurn(input) {
        companionCalls.push(input);
        return {
          companionSessionId: input.companionSessionId ?? 'comp_spy_1',
          outputText: JSON.stringify({
            brief: '',
            fact: 'Human takeover distilled.',
            inferred_intent: '目标: 人工接管验证',
            anchors: [],
            digest_patches: [],
          }),
          estimatedTokens: 60,
        };
      },
    },
  });

  const adapter = createScriptedAdapter();
  const service = new MbotDaemonService({
    partnersRootDir, workspaceRoot, stateDir, brokerMode: 'in-process',
    adapters: { agy: adapter, 'claude-code': adapter },
  });
  // Inject spy distiller on BlackboardCoordinator via Coordinator options isn't exposed on MbotDaemonServiceOptions,
  // so test both direct ConversationCoordinator with spy distiller AND full MbotDaemonService HTTP server.
  const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, closeFacadeOnStop: true });
  const addr = await httpServer.start();
  cleanups.push(() => httpServer.stop());
  return { workspaceRoot, service, addr, companionDistiller, companionCalls, adapter };
}

function httpRequest(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts?: { body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  const parsed = new URL(baseUrl);
  const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: reqPath,
      method,
      headers: {
        Host: `${parsed.hostname}:${parsed.port}`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        ...(opts?.headers ?? {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Track T17 & T24: :4310/mcp & Caller Identity Companion Auto-Gating', () => {
  it('serves Streamable HTTP MCP on /mcp, captures clientInfo.name, and lists all 7 static tools', async () => {
    const { addr, workspaceRoot, service } = await setupHarnessRig();

    // GET /mcp returns 405 Method Not Allowed with Allow header
    const getRes = await httpRequest(addr.baseUrl, 'GET', '/mcp');
    assert.equal(getRes.status, 405);
    assert.match(String(getRes.headers.allow ?? ''), /POST/);

    // Non-loopback Host header rejected with 403
    const badHostRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { Host: 'evil.example.com:4310' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(badHostRes.status, 403);

    // initialize captures clientInfo.name and issues Mcp-Session-Id
    const initRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'cursor-agent', version: '1.0' } },
      },
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = String(initRes.headers['mcp-session-id'] ?? '');
    assert.ok(mcpSessionId.startsWith('mbot-mcp-'));
    const initResult = initRes.json.result as Record<string, unknown>;
    assert.equal(initResult.protocolVersion, '2025-03-26');
    assert.equal((initResult.serverInfo as Record<string, unknown>).name, 'mbot-daemon');

    // notifications/initialized & ping
    const notifRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    assert.equal(notifRes.status, 202);
    const pingRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id: 2, method: 'ping' },
    });
    assert.equal(pingRes.status, 200);

    // tools/list exposes exactly the 7 static tools
    const listRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    });
    const tools = ((listRes.json.result as Record<string, unknown>).tools as Array<{ name: string }>).map((t) => t.name);
    assert.deepEqual(tools, [
      'mbot_list_partners',
      'mbot_dispatch_conversation',
      'mbot_spawn_harness',
      'mbot_get_status',
      'mbot_read_blackboard',
      'mbot_manage_harness',
      'mbot_respond_permission',
    ]);

    // 1) mbot_list_partners
    const partnersCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mbot_list_partners', arguments: {} } },
    });
    const partnersPayload = JSON.parse(((partnersCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { partners: Array<{ partnerId: string }> };
    assert.ok(partnersPayload.partners.some((p) => p.partnerId === 'mtcode'));

    // 2) mbot_dispatch_conversation creates origin='mcp', initiatorId='cursor-agent', distillMode='off'
    const dispatchCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: {
          name: 'mbot_dispatch_conversation',
          arguments: { partnerId: 'mtcode', cwd: workspaceRoot, content: 'Inspect repo via MCP' },
        },
      },
    });
    const dispatchData = JSON.parse(((dispatchCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { conversationId: string; caller: { kind: string; callerId: string }; userMessageId: string };
    assert.equal(dispatchData.caller.kind, 'mcp');
    assert.equal(dispatchData.caller.callerId, 'cursor-agent');
    const conv = service.getConversation(dispatchData.conversationId)!;
    assert.equal(conv.meta?.origin, 'mcp');
    assert.equal(conv.meta?.initiatorId, 'cursor-agent');
    assert.equal(service.blackboardStore.getConversationDistillMode(conv.id), 'off');
    const msgs = service.listMessages({ conversationId: conv.id });
    assert.equal(msgs[0].meta?.callerKind, 'mcp');
    assert.equal(msgs[0].meta?.callerId, 'cursor-agent');

    // 3) mbot_get_status
    const statusCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mbot_get_status', arguments: { conversationId: conv.id } } },
    });
    const statusData = JSON.parse(((statusCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { health: { ok: boolean }; conversation: ConversationRecord };
    assert.equal(statusData.health.ok, true);
    assert.equal(statusData.conversation.id, conv.id);

    // 4) mbot_read_blackboard
    const bbCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'mbot_read_blackboard', arguments: { conversationId: conv.id } } },
    });
    const bbData = JSON.parse(((bbCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { conversationId: string; digests: unknown };
    assert.equal(bbData.conversationId, conv.id);
    assert.ok(bbData.digests);

    // 5) mbot_spawn_harness
    const spawnCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: {
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: {
          name: 'mbot_spawn_harness',
          arguments: { parentConversationId: conv.id, harness: 'agy', cwd: workspaceRoot, prompt: 'Check status', wait: true, timeoutMs: 5000 },
        },
      },
    });
    const spawnData = JSON.parse(((spawnCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { run: { status: string; parentConversationId: string } };
    assert.equal(spawnData.run.parentConversationId, conv.id);
    assert.equal(spawnData.run.status, 'completed');

    // DELETE /mcp closes session; fallback uses X-MBot-Caller-Id or 'mcp-client'
    const delRes = await httpRequest(addr.baseUrl, 'DELETE', '/mcp', { headers: { 'Mcp-Session-Id': mcpSessionId } });
    assert.equal(delRes.status, 204);
    const fallbackCall = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: {
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: { name: 'mbot_dispatch_conversation', arguments: { partnerId: 'mtcode', cwd: workspaceRoot, content: 'Fallback caller check' } },
      },
    });
    const fallbackData = JSON.parse(((fallbackCall.json.result as Record<string, unknown>).content as Array<{ text: string }>)[0].text) as { caller: { callerId: string } };
    assert.equal(fallbackData.caller.callerId, 'mcp-client');
  });

  it('defaults unlabeled HTTP->api(off), human->auto, and flips api/mcp/routine/system off->auto only on explicit human takeover before Beat 1', async () => {
    const { workspaceRoot, service, addr, companionDistiller, companionCalls, adapter } = await setupInProcessWithSpyDistiller();
    // Body override of headers (origin, initiatorId, distillMode) works on POST /api/conversations
    const overrideRes = await httpRequest(addr.baseUrl, 'POST', '/api/conversations', {
      headers: { 'X-MBot-Caller-Kind': 'mcp', 'X-MBot-Caller-Id': 'header-bot' },
      body: {
        kind: 'dm', title: 'Body Override Chat', cwd: workspaceRoot,
        members: [{ partnerId: 'mtcode', role: 'lead' }],
        origin: 'human', initiatorId: 'body-human', distillMode: 'off',
      },
    });
    assert.equal(overrideRes.status, 201);
    const overrideConv = overrideRes.json.data as ConversationRecord;
    assert.equal(overrideConv.meta?.origin, 'human');
    assert.equal(overrideConv.meta?.initiatorId, 'body-human');
    assert.equal(overrideConv.meta?.distillModeManualOff, true);
    assert.equal(service.blackboardStore.getConversationDistillMode(overrideConv.id), 'off');
    // Create a ConversationCoordinator-backed server with our spy CompanionDistillerService
    const { ConversationCoordinator } = await import('../src/orchestrator/conversation-coordinator.ts');
    const spyCoord = new ConversationCoordinator({
      store: service.store,
      workspaceRoot,
      companionDistiller,
      poolConfig: {
        partnersRootDir: path.join(workspaceRoot, 'partners'),
        workspaceRoot,
        stateDir: path.join(workspaceRoot, '.mbot-spy'),
        brokerMode: 'in-process',
        adapters: { agy: adapter, 'claude-code': adapter },
      },
    });
    const spyFacade = Object.create(service) as typeof service;
    spyFacade.createConversation = (input) => spyCoord.createConversation(input);
    spyFacade.postMessage = (input) => spyCoord.postMessage(input);
    spyFacade.setConversationDistillMode = (id, input) => spyCoord.setConversationDistillMode(id, input);
    spyFacade.getConversation = (id) => spyCoord.getConversation(id);
    spyFacade.getConversationCompanionSnapshot = (id) => spyCoord.blackboard.getConversationCompanionSnapshot(id);
    spyFacade.getConversationExpertRuntime = (id) => service.getConversationExpertRuntime(id);
    const spyServer = createDaemonHttpServer(spyFacade, { host: '127.0.0.1', port: 0, closeFacadeOnStop: false });
    const spyAddr = await spyServer.start();
    cleanups.push(async () => {
      await spyServer.stop();
      await spyCoord.close();
    });

    // Human-origin conversation created with distillMode='off' stays 'off' on subsequent human postMessage
    const overrideMsgRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${overrideConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'body-human' },
      body: { content: 'Human message on explicitly off conversation' },
    });
    assert.equal(overrideMsgRes.status, 200);
    await companionDistiller.drainConversation(overrideConv.id);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(overrideConv.id), 'off');
    assert.equal(companionCalls.length, 0);

    // Default-closed unlabeled HTTP POST /api/conversations (no headers/body origin) -> origin='api', initiatorId='api-client', distill_mode='off'
    const bareApiRes = await httpRequest(spyAddr.baseUrl, 'POST', '/api/conversations', {
      body: { kind: 'dm', title: 'Bare API Chat', cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }] },
    });
    assert.equal(bareApiRes.status, 201);
    const bareApiConv = bareApiRes.json.data as ConversationRecord;
    assert.equal(bareApiConv.meta?.origin, 'api');
    assert.equal(bareApiConv.meta?.initiatorId, 'api-client');
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(bareApiConv.id), 'off');

    // Bare HTTP POST /api/conversations/:id/messages (no headers/body callerKind) MUST NOT wake companion from 'off' -> 'auto'
    const callsBeforeBareMsg = companionCalls.length;
    const bareMsgRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${bareApiConv.id}/messages`, {
      body: { content: 'Unlabeled REST script message' },
    });
    assert.equal(bareMsgRes.status, 200);
    await companionDistiller.drainConversation(bareApiConv.id);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(bareApiConv.id), 'off');
    assert.equal(companionCalls.length, callsBeforeBareMsg);
    const bareMsgs = service.listMessages({ conversationId: bareApiConv.id });
    assert.equal(bareMsgs[0]?.meta?.callerKind, 'api');
    assert.equal(bareMsgs[0]?.meta?.callerId, 'api-client');

    // Human takeover (X-MBot-Caller-Kind: human) on unlabeled 'api' conversation flips distill_mode -> 'auto' BEFORE Beat 1
    const apiTakeoverRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${bareApiConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
      body: { content: 'Web UI human takes over bare API chat' },
    });
    assert.equal(apiTakeoverRes.status, 200);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(bareApiConv.id), 'auto');
    assert.ok(companionCalls.length > callsBeforeBareMsg, 'Beat 1 must run on human takeover of api conversation');
    await companionDistiller.drainConversation(bareApiConv.id);

    // Explicit X-MBot-Caller-Kind: human (Web UI/App) -> origin='human', initiatorId='user', distill_mode='auto'
    const humanRes = await httpRequest(spyAddr.baseUrl, 'POST', '/api/conversations', {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
      body: { kind: 'dm', title: 'Human Chat', cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }] },
    });
    assert.equal(humanRes.status, 201);
    const humanConv = humanRes.json.data as ConversationRecord;
    assert.equal(humanConv.meta?.origin, 'human');
    assert.equal(humanConv.meta?.initiatorId, 'user');
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(humanConv.id), 'auto');

    // Direct store setConversationDistillMode('off') on human-origin conversation also stays 'off' on human postMessage
    const callsBeforeHumanOff = companionCalls.length;
    spyCoord.sessionPool.blackboardStore.setConversationDistillMode(humanConv.id, 'off');
    const humanOffMsgRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${humanConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
      body: { content: 'Human message after direct store off' },
    });
    assert.equal(humanOffMsgRes.status, 200);
    await companionDistiller.drainConversation(humanConv.id);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(humanConv.id), 'off');
    assert.equal(companionCalls.length, callsBeforeHumanOff);

    // Explicit api, routine & system origins also default to distill_mode='off' and auto-flip to 'auto' on human takeover
    for (const kind of ['api', 'routine', 'system'] as const) {
      const r = await httpRequest(spyAddr.baseUrl, 'POST', '/api/conversations', {
        headers: { 'X-MBot-Caller-Kind': kind.toUpperCase(), 'X-MBot-Caller-Id': `${kind}-runner` },
        body: { kind: 'dm', title: `${kind} Chat`, cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }] },
      });
      assert.equal(r.status, 201);
      const c = r.json.data as ConversationRecord;
      assert.equal(c.meta?.origin, kind);
      assert.equal(c.meta?.initiatorId, `${kind}-runner`);
      assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(c.id), 'off');
      const callsBeforeTakeover = companionCalls.length;
      const takeover = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${c.id}/messages`, {
        headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
        body: { content: `Take over ${kind}` },
      });
      assert.equal(takeover.status, 200);
      assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(c.id), 'auto');
      assert.ok(companionCalls.length > callsBeforeTakeover, `Beat 1 must run on human takeover of ${kind}`);
      await companionDistiller.drainConversation(c.id);
    }

    // MCP conversation starts with distill_mode='off', zero companion Beat 1 calls on MCP postMessage
    const mcpRes = await httpRequest(spyAddr.baseUrl, 'POST', '/api/conversations', {
      headers: { 'X-MBot-Caller-Kind': 'mcp', 'X-MBot-Caller-Id': 'aura-gemini' },
      body: { kind: 'dm', title: 'MCP Chat', cwd: workspaceRoot, members: [{ partnerId: 'mtcode', role: 'lead' }] },
    });
    assert.equal(mcpRes.status, 201);
    const mcpConv = mcpRes.json.data as ConversationRecord;
    assert.equal(mcpConv.meta?.origin, 'mcp');
    assert.equal(mcpConv.meta?.initiatorId, 'aura-gemini');
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(mcpConv.id), 'off');

    const initialCompRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/companion`);
    assert.equal(initialCompRes.status, 200);
    assert.equal((initialCompRes.json.data as { distillMode?: string }).distillMode, 'off');
    const initialExpertRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/expert-runtime`);
    assert.equal(initialExpertRes.status, 200);
    assert.equal(((initialExpertRes.json.data as { companion: { distillMode?: string } }).companion).distillMode, 'off');

    const callsBeforeMcpMsg = companionCalls.length;
    const mcpMsgRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${mcpConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'mcp', 'X-MBot-Caller-Id': 'aura-gemini' },
      body: { content: 'Automated MCP follow-up' },
    });
    assert.equal(mcpMsgRes.status, 200);
    await companionDistiller.drainConversation(mcpConv.id);
    assert.equal(companionCalls.length, callsBeforeMcpMsg);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(mcpConv.id), 'off');

    // Human takeover in Web UI (X-MBot-Caller-Kind: human) flips distill_mode -> 'auto' BEFORE Beat 1!
    const takeoverRes = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${mcpConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
      body: { content: '我接管了，继续优化一下' },
    });
    assert.equal(takeoverRes.status, 200);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(mcpConv.id), 'auto');
    assert.ok(companionCalls.length > callsBeforeMcpMsg, 'Beat 1 must run immediately after human takeover activation');
    await companionDistiller.drainConversation(mcpConv.id);

    const takeoverCompRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/companion`);
    assert.equal(takeoverCompRes.status, 200);
    assert.equal((takeoverCompRes.json.data as { distillMode?: string }).distillMode, 'auto');
    const takeoverExpertRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/expert-runtime`);
    assert.equal(takeoverExpertRes.status, 200);
    assert.equal(((takeoverExpertRes.json.data as { companion: { distillMode?: string } }).companion).distillMode, 'auto');

    // PATCH /api/conversations/:id/distill-mode manual off locks companion off
    const callsBeforeLock = companionCalls.length;
    const patchOff = await httpRequest(spyAddr.baseUrl, 'PATCH', `/api/conversations/${mcpConv.id}/distill-mode`, {
      body: { distillMode: 'off' },
    });
    assert.equal(patchOff.status, 200);
    assert.deepEqual(patchOff.json.data, {
      conversationId: mcpConv.id,
      distillMode: 'off',
      distillModeManualOff: true,
    });

    const lockedCompRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/companion`);
    assert.equal(lockedCompRes.status, 200);
    assert.equal((lockedCompRes.json.data as { distillMode?: string }).distillMode, 'off');
    const lockedExpertRes = await httpRequest(spyAddr.baseUrl, 'GET', `/api/conversations/${mcpConv.id}/expert-runtime`);
    assert.equal(lockedExpertRes.status, 200);
    assert.equal(((lockedExpertRes.json.data as { companion: { distillMode?: string } }).companion).distillMode, 'off');

    // Human message while manually locked off MUST NOT auto-activate companion
    const lockedMsg = await httpRequest(spyAddr.baseUrl, 'POST', `/api/conversations/${mcpConv.id}/messages`, {
      headers: { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' },
      body: { content: 'Still manually off' },
    });
    assert.equal(lockedMsg.status, 200);
    await companionDistiller.drainConversation(mcpConv.id);
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(mcpConv.id), 'off');
    assert.equal(companionCalls.length, callsBeforeLock);

    // PATCH back to 'auto' clears distillModeManualOff
    const patchOn = await httpRequest(spyAddr.baseUrl, 'PATCH', `/api/conversations/${mcpConv.id}/distill-mode`, {
      body: { distillMode: 'auto' },
    });
    assert.equal(patchOn.status, 200);
    assert.deepEqual(patchOn.json.data, {
      conversationId: mcpConv.id,
      distillMode: 'auto',
      distillModeManualOff: false,
    });
    assert.equal(spyCoord.sessionPool.blackboardStore.getConversationDistillMode(mcpConv.id), 'auto');
    assert.equal(addr.port > 0, true);
  });

  async function callMcpTool(
    baseUrl: string,
    mcpSessionId: string,
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const res = await httpRequest(baseUrl, 'POST', '/mcp', {
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    });
    assert.equal(res.status, 200);
    const result = res.json.result as { isError: boolean; content: Array<{ text: string }> };
    return { isError: result.isError, data: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  }

  function makeSeededRun(
    runId: string,
    parentConversationId: string,
    cwd: string,
    overrides: Partial<ManagedHarnessRunRecord> = {},
  ): ManagedHarnessRunRecord {
    const now = new Date().toISOString();
    return {
      runId,
      parentConversationId,
      parentThreadId: null,
      parentPartnerId: 'mtcode',
      daemonSessionId: `ds_${runId}`,
      externalSessionId: null,
      harness: 'agy',
      role: 'worker',
      title: `Run ${runId}`,
      cwd,
      requestedModel: null,
      resolvedModel: 'gemini-2.5-pro',
      modelSource: 'harness-default',
      effortLevel: 'high',
      permissionMode: 'bypass',
      status: 'completed',
      brokerManaged: true,
      prompt: 'Execute task',
      thinkingBuffer: 'LONG_THINKING_BLOB_'.repeat(30),
      textBuffer: 'HEAD_START_' + 'M'.repeat(400) + '_TAIL_END',
      toolCalls: [
        {
          toolCallId: 'tc_1',
          canonicalName: 'read_file',
          kind: 'native',
          toolName: 'read_file',
          arguments: { file_path: path.join(cwd, 'src/a.ts') },
          status: 'completed',
        },
        {
          toolCallId: 'tc_2',
          canonicalName: 'edit_file',
          kind: 'native',
          toolName: 'edit_file',
          arguments: { TargetFile: path.join(cwd, 'src/b.ts'), AbsolutePath: path.join(cwd, 'src/a.ts') },
          status: 'completed',
        },
        {
          toolCallId: 'tc_3',
          canonicalName: 'read_file',
          kind: 'native',
          toolName: 'read_file',
          arguments: { Path: './docs/c.md' },
          status: 'completed',
        },
      ],
      finalOutput: 'HEAD_START_' + 'M'.repeat(400) + '_TAIL_END',
      errorMessage: null,
      contextTokens: 1200,
      startedAt: now,
      updatedAt: now,
      completedAt: now,
      durationMs: 250,
      ...overrides,
    };
  }

  it('projects compact mbot_get_status (70/30 truncation, stripped trajectory/toolCalls, touchedFiles), honors includeRaw, filters overview, and resolves unique short prefixes', async () => {
    const { addr, workspaceRoot, service } = await setupHarnessRig();
    const initRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'pi-client', version: '1.0' } },
      },
    });
    const sid = String(initRes.headers['mcp-session-id']);

    // Verify 70/30 truncateMcpText helper directly
    const rawSample = 'HEAD_' + 'x'.repeat(200) + '_TAIL';
    const trunc = truncateMcpText(rawSample, 40);
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.origChars, rawSample.length);
    assert.ok(trunc.text.startsWith('HEAD_'));
    assert.ok(trunc.text.endsWith('_TAIL'));
    assert.match(trunc.text, /\.\.\. \[omitted \d+ chars; orig=210 chars\] \.\.\./);

    // Seed conversations with colliding and unique prefixes + different origins
    await service.createConversation({
      id: 'conv_t24_alpha1', kind: 'dm', title: 'Alpha One', cwd: workspaceRoot,
      members: [{ partnerId: 'mtcode', role: 'lead' }], origin: 'mcp', initiatorId: 'pi-client',
    });
    await service.createConversation({
      id: 'conv_t24_alpha2', kind: 'dm', title: 'Alpha Two', cwd: workspaceRoot,
      members: [{ partnerId: 'mtcode', role: 'lead' }], origin: 'human', initiatorId: 'user',
    });
    await service.createConversation({
      id: 'conv_t24_unique99', kind: 'dm', title: 'Unique Conv', cwd: workspaceRoot,
      members: [{ partnerId: 'mtcode', role: 'lead' }], origin: 'mcp', initiatorId: 'pi-client',
    });

    const hugeMsgContent = 'MSG_HEAD_' + 'Z'.repeat(300) + '_MSG_TAIL';
    service.store.appendMessage({
      conversationId: 'conv_t24_unique99',
      streamSeq: 1,
      senderKind: 'partner',
      senderId: 'mtcode',
      content: hugeMsgContent,
      meta: { trajectory: { steps: ['huge-blob'] } },
    });

    // Seed managed runs with colliding and unique prefixes
    service.managedHarnessStore.upsertRun(makeSeededRun('run_t24_dup1', 'conv_t24_unique99', workspaceRoot, { status: 'completed' }));
    service.managedHarnessStore.upsertRun(makeSeededRun('run_t24_dup2', 'conv_t24_alpha1', workspaceRoot, { status: 'failed', errorMessage: 'boom' }));
    service.managedHarnessStore.upsertRun(makeSeededRun('run_t24_solo77', 'conv_t24_unique99', workspaceRoot, { status: 'completed' }));

    // 1) Compact mbot_get_status by unique short conversationId prefix
    const convCompact = await callMcpTool(addr.baseUrl, sid, 10, 'mbot_get_status', {
      conversationId: 'conv_t24_u',
      maxChars: 80,
    });
    assert.equal(convCompact.isError, false);
    const msgsCompact = convCompact.data.messages as Array<Record<string, unknown>>;
    assert.equal(msgsCompact.length, 1);
    assert.equal('meta' in msgsCompact[0]!, false);
    assert.equal(msgsCompact[0]!.origChars, hugeMsgContent.length);
    assert.equal(msgsCompact[0]!.truncated, true);
    assert.match(String(msgsCompact[0]!.content), /\.\.\. \[omitted \d+ chars; orig=\d+ chars\] \.\.\./);
    const runsCompact = convCompact.data.managedHarnesses as Array<Record<string, unknown>>;
    assert.equal(runsCompact.length, 2);
    assert.equal('toolCalls' in runsCompact[0]!, false);
    assert.equal('thinkingBuffer' in runsCompact[0]!, false);
    assert.equal('finalOutput' in runsCompact[0]!, false);
    assert.equal(typeof runsCompact[0]!.outChars, 'number');

    // 2) includeRaw: true preserves meta.trajectory, toolCalls, thinkingBuffer
    const convRaw = await callMcpTool(addr.baseUrl, sid, 11, 'mbot_get_status', {
      conversationId: 'conv_t24_u',
      includeRaw: true,
    });
    assert.equal(convRaw.isError, false);
    const msgsRaw = convRaw.data.messages as Array<Record<string, unknown>>;
    assert.ok((msgsRaw[0]!.meta as Record<string, unknown>).trajectory);
    assert.equal(msgsRaw[0]!.content, hugeMsgContent);
    const runsRaw = convRaw.data.managedHarnesses as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(runsRaw[0]!.toolCalls));
    assert.ok(String(runsRaw[0]!.thinkingBuffer).includes('LONG_THINKING_BLOB_'));

    // 3) Compact mbot_get_status by unique short runId prefix
    const runCompactRes = await callMcpTool(addr.baseUrl, sid, 12, 'mbot_get_status', {
      runId: 'run_t24_s',
      maxChars: 100,
    });
    assert.equal(runCompactRes.isError, false);
    const runCompact = runCompactRes.data.run as Record<string, unknown>;
    assert.equal(runCompact.runId, 'run_t24_solo77');
    assert.equal('toolCalls' in runCompact, false);
    assert.equal('thinkingBuffer' in runCompact, false);
    assert.equal(runCompact.truncated, true);
    assert.equal(runCompact.origChars, 420);
    assert.ok(String(runCompact.body).startsWith('HEAD_START_'));
    assert.ok(String(runCompact.body).endsWith('_TAIL_END'));
    assert.deepEqual(runCompact.touchedFiles, ['src/a.ts', 'src/b.ts', 'docs/c.md']);

    // includeRaw: true on runId returns full ManagedHarnessRunRecord
    const runRawRes = await callMcpTool(addr.baseUrl, sid, 13, 'mbot_get_status', {
      runId: 'run_t24_s',
      includeRaw: true,
    });
    assert.equal(runRawRes.isError, false);
    const runRaw = runRawRes.data.run as Record<string, unknown>;
    assert.ok(Array.isArray(runRaw.toolCalls));
    assert.ok(String(runRaw.thinkingBuffer).includes('LONG_THINKING_BLOB_'));

    // 4) Ambiguous & missing short prefixes fail clearly across tools
    const ambConv = await callMcpTool(addr.baseUrl, sid, 14, 'mbot_get_status', { conversationId: 'conv_t24_alpha' });
    assert.equal(ambConv.isError, true);
    assert.match(String(ambConv.data.error), /Ambiguous conversationId prefix/i);

    const ambRun = await callMcpTool(addr.baseUrl, sid, 15, 'mbot_get_status', { runId: 'run_t24_dup' });
    assert.equal(ambRun.isError, true);
    assert.match(String(ambRun.data.error), /Ambiguous runId prefix/i);

    const missingRun = await callMcpTool(addr.baseUrl, sid, 16, 'mbot_get_status', { runId: 'run_does_not_exist' });
    assert.equal(missingRun.isError, true);
    assert.match(String(missingRun.data.error), /not found/i);

    // mbot_read_blackboard & mbot_dispatch_conversation accept unique short conversationId prefix
    const bbPrefix = await callMcpTool(addr.baseUrl, sid, 17, 'mbot_read_blackboard', { conversationId: 'conv_t24_u' });
    assert.equal(bbPrefix.isError, false);
    assert.equal(bbPrefix.data.conversationId, 'conv_t24_unique99');

    const dispatchPrefix = await callMcpTool(addr.baseUrl, sid, 18, 'mbot_dispatch_conversation', {
      conversationId: 'conv_t24_u',
      content: 'Follow-up via short prefix',
    });
    assert.equal(dispatchPrefix.isError, false);
    assert.equal(dispatchPrefix.data.conversationId, 'conv_t24_unique99');
    assert.equal(dispatchPrefix.data.created, false);

    // 5) Global overview origin, status, and limit filters
    const overviewFiltered = await callMcpTool(addr.baseUrl, sid, 19, 'mbot_get_status', {
      origin: 'human',
      status: 'failed',
      limit: 1,
    });
    assert.equal(overviewFiltered.isError, false);
    const ovConvs = overviewFiltered.data.conversations as Array<Record<string, unknown>>;
    const ovRuns = overviewFiltered.data.managedHarnesses as Array<Record<string, unknown>>;
    assert.equal(ovConvs.length, 1);
    assert.equal(ovConvs[0]!.id, 'conv_t24_alpha2');
    assert.equal('meta' in ovConvs[0]!, false);
    assert.equal(ovRuns.length, 1);
    assert.equal(ovRuns[0]!.runId, 'run_t24_dup2');
    assert.equal(ovRuns[0]!.status, 'failed');
  });

  it('executes mbot_manage_harness (wait, steer, abort with short prefixes) and mbot_respond_permission (approve & cancel)', async () => {
    const steeredTexts: string[] = [];
    const permissionResponses: Array<{ requestId: string; optionId?: string; cancelled?: boolean }> = [];
    let releaseTurn: (() => void) | null = null;
    const delayedAdapter: HarnessAdapter = {
      id: 'agy',
      async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
        const sessionId = request.daemonSessionId ?? 'sess_delayed';
        const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
        let evSeq = 0;
        let state: 'idle' | 'running' | 'closed' = 'idle';
        const emit = (ev: Record<string, unknown>) => {
          const stamped = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
          for (const fn of [...listeners]) fn(stamped);
        };
        return {
          sessionId,
          externalSessionId: `ext_${sessionId}`,
          partnerId: request.artifact.partnerId,
          harness: request.artifact.harness,
          snapshot: request.artifact.snapshot,
          getState: () => ({
            sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness, cwd: request.cwd,
            state, latestSeq: evSeq, runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
            driftDetected: false, updatedAt: new Date().toISOString(),
          }),
          async sendPrompt({ turnId, text }) {
            const tid = turnId ?? 'turn_1';
            state = 'running';
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'Working...' });
            void new Promise<void>((resolve) => { releaseTurn = resolve; }).then(() => {
              if (state !== 'running') return;
              state = 'idle';
              emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), stopReason: 'end_turn' });
            });
            return { turnId: tid };
          },
          async steer({ text }) {
            steeredTexts.push(text);
            return { outcome: 'injected' };
          },
          async respondPermission(resp) {
            permissionResponses.push(resp);
          },
          async updateSessionConfig() {},
          async abort() {
            state = 'idle';
            releaseTurn?.();
          },
          async close() {
            state = 'closed';
            releaseTurn?.();
            listeners.clear();
          },
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
      },
    };

    const { addr, workspaceRoot, service } = await setupHarnessRig(delayedAdapter);

    const initRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      body: {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'aura-ctrl', version: '1.0' } },
      },
    });
    const sid = String(initRes.headers['mcp-session-id']);

    // Spawn a live non-waiting managed harness
    const spawnRes = await callMcpTool(addr.baseUrl, sid, 2, 'mbot_spawn_harness', {
      harness: 'agy', cwd: workspaceRoot, prompt: 'Long task', wait: false,
    });
    assert.equal(spawnRes.isError, false);
    const liveRunId = String((spawnRes.data.run as { runId: string }).runId);
    const livePrefix = liveRunId.slice(0, 12);

    // Steer via unique short prefix
    const steerRes = await callMcpTool(addr.baseUrl, sid, 3, 'mbot_manage_harness', {
      action: 'steer', runId: livePrefix, text: 'Focus on tests first',
    });
    assert.equal(steerRes.isError, false);
    assert.equal(steerRes.data.runId, liveRunId);
    assert.equal((steerRes.data.result as { outcome: string }).outcome, 'injected');
    assert.deepEqual(steeredTexts, ['Focus on tests first']);

    // Abort via unique short prefix -> compact run returned
    const abortRes = await callMcpTool(addr.baseUrl, sid, 4, 'mbot_manage_harness', {
      action: 'abort', runId: livePrefix,
    });
    assert.equal(abortRes.isError, false);
    const abortedRun = abortRes.data.run as Record<string, unknown>;
    assert.equal(abortedRun.runId, liveRunId);
    assert.equal(abortedRun.status, 'aborted');
    assert.equal('toolCalls' in abortedRun, false);

    // Wait via runIds (prefix) on already-settled run -> compact runs array
    const waitRes = await callMcpTool(addr.baseUrl, sid, 5, 'mbot_manage_harness', {
      action: 'wait', runIds: [livePrefix], timeoutMs: 2000,
    });
    assert.equal(waitRes.isError, false);
    const waitedRuns = waitRes.data.runs as Array<Record<string, unknown>>;
    assert.equal(waitedRuns.length, 1);
    assert.equal(waitedRuns[0]!.runId, liveRunId);
    assert.equal('thinkingBuffer' in waitedRuns[0]!, false);

    // Wait validation error when neither runId nor runIds provided
    const badWait = await callMcpTool(addr.baseUrl, sid, 6, 'mbot_manage_harness', { action: 'wait' });
    assert.equal(badWait.isError, true);
    assert.match(String(badWait.data.error), /requires runId/i);

    // mbot_respond_permission (approve & cancel)
    const permDispatch = await callMcpTool(addr.baseUrl, sid, 7, 'mbot_dispatch_conversation', {
      partnerId: 'mtcode', cwd: workspaceRoot, content: 'Start session for permission test',
    });
    assert.equal(permDispatch.isError, false);
    const permConvId = String(permDispatch.data.conversationId);
    const scopeSession = service.store.listPartnerScopeSessions(permConvId)[0]!;
    const now = new Date().toISOString();
    service.store.upsertPermissionTicket({
      requestId: 'perm_t24_allow', daemonSessionId: scopeSession.daemonSessionId, conversationId: permConvId, threadId: null,
      partnerId: 'mtcode', toolName: 'bash', summary: 'Run npm test',
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      status: 'pending', createdAt: now,
    });
    service.store.upsertPermissionTicket({
      requestId: 'perm_t24_cancel', daemonSessionId: scopeSession.daemonSessionId, conversationId: permConvId, threadId: null,
      partnerId: 'mtcode', toolName: 'bash', summary: 'Delete temp',
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      status: 'pending', createdAt: now,
    });

    const allowRes = await callMcpTool(addr.baseUrl, sid, 8, 'mbot_respond_permission', {
      requestId: 'perm_t24_allow', optionId: 'allow_once',
    });
    assert.equal(allowRes.isError, false);
    assert.equal((allowRes.data.ticket as { status: string }).status, 'selected');
    assert.equal((allowRes.data.ticket as { selectedOptionId: string }).selectedOptionId, 'allow_once');

    const cancelRes = await callMcpTool(addr.baseUrl, sid, 9, 'mbot_respond_permission', {
      requestId: 'perm_t24_cancel', cancelled: true,
    });
    assert.equal(cancelRes.isError, false);
    assert.equal((cancelRes.data.ticket as { status: string }).status, 'cancelled');
    assert.deepEqual(permissionResponses, [
      { requestId: 'perm_t24_allow', optionId: 'allow_once' },
      { requestId: 'perm_t24_cancel', cancelled: true },
    ]);
  });

  it('reusing an existing replyMode=lead group via mbot_dispatch_conversation without mentions wakes only lead, never all members or default', async () => {
    const { addr, workspaceRoot, service } = await setupHarnessRig(createScriptedAdapter());
    for (const [id, name] of [['spec-castor', 'Castor']] as const) {
      await service.createPartner({
        id, name, description: name, defaultHarness: 'agy', modelTier: 'flash',
        soulMarkdown: `You are ${name}.\n`, nativeTools: ['read_file'],
      });
    }
    const group = await service.createConversation({
      kind: 'group', title: 'Castor Group', cwd: workspaceRoot, replyMode: 'lead',
      members: [
        { partnerId: 'mtcode', harness: 'agy', role: 'lead' },
        { partnerId: 'spec-castor', harness: 'agy', role: 'specialist' },
        { partnerId: 'default', harness: 'agy', role: 'specialist' },
      ],
    });

    const initRes = await httpRequest(addr.baseUrl, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'pi', version: '1.0' } } },
    });
    const sid = String(initRes.headers['mcp-session-id']);

    const r1 = await callMcpTool(addr.baseUrl, sid, 2, 'mbot_dispatch_conversation', {
      conversationId: group.id, content: 'Implement task A-11 in Castor',
    });
    assert.equal(r1.isError, false);
    const d1 = r1.data.dispatches as Array<{ partnerId: string; action: string }>;
    assert.deepEqual(d1.filter((d) => d.action !== 'skipped').map((d) => d.partnerId), ['mtcode']);

    const r2 = await callMcpTool(addr.baseUrl, sid, 3, 'mbot_dispatch_conversation', {
      conversationId: group.id, partnerIds: ['mtcode', 'spec-castor'], content: 'Follow up on A-11',
    });
    assert.equal(r2.isError, false);
    const d2 = r2.data.dispatches as Array<{ partnerId: string; action: string }>;
    assert.deepEqual(d2.filter((d) => d.action !== 'skipped').map((d) => d.partnerId), ['mtcode']);

    const r3 = await callMcpTool(addr.baseUrl, sid, 4, 'mbot_dispatch_conversation', {
      conversationId: group.id, content: '@spec-castor Please check tabPool.ts',
    });
    assert.equal(r3.isError, false);
    const d3 = r3.data.dispatches as Array<{ partnerId: string; action: string }>;
    assert.deepEqual(d3.filter((d) => d.action !== 'skipped').map((d) => d.partnerId), ['spec-castor']);
  });
});
