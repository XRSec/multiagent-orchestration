/**
 * Purpose: Unit and integration tests for provider-disambiguated routing, account pinning, and SQLite provenance persistence.
 * Context: Covers AGY API vs OAuth account pinning, multi-provider Claude routing, Smart Routes, codemode tools, and zero-secret persistence.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/managed-harness-provider-routing.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/orchestrator/*, ../src/db/managed-harness-store.ts, and ../src/engines/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  createCodemodeHarnessTools,
  type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type {
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  ManagedHarnessRunRecordSchema,
  SpawnManagedHarnessBodySchema,
  type StoredAntigravityToken,
} from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { resolveAccountAgyAuthPaths } from '../src/engines/agy-isolated-auth.ts';
import { resolveMbotAgyApiHomeDir } from '../src/engines/harness-runtime-isolation.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-helpers.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t38-routing-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.0.0"\n', { mode: 0o755 });
  return { root, stateDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createTestEngineService(sb: ReturnType<typeof createSandbox>): EngineService {
  return new EngineService({
    stateDir: sb.stateDir,
    workspaceRoot: sb.root,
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
    token: { access_token: '', token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

function createFakeBrokerClient() {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const client = {
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = request.daemonSessionId ?? request.sessionId ?? 'sess-fake';
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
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
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn-${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({
              kind: 'turn_started', sessionId, partnerId: request.artifact.partnerId,
              timestamp: new Date().toISOString(), turnId: tid, promptText: text,
            });
            state = 'idle';
            emit({
              kind: 'text_delta', sessionId, partnerId: request.artifact.partnerId,
              timestamp: new Date().toISOString(), turnId: tid, delta: `ok:${text}`,
            });
            emit({
              kind: 'turn_completed', sessionId, partnerId: request.artifact.partnerId,
              timestamp: new Date().toISOString(), turnId: tid, stopReason: 'end_turn',
            });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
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
    async listSessions() { return []; },
  } as unknown as SessionRunnerBrokerClient;
  return { client, openRequests };
}

describe('Managed harness provider-disambiguated routing, account pinning & provenance persistence', () => {
  it('disambiguates two AGY Gemini API providers sharing gemini-2.5-pro via providerId, prefix, and Smart Route without geminiDir', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertAgyApiProvider({
      id: 'agy-api-alpha',
      name: 'Alpha Gemini Relay',
      baseUrl: 'https://alpha-gemini.example.com',
      apiKey: 'secret-gemini-alpha-key',
      models: [{ id: 'gemini-2.5-pro', enabled: true, source: 'manual' }],
      enabled: true,
    });
    await engineService.upsertAgyApiProvider({
      id: 'agy-api-beta',
      name: 'Beta Gemini Relay',
      baseUrl: 'https://beta-gemini.example.com',
      apiKey: 'secret-gemini-beta-key',
      models: [{ id: 'gemini-2.5-pro', enabled: true, source: 'manual' }],
      enabled: true,
    });
    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'agy-beta-route',
      name: 'AGY Beta Route',
      strategy: 'ordered',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', providerId: 'agy-api-alpha' },
        { engine: 'agy', modelId: 'gemini-2.5-pro', providerId: 'agy-api-beta' },
      ],
    });
    // Disable alpha so route falls over to beta
    await engineService.toggleAgyApiProvider('agy-api-alpha', false);

    // 1. Explicit providerId on beta
    const byProvider = resolveManagedHarnessModelAndEnv({
      model: 'gemini-2.5-pro',
      providerId: 'agy-api-beta',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byProvider.harness, 'agy');
    assert.equal(byProvider.resolvedModel, 'gemini-2.5-pro');
    assert.equal(byProvider.providerId, 'agy-api-beta');
    assert.equal(byProvider.extraEnv?.GEMINI_API_KEY, 'secret-gemini-beta-key');
    assert.equal(byProvider.extraEnv?.GOOGLE_GEMINI_BASE_URL, 'https://beta-gemini.example.com');
    const expectedApiGeminiDir = resolveMbotAgyApiHomeDir(sb.stateDir);
    assert.equal(byProvider.geminiDir, expectedApiGeminiDir);
    assert.equal(byProvider.agyAccountId, undefined);
    assert.equal(byProvider.appDataDir, 'antigravity-cli');
    assert.equal(byProvider.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');

    // 2. Re-enable alpha and disambiguate both via <providerId>:<modelId>
    await engineService.toggleAgyApiProvider('agy-api-alpha', true);
    const byPrefixAlpha = resolveManagedHarnessModelAndEnv({
      model: 'agy-api-alpha:gemini-2.5-pro',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byPrefixAlpha.harness, 'agy');
    assert.equal(byPrefixAlpha.resolvedModel, 'gemini-2.5-pro');
    assert.equal(byPrefixAlpha.providerId, 'agy-api-alpha');
    assert.equal(byPrefixAlpha.extraEnv?.GEMINI_API_KEY, 'secret-gemini-alpha-key');
    assert.equal(byPrefixAlpha.extraEnv?.GOOGLE_GEMINI_BASE_URL, 'https://alpha-gemini.example.com');
    assert.equal(byPrefixAlpha.geminiDir, expectedApiGeminiDir);
    assert.equal(byPrefixAlpha.agyAccountId, undefined);

    // 3. Explicit routeId (with and without route: prefix)
    await engineService.toggleAgyApiProvider('agy-api-alpha', false);
    const byRouteId = resolveManagedHarnessModelAndEnv({
      routeId: 'agy-beta-route',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byRouteId.harness, 'agy');
    assert.equal(byRouteId.resolvedModel, 'gemini-2.5-pro');
    assert.equal(byRouteId.providerId, 'agy-api-beta');
    assert.equal(byRouteId.extraEnv?.GEMINI_API_KEY, 'secret-gemini-beta-key');
    assert.equal(byRouteId.geminiDir, expectedApiGeminiDir);

    const byPrefixedRouteId = resolveManagedHarnessModelAndEnv({
      routeId: 'route:agy-beta-route',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byPrefixedRouteId.providerId, 'agy-api-beta');
    assert.equal(byPrefixedRouteId.requestedModel, 'route:agy-beta-route');
  });

  it('disambiguates two Claude Code providers sharing claude-sonnet-4-5 even when Provider A is globally active', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertClaudeProvider({
      id: 'provider-a',
      name: 'Provider A',
      baseUrl: 'https://claude-a.example.com',
      authToken: 'tok-provider-a',
      modelSlots: { defaultModel: 'claude-sonnet-4-5', subagentModel: 'claude-haiku-4-5' },
      activate: true,
    });
    await engineService.upsertClaudeProvider({
      id: 'provider-b',
      name: 'Provider B',
      baseUrl: 'https://claude-b.example.com',
      authToken: 'tok-provider-b',
      modelSlots: { defaultModel: 'claude-sonnet-4-5', subagentModel: 'claude-sonnet-4-5' },
      activate: false,
    });
    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'claude-b-route',
      name: 'Claude B Route',
      strategy: 'ordered',
      sources: [{ engine: 'claude-code', modelId: 'claude-sonnet-4-5', providerId: 'provider-b' }],
    });

    // 1. Explicit providerId without harness or model uses Provider B's slot & env
    const byProviderOnly = resolveManagedHarnessModelAndEnv({
      providerId: 'provider-b',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byProviderOnly.harness, 'claude-code');
    assert.equal(byProviderOnly.modelSource, 'provider-slot');
    assert.equal(byProviderOnly.resolvedModel, 'claude-sonnet-4-5');
    assert.equal(byProviderOnly.providerId, 'provider-b');
    assert.equal(byProviderOnly.extraEnv?.ANTHROPIC_BASE_URL, 'https://claude-b.example.com');
    assert.equal(byProviderOnly.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-provider-b');

    // 2. <providerId>:<modelId> prefix with explicit override check
    const byPrefix = resolveManagedHarnessModelAndEnv({
      model: 'provider-b:claude-sonnet-4-5',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byPrefix.harness, 'claude-code');
    assert.equal(byPrefix.resolvedModel, 'claude-sonnet-4-5');
    assert.equal(byPrefix.providerId, 'provider-b');
    assert.equal(byPrefix.extraEnv?.ANTHROPIC_BASE_URL, 'https://claude-b.example.com');
    assert.equal(byPrefix.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-provider-b');

    // 3. Smart Route targeting inactive Provider B succeeds when Provider A is active
    const byRoute = resolveManagedHarnessModelAndEnv({
      routeId: 'claude-b-route',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(byRoute.harness, 'claude-code');
    assert.equal(byRoute.resolvedModel, 'claude-sonnet-4-5');
    assert.equal(byRoute.providerId, 'provider-b');
    assert.equal(byRoute.extraEnv?.ANTHROPIC_BASE_URL, 'https://claude-b.example.com');
    assert.equal(byRoute.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-provider-b');

    // 4. Default resolution without providerId records activeClaudeProviderId ('provider-a')
    const activeDefault = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      smartRoutes: [],
      engineService,
    });
    assert.equal(activeDefault.providerId, 'provider-a');
    assert.equal(activeDefault.extraEnv?.ANTHROPIC_BASE_URL, 'https://claude-a.example.com');

    // 5. Full ManagedHarnessManager spawn + SQLite persistence for Provider B while Provider A is active
    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    const managedStore = new ManagedHarnessStore(sqliteStore.db);
    const nowIso = new Date().toISOString();
    sqliteStore.createConversation({
      id: 'conv-claude-b', kind: 'dm', replyMode: 'all', title: 'Claude B', cwd: sb.root, keepAlive: false,
      members: [], createdAt: nowIso, updatedAt: nowIso,
    });
    const fakeBroker = createFakeBrokerClient();
    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: sb.root,
      getBrokerClient: async () => fakeBroker.client,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? nowIso, ...ev }),
      engineService,
      getSmartRoutes: () => routeStore.listRoutes(),
    });
    const runB = await manager.spawnManagedHarness({
      parentConversationId: 'conv-claude-b',
      providerId: 'provider-b',
      model: 'claude-sonnet-4-5',
      prompt: 'Use Provider B even while Provider A is active',
      wait: true,
    });
    assert.equal(runB.harness, 'claude-code');
    assert.equal(runB.providerId, 'provider-b');
    assert.equal(runB.agyAccountId, null);
    assert.equal(runB.geminiDir, null);
    assert.equal(fakeBroker.openRequests[0]?.extraEnv?.ANTHROPIC_BASE_URL, 'https://claude-b.example.com');
    assert.equal(fakeBroker.openRequests[0]?.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-provider-b');
  });

  it('pins AGY OAuth accountId / geminiDir / appDataDir and persists zero-secret provenance across store reload & config change', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    const pool = engineService.agyAccountPool;
    const ultra = pool.upsertImportedAccount(
      { token: makeOAuthToken('1//ultra-secret', 'ultra@example.com'), subscriptionTier: 'Google AI Ultra' },
      { setDefault: true },
    ).account;
    const student = pool.upsertImportedAccount(
      { token: makeOAuthToken('1//student-secret', 'student@example.com'), subscriptionTier: 'Google AI Student Pro' },
    ).account;
    pool.updateAllocations({
      strategy: 'model-weighted',
      accounts: [
        { id: ultra.id, plan: 'ultra', modelWeights: { neon: 5, hydrogen: 1 } },
        { id: student.id, plan: 'student-pro', modelWeights: { neon: 1, hydrogen: 5 } },
      ],
    });

    // T37 model-weighted selection without explicit accountId
    const weighted = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      smartRoutes: [],
      engineService,
    });
    assert.equal(weighted.providerId, 'antigravity-oauth');
    assert.equal(weighted.agyAccountId, student.id);
    assert.equal(weighted.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, student.id).geminiDir);
    assert.equal(weighted.appDataDir, 'antigravity-cli');

    // Explicit accountId override pins ultra
    const pinned = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      accountId: ultra.id,
      smartRoutes: [],
      engineService,
    });
    assert.equal(pinned.providerId, 'antigravity-oauth');
    assert.equal(pinned.agyAccountId, ultra.id);
    assert.equal(pinned.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, ultra.id).geminiDir);
    assert.equal(pinned.appDataDir, 'antigravity-cli');

    // Full manager spawn + SQLite provenance persistence + zero secrets + reload survival
    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    const managedStore = new ManagedHarnessStore(sqliteStore.db);
    const nowIso = new Date().toISOString();
    sqliteStore.createConversation({
      id: 'conv-t38', kind: 'dm', replyMode: 'all', title: 'T38 Routing', cwd: sb.root, keepAlive: false,
      members: [], createdAt: nowIso, updatedAt: nowIso,
    });
    const fakeBroker = createFakeBrokerClient();
    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: sb.root,
      getBrokerClient: async () => fakeBroker.client,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? nowIso, ...ev }),
      engineService,
    });

    const oauthRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t38',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      accountId: ultra.id,
      prompt: 'Run with pinned ultra OAuth account',
      wait: true,
    });
    assert.equal(oauthRun.status, 'completed');
    assert.equal(oauthRun.providerId, 'antigravity-oauth');
    assert.equal(oauthRun.agyAccountId, ultra.id);
    assert.equal(oauthRun.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, ultra.id).geminiDir);
    assert.equal(fakeBroker.openRequests[0]?.geminiDir, oauthRun.geminiDir);
    assert.equal(fakeBroker.openRequests[0]?.appDataDir, 'antigravity-cli');
    assert.ok(ManagedHarnessRunRecordSchema.safeParse(oauthRun).success);

    // Also spawn an AGY API provider run to verify zero secrets stored in SQLite
    await engineService.upsertAgyApiProvider({
      id: 'agy-api-secret-test',
      name: 'Secret Test Relay',
      baseUrl: 'https://secret-relay.example.com',
      apiKey: 'sk-super-secret-gemini-key-999',
      enabled: true,
    });
    const apiRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-t38',
      model: 'agy-api-secret-test:gemini-2.5-pro',
      prompt: 'Run with AGY API provider',
      wait: true,
    });
    const expectedApiHomeGeminiDir = resolveMbotAgyApiHomeDir(sb.stateDir);
    assert.equal(apiRun.providerId, 'agy-api-secret-test');
    assert.equal(apiRun.agyAccountId, null);
    assert.equal(apiRun.geminiDir, expectedApiHomeGeminiDir);
    assert.equal(fakeBroker.openRequests[1]?.geminiDir, expectedApiHomeGeminiDir);
    assert.equal(fakeBroker.openRequests[1]?.appDataDir, 'antigravity-cli');
    assert.equal(fakeBroker.openRequests[1]?.extraEnv?.GEMINI_API_KEY, 'sk-super-secret-gemini-key-999');

    // Mutate provider config / delete provider and reopen store on same SQLite DB
    await engineService.deleteAgyApiProvider('agy-api-secret-test');
    const reopenedDb = new DatabaseSync(sb.dbPath);
    const rawRows = reopenedDb.prepare('SELECT * FROM managed_harness_runs').all();
    const rawDump = JSON.stringify(rawRows);
    assert.equal(rawDump.includes('sk-super-secret-gemini-key-999'), false);
    assert.equal(rawDump.includes('1//ultra-secret'), false);

    const reloadedStore = new ManagedHarnessStore(reopenedDb);
    const reloadedOAuth = reloadedStore.getRun(oauthRun.runId);
    const reloadedApi = reloadedStore.getRun(apiRun.runId);
    assert.equal(reloadedOAuth?.providerId, 'antigravity-oauth');
    assert.equal(reloadedOAuth?.agyAccountId, ultra.id);
    assert.equal(reloadedOAuth?.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, ultra.id).geminiDir);
    assert.equal(reloadedApi?.providerId, 'agy-api-secret-test');
    assert.equal(reloadedApi?.agyAccountId, null);
    assert.equal(reloadedApi?.geminiDir, expectedApiHomeGeminiDir);
    reopenedDb.close();
  });

  it('migrates legacy managed_harness_runs tables idempotently and forwards providerId/routeId/accountId via codemode tools', async () => {
    // 1. Legacy schema migration test
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec(`
      CREATE TABLE managed_harness_runs (
        run_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_partner_id TEXT NOT NULL,
        daemon_session_id TEXT NOT NULL,
        external_session_id TEXT,
        harness TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        requested_model TEXT,
        resolved_model TEXT NOT NULL,
        model_source TEXT NOT NULL,
        effort_level TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_managed INTEGER NOT NULL DEFAULT 1,
        prompt TEXT NOT NULL,
        thinking_buffer TEXT NOT NULL DEFAULT '',
        text_buffer TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        final_output TEXT,
        error_message TEXT,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER
      );
    `);
    const store1 = new ManagedHarnessStore(legacyDb);
    const store2 = new ManagedHarnessStore(legacyDb);
    const cols = (legacyDb.prepare('PRAGMA table_info(managed_harness_runs)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes('provider_id'));
    assert.ok(cols.includes('agy_account_id'));
    assert.ok(cols.includes('gemini_dir'));
    assert.ok(store1 && store2);
    legacyDb.close();

    // 2. Codemode harness-tools forwarding + trimming + schema validation
    const forwarded: Array<Record<string, unknown>> = [];
    const tools = createCodemodeHarnessTools({
      async spawnHarness(input) {
        forwarded.push({ ...input });
        return {
          runId: 'run-1', daemonSessionId: 'ds-1', harness: input.harness ?? 'claude-code',
          role: input.role ?? 'worker', title: input.title ?? 'title',
          resolvedModel: input.model ?? 'claude-sonnet-4-5', modelSource: 'explicit',
          status: 'completed', brokerManaged: true,
        };
      },
      async waitHarnesses() { return []; },
      async listHarnesses() { return []; },
      async readHarness() { throw new Error('unused'); },
      async steerHarness() { return { runId: 'run-1', ok: true, outcome: 'injected' }; },
      async abortHarness() { return { runId: 'run-1', ok: true, status: 'aborted' }; },
    });

    await tools.spawn_harness({
      prompt: 'Execute task',
      providerId: '  provider-b  ',
      routeId: '  my-route  ',
      accountId: '   ',
    });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].providerId, 'provider-b');
    assert.equal(forwarded[0].routeId, 'my-route');
    assert.equal('accountId' in forwarded[0], false);

    const parsedBody = SpawnManagedHarnessBodySchema.parse({
      prompt: 'Check schema',
      providerId: '  provider-b ',
      routeId: ' route:r1 ',
      accountId: ' acc-1 ',
    });
    assert.equal(parsedBody.providerId, 'provider-b');
    assert.equal(parsedBody.routeId, 'route:r1');
    assert.equal(parsedBody.accountId, 'acc-1');
  });
});
