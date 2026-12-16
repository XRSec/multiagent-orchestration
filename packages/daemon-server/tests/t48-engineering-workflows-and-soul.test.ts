/**
 * Purpose: Track T48 backend tests for engineering defaultWorkflow seeding, Lead SOUL.md rules, and GroupWakeCoalescer restart recovery.
 * Context: Verifies BundledGroupSeeder workflow lifecycle, D7/D11 Lead SOUL.md invariants, SQLite wake persistence, and MbotDaemonService hot-restart catch-up.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t48-engineering-workflows-and-soul.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter, HarnessId, HarnessSessionHandle, NormalizedTurnEvent, OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupWorkflowStore } from '../src/blackboard/group-workflow-store.ts';
import { CORE_DEV_DEFAULT_WORKFLOW, CORE_DEV_GROUP_ID } from '../src/orchestrator/bundled-group-workflow-helper.ts';
import {
  BundledGroupSeeder, DaemonSqliteStore, GroupWakeCoalescer, MbotDaemonService, buildBundledConversationId,
} from '../src/index.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../bundled-partners', import.meta.url));
const BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../bundled-groups', import.meta.url));
const ENGINEERING_GROUP_IDS = ['screen-remote', 'tunnelflow-dev', 'cem-dev'] as const;
const LEAD_SOUL_PATHS = [
  'packages/daemon-server/bundled-partners/lead-orchestrator/SOUL.md',
  '.mbot/partners/lead-orchestrator/SOUL.md',
] as const;

interface PartnerTurnSlot {
  readonly promptHistory: string[];
  finishCurrent(replyText?: string): void;
  hasActiveTurn(): boolean;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!;
    await Promise.resolve(task()).catch(() => {});
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function seedBundledPartnersIntoStore(store: DaemonSqliteStore): void {
  const now = new Date().toISOString();
  const entries = fs.readdirSync(BUNDLED_PARTNERS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(BUNDLED_PARTNERS_DIR, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      id: string;
      name: string;
      description?: string;
      defaultHarness?: HarnessId;
      modelTier?: 'inherit' | 'flash' | 'pro';
    };
    store.upsertPartner({
      partnerId: raw.id,
      name: raw.name,
      description: raw.description ?? raw.name,
      defaultHarness: raw.defaultHarness ?? 'agy',
      modelTier: raw.modelTier ?? 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: `epoch-${raw.id}`,
      updatedAt: now,
      guideOnly: false,
    });
  }
}

function createSeederHarness(): {
  root: string;
  stateDir: string;
  store: DaemonSqliteStore;
  workflowStore: GroupWorkflowStore;
  seeder: BundledGroupSeeder;
} {
  const root = createTempDir('mbot-t48-seeder-');
  const stateDir = path.join(root, '.mbot');
  const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
  cleanups.push(() => store.close());
  const workflowStore = new GroupWorkflowStore(store.db);
  seedBundledPartnersIntoStore(store);
  const seeder = new BundledGroupSeeder({
    store,
    stateDir,
    workspaceRoot: root,
    bundledGroupsDir: BUNDLED_GROUPS_DIR,
    workflowStore,
    reloadPartners: async () => store.listPartners(),
    listBundledPartners: async () => ({ items: [] }),
    restoreBundledPartners: async () => ({ restoredIds: [], skippedIds: [], bundledIds: [], partners: [] }),
    emitConversationUpserted: () => {},
  });
  return { root, stateDir, store, workflowStore, seeder };
}

function createWorkspace(partnerIds: readonly string[]): {
  root: string;
  stateDir: string;
  dbPath: string;
  partnersRootDir: string;
  workspaceDir: string;
} {
  const root = createTempDir('mbot-t48-wake-');
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const id of partnerIds) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ id, name: id, description: `Partner ${id}`, modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
  }
  return { root, stateDir, dbPath, partnersRootDir, workspaceDir };
}

function openMockHandle(
  harness: HarnessId,
  sessionId: string,
  request: OpenPartnerSessionRequest,
  slot: PartnerTurnSlot,
  holdAll: boolean,
): HarnessSessionHandle {
  const partnerId = request.artifact.partnerId;
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let seq = 0, turnIdx = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  let activeTurnId: string | undefined;
  const emit = (partial: Record<string, unknown>) => {
    const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(ev);
  };
  const finish = (replyText = 'done') => {
    if (!activeTurnId) return;
    const turnId = activeTurnId;
    emit({ kind: 'text_delta', turnId, delta: replyText });
    state = 'idle';
    activeTurnId = undefined;
    emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 32 } });
  };
  slot.finishCurrent = finish;
  slot.hasActiveTurn = () => state === 'running';
  return {
    sessionId, externalSessionId: `ext-${sessionId}`, partnerId, harness, snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId, partnerId, harness, cwd: request.cwd, state, ...(activeTurnId ? { activeTurnId } : {}),
      latestSeq: seq, runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
    }),
    async sendPrompt(input) {
      const turnId = input.turnId ?? `turn-${partnerId}-${++turnIdx}`;
      slot.promptHistory.push(input.text);
      state = 'running';
      activeTurnId = turnId;
      emit({ kind: 'turn_started', turnId, promptText: input.text });
      if (!holdAll) finish(`ACK:${turnIdx}`);
      return { turnId };
    },
    async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
    async updateSessionConfig() {},
    async respondPermission() {},
    async abort() { state = 'idle'; activeTurnId = undefined; },
    async close() { state = 'closed'; activeTurnId = undefined; listeners.clear(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

function createRig(holdAll: boolean) {
  const slots = new Map<string, PartnerTurnSlot>();
  let sessionSeq = 0;
  const getSlot = (partnerId: string): PartnerTurnSlot => {
    const existing = slots.get(partnerId);
    if (existing) return existing;
    const created: PartnerTurnSlot = {
      promptHistory: [],
      finishCurrent: () => { throw new Error(`No active turn for ${partnerId}`); },
      hasActiveTurn: () => false,
    };
    slots.set(partnerId, created);
    return created;
  };
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest) {
      const sessionId = request.daemonSessionId ?? `inproc-${harness}-${++sessionSeq}`;
      return openMockHandle(harness, sessionId, request, getSlot(request.artifact.partnerId), holdAll);
    },
  });
  return {
    adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } satisfies Partial<Record<HarnessId, HarnessAdapter>>,
    getSlot,
  };
}

function createInProcessDaemonService(
  ws: ReturnType<typeof createWorkspace>,
  adapters: Partial<Record<HarnessId, HarnessAdapter>>,
): MbotDaemonService {
  const service = new MbotDaemonService({
    dbPath: ws.dbPath,
    stateDir: ws.stateDir,
    partnersRootDir: ws.partnersRootDir,
    workspaceRoot: ws.workspaceDir,
    adapters,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    seedOptionalBundled: false,
  });
  cleanups.push(() => service.close({ killSessions: true }));
  return service;
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Track T48 (1): Engineering Bundled defaultWorkflow Seeding & Restore', () => {
  it('seeds dormant workflows for all 3 engineering groups and enforces screen-remote stage chain', async () => {
    const { workflowStore, seeder } = createSeederHarness();
    await seeder.seedMissingBundledGroups();

    for (const groupId of ENGINEERING_GROUP_IDS) {
      const convId = buildBundledConversationId(groupId);
      const snapshot = workflowStore.getWorkflowSnapshot(convId);
      assert.ok(snapshot.definition, `Expected dormant workflow definition for ${groupId}`);
      assert.equal(snapshot.definition.enabled, true);
      assert.equal(snapshot.activeRun, null, `Expected ZERO active runs for ${groupId}`);
      assert.equal(snapshot.recentRuns.length, 0);
    }

    const screenDef = workflowStore.getWorkflow(buildBundledConversationId('screen-remote'));
    assert.ok(screenDef);
    assert.deepEqual(screenDef.stages.map((s) => s.id), ['protocol', 'clients', 'review']);
    assert.deepEqual(screenDef.stages.map((s) => s.ownerPartnerId), ['sr-protocol', 'sr-desktop', 'lead-orchestrator']);

    const clientsIdx = screenDef.stages.findIndex((s) => s.id === 'clients');
    const reviewIdx = screenDef.stages.findIndex((s) => s.id === 'review');
    assert.ok(clientsIdx >= 0 && reviewIdx > clientsIdx, 'review stage must run strictly after clients');
    assert.match(screenDef.stages[reviewIdx]?.description ?? '', /verdict/i);
  });

  it('catches up missing workflows for active groups without resurrecting trashed or deleted groups', async () => {
    const { store, workflowStore, seeder } = createSeederHarness();
    await seeder.seedMissingBundledGroups();

    const cemConvId = buildBundledConversationId('cem-dev');
    const screenConvId = buildBundledConversationId('screen-remote');
    const tunnelConvId = buildBundledConversationId('tunnelflow-dev');

    workflowStore.deleteWorkflow(cemConvId);
    workflowStore.deleteWorkflow(screenConvId);
    store.updateConversation(screenConvId, { trashed: true });
    workflowStore.deleteWorkflow(tunnelConvId);
    store.deleteConversationCascade(tunnelConvId);

    const ledger = JSON.parse(fs.readFileSync(seeder.ledgerPath, 'utf8')) as { seeded: Record<string, unknown> };
    assert.ok(ledger.seeded['cem-dev']);
    assert.ok(ledger.seeded['screen-remote']);
    assert.ok(ledger.seeded['tunnelflow-dev']);

    await seeder.seedMissingBundledGroups();

    assert.ok(workflowStore.getWorkflow(cemConvId), 'Active seeded group must receive catch-up workflow');
    assert.equal(workflowStore.getWorkflowSnapshot(cemConvId).activeRun, null);
    assert.equal(store.getConversation(screenConvId)?.trashedAt !== null, true, 'Trashed group must stay trashed');
    assert.equal(workflowStore.getWorkflow(screenConvId), null, 'Trashed group must not receive workflow');
    assert.equal(store.getConversation(tunnelConvId), undefined, 'Deleted group must not be resurrected');
    assert.equal(workflowStore.getWorkflow(tunnelConvId), null);
  });

  it('restores customized or deleted default workflows via restoreBundledGroups({ overwriteExisting: true })', async () => {
    const { workflowStore, seeder } = createSeederHarness();
    await seeder.seedMissingBundledGroups();

    const screenConvId = buildBundledConversationId('screen-remote');
    const cemConvId = buildBundledConversationId('cem-dev');
    workflowStore.upsertWorkflow(screenConvId, {
      name: 'Custom Override',
      stages: [{ id: 'custom-only', label: 'Custom Only' }],
    });
    workflowStore.deleteWorkflow(cemConvId);

    const result = await seeder.restoreBundledGroups({
      groupIds: ['screen-remote', 'cem-dev'],
      overwriteExisting: true,
    });
    assert.deepEqual(result.restoredIds, ['screen-remote', 'cem-dev']);

    const restoredScreen = workflowStore.getWorkflowSnapshot(screenConvId);
    assert.equal(restoredScreen.definition?.name, 'Screen Remote Delivery');
    assert.deepEqual(restoredScreen.definition?.stages.map((s) => s.id), ['protocol', 'clients', 'review']);
    assert.equal(restoredScreen.activeRun, null);

    const restoredCem = workflowStore.getWorkflowSnapshot(cemConvId);
    assert.equal(restoredCem.definition?.name, 'Focused Dev & Verify');
    assert.deepEqual(restoredCem.definition?.stages.map((s) => s.id), ['plan', 'implement', 'verify']);
    assert.equal(restoredCem.activeRun, null);
  });

  it('seeds dormant 4-stage workflow for CORE_DEV_GROUP_ID only when present and non-trashed', async () => {
    const activeCtx = createSeederHarness();
    const now = new Date().toISOString();
    activeCtx.store.createConversation({
      id: CORE_DEV_GROUP_ID,
      kind: 'group',
      title: 'Core Dev',
      replyMode: 'mentioned',
      cwd: activeCtx.root,
      keepAlive: true,
      members: [
        { conversationId: CORE_DEV_GROUP_ID, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: CORE_DEV_GROUP_ID, partnerId: 'default', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await activeCtx.seeder.seedMissingBundledGroups();

    const activeSnap = activeCtx.workflowStore.getWorkflowSnapshot(CORE_DEV_GROUP_ID);
    assert.ok(activeSnap.definition);
    assert.equal(activeSnap.definition.name, CORE_DEV_DEFAULT_WORKFLOW.name);
    assert.deepEqual(activeSnap.definition.stages.map((s) => s.id), ['scout', 'implement', 'verify', 'wrapup']);
    assert.equal(activeSnap.activeRun, null);

    const trashedCtx = createSeederHarness();
    trashedCtx.store.createConversation({
      id: CORE_DEV_GROUP_ID,
      kind: 'group',
      title: 'Core Dev Trashed',
      replyMode: 'mentioned',
      cwd: trashedCtx.root,
      keepAlive: true,
      trashedAt: now,
      members: [
        { conversationId: CORE_DEV_GROUP_ID, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: CORE_DEV_GROUP_ID, partnerId: 'default', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now,
      updatedAt: now,
    });
    await trashedCtx.seeder.seedMissingBundledGroups();
    assert.equal(trashedCtx.workflowStore.getWorkflow(CORE_DEV_GROUP_ID), null);
  });
});

function extractOnDemandWorkflowSection(markdown: string, relPath: string): string {
  const heading = '## On-Demand Group Workflow Activation';
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `${relPath} missing section heading`);
  const afterHeading = markdown.slice(start + heading.length);
  const nextSectionIdx = afterHeading.search(/\n##\s+/);
  return nextSectionIdx === -1 ? markdown.slice(start) : markdown.slice(start, start + heading.length + nextSectionIdx);
}

describe('Track T48 (2): Lead Partner SOUL.md On-Demand Workflow Rules', () => {
  it('enforces ## On-Demand Group Workflow Activation, tool gates, D7, and D11 on Lead SOUL.md files', () => {
    for (const relPath of LEAD_SOUL_PATHS) {
      const absPath = path.join(REPO_ROOT, relPath);
      if (relPath.startsWith('.mbot/') && !fs.existsSync(absPath)) continue;
      assert.equal(fs.existsSync(absPath), true, `Missing Lead SOUL.md: ${relPath}`);
      const content = fs.readFileSync(absPath, 'utf8');
      const section = extractOnDemandWorkflowSection(content, relPath);
      assert.ok(section.includes('tools.workflow_activate'), `${relPath} missing tools.workflow_activate`);
      assert.ok(section.includes('tools.workflow_advance'), `${relPath} missing tools.workflow_advance`);
      assert.ok(section.includes('verdict: "passed"'), `${relPath} missing verdict: "passed"`);
      assert.equal(/\/Users\//.test(content), false, `D7 violation (/Users/) in ${relPath}`);
      assert.equal(/[\u4e00-\u9fff]/.test(section), false, `D11 violation (CJK characters) in ${relPath} workflow section`);
    }
  });
});

describe('Track T48 (3): GroupWakeCoalescer SQLite Persistence & Daemon Hot-Restart Recovery', () => {
  it('persists coalesced wakes across DatabaseSync close/reopen and clears row on consumePendingWake', () => {
    const dir = createTempDir('mbot-t48-coalescer-');
    const dbPath = path.join(dir, 'wakes.sqlite');

    const dbA = new DatabaseSync(dbPath);
    const coalescerA = new GroupWakeCoalescer({ db: dbA });
    coalescerA.recordPendingWake({
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'lead-orchestrator',
      userMessageId: 'msg-1',
      content: 'First wake ping',
      nowIso: '2026-12-08T07:00:00.000Z',
    });
    coalescerA.recordPendingWake({
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'lead-orchestrator',
      userMessageId: 'msg-2',
      content: 'Second wake ping with latest detail',
      nowIso: '2026-12-08T07:00:05.000Z',
    });
    dbA.close();

    const dbB = new DatabaseSync(dbPath);
    const coalescerB = new GroupWakeCoalescer({ db: dbB });
    const restored = coalescerB.getPendingWake('conv-1', null, 'lead-orchestrator');
    assert.ok(restored);
    assert.equal(restored.count, 2);
    assert.equal(restored.latestUserMessageId, 'msg-2');
    assert.equal(restored.latestContentPreview, 'Second wake ping with latest detail');
    assert.deepEqual(coalescerB.listAllPendingWakes(), [restored]);

    const consumed = coalescerB.consumePendingWake('conv-1', null, 'lead-orchestrator');
    assert.deepEqual(consumed, restored);
    assert.deepEqual(coalescerB.listAllPendingWakes(), []);
    dbB.close();

    const dbC = new DatabaseSync(dbPath);
    cleanups.push(() => dbC.close());
    const coalescerC = new GroupWakeCoalescer({ db: dbC });
    assert.equal(coalescerC.getPendingWake('conv-1', null, 'lead-orchestrator'), null);
    assert.deepEqual(coalescerC.listAllPendingWakes(), []);
  });

  it('recovers persisted group wakes across simulated MbotDaemonService hot-restart and drains wake table', async () => {
    const ws = createWorkspace(['alpha', 'beta']);

    const rig1 = createRig(true);
    const service1 = createInProcessDaemonService(ws, rig1.adapters);
    await service1.reloadPartners();
    const conv = await service1.createConversation({
      kind: 'group',
      title: 'Restart Wake Recovery Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await service1.postMessage({ conversationId: conv.id, content: '@alpha initial busy task', mentions: ['alpha'] });
    const slot1 = rig1.getSlot('alpha');
    await waitForCondition(() => slot1.promptHistory.length === 1 && slot1.hasActiveTurn(), 'alpha busy turn in instance 1');

    await service1.postMessage({ conversationId: conv.id, content: '@alpha missed update 1', mentions: ['alpha'] });
    await service1.postMessage({ conversationId: conv.id, content: '@alpha missed update 2', mentions: ['alpha'] });

    const persistedRow = service1.store.db
      .prepare('SELECT count, latest_content_preview FROM group_pending_wakes WHERE conversation_id = ? AND partner_id = ?')
      .get(conv.id, 'alpha') as { count?: number; latest_content_preview?: string } | undefined;
    assert.equal(persistedRow?.count, 2);
    assert.match(persistedRow?.latest_content_preview ?? '', /missed update 2/);
    await service1.close({ killSessions: true });

    const rig2 = createRig(false);
    const service2 = createInProcessDaemonService(ws, rig2.adapters);
    await service2.reloadPartners();
    await service2.reconcileBrokerSessions();

    const slot2 = rig2.getSlot('alpha');
    await waitForCondition(() => slot2.promptHistory.length === 1, 'alpha catch-up turn after restart');
    assert.equal(slot2.promptHistory.length, 1);
    assert.match(slot2.promptHistory[0] ?? '', /2 new group message\(s\)/);
    assert.match(slot2.promptHistory[0] ?? '', /missed update 2/);
    assert.match(slot2.promptHistory[0] ?? '', /<group_blackboard mode="delta"/);
    assert.deepEqual(service2.listGroupWakes(conv.id), []);
  });
});
