/**
 * Purpose: Unit & HTTP tests for Track T22 Pillar A: workspace-partitioned Blackboard digests with automatic cwd isolation.
 * Context: Verifies GroupBlackboardStore, board-tools.ts, perception-distiller, companion-distiller-prompts, side-question-service, and blackboard-routes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/workspace-blackboard-partition.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:sqlite, and @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { InMemoryBlackboardReader, createCodemodeBoardTools } from '@multiagent/agent-bridge';
import {
  GroupBlackboardStore,
  assembleBlackboardOutboundPrompt,
  distillPreTurnIntent,
  normalizeWorkspaceRoot,
} from '../src/blackboard/index.ts';
import { SideQuestionService } from '../src/blackboard/side-question-service.ts';
import {
  COMPANION_SYSTEM_PROMPT,
  buildBeat2Prompt,
  parseDigestPatches,
} from '../src/blackboard/companion-distiller-prompts.ts';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { collectActiveGroupDigestHints } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { buildConversationHandoffPacket } from '../src/orchestrator/conversation-history-handoff.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createTempStore(prefix: string): { dir: string; store: DaemonSqliteStore; bb: GroupBlackboardStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
  const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(dir, '.mbot') });
  cleanups.push(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, bb };
}

function seedConversation(store: DaemonSqliteStore, id: string, cwd: string): void {
  const now = '2026-12-06T00:00:00.000Z';
  if (!store.getPartner('lead')) {
    store.upsertPartner({
      partnerId: 'lead',
      name: 'Lead',
      description: 'Lead partner',
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha_lead',
      updatedAt: now,
    });
  }
  store.createConversation({
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'all',
    cwd,
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'lead', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
}

describe('T22 Pillar A: Workspace-Partitioned Blackboard', () => {
  it('stores independent W-* rows per normalized cwd and strictly isolates /repo-A from /repo-B', () => {
    const { store, bb } = createTempStore('mbot-t22-ws-');
    const repoA = path.resolve('/tmp/mbot-t22-repo-A');
    const repoB = path.resolve('/tmp/mbot-t22-repo-B');
    seedConversation(store, 'conv-a1', `${repoA}/sub/..`);
    seedConversation(store, 'conv-a2', repoA);
    seedConversation(store, 'conv-b1', `${repoB}/`);

    bb.applyDigestPatches('conv-a1', [
      { op: 'ADD', scopeType: 'global', keyId: 'G-1', content: 'Always respond concisely' },
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo A uses pnpm + strict ESM' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Conv A1 milestone' },
    ]);
    bb.applyDigestPatches('conv-b1', [
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo B uses Cargo workspace' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Conv B1 milestone' },
    ]);

    const digestsA1 = bb.listDigests({ conversationId: 'conv-a1', status: 'active' });
    assert.deepEqual(
      digestsA1.map((d) => [d.scopeType, d.keyId, d.workspaceRoot, d.conversationId, d.content]),
      [
        ['global', 'G-1', null, null, 'Always respond concisely'],
        ['group', 'S-1', null, 'conv-a1', 'Conv A1 milestone'],
        ['workspace', 'W-1', repoA, null, 'Repo A uses pnpm + strict ESM'],
      ],
    );

    // Another conversation in the same /repo-A sees G-1 and /repo-A's W-1, never conv-a1's S-1 or /repo-B's W-1.
    const digestsA2 = bb.listDigests({ conversationId: 'conv-a2', status: 'active' });
    assert.deepEqual(digestsA2.map((d) => [d.scopeType, d.keyId, d.content]), [
      ['global', 'G-1', 'Always respond concisely'],
      ['workspace', 'W-1', 'Repo A uses pnpm + strict ESM'],
    ]);

    const digestsB1 = bb.listDigests({ conversationId: 'conv-b1', status: 'active' });
    assert.deepEqual(digestsB1.map((d) => [d.scopeType, d.keyId, d.workspaceRoot, d.content]), [
      ['global', 'G-1', null, 'Always respond concisely'],
      ['group', 'S-1', null, 'Conv B1 milestone'],
      ['workspace', 'W-1', repoB, 'Repo B uses Cargo workspace'],
    ]);

    assert.equal(
      bb.listDigests({ conversationId: 'conv-a1', includeWorkspace: false, status: 'active' }).some((d) => d.scopeType === 'workspace'),
      false,
    );
    assert.equal(
      bb.listDigests({ conversationId: 'conv-a1', includeGlobal: false, status: 'active' }).some((d) => d.scopeType === 'global'),
      false,
    );
    assert.deepEqual(bb.listDigests({ conversationId: 'conv-unknown', scopeType: 'workspace' }), []);

    const searchA = bb.searchBlackboard('uses', { conversationId: 'conv-a1' });
    assert.deepEqual(searchA.digests.map((d) => d.content), ['Repo A uses pnpm + strict ESM']);
  });

  it('auto-assigns W-<n>, supports SUPERSEDE/REVOKE, and falls back to group when no cwd resolves', () => {
    const { store, bb } = createTempStore('mbot-t22-auto-');
    const repoA = path.resolve('/tmp/mbot-t22-auto-repo');
    seedConversation(store, 'conv-auto', repoA);

    const added = bb.applyDigestPatches('conv-auto', [
      { op: 'ADD', scopeType: 'workspace', content: 'Workspace rule 1' },
      { op: 'ADD', scopeType: 'workspace', content: 'Workspace rule 2' },
    ]);
    assert.deepEqual(added.map((d) => [d.scopeType, d.keyId, d.workspaceRoot]), [
      ['workspace', 'W-1', repoA],
      ['workspace', 'W-2', repoA],
    ]);

    const superseded = bb.applyDigestPatches('conv-auto', [
      { op: 'SUPERSEDE', targetKeyId: 'W-1', content: 'Workspace rule 1 v2' },
      { op: 'REVOKE', targetKeyId: 'W-2' },
    ]);
    assert.equal(superseded[0]?.keyId, 'W-3');
    assert.equal(superseded[0]?.scopeType, 'workspace');
    assert.equal(superseded[1]?.status, 'revoked');

    const active = bb.listDigests({ conversationId: 'conv-auto', scopeType: 'workspace', status: 'active' });
    assert.deepEqual(active.map((d) => [d.keyId, d.content]), [['W-3', 'Workspace rule 1 v2']]);

    // No conversation row / no cwd -> clean fallback to 'group' scope under conversationId.
    const fallback = bb.applyDigestPatches('conv-no-cwd', [
      { op: 'ADD', scopeType: 'workspace', content: 'Fallback rule' },
    ]);
    assert.equal(fallback[0]?.scopeType, 'group');
    assert.equal(fallback[0]?.conversationId, 'conv-no-cwd');
    assert.equal(fallback[0]?.workspaceRoot, null);
  });

  it('infers W-* -> workspace in board-tools InMemoryBlackboardReader and companion-distiller-prompts', async () => {
    const reader = new InMemoryBlackboardReader();
    reader.setConversationWorkspace('conv-a', '/tmp/ws-a');
    reader.setConversationWorkspace('conv-b', '/tmp/ws-b');
    const toolsA = createCodemodeBoardTools('conv-a', reader);
    const toolsB = createCodemodeBoardTools('conv-b', reader);

    const resA = await toolsA.board_digest_upsert({ keyId: 'W-1', content: 'WS A invariant' });
    assert.equal(resA.digest.scopeType, 'workspace');
    assert.equal(resA.digest.workspaceRoot, normalizeWorkspaceRoot('/tmp/ws-a'));

    const coercedA = await toolsA.board_digest_patch({
      patches: [{ op: 'ADD', scopeType: 'group', keyId: 'W-9', content: 'Coerced WS A law' }],
    });
    assert.equal(coercedA.digests[0]?.scopeType, 'workspace');
    assert.equal(coercedA.digests[0]?.workspaceRoot, normalizeWorkspaceRoot('/tmp/ws-a'));

    await toolsB.board_digest_upsert({ scopeType: 'workspace', content: 'WS B invariant' });
    const listA = await toolsA.board_digests();
    assert.deepEqual(listA.digests.map((d) => d.content), ['WS A invariant', 'Coerced WS A law']);

    assert.ok(COMPANION_SYSTEM_PROMPT.includes('scopeType: "workspace"'));
    const beat2 = buildBeat2Prompt({ actorId: 'lead', cwd: '/tmp/ws-a' }, 'Done.', []);
    assert.ok(beat2.includes('"workspace"'));
    assert.ok(beat2.includes('"W"'));

    const parsedPatches = parseDigestPatches([
      { op: 'ADD', scopeType: 'group', keyId: 'W-1', content: 'Repo law' },
      { op: 'ADD', scopeType: 'workspace', content: 'Tooling law' },
      { op: 'SUPERSEDE', targetKeyId: 'W-1', content: 'Repo law v2' },
      { op: 'ADD', scopeType: 'workspace', prefix: 'S', content: 'Session milestone' },
    ]);
    assert.equal(parsedPatches[0]?.scopeType, 'workspace');
    assert.equal(parsedPatches[1]?.scopeType, 'workspace');
    assert.equal((parsedPatches[1] as { prefix?: string }).prefix, 'W');
    assert.equal(parsedPatches[2]?.scopeType, 'workspace');
    assert.equal(parsedPatches[3]?.scopeType, 'group');
  });

  it('injects matching workspace digests into perception/snapshot/btw prompts and HTTP blackboard routes', async () => {
    const { store, bb } = createTempStore('mbot-t22-http-');
    const repoA = path.resolve('/tmp/mbot-t22-http-A');
    const repoB = path.resolve('/tmp/mbot-t22-http-B');
    seedConversation(store, 'conv-http-a', repoA);
    seedConversation(store, 'conv-http-b', repoB);

    bb.applyDigestPatches('conv-http-a', [
      { op: 'ADD', scopeType: 'global', keyId: 'G-1', content: 'Global concise rule' },
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo A strict check' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Group A status' },
    ]);
    bb.applyDigestPatches('conv-http-b', [
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo B secret check' },
    ]);

    let seenWorkspaceDigests: string[] = [];
    await distillPreTurnIntent({
      conversationId: 'conv-http-a',
      userText: 'Check workspace rules',
      store: bb,
      partners: [{ partnerId: 'lead', name: 'Lead', role: 'lead' }],
      distiller: (ctx) => {
        seenWorkspaceDigests = (ctx.workspaceDigests ?? []).map((d) => d.content);
        return { targetPartnerIds: ['lead'], immediatePatches: [], perceivedIntent: 'check' };
      },
    });
    assert.deepEqual(seenWorkspaceDigests, ['Repo A strict check']);

    const snapPrompt = assembleBlackboardOutboundPrompt({
      userText: 'Ping',
      conversationId: 'conv-http-a',
      partnerId: 'lead',
      store: bb,
      forceFresh: true,
    });
    assert.ok(snapPrompt.prompt.includes('- W-1: Repo A strict check'));
    assert.equal(snapPrompt.prompt.includes('Repo B secret check'), false);

    let btwPrompt = '';
    const sideService = new SideQuestionService({
      store,
      blackboardStore: bb,
      workspaceRoot: repoA,
      executeZeroToolPrompt: async (execIn: { prompt: string }) => {
        btwPrompt = execIn.prompt;
        return { answer: 'ok', model: 'mock' };
      },
    });
    await sideService.ask('conv-http-a', { question: 'Which repo rules apply?' });
    assert.ok(btwPrompt.includes('[W-1] Repo A strict check'));
    assert.equal(btwPrompt.includes('Repo B secret check'), false);

    const facade = new Proxy(
      {
        store,
        blackboardStore: bb,
        db: store.db,
        getHealth: () => ({ ok: true as const, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
        getConversationBlackboard: (conversationId: string) => ({
          conversationId,
          leaseEpoch: bb.getGroupLeaseEpoch(conversationId),
          unarchivedCount: 0,
          digests: {
            global: bb.listDigests({ scopeType: 'global', status: 'active' }),
            group: bb.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
          },
          entries: [],
          cursors: [],
        }),
        createBlackboardDigest: (input: { conversationId: string; scopeType: 'global' | 'workspace' | 'group'; prefix?: 'G' | 'W' | 'S' | 'U'; keyId?: string; workspaceRoot?: string; content: string }) =>
          bb.applyDigestPatches(input.conversationId, [{
            op: 'ADD',
            scopeType: input.scopeType,
            ...(input.prefix ? { prefix: input.prefix } : {}),
            ...(input.keyId ? { keyId: input.keyId } : {}),
            ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
            content: input.content,
          }]),
        patchBlackboardDigest: (input: { conversationId: string; keyId: string; op: 'SUPERSEDE' | 'REVOKE'; scopeType?: 'global' | 'workspace' | 'group'; newKeyId?: string; workspaceRoot?: string; content?: string }) =>
          bb.applyDigestPatches(input.conversationId, [
            input.op === 'REVOKE'
              ? { op: 'REVOKE', targetKeyId: input.keyId, ...(input.scopeType ? { scopeType: input.scopeType } : {}), ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}) }
              : { op: 'SUPERSEDE', targetKeyId: input.keyId, content: input.content ?? '', ...(input.scopeType ? { scopeType: input.scopeType } : {}), ...(input.newKeyId ? { newKeyId: input.newKeyId } : {}), ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}) },
          ]),
      },
      {
        get(target, prop) {
          return prop in target ? (target as Record<PropertyKey, unknown>)[prop] : () => ({});
        },
      },
    ) as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(facade);
    const addr = await server.start();
    cleanups.push(() => server.stop());
    const headers = { 'Content-Type': 'application/json' };

    const getSnap = await fetch(`${addr.baseUrl}/api/conversations/conv-http-a/blackboard`, { headers });
    assert.equal(getSnap.status, 200);
    const snapJson = (await getSnap.json()) as { data: { digests: { workspace: Array<{ content: string }> } } };
    assert.deepEqual(snapJson.data.digests.workspace.map((d) => d.content), ['Repo A strict check']);

    const postWs = await fetch(`${addr.baseUrl}/api/conversations/conv-http-a/blackboard/digests`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scopeType: 'workspace', content: 'HTTP created workspace rule' }),
    });
    assert.equal(postWs.status, 201);
    const postJson = (await postWs.json()) as { data: Array<{ keyId: string; scopeType: string; workspaceRoot: string }> };
    assert.equal(postJson.data[0]?.scopeType, 'workspace');
    assert.equal(postJson.data[0]?.keyId, 'W-2');
    assert.equal(postJson.data[0]?.workspaceRoot, repoA);

    const getWs = await fetch(`${addr.baseUrl}/api/conversations/conv-http-a/blackboard/digests?scopeType=workspace`, { headers });
    assert.equal(getWs.status, 200);
    const wsJson = (await getWs.json()) as { data: Array<{ keyId: string; content: string }> };
    assert.deepEqual(wsJson.data.map((d) => d.keyId), ['W-1', 'W-2']);
  });

  it('wires workspace W-* digests through BlackboardCoordinator, handoff packets, and distiller hints', async () => {
    const { store, bb } = createTempStore('mbot-t22-coord-');
    const repoA = path.resolve('/tmp/mbot-t22-coord-A');
    const repoB = path.resolve('/tmp/mbot-t22-coord-B');
    const explicitRepoC = path.resolve('/tmp/mbot-t22-coord-C');
    seedConversation(store, 'conv-coord-a', repoA);
    seedConversation(store, 'conv-coord-b', repoB);

    bb.applyDigestPatches('conv-coord-a', [
      { op: 'ADD', scopeType: 'global', keyId: 'G-1', content: 'Global rule' },
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo A architecture invariant' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Conv A state' },
    ]);
    bb.applyDigestPatches('conv-coord-b', [
      { op: 'ADD', scopeType: 'workspace', keyId: 'W-1', content: 'Repo B secret invariant' },
    ]);

    const coord = new BlackboardCoordinator({
      store,
      blackboardStore: bb,
      orchestration: { getQueueStatus: () => ({ items: [] }), cancelQueuedMessage: () => false } as never,
      appendChatMessage: () => ({ message: {} as never, deduplicated: false }),
    });

    const snapA = coord.getConversationBlackboard('conv-coord-a');
    assert.deepEqual(snapA.digests.workspace?.map((d) => [d.keyId, d.content]), [['W-1', 'Repo A architecture invariant']]);
    assert.deepEqual(snapA.digests.global.map((d) => d.keyId), ['G-1']);
    assert.deepEqual(snapA.digests.group.map((d) => d.keyId), ['S-1']);

    const handoffPacket = buildConversationHandoffPacket(bb, 'conv-coord-a', 1);
    assert.ok(handoffPacket.l1VerbatimPins.includes('W-1: Repo A architecture invariant'));
    assert.equal(handoffPacket.l1VerbatimPins.some((p) => p.includes('Repo B secret invariant')), false);

    const rotated = await coord.rotateScopeEpochForHarnessSwitch({
      conversationId: 'conv-coord-a',
      partnerId: 'lead',
      previousHarness: 'claude-code',
      nextHarness: 'agy',
    });
    assert.ok(rotated.packet.l1VerbatimPins.includes('W-1: Repo A architecture invariant'));
    assert.equal(rotated.packet.l1VerbatimPins.some((p) => p.includes('Repo B secret invariant')), false);

    const hintsA = collectActiveGroupDigestHints(bb, 'conv-coord-a');
    assert.ok(hintsA.some((h) => h === 'W-1: Repo A architecture invariant'));
    assert.ok(hintsA.some((h) => h === 'S-1: Conv A state'));
    assert.equal(hintsA.some((h) => h.includes('Repo B secret invariant')), false);

    const createdWs = coord.createBlackboardDigest({
      conversationId: 'conv-coord-a',
      scopeType: 'workspace',
      workspaceRoot: `${explicitRepoC}/nested/..`,
      content: 'Explicit Repo C law',
    });
    assert.equal(createdWs[0]?.scopeType, 'workspace');
    assert.equal(createdWs[0]?.workspaceRoot, explicitRepoC);
    assert.equal(createdWs[0]?.keyId, 'W-1');

    const patchedWs = coord.patchBlackboardDigest({
      conversationId: 'conv-coord-a',
      keyId: 'W-1',
      op: 'SUPERSEDE',
      scopeType: 'workspace',
      workspaceRoot: explicitRepoC,
      content: 'Explicit Repo C law v2',
    });
    assert.equal(patchedWs[0]?.workspaceRoot, explicitRepoC);
    assert.equal(patchedWs[0]?.keyId, 'W-2');
    assert.equal(patchedWs[0]?.content, 'Explicit Repo C law v2');
    assert.deepEqual(
      bb.listDigests({ conversationId: 'conv-coord-a', scopeType: 'workspace', status: 'active' }).map((d) => d.content),
      ['Repo A architecture invariant'],
    );
  });
});
