/**
 * Purpose: E2E integration tests for Phase 7 daemon wiring (Capabilities HTTP, Blackboard HTTP, /compact, NO_REPLY cursor, Lease rotation).
 * Context: Verifies Module A (MbotRuntimeMcpServer + SessionLeasePolicy) and Module B (CapabilityRegistry + GroupBlackboard + L0) in MbotDaemonService.
 * Exports/Usage: Executed by `node --test tests/phase7-wiring-e2e.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createPartnerCompiler } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DaemonSqliteStore,
  RuntimeMcpHost,
  createMbotDaemon,
  type DaemonStreamEnvelope,
} from '../src/index.ts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';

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

function setupWorkspace(): {
  workspaceRoot: string;
  partnersRootDir: string;
  claudeSkillsDir: string;
} {
  const root = makeTempDir('mbot-p7-e2e-');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(partnersRootDir, { recursive: true });

  const leadDir = path.join(partnersRootDir, 'lead-dev');
  fs.mkdirSync(leadDir, { recursive: true });
  fs.writeFileSync(
    path.join(leadDir, 'manifest.json'),
    JSON.stringify({
      id: 'lead-dev',
      name: 'Lead Dev',
      description: 'Lead orchestrator',
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      delegatesTo: ['quiet-bot'],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(leadDir, 'SOUL.md'), 'You are Lead Dev.\n');

  const quietDir = path.join(partnersRootDir, 'quiet-bot');
  fs.mkdirSync(quietDir, { recursive: true });
  fs.writeFileSync(
    path.join(quietDir, 'manifest.json'),
    JSON.stringify({
      id: 'quiet-bot',
      name: 'Quiet Bot',
      description: 'Silent reviewer',
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(quietDir, 'SOUL.md'), 'You are Quiet Bot.\n');

  const claudeSkillsDir = path.join(root, 'probe-claude-skills');
  const importedSkillDir = path.join(claudeSkillsDir, 'imported-skill');
  fs.mkdirSync(importedSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(importedSkillDir, 'SKILL.md'),
    '---\nname: Imported Skill\ndescription: From local probe\n---\nBody\n',
  );

  return { workspaceRoot: root, partnersRootDir, claudeSkillsDir };
}

interface RecordedSession {
  sessionId: string;
  partnerId: string;
  resumeExternalSessionId?: string;
  mcpNames: string[];
  prompts: string[];
}

function createFakeAdapters() {
  const sessions: RecordedSession[] = [];
  let seq = 0;

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const partnerId = request.artifact.partnerId;
      const recorded: RecordedSession = {
        sessionId,
        partnerId,
        resumeExternalSessionId: request.resumeExternalSessionId,
        mcpNames: request.artifact.snapshot.resolvedMcpServers.map((m) => m.name),
        prompts: [],
      };
      sessions.push(recorded);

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
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            const reply = partnerId === 'quiet-bot' ? 'NO_REPLY' : `ack:${partnerId}:${recorded.prompts.length}`;
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  });

  return {
    sessions,
    adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') },
  };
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

async function callCodemode(url: string, code: string): Promise<{ status: number; isError: boolean; data: unknown }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code } } }),
  });
  const rpc = (await res.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
  const text = rpc.result?.content?.[0]?.text ?? '';
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* raw text on error */ }
  return { status: res.status, isError: Boolean(rpc.result?.isError || rpc.error), data };
}

describe('Phase 7 Wiring E2E: Capabilities, Blackboard, /compact, NO_REPLY cursor, Lease rotation', () => {
  it('supports /api/capabilities/*, partner grants, and /api/conversations/:id/blackboard* over HTTP', async () => {
    const { workspaceRoot, partnersRootDir, claudeSkillsDir } = setupWorkspace();
    const rig = createFakeAdapters();
    const daemon = createMbotDaemon({
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: rig.adapters,
      capabilityProbePaths: {
        claudeSkillsDir,
        agentsSkillsDir: path.join(workspaceRoot, 'missing-agents'),
        almaSkillsDir: path.join(workspaceRoot, 'missing-alma'),
        almaMcpJsonPath: path.join(workspaceRoot, 'missing-alma.json'),
        claudeSettingsJsonPath: path.join(workspaceRoot, 'missing-claude.json'),
        ccSwitchDbPath: path.join(workspaceRoot, 'missing-cc.db'),
      },
      webUiDistDir: false,
    });

    try {
      const addr = await daemon.start();

      // 1. Capabilities CRUD + import-local
      const initial = await apiJson(addr.baseUrl, 'GET', '/api/capabilities');
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.json.data, { skills: [], botSkills: [], mcpServers: [] });

      const addSkill = await apiJson(addr.baseUrl, 'POST', '/api/capabilities/skills', {
        id: 'my-skill',
        content: '---\nname: My Skill\ndescription: Shared skill\n---\nInstructions\n',
      });
      assert.equal(addSkill.status, 201);

      const updSkill = await apiJson(addr.baseUrl, 'PUT', '/api/capabilities/skills/my-skill', {
        content: '---\nname: My Skill v2\ndescription: Updated shared skill\n---\nInstructions v2\n',
      });
      assert.equal(updSkill.status, 200);

      const addMcp = await apiJson(addr.baseUrl, 'POST', '/api/capabilities/mcp', {
        id: 'my-mcp',
        spec: { type: 'http', url: 'http://127.0.0.1:49999/mcp' },
        description: 'Local test MCP',
      });
      assert.equal(addMcp.status, 201);

      const scanRes = await apiJson(addr.baseUrl, 'POST', '/api/capabilities/import-local', { mode: 'scan' });
      assert.equal(scanRes.status, 200);
      const scanData = scanRes.json.data as { candidates: Array<{ id: string }> };
      assert.ok(scanData.candidates.some((c) => c.id === 'imported-skill'));

      const importRes = await apiJson(addr.baseUrl, 'POST', '/api/capabilities/import-local', {
        skillIds: ['imported-skill'],
      });
      assert.equal(importRes.status, 200);

      // Partner CRUD with skillGrants & delegatesTo + compiled shared pool
      const createdPartner = await apiJson(addr.baseUrl, 'POST', '/api/partners', {
        id: 'custom-helper',
        name: 'Custom Helper',
        description: 'Helper with grants',
        modelTier: 'flash',
        nativeTools: ['read_file'],
        soulMarkdown: 'You help.',
        skills: [],
        skillGrants: { 'shared:my-skill': { enabled: true, pinned: true } },
        delegatesTo: ['quiet-bot'],
      });
      assert.equal(createdPartner.status, 201, JSON.stringify(createdPartner.json));
      const detail = createdPartner.json.data as {
        manifest: { skillGrants?: Record<string, unknown>; delegatesTo?: string[] };
        mountedSkills: Array<{ name: string }>;
      };
      assert.deepEqual(detail.manifest.skillGrants, { 'shared:my-skill': { enabled: true, pinned: true } });
      assert.deepEqual(detail.manifest.delegatesTo, ['quiet-bot']);

      const delSkill = await apiJson(addr.baseUrl, 'DELETE', '/api/capabilities/skills/imported-skill');
      assert.equal(delSkill.status, 200);
      const delMcp = await apiJson(addr.baseUrl, 'DELETE', '/api/capabilities/mcp/my-mcp');
      assert.equal(delMcp.status, 200);

      // 2. Blackboard HTTP endpoints
      const convRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations', {
        id: 'conv_bb',
        kind: 'group',
        title: 'Blackboard Group',
        replyMode: 'mentioned',
        cwd: workspaceRoot,
        members: [
          { partnerId: 'lead-dev', role: 'lead' },
          { partnerId: 'quiet-bot', role: 'specialist' },
        ],
      });
      assert.equal(convRes.status, 201);

      const addDigest = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_bb/blackboard/digests', {
        scopeType: 'group',
        prefix: 'G',
        content: 'Use strict TypeScript',
      });
      assert.equal(addDigest.status, 201);
      const digests = addDigest.json.data as Array<{ keyId: string; status: string }>;
      const gKey = digests[0]!.keyId;

      const patchDigest = await apiJson(
        addr.baseUrl,
        'PATCH',
        `/api/conversations/conv_bb/blackboard/digests/${encodeURIComponent(gKey)}`,
        { op: 'SUPERSEDE', content: 'Use strict ESM TypeScript' },
      );
      assert.equal(patchDigest.status, 200);

      const bbSnap = await apiJson(addr.baseUrl, 'GET', '/api/conversations/conv_bb/blackboard');
      assert.equal(bbSnap.status, 200);

      const bbEntries = await apiJson(addr.baseUrl, 'GET', '/api/conversations/conv_bb/blackboard/entries?limit=10');
      assert.equal(bbEntries.status, 200);

      const bbCompact = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_bb/blackboard/compact', {
        force: true,
      });
      assert.equal(bbCompact.status, 200);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });

  it('handles /compact without forwarding, advances cursor on NO_REPLY, injects mbot-runtime, and rotates lease', async () => {
    const { workspaceRoot, partnersRootDir } = setupWorkspace();
    const rig = createFakeAdapters();
    const daemon = createMbotDaemon({
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: rig.adapters,
      webUiDistDir: false,
    });
    const stream: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => stream.push(env));

    try {
      const addr = await daemon.start();
      const conv = await daemon.service.createConversation({
        id: 'conv_lease',
        kind: 'group',
        title: 'Lease Room',
        replyMode: 'mentioned',
        cwd: workspaceRoot,
        members: [
          { partnerId: 'lead-dev', role: 'lead' },
          { partnerId: 'quiet-bot', role: 'specialist' },
        ],
      });

      // Turn 1: mention @lead-dev (delegatesTo quiet-bot -> both woken; quiet-bot replies NO_REPLY)
      await apiJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
        content: 'Please review @lead-dev the new module',
      });
      await waitForEvent(
        stream,
        (e) => e.payload.type === 'message_created' && e.payload.message.senderId === 'lead-dev',
        'lead-dev reply 1',
      );
      await waitForEvent(
        stream,
        (e) =>
          e.payload.type === 'partner_skipped' &&
          e.payload.partnerId === 'quiet-bot' &&
          e.payload.reason === 'no_reply_suppressed',
        'quiet-bot NO_REPLY suppressed',
      );

      // Verify mbot-runtime was injected into session
      const leadSess1 = rig.sessions.find((s) => s.partnerId === 'lead-dev');
      assert.ok(leadSess1);
      assert.ok(leadSess1.mcpNames.includes('mbot-runtime'));
      assert.ok(leadSess1.prompts[0]!.startsWith('Please review @lead-dev the new module'));
      assert.ok(leadSess1.prompts[0]!.includes('<group_blackboard mode="snapshot"'));

      // Verify NO_REPLY advanced quiet-bot's cursor in partner_group_cursors
      const quietCursor = daemon.service.blackboardStore.getCursor(conv.id, 'quiet-bot');
      assert.ok(quietCursor && quietCursor.lastSeenEntrySeq > 0, 'NO_REPLY turn must advance cursor');

      // Turn 2: hot-lease reuse (same sessionId, delta mode)
      await apiJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
        content: '@lead-dev ok',
      });
      await waitForEvent(
        stream,
        (e) =>
          e.payload.type === 'message_created' &&
          e.payload.message.senderId === 'lead-dev' &&
          e.payload.message.content.includes('ack:lead-dev:2'),
        'lead-dev reply 2 (hot lease reuse)',
      );
      assert.equal(rig.sessions.filter((s) => s.partnerId === 'lead-dev').length, 1);
      assert.ok(leadSess1.prompts[1]!.includes('<group_blackboard mode="delta"'));

      // Turn 3: /compact chat command -> does NOT forward to agy, bumps lease_epoch
      const promptCountBeforeCompact = leadSess1.prompts.length;
      const compactMsg = await apiJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
        content: '/compact',
      });
      assert.equal(compactMsg.status, 200);
      assert.deepEqual((compactMsg.json.data as { dispatches: unknown[] }).dispatches, []);
      assert.equal(leadSess1.prompts.length, promptCountBeforeCompact);
      const epochAfterCompact = daemon.service.blackboardStore.getGroupLeaseEpoch(conv.id);
      assert.ok(epochAfterCompact >= 1);

      // Turn 4: post-compact turn must rotate lease (new sessionId, no resumeExternalSessionId, handoff_carried mode)
      await apiJson(addr.baseUrl, 'POST', `/api/conversations/${conv.id}/messages`, {
        content: '@lead-dev continue after compact',
      });
      await waitForEvent(
        stream,
        (e) =>
          e.payload.type === 'message_created' &&
          e.payload.message.senderId === 'lead-dev' &&
          e.payload.message.content.includes('ack:lead-dev:1'),
        'lead-dev reply after lease rotation',
      );
      const leadSessions = rig.sessions.filter((s) => s.partnerId === 'lead-dev');
      assert.equal(leadSessions.length, 2);
      assert.equal(leadSessions[1]!.resumeExternalSessionId, undefined);
      assert.ok(leadSessions[1]!.prompts[0]!.includes(`<group_blackboard mode="handoff_carried" lease_epoch="${epochAfterCompact}"`));
      assert.ok(leadSessions[1]!.prompts[0]!.includes('<epoch_handoff '));
      assert.equal(leadSessions[1]!.prompts[0]!.includes('<group_blackboard mode="snapshot"'), false);
    } finally {
      unsub();
      await daemon.stop({ killSessions: true });
    }
  });

  it('routes concurrent RuntimeMcpHost sessions via /mcp/<token> and loads partner-private skills', async () => {
    const { workspaceRoot, partnersRootDir } = setupWorkspace();
    const mbotDir = path.join(workspaceRoot, '.mbot');
    const store = new DaemonSqliteStore(path.join(mbotDir, 'daemon.db'));
    const capabilityRegistry = new CapabilityRegistryService(mbotDir);
    const blackboardStore = new GroupBlackboardStore(store.db, { mbotDir });
    const host = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });

    const partnerADir = path.join(partnersRootDir, 'lead-dev');
    const partnerBDir = path.join(partnersRootDir, 'quiet-bot');
    for (const [dir, sid] of [[partnerADir, 'priv-a'], [partnerBDir, 'priv-b']] as const) {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...m, skills: [sid] }));
      fs.mkdirSync(path.join(dir, 'skills', sid), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills', sid, 'SKILL.md'), `---\nname: ${sid}\n---\nSecret ${sid}\n`);
    }

    blackboardStore.appendEntry({ conversationId: 'conv-a', actorId: 'lead-dev', summary: 'only-in-conv-a' });
    blackboardStore.appendEntry({ conversationId: 'conv-b', actorId: 'quiet-bot', summary: 'only-in-conv-b' });

    try {
      const compiler = createPartnerCompiler('agy');
      const artA = await compiler.compile({ partnerDir: partnerADir, workspaceRoot, sharedSkillsRootDir: capabilityRegistry.skillsDir });
      const artB = await compiler.compile({ partnerDir: partnerBDir, workspaceRoot, sharedSkillsRootDir: capabilityRegistry.skillsDir });

      const boundA = await host.bindSession({ partnerId: 'lead-dev', conversationId: 'conv-a', workspaceRoot, snapshot: artA.snapshot, partnerDir: partnerADir });
      const boundB = await host.bindSession({ partnerId: 'quiet-bot', conversationId: 'conv-b', workspaceRoot, snapshot: artB.snapshot, partnerDir: partnerBDir });

      assert.notEqual(boundA.token, boundB.token);
      assert.equal(boundA.binding.effectiveSpec.type, 'http');
      assert.equal(boundB.binding.effectiveSpec.type, 'http');
      if (boundA.binding.effectiveSpec.type !== 'http' || boundB.binding.effectiveSpec.type !== 'http') throw new Error('expected http');
      const urlA = boundA.binding.effectiveSpec.url;
      const urlB = boundB.binding.effectiveSpec.url;
      assert.ok(urlA.endsWith(`/mcp/${boundA.token}`) && urlB.endsWith(`/mcp/${boundB.token}`));

      const code = 'const page = await tools.board_page(); const skill = await tools.load_skill({ id: page.entries[0].authorId === "lead-dev" ? "priv-a" : "priv-b" }); return { summary: page.entries[0].summary, skill: skill.content };';
      const [resA, resB] = await Promise.all([callCodemode(urlA, code), callCodemode(urlB, code)]);
      assert.deepEqual(resA.data, { summary: 'only-in-conv-a', skill: '---\nname: priv-a\n---\nSecret priv-a\n' });
      assert.deepEqual(resB.data, { summary: 'only-in-conv-b', skill: '---\nname: priv-b\n---\nSecret priv-b\n' });

      assert.equal(await host.unbindSession(boundA.token), true);
      assert.equal((await callCodemode(urlA, 'return 1;')).status, 404);
      assert.equal((await callCodemode(urlB, 'return (await tools.board_page()).entries[0].summary;')).data, 'only-in-conv-b');
    } finally {
      await host.close();
      store.close();
    }
  });

  it('executes board_digests, board_digest_upsert, board_digest_patch, and board_compact via RuntimeMcpHost /mcp/<token>', async () => {
    const { workspaceRoot, partnersRootDir } = setupWorkspace();
    const mbotDir = path.join(workspaceRoot, '.mbot');
    const store = new DaemonSqliteStore(path.join(mbotDir, 'daemon.db'));
    const capabilityRegistry = new CapabilityRegistryService(mbotDir);
    const blackboardStore = new GroupBlackboardStore(store.db, { mbotDir });
    const host = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });

    try {
      const compiler = createPartnerCompiler('agy');
      const art = await compiler.compile({
        partnerDir: path.join(partnersRootDir, 'lead-dev'),
        workspaceRoot,
        sharedSkillsRootDir: capabilityRegistry.skillsDir,
      });
      const bound = await host.bindSession({
        partnerId: 'lead-dev',
        conversationId: 'conv-digest-mcp',
        workspaceRoot,
        snapshot: art.snapshot,
        partnerDir: path.join(partnersRootDir, 'lead-dev'),
      });
      if (bound.binding.effectiveSpec.type !== 'http') throw new Error('expected http');
      const url = bound.binding.effectiveSpec.url;

      blackboardStore.appendEntry({ conversationId: 'conv-digest-mcp', actorId: 'lead-dev', summary: 'seed-1' });
      blackboardStore.appendEntry({ conversationId: 'conv-digest-mcp', actorId: 'lead-dev', summary: 'seed-2' });

      const res = await callCodemode(
        url,
        `
          const g = await tools.board_digest_upsert({ prefix: 'G', content: 'Global rule' });
          const s = await tools.board_digest_upsert({ prefix: 'S', content: 'Initial state' });
          const u = await tools.board_digest_upsert({ prefix: 'U', content: 'User preference' });
          await tools.board_digest_patch({
            patches: [
              { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: s.digest.keyId, content: 'Updated state' },
              { op: 'REVOKE', scopeType: 'group', targetKeyId: u.digest.keyId },
            ],
          });
          const active = await tools.board_digests({ status: 'active' });
          const compact = await tools.board_compact({ force: true });
          return { g: g.digest.keyId, activeKeys: active.digests.map((d) => d.keyId), compact };
        `,
      );
      assert.equal(res.isError, false, JSON.stringify(res.data));
      const payload = res.data as {
        g: string;
        activeKeys: string[];
        compact: { compacted: boolean; foldedCount: number; newLeaseEpoch: number };
      };
      assert.equal(payload.g, 'G-1');
      assert.deepEqual(payload.activeKeys, ['G-1', 'S-2']);
      assert.equal(payload.compact.compacted, true);
      assert.equal(payload.compact.foldedCount, 2);
      assert.equal(payload.compact.newLeaseEpoch, 1);
      assert.equal(blackboardStore.getGroupLeaseEpoch('conv-digest-mcp'), 1);
    } finally {
      await host.close();
      store.close();
    }
  });
});
