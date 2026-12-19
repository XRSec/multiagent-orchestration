/**
 * Purpose: E-475 isolated verification tests for canonical workspace-first partner resolution, Smart Route preservation, legacy copy handling, provenance, failover, and queued dispatch.
 * Context: Covers duplicate roots, inherited config, intentional overrides, explicit route/model, unavailable candidate vs AGY account retry, and queued dispatch.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/e475-partner-routing-and-provenance.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createMbotDaemon,
  type ManagedHarnessRunRecord,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { projectCompactManagedRun } from '../src/http/mbot-mcp-projection.ts';
import {
  toManagedReadResult,
  toManagedSpawnResult,
  toManagedWaitSummary,
} from '../src/orchestrator/managed-harness-helpers.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import {
  isLegacyUnmodifiedBundledManifest,
  resolveManagedPartnerDefinition,
} from '../src/orchestrator/managed-harness-partner-resolver.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-routing.ts';
import { PartnerRegistryManager } from '../src/orchestrator/partner-registry.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirsToClean: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirsToClean.splice(0, stateDirsToClean.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSandbox(prefix = 'mbot-e475-') {
  const root = mkTempDir(prefix);
  const stateDir = path.join(root, '.mbot');
  const workspaceRoot = path.join(root, 'workspace');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.0"\n', { mode: 0o755 });
  stateDirsToClean.push(stateDir);
  return { root, stateDir, workspaceRoot, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createEngine(sb: ReturnType<typeof makeSandbox>): EngineService {
  return new EngineService({
    stateDir: sb.stateDir,
    workspaceRoot: sb.workspaceRoot,
    hostHomeDir: sb.root,
    binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.root },
    claudeProbePaths: {
      claudeSettingsPath: path.join(sb.root, 'claude-settings.json'),
      ccSwitchDbPath: path.join(sb.root, 'cc-switch.db'),
      ccSwitchConfigJsonPath: path.join(sb.root, 'cc-switch.json'),
    },
    probeVersionFn: async () => '1.0.0',
    probeAgyModelsFn: async () => ({ models: [], agyModes: [], subscriptionTier: null }),
    probeClaudeModelsFn: async () => [],
  });
}

function makeOAuthToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: `ya29.${refreshToken}`, token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

function writePartnerBundle(
  rootDir: string,
  id: string,
  manifestOverrides: Record<string, unknown>,
  soul = `You are ${id}.\n`,
): string {
  const dir = path.join(rootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: id,
    description: `Partner ${id}`,
    modelTier: 'inherit',
    mainAgent: true,
    subagent: true,
    inheritCustomizations: false,
    nativeTools: ['read_file', 'write_file', 'edit_file'],
    skillMode: 'allowlist',
    skills: [],
    mcpMode: 'allowlist',
    mcpServers: [],
    ...manifestOverrides,
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'SOUL.md'), soul, 'utf8');
  fs.writeFileSync(path.join(dir, 'mcp.json'), '{\n  "servers": {}\n}\n', 'utf8');
  return path.join(dir, 'manifest.json');
}

const LEGACY_BUNDLED_LEAD_CODE_MANIFEST = {
  id: 'lead-code',
  name: 'lead-code',
  description: 'Dedicated thick Hydrogen (High) static AGY subagent invoked via invoke_subagent for scoped implementation, unit tests, and targeted verification.',
  avatar: 'mbot://avatar/icon/code',
  modelTier: 'flash',
  harnessModels: { agy: 'gemini-4-hydrogen' },
  defaultHarness: 'agy',
  defaultModel: 'gemini-4-hydrogen',
  defaultEffort: 'high',
  ultracode: false,
  defaultPermissionMode: 'bypass',
  mainAgent: true,
  subagent: true,
  inheritCustomizations: false,
  nativeTools: [
    'read_file', 'write_file', 'edit_file', 'run_command',
    'list_dir', 'find_by_name', 'grep_search', 'update_steps',
  ],
  skillMode: 'allowlist',
  skills: [],
  mcpMode: 'allowlist',
  mcpServers: [],
  mbotControlEnabled: false,
  tags: ['coding', 'subagent', 'hydrogen'],
} as const;

interface ScriptedRunControl {
  readonly request: OpenPartnerSessionRequest;
  finishTurn: (text?: string) => void;
}

function createScriptedBrokerAdapter(
  harness: HarnessId,
  requests: OpenPartnerSessionRequest[],
  options?: {
    holdTurn?: boolean;
    onPrompt?: (req: OpenPartnerSessionRequest, attempt: number, emit: (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => void) => void;
    controls?: ScriptedRunControl[];
  },
): HarnessAdapter {
  let seqId = 0;
  let attempt = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      requests.push(request);
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}-${++seqId}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        if (state === 'closed') return;
        if (partial.kind === 'turn_completed' || partial.kind === 'turn_error') state = 'idle';
        const stamped = {
          ...partial,
          seq: ++seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      options?.controls?.push({
        request,
        finishTurn(text = 'done') {
          emit({ kind: 'text_delta', turnId: 'turn-1', delta: text });
          emit({ kind: 'turn_completed', turnId: 'turn-1', stopReason: 'end_turn', usage: { totalContextTokens: 80 } });
        },
      });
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
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          attempt += 1;
          const myAttempt = attempt;
          const tid = turnId ?? `turn-${myAttempt}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({ kind: 'turn_started', turnId: tid, promptText: text });
            if (options?.onPrompt) {
              options.onPrompt(request, myAttempt, emit);
              return;
            }
            if (!options?.holdTurn) {
              emit({ kind: 'text_delta', turnId: tid, delta: `ok:${harness}:${request.modelOverride ?? ''}` });
              emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn', usage: { totalContextTokens: 100 } });
            }
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

describe('E-475: Canonical partner resolution, Smart Route preservation, and provenance', () => {
  it('1. Duplicate roots: workspace-first parity between PartnerRegistryManager and ManagedHarnessPartnerResolver (including separate partnersRootDir)', async () => {
    const sb = makeSandbox('mbot-e475-duproots-');
    const customPartnersRoot = path.join(sb.root, 'custom-partners');
    const bundledRoot = path.join(sb.root, 'custom-bundled');

    // Write stateDir legacy copy pinning hydrogen, bundled copy pinning hydrogen, and workspace copy inheriting model
    writePartnerBundle(path.join(sb.stateDir, 'partners'), 'lead-code', LEGACY_BUNDLED_LEAD_CODE_MANIFEST, 'State SOUL\n');
    writePartnerBundle(bundledRoot, 'lead-code', LEGACY_BUNDLED_LEAD_CODE_MANIFEST, 'Bundled SOUL\n');
    writePartnerBundle(customPartnersRoot, 'lead-code', {
      modelTier: 'inherit',
      defaultHarness: 'agy',
      defaultEffort: 'high',
      defaultPermissionMode: 'bypass',
    }, 'Workspace SOUL\n');

    // Also verify generic non-lead-code partner resolves workspace > state > bundled
    writePartnerBundle(path.join(sb.stateDir, 'partners'), 'custom-worker', {
      defaultHarness: 'agy',
      defaultModel: 'gemini-4-hydrogen',
    }, 'State custom worker\n');
    writePartnerBundle(customPartnersRoot, 'custom-worker', {
      defaultHarness: 'claude-code',
      defaultModel: 'claude-sonnet-4-6',
    }, 'Workspace custom worker\n');

    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    cleanups.push(() => sqliteStore.close());
    const importStore = new DaemonImportStore(sqliteStore);
    const registry = new PartnerRegistryManager({
      store: sqliteStore,
      importStore,
      partnersRootDir: customPartnersRoot,
      stateDir: sb.stateDir,
      workspaceRoot: sb.workspaceRoot,
      bundledPartnersDir: bundledRoot,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
    });
    await registry.reloadPartners();

    assert.equal(registry.resolvePartnerDir('lead-code'), path.join(customPartnersRoot, 'lead-code'));
    assert.equal(sqliteStore.getPartner('lead-code')?.defaultModel, undefined);
    assert.equal(registry.resolvePartnerDir('custom-worker'), path.join(customPartnersRoot, 'custom-worker'));
    assert.equal(sqliteStore.getPartner('custom-worker')?.defaultModel, 'claude-sonnet-4-6');

    const resolvedLead = resolveManagedPartnerDefinition({
      agentName: 'lead-code',
      stateDir: sb.stateDir,
      workspaceRoot: sb.workspaceRoot,
      partnersRootDir: customPartnersRoot,
      bundledPartnersDir: bundledRoot,
    });
    assert.equal(resolvedLead?.partnerDir, path.join(customPartnersRoot, 'lead-code'));
    assert.equal(resolvedLead?.partnerOrigin, 'workspace');
    assert.equal(resolvedLead?.systemPrompt, 'Workspace SOUL');
    assert.equal(resolvedLead?.defaultModel, undefined);

    const resolvedCustom = resolveManagedPartnerDefinition({
      agentName: 'custom-worker',
      stateDir: sb.stateDir,
      workspaceRoot: sb.workspaceRoot,
      partnersRootDir: customPartnersRoot,
      bundledPartnersDir: bundledRoot,
    });
    assert.equal(resolvedCustom?.partnerDir, path.join(customPartnersRoot, 'custom-worker'));
    assert.equal(resolvedCustom?.partnerOrigin, 'workspace');
    assert.equal(resolvedCustom?.defaultModel, 'claude-sonnet-4-6');
  });

  it('2. Inherited config & legacy unmodified state copy: preserves configured Smart Routes, passive/aux/startup precedence, and avoids forced Claude', async () => {
    const sb = makeSandbox('mbot-e475-inherit-');
    const engineService = createEngine(sb);
    await engineService.upsertClaudeProvider({
      id: 'claude:relay-main',
      name: 'Relay Main',
      baseUrl: 'https://claude.example.com',
      authToken: 'sk-secret-claude-token',
      modelSlots: { defaultModel: 'claude-opus-4-6', subagentModel: 'claude-haiku-4-5' },
      activate: true,
    });
    engineService.agyAccountPool.upsertImportedAccount(
      { accountId: 'agy-1', token: makeOAuthToken('1//secret-agy-1', 'agy1@example.com'), subscriptionTier: 'Google AI Pro' },
      { setDefault: true },
    );

    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'aux-route',
      name: 'Aux Smart Route',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'claude:relay-main' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    routeStore.upsertRoute({
      id: 'startup-route',
      name: 'Startup Smart Route',
      strategy: 'ordered',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
      ],
    });
    routeStore.upsertRoute({
      id: 'passive-route',
      name: 'Passive Smart Route',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', modelId: 'claude-opus-4-6', providerId: 'claude:relay-main' },
      ],
    });

    // Legacy unmodified bundled copy in <stateDir>/partners/lead-code (NO workspace partners/lead-code)
    const stateManifestPath = writePartnerBundle(
      path.join(sb.stateDir, 'partners'),
      'lead-code',
      LEGACY_BUNDLED_LEAD_CODE_MANIFEST,
      'Legacy Bundled SOUL\n',
    );
    const rawBefore = fs.readFileSync(stateManifestPath, 'utf8');
    assert.equal(isLegacyUnmodifiedBundledManifest(JSON.parse(rawBefore)), true);

    const partnerDef = resolveManagedPartnerDefinition({
      agentName: 'lead-code',
      stateDir: sb.stateDir,
      workspaceRoot: sb.workspaceRoot,
    });
    assert.ok(partnerDef);
    assert.equal(partnerDef.partnerOrigin, 'state');
    assert.equal(partnerDef.defaultModel, undefined);
    assert.equal(partnerDef.harnessModels, undefined);
    assert.equal(fs.readFileSync(stateManifestPath, 'utf8'), rawBefore, 'Live state manifest must remain untouched on disk');

    const settingsStore = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.workspaceRoot });
    // (a) defaultStartupModel Smart Route preserved when aux is null
    settingsStore.updateSettings({ defaultStartupModel: 'route:startup-route', defaultAuxModel: null });
    const viaStartup = resolveManagedHarnessModelAndEnv({
      targetPartner: partnerDef,
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(viaStartup.harness, 'agy');
    assert.equal(viaStartup.resolvedModel, 'gemini-2.5-pro');
    assert.equal(viaStartup.modelSource, 'workbench-default');
    assert.equal(viaStartup.modelResolutionKind, 'routed');
    assert.equal(viaStartup.routeId, 'startup-route');

    // (b) defaultAuxModel Smart Route beats defaultStartupModel AND selects claude-code despite partner defaultHarness: 'agy' and provider-slot
    settingsStore.updateSettings({ defaultAuxModel: 'route:aux-route', defaultStartupModel: 'route:startup-route' });
    const viaAux = resolveManagedHarnessModelAndEnv({
      targetPartner: partnerDef,
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(viaAux.harness, 'claude-code');
    assert.equal(viaAux.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(viaAux.providerId, 'claude:relay-main');
    assert.equal(viaAux.modelSource, 'workbench-default');
    assert.equal(viaAux.modelResolutionKind, 'routed');
    assert.equal(viaAux.routeId, 'aux-route');
    assert.equal(viaAux.routeSourceKey, 'claude-code:claude:relay-main:claude-sonnet-4-6');

    // (c) parentPartner.passiveModels Smart Route beats workbench defaultAuxModel
    const viaParentPassive = resolveManagedHarnessModelAndEnv({
      targetPartner: { ...partnerDef, defaultHarness: undefined },
      parentPartner: {
        partnerId: 'lead-orch',
        name: 'Lead',
        description: '',
        defaultHarness: 'claude-code',
        modelTier: 'inherit',
        passiveModels: { 'claude-code': 'route:passive-route' },
        allowedTools: [],
        skills: [],
        mcpServers: [],
        runtimeEpochSha256: 'ep',
        updatedAt: new Date().toISOString(),
      },
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(viaParentPassive.harness, 'claude-code');
    assert.equal(viaParentPassive.resolvedModel, 'claude-opus-4-6');
    assert.equal(viaParentPassive.modelSource, 'partner-passive');
    assert.equal(viaParentPassive.modelResolutionKind, 'routed');
    assert.equal(viaParentPassive.routeId, 'passive-route');

    // (d) Not forced Claude: when Claude is unavailable and AGY is ready, standalone/inheriting spawn chooses AGY (no 409)
    await engineService.deleteClaudeProvider('claude:relay-main');
    settingsStore.updateSettings({ defaultAuxModel: null, defaultStartupModel: null, defaultHarness: 'claude-code' });
    const noForcedClaude = resolveManagedHarnessModelAndEnv({
      targetPartner: null,
      settings: settingsStore.getSettings(),
      smartRoutes: [],
      engineService,
      enforceClaudeAvailability: true,
    });
    assert.equal(noForcedClaude.harness, 'agy');
    assert.equal(noForcedClaude.modelSource, 'harness-default');
    assert.equal(noForcedClaude.modelResolutionKind, 'direct');
  });

  it('3. Intentional overrides: preserves user-edited state/workspace partner overrides without dropping customizations', async () => {
    const sb = makeSandbox('mbot-e475-override-');
    const engineService = createEngine(sb);
    await engineService.upsertClaudeProvider({
      id: 'claude:user-relay',
      name: 'User Relay',
      baseUrl: 'https://user-claude.example.com',
      authToken: 'sk-user-relay',
      activate: true,
    });
    engineService.agyAccountPool.upsertImportedAccount(
      { accountId: 'agy-1', token: makeOAuthToken('1//secret-agy', 'agy@example.com'), subscriptionTier: 'Google AI Pro' },
      { setDefault: true },
    );

    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'global-route',
      name: 'Global Route',
      strategy: 'ordered',
      sources: [{ engine: 'agy', modelId: 'gemini-4-hydrogen' }],
    });
    const settingsStore = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.workspaceRoot });
    settingsStore.updateSettings({ defaultAuxModel: 'route:global-route' });

    // Customized stateDir copy of lead-code (differs from legacy unmodified stock -> must NOT be stripped!)
    writePartnerBundle(path.join(sb.stateDir, 'partners'), 'lead-code', {
      ...LEGACY_BUNDLED_LEAD_CODE_MANIFEST,
      defaultHarness: 'claude-code',
      defaultModel: 'claude-sonnet-4-6',
      harnessModels: { 'claude-code': 'claude-sonnet-4-6', agy: 'gemini-2.5-pro' },
      description: 'Customized state partner',
    }, 'Custom state SOUL\n');

    const customizedDef = resolveManagedPartnerDefinition({
      agentName: 'lead-code',
      stateDir: sb.stateDir,
      workspaceRoot: sb.workspaceRoot,
    });
    assert.equal(customizedDef?.defaultHarness, 'claude-code');
    assert.equal(customizedDef?.defaultModel, 'claude-sonnet-4-6');

    const resolvedCustom = resolveManagedHarnessModelAndEnv({
      targetPartner: customizedDef,
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(resolvedCustom.harness, 'claude-code');
    assert.equal(resolvedCustom.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(resolvedCustom.modelSource, 'partner-passive');
    assert.equal(resolvedCustom.modelResolutionKind, 'direct');
    assert.equal(resolvedCustom.routeId, undefined);

    // Explicit job harness='agy' selects partner's AGY harnessModels override
    const explicitAgyHarness = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      targetPartner: customizedDef,
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(explicitAgyHarness.harness, 'agy');
    assert.equal(explicitAgyHarness.resolvedModel, 'gemini-2.5-pro');
    assert.equal(explicitAgyHarness.modelSource, 'partner-passive');
  });

  it('4. Explicit route/model & nonsecret provenance persistence: distinguishes direct vs routed across store, DTOs, and MCP projection', async () => {
    const sb = makeSandbox('mbot-e475-provenance-');
    const engineService = createEngine(sb);
    await engineService.upsertClaudeProvider({
      id: 'claude:relay-prov',
      name: 'Relay Prov',
      baseUrl: 'https://prov.example.com',
      authToken: 'sk-super-secret-token-xyz',
      activate: true,
    });
    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'prov-route',
      name: 'Prov Route',
      strategy: 'ordered',
      sources: [{ engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'claude:relay-prov' }],
    });

    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    cleanups.push(() => sqliteStore.close());
    const managedStore = new ManagedHarnessStore(sqliteStore.db);

    const agyRequests: OpenPartnerSessionRequest[] = [];
    const claudeRequests: OpenPartnerSessionRequest[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir: sb.stateDir,
      adapters: {
        agy: createScriptedBrokerAdapter('agy', agyRequests),
        'claude-code': createScriptedBrokerAdapter('claude-code', claudeRequests),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));
    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(sb.stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: sb.workspaceRoot,
      stateDir: sb.stateDir,
      engineService,
      getBrokerClient: async () => client,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: new Date().toISOString(), ...ev }),
      getSmartRoutes: () => routeStore.listRoutes(),
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    // Routed run
    const routedRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-prov',
      agentName: 'lead-code',
      routeId: 'prov-route',
      prompt: 'Test routed provenance',
      wait: true,
    });
    assert.equal(routedRun.modelSource, 'explicit');
    assert.equal(routedRun.modelResolutionKind, 'routed');
    assert.equal(routedRun.routeId, 'prov-route');
    assert.equal(routedRun.routeSourceKey, 'claude-code:claude:relay-prov:claude-sonnet-4-6');
    assert.equal(routedRun.resolvedModel, 'claude-sonnet-4-6');

    // Direct run
    const directRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-prov',
      agentName: 'lead-code',
      harness: 'claude-code',
      model: 'claude-haiku-4-5',
      prompt: 'Test direct provenance',
      wait: true,
    });
    assert.equal(directRun.modelSource, 'explicit');
    assert.equal(directRun.modelResolutionKind, 'direct');
    assert.equal(directRun.routeId, null);
    assert.equal(directRun.routeSourceKey, null);
    assert.equal(directRun.resolvedModel, 'claude-haiku-4-5');

    // Verify SQLite persistence across reload + zero secrets
    const db2 = new DatabaseSync(sb.dbPath);
    const store2 = new ManagedHarnessStore(db2);
    const reloadedRouted = store2.getRun(routedRun.runId)!;
    const reloadedDirect = store2.getRun(directRun.runId)!;
    assert.equal(reloadedRouted.modelResolutionKind, 'routed');
    assert.equal(reloadedRouted.routeId, 'prov-route');
    assert.equal(reloadedRouted.routeSourceKey, 'claude-code:claude:relay-prov:claude-sonnet-4-6');
    assert.equal(reloadedDirect.modelResolutionKind, 'direct');
    assert.equal(reloadedDirect.routeId, null);
    assert.equal(JSON.stringify(reloadedRouted).includes('sk-super-secret-token-xyz'), false);
    db2.close();

    // Verify DTOs and MCP projection
    const spawnDto = toManagedSpawnResult(routedRun) as unknown as Record<string, unknown>;
    const waitDto = toManagedWaitSummary(routedRun) as unknown as Record<string, unknown>;
    const readDto = toManagedReadResult(routedRun, 5, 100, 100) as unknown as Record<string, unknown>;
    const mcpView = projectCompactManagedRun(routedRun);
    for (const dto of [spawnDto, waitDto, readDto]) {
      assert.equal(dto.modelResolutionKind, 'routed');
      assert.equal(dto.routeId, 'prov-route');
      assert.equal(dto.routeSourceKey, 'claude-code:claude:relay-prov:claude-sonnet-4-6');
    }
    assert.equal(mcpView.modelResolutionKind, 'routed');
    assert.equal(mcpView.routeId, 'prov-route');
    assert.equal(mcpView.modelSource, 'explicit');
    assert.equal(projectCompactManagedRun(directRun).modelResolutionKind, 'direct');
  });

  it('5. Unavailable first Smart Route candidate falls over to AGY and retries second AGY account on quota error while keeping route provenance', async () => {
    const sb = makeSandbox('mbot-e475-failover-');
    const engineService = createEngine(sb);
    // First candidate is Claude provider which is NOT configured/available; second candidate is AGY OAuth with 2 accounts
    engineService.agyAccountPool.upsertImportedAccount(
      { accountId: 'agy-a', token: makeOAuthToken('1//secret-a', 'a@example.com'), subscriptionTier: 'Google AI Pro' },
      { setDefault: true },
    );
    engineService.agyAccountPool.upsertImportedAccount(
      { accountId: 'agy-b', token: makeOAuthToken('1//secret-b', 'b@example.com'), subscriptionTier: 'Google AI Ultra' },
    );
    engineService.agyAccountPool.updatePoolStrategy('order');

    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'fallback-agy-route',
      name: 'Fallback AGY Route',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'missing-claude-provider' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    const settingsStore = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.workspaceRoot });
    settingsStore.updateSettings({ defaultAuxModel: 'route:fallback-agy-route' });

    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    cleanups.push(() => sqliteStore.close());
    const managedStore = new ManagedHarnessStore(sqliteStore.db);

    const agyRequests: OpenPartnerSessionRequest[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir: sb.stateDir,
      adapters: {
        agy: createScriptedBrokerAdapter('agy', agyRequests, {
          onPrompt: (_req, attempt, emit) => {
            if (attempt === 1) {
              emit({ kind: 'turn_error', turnId: 'turn-1', code: '429', message: 'RESOURCE_EXHAUSTED quota' });
              return;
            }
            emit({ kind: 'text_delta', turnId: 'turn-2', delta: 'Recovered on agy-b' });
            emit({ kind: 'turn_completed', turnId: 'turn-2', stopReason: 'end_turn', usage: { totalContextTokens: 120 } });
          },
        }),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));
    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(sb.stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: sb.workspaceRoot,
      stateDir: sb.stateDir,
      engineService,
      getBrokerClient: async () => client,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: new Date().toISOString(), ...ev }),
      getSettings: () => settingsStore.getSettings(),
      getSmartRoutes: () => routeStore.listRoutes(),
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-failover',
      agentName: 'lead-code',
      prompt: 'Skip missing Claude source and retry AGY account',
      wait: true,
      timeoutMs: 10_000,
    });

    assert.equal(run.status, 'completed');
    assert.equal(run.harness, 'agy');
    assert.equal(run.resolvedModel, 'gemini-4-hydrogen');
    assert.equal(run.modelSource, 'workbench-default');
    assert.equal(run.modelResolutionKind, 'routed');
    assert.equal(run.routeId, 'fallback-agy-route');
    assert.equal(run.agyAccountId, 'agy-b');
    assert.equal(run.finalOutput, 'Recovered on agy-b');
    assert.equal(agyRequests.length, 2);
  });

  it('6. Queued dispatch: queued and drained dispatch_job preserves inherited Smart Routes and explicit job overrides', async () => {
    const sb = makeSandbox('mbot-e475-queued-');
    const prevCap = process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS;
    process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS = '1';
    cleanups.push(() => {
      if (prevCap === undefined) delete process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS;
      else process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS = prevCap;
    });

    const partnersDir = path.join(sb.root, 'partners');
    writePartnerBundle(partnersDir, 'lead-orch', {
      defaultHarness: 'claude-code',
      delegatesTo: ['lead-code'],
      mbotControlEnabled: true,
    });
    writePartnerBundle(partnersDir, 'lead-code', {
      modelTier: 'inherit',
      defaultHarness: 'agy',
      defaultEffort: 'high',
    });

    const controls: ScriptedRunControl[] = [];
    const agyRequests: OpenPartnerSessionRequest[] = [];
    const claudeRequests: OpenPartnerSessionRequest[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir: sb.stateDir,
      adapters: {
        agy: createScriptedBrokerAdapter('agy', agyRequests, { holdTurn: true, controls }),
        'claude-code': createScriptedBrokerAdapter('claude-code', claudeRequests, { holdTurn: true, controls }),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));
    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(sb.stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    const daemon = createMbotDaemon({
      dbPath: sb.dbPath,
      partnersRootDir: partnersDir,
      workspaceRoot: sb.workspaceRoot,
      stateDir: sb.stateDir,
      seedOptionalBundled: false,
      brokerMode: 'auto',
      brokerClient: client,
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
      enforceClaudeAvailability: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const service: MbotDaemonService = daemon.service;
    await service.engineService.upsertClaudeProvider({
      id: 'claude:q-relay',
      name: 'Queue Relay',
      baseUrl: 'https://q-claude.example.com',
      authToken: 'sk-q-relay',
      activate: true,
    });
    new SmartRouteStore(sb.stateDir).upsertRoute({
      id: 'q-smart',
      name: 'Queued Smart Route',
      strategy: 'ordered',
      sources: [{ engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'claude:q-relay' }],
    });
    service.updateSettings({ defaultAuxModel: 'route:q-smart' });

    const conv = await service.createConversation({
      kind: 'group',
      title: 'Queued E475',
      cwd: sb.workspaceRoot,
      distillMode: 'off',
      members: [{ partnerId: 'lead-orch', role: 'lead', harness: 'claude-code' }],
    });
    const bridge = service.dispatchQueueService.createToolBridge({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'lead-orch',
    });

    // Job 1 runs immediately (inherits route:q-smart -> claude-code / claude-sonnet-4-6)
    const j1 = await bridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['src/a.ts'],
      title: 'Job 1 Inherited',
      brief: 'First lane',
    });
    assert.equal(j1.status, 'running');

    // Job 2 is queued due to lane cap=1, with explicit harness/model override
    const j2 = await bridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['src/b.ts'],
      harness: 'agy',
      model: 'gemini-2.5-pro',
      title: 'Job 2 Queued Explicit',
      brief: 'Second lane explicit',
    });
    assert.equal(j2.status, 'queued');

    // Job 3 is explicitly queued without model/harness (must drain onto inherited route:q-smart)
    const j3 = await bridge.dispatchJob({
      target: 'lead-code',
      delivery: 'queue',
      mode: 'write',
      writePaths: ['src/c.ts'],
      title: 'Job 3 Queued Inherited',
      brief: 'Third lane inherited',
    });
    assert.equal(j3.status, 'queued');

    const run1 = service.getManagedHarness(String(j1.runId))!;
    assert.equal(run1.harness, 'claude-code');
    assert.equal(run1.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(run1.modelResolutionKind, 'routed');
    assert.equal(run1.routeId, 'q-smart');

    // Finish job 1 -> drains job 2 (explicit agy / gemini-2.5-pro)
    controls[0]!.finishTurn('done 1');
    await waitForCondition(() => Boolean(service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === j2.jobId)?.runId), 'job 2 drained');
    const run2Id = service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === j2.jobId)!.runId!;
    const run2 = service.getManagedHarness(run2Id)!;
    assert.equal(run2.harness, 'agy');
    assert.equal(run2.resolvedModel, 'gemini-2.5-pro');
    assert.equal(run2.modelSource, 'explicit');
    assert.equal(run2.modelResolutionKind, 'direct');

    // Finish job 2 -> drains job 3 (inherited route:q-smart -> claude-code / claude-sonnet-4-6)
    controls[1]!.finishTurn('done 2');
    await waitForCondition(() => Boolean(service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === j3.jobId)?.runId), 'job 3 drained');
    const run3Id = service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === j3.jobId)!.runId!;
    const run3 = service.getManagedHarness(run3Id)!;
    assert.equal(run3.harness, 'claude-code');
    assert.equal(run3.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(run3.modelSource, 'workbench-default');
    assert.equal(run3.modelResolutionKind, 'routed');
    assert.equal(run3.routeId, 'q-smart');

    controls[2]!.finishTurn('done 3');
  });
});
