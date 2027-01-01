/**
 * Purpose: Unit tests for Pillar 1 sessionName passthrough and Pillar 2 pure custom AGY companion_distiller materialization.
 * Context: Verifies materializeAgyDistillerAgent, BrokerCompanionSessionRunner AGY isolation/resume/affinity, and buildScopeSessionRequest/buildManagedOpenSessionRequest.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/companion-agy-distiller.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDefaultBuiltInArtifact, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { materializeAgyDistillerAgent } from '../src/blackboard/agy-distiller-materializer.ts';
import { BrokerCompanionSessionRunner } from '../src/blackboard/companion-session-runner.ts';
import { CompanionSessionStore } from '../src/blackboard/companion-session-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { DEFAULT_IDLE_RELEASE_SETTINGS, type ManagedHarnessRunRecord, type SmartRouteRecord, type WorkbenchSettings } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { buildManagedOpenSessionRequest } from '../src/orchestrator/managed-harness-helpers.ts';
import { buildScopeSessionRequest } from '../src/orchestrator/session-lease-helper.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeSettings(auxModel: string): WorkbenchSettings {
  return {
    defaultCwd: '/tmp',
    permissionPolicy: 'auto-allow',
    defaultTaskPermissionMode: 'bypass',
    defaultPartnerPermissionMode: 'bypass',
    defaultHarness: 'claude-code',
    defaultStartupModel: null,
    defaultAuxModel: auxModel,
    defaultPassiveModels: null,
    sidebarShortcuts: { partners: false, importSession: false, routines: false },
    idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS },
    updatedAt: new Date().toISOString(),
  };
}

function makeFakeHandle(request: OpenPartnerSessionRequest, extId?: string): HarnessSessionHandle {
  const sessionId = request.daemonSessionId ?? 'sess-1';
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let seq = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  const emit = (ev: Record<string, unknown>) => {
    const full = { ...ev, seq: ++seq } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(full);
  };
  return {
    sessionId,
    externalSessionId: extId ?? request.resumeExternalSessionId ?? `ext-${sessionId}`,
    partnerId: request.artifact.partnerId,
    harness: request.artifact.harness,
    snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId,
      partnerId: request.artifact.partnerId,
      harness: request.artifact.harness,
      cwd: request.cwd,
      state,
      latestSeq: seq,
      runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: new Date().toISOString(),
    }),
    async sendPrompt({ text }) {
      const turnId = 'turn-1';
      state = 'running';
      queueMicrotask(() => {
        if (state === 'closed') return;
        const ts = new Date().toISOString();
        emit({ kind: 'turn_started', sessionId, turnId, partnerId: 'companion_distiller', timestamp: ts, promptText: text });
        emit({ kind: 'text_delta', sessionId, turnId, partnerId: 'companion_distiller', timestamp: ts, delta: '{"fact":"ok","inferred_intent":"test","anchors":[]}' });
        state = 'idle';
        emit({
          kind: 'turn_completed',
          sessionId,
          turnId,
          partnerId: 'companion_distiller',
          timestamp: ts,
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        });
      });
      return { turnId };
    },
    async steer() {
      return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
    },
    async respondPermission() {},
    async updateSessionConfig() {},
    async abort() {
      state = 'idle';
    },
    async close() {
      state = 'closed';
      listeners.clear();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function setupAgyPoolEngine(stateDir: string, workspaceRoot: string): EngineService {
  const engineService = new EngineService({ stateDir, workspaceRoot });
  engineService.configStore.upsertAgyAccount(
    {
      id: 'acc-1',
      label: 'acct-one',
      email: 'one@example.com',
      fingerprint: 'fp-1',
      subscriptionTier: 'pro',
      paused: false,
      weight: 1,
      concurrencyLimit: null,
      verificationRequired: false,
      verificationUrl: null,
      quotaGroups: [],
      quotaUpdatedAt: null,
      cooldownUntil: null,
      lastError: null,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
    { setDefault: true },
  );
  engineService.configStore.upsertAgyAccount({
    id: 'acc-2',
    label: 'acct-two',
    email: 'two@example.com',
    fingerprint: 'fp-2',
    subscriptionTier: 'pro',
    paused: false,
    weight: 1,
    concurrencyLimit: null,
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: [],
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastError: null,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  });
  engineService.configStore.setAgyPoolStrategy('round-robin');
  return engineService;
}

describe('Pillar 2: materializeAgyDistillerAgent', () => {
  it('writes pure custom companion_distiller.md with exact frontmatter, inferred tier, and idempotent rewrite check', () => {
    const stateDir = mkTempDir('mbot-agy-distiller-mat-');
    const customPrompt = 'Extract concise facts and intent in JSON only.\nNever invoke tools.';

    const res = materializeAgyDistillerAgent({
      stateDir,
      model: 'auto/gemini-4-hydrogen',
      systemPrompt: customPrompt,
    });

    const expectedAddDir = path.join(stateDir, 'runtime', 'agy-distiller');
    const expectedFile = path.join(expectedAddDir, '.agents', 'agents', 'companion_distiller.md');
    assert.equal(res.addDir, expectedAddDir);
    assert.equal(res.compiledFilePath, expectedFile);
    assert.equal(res.modelTier, 'flash');

    const content = fs.readFileSync(expectedFile, 'utf8');
    assert.equal(
      content,
      [
        '---',
        'name: "companion_distiller"',
        'description: "Zero-tool companion distiller for MBot blackboard extraction."',
        'mainAgent: true',
        'subagent: true',
        'model: "flash"',
        'inheritCustomizations: false',
        'tools: []',
        'skills: []',
        'mcpServers: []',
        '---',
        '',
        customPrompt,
        '',
      ].join('\n'),
    );

    const mtimeBefore = fs.statSync(expectedFile).mtimeMs;
    materializeAgyDistillerAgent({ stateDir, model: 'auto/gemini-4-hydrogen', systemPrompt: customPrompt });
    assert.equal(fs.statSync(expectedFile).mtimeMs, mtimeBefore, 'unchanged content should skip disk write');

    const fallbackTierRes = materializeAgyDistillerAgent({
      stateDir,
      model: 'custom-unrecognized-model',
      systemPrompt: 'Updated prompt',
    });
    assert.equal(fallbackTierRes.modelTier, 'flash_lite');
    assert.ok(fs.readFileSync(expectedFile, 'utf8').includes('model: "flash_lite"'));
  });
});

describe('Pillar 2 + Pillar 1: BrokerCompanionSessionRunner AGY isolation, persistence, and sessionName', () => {
  it('mounts materialized addDir + pool geminiDir/appDataDir, sets [Distiller] sessionName, preserves resume & account affinity', async () => {
    const workspaceRoot = mkTempDir('mbot-agy-ws-');
    const stateDir = path.join(workspaceRoot, '.custom-state');
    const sqlite = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqlite.close());
    new GroupBlackboardStore(sqlite.db, { mbotDir: stateDir });
    const sessionStore = new CompanionSessionStore(sqlite.db);
    const engineService = setupAgyPoolEngine(stateDir, workspaceRoot);

    const openedRequests: OpenPartnerSessionRequest[] = [];
    let failNextResume = false;
    const brokerClient = {
      async openSession(req: OpenPartnerSessionRequest) {
        if (failNextResume && req.resumeExternalSessionId) {
          failNextResume = false;
          throw new Error('stale external session');
        }
        openedRequests.push(req);
        return makeFakeHandle(req, req.resumeExternalSessionId ?? `ext-${openedRequests.length}`);
      },
      async attachSession() {
        throw new Error('not live');
      },
      async request() {
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => brokerClient,
      workspaceRoot,
      stateDir,
      engineService,
      getSettings: () => makeFakeSettings('auto/gemini-3.5-flash-lite'),
      getCachedCatalog: () => ({
        models: [{
          id: 'auto/gemini-3.5-flash-lite',
          name: 'Flash Lite',
          engine: 'agy',
          isOrchestrator: false,
          effortLevels: [],
          supportsUltracode: false,
          available: true,
          enabled: true,
        }],
        agyModes: [],
        fetchedAt: new Date().toISOString(),
        fromCache: true,
      }),
      sessionStore,
      getConversationTitle: (cid) => (cid === 'conv-titled' ? 'Architecture Review' : undefined),
      systemPrompt: 'Pure custom AGY distiller prompt.',
    });

    await runner.runTurn({ conversationId: 'conv-titled', companionSessionId: null, prompt: 'Turn 1' });
    assert.equal(openedRequests.length, 1);
    const first = openedRequests[0];
    assert.equal(first.artifact.harness, 'agy');
    assert.equal(
      first.artifact.compiledFilePath,
      path.join(stateDir, 'runtime', 'agy-distiller', '.agents', 'agents', 'companion_distiller.md'),
    );
    assert.deepEqual(first.artifact.addDirs, [path.join(stateDir, 'runtime', 'agy-distiller')]);
    assert.equal(first.sessionName, '[Distiller] Architecture Review');
    assert.ok(
      first.geminiDir?.includes('acc-1') || first.geminiDir?.includes('acc-2'),
      `expected pool account geminiDir, got ${first.geminiDir}`,
    );
    assert.equal(first.appDataDir, 'antigravity-cli');
    assert.equal(first.extraEnv?.HOME, undefined, 'pool isolation must not set HOME when geminiDir is used');
    assert.equal(first.resumeExternalSessionId, undefined);
    assert.ok(fs.existsSync(first.artifact.compiledFilePath));

    // Close idle session to force transparent resume on next turn -> keeps account affinity (despite round-robin)
    const closed = await runner.closeIdleSession('conv-titled');
    assert.equal(closed, true);

    await runner.runTurn({ conversationId: 'conv-titled', companionSessionId: null, prompt: 'Turn 2 resumed' });
    assert.equal(openedRequests.length, 2);
    const second = openedRequests[1];
    assert.equal(second.resumeExternalSessionId, 'ext-1');
    assert.equal(second.geminiDir, first.geminiDir, 'resumed AGY distiller must preserve account affinity');
    assert.equal(second.appDataDir, 'antigravity-cli');

    // Close idle again and trigger stale-resume failure -> clears affinity and rotates to another pool account
    await runner.closeIdleSession('conv-titled');
    failNextResume = true;
    await runner.runTurn({ conversationId: 'conv-titled', companionSessionId: null, prompt: 'Turn 3 stale fallback' });
    assert.equal(openedRequests.length, 3);
    const third = openedRequests[2];
    assert.equal(third.resumeExternalSessionId, undefined);
    assert.notEqual(third.geminiDir, first.geminiDir, `expected cleared affinity rotating away from ${first.geminiDir}`);

    // Fallback sessionName when conversation title is missing
    await runner.runTurn({ conversationId: 'conv-without-title-123456', companionSessionId: null, prompt: 'Turn 1' });
    assert.equal(openedRequests[3]?.sessionName, '[Distiller] conv-without');
  });

  it('gives direct AGY API provider (providerId) precedence over account pool and isolates geminiDir to api-home', async () => {
    const workspaceRoot = mkTempDir('mbot-agy-provider-ws-');
    const stateDir = path.join(workspaceRoot, '.mbot');
    const engineService = setupAgyPoolEngine(stateDir, workspaceRoot);
    const upserted = engineService.configStore.upsertAgyApiProvider({
      id: 'prov-1',
      name: 'Direct Gemini',
      apiKey: 'AIza-direct-key',
      baseUrl: 'https://gemini.example.test',
      enabled: true,
      models: [{ id: 'gemini-2.5-pro', enabled: true }],
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    });
    assert.equal(upserted.agyApiProviders?.length, 1);

    const smartRoutes: SmartRouteRecord[] = [
      {
        id: 'route-agy-direct',
        name: 'AGY Direct Route',
        strategy: 'ordered',
        sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro', providerId: 'prov-1', providerName: 'Direct Gemini' }],
        updatedAt: '2026-12-07T00:00:00.000Z',
      },
    ];

    const openedRequests: OpenPartnerSessionRequest[] = [];
    const brokerClient = {
      async openSession(req: OpenPartnerSessionRequest) {
        openedRequests.push(req);
        return makeFakeHandle(req);
      },
      async attachSession() {
        throw new Error('not live');
      },
    } as unknown as SessionRunnerBrokerClient;

    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => brokerClient,
      workspaceRoot,
      stateDir,
      engineService,
      getSettings: () => makeFakeSettings('route:route-agy-direct'),
      getSmartRoutes: () => smartRoutes,
    });

    await runner.runTurn({ conversationId: 'conv-direct', companionSessionId: null, prompt: 'Distill via direct provider' });
    assert.equal(openedRequests.length, 1);
    const req = openedRequests[0];
    assert.equal(req.geminiDir, path.join(stateDir, 'engines', 'antigravity', 'api-home', '.gemini'));
    assert.equal(req.appDataDir, 'antigravity-cli');
    assert.equal(req.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(req.extraEnv?.GEMINI_API_KEY, 'AIza-direct-key');
    assert.equal(req.extraEnv?.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example.test');
    assert.equal(req.artifact.subagentSpec.model, 'pro');
  });
});

describe('Pillar 1: buildScopeSessionRequest and buildManagedOpenSessionRequest sessionName passthrough', () => {
  it('forwards trimmed sessionName for primary conversations and managed child harnesses', () => {
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'architect', harness: 'claude-code' });
    const scopeReq = buildScopeSessionRequest({
      input: { partnerId: 'architect', cwd: '/tmp/ws' },
      sessionName: '  Primary Debug Thread  ',
      artifact,
      launchSpec: undefined,
      resumeExternalSessionId: undefined,
      permissionPolicy: 'auto-allow',
    });
    assert.equal(scopeReq.sessionName, 'Primary Debug Thread');

    const emptyScopeReq = buildScopeSessionRequest({
      input: { partnerId: 'architect', cwd: '/tmp/ws', sessionName: '   ' },
      artifact,
      launchSpec: undefined,
      resumeExternalSessionId: undefined,
      permissionPolicy: 'auto-allow',
    });
    assert.equal(emptyScopeReq.sessionName, undefined);

    const runRecord: ManagedHarnessRunRecord = {
      runId: 'run-1',
      parentConversationId: 'conv-1',
      parentThreadId: null,
      parentPartnerId: 'architect',
      daemonSessionId: 'ds-1',
      externalSessionId: null,
      harness: 'claude-code',
      role: 'scout',
      title: '  Inspect router contracts  ',
      cwd: '/tmp/ws',
      requestedModel: null,
      resolvedModel: 'auto/gemini-4-hydrogen',
      modelSource: 'harness-default',
      effortLevel: 'high',
      permissionMode: 'bypass',
      status: 'running',
      brokerManaged: true,
      prompt: 'Inspect router contracts',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: [],
      finalOutput: null,
      errorMessage: null,
      contextTokens: 0,
      startedAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      completedAt: null,
      durationMs: null,
      notifyOnComplete: false,
      completionNotifiedAt: null,
    };
    const managedReq = buildManagedOpenSessionRequest({
      initial: runRecord,
      input: { parentConversationId: 'conv-1', prompt: 'Inspect router contracts', role: 'scout' },
      artifact,
      sessionMode: 'custom-partner',
      useDefaultAgent: false,
      modelInfo: {
        harness: 'claude-code',
        requestedModel: null,
        resolvedModel: 'auto/gemini-4-hydrogen',
        modelSource: 'harness-default',
      },
    });
    assert.equal(managedReq.sessionName, 'Inspect router contracts');
  });

  it('prefers defaultCompanionModel over defaultAuxModel in BrokerCompanionSessionRunner and falls back to defaultAuxModel when unset', async () => {
    const wsDir = mkTempDir('comp-model-slot-ws-');
    const stateDir = mkTempDir('comp-model-slot-state-');
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const sessionStore = new CompanionSessionStore(store.db);

    const openedModels: Array<{ readonly harness: string; readonly model: string | undefined }> = [];
    let activeCompanionModel: string | null = 'claude-companion-dedicated';
    const brokerClient = {
      async openSession(req: OpenPartnerSessionRequest) {
        openedModels.push({ harness: req.artifact.harness, model: req.modelOverride });
        return makeFakeHandle(req, `ext-${openedModels.length}`);
      },
      async request() {
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => brokerClient,
      workspaceRoot: wsDir,
      stateDir,
      sessionStore,
      defaultHarness: 'claude-code',
      getSettings: () => ({
        ...makeFakeSettings('claude-aux-fallback'),
        defaultCompanionModel: activeCompanionModel,
      }),
    });

    const turn1 = await runner.runTurn({ conversationId: 'conv-comp-1', companionSessionId: null, prompt: 'turn 1' });
    assert.deepEqual(openedModels[0], { harness: 'claude-code', model: 'claude-companion-dedicated' });
    assert.equal(sessionStore.get('conv-comp-1')?.model, 'claude-companion-dedicated');

    activeCompanionModel = null;
    await runner.runTurn({ conversationId: 'conv-comp-1', companionSessionId: turn1.companionSessionId, prompt: 'turn 2' });
    assert.deepEqual(openedModels[1], { harness: 'claude-code', model: 'claude-aux-fallback' });
    assert.equal(sessionStore.get('conv-comp-1')?.model, 'claude-aux-fallback');
  });
});
