/**
 * Purpose: End-to-end Track T34 tests for rich Beat 2 persistence, affairs, cross-conv board_read, mbot-control workflows, Lead workflow_*, SSE, and HTTP routes.
 * Context: Verifies daemon-server runtime wiring across workflow-blackboard-facade, BlackboardCoordinator, RuntimeMcpHost, MbotControlBridge, and DaemonHttpServer.
 * Exports/Usage: Executed via `node --test packages/daemon-server/test/t34-rich-blackboard-affairs-workflow.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http) and @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
} from '@multiagent/agent-bridge/contracts';
import {
  CompanionDistillerService,
  GroupAffairsStore,
  type CompanionSessionRunner,
} from '../src/blackboard/index.ts';
import type { DaemonStreamEnvelope } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import {
  BlackboardCoordinator,
  MbotDaemonService,
} from '../src/orchestrator/index.ts';
import { buildScoutReadonlyToolsApi } from '../src/orchestrator/scout-readonly-binding.ts';

const cleanups: Array<() => Promise<void> | void> = [];

after(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeAdapter(harness: HarnessId): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}-${Math.random().toString(16).slice(2, 8)}`;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      let seq = 0;
      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = {
          ...partial,
          seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const l of listeners) l(ev);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? 'turn-1';
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          emit({ kind: 'text_delta', turnId, delta: 'ok' });
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 64 } });
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

function writePartnerFixture(partnersRootDir: string, partnerId: string, extra: Record<string, unknown> = {}): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Test partner ${partnerId}`,
      modelTier: 'pro',
      defaultHarness: 'claude-code',
      mainAgent: true,
      subagent: true,
      inheritCustomizations: false,
      nativeTools: ['Read'],
      skillMode: 'allowlist',
      skills: [],
      mcpMode: 'allowlist',
      mcpServers: [],
      ...extra,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\n`, 'utf8');
}

function makeSnapshot(partnerId: string): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: `soul-${partnerId}`,
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: `epoch-${partnerId}`,
    createdAt: '2026-12-07T00:00:00.000Z',
  };
}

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

describe('T34 daemon-server rich blackboard, affairs, and workflow e2e', () => {
  it('persists multi-item Beat 2 entries, affairs, filtered cross-conv reads, workflow lifecycle, SSE, and HTTP routes', async () => {
    const root = mkTempDir('mbot-t34-e2e-');
    const workspaceRoot = path.join(root, 'ws-main');
    const groupWorkspace = path.join(root, 'ws-group');
    const dmWorkspace = path.join(root, 'ws-dm');
    const stateDir = path.join(root, 'state');
    const partnersRootDir = path.join(root, 'partners');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(groupWorkspace, { recursive: true });
    fs.mkdirSync(dmWorkspace, { recursive: true });
    writePartnerFixture(partnersRootDir, 'default');
    writePartnerFixture(partnersRootDir, 'worker-bot', { mbotControlEnabled: false });

    const service = new MbotDaemonService({
      dbPath: ':memory:',
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': createFakeAdapter('claude-code'), agy: createFakeAdapter('agy') },
      autoStartScheduler: false,
    });
    cleanups.push(() => service.close());

    const groupConv = await service.createConversation({
      kind: 'group',
      title: 'T34 Feature Group',
      cwd: groupWorkspace,
      members: [
        { partnerId: 'default', role: 'lead' },
        { partnerId: 'worker-bot', role: 'specialist' },
      ],
    });
    const dmConv = await service.createConversation({
      kind: 'dm',
      title: 'Default Control DM',
      cwd: dmWorkspace,
      members: [{ partnerId: 'default', role: 'lead' }],
    });

    // 1. Multi-item Beat 2 split into atomic entries + affairs + blackboard.json projection
    let distillStep = 0;
    const companionRunner: CompanionSessionRunner = {
      async runTurn() {
        distillStep += 1;
        if (distillStep === 1) {
          return {
            companionSessionId: 'comp-1',
            outputText: JSON.stringify({
              normalized: 'Refactor OAuth2 and add tests',
              corrections: ['use oauth2'],
              fact: 'User asked for OAuth2 refactor and unit tests.',
              inferred_intent: 'dual-task delivery',
              anchors: ['src/auth.ts'],
              brief: 'Dual task: OAuth2 refactor + tests.',
            }),
          };
        }
        return {
          companionSessionId: 'comp-1',
          outputText: JSON.stringify({
            fact: 'Completed OAuth2 refactor and added unit tests.',
            inferred_intent: 'delivery complete',
            items: [
              {
                topic: 'auth',
                fact: 'Refactored OAuth2 module',
                inferred_intent: 'oauth2',
                user_request: 'Refactor OAuth2',
                bot_summary: 'Updated OAuth2 token flow',
                deliverables: ['src/auth.ts'],
                affair_patch: { action: 'ADD', affairKey: 'A-1', title: 'Refactor OAuth2', status: 'in_progress' },
              },
              {
                topic: 'tests',
                fact: 'Added OAuth2 test suite',
                inferred_intent: 'testing',
                user_request: 'Add unit tests',
                bot_summary: 'Added 5 OAuth2 tests',
                deliverables: ['tests/auth.test.ts'],
                affair_patch: { action: 'ADD', affairKey: 'A-2', title: 'Add OAuth2 tests', status: 'todo' },
              },
            ],
            affair_patches: [
              { action: 'UPDATE', affairKey: 'A-1', owner: 'default', stage: 'verify' },
              { action: 'DONE', affairKey: 'A-2', outcome: '5/5 tests passing' },
              { action: 'ADD', affairKey: 'A-3', title: 'Legacy cleanup' },
              { action: 'DROP', affairKey: 'A-3', outcome: 'Obsolete' },
            ],
          }),
        };
      },
    };
    const distiller = new CompanionDistillerService({ runner: companionRunner });
    const affairsStore = new GroupAffairsStore(service.store.db);
    const beat2Coordinator = new BlackboardCoordinator({
      store: service.store,
      blackboardStore: service.blackboardStore,
      orchestration: service.sessionPool.orchestration,
      affairsStore,
      companionDistiller: distiller,
      appendChatMessage: (i) => service.coordinator.appendChatMessage(i),
    });

    await beat2Coordinator.runPreTurnPerception({
      conversation: groupConv,
      threadId: null,
      userText: 'Refactor OAuth2 and add unit tests',
      explicitMentions: ['default'],
      rawMessageId: 'msg-u1',
    });
    beat2Coordinator.recordTurnCompletion({
      conversationId: groupConv.id,
      partnerId: 'default',
      settled: null,
      replyText: 'Refactored OAuth2 and added 5 unit tests.',
      suppressedNoReply: false,
      usage: { inputTokens: 100, outputTokens: 80 },
    });
    await beat2Coordinator.awaitPendingRollovers(groupConv.id);

    const groupEntries = service.blackboardStore.listEntries(groupConv.id, { archived: false, order: 'asc' });
    const botEntries = groupEntries.filter((e) => e.actorId === 'default');
    assert.equal(botEntries.length, 2);
    assert.equal(botEntries[0]?.topic, 'auth');
    assert.equal(botEntries[0]?.affairId, 'A-1');
    assert.equal(botEntries[0]?.payload?.userRequest?.raw, 'Refactor OAuth2');
    assert.equal(botEntries[0]?.payload?.companionUnderstanding?.inferredIntent, 'oauth2');
    assert.equal(botEntries[0]?.payload?.botReply?.summary, 'Updated OAuth2 token flow');
    assert.equal(botEntries[1]?.topic, 'tests');
    assert.equal(botEntries[1]?.affairId, 'A-2');

    const affairsSnap = service.workflowBlackboard.getConversationAffairs(groupConv.id);
    assert.equal(affairsSnap.inProgress[0]?.affairKey, 'A-1');
    assert.equal(affairsSnap.inProgress[0]?.owner, 'default');
    assert.equal(affairsSnap.done[0]?.affairKey, 'A-2');
    assert.equal(affairsSnap.dropped?.[0]?.affairKey, 'A-3');

    const projectedJsonPath = path.join(stateDir, 'groups', groupConv.id, 'blackboard.json');
    const projectedJson = JSON.parse(fs.readFileSync(projectedJsonPath, 'utf8')) as Record<string, unknown>;
    assert.equal(projectedJson.conversationId, groupConv.id);
    assert.ok(Array.isArray(projectedJson.entries));
    assert.ok(projectedJson.affairs);

    // 2. Cross-conversation board_read & board_affairs_patch + scout readonly guard
    const dmDefaultBound = await service.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: dmConv.id,
      workspaceRoot: dmWorkspace,
      snapshot: makeSnapshot('default'),
    });
    const dmWorkerBound = await service.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'worker-bot',
      conversationId: dmConv.id,
      workspaceRoot: dmWorkspace,
      snapshot: makeSnapshot('worker-bot'),
      mbotControlEnabled: false,
    });

    const filteredByPrefix = await dmDefaultBound.tools.board_read!({
      conversationId: groupConv.id.slice(0, 12),
      fields: ['conversationId', 'affairs.inProgress', 'entries.summary', 'entries.topic', 'entries.affairId'],
      excludeFields: ['entries.topic'],
    });
    assert.equal(filteredByPrefix.conversationId, groupConv.id);
    assert.equal(filteredByPrefix.digests, undefined);
    assert.equal((filteredByPrefix.affairs as Record<string, unknown>)?.done, undefined);
    assert.equal(((filteredByPrefix.affairs as Record<string, unknown>)?.inProgress as unknown[]).length, 1);
    const projectedEntries = filteredByPrefix.entries as Array<Record<string, unknown>>;
    assert.ok(projectedEntries.length >= 2);
    assert.equal(projectedEntries[0]?.topic, undefined);
    assert.ok(projectedEntries[0]?.summary);

    const filteredByCwd = await dmDefaultBound.tools.board_read!({
      cwd: groupWorkspace,
      preset: 'affairs_only',
    });
    assert.equal(filteredByCwd.conversationId, groupConv.id);
    assert.equal(filteredByCwd.entries, undefined);
    assert.ok(filteredByCwd.affairs);

    await assert.rejects(
      () =>
        dmWorkerBound.tools.board_affairs_patch!({
          conversationId: groupConv.id,
          patches: [{ action: 'ADD', title: 'Unauthorized cross-conv patch' }],
        }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    const scoutTools = buildScoutReadonlyToolsApi({
      partnerId: 'lo-scout',
      workspaceRoot: groupWorkspace,
      conversationId: groupConv.id,
      blackboard: service.sessionPool.runtimeMcpHost.blackboard,
    });
    const scoutRead = await scoutTools.board_read!({ preset: 'compact' });
    assert.equal(scoutRead.conversationId, groupConv.id);
    await assert.rejects(
      () => scoutTools.board_affairs_patch!({ patches: [{ action: 'ADD', title: 'x' }] }),
      /\[SCOUT_READONLY_FORBIDDEN\]/,
    );
    await assert.rejects(() => scoutTools.workflow_activate({}), /\[SCOUT_READONLY_FORBIDDEN\]/);
    await assert.rejects(
      () => scoutTools.workflow_advance({ stageId: 'spec', status: 'completed' }),
      /\[SCOUT_READONLY_FORBIDDEN\]/,
    );
    await assert.rejects(() => scoutTools.workflow_control({ action: 'pause' }), /\[SCOUT_READONLY_FORBIDDEN\]/);

    // 3. mbot-control workflow CRUD, Lead workflow_*, affair sync, SSE workflow_updated, and HTTP routes
    const streamEvents: DaemonStreamEnvelope[] = [];
    const unsubscribe = service.subscribeStream((ev) => streamEvents.push(ev), { conversationId: groupConv.id });
    cleanups.push(unsubscribe);

    await assert.rejects(
      () =>
        dmWorkerBound.tools.mbot_upsert_workflow({
          conversationId: groupConv.id,
          workflow: { name: 'Blocked', stages: [{ id: 's1', label: 'S1' }] },
        }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    const upserted = await dmDefaultBound.tools.mbot_upsert_workflow({
      conversationId: groupConv.id,
      workflow: {
        id: 'wf-t34',
        name: 'T34 Pipeline',
        stages: [
          { id: 'spec', label: 'Spec', ownerPartnerId: 'default' },
          { id: 'impl', label: 'Implement', ownerPartnerId: 'default' },
          { id: 'verify', label: 'Verify', ownerPartnerId: 'default' },
        ],
      },
    });
    assert.equal((upserted.definition as Record<string, unknown>)?.id, 'wf-t34');
    const fetched = await dmDefaultBound.tools.mbot_get_workflow({ conversationId: groupConv.id });
    assert.equal((fetched.definition as Record<string, unknown>)?.name, 'T34 Pipeline');

    const groupLeadBound = await service.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: groupConv.id,
      workspaceRoot: groupWorkspace,
      snapshot: makeSnapshot('default'),
    });

    const activated = await groupLeadBound.tools.workflow_activate({
      affairId: 'A-1',
      initialNote: 'Freezing contracts',
    });
    const runId = String((activated.run as Record<string, unknown>).runId);
    assert.equal((activated.run as Record<string, unknown>).currentStageId, 'spec');
    assert.equal(service.workflowBlackboard.getConversationAffairs(groupConv.id).inProgress[0]?.stage, 'spec');
    assert.equal(service.workflowBlackboard.getConversationAffairs(groupConv.id).inProgress[0]?.workflowRunId, runId);

    await groupLeadBound.tools.workflow_advance({ runId, stageId: 'spec', status: 'completed', note: 'Spec frozen' });
    assert.equal(service.workflowBlackboard.getConversationAffairs(groupConv.id).inProgress[0]?.stage, 'impl');

    const httpServer = createDaemonHttpServer(service, { webUiDistDir: false });
    const addr = await httpServer.start();
    cleanups.push(() => httpServer.stop());

    const httpGetWf = await httpJson(addr.baseUrl, 'GET', `/api/conversations/${groupConv.id}/workflow`);
    assert.equal(httpGetWf.status, 200);
    const httpWfData = httpGetWf.json.data as Record<string, unknown>;
    assert.equal((httpWfData.activeRun as Record<string, unknown>)?.currentStageId, 'impl');

    const httpPause = await httpJson(
      addr.baseUrl,
      'POST',
      `/api/conversations/${groupConv.id}/workflow/runs/${runId}/control`,
      { action: 'pause' },
    );
    assert.equal(httpPause.status, 200);
    assert.equal(((httpPause.json.data as Record<string, unknown>).run as Record<string, unknown>)?.status, 'paused');

    const resumed = await groupLeadBound.tools.workflow_control({ runId, action: 'resume' });
    assert.equal((resumed.run as Record<string, unknown>)?.status, 'running');

    await groupLeadBound.tools.workflow_advance({ runId, stageId: 'impl', status: 'completed' });
    assert.equal(service.workflowBlackboard.getConversationAffairs(groupConv.id).inProgress[0]?.stage, 'verify');

    const completed = await groupLeadBound.tools.workflow_advance({ runId, stageId: 'verify', status: 'completed' });
    assert.equal((completed.run as Record<string, unknown>)?.status, 'completed');
    const finalAffairs = service.workflowBlackboard.getConversationAffairs(groupConv.id);
    assert.equal(finalAffairs.inProgress.length, 0);
    assert.ok(finalAffairs.done.some((a) => a.affairKey === 'A-1' && a.workflowRunId === runId));

    const workflowUpdatedEvents = streamEvents.filter(
      (ev) => (ev.payload as { type?: string }).type === 'workflow_updated',
    );
    assert.ok(workflowUpdatedEvents.length >= 6);

    const deletedWf = await dmDefaultBound.tools.mbot_delete_workflow({ conversationId: groupConv.id });
    assert.equal(deletedWf.deleted, true);
    assert.equal(deletedWf.definition, null);

    const finalProjected = JSON.parse(fs.readFileSync(projectedJsonPath, 'utf8')) as Record<string, unknown>;
    assert.ok(finalProjected.workflow);
    assert.equal((finalProjected.workflow as Record<string, unknown>).definition, null);
  });
});
