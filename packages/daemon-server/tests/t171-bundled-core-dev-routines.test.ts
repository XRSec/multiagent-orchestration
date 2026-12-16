/**
 * Purpose: Track T171 tests for bundled dormant 5-day core-dev routines, non-resurrection ledger, and legacy group coverage.
 * Context: Verifies mbot-core.json schema, deterministic collision-safe seeding across conv_bundled_mbot-core & CORE_DEV_GROUP_ID, and restore lifecycle.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t171-bundled-core-dev-routines.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BundledGroupSeeder,
  BundledGroupTemplateSchema,
  DaemonSqliteStore,
  MbotDaemonService,
  SEEDED_ROUTINES_LEDGER_FILE,
  buildBundledConversationId,
  type BundledRoutineSchedulerHook,
  type RoutineRecord,
  type SeededBundledRoutinesLedger,
} from '../src/index.ts';
import { CORE_DEV_GROUP_ID } from '../src/orchestrator/bundled-group-workflow-helper.ts';

const BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../bundled-partners', import.meta.url));
const BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../bundled-groups', import.meta.url));
const FIVE_DAYS_MS = 432_000_000;
const UPSTREAM_ROUTINE_ID = 'rtn_bundled_mbot_upstream_agy_acp_5d';
const RETRO_ROUTINE_ID = 'rtn_bundled_mbot_session_retro_5d';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!;
    await Promise.resolve(task()).catch(() => {});
  }
});

function createTempDir(prefix = 'mbot-t171-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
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

function createLegacyCoreDevGroup(store: DaemonSqliteStore, cwd: string): void {
  const now = new Date().toISOString();
  store.createConversation({
    id: CORE_DEV_GROUP_ID,
    kind: 'group',
    title: 'MBot 核心开发群 (Legacy)',
    replyMode: 'lead',
    cwd,
    keepAlive: true,
    members: [
      { conversationId: CORE_DEV_GROUP_ID, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: CORE_DEV_GROUP_ID, partnerId: 'lead-code', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: now,
    updatedAt: now,
  });
}

function createSchedulerSpy(store: DaemonSqliteStore) {
  const synced: RoutineRecord[] = [];
  let reloadCalls = 0;
  const hook: BundledRoutineSchedulerHook = {
    syncRoutine(routine) {
      synced.push(routine);
    },
    reload() {
      reloadCalls += 1;
    },
  };
  return { hook, synced, getReloadCalls: () => reloadCalls, store };
}

function createSeederHarness(options?: { withLegacyCoreDev?: boolean; skipBundledPartners?: boolean }) {
  const root = createTempDir('mbot-t171-seeder-');
  const stateDir = path.join(root, '.mbot');
  const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
  cleanups.push(() => store.close());

  if (!options?.skipBundledPartners) {
    seedBundledPartnersIntoStore(store);
  } else {
    store.upsertPartner({
      partnerId: 'lead-orchestrator',
      name: 'Lead Orchestrator',
      description: 'Lead',
      defaultHarness: 'agy',
      modelTier: 'pro',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'epoch-lead',
      updatedAt: new Date().toISOString(),
      guideOnly: false,
    });
  }
  if (options?.withLegacyCoreDev) {
    createLegacyCoreDevGroup(store, root);
  }

  const schedulerSpy = createSchedulerSpy(store);
  const seeder = new BundledGroupSeeder({
    store,
    stateDir,
    workspaceRoot: root,
    bundledGroupsDir: BUNDLED_GROUPS_DIR,
    scheduler: schedulerSpy.hook,
    reloadPartners: async () => store.listPartners(),
    listBundledPartners: async () => ({ items: [] }),
    restoreBundledPartners: async () => ({ restoredIds: [], skippedIds: [], bundledIds: [], partners: [] }),
    emitConversationUpserted: () => {},
  });
  return { root, stateDir, store, seeder, schedulerSpy };
}

function createStubAdapter(harness: HarnessId): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t171_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

describe('Track T171: Bundled dormant 5-day core-dev routines & non-resurrection ledger', () => {
  it('(a) validates mbot-core.json schema and both dormant 5-day routine definitions', () => {
    const rawText = fs.readFileSync(path.join(BUNDLED_GROUPS_DIR, 'mbot-core.json'), 'utf8');
    assert.equal(/\/Users\//.test(rawText), false, 'D7 violation (/Users/) in mbot-core.json');

    const tpl = BundledGroupTemplateSchema.parse(JSON.parse(rawText));
    assert.equal(tpl.id, 'mbot-core');
    assert.ok(tpl.legacyConversationIds?.includes(CORE_DEV_GROUP_ID));
    assert.equal(tpl.defaultRoutines?.length, 2);

    const byId = new Map((tpl.defaultRoutines ?? []).map((r) => [r.id, r]));
    const upstream = byId.get(UPSTREAM_ROUTINE_ID);
    const retro = byId.get(RETRO_ROUTINE_ID);
    assert.ok(upstream);
    assert.ok(retro);

    for (const r of [upstream, retro]) {
      assert.equal(r.enabled, false);
      assert.equal(r.scheduleKind, 'interval');
      assert.equal(r.intervalMs, FIVE_DAYS_MS);
      assert.equal(r.partnerId, 'lead-orchestrator');
      assert.equal(r.harness, 'agy');
      assert.equal(r.persistentSession, false);
      assert.equal(r.silentWhenIdle, true);
    }

    assert.equal(upstream.name, '上游 AGY/ACP 适配更新巡检（每 5 天）');
    assert.match(upstream.prompt, /extensions\/cindy/);
    assert.match(upstream.prompt, /extensions\/t3code/);
    assert.match(upstream.prompt, /extensions\/orca/);
    assert.match(upstream.prompt, /git fetch --no-tags/);
    assert.match(upstream.prompt, /NO_REPLY/);

    assert.equal(retro.name, '全量会话与工具失败复盘扫描（每 5 天）');
    assert.match(retro.prompt, /npm run retro -- --days 5/);
    assert.match(retro.prompt, /npm run retro:tools -- --days 5/);
    assert.match(retro.prompt, /\.mbot\/retrospectives\//);
  });

  it('(b) seeds dormant routines into conv_bundled_mbot-core and legacy CORE_DEV_GROUP_ID without PK collision', async () => {
    // Case 1: Only conv_bundled_mbot-core exists
    const bundledOnly = createSeederHarness();
    await bundledOnly.seeder.seedMissingBundledGroups();
    const bundledConvId = buildBundledConversationId('mbot-core');
    const bundledRoutines = bundledOnly.store.listRoutines().filter((r) => r.conversationId === bundledConvId);
    assert.equal(bundledRoutines.length, 2);
    assert.deepEqual(
      bundledRoutines.map((r) => r.id).sort(),
      [RETRO_ROUTINE_ID, UPSTREAM_ROUTINE_ID],
    );
    for (const r of bundledRoutines) {
      assert.equal(r.enabled, false);
      assert.equal(r.intervalMs, FIVE_DAYS_MS);
      assert.equal(r.partnerId, 'lead-orchestrator');
      assert.equal(r.harness, 'agy');
      assert.equal(r.nextRunAt, undefined);
    }
    assert.equal(bundledOnly.schedulerSpy.synced.length, 2);
    assert.equal(bundledOnly.schedulerSpy.getReloadCalls(), 1);

    // Case 2: Only legacy CORE_DEV_GROUP_ID exists (bundled group cannot be created because <2 partners)
    const legacyOnly = createSeederHarness({ withLegacyCoreDev: true, skipBundledPartners: true });
    await legacyOnly.seeder.seedMissingBundledGroups();
    const legacyOnlyRoutines = legacyOnly.store.listRoutines().filter((r) => r.conversationId === CORE_DEV_GROUP_ID);
    assert.equal(legacyOnlyRoutines.length, 2);
    assert.deepEqual(
      legacyOnlyRoutines.map((r) => r.id).sort(),
      [RETRO_ROUTINE_ID, UPSTREAM_ROUTINE_ID],
    );

    // Case 3: Both conv_bundled_mbot-core and legacy CORE_DEV_GROUP_ID exist in the same sqlite store
    const both = createSeederHarness({ withLegacyCoreDev: true });
    await both.seeder.seedMissingBundledGroups();
    const allRoutines = both.store.listRoutines();
    assert.equal(allRoutines.length, 4);
    const primaryRows = allRoutines.filter((r) => r.conversationId === bundledConvId);
    const legacyRows = allRoutines.filter((r) => r.conversationId === CORE_DEV_GROUP_ID);
    assert.equal(primaryRows.length, 2);
    assert.equal(legacyRows.length, 2);
    assert.deepEqual(primaryRows.map((r) => r.id).sort(), [RETRO_ROUTINE_ID, UPSTREAM_ROUTINE_ID]);
    assert.deepEqual(
      legacyRows.map((r) => r.id).sort(),
      [`${RETRO_ROUTINE_ID}__${CORE_DEV_GROUP_ID}`, `${UPSTREAM_ROUTINE_ID}__${CORE_DEV_GROUP_ID}`],
    );
    assert.equal(both.schedulerSpy.synced.length, 4);
  });

  it('(c) is idempotent across repeated seedMissingBundledGroups() restarts', async () => {
    const { store, seeder, schedulerSpy } = createSeederHarness({ withLegacyCoreDev: true });
    await seeder.seedMissingBundledGroups();
    const firstSnapshot = store.listRoutines();
    assert.equal(firstSnapshot.length, 4);
    assert.equal(schedulerSpy.getReloadCalls(), 1);

    await seeder.seedMissingBundledGroups();
    await seeder.seedMissingBundledGroups();
    const afterRestarts = store.listRoutines();
    assert.equal(afterRestarts.length, 4);
    assert.deepEqual(afterRestarts, firstSnapshot);
    assert.equal(schedulerSpy.getReloadCalls(), 1);
  });

  it('(d) preserves user edits (enabling/renaming/changing prompt) across restarts and default restore', async () => {
    const { store, seeder } = createSeederHarness({ withLegacyCoreDev: true });
    await seeder.seedMissingBundledGroups();

    store.updateRoutine(UPSTREAM_ROUTINE_ID, {
      enabled: true,
      name: 'Custom Upstream Check',
      prompt: 'Custom prompt',
      intervalMs: 86_400_000,
    });
    const legacyRetroId = `${RETRO_ROUTINE_ID}__${CORE_DEV_GROUP_ID}`;
    store.updateRoutine(legacyRetroId, { enabled: true, name: 'Legacy Custom Retro' });

    await seeder.seedMissingBundledGroups();
    await seeder.restoreBundledGroups({ groupIds: ['mbot-core'] });

    const editedPrimary = store.getRoutine(UPSTREAM_ROUTINE_ID)!;
    assert.equal(editedPrimary.enabled, true);
    assert.equal(editedPrimary.name, 'Custom Upstream Check');
    assert.equal(editedPrimary.prompt, 'Custom prompt');
    assert.equal(editedPrimary.intervalMs, 86_400_000);

    const editedLegacy = store.getRoutine(legacyRetroId)!;
    assert.equal(editedLegacy.enabled, true);
    assert.equal(editedLegacy.name, 'Legacy Custom Retro');
  });

  it('(e) never resurrects user-deleted routines via seeded-bundled-routines.json ledger', async () => {
    const { stateDir, store, seeder } = createSeederHarness({ withLegacyCoreDev: true });
    await seeder.seedMissingBundledGroups();

    const ledgerPath = path.join(stateDir, SEEDED_ROUTINES_LEDGER_FILE);
    assert.equal(fs.existsSync(ledgerPath), true);
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as SeededBundledRoutinesLedger;
    assert.equal(ledger.version, 1);
    assert.equal(Object.keys(ledger.seeded).length, 4);

    assert.equal(store.deleteRoutine(RETRO_ROUTINE_ID), true);
    const legacyUpstreamId = `${UPSTREAM_ROUTINE_ID}__${CORE_DEV_GROUP_ID}`;
    assert.equal(store.deleteRoutine(legacyUpstreamId), true);

    await seeder.seedMissingBundledGroups();
    await seeder.restoreBundledGroups({ groupIds: ['mbot-core'] });

    assert.equal(store.getRoutine(RETRO_ROUTINE_ID), undefined, 'Deleted primary routine must not be resurrected');
    assert.equal(store.getRoutine(legacyUpstreamId), undefined, 'Deleted legacy routine must not be resurrected');
    assert.equal(store.listRoutines().length, 2);
  });

  it('(f) explicitly restores edited and deleted bundled routines on restoreBundledGroups({ overwriteExisting: true })', async () => {
    const { store, seeder, schedulerSpy } = createSeederHarness({ withLegacyCoreDev: true });
    await seeder.seedMissingBundledGroups();

    store.updateRoutine(UPSTREAM_ROUTINE_ID, {
      enabled: true,
      name: 'Overridden Name',
      prompt: 'Overridden Prompt',
    });
    assert.equal(store.deleteRoutine(RETRO_ROUTINE_ID), true);
    const legacyRetroId = `${RETRO_ROUTINE_ID}__${CORE_DEV_GROUP_ID}`;
    assert.equal(store.deleteRoutine(legacyRetroId), true);

    const res = await seeder.restoreBundledGroups({
      groupIds: ['mbot-core'],
      overwriteExisting: true,
    });
    assert.deepEqual(res.restoredIds, ['mbot-core']);

    const restoredUpstream = store.getRoutine(UPSTREAM_ROUTINE_ID)!;
    assert.ok(restoredUpstream);
    assert.equal(restoredUpstream.enabled, false);
    assert.equal(restoredUpstream.name, '上游 AGY/ACP 适配更新巡检（每 5 天）');
    assert.match(restoredUpstream.prompt, /extensions\/cindy/);

    const restoredRetro = store.getRoutine(RETRO_ROUTINE_ID)!;
    assert.ok(restoredRetro);
    assert.equal(restoredRetro.enabled, false);
    assert.equal(restoredRetro.name, '全量会话与工具失败复盘扫描（每 5 天）');

    const restoredLegacyRetro = store.getRoutine(legacyRetroId)!;
    assert.ok(restoredLegacyRetro);
    assert.equal(restoredLegacyRetro.enabled, false);
    assert.equal(store.listRoutines().length, 4);
    assert.ok(schedulerSpy.getReloadCalls() >= 2);
  });

  it('(g) wires bundled routine seeding through MbotDaemonService.seedBundledGroups()', async () => {
    const root = createTempDir('mbot-t171-daemon-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    fs.mkdirSync(partnersRootDir, { recursive: true });

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    await service.seedBundledGroups();

    const routines = service.listRoutines();
    assert.equal(routines.length, 2);
    assert.deepEqual(routines.map((r) => r.id).sort(), [RETRO_ROUTINE_ID, UPSTREAM_ROUTINE_ID]);
    assert.equal(routines.every((r) => r.enabled === false), true);

    const enabled = service.updateRoutine(UPSTREAM_ROUTINE_ID, { enabled: true, name: 'Enabled By Operator' });
    assert.equal(enabled.enabled, true);
    assert.ok(enabled.nextRunAt);

    await service.restoreBundledGroups({ groupIds: ['mbot-core'], overwriteExisting: true });
    const restored = service.listRoutines().find((r) => r.id === UPSTREAM_ROUTINE_ID)!;
    assert.equal(restored.enabled, false);
    assert.equal(restored.name, '上游 AGY/ACP 适配更新巡检（每 5 天）');
    assert.equal(restored.nextRunAt, undefined);
  });
});
