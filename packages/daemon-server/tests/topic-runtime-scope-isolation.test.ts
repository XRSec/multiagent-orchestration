/**
 * Purpose: Regression tests ensuring topic-scoped runtime MCP bindings, dispatch/peer/harness wakes, and epoch rollover notices stay in their originating thread.
 * Context: Covers main + same partner across multiple topics with independent bind/rebind/unbind, lazy restart rebind, broker reconcile token derivation, callbacks, and zero main-timeline leakage.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/topic-runtime-scope-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import { MbotDaemonService, type DaemonStreamEnvelope } from '../src/index.ts';
import { findActivePartnerSession, isPartnerScopeBusy } from '../src/orchestrator/dispatch-queue-helpers.ts';
import { emitEpochRolloverNotice } from '../src/orchestrator/epoch-rollover-helper.ts';
import {
  deriveRuntimeSessionToken,
  RuntimeMcpHost,
  type HarnessBridgeContext,
} from '../src/orchestrator/runtime-mcp-host.ts';
import { createRuntimeMcpLazyResolver } from '../src/orchestrator/runtime-mcp-rebind.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-topic-iso-'));
  tempDirs.push(workspaceRoot);
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const specs = [
    { id: 'lead-coord', name: 'Lead Coord', delegatesTo: ['lead-code'] },
    { id: 'worker-bot', name: 'Worker Bot' },
    { id: 'peer-bot', name: 'Peer Bot' },
  ];
  for (const spec of specs) {
    const dir = path.join(partnersRootDir, spec.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: spec.id,
        name: spec.name,
        description: `Synthetic ${spec.name}`,
        defaultHarness: 'agy',
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
        ...(spec.delegatesTo ? { delegatesTo: spec.delegatesTo } : {}),
      }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${spec.name}.\n`);
  }
  return { workspaceRoot, partnersRootDir };
}

interface RecordedSession {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly runtimeMcpToken: string | undefined;
  readonly prompts: string[];
  readonly steers: string[];
  state: 'idle' | 'running' | 'closed';
  completeLast?: (reply: string) => void;
}

function createRig(options?: { holdPartner?: (partnerId: string) => boolean }) {
  const sessions: RecordedSession[] = [];
  let seq = 0;

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_${harness}_${++seq}`;
      const grant = request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
      const runtimeUrl = grant?.spec.type === 'http' ? grant.spec.url : undefined;
      const runtimeMcpToken = runtimeUrl ? runtimeUrl.split('/').pop() : undefined;
      const rec: RecordedSession = {
        sessionId,
        partnerId: request.artifact.partnerId,
        runtimeMcpToken,
        prompts: [],
        steers: [],
        state: 'idle',
      };
      sessions.push(rec);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: rec.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: rec.partnerId, harness, cwd: request.cwd,
          state: rec.state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          rec.prompts.push(text);
          rec.state = 'running';
          const finish = (reply: string) => {
            if (rec.state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, delta: reply });
            rec.state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, stopReason: 'end_turn' });
          };
          rec.completeLast = finish;
          queueMicrotask(() => {
            if (rec.state === 'closed') return;
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: new Date().toISOString(), promptText: text });
            if (options?.holdPartner?.(rec.partnerId)) return;
            finish(`[${rec.partnerId}] ok`);
          });
          return { turnId: tid };
        },
        async steer({ text }) {
          if (rec.state !== 'running') return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
          rec.steers.push(text);
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { rec.state = 'idle'; },
        async close() { rec.state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });

  return { sessions, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function postRpc(url: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, body: (await res.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { code: number } } };
}

describe('Topic runtime scope isolation', () => {
  it('derives distinct tokens per topic, isolates bind/rebind/unbind/skills/lazy-rebind, and preserves legacy main tokens', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_tok', kind: 'group', title: 'Token Group', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }, { partnerId: 'worker-bot', role: 'specialist' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      const tokMain = deriveRuntimeSessionToken(conv.id, 'worker-bot');
      assert.equal(deriveRuntimeSessionToken(conv.id, 'worker-bot', null), tokMain);
      assert.equal(deriveRuntimeSessionToken(conv.id, 'worker-bot', undefined), tokMain);
      assert.equal(deriveRuntimeSessionToken(conv.id, 'worker-bot', '   '), tokMain);

      const tokA = deriveRuntimeSessionToken(conv.id, 'worker-bot', thrA.id);
      const tokB = deriveRuntimeSessionToken(conv.id, 'worker-bot', thrB.id);
      assert.notEqual(tokA, tokMain);
      assert.notEqual(tokB, tokMain);
      assert.notEqual(tokA, tokB);

      const host: RuntimeMcpHost = service.sessionPool.runtimeMcpHost;
      const capturedContexts: HarnessBridgeContext[] = [];
      host.setHarnessBridgeFactory((ctx) => {
        capturedContexts.push(ctx);
        return {} as ReturnType<Parameters<RuntimeMcpHost['setHarnessBridgeFactory']>[0] & ((c: HarnessBridgeContext) => never)>;
      });

      const artifact = await service.sessionPool.compilePartner('worker-bot', 'agy', workspaceRoot);
      const bMain = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: null, workspaceRoot, snapshot: artifact.snapshot });
      const bA = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: thrA.id, workspaceRoot, snapshot: artifact.snapshot });
      const bB = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: thrB.id, workspaceRoot, snapshot: artifact.snapshot });
      assert.equal(bMain.token, tokMain);
      assert.equal(bA.token, tokA);
      assert.equal(bB.token, tokB);
      assert.deepEqual(capturedContexts.map((c) => c.threadId), [null, thrA.id, thrB.id]);

      // Skill scope isolation: main skills never leak into Topic A; Topic A skills never leak into main or Topic B.
      const mainSkillDir = path.join(workspaceRoot, 'skills', 'main-only');
      const topicASkillDir = path.join(workspaceRoot, 'skills', 'topic-a-only');
      fs.mkdirSync(mainSkillDir, { recursive: true });
      fs.mkdirSync(topicASkillDir, { recursive: true });
      fs.writeFileSync(path.join(mainSkillDir, 'SKILL.md'), '---\nname: main-only\ndescription: Main skill\n---\nMain\n');
      fs.writeFileSync(path.join(topicASkillDir, 'SKILL.md'), '---\nname: topic-a-only\ndescription: Topic A skill\n---\nTopic A\n');
      host.setTurnRequestedSkills(`${conv.id}::main::worker-bot`, [{ id: 'main-only', description: 'Main skill', source: 'gemini-native', sourceDir: mainSkillDir, skillMdPath: path.join(mainSkillDir, 'SKILL.md') }]);
      host.setTurnRequestedSkills(`${conv.id}::thread:${thrA.id}::worker-bot`, [{ id: 'topic-a-only', description: 'Topic A skill', source: 'gemini-native', sourceDir: topicASkillDir, skillMdPath: path.join(topicASkillDir, 'SKILL.md') }]);
      assert.deepEqual((await bMain.tools.list_skills()).skills.map((s) => s.id), ['main-only']);
      assert.deepEqual((await bA.tools.list_skills()).skills.map((s) => s.id), ['topic-a-only']);
      assert.deepEqual((await bB.tools.list_skills()).skills.map((s) => s.id), []);

      // Rebinding Topic A replaces only Topic A and keeps main and Topic B intact.
      const bA2 = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: thrA.id, workspaceRoot, snapshot: artifact.snapshot });
      assert.equal(bA2.token, tokA);
      assert.equal(host.getBinding('worker-bot', conv.id, null)?.effectiveSpec.type, 'http');
      assert.equal(host.getBinding('worker-bot', conv.id, thrB.id)?.effectiveSpec.type, 'http');
      assert.equal(await host.unbindSession(tokA), true);
      assert.equal(host.getBinding('worker-bot', conv.id, thrA.id), undefined);
      assert.ok(host.getBinding('worker-bot', conv.id, null));
      assert.ok(host.getBinding('worker-bot', conv.id, thrB.id));

      // Verify Topic A lazy rebind resolves strictly from Topic A scope record and never falls back to main.
      const mainUrl = bMain.binding.effectiveSpec.type === 'http' ? bMain.binding.effectiveSpec.url : '';
      assert.equal((await postRpc(mainUrl, 'ping')).status, 200);
      service.store.upsertPartnerScopeSession({
        scopeKey: `${conv.id}::thread:${thrA.id}::worker-bot`, conversationId: conv.id, threadId: thrA.id,
        partnerId: 'worker-bot', harness: 'agy', daemonSessionId: 'd_thr_a', externalSessionId: 'ext_thr_a',
        runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256, updatedAt: new Date().toISOString(),
      });
      const lazyResolver = createRuntimeMcpLazyResolver({ store: service.store, registry: service.sessionPool.registry, runtimeMcpHost: host, workspaceRoot });
      const reboundA = await lazyResolver(tokA);
      assert.ok(reboundA);
      assert.equal(capturedContexts[capturedContexts.length - 1]?.threadId, thrA.id);
      assert.equal(await lazyResolver(deriveRuntimeSessionToken(conv.id, 'worker-bot', 'thr_missing')), undefined);
    } finally {
      await service.close();
    }
  });

  it('keeps dispatch callbacks, askLead/replyLead, partner settlement, peer comms, harness wake, and broker reconcile in their originating topic with zero new main rows', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig({ holdPartner: (p) => p === 'worker-bot' });
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    const stream: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => stream.push(env));
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_iso', kind: 'group', title: 'Isolation Group', cwd: workspaceRoot,
        members: [
          { partnerId: 'lead-coord', role: 'lead' },
          { partnerId: 'worker-bot', role: 'specialist' },
          { partnerId: 'peer-bot', role: 'specialist' },
        ],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'main seed' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      const mainBaselineIds = service.listMessages({ conversationId: conv.id, threadId: null }).map((m) => m.id);
      assert.deepEqual(mainBaselineIds, [rootMsg.id]);

      const host = service.sessionPool.runtimeMcpHost;
      const leadA = await service.sessionPool.ensureScopeSession({ conversationId: conv.id, threadId: thrA.id, partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot });
      const leadB = await service.sessionPool.ensureScopeSession({ conversationId: conv.id, threadId: thrB.id, partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot });
      assert.notEqual(leadA.runtimeMcpToken, leadB.runtimeMcpToken);
      assert.notEqual(leadA.runtimeMcpToken, deriveRuntimeSessionToken(conv.id, 'lead-coord', null));

      const leadABinding = host.getBinding('lead-coord', conv.id, thrA.id);
      const leadBBinding = host.getBinding('lead-coord', conv.id, thrB.id);
      const urlA = leadABinding?.effectiveSpec.type === 'http' ? leadABinding.effectiveSpec.url : '';
      const urlB = leadBBinding?.effectiveSpec.type === 'http' ? leadBBinding.effectiveSpec.url : '';

      // Dispatch worker-bot in Topic A and Topic B simultaneously via each topic's MCP bridge.
      const dispA = await postRpc(urlA, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.dispatch_job({ target: "worker-bot", mode: "read_only", title: "Job A", brief: "Work A" });' },
      });
      assert.equal(dispA.status, 200);
      assert.equal(dispA.body.result?.isError, false);
      const jobA = JSON.parse(dispA.body.result?.content?.[0]?.text ?? '{}') as { jobId: string; status: string; job: { threadId: string | null } };
      assert.equal(jobA.status, 'running');
      assert.equal(jobA.job.threadId, thrA.id);

      const dispB = await postRpc(urlB, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.dispatch_job({ target: "worker-bot", mode: "read_only", title: "Job B", brief: "Work B" });' },
      });
      assert.equal(dispB.status, 200);
      assert.equal(dispB.body.result?.isError, false);
      const jobB = JSON.parse(dispB.body.result?.content?.[0]?.text ?? '{}') as { jobId: string; status: string; job: { threadId: string | null } };
      assert.equal(jobB.status, 'running');
      assert.equal(jobB.job.threadId, thrB.id);

      // Thread-scoped busy & active-session lookup must never treat Topic A/B as main.
      assert.equal(findActivePartnerSession(service.sessionPool, conv.id, null, 'worker-bot'), undefined);
      assert.equal(findActivePartnerSession(service.sessionPool, conv.id, thrA.id, 'worker-bot')?.threadId, thrA.id);
      assert.equal(isPartnerScopeBusy(service.sessionPool, service.dispatchQueueService.getSnapshot(conv.id).jobs, conv.id, 'worker-bot', null), false);
      assert.equal(isPartnerScopeBusy(service.sessionPool, service.dispatchQueueService.getSnapshot(conv.id).jobs, conv.id, 'worker-bot', thrA.id), true);

      // worker-bot calls ask_lead (no explicit jobId) from Topic B; answer routes back to Topic B only.
      const tokWorkerB = deriveRuntimeSessionToken(conv.id, 'worker-bot', thrB.id);
      const workerBUrl = host.getBinding('worker-bot', conv.id, thrB.id)?.effectiveSpec;
      assert.equal(workerBUrl?.type, 'http');
      const askRes = await postRpc(workerBUrl.url, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.ask_lead({ question: "Need scope check for B" });' },
      });
      assert.equal(askRes.status, 200);
      const qData = JSON.parse(askRes.body.result?.content?.[0]?.text ?? '{}') as { questionId: string; jobId: string };
      assert.equal(qData.jobId, jobB.jobId);
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).pendingQuestions.find((q) => q.id === qData.questionId)?.threadId, thrB.id);

      const tokLeadA = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrA.id);
      const tokLeadB = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrB.id);
      const promptsFor = (tok: string) => rig.sessions.filter((s) => s.runtimeMcpToken === tok).flatMap((s) => s.prompts);
      await waitUntil(() => promptsFor(tokLeadB).some((p) => p.includes('<worker_question') && p.includes('Need scope check for B')), 'lead B woken for ask_lead');
      assert.equal(promptsFor(tokLeadA).some((p) => p.includes('<worker_question') && p.includes('Need scope check for B')), false);

      // Answer from Topic B delivers into worker-bot Topic B session only.
      await waitUntil(() => Boolean(rig.sessions.find((s) => s.runtimeMcpToken === tokWorkerB && s.state === 'running')), 'worker B running');
      const recWorkerA = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrA.id))!;
      const recWorkerB = rig.sessions.find((s) => s.runtimeMcpToken === tokWorkerB)!;
      const ansRes = await postRpc(urlB, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: `return await tools.answer_worker({ questionId: "${qData.questionId}", answer: "Proceed in B" });` },
      });
      assert.equal(ansRes.status, 200);
      assert.ok(recWorkerB.steers.some((s) => s.includes('Proceed in B')));
      assert.equal(recWorkerA.steers.some((s) => s.includes('Proceed in B')), false);

      // Topic A turn settlement settles ONLY Job A and wakes Lead A; Job B stays running.
      recWorkerA.completeLast?.('Done A');
      await waitUntil(() => promptsFor(tokLeadA).some((p) => p.includes(`<dispatch_job_settled jobId="${jobA.jobId}"`)), 'lead A woken for Job A settlement');
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === jobA.jobId)?.status, 'completed');
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === jobB.jobId)?.status, 'running');
      assert.equal(promptsFor(tokLeadB).some((p) => p.includes(`<dispatch_job_settled jobId="${jobA.jobId}"`)), false);

      // Peer comms from Topic A delivers strictly to peer-bot in Topic A.
      const peerRes = await postRpc(urlA, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.send_to_peer({ target: "peer-bot", message: "Ping from A" });' },
      });
      assert.equal(peerRes.status, 200);
      const peerParsed = JSON.parse(peerRes.body.result?.content?.[0]?.text ?? '{}') as { threadId: string | null };
      assert.equal(peerParsed.threadId, thrA.id);
      await waitUntil(() => stream.some((e) => e.threadId === thrA.id && e.payload.type === 'message_created' && e.payload.message.senderId === 'peer-bot'), 'peer reply in thrA');

      // Steer/preempt isolation is tested on Job B before completing it; test harness bridge with a fake broker below.
      const preemptRes = await postRpc(urlA, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.dispatch_job({ target: "worker-bot", mode: "read_only", delivery: "preempt", title: "Job A2", brief: "Work A2" });' },
      });
      assert.equal(preemptRes.status, 200);
      assert.equal(preemptRes.body.result?.isError, false);
      const jobA2 = JSON.parse(preemptRes.body.result?.content?.[0]?.text ?? '{}') as { jobId: string; job: { threadId: string | null } };
      assert.equal(jobA2.job.threadId, thrA.id);
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === jobB.jobId)?.status, 'running');
      const recWorkerA2 = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrA.id) && s.state === 'running');
      recWorkerA2?.completeLast?.('Done A2');
      await waitUntil(() => service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === jobA2.jobId)?.status === 'completed', 'Job A2 completed');

      // Complete Job B cleanly via reply_lead from Topic B (no explicit jobId).
      const replyB = await postRpc(workerBUrl.url, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.reply_lead({ summary: "Completed B", status: "completed" });' },
      });
      assert.equal(replyB.status, 200);
      await waitUntil(() => promptsFor(tokLeadB).some((p) => p.includes('<partner_reply_to_lead') && p.includes('Completed B')), 'lead B woken for reply_lead');
      assert.equal(promptsFor(tokLeadA).some((p) => p.includes('<partner_reply_to_lead') && p.includes('Completed B')), false);
      recWorkerB.completeLast?.('Done B');
      await waitUntil(() => service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === jobB.jobId)?.status === 'completed', 'Job B completed');

      // Verify zero new rows were created in the main timeline (threadId === null).
      const mainAfterIds = service.listMessages({ conversationId: conv.id, threadId: null }).map((m) => m.id);
      assert.deepEqual(mainAfterIds, mainBaselineIds);
      assert.equal(rig.sessions.some((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'lead-coord', null)), false);
      assert.equal(rig.sessions.some((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', null)), false);
      assert.equal(rig.sessions.some((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'peer-bot', null)), false);
    } finally {
      unsub();
      await service.close();
    }
  });

  it('passes canonical threadId through harness bridge and wakes only the originating topic', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const opened: Array<{ partnerId: string; runtimeMcpToken?: string; prompts: string[] }> = [];
    let seq = 0;
    const makeHandle = (request: OpenPartnerSessionRequest): HarnessSessionHandle => {
      const sessionId = `hb_sess_${++seq}`;
      const grant = request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
      const runtimeMcpToken = grant?.spec.type === 'http' ? grant.spec.url.split('/').pop() : undefined;
      const rec = { partnerId: request.artifact.partnerId, runtimeMcpToken, prompts: [] as string[] };
      opened.push(rec);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId, externalSessionId: `ext_${sessionId}`, partnerId: rec.partnerId, harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({ sessionId, partnerId: rec.partnerId, harness: request.artifact.harness, cwd: request.cwd, state: 'idle', latestSeq: evSeq, runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString() }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? 't1';
          rec.prompts.push(text);
          queueMicrotask(() => {
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, delta: `[${rec.partnerId}] done` });
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
        async respondPermission() {}, async updateSessionConfig() {}, async abort() {}, async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    };
    const fakeBrokerClient = {
      openSession: async (req: OpenPartnerSessionRequest) => makeHandle(req),
      listSessions: async () => [],
      listEvents: async () => [],
      closeClientOnly: async () => {},
      shutdownBroker: async () => {},
    } as unknown as SessionRunnerBrokerClient;
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'auto', brokerClient: fakeBrokerClient });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_hb_thr', kind: 'group', title: 'Harness Bridge Topic', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'seed' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });
      const mainBaselineIds = service.listMessages({ conversationId: conv.id, threadId: null }).map((m) => m.id);

      await service.sessionPool.ensureScopeSession({ conversationId: conv.id, threadId: thrA.id, partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot });
      await service.sessionPool.ensureScopeSession({ conversationId: conv.id, threadId: thrB.id, partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot });
      const tokA = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrA.id);
      const tokB = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrB.id);
      const specA = service.sessionPool.runtimeMcpHost.getBinding('lead-coord', conv.id, thrA.id)?.effectiveSpec;
      assert.equal(specA?.type, 'http');

      const spawnRes = await postRpc(specA.url, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.spawn_harness({ role: "lead-code", title: "Child A", prompt: "Inspect A", notifyOnComplete: true, wait: false });' },
      });
      assert.equal(spawnRes.status, 200);
      assert.equal(spawnRes.body.result?.isError, false, JSON.stringify(spawnRes.body));
      const spawned = JSON.parse(spawnRes.body.result?.content?.[0]?.text ?? '{}') as { runId: string };
      assert.equal(service.getManagedHarness(spawned.runId)?.parentThreadId, thrA.id);

      const promptsFor = (tok: string) => opened.filter((s) => s.runtimeMcpToken === tok).flatMap((s) => s.prompts);
      await waitUntil(() => promptsFor(tokA).some((p) => p.includes(`<managed_harness_completed runId="${spawned.runId}"`)), 'lead A woken for managed harness');
      assert.equal(promptsFor(tokB).some((p) => p.includes(`<managed_harness_completed runId="${spawned.runId}"`)), false);
      assert.deepEqual(service.listMessages({ conversationId: conv.id, threadId: null }).map((m) => m.id), mainBaselineIds);
      assert.equal(opened.some((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'lead-coord', null)), false);
    } finally {
      await service.close();
    }
  });

  it('routes epoch rollover notices to the originating topic thread and derives thread-aware tokens during broker reconcile', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_epoch_thr', kind: 'group', title: 'Epoch Topic Room', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'seed' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      const tracker = createActiveTurnTracker({});
      service.coordinator.blackboard.recordTurnCompletion({
        conversationId: conv.id, threadId: thrA.id, partnerId: 'lead-coord', harness: 'agy',
        settled: tracker, replyText: 'Rollover turn in Topic A', suppressedNoReply: false,
        usage: { inputTokens: 200_000, outputTokens: 2_000 },
      });
      await service.coordinator.blackboard.awaitPendingRollovers(conv.id);

      const mainNotices = service.listMessages({ conversationId: conv.id, threadId: null }).filter((m) => m.meta?.kind === 'epoch_rollover');
      const thrANotices = service.listMessages({ conversationId: conv.id, threadId: thrA.id }).filter((m) => m.meta?.kind === 'epoch_rollover');
      const thrBNotices = service.listMessages({ conversationId: conv.id, threadId: thrB.id }).filter((m) => m.meta?.kind === 'epoch_rollover');
      assert.equal(mainNotices.length, 0);
      assert.equal(thrBNotices.length, 0);
      assert.equal(thrANotices.length, 1);
      assert.equal(thrANotices[0]?.threadId, thrA.id);

      // Main rollover compatibility keeps legacy clientMsgId and routes to main.
      const insertedMain = emitEpochRolloverNotice({
        appendChatMessage: (i) => service.coordinator.appendChatMessage(i),
        notifiedKeys: new Set<string>(),
        conversationId: conv.id,
        threadId: null,
        partnerId: 'lead-coord',
        epochNo: 9,
        reason: 'token_watermark',
        previousTokens: 165_000,
      });
      assert.equal(insertedMain, true);
      const mainRollover = service.listMessages({ conversationId: conv.id, threadId: null }).find((m) => m.clientMsgId === `epoch-rollover:${conv.id}:lead-coord:9`);
      assert.ok(mainRollover);
      assert.equal(mainRollover.threadId, null);

      // Broker reconcile derives topic-specific runtimeMcpToken so closing Topic A unbinds only Topic A.
      const host = service.sessionPool.runtimeMcpHost;
      const artifact = await service.sessionPool.compilePartner('lead-coord', 'agy', workspaceRoot);
      const mainBind = await host.bindSession({ partnerId: 'lead-coord', conversationId: conv.id, threadId: null, workspaceRoot, snapshot: artifact.snapshot });
      const thrABind = await host.bindSession({ partnerId: 'lead-coord', conversationId: conv.id, threadId: thrA.id, workspaceRoot, snapshot: artifact.snapshot });
      assert.notEqual(mainBind.token, thrABind.token);

      const brokerConvId = 'conv_broker_rec';
      await service.createConversation({ id: brokerConvId, kind: 'group', title: 'Broker Rec', cwd: workspaceRoot, members: [{ partnerId: 'lead-coord', role: 'lead' }] });
      const bRoot = service.coordinator.appendChatMessage({ conversationId: brokerConvId, senderKind: 'user', senderId: 'human', content: 'seed' }).message;
      const bThrA = service.createThread({ id: 'b_thr_a', conversationId: brokerConvId, threadRootId: bRoot.id, title: 'B Topic A' });
      const bMainTok = (await host.bindSession({ partnerId: 'lead-coord', conversationId: brokerConvId, threadId: null, workspaceRoot, snapshot: artifact.snapshot })).token;
      const bThrATok = (await host.bindSession({ partnerId: 'lead-coord', conversationId: brokerConvId, threadId: bThrA.id, workspaceRoot, snapshot: artifact.snapshot })).token;

      service.store.upsertPartnerScopeSession({
        scopeKey: `${brokerConvId}::thread:${bThrA.id}::lead-coord`, conversationId: brokerConvId, threadId: bThrA.id,
        partnerId: 'lead-coord', harness: 'agy', daemonSessionId: 'broker_d_a', externalSessionId: 'broker_ext_a',
        runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256, updatedAt: new Date().toISOString(),
      });
      const fakeBrokerHandle = {
        sessionId: 'broker_d_a', externalSessionId: 'broker_ext_a', partnerId: 'lead-coord', harness: 'agy' as const, snapshot: artifact.snapshot,
        getState: () => ({ sessionId: 'broker_d_a', partnerId: 'lead-coord', harness: 'agy' as const, cwd: workspaceRoot, state: 'idle' as const, latestSeq: 0, runtimeEpochSha256: artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString() }),
        async sendPrompt({ turnId }: { turnId?: string }) { return { turnId: turnId ?? 't1' }; },
        async steer() { return { outcome: 'injected' as const }; },
        async respondPermission() {}, async updateSessionConfig() {}, async abort() {}, async close() {},
        subscribe() { return () => {}; },
      };
      const fakeBrokerClient = {
        listSessions: async () => [{ daemonSessionId: 'broker_d_a', partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot, state: 'idle', latestSeq: 0, externalSessionId: 'broker_ext_a', pendingPermissions: [] }],
        attachSession: async () => ({ descriptor: { daemonSessionId: 'broker_d_a', partnerId: 'lead-coord', harness: 'agy', cwd: workspaceRoot, state: 'idle', latestSeq: 0, externalSessionId: 'broker_ext_a', pendingPermissions: [] }, handle: fakeBrokerHandle, currentTurnEvents: [], events: [] }),
        listEvents: async () => [],
        closeClientOnly: async () => {},
        shutdownBroker: async () => {},
      } as unknown as SessionRunnerBrokerClient;
      const poolWithBroker = new MbotDaemonService({
        store: service.store, workspaceRoot, partnersRootDir, brokerMode: 'auto', brokerClient: fakeBrokerClient,
      });
      try {
        const recHost = poolWithBroker.sessionPool.runtimeMcpHost;
        await recHost.bindSession({ partnerId: 'lead-coord', conversationId: brokerConvId, threadId: null, workspaceRoot, snapshot: artifact.snapshot });
        await recHost.bindSession({ partnerId: 'lead-coord', conversationId: brokerConvId, threadId: bThrA.id, workspaceRoot, snapshot: artifact.snapshot });
        assert.equal(await poolWithBroker.sessionPool.reconcileBrokerSessions(), 1);
        await poolWithBroker.sessionPool.closeScopeSession(`${brokerConvId}::thread:${bThrA.id}::lead-coord`);
        assert.equal(recHost.getBinding('lead-coord', brokerConvId, bThrA.id), undefined);
        assert.ok(recHost.getBinding('lead-coord', brokerConvId, null));
        assert.notEqual(bMainTok, bThrATok);
      } finally {
        await poolWithBroker.close();
      }
    } finally {
      await service.close();
    }
  });
});
