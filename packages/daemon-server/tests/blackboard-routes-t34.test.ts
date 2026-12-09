/**
 * Purpose: Integration tests for T34 Pillar 2 HTTP blackboard routes and mbot_read_blackboard MCP tool.
 * Context: Verifies GET /api/conversations/:id/blackboard query projection, GET/POST affairs routes, and mbot_read_blackboard fields/excludeFields/preset/cwd support.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/blackboard-routes-t34.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { projectBlackboardPayload } from '../src/blackboard/blackboard-projection.ts';
import type {
  AffairPatch,
  ConversationBlackboardSnapshot,
  ConversationRecord,
  DaemonServiceFacade,
  DaemonWorkflowBlackboardFacade,
  GroupAffairsSnapshot,
  ReadBlackboardFilteredInput,
} from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { executeMbotMcpTool, MBOT_MCP_TOOLS } from '../src/http/mbot-mcp-tools.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createTestFacade(withWorkflowFacade: boolean): {
  facade: DaemonServiceFacade;
  filteredCalls: ReadBlackboardFilteredInput[];
} {
  const cwdBeta = path.resolve('/tmp/mbot-t34-daemon-beta');
  const convs: ConversationRecord[] = [
    {
      id: 'conv_alpha_1001',
      kind: 'dm',
      title: 'Alpha DM',
      replyMode: 'mentioned',
      cwd: path.resolve('/tmp/mbot-t34-daemon-alpha'),
      keepAlive: false,
      members: [
        { conversationId: 'conv_alpha_1001', partnerId: 'default', role: 'lead', harness: 'agy', position: 0, lastSeenSeq: 0 },
      ],
      archivedAt: null,
      trashedAt: null,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
    {
      id: 'conv_beta_2002',
      kind: 'group',
      title: 'Beta Group',
      replyMode: 'mentioned',
      cwd: cwdBeta,
      keepAlive: false,
      members: [
        { conversationId: 'conv_beta_2002', partnerId: 'mtcode', role: 'lead', harness: 'agy', position: 0, lastSeenSeq: 0 },
      ],
      archivedAt: null,
      trashedAt: null,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
  ];

  let affairsState: GroupAffairsSnapshot = {
    done: [],
    awaitingVerify: [],
    inProgress: [
      {
        id: 'aff-1',
        conversationId: 'conv_beta_2002',
        affairKey: 'pillar-2',
        status: 'in_progress',
        title: 'Implement Pillar 2',
        outcome: null,
        owner: 'mtcode',
        assignee: 'mtcode',
        workflowRunId: 'run-1',
        stage: 'impl',
        dependsOn: [],
        fromEntries: ['E-1'],
        files: ['packages/daemon-server/src/http/blackboard-routes.ts'],
        revision: 1,
        verdict: 'pending',
        deliverables: [],
        evidence: [],
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      },
    ],
    todo: [],
    dropped: [],
  };

  const makeSnapshot = (convId: string): ConversationBlackboardSnapshot => ({
    conversationId: convId,
    leaseEpoch: 3,
    unarchivedCount: 2,
    digests: {
      global: [],
      workspace: [],
      group: [
        {
          id: 'dig-1',
          scopeType: 'group',
          conversationId: convId,
          keyId: 'S-1',
          content: `State for ${convId}`,
          status: 'active',
          supersededBy: null,
          updatedAt: '2026-12-07T00:00:00.000Z',
        },
      ],
    },
    entries: [
      {
        id: 'ent-1',
        conversationId: convId,
        entrySeq: 1,
        actorId: 'mtcode',
        summary: 'Initial turn',
        rawMessageId: 'msg-1',
        rawBytes: 120,
        touchedFiles: ['a.ts'],
        archived: false,
        createdAt: '2026-12-07T00:00:00.000Z',
        topic: 'setup',
        affairId: 'aff-1',
      },
      {
        id: 'ent-2',
        conversationId: convId,
        entrySeq: 2,
        actorId: 'default',
        summary: 'Latest turn',
        rawMessageId: 'msg-2',
        rawBytes: 140,
        touchedFiles: ['b.ts'],
        archived: false,
        createdAt: '2026-12-07T00:01:00.000Z',
        topic: 'routes',
        affairId: 'aff-1',
      },
    ],
    cursors: [],
    affairs: affairsState,
  });

  const filteredCalls: ReadBlackboardFilteredInput[] = [];

  const workflowBlackboard: DaemonWorkflowBlackboardFacade = {
    readBlackboardFiltered(input) {
      filteredCalls.push(input);
      const targetId = input.conversationId
        ? input.conversationId
        : convs.find((c) => c.cwd === path.resolve(input.cwd ?? ''))?.id ?? 'conv_alpha_1001';
      const snap = makeSnapshot(targetId);
      const limited = input.entryLimit ? { ...snap, entries: snap.entries.slice(-input.entryLimit) } : snap;
      return projectBlackboardPayload(limited as unknown as Record<string, unknown>, {
        fields: input.fields,
        excludeFields: input.excludeFields,
        preset: input.preset,
      });
    },
    getConversationAffairs() {
      return affairsState;
    },
    patchConversationAffairs(conversationId, patches: readonly AffairPatch[]) {
      const nextDone = [...affairsState.done];
      let nextInProgress = [...affairsState.inProgress];
      const nextTodo = [...affairsState.todo];
      for (const patch of patches) {
        if (patch.action === 'ADD') {
          nextTodo.push({
            id: `aff_${nextTodo.length + 10}`,
            conversationId,
            affairKey: patch.affairKey ?? `new-${nextTodo.length + 1}`,
            status: patch.status ?? 'todo',
            title: patch.title ?? 'New affair',
            outcome: patch.outcome ?? null,
            owner: patch.owner ?? null,
            assignee: patch.assignee ?? null,
            workflowRunId: null,
            stage: null,
            dependsOn: [],
            fromEntries: [],
            files: [],
            revision: 1,
            verdict: 'pending',
            deliverables: [],
            evidence: [],
            createdAt: '2026-12-07T00:02:00.000Z',
            updatedAt: '2026-12-07T00:02:00.000Z',
          });
        } else if (patch.action === 'DONE') {
          const hit = nextInProgress.find((a) => a.affairKey === patch.affairKey);
          if (hit) {
            nextInProgress = nextInProgress.filter((a) => a.affairKey !== patch.affairKey);
            nextDone.push({ ...hit, status: 'done', outcome: patch.outcome ?? null, revision: hit.revision + 1 });
          }
        }
      }
      affairsState = { done: nextDone, awaitingVerify: [], inProgress: nextInProgress, todo: nextTodo, dropped: [] };
      return { affairs: affairsState, applied: patches.length };
    },
    getConversationWorkflow() {
      return { definition: null, activeRun: null, recentRuns: [] };
    },
    upsertConversationWorkflow() {
      return { definition: null, activeRun: null, recentRuns: [] };
    },
    deleteConversationWorkflow() {
      return { definition: null, activeRun: null, recentRuns: [] };
    },
    activateConversationWorkflow() {
      throw new Error('unused');
    },
    advanceConversationWorkflow() {
      throw new Error('unused');
    },
    controlConversationWorkflowRun() {
      throw new Error('unused');
    },
  };

  const base: Record<string, unknown> = {
    ...(withWorkflowFacade ? { workflowBlackboard } : {}),
    listConversations: () => convs,
    getConversation: (id: string) => convs.find((c) => c.id === id),
    getConversationBlackboard: (id: string) => makeSnapshot(id),
    pageBlackboardEntries: ({ conversationId, limit = 20 }: { conversationId: string; limit?: number }) => {
      const snap = makeSnapshot(conversationId);
      const entries = snap.entries.slice(-limit);
      return { entries, nextCursor: null, total: snap.entries.length };
    },
    listSubscriptions: () => [],
    listActiveTurns: () => [],
  };

  const facade = new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (prop === 'workflowBlackboard' || prop === 'then') return undefined;
      return () => ({});
    },
  }) as unknown as DaemonServiceFacade;

  return { facade, filteredCalls };
}

describe('T34 Pillar 2 HTTP blackboard routes & mbot_read_blackboard MCP tool', () => {
  it('supports GET /blackboard projection params, GET /affairs, and POST /affairs/patch', async () => {
    const { facade, filteredCalls } = createTestFacade(true);
    const server = createDaemonHttpServer(facade, { webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    // 1. Backward-compatible full snapshot when no filter query params are passed
    const fullRes = await httpJson(addr.baseUrl, 'GET', '/api/conversations/conv_beta_2002/blackboard');
    assert.equal(fullRes.status, 200);
    const fullData = fullRes.json.data as Record<string, unknown>;
    assert.equal(fullData.conversationId, 'conv_beta_2002');
    assert.equal((fullData.entries as unknown[]).length, 2);
    assert.ok(fullData.affairs);

    // 2. Filtered snapshot via fields, excludeFields, entryLimit
    const filteredRes = await httpJson(
      addr.baseUrl,
      'GET',
      '/api/conversations/conv_beta_2002/blackboard?fields=conversationId,affairs.inProgress,entries.summary,entries.topic&excludeFields=entries.topic&entryLimit=1',
    );
    assert.equal(filteredRes.status, 200);
    assert.equal(filteredCalls.length, 1);
    assert.equal(filteredCalls[0]?.entryLimit, 1);
    const filteredData = filteredRes.json.data as Record<string, unknown>;
    assert.equal(filteredData.conversationId, 'conv_beta_2002');
    assert.equal(filteredData.digests, undefined);
    assert.deepEqual(filteredData.entries, [{ summary: 'Latest turn' }]);

    // 3. Preset filter & invalid preset rejection
    const presetRes = await httpJson(addr.baseUrl, 'GET', '/api/conversations/conv_beta_2002/blackboard?preset=affairs_only');
    assert.equal(presetRes.status, 200);
    const presetData = presetRes.json.data as Record<string, unknown>;
    assert.equal(presetData.entries, undefined);
    assert.ok(presetData.affairs);

    const badPreset = await httpJson(addr.baseUrl, 'GET', '/api/conversations/conv_beta_2002/blackboard?preset=invalid_one');
    assert.equal(badPreset.status, 400);

    // 4. GET /affairs & POST /affairs/patch
    const affairsGet = await httpJson(addr.baseUrl, 'GET', '/api/conversations/conv_beta_2002/blackboard/affairs');
    assert.equal(affairsGet.status, 200);
    const affairsBefore = (affairsGet.json.data as { affairs: GroupAffairsSnapshot }).affairs;
    assert.equal(affairsBefore.inProgress.length, 1);

    const patchRes = await httpJson(addr.baseUrl, 'POST', '/api/conversations/conv_beta_2002/blackboard/affairs/patch', {
      patches: [
        { action: 'DONE', affairKey: 'pillar-2', outcome: 'Shipped' },
        { action: 'ADD', affairKey: 'pillar-3', title: 'Workflow routes', status: 'todo' },
      ],
    });
    assert.equal(patchRes.status, 200);
    const patchData = patchRes.json.data as { conversationId: string; applied: number; affairs: GroupAffairsSnapshot };
    assert.equal(patchData.conversationId, 'conv_beta_2002');
    assert.equal(patchData.applied, 2);
    assert.equal(patchData.affairs.done[0]?.affairKey, 'pillar-2');
    assert.equal(patchData.affairs.todo[0]?.affairKey, 'pillar-3');

    const badPatch = await httpJson(addr.baseUrl, 'POST', '/api/conversations/conv_beta_2002/blackboard/affairs/patch', {
      patches: [],
    });
    assert.equal(badPatch.status, 400);
  });

  it('handles missing workflowBlackboard gracefully (fallback projection & 501 on affairs routes)', async () => {
    const { facade } = createTestFacade(false);
    const server = createDaemonHttpServer(facade, { webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const fallbackFiltered = await httpJson(
      addr.baseUrl,
      'GET',
      '/api/conversations/conv_beta_2002/blackboard?fields=conversationId,entries.summary&entryLimit=1',
    );
    assert.equal(fallbackFiltered.status, 200);
    const fallbackData = fallbackFiltered.json.data as Record<string, unknown>;
    assert.equal(fallbackData.conversationId, 'conv_beta_2002');
    assert.deepEqual(fallbackData.entries, [{ summary: 'Latest turn' }]);

    const missingAffairs = await httpJson(addr.baseUrl, 'GET', '/api/conversations/conv_beta_2002/blackboard/affairs');
    assert.equal(missingAffairs.status, 501);

    const missingPatch = await httpJson(addr.baseUrl, 'POST', '/api/conversations/conv_beta_2002/blackboard/affairs/patch', {
      patches: [{ action: 'ADD', affairKey: 'x', title: 'X' }],
    });
    assert.equal(missingPatch.status, 501);
  });

  it('extends mbot_read_blackboard MCP tool with fields, excludeFields, preset, and cwd lookup', async () => {
    const readToolDesc = MBOT_MCP_TOOLS.find((t) => t.name === 'mbot_read_blackboard');
    assert.ok(readToolDesc);
    assert.equal('required' in readToolDesc.inputSchema, false);

    const { facade, filteredCalls } = createTestFacade(true);
    const caller = { kind: 'mcp' as const, callerId: 'test-client' };

    // 1. Short prefix + fields + excludeFields
    const res1 = await executeMbotMcpTool(
      facade,
      'mbot_read_blackboard',
      {
        conversationId: 'conv_beta',
        fields: ['conversationId', 'affairs.inProgress', 'entries.summary'],
        excludeFields: ['entries'],
      },
      caller,
    );
    assert.equal(res1.errorMessage, undefined);
    assert.equal(filteredCalls[0]?.conversationId, 'conv_beta_2002');
    const data1 = res1.data as Record<string, unknown>;
    assert.equal(data1.conversationId, 'conv_beta_2002');
    assert.equal(data1.entries, undefined);
    assert.ok(data1.affairs);

    // 2. Lookup by cwd without conversationId + preset
    const res2 = await executeMbotMcpTool(
      facade,
      'mbot_read_blackboard',
      { cwd: path.resolve('/tmp/mbot-t34-daemon-beta'), preset: 'compact', limit: 1 },
      caller,
    );
    assert.equal(res2.errorMessage, undefined);
    const data2 = res2.data as Record<string, unknown>;
    assert.equal(data2.conversationId, 'conv_beta_2002');
    assert.equal((data2.entries as unknown[]).length, 1);

    // 3. Rejects call missing both conversationId and cwd
    const res3 = await executeMbotMcpTool(facade, 'mbot_read_blackboard', { preset: 'compact' }, caller);
    assert.match(res3.errorMessage ?? '', /requires either conversationId or cwd/i);

    // 4. Fallback projection when workflowBlackboard is absent
    const { facade: fallbackFacade } = createTestFacade(false);
    const res4 = await executeMbotMcpTool(
      fallbackFacade,
      'mbot_read_blackboard',
      { cwd: path.resolve('/tmp/mbot-t34-daemon-beta'), fields: ['conversationId', 'affairs.inProgress'] },
      caller,
    );
    assert.equal(res4.errorMessage, undefined);
    const data4 = res4.data as Record<string, unknown>;
    assert.equal(data4.conversationId, 'conv_beta_2002');
    assert.equal(data4.digests, undefined);
    assert.ok(data4.affairs);
  });
});
