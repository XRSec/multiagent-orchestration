/**
 * Purpose: Unit and HTTP E2E tests for Track T81 strict Claude Code availability guard and legacy AGY fallback.
 * Context: Verifies zero ~/.claude/settings.json leak when disabled, graceful AGY fallback for legacy sessions, and 409 CLAUDE_PROVIDER_DISABLED on explicit Claude requests.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t81-claude-availability-guard.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  CLAUDE_PROVIDER_DISABLED_CODE,
  ClaudeProviderDisabledError,
  EngineService,
  createMbotDaemon,
  isClaudeHarnessEnabledInConfig,
  isExplicitClaudeModelId,
  resolveAvailableHarnessOrThrow,
  resolveScopeRuntimeModelAndEnv,
  type CatalogModelEntry,
} from '../src/index.ts';
import { resolveEffectiveMemberHarness } from '../src/orchestrator/conversation-runtime-helpers.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-routing.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createSandbox(prefix = 'mbot-t81-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.0"\n', { mode: 0o755 });
  return { root, stateDir, partnersDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createFakeAdapter(harness: HarnessId, openedRequests: OpenPartnerSessionRequest[]): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openedRequests.push(request);
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${openedRequests.length}`;
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        const stamped = {
          ...ev,
          seq: ++seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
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
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${seq + 1}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({ kind: 'turn_started', turnId, promptText: input.text });
            state = 'idle';
            emit({ kind: 'text_delta', turnId, delta: `ok:${harness}` });
            emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn' });
          });
          return { turnId };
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

describe('Track T81: Claude availability guard & zero settings.json leak', () => {
  it('isClaudeHarnessEnabledInConfig enforces activeClaudeProviderId or claudeOverride', () => {
    assert.equal(isClaudeHarnessEnabledInConfig({ claudeProviders: [], activeClaudeProviderId: null, claudeOverride: null }), false);
    assert.equal(
      isClaudeHarnessEnabledInConfig({
        claudeProviders: [{ id: 'p1', name: 'P1', providerKind: 'custom', source: 'manual', updatedAt: new Date().toISOString() }],
        activeClaudeProviderId: null,
        claudeOverride: null,
      }),
      false,
    );
    assert.equal(
      isClaudeHarnessEnabledInConfig({
        claudeProviders: [{ id: 'p1', name: 'P1', providerKind: 'custom', source: 'manual', updatedAt: new Date().toISOString() }],
        activeClaudeProviderId: 'missing',
        claudeOverride: null,
      }),
      false,
    );
    assert.equal(
      isClaudeHarnessEnabledInConfig({
        claudeProviders: [{ id: 'p1', name: 'P1', providerKind: 'custom', source: 'manual', updatedAt: new Date().toISOString() }],
        activeClaudeProviderId: 'p1',
        claudeOverride: null,
      }),
      true,
    );
    assert.equal(
      isClaudeHarnessEnabledInConfig({
        claudeProviders: [],
        activeClaudeProviderId: null,
        claudeOverride: { source: 'snippet', updatedAt: new Date().toISOString() },
      }),
      true,
    );
  });

  it('isExplicitClaudeModelId classifies Claude slugs, aliases, provider prefixes, and catalog entries', () => {
    const catalog: CatalogModelEntry[] = [
      { id: 'custom-claude-relay', name: 'Relay', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true },
      { id: 'gemini-custom', name: 'Gemini', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true },
    ];
    assert.equal(isExplicitClaudeModelId('claude-sonnet-4-6'), true);
    assert.equal(isExplicitClaudeModelId('claude/opus'), true);
    assert.equal(isExplicitClaudeModelId('opus'), true);
    assert.equal(isExplicitClaudeModelId('haiku'), true);
    assert.equal(isExplicitClaudeModelId('fable'), true);
    assert.equal(isExplicitClaudeModelId('anthropic/claude-3-7-sonnet'), true);
    assert.equal(isExplicitClaudeModelId('claude:p1:model'), true);
    assert.equal(isExplicitClaudeModelId('imported:cc:model'), true);
    assert.equal(isExplicitClaudeModelId('cc-switch:1:model'), true);
    assert.equal(isExplicitClaudeModelId('custom-claude-relay', catalog), true);

    assert.equal(isExplicitClaudeModelId('route:auto'), false);
    assert.equal(isExplicitClaudeModelId('gemini-2.5-pro'), false);
    assert.equal(isExplicitClaudeModelId('gemini-custom', catalog), false);
    assert.equal(isExplicitClaudeModelId(null), false);
    assert.equal(isExplicitClaudeModelId('   '), false);
  });

  it('EngineService never leaks ~/.claude/settings.json env or Claude models when disabled', async () => {
    const sb = createSandbox('mbot-t81-leak-');
    const claudeDir = path.join(sb.root, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://host-leak.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-host-secret-leak',
          ANTHROPIC_MODEL: 'claude-opus-4-6',
        },
      }),
    );

    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      claudeProbePaths: { claudeSettingsPath: path.join(claudeDir, 'settings.json') },
      probeAgyModelsFn: async () => ({
        subscriptionTier: 'Pro',
        agyModes: ['default'],
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true }],
      }),
      probeClaudeModelsFn: async () => [
        { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true },
      ],
    });

    assert.equal(svc.isClaudeHarnessAvailable(), false);
    assert.equal(svc.getExtraEnv('claude-code'), undefined);
    const cachedCatalog = svc.getCachedModelsCatalog();
    assert.equal(cachedCatalog.models.filter((m) => m.engine === 'claude-code').length, 0);
    const liveCatalog = await svc.getModelsCatalog({ refresh: true });
    assert.equal(liveCatalog.models.filter((m) => m.engine === 'claude-code').length, 0);
    assert.equal(liveCatalog.models.some((m) => m.engine === 'agy'), true);

    const status = await svc.getEnginesStatus({ refresh: true });
    assert.equal(status.claude.loggedIn, false);
    assert.equal(status.claude.authSource, 'unauthenticated');
    assert.equal(status.claude.endpointUrl, null);
    assert.equal(status.claude.maskedApiKey, null);
  });

  it('EngineService discards stale persisted engines-cache.json Claude models and status when no Claude provider is configured', async () => {
    const sb = createSandbox('mbot-t81-stale-cache-');
    const claudeDir = path.join(sb.root, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://host-leak.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-host-secret-leak',
          ANTHROPIC_MODEL: 'auto/gemini-4-hydrogen[1m]',
        },
      }),
    );

    const staleCachePayload = (version: number) => ({
      catalogSchemaVersion: version,
      status: {
        agy: { engine: 'agy', binaryPath: path.join(sb.binDir, 'agy'), customPath: null, isCustomPath: false, installed: true, version: '1.5.22', loggedIn: false, authSource: 'unauthenticated', email: null, subscriptionTier: null, quotaGroups: [], checkedAt: new Date().toISOString() },
        claude: { engine: 'claude-code', binaryPath: path.join(sb.binDir, 'claude'), customPath: null, isCustomPath: false, installed: true, version: '2.1.0', loggedIn: true, authSource: 'default', email: null, subscriptionTier: null, endpointUrl: 'https://host-leak.example.com', maskedApiKey: 'sk-ho***leak', quotaGroups: [], checkedAt: new Date().toISOString() },
      },
      catalog: {
        models: [
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true, enabled: true },
          { id: 'auto/gemini-4-hydrogen[1m]', name: 'Gemini 4 Hydrogen', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true, enabled: true },
        ],
        agyModes: ['default'],
        fetchedAt: new Date().toISOString(),
        fromCache: false,
      },
    });

    for (const schemaVersion of [3, 4]) {
      fs.writeFileSync(path.join(sb.stateDir, 'engines-cache.json'), JSON.stringify(staleCachePayload(schemaVersion)));
      const svc = new EngineService({
        stateDir: sb.stateDir,
        workspaceRoot: sb.root,
        binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(claudeDir, 'settings.json') },
        probeAgyModelsFn: async () => ({
          subscriptionTier: 'Pro',
          agyModes: ['default'],
          models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true }],
        }),
      });

      const cached = svc.getCachedModelsCatalog();
      assert.equal(cached.models.filter((m) => m.engine === 'claude-code').length, 0);

      const coldCatalog = await svc.getModelsCatalog({ refresh: false });
      assert.equal(coldCatalog.models.filter((m) => m.engine === 'claude-code').length, 0);
      assert.equal(coldCatalog.models.some((m) => m.engine === 'agy' && m.id === 'gemini-4-hydrogen'), true);

      const coldStatus = await svc.getEnginesStatus({ refresh: false });
      assert.equal(coldStatus.claude.loggedIn, false);
      assert.equal(coldStatus.claude.authSource, 'unauthenticated');
      assert.equal(coldStatus.claude.endpointUrl, null);
      assert.equal(coldStatus.claude.maskedApiKey, null);
    }
  });

  it('resolveEffectiveMemberHarness & resolveAvailableHarnessOrThrow fall back to agy for legacy sessions and throw 409 for explicit Claude models or unready AGY', () => {
    const disabledWithAgy = { isClaudeHarnessAvailable: () => false, hasReadyAgyCredential: () => true };
    const disabledNoAgy = { isClaudeHarnessAvailable: () => false, hasReadyAgyCredential: () => false };
    const member = { conversationId: 'c1', partnerId: 'default', harness: 'claude-code' as const, role: 'lead' as const, position: 0, lastSeenSeq: 0 };

    assert.equal(
      resolveEffectiveMemberHarness({
        member,
        hasExplicitMemberHarness: false,
        engineService: disabledWithAgy,
        fallbackHarness: 'agy',
      }),
      'agy',
    );
    assert.equal(
      resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledWithAgy, fallbackHarness: 'agy' }),
      'agy',
    );
    assert.throws(
      () => resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledWithAgy, fallbackHarness: 'claude-code' }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );
    assert.throws(
      () => resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledWithAgy }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );

    assert.throws(
      () => resolveEffectiveMemberHarness({
        convConfig: { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6' },
        member,
        hasExplicitMemberHarness: true,
        engineService: disabledWithAgy,
        fallbackHarness: 'agy',
      }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );

    assert.throws(
      () => resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledNoAgy }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );
  });

  it('resolveScopeRuntimeModelAndEnv & resolveManagedHarnessModelAndEnv reject disabled Claude unless enabled or explicit configured providerId', async () => {
    const sb = createSandbox('mbot-t81-open-');
    const engineService = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root, binaryOptions: { env: { PATH: sb.binDir } } });

    assert.throws(
      () => resolveScopeRuntimeModelAndEnv({ harness: 'claude-code', smartRoutes: [], engineService }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );
    assert.throws(
      () => resolveManagedHarnessModelAndEnv({ harness: 'claude-code', smartRoutes: [], engineService }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );

    await engineService.upsertClaudeProvider({
      id: 'claude-disabled-pool-entry',
      name: 'Configured Disabled',
      baseUrl: 'https://relay.example.com',
      authToken: 'tok-configured',
      activate: false,
    });
    const explicitConfigured = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      providerId: 'claude-disabled-pool-entry',
      model: 'claude-sonnet-4-6',
      smartRoutes: [],
      engineService,
    });
    assert.equal(explicitConfigured.providerId, 'claude-disabled-pool-entry');

    await engineService.activateClaudeProvider('claude-disabled-pool-entry');
    const scopeRes = resolveScopeRuntimeModelAndEnv({ harness: 'claude-code', smartRoutes: [], engineService });
    assert.equal(scopeRes.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'tok-configured');
  });

  it('HTTP E2E: POST /api/conversations/:id/messages returns 409 CLAUDE_PROVIDER_DISABLED on explicit Claude model and falls back to agy on legacy claude-code conversation', async () => {
    const sb = createSandbox('mbot-t81-http-');
    const agyRequests: OpenPartnerSessionRequest[] = [];
    const claudeRequests: OpenPartnerSessionRequest[] = [];
    const daemon = createMbotDaemon({
      dbPath: sb.dbPath,
      partnersRootDir: sb.partnersDir,
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      host: '127.0.0.1',
      port: 0,
      webUiDistDir: false,
      enforceClaudeAvailability: true,
      adapters: {
        agy: createFakeAdapter('agy', agyRequests),
        'claude-code': createFakeAdapter('claude-code', claudeRequests),
      },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const explicitConv = await daemon.service.createConversation({
      kind: 'dm',
      title: 'Explicit Claude Conv',
      cwd: sb.root,
      agentMode: 'main-agent',
      harness: 'claude-code',
      modelOverride: 'claude-sonnet-4-6',
    });
    const errRes = await fetch(`${addr.baseUrl}/api/conversations/${explicitConv.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello explicit claude' }),
    });
    assert.equal(errRes.status, 409);
    const errJson = (await errRes.json()) as { ok: false; error: { code: string; message: string } };
    assert.equal(errJson.ok, false);
    assert.equal(errJson.error.code, CLAUDE_PROVIDER_DISABLED_CODE);
    assert.equal(claudeRequests.length, 0);
    assert.equal(agyRequests.length, 0);

    const legacyConv = await daemon.service.createConversation({
      kind: 'dm',
      title: 'Legacy Claude Conv',
      cwd: sb.root,
      agentMode: 'main-agent',
      harness: 'claude-code',
    });
    const okRes = await fetch(`${addr.baseUrl}/api/conversations/${legacyConv.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello legacy' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(claudeRequests.length, 0);
    assert.equal(agyRequests.length, 1);
    assert.equal(agyRequests[0]?.artifact.harness, 'agy');
  });
});
