/**
 * Purpose: End-to-end orchestration tests for group mentions, NO_REPLY suppression, isolated threads, FIFO queuing, steer, handoffs, and harness switching.
 * Context: Exercises MbotDaemonService against a 3-partner temp directory and controllable mock agy / claude-code HarnessAdapters.
 * Exports/Usage: Executed via `node --test tests/group-thread-orchestration.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { MbotDaemonService, type DaemonStreamEnvelope } from '../src/index.ts';
import { createBrokerReconnectWatchdog } from '../src/orchestrator/broker-reconciler.ts';

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;

interface PendingTurnControl {
  sessionId: string;
  partnerId: string;
  harness: HarnessId;
  promptText: string;
  finish(replyText: string): void;
}

interface RecordedSession {
  sessionId: string;
  partnerId: string;
  harness: HarnessId;
  prompts: string[];
  steers: string[];
}

const tempDirs: string[] = [];

function createPartnersSandbox(): { workspaceRoot: string; partnersRootDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-orch-test-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const specs = [
    { id: 'lead-coordinator', name: 'Lead Coordinator', desc: 'Coordinates multi-partner tasks' },
    { id: 'research-auditor', name: 'Research Auditor', desc: 'Audits findings and evidence' },
    { id: 'silent-watcher', name: 'Silent Watcher', desc: 'Stays silent unless action required' },
  ];
  for (const spec of specs) {
    const dir = path.join(partnersRootDir, spec.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: spec.id,
        name: spec.name,
        description: spec.desc,
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${spec.name}.\n`);
  }
  return { workspaceRoot: root, partnersRootDir };
}

function createControllableRig() {
  const sessions: RecordedSession[] = [];
  const pendingTurns: PendingTurnControl[] = [];
  const turnWaiters: Array<(turn: PendingTurnControl) => void> = [];
  const autoReplies = new Map<string, string>();
  let holdNextTurn = false;
  let seqCounter = 0;

  const notifyTurn = (ctrl: PendingTurnControl) => {
    pendingTurns.push(ctrl);
    const waiter = turnWaiters.shift();
    if (waiter) waiter(ctrl);
  };

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seqCounter += 1;
      const sessionId = `sess_${harness}_${seqCounter}`;
      const partnerId = request.artifact.partnerId;
      const recorded: RecordedSession = { sessionId, partnerId, harness, prompts: [], steers: [] };
      sessions.push(recorded);

      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: TurnEventInput) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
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
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          recorded.prompts.push(text);
          state = 'running';
          const completeWith = (reply: string) => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' });
          };
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: new Date().toISOString(), promptText: text });
            if (holdNextTurn) {
              holdNextTurn = false;
              notifyTurn({ sessionId, partnerId, harness, promptText: text, finish: completeWith });
              return;
            }
            const defaultReply = partnerId === 'silent-watcher' ? 'NO_REPLY' : `[${harness}:${partnerId}] ack`;
            completeWith(autoReplies.get(partnerId) ?? defaultReply);
          });
          return { turnId: tid };
        },
        async steer({ text }) {
          if (state !== 'running') return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
          recorded.steers.push(text);
          emit({
            kind: 'steer_applied',
            sessionId,
            turnId: `turn_${turnSeq}`,
            partnerId,
            timestamp: new Date().toISOString(),
            text,
            outcome: 'injected',
          });
          return { outcome: 'injected' };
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
  });

  return {
    sessions,
    pendingTurns,
    autoReplies,
    adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') },
    holdNext() {
      holdNextTurn = true;
    },
    waitForHeldTurn(): Promise<PendingTurnControl> {
      const existing = pendingTurns.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => turnWaiters.push(resolve));
    },
  };
}

async function waitForEvent(
  events: DaemonStreamEnvelope[],
  predicate: (env: DaemonStreamEnvelope) => boolean,
  label: string,
): Promise<DaemonStreamEnvelope> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for stream event: ${label}`);
}

function findAgyBinary(): string | undefined {
  const candidates = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'agy')),
    path.join(os.homedir(), '.local', 'bin', 'agy'),
  ];
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* ignore missing candidate */ }
  }
  return undefined;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-partner group, thread isolation, FIFO/steer, handoff, and harness switching', () => {
  it('routes @mentions selectively, suppresses NO_REPLY, and isolates topic threads', async () => {
    const { workspaceRoot, partnersRootDir } = createPartnersSandbox();
    const rig = createControllableRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    const stream: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => stream.push(env));

    try {
      const partners = await service.reloadPartners();
      assert.equal(partners.filter(p => !p.internalOnly).length, 4);
      assert.ok(partners.some((p) => p.partnerId === 'default'));

      const group = await service.createConversation({
        id: 'conv_grp',
        kind: 'group',
        title: 'Audit Room',
        replyMode: 'mentioned',
        cwd: workspaceRoot,
        members: [
          { partnerId: 'lead-coordinator', role: 'lead' },
          { partnerId: 'research-auditor', role: 'specialist' },
          { partnerId: 'silent-watcher', role: 'specialist' },
        ],
      });

      const mentionRes = await service.postMessage({
        conversationId: group.id,
        content: 'Please check @research-auditor the latest build.',
      });
      assert.deepEqual(
        mentionRes.dispatches.map((d) => ({ id: d.partnerId, action: d.action })),
        [
          { id: 'lead-coordinator', action: 'skipped' },
          { id: 'silent-watcher', action: 'skipped' },
          { id: 'research-auditor', action: 'woken' },
        ],
      );
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'message_created' && e.payload.message.senderId === 'research-auditor',
        'research-auditor reply',
      );
      assert.ok(stream.some((e) => e.payload.type === 'partner_skipped' && e.payload.partnerId === 'lead-coordinator' && e.payload.reason === 'not_mentioned'));

      await service.postMessage({
        conversationId: group.id,
        content: 'Status check @silent-watcher',
      });
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'partner_skipped' && e.payload.partnerId === 'silent-watcher' && e.payload.reason === 'no_reply_suppressed',
        'silent-watcher suppression',
      );
      assert.equal(service.listMessages({ conversationId: group.id }).filter((m) => m.senderId === 'silent-watcher').length, 0);

      const thread = service.createThread({
        id: 'thr_audit',
        conversationId: group.id,
        threadRootId: mentionRes.userMessage.id,
        title: 'Build Root Cause',
      });
      await service.postMessage({
        conversationId: group.id,
        threadId: thread.id,
        content: '@research-auditor inspect thread stacktrace',
      });
      await waitForEvent(
        stream,
        (e) => e.threadId === thread.id && e.payload.type === 'message_created' && e.payload.message.senderId === 'research-auditor',
        'thread reply',
      );

      const auditorSessions = rig.sessions.filter((s) => s.partnerId === 'research-auditor');
      assert.equal(auditorSessions.length, 2);
      assert.notEqual(auditorSessions[0].sessionId, auditorSessions[1].sessionId);
      assert.match(auditorSessions[1].prompts[0], /^\[Thread "Build Root Cause" rooted at message /);

      const mainMessages = service.listMessages({ conversationId: group.id, threadId: null });
      const threadMessages = service.listMessages({ conversationId: group.id, threadId: thread.id });
      assert.equal(mainMessages.some((m) => m.threadId !== null), false);
      assert.equal(threadMessages.length, 2);
      assert.ok(threadMessages.every((m) => m.threadId === thread.id));
    } finally {
      unsub();
      await service.close();
    }
  });

  it('queues busy partners FIFO with Queue note, supports steer, settles handoffs, and switches harness', async () => {
    const { workspaceRoot, partnersRootDir } = createPartnersSandbox();
    const rig = createControllableRig();
    const service = new MbotDaemonService({ workspaceRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    const stream: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => stream.push(env));

    try {
      await service.reloadPartners();
      const dm = await service.createConversation({
        id: 'conv_dm_auditor',
        kind: 'dm',
        title: 'Auditor DM',
        cwd: workspaceRoot,
        members: [{ partnerId: 'research-auditor', role: 'specialist' }],
      });

      rig.holdNext();
      const first = await service.postMessage({ conversationId: dm.id, content: 'Task 1' });
      assert.equal(first.dispatches[0].action, 'woken');
      const heldTurn = await rig.waitForHeldTurn();

      const steerRes = await service.postMessage({
        conversationId: dm.id,
        content: 'Urgent steer hint',
        deliveryMode: 'steer',
      });
      assert.equal(steerRes.dispatches[0].action, 'steered');

      const queued1 = await service.postMessage({ conversationId: dm.id, content: 'Queued task A' });
      const queued2 = await service.postMessage({ conversationId: dm.id, content: 'Queued task B' });
      assert.equal(queued1.dispatches[0].action, 'queued');
      assert.equal(queued2.dispatches[0].action, 'queued');

      const initialSession = rig.sessions.find((s) => s.sessionId === heldTurn.sessionId)!;
      assert.ok(initialSession.steers.some((s) => s.includes('Urgent steer hint')));

      heldTurn.finish('Task 1 done');
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'message_created' && e.payload.message.senderId === 'research-auditor' && e.payload.message.content === '[agy:research-auditor] ack',
        'queued turns drained',
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(initialSession.prompts.some((p) => p.includes('(Queue note: 1 more message(s) waiting in FIFO queue.)')));
      assert.ok(initialSession.prompts.some((p) => p.includes('Queued task B')));

      rig.autoReplies.set('research-auditor', 'Handoff findings complete');
      const handoff = await service.createTaskHandoff({
        conversationId: dm.id,
        fromPartnerId: 'lead-coordinator',
        toPartnerId: 'research-auditor',
        objective: 'Verify handoff status transition',
      });
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'handoff_updated' && e.payload.handoff.handoffId === handoff.handoffId && e.payload.handoff.status === 'completed',
        'handoff completed',
      );
      const settled = service.listTaskHandoffs(dm.id).find((h) => h.handoffId === handoff.handoffId);
      assert.equal(settled?.status, 'completed');
      assert.equal(settled?.resultSummary, 'Handoff findings complete');

      const updatedPartner = await service.setPartnerDefaultHarness('research-auditor', 'claude-code');
      assert.equal(updatedPartner.defaultHarness, 'claude-code');
      await service.postMessage({ conversationId: dm.id, content: 'Run on claude-code now' });
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'message_created' && e.payload.message.content === 'Handoff findings complete',
        'claude-code reply',
      );
      const switchedSession = rig.sessions.find((s) => s.partnerId === 'research-auditor' && s.harness === 'claude-code');
      assert.ok(switchedSession);
    } finally {
      unsub();
      await service.close();
    }
  });

  it('defaults registerAgentsJson to workspace, mounts external cwd agents.json for agy, and maps claude-code tools', async () => {
    const daemonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-daemon-ws-'));
    const externalProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-ext-proj-'));
    tempDirs.push(daemonRoot, externalProjectDir);

    const partnersRootDir = path.join(daemonRoot, 'partners');
    const skillDir = path.join(partnersRootDir, 'skill-auditor', 'skills', 'audit-check');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: audit-check\ndescription: Audit helper\n---\nCheck repo.\n');
    fs.writeFileSync(path.join(partnersRootDir, 'skill-auditor', 'SOUL.md'), 'You are Skill Auditor.\n');
    fs.writeFileSync(
      path.join(partnersRootDir, 'skill-auditor', 'manifest.json'),
      JSON.stringify({
        id: 'skill-auditor', name: 'Skill Auditor', description: 'Audits external workspaces',
        modelTier: 'flash', nativeTools: ['read_file', 'grep_search', 'find_by_name'],
        skills: ['audit-check'], mcpServers: [],
      }),
    );

    const rig = createControllableRig();
    const service = new MbotDaemonService({ workspaceRoot: daemonRoot, partnersRootDir, brokerMode: 'in-process', adapters: rig.adapters });
    const stream: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => stream.push(env));

    try {
      await service.reloadPartners();
      const daemonAgentsPath = path.join(daemonRoot, '.agents', 'agents.json');
      assert.equal(fs.existsSync(daemonAgentsPath), true);
      const daemonRegistry = JSON.parse(fs.readFileSync(daemonAgentsPath, 'utf8')) as { entries: Array<{ path: string }> };
      assert.ok(daemonRegistry.entries.some((e) => e.path === '.bridge/compiled-partners'));

      const conv = await service.createConversation({
        id: 'conv_ext_cwd', kind: 'dm', title: 'External Project', cwd: externalProjectDir,
        members: [{ partnerId: 'skill-auditor', role: 'specialist' }],
      });
      await service.postMessage({ conversationId: conv.id, content: 'Inspect external workspace' });
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'message_created' && e.payload.message.senderId === 'skill-auditor',
        'external cwd agy reply',
      );

      const extAgentsPath = path.join(externalProjectDir, '.agents', 'agents.json');
      assert.equal(fs.existsSync(extAgentsPath), true);
      const extRegistry = JSON.parse(fs.readFileSync(extAgentsPath, 'utf8')) as { entries: Array<{ path: string }> };
      assert.ok(extRegistry.entries.some((e) => e.path === '.bridge/compiled-partners'));

      const agyBin = findAgyBinary();
      if (agyBin) {
        const settingsJson = JSON.stringify({ trustedWorkspaces: [fs.realpathSync(externalProjectDir)] });
        const proc = spawnSync(agyBin, ['--settings', settingsJson, 'agents'], {
          cwd: externalProjectDir, encoding: 'utf8', timeout: 15_000,
        });
        assert.equal(proc.status, 0, `agy agents failed: ${proc.stderr}\n${proc.stdout}`);
        assert.match(`${proc.stdout}\n${proc.stderr}`, /skill-auditor/);
      }

      const updated = await service.setPartnerDefaultHarness('skill-auditor', 'claude-code');
      assert.equal(updated.defaultHarness, 'claude-code');
      assert.deepEqual(updated.allowedTools, ['Read', 'Grep', 'Glob', 'Skill']);
      assert.deepEqual(service.listPartners().find((p) => p.partnerId === 'skill-auditor')?.allowedTools, ['Read', 'Grep', 'Glob', 'Skill']);
      const claudeArtifact = await service.sessionPool.compilePartner('skill-auditor', 'claude-code', externalProjectDir);
      assert.ok(claudeArtifact.compiledPluginDir, 'Claude Code projects granted skills into compiledPluginDir');
      const compiledMarkdown = fs.readFileSync(claudeArtifact.compiledFilePath, 'utf8');
      assert.match(compiledMarkdown, /^mcpServers:\n  - "mbot-runtime"$/m);
      assert.equal(
        fs.existsSync(path.join(claudeArtifact.compiledPluginDir, 'skills')),
        true,
      );
      assert.deepEqual(claudeArtifact.snapshot.allowedNativeTools, ['Read', 'Grep', 'Glob', 'Skill']);
    } finally {
      unsub();
      await service.close();
    }
  });

  it('reconnects broker with bounded backoff and stops on exhausted retries', async () => {
    let activeClient: { ping: () => Promise<{ ok: true }> } | undefined = { ping: async () => { throw new Error('drop'); } };
    let reattachedTotal = 0;
    let exhaustedAttempts = 0;
    const watchdog = createBrokerReconnectWatchdog({
      getClient: () => activeClient as never,
      connect: async () => ({ ping: async () => ({ ok: true }) }) as never,
      reconcile: async () => 2,
      onReconnected: (next, count) => { activeClient = next as never; reattachedTotal += count; },
      maxConsecutiveFailures: 2,
    });
    assert.equal(await watchdog.checkOnce(), true);
    assert.equal(reattachedTotal, 2);
    assert.equal(watchdog.getState().reconnectCount, 1);

    activeClient = { ping: async () => { throw new Error('down'); } };
    const failing = createBrokerReconnectWatchdog({
      getClient: () => activeClient as never,
      connect: async () => { throw new Error('unreachable'); },
      maxConsecutiveFailures: 2,
      onExhausted: (_err, attempts) => { exhaustedAttempts = attempts; },
    });
    assert.equal(await failing.checkOnce(), false);
    assert.equal(await failing.checkOnce(), false);
    assert.equal(exhaustedAttempts, 2);
    assert.equal(failing.getState().running, false);
  });
});
