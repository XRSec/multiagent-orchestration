/**
 * Purpose: Integration and security tests for Pillar 3 built-in per-partner mbot-control tools and daemon wiring.
 * Context: Verifies manifest persistence, @default vs custom partner authorization, child harness hard-block, secret isolation, and dispatch depth/self-dispatch guards.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/mbot-control-daemon.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/orchestrator/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCodemode } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createBlackboardReader,
  deriveRuntimeSessionToken,
} from '../src/orchestrator/index.ts';
import { createMbotControlBridgeFactory, MAX_MBOT_CONTROL_DISPATCH_DEPTH } from '../src/orchestrator/mbot-control-bridge.ts';
import { createRuntimeMcpLazyResolver } from '../src/orchestrator/runtime-mcp-rebind.ts';
import { buildScoutReadonlyToolsApi } from '../src/orchestrator/scout-readonly-binding.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_PARTNERS_DIR = path.resolve(TEST_DIR, '../bundled-partners');

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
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
      let seq = 0;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = { ...partial, seq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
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
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 42 } });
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

function writePartnerFixture(
  partnersRootDir: string,
  partnerId: string,
  extraManifest: Record<string, unknown> = {},
): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        id: partnerId,
        name: partnerId,
        description: `Test partner ${partnerId}`,
        modelTier: 'pro',
        defaultHarness: 'claude-code',
        mainAgent: true,
        subagent: true,
        inheritCustomizations: false,
        nativeTools: ['read_file'],
        skillMode: 'allowlist',
        skills: [],
        mcpMode: 'allowlist',
        mcpServers: [],
        ...extraManifest,
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: {} }), 'utf8');
}

function setupDaemonFixture(options?: { seedEnginesSecret?: boolean }) {
  const root = mkTempDir('mbot-control-daemon-');
  const workspaceRoot = path.join(root, 'workspace');
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  if (options?.seedEnginesSecret) {
    fs.writeFileSync(
      path.join(stateDir, 'engines.json'),
      JSON.stringify({
        claudeProviders: [{ id: 'p1', name: 'SecretProvider', apiKey: 'sk-super-secret-token-123' }],
        agyApiProviders: [{ id: 'a1', name: 'AgySecret', apiKey: 'agy-secret-999' }],
      }),
      'utf8',
    );
  }

  writePartnerFixture(partnersRootDir, 'lead-orchestrator');
  writePartnerFixture(partnersRootDir, 'enabled-custom', { mbotControlEnabled: true });

  const daemon = new MbotDaemonService({
    dbPath: path.join(stateDir, 'daemon.db'),
    partnersRootDir,
    workspaceRoot,
    stateDir,
    bundledPartnersDir: BUNDLED_PARTNERS_DIR,
    brokerMode: 'in-process',
    registerAgentsJson: 'none',
    autoStartScheduler: false,
    adapters: {
      agy: createFakeAdapter('agy'),
      'claude-code': createFakeAdapter('claude-code'),
    },
  });
  cleanups.push(() => daemon.close({ killSessions: true }));
  return { root, workspaceRoot, partnersRootDir, stateDir, daemon };
}

describe('mbot-control daemon pillar 3', () => {
  it('persists mbotControlEnabled defaults on bundled default and CRUD partners', async () => {
    const { daemon, partnersRootDir } = setupDaemonFixture();
    const partners = await daemon.reloadPartners();

    const defaultReg = partners.find((p) => p.partnerId === 'default');
    const leadReg = partners.find((p) => p.partnerId === 'lead-orchestrator');
    const customReg = partners.find((p) => p.partnerId === 'enabled-custom');

    assert.equal(defaultReg?.mbotControlEnabled, true);
    assert.equal(leadReg?.mbotControlEnabled, false);
    assert.equal(customReg?.mbotControlEnabled, true);

    const createdDefaultOff = await daemon.createPartner({
      id: 'worker-no-ctrl',
      name: 'Worker No Ctrl',
      description: 'Defaults mbotControlEnabled to false',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      soulMarkdown: '# Worker\n',
    });
    assert.equal(createdDefaultOff.manifest.mbotControlEnabled, false);
    const persistedManifest = JSON.parse(
      fs.readFileSync(path.join(partnersRootDir, 'worker-no-ctrl', 'manifest.json'), 'utf8'),
    ) as { mbotControlEnabled?: boolean };
    assert.equal(persistedManifest.mbotControlEnabled, false);

    const createdExplicitOn = await daemon.createPartner({
      id: 'worker-with-ctrl',
      name: 'Worker With Ctrl',
      description: 'Explicit mbotControlEnabled true',
      modelTier: 'pro',
      mbotControlEnabled: true,
      nativeTools: ['read_file'],
      soulMarkdown: '# Worker Ctrl\n',
    });
    assert.equal(createdExplicitOn.manifest.mbotControlEnabled, true);
  });

  it('authorizes @default by default for all 9 control tools and enforces security guardrails', async () => {
    const { daemon, workspaceRoot } = setupDaemonFixture({ seedEnginesSecret: true });
    await daemon.reloadPartners();

    const conv = await daemon.createConversation({
      id: 'conv-caller',
      kind: 'dm',
      title: 'Caller Conv',
      cwd: workspaceRoot,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    const artifact = await daemon.sessionPool.registry.compilePartner('default', 'claude-code', workspaceRoot);
    const bound = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: conv.id,
      workspaceRoot,
      snapshot: artifact.snapshot,
    });

    assert.equal('respond_permission' in bound.tools, false);
    assert.equal('mbot_respond_permission' in bound.tools, false);

    const listRes = await executeCodemode({
      code: 'return await tools.mbot_list_partners();',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(listRes.ok, true);
    const listed = listRes.result as Array<{ partnerId: string; mbotControlEnabled?: boolean }>;
    assert.equal(listed.find((p) => p.partnerId === 'default')?.mbotControlEnabled, true);
    assert.equal(listed.find((p) => p.partnerId === 'lead-orchestrator')?.mbotControlEnabled, false);

    const settingsRes = await executeCodemode({
      code: 'return await tools.mbot_get_settings();',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(settingsRes.ok, true);
    assert.doesNotMatch(JSON.stringify(settingsRes.result), /sk-super-secret-token-123|agy-secret-999/);

    const updateSettingsRes = await executeCodemode({
      code: 'return await tools.mbot_update_settings({ patch: { defaultHarness: "claude-code" } });',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(updateSettingsRes.ok, true);
    assert.equal((updateSettingsRes.result as { defaultHarness: string }).defaultHarness, 'claude-code');

    for (const secretPatch of [
      '{ apiKey: "sk-evil" }',
      '{ authToken: "tok-evil" }',
      '{ customHeaders: { Authorization: "Bearer x" } }',
    ]) {
      const rejected = await executeCodemode({
        code: `return await tools.mbot_update_settings({ patch: ${secretPatch} });`,
        tools: bound.tools as unknown as Record<string, unknown>,
      });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error ?? '', /\[MBOT_CONTROL_SECRET_FIELD_FORBIDDEN\]/);
    }

    const createPartnerRes = await executeCodemode({
      code: `return await tools.mbot_upsert_partner({
        mode: "create",
        partner: {
          id: "crud-partner",
          name: "CRUD Partner",
          description: "Created via control tool",
          modelTier: "flash",
          nativeTools: ["read_file"],
          soulMarkdown: "# CRUD"
        }
      });`,
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(createPartnerRes.ok, true);

    const editPartnerRes = await executeCodemode({
      code: `return await tools.mbot_upsert_partner({
        mode: "edit",
        partnerId: "crud-partner",
        partner: {
          name: "CRUD Partner Edited",
          description: "Updated",
          modelTier: "pro",
          nativeTools: ["read_file"],
          soulMarkdown: "# CRUD Edited"
        }
      });`,
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(editPartnerRes.ok, true);
    assert.equal((editPartnerRes.result as { manifest: { name: string } }).manifest.name, 'CRUD Partner Edited');

    const deleteProtectedRes = await executeCodemode({
      code: 'return await tools.mbot_delete_partner({ partnerId: "default" });',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(deleteProtectedRes.ok, false);
    assert.match(deleteProtectedRes.error ?? '', /\[MBOT_CONTROL_PROTECTED_PARTNER\]/);

    const deleteCustomRes = await executeCodemode({
      code: 'return await tools.mbot_delete_partner({ partnerId: "crud-partner" });',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(deleteCustomRes.ok, true);
    assert.equal((deleteCustomRes.result as { deleted: boolean }).deleted, true);

    const routesRes = await executeCodemode({
      code: 'return await tools.mbot_list_smart_routes();',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(routesRes.ok, true);
    assert.ok(Array.isArray(routesRes.result));

    const statusRes = await executeCodemode({
      code: 'return await tools.mbot_get_status({ conversationId: "conv-caller" });',
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(statusRes.ok, true);
    assert.equal((statusRes.result as { conversation: { id: string } }).conversation.id, 'conv-caller');
  });

  it('denies non-authorized partners by default, respects explicit opt-in/opt-out, and rebinds cleanly', async () => {
    const { daemon, workspaceRoot } = setupDaemonFixture();
    await daemon.reloadPartners();

    const leadConv = await daemon.createConversation({
      id: 'conv-lead',
      kind: 'dm',
      title: 'Lead Conv',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });
    const leadArtifact = await daemon.sessionPool.registry.compilePartner('lead-orchestrator', 'claude-code', workspaceRoot);
    const leadBound = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'lead-orchestrator',
      conversationId: leadConv.id,
      workspaceRoot,
      snapshot: leadArtifact.snapshot,
    });
    const leadDenied = await executeCodemode({
      code: 'return await tools.mbot_list_partners();',
      tools: leadBound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(leadDenied.ok, false);
    assert.match(leadDenied.error ?? '', /\[MBOT_CONTROL_FORBIDDEN\]/);

    const customConv = await daemon.createConversation({
      id: 'conv-custom',
      kind: 'dm',
      title: 'Custom Enabled Conv',
      cwd: workspaceRoot,
      members: [{ partnerId: 'enabled-custom', role: 'lead' }],
    });
    const customArtifact = await daemon.sessionPool.registry.compilePartner('enabled-custom', 'claude-code', workspaceRoot);
    const customBound = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'enabled-custom',
      conversationId: customConv.id,
      workspaceRoot,
      snapshot: customArtifact.snapshot,
    });
    const customAllowed = await executeCodemode({
      code: 'return await tools.mbot_list_partners();',
      tools: customBound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(customAllowed.ok, true);

    const existingDefault = await daemon.getPartnerDetail('default');
    await daemon.updatePartner('default', {
      name: existingDefault.manifest.name,
      description: existingDefault.manifest.description,
      modelTier: existingDefault.manifest.modelTier,
      mbotControlEnabled: false,
      nativeTools: [...existingDefault.manifest.nativeTools],
      soulMarkdown: existingDefault.soulMarkdown || '# MBot\n',
    });
    const defaultConv = await daemon.createConversation({
      id: 'conv-default-off',
      kind: 'dm',
      title: 'Default Disabled',
      cwd: workspaceRoot,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    daemon.store.upsertPartnerScopeSession({
      conversationId: defaultConv.id,
      threadId: null,
      partnerId: 'default',
      harness: 'claude-code',
      daemonSessionId: 'daemon-default-off',
      runtimeEpochSha256: existingDefault.runtimeEpochSha256,
      updatedAt: new Date().toISOString(),
    });
    const lazyResolver = createRuntimeMcpLazyResolver({
      store: daemon.store,
      registry: daemon.sessionPool.registry,
      runtimeMcpHost: daemon.sessionPool.runtimeMcpHost,
      workspaceRoot,
    });
    const reboundTools = await lazyResolver(deriveRuntimeSessionToken(defaultConv.id, 'default'));
    assert.ok(reboundTools);
    const defaultDenied = await executeCodemode({
      code: 'return await tools.mbot_list_partners();',
      tools: reboundTools as unknown as Record<string, unknown>,
    });
    assert.equal(defaultDenied.ok, false);
    assert.match(defaultDenied.error ?? '', /\[MBOT_CONTROL_FORBIDDEN\]/);
  });

  it('hard-blocks managed child harnesses and scout readonly tools regardless of mbotControlEnabled', async () => {
    const { daemon, workspaceRoot } = setupDaemonFixture();
    await daemon.reloadPartners();

    const artifact = await daemon.sessionPool.registry.compilePartner('default', 'claude-code', workspaceRoot);
    const childBound = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: 'conv-child',
      workspaceRoot,
      snapshot: artifact.snapshot,
      mbotControlEnabled: true,
      isManagedChild: true,
    });
    const childRes = await executeCodemode({
      code: 'return await tools.mbot_get_settings();',
      tools: childBound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(childRes.ok, false);
    assert.match(childRes.error ?? '', /\[MBOT_CONTROL_FORBIDDEN\]/);

    const scopedRes = await daemon.sessionPool.runtimeMcpHost.bindScopedSession({
      sessionKey: 'child:test-1',
      toolsApi: buildScoutReadonlyToolsApi({
        partnerId: 'default',
        workspaceRoot,
        conversationId: 'conv-child',
        blackboard: createBlackboardReader(daemon.blackboardStore),
      }),
    });
    assert.ok(scopedRes.token.startsWith('rs_'));

    const scoutTools = buildScoutReadonlyToolsApi({
      partnerId: 'default',
      workspaceRoot,
      conversationId: 'conv-child',
      blackboard: createBlackboardReader(daemon.blackboardStore),
    });
    for (const snippet of [
      'return await tools.mbot_list_partners();',
      'return await tools.mbot_get_settings();',
      'return await tools.mbot_dispatch_conversation({ message: "hi" });',
    ]) {
      const scoutDenied = await executeCodemode({
        code: snippet,
        tools: scoutTools as unknown as Record<string, unknown>,
      });
      assert.equal(scoutDenied.ok, false);
      assert.match(scoutDenied.error ?? '', /\[MBOT_CONTROL_FORBIDDEN\]/);
    }
  });

  it('blocks self-dispatch, enforces dispatch depth >= 2, and rejects readonly partner edits', async () => {
    const { daemon, workspaceRoot } = setupDaemonFixture();
    await daemon.reloadPartners();

    const convDepth0 = await daemon.createConversation({
      id: 'conv-depth-0',
      kind: 'dm',
      title: 'Depth 0',
      cwd: workspaceRoot,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    const artifact = await daemon.sessionPool.registry.compilePartner('default', 'claude-code', workspaceRoot);
    const bound0 = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: convDepth0.id,
      workspaceRoot,
      snapshot: artifact.snapshot,
    });

    const selfBlocked = await executeCodemode({
      code: 'return await tools.mbot_dispatch_conversation({ conversationId: "conv-depth-0", message: "loop" });',
      tools: bound0.tools as unknown as Record<string, unknown>,
    });
    assert.equal(selfBlocked.ok, false);
    assert.match(selfBlocked.error ?? '', /\[MBOT_CONTROL_SELF_DISPATCH_BLOCKED\]/);

    const dispatched = await executeCodemode({
      code: 'return await tools.mbot_dispatch_conversation({ partnerId: "lead-orchestrator", message: "run child task", title: "Child Task" });',
      tools: bound0.tools as unknown as Record<string, unknown>,
    });
    assert.equal(dispatched.ok, true);
    const childConvId = (dispatched.result as { conversationId: string }).conversationId;
    const childConv = daemon.getConversation(childConvId);
    assert.equal(childConv?.meta?.origin, 'mcp');
    assert.equal(childConv?.meta?.initiatorId, 'partner:default');
    assert.equal(childConv?.meta?.controlDispatchDepth, 1);

    const convDepth2 = await daemon.createConversation({
      id: 'conv-depth-2',
      kind: 'dm',
      title: 'Depth 2',
      cwd: workspaceRoot,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    await daemon.updateConversation(convDepth2.id, { meta: { controlDispatchDepth: MAX_MBOT_CONTROL_DISPATCH_DEPTH } });
    const bound2 = await daemon.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'default',
      conversationId: convDepth2.id,
      workspaceRoot,
      snapshot: artifact.snapshot,
    });
    const maxDepthBlocked = await executeCodemode({
      code: 'return await tools.mbot_dispatch_conversation({ partnerId: "lead-orchestrator", message: "too deep" });',
      tools: bound2.tools as unknown as Record<string, unknown>,
    });
    assert.equal(maxDepthBlocked.ok, false);
    assert.match(maxDepthBlocked.error ?? '', /\[MBOT_CONTROL_MAX_DEPTH\]/);

    const readonlyFactory = createMbotControlBridgeFactory({
      listPartners: () => [],
      getPartnerDetail: async (partnerId) => ({
        id: partnerId,
        builtIn: false,
        readOnly: true,
        sourceOrigin: 'workspace',
        defaultHarness: 'claude-code',
        runtimeEpochSha256: 'sha',
        manifest: {
          id: partnerId,
          name: partnerId,
          description: 'ro',
          modelTier: 'pro',
          nativeTools: [],
          skills: [],
          mcpServers: [],
        },
        soulMarkdown: '# RO',
        mcpConfig: { servers: {} },
        mountedSkills: [],
      }),
      createPartner: async () => { throw new Error('unexpected create'); },
      updatePartner: async () => { throw new Error('unexpected update'); },
      deletePartner: async () => { throw new Error('unexpected delete'); },
      settingsStore: {
        getSettings: () => daemon.getSettings(),
        updateSettings: (p) => daemon.updateSettings(p),
      },
      listSmartRoutes: () => [],
      getConversation: () => undefined,
    });
    const roBridge = readonlyFactory({ partnerId: 'default', conversationId: 'c1', workspaceRoot });
    await assert.rejects(
      () => roBridge.upsertPartner({
        mode: 'edit',
        partnerId: 'ro-partner',
        partner: { name: 'x', description: 'y', modelTier: 'pro', nativeTools: [], soulMarkdown: '# x' },
      }),
      /\[MBOT_CONTROL_READONLY_PARTNER\]/,
    );
    await assert.rejects(
      () => roBridge.deletePartner({ partnerId: 'ro-partner' }),
      /\[MBOT_CONTROL_PROTECTED_PARTNER\]/,
    );
  });
});
