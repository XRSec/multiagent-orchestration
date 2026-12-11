/**
 * Purpose: Integration tests for .mbot/runtime dual-engine projection, roster invalidation, and CRUD cleanup.
 * Context: Verifies PartnerRegistryManager and PartnerCrudService wiring with mock agy/claude-code adapters.
 * Exports/Usage: Executed via `node --test tests/runtime-projection-and-crud.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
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
import { createMbotDaemon } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RecordedSession {
  sessionId: string;
  externalSessionId: string;
  partnerId: string;
  harness: HarnessId;
  resumeExternalSessionId?: string;
  closed: boolean;
}

function writePartnerBundle(
  partnersRootDir: string,
  spec: { id: string; name: string; description: string; defaultHarness: HarnessId; soul: string; delegatesTo?: string[] },
): void {
  const dir = path.join(partnersRootDir, spec.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: spec.id,
      name: spec.name,
      description: spec.description,
      defaultHarness: spec.defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      ...(spec.delegatesTo ? { delegatesTo: spec.delegatesTo } : {}),
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `${spec.soul}\n`);
}

function buildMockHandle(
  request: OpenPartnerSessionRequest,
  harness: HarnessId,
  sessionId: string,
  recorded: RecordedSession,
): HarnessSessionHandle {
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let evSeq = 0;
  let turnSeq = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  const emit = (ev: Record<string, unknown>) => {
    const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(full);
  };
  return {
    sessionId,
    externalSessionId: recorded.externalSessionId,
    partnerId: recorded.partnerId,
    harness,
    snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId, partnerId: recorded.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
      runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
    }),
    async sendPrompt({ turnId, text }) {
      const tid = turnId ?? `turn_${++turnSeq}`;
      state = 'running';
      queueMicrotask(() => {
        if (state === 'closed') return;
        const ts = new Date().toISOString();
        emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: recorded.partnerId, timestamp: ts, promptText: text });
        emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: recorded.partnerId, timestamp: ts, delta: `ok:${recorded.partnerId}` });
        state = 'idle';
        emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: recorded.partnerId, timestamp: ts, stopReason: 'end_turn' });
      });
      return { turnId: tid };
    },
    async steer() { return { outcome: 'injected' }; },
    async respondPermission() {},
    async updateSessionConfig() {},
    async abort() { state = 'idle'; },
    async close() { state = 'closed'; recorded.closed = true; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

function createTestAdapters() {
  const sessions: RecordedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const recorded: RecordedSession = {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        resumeExternalSessionId: request.resumeExternalSessionId,
        closed: false,
      };
      sessions.push(recorded);
      return buildMockHandle(request, harness, sessionId, recorded);
    },
  });
  return { sessions, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

async function apiJson(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; data?: unknown; error?: { code: string; message: string } };
  return { status: res.status, json };
}

async function createSandboxDaemon() {
  const root = makeTempDir('mbot-runtime-proj-');
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  writePartnerBundle(partnersRootDir, {
    id: 'lead-claude', name: 'Lead Claude', description: 'Claude lead orchestrator',
    defaultHarness: 'claude-code', soul: 'You are Lead Claude.', delegatesTo: ['helper-bot'],
  });
  writePartnerBundle(partnersRootDir, {
    id: 'helper-bot', name: 'Helper Bot', description: 'Helper subagent',
    defaultHarness: 'claude-code', soul: 'Initial helper prompt.',
  });
  writePartnerBundle(partnersRootDir, {
    id: 'other-bot', name: 'Other Bot', description: 'Unlisted peer',
    defaultHarness: 'agy', soul: 'Other bot prompt.',
  });
  const rig = createTestAdapters();
  const daemon = createMbotDaemon({
    partnersRootDir, workspaceRoot: root, stateDir, brokerMode: 'in-process',
    adapters: rig.adapters, registerAgentsJson: 'none', webUiDistDir: false,
  });
  const addr = await daemon.start();
  return { root, stateDir, rig, daemon, baseUrl: addr.baseUrl };
}

describe('Dual-engine .mbot/runtime projection, roster invalidation, and CRUD cleanup', () => {
  it('writes .mbot/runtime agy agent and claude prompt + delegatesTo roster on compile', async () => {
    const { stateDir, daemon } = await createSandboxDaemon();
    try {
      await daemon.service.sessionPool.compilePartner('other-bot', 'agy');
      await daemon.service.sessionPool.compilePartner('lead-claude', 'claude-code');
      const agyFile = path.join(stateDir, 'runtime', 'agy', 'partners', 'other-bot', '.agents', 'agents', 'other-bot.md');
      const claudePrompt = path.join(stateDir, 'runtime', 'claude', 'prompts', 'lead-claude.md');
      const claudeRoster = path.join(stateDir, 'runtime', 'claude', 'rosters', 'lead-claude.json');
      assert.equal(fs.existsSync(agyFile), true);
      assert.equal(fs.existsSync(claudePrompt), true);
      assert.equal(fs.existsSync(claudeRoster), true);
      const roster = JSON.parse(fs.readFileSync(claudeRoster, 'utf8')) as Record<string, { prompt: string }>;
      assert.deepEqual(Object.keys(roster), ['helper-bot']);
      assert.match(roster['helper-bot'].prompt, /Initial helper prompt\./);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });

  it('invalidates idle sessions on SOUL update, opens fresh session on next turn, and refreshes peer rosters', async () => {
    const { root, stateDir, rig, daemon, baseUrl } = await createSandboxDaemon();
    try {
      const convRes = await apiJson(baseUrl, 'POST', '/api/conversations', {
        id: 'conv_soul_test', kind: 'dm', title: 'SOUL Update Test', replyMode: 'mentioned',
        cwd: root, members: [{ partnerId: 'lead-claude', role: 'lead' }],
      });
      assert.equal(convRes.status, 201);
      await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_soul_test', threadId: null, partnerId: 'lead-claude', harness: 'claude-code',
        cwd: root, promptText: 'First turn', deliveryMode: 'queue', provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      });
      const first = rig.sessions[0];
      assert.equal(first.resumeExternalSessionId, undefined);

      const leadUpdate = await apiJson(baseUrl, 'PUT', '/api/partners/lead-claude', {
        name: 'Lead Claude', description: 'Claude lead orchestrator', defaultHarness: 'claude-code',
        modelTier: 'flash', nativeTools: ['read_file'], soulMarkdown: 'Updated Lead Claude SOUL v2.',
      });
      assert.equal(leadUpdate.status, 200);
      assert.equal(first.closed, true);
      const claudePrompt = path.join(stateDir, 'runtime', 'claude', 'prompts', 'lead-claude.md');
      assert.match(fs.readFileSync(claudePrompt, 'utf8'), /Updated Lead Claude SOUL v2\./);

      const helperUpdate = await apiJson(baseUrl, 'PUT', '/api/partners/helper-bot', {
        name: 'Helper Bot', description: 'Helper subagent', defaultHarness: 'claude-code',
        modelTier: 'flash', nativeTools: ['read_file'], soulMarkdown: 'Updated helper prompt v2.',
      });
      assert.equal(helperUpdate.status, 200);
      const claudeRoster = path.join(stateDir, 'runtime', 'claude', 'rosters', 'lead-claude.json');
      const updatedRoster = JSON.parse(fs.readFileSync(claudeRoster, 'utf8')) as Record<string, { prompt: string }>;
      assert.match(updatedRoster['helper-bot'].prompt, /Updated helper prompt v2\./);

      await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_soul_test', threadId: null, partnerId: 'lead-claude', harness: 'claude-code',
        cwd: root, promptText: 'Second turn', deliveryMode: 'queue', provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      });
      assert.equal(rig.sessions.length, 2);
      assert.notEqual(rig.sessions[1].externalSessionId, first.externalSessionId);
      assert.equal(rig.sessions[1].resumeExternalSessionId, undefined);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });

  it('cleans up .mbot/runtime agy and claude files when deleting a partner', async () => {
    const { stateDir, daemon, baseUrl } = await createSandboxDaemon();
    try {
      await daemon.service.sessionPool.compilePartner('lead-claude', 'agy');
      await daemon.service.sessionPool.compilePartner('lead-claude', 'claude-code');
      const agyFile = path.join(stateDir, 'runtime', 'agy', 'partners', 'lead-claude', '.agents', 'agents', 'lead-claude.md');
      const claudePrompt = path.join(stateDir, 'runtime', 'claude', 'prompts', 'lead-claude.md');
      const claudeRoster = path.join(stateDir, 'runtime', 'claude', 'rosters', 'lead-claude.json');
      assert.equal(fs.existsSync(agyFile), true);
      assert.equal(fs.existsSync(claudePrompt), true);
      assert.equal(fs.existsSync(claudeRoster), true);

      const delRes = await apiJson(baseUrl, 'DELETE', '/api/partners/lead-claude');
      assert.equal(delRes.status, 200);
      assert.equal(fs.existsSync(agyFile), false);
      assert.equal(fs.existsSync(claudePrompt), false);
      assert.equal(fs.existsSync(claudeRoster), false);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });

  it('preserves delegatesTo: [] on update and closes idle dependent sessions when a peer updates', async () => {
    const { root, rig, daemon, baseUrl } = await createSandboxDaemon();
    try {
      await apiJson(baseUrl, 'POST', '/api/conversations', {
        id: 'conv_dep_test', kind: 'dm', title: 'Dependent Session Test', replyMode: 'mentioned',
        cwd: root, members: [{ partnerId: 'lead-claude', role: 'lead' }],
      });
      await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_dep_test', threadId: null, partnerId: 'lead-claude', harness: 'claude-code',
        cwd: root, promptText: 'Initial turn', deliveryMode: 'queue', provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      });
      assert.equal(rig.sessions[0].closed, false);

      const helperUpdate = await apiJson(baseUrl, 'PUT', '/api/partners/helper-bot', {
        name: 'Helper Bot', description: 'Helper subagent', defaultHarness: 'claude-code',
        modelTier: 'flash', nativeTools: ['read_file'], soulMarkdown: 'Helper v3.',
      });
      assert.equal(helperUpdate.status, 200);
      assert.equal(rig.sessions[0].closed, true);

      const clearDelegates = await apiJson(baseUrl, 'PUT', '/api/partners/lead-claude', {
        name: 'Lead Claude', description: 'Claude lead orchestrator', defaultHarness: 'claude-code',
        modelTier: 'flash', nativeTools: ['read_file'], soulMarkdown: 'You are Lead Claude.', delegatesTo: [],
      });
      assert.equal(clearDelegates.status, 200);
      const manifest = (clearDelegates.json.data as { manifest: { delegatesTo?: string[] } }).manifest;
      assert.deepEqual(manifest.delegatesTo, []);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });
});
