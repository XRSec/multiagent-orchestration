/**
 * Purpose: Track T38 Pillar 2 unit & integration tests for provider-disambiguated routing, route+harness filtering, explicit provider errors, and provenance persistence.
 * Context: Tests colon-containing providerIds (`agy-api:*`, `claude:*`, `imported:*`), Smart Route cross-harness filtering, strict error on missing/disabled providerId, OAuth pinning, and codemode DTO provenance.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t38-provider-routing.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/orchestrator/*, ../src/db/managed-harness-store.ts, and ../src/engines/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { CODEMODE_TOOL_DESCRIPTOR } from '@multiagent/agent-bridge';
import type {
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { StoredAntigravityToken } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { resolveAccountAgyAuthPaths } from '../src/engines/agy-isolated-auth.ts';
import { resolveMbotAgyApiHomeDir } from '../src/engines/harness-runtime-isolation.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { resolveEngineExtraEnvWithProvider } from '../src/engines/model-harness-router.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import {
  resolveManagedHarnessModelAndEnv,
  toManagedReadResult,
  toManagedSpawnResult,
  toManagedWaitSummary,
} from '../src/orchestrator/managed-harness-helpers.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't38-routing-'));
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

describe('T38 provider-disambiguated routing, colon providerIds, and strict guards', () => {
  it('disambiguates colon-containing AGY API providerIds sharing gemini-2.5-pro', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertAgyApiProvider({
      id: 'agy-api:alpha-11111111',
      name: 'Alpha Gemini',
      baseUrl: 'https://alpha-colon.example.com',
      apiKey: 'sk-alpha-colon',
      models: [{ id: 'gemini-2.5-pro', enabled: true, source: 'manual' }],
      enabled: true,
    });
    await engineService.upsertAgyApiProvider({
      id: 'agy-api:beta-22222222',
      name: 'Beta Gemini',
      baseUrl: 'https://beta-colon.example.com',
      apiKey: 'sk-beta-colon',
      models: [{ id: 'gemini-2.5-pro', enabled: true, source: 'manual' }],
      enabled: true,
    });

    const viaPrefixAlpha = resolveManagedHarnessModelAndEnv({
      model: 'agy-api:alpha-11111111:gemini-2.5-pro',
      smartRoutes: [],
      engineService,
    });
    assert.equal(viaPrefixAlpha.harness, 'agy');
    assert.equal(viaPrefixAlpha.providerId, 'agy-api:alpha-11111111');
    assert.equal(viaPrefixAlpha.resolvedModel, 'gemini-2.5-pro');
    assert.equal(viaPrefixAlpha.extraEnv?.GEMINI_API_KEY, 'sk-alpha-colon');
    assert.equal(viaPrefixAlpha.extraEnv?.GOOGLE_GEMINI_BASE_URL, 'https://alpha-colon.example.com');
    assert.equal(viaPrefixAlpha.geminiDir, resolveMbotAgyApiHomeDir(sb.stateDir));
    assert.equal(viaPrefixAlpha.agyAccountId, undefined);
    assert.equal(viaPrefixAlpha.appDataDir, 'antigravity-cli');

    const viaProviderBeta = resolveManagedHarnessModelAndEnv({
      providerId: 'agy-api:beta-22222222',
      model: 'gemini-2.5-pro',
      smartRoutes: [],
      engineService,
    });
    assert.equal(viaProviderBeta.harness, 'agy');
    assert.equal(viaProviderBeta.providerId, 'agy-api:beta-22222222');
    assert.equal(viaProviderBeta.resolvedModel, 'gemini-2.5-pro');
    assert.equal(viaProviderBeta.extraEnv?.GEMINI_API_KEY, 'sk-beta-colon');
    assert.equal(viaProviderBeta.extraEnv?.GOOGLE_GEMINI_BASE_URL, 'https://beta-colon.example.com');
  });

  it('disambiguates colon-containing Claude providerIds (claude:*, imported:*) even when another provider is active', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertClaudeProvider({
      id: 'claude:relay-a-11111111',
      name: 'Relay A',
      baseUrl: 'https://relay-a.example.com',
      authToken: 'tok-relay-a',
      modelSlots: { defaultModel: 'claude-sonnet-4-6', subagentModel: 'claude-sonnet-4-6' },
      activate: true,
    });
    await engineService.upsertClaudeProvider({
      id: 'claude:relay-b-22222222',
      name: 'Relay B',
      baseUrl: 'https://relay-b.example.com',
      authToken: 'tok-relay-b',
      modelSlots: { defaultModel: 'claude-sonnet-4-6', subagentModel: 'claude-sonnet-4-6' },
      activate: false,
    });
    await engineService.upsertClaudeProvider({
      id: 'imported:cc-switch-1',
      name: 'Imported Switch',
      baseUrl: 'https://imported.example.com',
      authToken: 'tok-imported',
      modelSlots: { defaultModel: 'claude-sonnet-4-6' },
      activate: false,
    });
    // Keep relay-a globally active
    await engineService.activateClaudeProvider('claude:relay-a-11111111');

    const byProviderB = resolveManagedHarnessModelAndEnv({
      providerId: 'claude:relay-b-22222222',
      model: 'claude-sonnet-4-6',
      smartRoutes: [],
      engineService,
    });
    assert.equal(byProviderB.harness, 'claude-code');
    assert.equal(byProviderB.providerId, 'claude:relay-b-22222222');
    assert.equal(byProviderB.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(byProviderB.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay-b.example.com');
    assert.equal(byProviderB.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-relay-b');

    const byPrefixB = resolveManagedHarnessModelAndEnv({
      model: 'claude:relay-b-22222222:claude-sonnet-4-6',
      smartRoutes: [],
      engineService,
    });
    assert.equal(byPrefixB.providerId, 'claude:relay-b-22222222');
    assert.equal(byPrefixB.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(byPrefixB.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay-b.example.com');

    const byImportedPrefix = resolveManagedHarnessModelAndEnv({
      model: 'imported:cc-switch-1:claude-sonnet-4-6',
      smartRoutes: [],
      engineService,
    });
    assert.equal(byImportedPrefix.providerId, 'imported:cc-switch-1');
    assert.equal(byImportedPrefix.extraEnv?.ANTHROPIC_BASE_URL, 'https://imported.example.com');
  });

  it('throws clear error when explicit providerId is missing, disabled, or incompatible with target harness', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertAgyApiProvider({
      id: 'agy-api:disabled-33333333',
      name: 'Disabled AGY',
      baseUrl: 'https://disabled.example.com',
      apiKey: 'sk-disabled',
      enabled: false,
    });
    await engineService.upsertClaudeProvider({
      id: 'claude:active-11111111',
      name: 'Active Claude',
      baseUrl: 'https://active-claude.example.com',
      authToken: 'tok-active',
      activate: true,
    });

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'agy',
        providerId: 'agy-api:disabled-33333333',
        model: 'gemini-2.5-pro',
        smartRoutes: [],
        engineService,
      }),
      /Explicit provider "agy-api:disabled-33333333" is unavailable or disabled for harness "agy"/,
    );

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        model: 'agy-api:disabled-33333333:gemini-2.5-pro',
        smartRoutes: [],
        engineService,
      }),
      /Explicit provider "agy-api:disabled-33333333" is unavailable or disabled for harness "agy"/,
    );

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'agy',
        model: 'agy-api:nonexistent-9999:gemini-2.5-pro',
        smartRoutes: [],
        engineService,
      }),
      /Explicit provider "agy-api:nonexistent-9999" is unavailable or disabled for harness "agy"/,
    );

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'claude-code',
        providerId: 'claude:missing-44444444',
        model: 'claude-sonnet-4-6',
        smartRoutes: [],
        engineService,
      }),
      /Explicit provider "claude:missing-44444444" is unavailable or disabled for harness "claude-code"/,
    );

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'agy',
        providerId: 'claude:active-11111111',
        smartRoutes: [],
        engineService,
      }),
      /Explicit provider "claude:active-11111111" is unavailable or disabled for harness "agy"/,
    );

    assert.equal(resolveEngineExtraEnvWithProvider(engineService, 'claude-code', 'claude:missing-44444444'), undefined);
  });

  it('filters Smart Route sources by explicit harness and rejects routes with no matching harness source', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    await engineService.upsertClaudeProvider({
      id: 'claude:main-11111111',
      name: 'Claude Main',
      baseUrl: 'https://claude-main.example.com',
      authToken: 'tok-main',
      activate: true,
    });
    await engineService.upsertAgyApiProvider({
      id: 'agy-api:disabled-11111111',
      name: 'Disabled AGY',
      baseUrl: 'https://disabled-agy.example.com',
      apiKey: 'sk-disabled',
      enabled: false,
    });
    await engineService.upsertAgyApiProvider({
      id: 'agy-api:live-22222222',
      name: 'Live AGY',
      baseUrl: 'https://live-agy.example.com',
      apiKey: 'sk-live',
      enabled: true,
    });

    const routeStore = new SmartRouteStore(sb.stateDir);
    routeStore.upsertRoute({
      id: 'mixed-route',
      name: 'Mixed Route',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'claude:main-11111111' },
        { engine: 'agy', modelId: 'gemini-2.5-pro', providerId: 'agy-api:disabled-11111111' },
        { engine: 'agy', modelId: 'gemini-2.5-flash', providerId: 'agy-api:live-22222222' },
      ],
    });
    routeStore.upsertRoute({
      id: 'claude-only',
      name: 'Claude Only',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6', providerId: 'claude:main-11111111' },
      ],
    });

    const agyRouted = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      routeId: 'mixed-route',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(agyRouted.harness, 'agy');
    assert.equal(agyRouted.providerId, 'agy-api:live-22222222');
    assert.equal(agyRouted.resolvedModel, 'gemini-2.5-flash');
    assert.equal(agyRouted.extraEnv?.GEMINI_API_KEY, 'sk-live');

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'agy',
        model: 'route:claude-only',
        smartRoutes: routeStore.listRoutes(),
        engineService,
      }),
      /Smart Route "route:claude-only" has no available source for harness "agy"/,
    );
  });

  it('pins AGY OAuth accountId + geminiDir across reload, persists SQLite provenance, and exposes provenance in codemode results/descriptor', async () => {
    const sb = createSandbox();
    const engineService = createTestEngineService(sb);
    const accA = engineService.agyAccountPool.upsertImportedAccount(
      { token: makeOAuthToken('1//secret-a', 'a@example.com'), subscriptionTier: 'Google AI Ultra' },
      { setDefault: true },
    ).account;
    const accB = engineService.agyAccountPool.upsertImportedAccount(
      { token: makeOAuthToken('1//secret-b', 'b@example.com'), subscriptionTier: 'Google AI Pro' },
    ).account;

    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    const managedStore = new ManagedHarnessStore(sqliteStore.db);
    const nowIso = new Date().toISOString();
    sqliteStore.createConversation({
      id: 'conv-pin', kind: 'dm', replyMode: 'all', title: 'Pin', cwd: sb.root, keepAlive: false,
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

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-pin',
      harness: 'agy',
      model: 'gemini-2.5-pro',
      accountId: accB.id,
      prompt: 'Pinned account check',
      wait: true,
    });
    const expectedGeminiDir = resolveAccountAgyAuthPaths(sb.stateDir, accB.id).geminiDir;
    assert.equal(run.providerId, 'antigravity-oauth');
    assert.equal(run.agyAccountId, accB.id);
    assert.equal(run.geminiDir, expectedGeminiDir);
    assert.equal(fakeBroker.openRequests[0]?.geminiDir, expectedGeminiDir);
    assert.equal(fakeBroker.openRequests[0]?.appDataDir, 'antigravity-cli');

    const spawnDto = toManagedSpawnResult(run);
    const waitDto = toManagedWaitSummary(run);
    const readDto = toManagedReadResult(run, 5, 200, 200);
    assert.equal(spawnDto.providerId, 'antigravity-oauth');
    assert.equal(spawnDto.agyAccountId, accB.id);
    assert.equal(spawnDto.geminiDir, expectedGeminiDir);
    assert.equal(waitDto.providerId, 'antigravity-oauth');
    assert.equal(waitDto.agyAccountId, accB.id);
    assert.equal(waitDto.geminiDir, expectedGeminiDir);
    assert.equal(readDto.providerId, 'antigravity-oauth');
    assert.equal(readDto.agyAccountId, accB.id);
    assert.equal(readDto.geminiDir, expectedGeminiDir);

    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /providerId\?/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /routeId\?/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /accountId\?/);

    // Mutate pool default & delete accA, then reload from SQLite and verify pinned provenance survives without secrets
    engineService.agyAccountPool.deleteAccount(accA.id);
    const reopenedDb = new DatabaseSync(sb.dbPath);
    const reopenedStore = new ManagedHarnessStore(reopenedDb);
    const reloaded = reopenedStore.getRun(run.runId);
    assert.equal(reloaded?.providerId, 'antigravity-oauth');
    assert.equal(reloaded?.agyAccountId, accB.id);
    assert.equal(reloaded?.geminiDir, expectedGeminiDir);
    assert.equal(JSON.stringify(reloaded).includes('1//secret-b'), false);
    reopenedDb.close();
  });
});
