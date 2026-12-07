/**
 * Purpose: Track T4 integration tests for Claude credential reveal, isolated Antigravity auth/import-local/reset, and per-model toggles.
 * Context: Verifies zero silent host ~/.gemini or ~/.cc-switch reads, HOME isolation env injection, 404/import-local parity, and quota cache survival.
 * Exports/Usage: Executed via `node --test tests/t4-isolation-reveal-models.test.ts` or `npm --prefix packages/daemon-server test`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createMbotDaemon,
  resolveIsolatedAgyAuthPaths,
  type ClaudeProviderMutationResult,
  type ClaudeProvidersResponse,
  type EnginesStatusSnapshot,
  type ImportLocalAntigravityTokenResult,
  type ModelsCatalogResponse,
  type UpdateAgyModelsResult,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createT4Sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t4-test-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const hostHomeDir = path.join(root, 'host-home');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(hostHomeDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.331"\n', { mode: 0o755 });
  return { root, stateDir, hostHomeDir, partnersRootDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Track T4: Claude secret reveal & edit semantics', () => {
  it('returns verbatim authToken/apiKey in GET /api/engines/claude/providers and supports preserve, update, and clear on PUT', async () => {
    const sb = createT4Sandbox();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      autoStartScheduler: false, sseKeepaliveMs: 0,
      brokerMode: 'in-process',
      engineServiceOptions: {
        hostHomeDir: sb.hostHomeDir,
        binaryOptions: { homeDir: sb.hostHomeDir, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
      },
    });

    try {
      const addr = await daemon.start();
      await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'reveal-1',
          name: 'Reveal Provider',
          providerKind: 'anthropic-compatible',
          baseUrl: 'https://relay.reveal.test',
          authToken: 'sk-plain-token-reveal-1234',
          apiKey: 'ak-plain-key-reveal-5678',
          activate: true,
        }),
      });

      const list1 = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`)).json()) as { data: ClaudeProvidersResponse }).data;
      const p1 = list1.providers.find((p) => p.id === 'reveal-1');
      assert.equal(p1?.authToken, 'sk-plain-token-reveal-1234');
      assert.equal(p1?.apiKey, 'ak-plain-key-reveal-5678');
      assert.equal(p1?.hasCredential, true);
      assert.equal(p1?.isActive, true);
      assert.match(p1?.maskedCredential ?? '', /\*\*\*/);

      // Preserve existing secrets when omitted
      const editPreserve = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'reveal-1', name: 'Reveal Renamed' }),
      })).json()) as { data: ClaudeProviderMutationResult }).data;
      assert.equal(editPreserve.provider.authToken, 'sk-plain-token-reveal-1234');
      assert.equal(editPreserve.provider.apiKey, 'ak-plain-key-reveal-5678');

      // Update authToken and clear apiKey via null, then clear authToken via empty string
      await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'reveal-1',
          name: 'Reveal Updated',
          authToken: 'sk-updated-9999',
          apiKey: null,
        }),
      });
      const list2 = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`)).json()) as { data: ClaudeProvidersResponse }).data;
      const p2 = list2.providers.find((p) => p.id === 'reveal-1');
      assert.equal(p2?.authToken, 'sk-updated-9999');
      assert.equal(p2?.apiKey, undefined);
      assert.equal(p2?.hasCredential, true);

      await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'reveal-1', name: 'Reveal Cleared', authToken: '' }),
      });
      const list3 = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`)).json()) as { data: ClaudeProvidersResponse }).data;
      const p3 = list3.providers.find((p) => p.id === 'reveal-1');
      assert.equal(p3?.authToken, undefined);
      assert.equal(p3?.hasCredential, false);

      // Clear apiKey via empty string "" as well and accept both numeric and string maxContextTokens
      const numCtxRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'reveal-1',
          name: 'Reveal Numeric Context',
          authToken: 'sk-ctx-1234',
          apiKey: 'ak-clear-me',
          modelSlots: { maxContextTokens: 1000000 },
          activate: true,
        }),
      });
      assert.equal(numCtxRes.status, 200);
      const numCtx = ((await numCtxRes.json()) as { data: ClaudeProviderMutationResult }).data;
      assert.equal(numCtx.provider.modelSlots?.maxContextTokens, '1000000');
      assert.equal(daemon.service.engineService.getExtraEnv('claude-code')?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');

      const strCtxRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'reveal-1',
          name: 'Reveal String Context',
          apiKey: '',
          modelSlots: { maxContextTokens: '200000' },
        }),
      });
      assert.equal(strCtxRes.status, 200);
      const strCtx = ((await strCtxRes.json()) as { data: ClaudeProviderMutationResult }).data;
      assert.equal(strCtx.provider.apiKey, undefined);
      assert.equal(strCtx.provider.authToken, 'sk-ctx-1234');
      assert.equal(strCtx.provider.modelSlots?.maxContextTokens, '200000');
      assert.equal(daemon.service.engineService.getExtraEnv('claude-code')?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});

describe('Track T4: Isolated Antigravity auth, import-local, reset-auth, and per-model toggles', () => {
  it('never silently reads host ~/.gemini or ~/.cc-switch when unconfigured, imports explicitly with isolated HOME, resets cleanly, and preserves quota on model toggles', async () => {
    const sb = createT4Sandbox();
    const hostGeminiCliDir = path.join(sb.hostHomeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(hostGeminiCliDir, { recursive: true });
    const hostTokenPath = path.join(hostGeminiCliDir, 'antigravity-oauth-token');
    const hostGoogleAccountsPath = path.join(sb.hostHomeDir, '.gemini', 'google_accounts.json');
    const hostTokenRaw = JSON.stringify({
      auth_method: 'consumer',
      id_token_email: 'host-user@example.com',
      token: { access_token: 'ya29.host', token_type: 'Bearer', refresh_token: '1//0host-refresh-token-8888', expiry: '2026-12-31T00:00:00Z' },
    });
    fs.writeFileSync(hostTokenPath, hostTokenRaw, { mode: 0o600 });
    fs.writeFileSync(hostGoogleAccountsPath, JSON.stringify({ active: 'host-user@example.com' }));

    const observedVerifyEnvs: Array<Record<string, string> | undefined> = [];
    const observedUsageEnvs: Array<Record<string, string> | undefined> = [];
    const observedCatalogEnvs: Array<Record<string, string> | undefined> = [];

    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      autoStartScheduler: false, sseKeepaliveMs: 0,
      brokerMode: 'in-process',
      engineServiceOptions: {
        hostHomeDir: sb.hostHomeDir,
        binaryOptions: { homeDir: sb.hostHomeDir, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
        verifyAntigravityTokenFn: async ({ extraEnv }) => {
          observedVerifyEnvs.push(extraEnv);
          return { subscriptionTier: 'Google AI Pro' };
        },
        probeAgyUsageFn: async (_bin, extraEnv) => {
          observedUsageEnvs.push(extraEnv);
          return {
            ok: true,
            quotaGroups: [{ groupName: 'Gemini Models', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 81, resetTime: '2026-12-04T12:00:00Z' }] }],
          };
        },
        probeAgyModelsFn: async ({ extraEnv }) => {
          observedCatalogEnvs.push(extraEnv);
          return {
            subscriptionTier: 'Google AI Pro',
            agyModes: ['default', 'plan'],
            models: [
              { id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], defaultEffort: 'high', supportsUltracode: false, available: true },
              { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], defaultEffort: 'high', supportsUltracode: false, available: true },
            ],
          };
        },
      },
    });

    try {
      const addr = await daemon.start();
      const isolated = resolveIsolatedAgyAuthPaths(sb.stateDir);

      // 1. Unconfigured MBot must stay unauthenticated and never call probeAgyUsageFn even though host ~/.gemini exists
      const unauth1 = ((await (await fetch(`${addr.baseUrl}/api/engines/status`)).json()) as { data: EnginesStatusSnapshot }).data;
      const unauth2 = ((await (await fetch(`${addr.baseUrl}/api/engines/status?refresh=true`)).json()) as { data: EnginesStatusSnapshot }).data;
      for (const st of [unauth1, unauth2]) {
        assert.equal(st.agy.loggedIn, false);
        assert.equal(st.agy.authSource, 'unauthenticated');
        assert.equal(st.agy.email, null);
        assert.equal(st.agy.subscriptionTier, null);
        assert.deepEqual(st.agy.quotaGroups, []);
      }
      assert.equal(observedUsageEnvs.length, 0);
      assert.deepEqual(daemon.service.engineService.getExtraEnv('agy'), {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        HOME: isolated.homeDir,
      });
      assert.equal(fs.existsSync(isolated.homeDir), true);

      // 2. Explicit import-local reads host ~/.gemini and writes strictly into MBot's isolated auth dir
      const impLocalRes = await fetch(`${addr.baseUrl}/api/engines/antigravity/import-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(impLocalRes.status, 200);
      const impLocal = ((await impLocalRes.json()) as { data: ImportLocalAntigravityTokenResult }).data;
      assert.equal(impLocal.imported, true);
      assert.equal(impLocal.source, 'gemini-file');
      assert.equal(impLocal.email, 'host-user@example.com');
      assert.equal(impLocal.status.loggedIn, true);
      assert.equal(impLocal.status.authSource, 'imported-token');
      assert.equal(impLocal.status.quotaGroups[0]?.buckets[0]?.remainingPercent, 81);

      assert.equal(fs.existsSync(isolated.tokenFilePath), true);
      assert.equal(fs.statSync(isolated.tokenFilePath).mode & 0o777, 0o600);
      assert.equal(JSON.parse(fs.readFileSync(isolated.googleAccountsPath, 'utf8')).active, 'host-user@example.com');
      assert.deepEqual(observedVerifyEnvs[0], { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HOME: isolated.homeDir });
      assert.deepEqual(observedUsageEnvs[0], { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HOME: isolated.homeDir });
      assert.deepEqual(daemon.service.engineService.getExtraEnv('agy'), {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        HOME: isolated.homeDir,
      });

      // 3. Per-model toggle keeps model in catalog with enabled: false and preserves quota cache
      const catBefore = ((await (await fetch(`${addr.baseUrl}/api/models/catalog?refresh=true`)).json()) as { data: ModelsCatalogResponse }).data;
      assert.deepEqual(observedCatalogEnvs[0], { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HOME: isolated.homeDir });
      assert.equal(catBefore.models.find((m) => m.id === 'gemini-4-neon')?.enabled, true);

      const toggleRes = await fetch(`${addr.baseUrl}/api/engines/antigravity/models`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'gemini-4-neon', enabled: false }),
      });
      assert.equal(toggleRes.status, 200);
      const toggled = ((await toggleRes.json()) as { data: UpdateAgyModelsResult }).data;
      assert.deepEqual(toggled.disabledModelIds, ['gemini-4-neon']);
      assert.equal(toggled.catalog.models.find((m) => m.id === 'gemini-4-neon')?.enabled, false);
      assert.equal(toggled.catalog.models.find((m) => m.id === 'gemini-4-carbon')?.enabled, true);

      const stAfterToggle = ((await (await fetch(`${addr.baseUrl}/api/engines/status`)).json()) as { data: EnginesStatusSnapshot }).data;
      assert.deepEqual(stAfterToggle.agy.disabledModelIds, ['gemini-4-neon']);
      assert.equal(stAfterToggle.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 81);
      const persistedCache = JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'engines-cache.json'), 'utf8')) as Record<string, unknown>;
      assert.ok(persistedCache.lastKnownAgyQuota);

      // 4. Reset clears ONLY isolated MBot auth files, preserves host files, and skips probeAgyUsageFn
      const usageCountBeforeReset = observedUsageEnvs.length;
      const resetRes = ((await (await fetch(`${addr.baseUrl}/api/engines/antigravity/reset-auth`, { method: 'POST' })).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(resetRes.agy.loggedIn, false);
      assert.equal(resetRes.agy.authSource, 'unauthenticated');
      assert.deepEqual(resetRes.agy.quotaGroups, []);
      assert.equal(observedUsageEnvs.length, usageCountBeforeReset);
      assert.equal(fs.existsSync(isolated.tokenFilePath), false);
      assert.equal(fs.existsSync(isolated.googleAccountsPath), false);
      assert.equal(fs.readFileSync(hostTokenPath, 'utf8'), hostTokenRaw);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });

  it('falls back to host ~/.cc-switch/agy_accounts.json and returns 404 ANTIGRAVITY_LOCAL_TOKEN_NOT_FOUND when missing', async () => {
    const sb = createT4Sandbox();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      autoStartScheduler: false, sseKeepaliveMs: 0,
      brokerMode: 'in-process',
      engineServiceOptions: {
        hostHomeDir: sb.hostHomeDir,
        binaryOptions: { homeDir: sb.hostHomeDir, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
        probeAgyUsageFn: async () => ({ ok: true, quotaGroups: [] }),
      },
    });

    try {
      const addr = await daemon.start();
      const missingRes = await fetch(`${addr.baseUrl}/api/engines/antigravity/import-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(missingRes.status, 404);
      const errBody = (await missingRes.json()) as { error?: { code?: string } };
      assert.equal(errBody.error?.code, 'ANTIGRAVITY_LOCAL_TOKEN_NOT_FOUND');

      const ccSwitchDir = path.join(sb.hostHomeDir, '.cc-switch');
      fs.mkdirSync(ccSwitchDir, { recursive: true });
      fs.writeFileSync(
        path.join(ccSwitchDir, 'agy_accounts.json'),
        JSON.stringify({
          current_account_id: 'acc-1',
          accounts: [
            { id: 'acc-1', email: 'ccswitch-agy@example.com', token: { refresh_token: '1//0ccswitch-refresh-4444' } },
          ],
        }),
      );

      const ccRes = await fetch(`${addr.baseUrl}/api/engines/antigravity/import-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skipLiveVerify: true }),
      });
      assert.equal(ccRes.status, 200);
      const ccBody = ((await ccRes.json()) as { data: ImportLocalAntigravityTokenResult }).data;
      assert.equal(ccBody.source, 'cc-switch');
      assert.equal(ccBody.email, 'ccswitch-agy@example.com');
      assert.equal(ccBody.status.loggedIn, true);
      assert.equal(ccBody.status.authSource, 'imported-token');
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});
