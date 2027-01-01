/**
 * Purpose: Regression tests for topic-scoped wave deduplication/settlement, explicit jobId askLead/replyLead scope & auth, and skill scope keys.
 * Context: Verifies Findings 1-3 isolation across main (null/whitespace) and multiple topic threads without cross-scope leakage or suppression.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/topic-wave-and-skill-scope.test.ts`.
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
import { MbotDaemonService } from '../src/index.ts';
import { prepareCoordinatorMemberRequestedSkills } from '../src/orchestrator/requested-skills-helper.ts';
import { deriveRuntimeSessionToken } from '../src/orchestrator/runtime-mcp-host.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-topic-wave-'));
  tempDirs.push(workspaceRoot);
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const specs = [
    { id: 'lead-coord', name: 'Lead Coord', delegatesTo: ['lead-code'] },
    { id: 'worker-bot', name: 'Worker Bot' },
    { id: 'peer-bot', name: 'Peer Bot' },
    { id: 'outsider-bot', name: 'Outsider Bot' },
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

function writeSkill(workspaceRoot: string, id: string, desc: string): void {
  const dir = path.join(workspaceRoot, '.agents', 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${desc}\n---\n${desc}\n`);
}

interface RecordedSession {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly runtimeMcpToken: string | undefined;
  readonly runtimeMcpUrl?: string;
  readonly prompts: string[];
  state: 'idle' | 'running' | 'closed';
  completeLast?: (reply?: string) => void;
}

function createRig(options?: { holdPartner?: (partnerId: string) => boolean }) {
  const sessions: RecordedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_${harness}_${++seq}`;
      const grant = request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
      const runtimeMcpToken = grant?.spec.type === 'http' ? grant.spec.url.split('/').pop() : undefined;
      const rec: RecordedSession = {
        sessionId,
        partnerId: request.artifact.partnerId,
        runtimeMcpToken,
        runtimeMcpUrl: grant?.spec.type === 'http' ? grant.spec.url : undefined,
        prompts: [],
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
          const finish = (reply = `[${rec.partnerId}] ok`) => {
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
            finish();
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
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

describe('Topic wave dedup/settlement, explicit jobId scope/auth, and requested-skill canonical keys', () => {
  it('isolates dynamic skill grants and clearing across main, Topic A, and Topic B using canonical runtime keys', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    writeSkill(workspaceRoot, 'skill-main', 'Main skill');
    writeSkill(workspaceRoot, 'skill-a', 'Topic A skill');
    writeSkill(workspaceRoot, 'skill-b', 'Topic B skill');
    const rig = createRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_skill_iso', kind: 'group', title: 'Skill Scope', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }, { partnerId: 'worker-bot', role: 'specialist' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      const host = service.sessionPool.runtimeMcpHost;
      const artifact = await service.sessionPool.compilePartner('worker-bot', 'agy', workspaceRoot);
      const bMain = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: null, workspaceRoot, snapshot: artifact.snapshot });
      const bA = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: thrA.id, workspaceRoot, snapshot: artifact.snapshot });
      const bB = await host.bindSession({ partnerId: 'worker-bot', conversationId: conv.id, threadId: thrB.id, workspaceRoot, snapshot: artifact.snapshot });

      await prepareCoordinatorMemberRequestedSkills({
        sessionPool: service.sessionPool, conversationId: conv.id, threadId: null,
        partnerId: 'worker-bot', harness: 'agy', cwd: workspaceRoot, explicitIds: ['skill-main'], messageText: 'main turn',
      });
      await prepareCoordinatorMemberRequestedSkills({
        sessionPool: service.sessionPool, conversationId: conv.id, threadId: thrA.id,
        partnerId: 'worker-bot', harness: 'agy', cwd: workspaceRoot, explicitIds: ['skill-a'], messageText: 'topic A turn',
      });
      await prepareCoordinatorMemberRequestedSkills({
        sessionPool: service.sessionPool, conversationId: conv.id, threadId: thrB.id,
        partnerId: 'worker-bot', harness: 'agy', cwd: workspaceRoot, explicitIds: ['skill-b'], messageText: 'topic B turn',
      });

      assert.deepEqual((await bMain.tools.list_skills()).skills.map((s) => s.id), ['skill-main']);
      assert.deepEqual((await bA.tools.list_skills()).skills.map((s) => s.id), ['skill-a']);
      assert.deepEqual((await bB.tools.list_skills()).skills.map((s) => s.id), ['skill-b']);

      // Clearing Topic A (empty turn) clears only Topic A, leaving main and Topic B untouched.
      await prepareCoordinatorMemberRequestedSkills({
        sessionPool: service.sessionPool, conversationId: conv.id, threadId: thrA.id,
        partnerId: 'worker-bot', harness: 'agy', cwd: workspaceRoot, messageText: 'plain topic A follow-up',
      });
      assert.deepEqual((await bMain.tools.list_skills()).skills.map((s) => s.id), ['skill-main']);
      assert.deepEqual((await bA.tools.list_skills()).skills.map((s) => s.id), []);
      assert.deepEqual((await bB.tools.list_skills()).skills.map((s) => s.id), ['skill-b']);

      // Whitespace threadId normalizes to main and updates/clears the legacy main key.
      await prepareCoordinatorMemberRequestedSkills({
        sessionPool: service.sessionPool, conversationId: conv.id, threadId: '   ',
        partnerId: 'worker-bot', harness: 'agy', cwd: workspaceRoot, messageText: 'plain main follow-up',
      });
      assert.deepEqual((await bMain.tools.list_skills()).skills.map((s) => s.id), []);
      assert.deepEqual((await bB.tools.list_skills()).skills.map((s) => s.id), ['skill-b']);
    } finally {
      await service.close();
    }
  });

  it('exercises service.postMessage dynamic skill grants and clearing across main + two topics via real posting path', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    const callListSkills = async (mcpUrl: string | undefined): Promise<string[]> => {
      assert.ok(mcpUrl, 'expected mbot-runtime MCP URL');
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code: 'return await tools.list_skills();' } } }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
      const parsed = JSON.parse(body.result.content[0]!.text) as { skills: Array<{ id: string }> };
      return parsed.skills.map((s) => s.id);
    };
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_post_skill_iso', kind: 'group', title: 'PostMessage Skill Scope', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }, { partnerId: 'worker-bot', role: 'specialist' }],
      });
      writeSkill(conv.cwd, 'skill-main', 'Main postMessage skill');
      writeSkill(conv.cwd, 'skill-a', 'Topic A postMessage skill');
      writeSkill(conv.cwd, 'skill-b', 'Topic B postMessage skill');
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      await service.postMessage({
        conversationId: conv.id, threadId: null, senderId: 'operator',
        content: '@worker-bot run /skill-main on main',
      });
      await service.postMessage({
        conversationId: conv.id, threadId: thrA.id, senderId: 'operator',
        content: '@worker-bot run topic A skill', requestedSkills: ['skill-a'],
      });
      await service.postMessage({
        conversationId: conv.id, threadId: thrB.id, senderId: 'operator',
        content: '@worker-bot run /skill-b on topic B',
      });

      const sessMain = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', null))!;
      const sessA = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrA.id))!;
      const sessB = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrB.id))!;
      await waitUntil(() => sessMain.prompts.length >= 1 && sessA.prompts.length >= 1 && sessB.prompts.length >= 1, 'initial postMessage turns');

      assert.match(sessMain.prompts[0] ?? '', /<requested_skills>[\s\S]*skill-main/);
      assert.doesNotMatch(sessMain.prompts[0] ?? '', /skill-a|skill-b/);
      assert.match(sessA.prompts[0] ?? '', /<requested_skills>[\s\S]*skill-a/);
      assert.doesNotMatch(sessA.prompts[0] ?? '', /skill-main|skill-b/);
      assert.match(sessB.prompts[0] ?? '', /<requested_skills>[\s\S]*skill-b/);
      assert.doesNotMatch(sessB.prompts[0] ?? '', /skill-main|skill-a/);

      assert.deepEqual(await callListSkills(sessMain.runtimeMcpUrl), ['skill-main']);
      assert.deepEqual(await callListSkills(sessA.runtimeMcpUrl), ['skill-a']);
      assert.deepEqual(await callListSkills(sessB.runtimeMcpUrl), ['skill-b']);

      await waitUntil(() => sessMain.state === 'idle' && sessA.state === 'idle' && sessB.state === 'idle', 'initial turns idle');

      // Plain postMessage in Topic A clears ONLY Topic A.
      await service.postMessage({
        conversationId: conv.id, threadId: thrA.id, senderId: 'operator',
        content: '@worker-bot plain follow-up in Topic A',
      });
      await waitUntil(() => sessA.prompts.length >= 2 && sessA.state === 'idle', 'Topic A cleared turn');
      assert.doesNotMatch(sessA.prompts[1] ?? '', /<requested_skills>/);
      assert.deepEqual(await callListSkills(sessMain.runtimeMcpUrl), ['skill-main']);
      assert.deepEqual(await callListSkills(sessA.runtimeMcpUrl), []);
      assert.deepEqual(await callListSkills(sessB.runtimeMcpUrl), ['skill-b']);

      // Plain postMessage in main clears ONLY main, leaving Topic B intact.
      await service.postMessage({
        conversationId: conv.id, threadId: null, senderId: 'operator',
        content: '@worker-bot plain follow-up in main',
      });
      await waitUntil(() => sessMain.prompts.length >= 2 && sessMain.state === 'idle', 'main cleared turn');
      assert.doesNotMatch(sessMain.prompts[1] ?? '', /<requested_skills>/);
      assert.deepEqual(await callListSkills(sessMain.runtimeMcpUrl), []);
      assert.deepEqual(await callListSkills(sessA.runtimeMcpUrl), []);
      assert.deepEqual(await callListSkills(sessB.runtimeMcpUrl), ['skill-b']);
    } finally {
      await service.close();
    }
  });

  it('scopes wave deduplication and settlement/wake counts by exact normalized threadId including main', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig({ holdPartner: (p) => p === 'worker-bot' });
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_wave_iso', kind: 'group', title: 'Wave Scope', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }, { partnerId: 'worker-bot', role: 'specialist' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });

      const leadMain = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: null, partnerId: 'lead-coord' });
      const leadMainBlank = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: '   ', partnerId: 'lead-coord' });
      const leadA = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrA.id, partnerId: 'lead-coord' });
      const leadB = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrB.id, partnerId: 'lead-coord' });

      // Same waveId + target + title + writePaths across main, Topic A, and Topic B must NOT cross-dedup.
      const mainJob = await leadMain.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-shared', wakePolicy: 'on_error_or_wave_idle',
        title: 'Shared Wave Task', brief: 'Main task', affairKey: 'A-MAIN',
      });
      const jobA = await leadA.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-shared', wakePolicy: 'on_error_or_wave_idle',
        title: 'Shared Wave Task', brief: 'Topic A task', affairKey: 'A-TOPICA',
      });
      const jobB = await leadB.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-shared', wakePolicy: 'on_error_or_wave_idle',
        title: 'Shared Wave Task', brief: 'Topic B task', affairKey: 'A-TOPICB',
      });
      assert.equal(mainJob.deduplicated, undefined);
      assert.equal(jobA.deduplicated, undefined);
      assert.equal(jobB.deduplicated, undefined);
      assert.notEqual(mainJob.jobId, jobA.jobId);
      assert.notEqual(jobA.jobId, jobB.jobId);
      assert.notEqual(mainJob.jobId, jobB.jobId);

      // Legitimate same-scope dedup still works (including whitespace -> main normalization and Topic A -> Topic A).
      const mainDup = await leadMainBlank.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-shared', wakePolicy: 'on_error_or_wave_idle',
        title: '  shared   wave task ', brief: 'Main dup',
      });
      const dupA = await leadA.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-shared', wakePolicy: 'on_error_or_wave_idle',
        title: 'Shared Wave Task', brief: 'Topic A dup',
      });
      assert.equal(mainDup.deduplicated, true);
      assert.equal(mainDup.jobId, mainJob.jobId);
      assert.equal(dupA.deduplicated, true);
      assert.equal(dupA.jobId, jobA.jobId);

      const tokLeadMain = deriveRuntimeSessionToken(conv.id, 'lead-coord', null);
      const tokLeadA = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrA.id);
      const tokLeadB = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrB.id);
      const promptsFor = (tok: string) => rig.sessions.filter((s) => s.runtimeMcpToken === tok).flatMap((s) => s.prompts);

      const extractWaveBlock = (prompts: string[]): string => {
        const full = prompts.find((p) => p.includes('<dispatch_wave_settled')) ?? '';
        const match = full.match(/<dispatch_wave_settled[\s\S]*?<\/dispatch_wave_settled>/);
        return match?.[0] ?? '';
      };

      // Complete Topic A while main and Topic B are still running: Topic A must wake IMMEDIATELY with ONLY Topic A counts/summary.
      const sessWorkerA = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrA.id))!;
      sessWorkerA.completeLast?.('Done A');
      await waitUntil(() => promptsFor(tokLeadA).some((p) => p.includes('<dispatch_wave_settled')), 'Lead A wave settled immediately');
      const wavePromptA = extractWaveBlock(promptsFor(tokLeadA));
      assert.match(wavePromptA, /waveId="wave-shared" total="1" completed="1" failed="0" cancelled="0"/);
      assert.ok(wavePromptA.includes(`jobId=${String(jobA.jobId)}`));
      assert.equal(wavePromptA.includes(String(mainJob.jobId)), false);
      assert.equal(wavePromptA.includes(String(jobB.jobId)), false);
      assert.equal(promptsFor(tokLeadMain).some((p) => p.includes('<dispatch_wave_settled')), false);
      assert.equal(promptsFor(tokLeadB).some((p) => p.includes('<dispatch_wave_settled')), false);

      // Complete main while Topic B is still running: main must wake IMMEDIATELY with ONLY main counts/summary.
      const sessWorkerMain = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', null))!;
      sessWorkerMain.completeLast?.('Done Main');
      await waitUntil(() => promptsFor(tokLeadMain).some((p) => p.includes('<dispatch_wave_settled')), 'Lead main wave settled immediately');
      const wavePromptMain = extractWaveBlock(promptsFor(tokLeadMain));
      assert.match(wavePromptMain, /waveId="wave-shared" total="1" completed="1" failed="0" cancelled="0"/);
      assert.ok(wavePromptMain.includes(`jobId=${String(mainJob.jobId)}`));
      assert.equal(wavePromptMain.includes(String(jobA.jobId)), false);
      assert.equal(wavePromptMain.includes(String(jobB.jobId)), false);

      // Complete Topic B with an active main job under wakePolicy='each' to confirm remainingActiveJobs is also thread-scoped.
      const mainEach = await leadMain.dispatchJob({
        target: 'worker-bot', mode: 'read_only', waveId: 'wave-other', wakePolicy: 'each',
        title: 'Main Active Check', brief: 'Keep main active',
      });
      assert.equal(mainEach.status, 'running');
      const sessWorkerB = rig.sessions.find((s) => s.runtimeMcpToken === deriveRuntimeSessionToken(conv.id, 'worker-bot', thrB.id))!;
      sessWorkerB.completeLast?.('Done B');
      await waitUntil(() => promptsFor(tokLeadB).some((p) => p.includes('<dispatch_wave_settled')), 'Lead B wave settled');
      const wavePromptB = extractWaveBlock(promptsFor(tokLeadB));
      assert.match(wavePromptB, /waveId="wave-shared" total="1" completed="1" failed="0" cancelled="0"/);
      assert.ok(wavePromptB.includes(`jobId=${String(jobB.jobId)}`));
      assert.equal(wavePromptB.includes(String(mainJob.jobId)), false);

      // Settle another Topic B job under wakePolicy='each' while mainEach is active -> remainingActiveJobs must be "0".
      const jobB2 = await leadB.dispatchJob({
        target: 'worker-bot', mode: 'read_only', wakePolicy: 'each',
        title: 'Topic B Each', brief: 'B each job',
      });
      await waitUntil(() => sessWorkerB.prompts.some((p) => p.includes('B each job')), 'worker B received B each job');
      sessWorkerB.completeLast?.('Done B2');
      await waitUntil(() => promptsFor(tokLeadB).some((p) => p.includes(`<dispatch_job_settled jobId="${String(jobB2.jobId)}"`)), 'Lead B job settled');
      const settledPromptB2 = promptsFor(tokLeadB).find((p) => p.includes(`<dispatch_job_settled jobId="${String(jobB2.jobId)}"`))!;
      assert.match(settledPromptB2, /remainingActiveJobs="0"/);
    } finally {
      await service.close();
    }
  });

  it('enforces stored scope (including main/null), authorization, unknown/foreign/blank IDs, reverse direction, and no-ID behavior in askLead/replyLead', async () => {
    const { workspaceRoot, partnersRootDir } = createSandbox();
    const rig = createRig({ holdPartner: (p) => p === 'worker-bot' });
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_auth_iso', kind: 'group', title: 'Auth Scope', cwd: workspaceRoot,
        members: [
          { partnerId: 'lead-coord', role: 'lead' },
          { partnerId: 'worker-bot', role: 'specialist' },
          { partnerId: 'peer-bot', role: 'specialist' },
        ],
      });
      const convForeign = await service.createConversation({
        id: 'conv_foreign', kind: 'group', title: 'Foreign', cwd: workspaceRoot,
        members: [{ partnerId: 'lead-coord', role: 'lead' }, { partnerId: 'worker-bot', role: 'specialist' }],
      });
      const rootMsg = service.coordinator.appendChatMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'human', content: 'root' }).message;
      const thrA = service.createThread({ id: 'thr_a', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic A' });

      const leadMain = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: null, partnerId: 'lead-coord' });
      const leadA = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrA.id, partnerId: 'lead-coord' });
      const leadForeign = service.dispatchQueueService.createToolBridge({ conversationId: convForeign.id, threadId: null, partnerId: 'lead-coord' });

      const mainJob = await leadMain.dispatchJob({ target: 'worker-bot', mode: 'read_only', title: 'Main Job', brief: 'Main brief' });
      const thrAJob = await leadA.dispatchJob({ target: 'worker-bot', mode: 'read_only', title: 'Topic A Job', brief: 'Topic A brief' });
      const foreignJob = await leadForeign.dispatchJob({ target: 'worker-bot', mode: 'read_only', title: 'Foreign Job', brief: 'Foreign brief' });

      const tokLeadMain = deriveRuntimeSessionToken(conv.id, 'lead-coord', null);
      const tokLeadA = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrA.id);
      const tokLeadForeign = deriveRuntimeSessionToken(convForeign.id, 'lead-coord', null);
      const promptsFor = (tok: string) => rig.sessions.filter((s) => s.runtimeMcpToken === tok).flatMap((s) => s.prompts);

      // 1. Explicit jobId targeting a main (null) job from caller with threadId='thr_a' MUST route to main (null), NOT thr_a.
      const workerABridge = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrA.id, partnerId: 'worker-bot' });
      const askMainFromA = await workerABridge.askLead({ jobId: String(mainJob.jobId), question: 'Main Q from A caller' });
      assert.equal(askMainFromA.jobId, mainJob.jobId);
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).pendingQuestions.find((q) => q.id === askMainFromA.questionId)?.threadId, null);
      await waitUntil(() => promptsFor(tokLeadMain).some((p) => p.includes('Main Q from A caller')), 'Lead main woken for mainJob');
      assert.equal(promptsFor(tokLeadA).some((p) => p.includes('Main Q from A caller')), false);

      // 2. Reverse direction: explicit jobId targeting Topic A job from caller with threadId=null MUST route to thr_a, NOT main.
      const workerMainBridge = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: null, partnerId: 'worker-bot' });
      const askAFromMain = await workerMainBridge.askLead({ jobId: String(thrAJob.jobId), question: 'Topic A Q from main caller' });
      assert.equal(askAFromMain.jobId, thrAJob.jobId);
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).pendingQuestions.find((q) => q.id === askAFromMain.questionId)?.threadId, thrA.id);
      await waitUntil(() => promptsFor(tokLeadA).some((p) => p.includes('Topic A Q from main caller')), 'Lead A woken for thrAJob');
      assert.equal(promptsFor(tokLeadMain).some((p) => p.includes('Topic A Q from main caller')), false);

      // 3. Explicit replyLead respects stored main/null scope even when caller threadId='thr_a'.
      const replyMainFromA = await workerABridge.replyLead({ jobId: String(mainJob.jobId), summary: 'Main done via explicit ID', status: 'completed' });
      assert.equal(replyMainFromA.jobId, mainJob.jobId);
      await waitUntil(() => promptsFor(tokLeadMain).some((p) => p.includes('Main done via explicit ID')), 'Lead main woken for explicit replyLead');
      assert.equal(promptsFor(tokLeadA).some((p) => p.includes('Main done via explicit ID')), false);

      // 4. Authorization & invalid targeting checks (outsider, non-owner member, unknown, blank, foreign).
      const outsiderBridge = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: null, partnerId: 'outsider-bot' });
      await assert.rejects(async () => await outsiderBridge.askLead({ jobId: String(mainJob.jobId), question: 'Hijack' }), /\[DISPATCH_FORBIDDEN\]/);
      await assert.rejects(async () => await outsiderBridge.replyLead({ jobId: String(thrAJob.jobId), summary: 'Hijack' }), /\[DISPATCH_FORBIDDEN\]/);

      const peerBridge = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrA.id, partnerId: 'peer-bot' });
      await assert.rejects(async () => await peerBridge.askLead({ jobId: String(thrAJob.jobId), question: 'Peer hijack' }), /\[DISPATCH_FORBIDDEN\]/);
      await assert.rejects(async () => await peerBridge.replyLead({ jobId: String(mainJob.jobId), summary: 'Peer hijack' }), /\[DISPATCH_FORBIDDEN\]/);

      await assert.rejects(async () => await workerABridge.askLead({ jobId: 'djob_missing', question: 'Missing' }), /\[DISPATCH_JOB_NOT_FOUND\]/);
      await assert.rejects(async () => await workerABridge.askLead({ jobId: '   ', question: 'Blank ID' }), /\[DISPATCH_JOB_NOT_FOUND\]/);
      await assert.rejects(async () => await workerABridge.askLead({ jobId: String(foreignJob.jobId), question: 'Foreign' }), /\[DISPATCH_JOB_NOT_FOUND\]/);
      await assert.rejects(async () => await workerABridge.replyLead({ jobId: String(foreignJob.jobId), summary: 'Foreign' }), /\[DISPATCH_JOB_NOT_FOUND\]/);
      assert.equal(promptsFor(tokLeadForeign).some((p) => p.includes('Foreign')), false);

      // 5. No-ID behavior: caller in Topic B (no active job in Topic B) must NOT attach to mainJob or thrAJob.
      const thrB = service.createThread({ id: 'thr_b', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Topic B' });
      const workerBBridge = service.dispatchQueueService.createToolBridge({ conversationId: conv.id, threadId: thrB.id, partnerId: 'worker-bot' });
      const askNoIdInB = await workerBBridge.askLead({ question: 'No-ID in Topic B' });
      assert.equal(askNoIdInB.jobId, null);
      assert.equal(service.dispatchQueueService.getSnapshot(conv.id).pendingQuestions.find((q) => q.id === askNoIdInB.questionId)?.threadId, thrB.id);
      const tokLeadB = deriveRuntimeSessionToken(conv.id, 'lead-coord', thrB.id);
      await waitUntil(() => promptsFor(tokLeadB).some((p) => p.includes('No-ID in Topic B')), 'Lead B woken for no-ID ask');
      assert.equal(promptsFor(tokLeadMain).some((p) => p.includes('No-ID in Topic B')), false);
      assert.equal(promptsFor(tokLeadA).some((p) => p.includes('No-ID in Topic B')), false);
    } finally {
      await service.close();
    }
  });
});
