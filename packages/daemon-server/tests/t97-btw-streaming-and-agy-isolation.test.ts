/**
 * Purpose: Track T97 backend tests for AGY /btw materialization/isolation, extraDirs+affairs context, SSE streaming, and disconnect abort.
 * Context: Verifies SideQuestionService, side-question-materializer.ts, btw-stream-route.ts, and orchestrator wiring without leaking processes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t97-btw-streaming-and-agy-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { DEFAULT_SIDE_QUESTION_TIMEOUT_MS } from '../src/blackboard/side-question-service.ts';
import type { SideQuestionResult } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createStreamingMockAdapter(
  harness: 'agy' | 'claude-code',
  opts: { readonly chunks?: readonly string[]; readonly delayMs?: number; readonly hang?: boolean } = {},
) {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const prompts: string[] = [];
  const abortedIds: string[] = [];
  const closedIds: string[] = [];
  let seqSeed = 0;

  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `btw_t97_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          prompts.push(text);
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          if (!opts.hang) {
            void (async () => {
              const chunks = opts.chunks ?? ['Hello ', 'from ', harness];
              const ts = new Date().toISOString();
              emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
              for (const chunk of chunks) {
                if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
                if (state !== 'running') return;
                emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: chunk } as NormalizedTurnEvent);
              }
              if (state === 'running') {
                state = 'idle';
                emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
              }
            })();
          }
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          abortedIds.push(sessionId);
        },
        async close() {
          state = 'closed';
          closedIds.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
  return { adapter, openRequests, prompts, abortedIds, closedIds };
}

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  return raw
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      return { event, data: dataLines.length > 0 ? JSON.parse(dataLines.join('\n')) : null };
    });
}

describe('Track T97: /btw AGY isolation, extraDirs/affairs context, and SSE streaming', () => {
  it('materializes isolated side_question.md, forwards AGY isolation & lease, reads settings.defaultHarness, and injects extraDirs + affairs', async () => {
    const root = makeTempDir('mbot-t97-agy-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const extraRepoA = path.join(root, 'repo-a');
    const extraRepoB = path.join(root, 'repo-b');
    const stateDir = path.join(root, '.mbot');
    for (const d of [partnersRootDir, workspaceRoot, extraRepoA, extraRepoB, stateDir]) fs.mkdirSync(d, { recursive: true });

    const agyRig = createStreamingMockAdapter('agy', { chunks: ['AGY ', 'isolated ok'] });
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      adapters: { agy: agyRig.adapter },
      registerAgentsJson: 'none',
    });

    let activeLeasesDuringOpen = 0;
    const imported = service.engineService.agyAccountPool.upsertImportedAccount(
      {
        token: {
          auth_method: 'consumer',
          id_token_email: 'btw-test@example.com',
          token: {
            access_token: 'ya29.fake-access',
            token_type: 'Bearer',
            refresh_token: '1//0fake-refresh-token',
            expiry: '2030-01-01T00:00:00Z',
          },
        },
        label: 'btw-pool-1',
      },
      { setDefault: true },
    );
    const selectedAccountId = imported.account.id;
    service.updateSettings({ defaultHarness: 'agy', defaultAuxModel: null });

    // Wrap adapter openSession to observe lease held while session is open
    const origOpen = agyRig.adapter.openSession.bind(agyRig.adapter);
    agyRig.adapter.openSession = async (req) => {
      activeLeasesDuringOpen = service.engineService.agyAccountPool.getActiveLeases(selectedAccountId);
      return origOpen(req);
    };

    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    try {
      const conv = await service.createConversation({
        id: 'conv_t97_agy',
        kind: 'group',
        agentMode: 'main-agent',
        title: 'Group AGY ExtraDirs',
        cwd: workspaceRoot,
        members: [],
      });
      await service.updateConversation(conv.id, { meta: { extraDirs: [extraRepoA, extraRepoB] } });

      const bb = new GroupBlackboardStore(service.store.db);
      bb.applyDigestPatches(conv.id, [
        { op: 'ADD', scopeType: 'workspace', prefix: 'W', workspaceRoot: extraRepoA, content: 'RepoA uses strict ESM' },
        { op: 'ADD', scopeType: 'workspace', prefix: 'W', workspaceRoot: extraRepoB, content: 'RepoB runs WKWebView' },
      ]);
      service.workflowBlackboard.affairsStore.applyAffairPatches(conv.id, [
        { action: 'ADD', affairKey: 'A-47', status: 'in_progress', title: 'Polish /btw streaming & AGY isolation', owner: 'lead-code', actorRole: 'lead' },
        { action: 'ADD', affairKey: 'A-10', status: 'done', title: 'Already finished task', actorRole: 'lead' },
      ]);

      assert.equal(DEFAULT_SIDE_QUESTION_TIMEOUT_MS, 90_000);
      const res = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Summarize active work and repo constraints' }),
      });
      assert.equal(res.status, 200);
      const data = ((await res.json()) as { data: SideQuestionResult }).data;
      assert.equal(data.answer, 'AGY isolated ok');

      // Lease acquired during open and cleanly released afterwards
      assert.equal(activeLeasesDuringOpen, 1);
      assert.equal(service.engineService.agyAccountPool.getActiveLeases(selectedAccountId), 0);

      // Verify materialized side_question.md and open request isolation fields
      const req = agyRig.openRequests[0]! as OpenPartnerSessionRequest & { geminiDir?: string; appDataDir?: string };
      const compiledPath = path.join(stateDir, 'runtime', 'agy-side-question', '.agents', 'agents', 'side_question.md');
      assert.ok(fs.existsSync(compiledPath));
      const md = fs.readFileSync(compiledPath, 'utf8');
      assert.match(md, /name:\s*"side_question"/);
      assert.match(md, /inheritCustomizations:\s*false/);
      assert.match(md, /tools:\s*\[\]/);
      assert.match(md, /skills:\s*\[\]/);
      assert.match(md, /mcpServers:\s*\[\]/);
      assert.equal(req.artifact.compiledFilePath, compiledPath);
      assert.deepEqual(req.artifact.addDirs, [path.join(stateDir, 'runtime', 'agy-side-question')]);
      assert.ok(req.geminiDir && req.geminiDir.includes(selectedAccountId));
      assert.equal(req.appDataDir, 'antigravity-cli');

      // Verify extraDirs digests & active affairs included in prompt (while done affair is excluded)
      const prompt = agyRig.prompts[0]!;
      assert.ok(prompt.includes('RepoA uses strict ESM'));
      assert.ok(prompt.includes('RepoB runs WKWebView'));
      assert.ok(prompt.includes('[A-47] (in_progress, owner=lead-code) Polish /btw streaming & AGY isolation'));
      assert.ok(!prompt.includes('Already finished task'));
      assert.equal(service.store.listMessages({ conversationId: conv.id }).length, 0);
    } finally {
      await server.stop();
      await service.close({ killSessions: true });
    }
  });

  it('streams SSE meta -> delta -> done with model override, and aborts hanging session on client disconnect', async () => {
    const root = makeTempDir('mbot-t97-sse-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const stateDir = path.join(root, '.mbot');
    for (const d of [partnersRootDir, workspaceRoot, stateDir]) fs.mkdirSync(d, { recursive: true });

    const claudeRig = createStreamingMockAdapter('claude-code', { chunks: ['Part 1 ', 'Part 2'], delayMs: 10 });
    const agyRig = createStreamingMockAdapter('agy', { hang: true });
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': claudeRig.adapter, agy: agyRig.adapter },
      registerAgentsJson: 'none',
    });
    await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });
    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();

    try {
      const conv = await service.createConversation({
        id: 'conv_t97_sse',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'SSE Stream Chat',
        cwd: workspaceRoot,
        members: [],
      });
      service.workflowBlackboard.affairsStore.applyAffairPatches(conv.id, [
        { action: 'ADD', affairKey: 'A-1', status: 'todo', title: 'Check SSE framing', actorRole: 'lead' },
      ]);

      // 1. Ordered SSE meta -> delta -> done with explicit model override
      const sseRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Stream this answer', model: 'claude-haiku-4-5' }),
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const frames = parseSseFrames(await sseRes.text());
      assert.equal(frames[0]?.event, 'meta');
      const meta = frames[0]?.data as { model: string; harness: string; contextSummary: { affairCount: number } };
      assert.equal(meta.model, 'claude-haiku-4-5');
      assert.equal(meta.harness, 'claude-code');
      assert.equal(meta.contextSummary.affairCount, 1);

      const deltaFrames = frames.filter((f) => f.event === 'delta');
      assert.deepEqual(deltaFrames.map((f) => (f.data as { delta: string }).delta), ['Part 1 ', 'Part 2']);
      const doneFrame = frames[frames.length - 1];
      assert.equal(doneFrame?.event, 'done');
      assert.equal((doneFrame?.data as SideQuestionResult).answer, 'Part 1 Part 2');
      assert.equal(claudeRig.closedIds.length, 1);

      // 2. Abort propagation on client disconnect when using hanging AGY model override
      const abortCtrl = new AbortController();
      const abortPromise = fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Will be aborted', model: 'gemini-2.5-flash' }),
        signal: abortCtrl.signal,
      }).catch((err: unknown) => err);

      // Wait until AGY session is opened before aborting client fetch
      for (let i = 0; i < 40 && agyRig.openRequests.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(agyRig.openRequests.length, 1);
      abortCtrl.abort();
      await abortPromise;

      for (let i = 0; i < 40 && (agyRig.abortedIds.length === 0 || agyRig.closedIds.length === 0); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(agyRig.abortedIds.length, 1);
      assert.equal(agyRig.closedIds.length, 1);
      assert.equal(service.store.listMessages({ conversationId: conv.id }).length, 0);
    } finally {
      await server.stop();
      await service.close({ killSessions: true });
    }
  });
});
