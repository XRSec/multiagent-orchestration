/**
 * Purpose: Unit & integration tests for dual default permission settings, default inheritance, and Model->Harness auto-routing.
 * Context: Verifies settings-store legacy migration, task/partner permission inheritance, resolveHarnessForModel, and cross-engine lease switching.
 * Exports/Usage: Executed via `node --test tests/permission-inheritance-and-model-routing.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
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
  SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  resolveHarnessForModel,
  WorkbenchSettingsStore,
  type CatalogModelEntry,
  type ConversationRecord,
  type PartnerDetailRecord,
  type WorkbenchSettings,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-routing-perm-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.331"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createTrackingRig(harness: 'agy' | 'claude-code') {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const configPatches: SessionRuntimeConfigPatch[] = [];
  const closedSessionIds: string[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `rt_${harness}_${++seqSeed}`;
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
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: `${harness}:ok` } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig(patch) { configPatches.push(patch); },
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; closedSessionIds.push(sessionId); listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests, configPatches, closedSessionIds };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('WorkbenchSettingsStore dual defaults & legacy migration', () => {
  it('migrates legacy settings.json permissionPolicy and persists dual default permission modes', () => {
    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const fresh = store.getSettings();
    assert.equal(fresh.defaultTaskPermissionMode, 'default');
    assert.equal(fresh.defaultPartnerPermissionMode, 'default');

    fs.writeFileSync(
      path.join(sb.stateDir, 'settings.json'),
      JSON.stringify({ permissionPolicy: 'auto-allow', defaultHarness: 'agy' }),
    );
    const migratedAllow = store.getSettings();
    assert.equal(migratedAllow.defaultTaskPermissionMode, 'bypass');
    assert.equal(migratedAllow.defaultPartnerPermissionMode, 'bypass');

    fs.writeFileSync(
      path.join(sb.stateDir, 'settings.json'),
      JSON.stringify({ permissionPolicy: 'ask', defaultTaskPermissionMode: 'accept-edits' }),
    );
    const partial = store.getSettings();
    assert.equal(partial.defaultTaskPermissionMode, 'accept-edits');
    assert.equal(partial.defaultPartnerPermissionMode, 'default');

    const updated = store.updateSettings({
      defaultTaskPermissionMode: 'bypass',
      defaultPartnerPermissionMode: 'accept-edits',
    });
    assert.equal(updated.defaultTaskPermissionMode, 'bypass');
    assert.equal(updated.defaultPartnerPermissionMode, 'accept-edits');

    const reloaded = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root }).getSettings();
    assert.equal(reloaded.defaultTaskPermissionMode, 'bypass');
    assert.equal(reloaded.defaultPartnerPermissionMode, 'accept-edits');
  });

  it('persists defaultStartupModel, defaultAuxModel, defaultCompanionModel, and defaultMemoryCurationModel (concrete IDs, route:<id>, partial preserve, and null reset)', async () => {
    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const initial = store.getSettings();
    assert.equal(initial.defaultStartupModel, null);
    assert.equal(initial.defaultAuxModel, null);
    assert.equal(initial.defaultCompanionModel, null);
    assert.equal(initial.defaultMemoryCurationModel, null);

    const withRoutes = store.updateSettings({
      defaultStartupModel: 'route:main-fast',
      defaultAuxModel: 'gemini-2.5-flash',
      defaultCompanionModel: 'route:companion-fast',
      defaultMemoryCurationModel: 'route:memory-curate',
    });
    assert.equal(withRoutes.defaultStartupModel, 'route:main-fast');
    assert.equal(withRoutes.defaultAuxModel, 'gemini-2.5-flash');
    assert.equal(withRoutes.defaultCompanionModel, 'route:companion-fast');
    assert.equal(withRoutes.defaultMemoryCurationModel, 'route:memory-curate');

    const preserved = store.updateSettings({ defaultHarness: 'claude-code' });
    assert.equal(preserved.defaultStartupModel, 'route:main-fast');
    assert.equal(preserved.defaultAuxModel, 'gemini-2.5-flash');
    assert.equal(preserved.defaultCompanionModel, 'route:companion-fast');
    assert.equal(preserved.defaultMemoryCurationModel, 'route:memory-curate');

    const cleared = store.updateSettings({
      defaultStartupModel: null,
      defaultAuxModel: null,
      defaultCompanionModel: null,
      defaultMemoryCurationModel: null,
    });
    assert.equal(cleared.defaultStartupModel, null);
    assert.equal(cleared.defaultAuxModel, null);
    assert.equal(cleared.defaultCompanionModel, null);
    assert.equal(cleared.defaultMemoryCurationModel, null);

    const rig = createTrackingRig('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    try {
      const addr = await daemon.start();
      const putRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultStartupModel: 'claude-sonnet-4-6',
          defaultAuxModel: 'route:aux-cheap',
          defaultCompanionModel: 'route:companion-cheap',
          defaultMemoryCurationModel: 'gemini-4-hydrogen',
        }),
      });
      assert.equal(putRes.status, 200);
      const putBody = ((await putRes.json()) as { ok: true; data: WorkbenchSettings }).data;
      assert.equal(putBody.defaultStartupModel, 'claude-sonnet-4-6');
      assert.equal(putBody.defaultAuxModel, 'route:aux-cheap');
      assert.equal(putBody.defaultCompanionModel, 'route:companion-cheap');
      assert.equal(putBody.defaultMemoryCurationModel, 'gemini-4-hydrogen');

      const getRes = await fetch(`${addr.baseUrl}/api/settings`);
      assert.equal(getRes.status, 200);
      const getBody = ((await getRes.json()) as { ok: true; data: WorkbenchSettings }).data;
      assert.equal(getBody.defaultStartupModel, 'claude-sonnet-4-6');
      assert.equal(getBody.defaultAuxModel, 'route:aux-cheap');
      assert.equal(getBody.defaultCompanionModel, 'route:companion-cheap');
      assert.equal(getBody.defaultMemoryCurationModel, 'gemini-4-hydrogen');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});

describe('resolveHarnessForModel pure routing', () => {
  const catalog: CatalogModelEntry[] = [
    {
      id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy',
      isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: false, available: true,
    },
    {
      id: 'glm-5', name: 'GLM-5 Relay', engine: 'claude-code',
      providerId: 'newapi-1', providerName: 'NewAPI', providerKind: 'new-api',
      isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: true, available: true,
    },
    {
      id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (AGY)', engine: 'agy',
      isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: false, available: true,
    },
    {
      id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (CC)', engine: 'claude-code',
      isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: true, available: true,
    },
  ];

  it('routes AGY-only, custom-provider, same-named, and unknown models accurately', () => {
    assert.equal(resolveHarnessForModel('gemini-4-neon', undefined, catalog, 'claude-code'), 'agy');
    assert.equal(resolveHarnessForModel('gemini-4-neon', 'claude-code', catalog, 'claude-code'), 'agy');
    assert.equal(resolveHarnessForModel('glm-5', undefined, catalog, 'agy'), 'claude-code');
    assert.equal(resolveHarnessForModel('glm-5', 'agy', catalog, 'agy'), 'claude-code');
    assert.equal(resolveHarnessForModel('claude-sonnet-4-6', 'agy', catalog, 'claude-code'), 'agy');
    assert.equal(resolveHarnessForModel('claude-sonnet-4-6', 'claude-code', catalog, 'agy'), 'claude-code');
    assert.equal(resolveHarnessForModel('claude-sonnet-4-6', undefined, catalog, 'agy'), 'agy');
    assert.equal(resolveHarnessForModel('unknown-model-xyz', undefined, catalog, 'claude-code'), 'claude-code');
    assert.equal(resolveHarnessForModel('unknown-model-xyz', 'agy', catalog, 'claude-code'), 'agy');
  });
});

describe('Default permission inheritance & cross-engine model routing E2E', () => {
  it('inherits defaultTaskPermissionMode and defaultPartnerPermissionMode without MBot hardcode override', async () => {
    const sb = createSandbox();
    const noPermDir = path.join(sb.partnersRootDir, 'no-perm-bot');
    fs.mkdirSync(noPermDir, { recursive: true });
    fs.writeFileSync(
      path.join(noPermDir, 'manifest.json'),
      JSON.stringify({ id: 'no-perm-bot', name: 'NoPerm', description: 'No override', modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(noPermDir, 'SOUL.md'), '# NoPerm\nReady.\n');

    const rigAgy = createTrackingRig('agy');
    const rigClaude = createTrackingRig('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      const putRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultTaskPermissionMode: 'bypass', defaultPartnerPermissionMode: 'accept-edits' }),
      });
      assert.equal(putRes.status, 200);
      const settings = ((await putRes.json()) as { data: WorkbenchSettings }).data;
      assert.equal(settings.defaultTaskPermissionMode, 'bypass');
      assert.equal(settings.defaultPartnerPermissionMode, 'accept-edits');

      // 1. New partner without defaultPermissionMode inherits defaultPartnerPermissionMode
      const createPartnerRes = await fetch(`${addr.baseUrl}/api/partners`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'planner', name: 'Planner', description: 'Plans work',
          modelTier: 'pro', nativeTools: ['read_file'], soulMarkdown: '# Planner\nPlan carefully.\n',
        }),
      });
      assert.equal(createPartnerRes.status, 201);
      const planner = ((await createPartnerRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(planner.manifest.defaultPermissionMode, 'accept-edits');
      const diskManifest = JSON.parse(fs.readFileSync(path.join(sb.partnersRootDir, 'planner', 'manifest.json'), 'utf8')) as { defaultPermissionMode?: string };
      assert.equal(diskManifest.defaultPermissionMode, 'accept-edits');

      // 2. Built-in MBot 'default' task inherits defaultTaskPermissionMode ('bypass')
      const mbotConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_mbot_inh', kind: 'dm', title: 'MBot Task', cwd: sb.root, agentMode: 'main-agent' }),
      });
      assert.equal(mbotConvRes.status, 201);
      const mbotConv = ((await mbotConvRes.json()) as { data: ConversationRecord }).data;
      assert.equal(mbotConv.permissionMode, 'bypass');
      await fetch(`${addr.baseUrl}/api/conversations/conv_mbot_inh/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'hi' }),
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(rigAgy.openRequests[0]?.permissionMode, 'bypass');

      // 3. Custom partner without defaultPermissionMode inherits defaultTaskPermissionMode ('bypass')
      const noPermConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_noperm', kind: 'dm', title: 'NoPerm Task', cwd: sb.root, members: [{ partnerId: 'no-perm-bot', role: 'lead' }] }),
      });
      assert.equal(noPermConvRes.status, 201);
      assert.equal(((await noPermConvRes.json()) as { data: ConversationRecord }).data.permissionMode, 'bypass');

      // 4. Custom partner WITH explicit defaultPermissionMode keeps its override ('accept-edits')
      const plannerConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_planner', kind: 'dm', title: 'Planner Task', cwd: sb.root, members: [{ partnerId: 'planner', role: 'lead' }] }),
      });
      assert.equal(plannerConvRes.status, 201);
      await fetch(`${addr.baseUrl}/api/conversations/conv_planner/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'plan it' }),
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(rigAgy.openRequests.at(-1)?.permissionMode, 'accept-edits');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('auto-routes models to AGY/Claude, normalizes default-claude/default-agy, and resets cross-engine session leases', async () => {
    const sb = createSandbox();
    const rigAgy = createTrackingRig('agy');
    const rigClaude = createTrackingRig('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
        probeAgyModelsFn: async () => ({
          agyModes: ['default', 'auto'],
          subscriptionTier: 'Pro',
          models: [{
            id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy',
            isOrchestrator: false, effortLevels: ['low', 'high'], defaultEffort: 'high', supportsUltracode: false, available: true,
          }],
        }),
      },
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'newapi-1', name: 'NewAPI Relay', providerKind: 'new-api', source: 'manual',
          baseUrl: 'https://relay.example.test', authToken: 'sk-relay-123',
          models: [{ id: 'glm-5', displayName: 'GLM-5', enabled: true, source: 'manual' }],
          activate: true,
        }),
      });
      await fetch(`${addr.baseUrl}/api/models/catalog?refresh=true`);

      // default-claude normalizes to 'default' while keeping 'claude-code' harness
      const aliasConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_alias', kind: 'dm', title: 'Alias', cwd: sb.root, partnerIds: ['default-claude'] }),
      });
      assert.equal(aliasConvRes.status, 201);
      const aliasConv = ((await aliasConvRes.json()) as { data: ConversationRecord }).data;
      assert.equal(aliasConv.members[0]?.partnerId, 'default');
      assert.equal(aliasConv.members[0]?.harness, 'claude-code');

      // New conversation with custom-provider modelOverride auto-routes to 'claude-code' even without harness field
      const autoConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_auto_cc', kind: 'dm', title: 'Auto CC', cwd: sb.root, agentMode: 'main-agent', modelOverride: 'glm-5' }),
      });
      assert.equal(autoConvRes.status, 201);
      const autoConv = ((await autoConvRes.json()) as { data: ConversationRecord }).data;
      assert.equal(autoConv.runtimeConfig?.harness, 'claude-code');
      assert.equal(autoConv.members[0]?.harness, 'claude-code');

      // Start on AGY ('gemini-4-neon'), then switch to custom provider ('glm-5') -> closes AGY lease, updates DB, allocates Claude lease
      const switchConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'conv_switch', kind: 'dm', title: 'Cross Engine', cwd: sb.root, agentMode: 'main-agent', modelOverride: 'gemini-4-neon' }),
      });
      assert.equal(switchConvRes.status, 201);
      await fetch(`${addr.baseUrl}/api/conversations/conv_switch/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Turn 1 AGY' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigAgy.openRequests.length, 1);
      assert.equal(rigAgy.openRequests[0]?.modelOverride, 'gemini-4-neon');
      assert.equal(rigClaude.openRequests.length, 0);

      const patchRes = await fetch(`${addr.baseUrl}/api/conversations/conv_switch/runtime-config`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelOverride: 'glm-5' }),
      });
      assert.equal(patchRes.status, 200);
      const patched = ((await patchRes.json()) as { data: ConversationRecord }).data;
      assert.equal(patched.runtimeConfig?.harness, 'claude-code');
      assert.equal(patched.members[0]?.harness, 'claude-code');
      assert.equal(rigAgy.closedSessionIds.length, 1);
      assert.equal(rigAgy.configPatches.length, 0);

      await fetch(`${addr.baseUrl}/api/conversations/conv_switch/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Turn 2 Claude' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigClaude.openRequests.length, 1);
      assert.equal(rigClaude.openRequests[0]?.modelOverride, 'glm-5');
      assert.equal(daemon.service.store.getPartnerScopeSession('conv_switch', null, 'default')?.harness, 'claude-code');

      // Switching back with contradicting explicit harness still routes AGY-only model to AGY and closes Claude session
      await fetch(`${addr.baseUrl}/api/conversations/conv_switch/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Turn 3 Back to AGY', modelOverride: 'gemini-4-neon', harness: 'claude-code' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigClaude.closedSessionIds.length, 1);
      assert.equal(rigAgy.openRequests.length, 2);
      assert.equal(rigAgy.openRequests[1]?.modelOverride, 'gemini-4-neon');
      assert.equal(daemon.service.store.getConversation('conv_switch')?.members[0]?.harness, 'agy');
      assert.equal(daemon.service.store.getPartnerScopeSession('conv_switch', null, 'default')?.harness, 'agy');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('persists defaultPassiveModels, partner passiveModels, and compiles with settings defaults', async () => {
    const sb = createSandbox();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    assert.deepEqual(store.getSettings().defaultPassiveModels, { agy: 'inherit', 'claude-code': 'inherit' });
    assert.deepEqual(store.updateSettings({ defaultPassiveModels: { agy: 'flash' } }).defaultPassiveModels, {
      agy: 'flash',
      'claude-code': 'inherit',
    });
    assert.deepEqual(store.updateSettings({ defaultHarness: 'claude-code' }).defaultPassiveModels, {
      agy: 'flash',
      'claude-code': 'inherit',
    });
    assert.equal(store.updateSettings({ defaultPassiveModels: null }).defaultPassiveModels, null);

    const rig = createTrackingRig('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    try {
      const addr = await daemon.start();
      const sRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultPassiveModels: { agy: 'pro', 'claude-code': 'haiku' } }),
      });
      assert.equal(sRes.status, 200);
      assert.deepEqual(((await sRes.json()) as { data: WorkbenchSettings }).data.defaultPassiveModels, {
        agy: 'pro',
        'claude-code': 'haiku',
      });

      const cRes = await fetch(`${addr.baseUrl}/api/partners`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'passive-bot', name: 'PassiveBot', description: 'Tests passiveModels',
          modelTier: 'flash', passiveModels: { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' },
          nativeTools: ['read_file'], soulMarkdown: '# PassiveBot\nReady.\n',
        }),
      });
      assert.equal(cRes.status, 201);
      const created = ((await cRes.json()) as { data: PartnerDetailRecord }).data;
      assert.deepEqual(created.manifest.passiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
      const diskCreated = JSON.parse(fs.readFileSync(path.join(sb.partnersRootDir, 'passive-bot', 'manifest.json'), 'utf8')) as { passiveModels?: unknown };
      assert.deepEqual(diskCreated.passiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
      const row = daemon.service.store.db.prepare('SELECT config_json FROM partners WHERE partner_id = ?').get('passive-bot') as { config_json: string };
      assert.deepEqual(JSON.parse(row.config_json).passiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
      const compiledPath = path.join(sb.root, '.bridge', 'compiled-partners', 'passive-bot.md');
      assert.match(fs.readFileSync(compiledPath, 'utf8'), /^model:\s*"flash_lite"$/m);

      const uRes = await fetch(`${addr.baseUrl}/api/partners/passive-bot`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'PassiveBot', description: 'Cleared', modelTier: 'flash',
          passiveModels: null, nativeTools: ['read_file'], soulMarkdown: '# PassiveBot\nCleared.\n',
        }),
      });
      assert.equal(uRes.status, 200);
      assert.equal(((await uRes.json()) as { data: PartnerDetailRecord }).data.manifest.passiveModels, undefined);
      assert.match(fs.readFileSync(compiledPath, 'utf8'), /^model:\s*"pro"$/m);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
