/**
 * Purpose: Unit tests for Issue 1 (indefinite/persisted engine & catalog caching) and Issue 2 (full Claude Code model recognition).
 * Context: Verifies cold-start-only probing, in-flight dedup, explicit refresh, Claude CLI initialize probe, [1m] variants, and env/settings overrides.
 * Exports/Usage: Executed via `node --test tests/engines-and-catalog.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0 and ../src/engines/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  EngineConfigStore,
  EngineService,
  buildClaudeCatalogModels,
  ensureIsolatedAgyDirs,
  probeClaudeCatalogViaCli,
  resolveIsolatedAgyAuthPaths,
  writeIsolatedGoogleAccountEmail,
} from '../src/engines/index.ts';
import { buildClaudeCatalogProbeArgs } from '../src/engines/claude-model-catalog.ts';
import { resolveMbotClaudeHomeDir } from '../src/engines/harness-runtime-isolation.ts';
import { selectAgyCatalogProbeAccounts } from '../src/engines/agy-account-allocation.ts';

const tempDirs: string[] = [];

function seedIsolatedAgyAuth(stateDir: string, email = 'seeded@example.com') {
  const paths = resolveIsolatedAgyAuthPaths(stateDir);
  ensureIsolatedAgyDirs(paths);
  fs.writeFileSync(
    paths.tokenFilePath,
    JSON.stringify({ auth_method: 'consumer', token: { refresh_token: '1//0seeded-token' } }),
    { mode: 0o600 },
  );
  writeIsolatedGoogleAccountEmail(paths.googleAccountsPath, email);
  fs.writeFileSync(
    path.join(stateDir, 'engines.json'),
    JSON.stringify({ agyUseImportedTokenFile: true, claudeProviders: [], activeClaudeProviderId: null, agyDisabledModelIds: [] }),
    { mode: 0o600 },
  );
  return paths;
}

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-engines-cat-test-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, 'agy');
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "2.1.331 (Claude Code)"\n', { mode: 0o755 });
  return { root, stateDir, binDir, fakeAgy, fakeClaude };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('EngineService caching (Issue 1: no auto-refresh on visit)', () => {
  it('probes once on cold start, persists engines-cache.json, deduplicates concurrent calls, and only re-probes on refresh=true', async () => {
    const sb = createSandbox();
    seedIsolatedAgyAuth(sb.stateDir);
    let usageProbes = 0;
    let versionProbes = 0;
    let agyCatalogProbes = 0;
    let claudeCatalogProbes = 0;

    const createService = () =>
      new EngineService({
        stateDir: sb.stateDir,
        workspaceRoot: sb.root,
        binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
        probeVersionFn: async () => {
          versionProbes += 1;
          return '1.0.0';
        },
        probeAgyUsageFn: async () => {
          usageProbes += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, quotaGroups: [] };
        },
        probeAgyModelsFn: async () => {
          agyCatalogProbes += 1;
          return { subscriptionTier: 'Pro', agyModes: ['default', 'plan'], models: [] };
        },
        probeClaudeModelsFn: async () => {
          claudeCatalogProbes += 1;
          return [
            {
              id: 'claude-opus-4-6',
              name: 'Claude Opus 4.6',
              engine: 'claude-code',
              isOrchestrator: false,
              effortLevels: ['low', 'medium', 'high', 'max'],
              defaultEffort: 'high',
              supportsUltracode: true,
              available: true,
            },
          ];
        },
      });

    new EngineConfigStore(sb.stateDir).upsertClaudeProvider({
      id: 'official',
      name: 'Official',
      providerKind: 'anthropic-official',
      source: 'manual',
      updatedAt: new Date().toISOString(),
    }, { activate: true });
    const svc1 = createService();

    // Concurrent cold-start calls share a single fast local probe without invoking agy -p /usage.
    const [s1, s2] = await Promise.all([svc1.getEnginesStatus({ refresh: false }), svc1.getEnginesStatus({ refresh: false })]);
    assert.equal(s1.agy.installed, true);
    assert.equal(s2.agy.installed, true);
    assert.equal(usageProbes, 0);
    assert.equal(versionProbes, 2); // once for agy, once for claude-code

    // Repeated visits with refresh=false must NOT re-probe.
    await svc1.getEnginesStatus({ refresh: false });
    await svc1.getEnginesStatus();
    assert.equal(usageProbes, 0);
    assert.equal(versionProbes, 2);

    // Persisted cache file exists and is hydrated by a fresh EngineService instance without probing.
    assert.equal(fs.existsSync(path.join(sb.stateDir, 'engines-cache.json')), true);
    const svc2 = createService();
    const s3 = await svc2.getEnginesStatus({ refresh: false });
    assert.equal(s3.agy.version, '1.0.0');
    assert.equal(usageProbes, 0);
    assert.equal(versionProbes, 2);

    // Explicit refresh=true MUST probe usage and version.
    await svc2.getEnginesStatus({ refresh: true });
    assert.equal(usageProbes, 1);
    assert.equal(versionProbes, 4);

    // Catalog follows the exact same cold-start + persistent cache + explicit refresh behavior.
    const c1 = await svc1.getModelsCatalog({ refresh: false });
    assert.equal(c1.fromCache, false);
    assert.equal(agyCatalogProbes, 1);
    assert.equal(claudeCatalogProbes, 1);

    const c2 = await svc1.getModelsCatalog({ refresh: false });
    assert.equal(c2.fromCache, true);
    assert.equal(agyCatalogProbes, 1);
    assert.equal(claudeCatalogProbes, 1);

    const c3 = await svc2.getModelsCatalog({ refresh: false });
    assert.equal(c3.fromCache, true);
    assert.equal(agyCatalogProbes, 1);
    assert.equal(claudeCatalogProbes, 1);

    const c4 = await svc2.getModelsCatalog({ refresh: true });
    assert.equal(c4.fromCache, false);
    assert.equal(agyCatalogProbes, 2);
    assert.equal(claudeCatalogProbes, 2);
  });
});

describe('Claude Code model catalog (Issue 2: full families, [1m] variants, CLI probe & overrides)', () => {
  it('exposes full canonical families, aliases, [1m] context variants, and deduplicates env/settings overrides', () => {
    const models = buildClaudeCatalogModels(true, 'claude-opus-4-6', {
      extraModels: ['custom-claude-relay-v1', 'claude-opus-4-6', 'custom-claude-relay-v1'],
    });
    const ids = models.map((m) => m.id);
    assert.ok(models.length > 10, `expected > 10 Claude models, got ${models.length}`);
    for (const expected of [
      'default',
      'opus',
      'sonnet',
      'haiku',
      'opus[1m]',
      'sonnet[1m]',
      'claude-opus-4-6',
      'claude-opus-4-6[1m]',
      'claude-sonnet-4-6',
      'claude-sonnet-4-6[1m]',
      'claude-opus-4-5',
      'claude-opus-4-5[1m]',
      'claude-sonnet-4-5',
      'claude-sonnet-4-5[1m]',
      'claude-haiku-4-5',
      'custom-claude-relay-v1',
    ]) {
      assert.ok(ids.includes(expected), `missing expected model id: ${expected}`);
    }
    assert.equal(new Set(ids).size, ids.length, 'model ids must be deduplicated');
  });

  it('passes --no-session-persistence in buildClaudeCatalogProbeArgs and probeClaudeCatalogViaCli', async () => {
    const args = buildClaudeCatalogProbeArgs();
    assert.ok(args.includes('--no-session-persistence'), 'probe args must include --no-session-persistence');
    assert.deepEqual(args, [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--no-session-persistence',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
    ]);

    const sb = createSandbox();
    const argsCapturePath = path.join(sb.root, 'captured-args.json');
    const mockClaudeScript = path.join(sb.binDir, 'claude-mock-args');
    fs.writeFileSync(
      mockClaudeScript,
      [
        '#!/usr/bin/env node',
        `require("node:fs").writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(process.argv.slice(2)));`,
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.type === "control_request" && req.request?.subtype === "initialize") {',
        '    process.stdout.write(JSON.stringify({',
        '      type: "control_response",',
        '      response: { subtype: "success", request_id: req.request_id, response: { models: [{ value: "default", displayName: "Default" }] } }',
        '    }) + "\\n");',
        '    process.exit(0);',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const probed = await probeClaudeCatalogViaCli({ binaryPath: mockClaudeScript, cwd: sb.root, timeoutMs: 3000 });
    assert.equal(probed.length, 1);
    const spawnedArgs = JSON.parse(fs.readFileSync(argsCapturePath, 'utf8')) as string[];
    assert.ok(spawnedArgs.includes('--no-session-persistence'), 'spawned claude process must receive --no-session-persistence');
    assert.deepEqual(spawnedArgs, args);
  });

  it('probes live claude CLI initialize control_response and merges env + settings models', async () => {
    const sb = createSandbox();
    const claudeSettingsPath = path.join(sb.root, 'claude-settings.json');
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({
        model: 'settings-default-model',
        env: {
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'custom-opus-from-settings',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom-haiku-from-settings',
        },
      }),
    );

    const mockClaudeScript = path.join(sb.binDir, 'claude-mock');
    fs.writeFileSync(
      mockClaudeScript,
      [
        '#!/usr/bin/env node',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.type === "control_request" && req.request?.subtype === "initialize") {',
        '    process.stdout.write(JSON.stringify({',
        '      type: "control_response",',
        '      response: {',
        '        subtype: "success",',
        '        request_id: req.request_id,',
        '        response: {',
        '          models: [',
        '            { value: "default", displayName: "Default (recommended)", description: "Auto model", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },',
        '            { value: "claude-opus-5-5[1m]", displayName: "Claude Opus 5.5 (1M)", supportedEffortLevels: ["low", "high", "max"] }',
        '          ]',
        '        }',
        '      }',
        '    }) + "\\n");',
        '    process.exit(0);',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const probed = await probeClaudeCatalogViaCli({ binaryPath: mockClaudeScript, cwd: sb.root, timeoutMs: 3000 });
    assert.equal(probed.length, 2);
    assert.equal(probed[1]?.id, 'claude-opus-5-5[1m]');
    assert.deepEqual(probed[1]?.effortLevels, ['low', 'high', 'max']);

    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: {
        homeDir: sb.root,
        env: {
          PATH: sb.binDir,
          ANTHROPIC_MODEL: 'env-anthropic-model',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'env-sonnet-model',
        },
      },
      claudeProbePaths: { claudeSettingsPath },
      probeClaudeModelsFn: async () => probed,
    });

    await svc.upsertClaudeProvider({
      id: 'official',
      name: 'Official',
      providerKind: 'anthropic-official',
      activate: true,
    });

    const catalog = await svc.getModelsCatalog({ refresh: true });
    const claudeIds = catalog.models.filter((m) => m.engine === 'claude-code').map((m) => m.id);
    for (const expected of [
      'claude-opus-5-5[1m]',
      'env-anthropic-model',
      'env-sonnet-model',
      'settings-default-model',
      'custom-opus-from-settings',
      'custom-haiku-from-settings',
      'claude-opus-4-6[1m]',
      'claude-sonnet-4-6[1m]',
      'claude-haiku-4-5',
    ]) {
      assert.ok(claudeIds.includes(expected), `missing merged Claude model: ${expected}`);
    }
    assert.equal(new Set(claudeIds).size, claudeIds.length);
  });

  it('never leaks ~/.claude/settings.json env in getExtraEnv("claude-code") when disabled, and merges matching-baseUrl imported:* providers', async () => {
    const sb = createSandbox();
    const claudeDir = path.join(sb.root, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'sk-ant-fallback-token',
          ANTHROPIC_BASE_URL: 'https://relay.example.com/anthropic',
          ANTHROPIC_MODEL: 'claude-opus-4-6',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
          CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-4-5',
          ANTHROPIC_API_KEY: '   ',
          UNRELATED_VAR: 'should-not-leak',
        },
      }),
    );

    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
    });

    const expectedIsolatedAgy = resolveIsolatedAgyAuthPaths(sb.stateDir);
    assert.deepEqual(svc.getExtraEnv('agy'), {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      HOME: expectedIsolatedAgy.homeDir,
    });
    const expectedIsolatedClaudeDir = resolveMbotClaudeHomeDir(sb.stateDir);
    assert.equal(svc.getExtraEnv('claude-code'), undefined);

    // Matching baseUrl imported:* snippet merges settings fallback slots when modelSlots is empty
    await svc.importClaudeConfig({
      rawSnippet: 'ANTHROPIC_AUTH_TOKEN=sk-ant-matching\nANTHROPIC_BASE_URL=https://relay.example.com/anthropic',
    });
    assert.deepEqual(svc.getExtraEnv('claude-code'), {
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-matching',
      ANTHROPIC_BASE_URL: 'https://relay.example.com/anthropic',
      ANTHROPIC_MODEL: 'claude-opus-4-6',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-4-5',
      CLAUDE_CONFIG_DIR: expectedIsolatedClaudeDir,
    });

    // Different baseUrl imported:* snippet does NOT inherit unrelated settings.json vars
    await svc.importClaudeConfig({
      rawSnippet: 'ANTHROPIC_AUTH_TOKEN=sk-ant-explicit\nANTHROPIC_BASE_URL=https://explicit.example.com',
    });
    assert.deepEqual(svc.getExtraEnv('claude-code'), {
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-explicit',
      ANTHROPIC_BASE_URL: 'https://explicit.example.com',
      CLAUDE_CONFIG_DIR: expectedIsolatedClaudeDir,
    });

    // Custom manual provider never inherits ~/.claude/settings.json vars even if baseUrl matches
    await svc.upsertClaudeProvider({
      id: 'manual-custom',
      name: 'Manual Custom',
      providerKind: 'custom',
      source: 'manual',
      baseUrl: 'https://relay.example.com/anthropic',
      authToken: 'sk-manual-only',
      activate: true,
    });
    assert.deepEqual(svc.getExtraEnv('claude-code'), {
      ANTHROPIC_AUTH_TOKEN: 'sk-manual-only',
      ANTHROPIC_BASE_URL: 'https://relay.example.com/anthropic',
      CLAUDE_CONFIG_DIR: expectedIsolatedClaudeDir,
    });
  });
});

describe('AGY usage fallback cache & Claude mutation isolation', () => {
  it('getEnginesStatus() without refresh=true on cold cache never invokes agy -p /usage and hydrates lastKnownAgyQuota', async () => {
    const sb = createSandbox();
    const isolatedPaths = seedIsolatedAgyAuth(sb.stateDir, 'cached@example.com');
    let usageProbes = 0;

    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      agyIdentityPaths: { tokenFilePath: isolatedPaths.tokenFilePath, googleAccountsPath: isolatedPaths.googleAccountsPath },
      probeAgyUsageFn: async () => {
        usageProbes += 1;
        return {
          ok: true,
          quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 75, resetTime: null }] }],
        };
      },
    });

    const cold = await svc.getEnginesStatus();
    assert.equal(usageProbes, 0);
    assert.equal(cold.agy.installed, true);
    assert.equal(cold.agy.loggedIn, true);
    assert.equal(cold.agy.email, 'cached@example.com');
    assert.deepEqual(cold.agy.quotaGroups, []);

    const refreshed = await svc.getEnginesStatus({ refresh: true });
    assert.equal(usageProbes, 1);
    assert.equal(refreshed.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 75);
    assert.equal(refreshed.agy.quotaStale, false);
    assert.ok(refreshed.agy.quotaUpdatedAt);

    // Cold cache with persisted lastKnownAgyQuota only (e.g. status wiped) still hydrates quotaGroups without probing.
    const rawCache = JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'engines-cache.json'), 'utf8')) as Record<string, unknown>;
    delete rawCache.status;
    fs.writeFileSync(path.join(sb.stateDir, 'engines-cache.json'), JSON.stringify(rawCache));
    const svcColdWithLastKnown = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      agyIdentityPaths: { tokenFilePath: isolatedPaths.tokenFilePath, googleAccountsPath: isolatedPaths.googleAccountsPath },
      probeAgyUsageFn: async () => {
        usageProbes += 1;
        return { ok: true, quotaGroups: [] };
      },
    });
    const hydrated = await svcColdWithLastKnown.getEnginesStatus({ refresh: false });
    assert.equal(usageProbes, 1);
    assert.equal(hydrated.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 75);
  });

  it('Claude provider mutations do not clear cached AGY quotaGroups or trigger probeAgyUsage', async () => {
    const sb = createSandbox();
    seedIsolatedAgyAuth(sb.stateDir);
    let usageProbes = 0;
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
      probeAgyUsageFn: async () => {
        usageProbes += 1;
        return {
          ok: true,
          quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 92, resetTime: null }] }],
        };
      },
    });

    await svc.getEnginesStatus({ refresh: true });
    assert.equal(usageProbes, 1);

    await svc.upsertClaudeProvider({ id: 'p1', name: 'Relay 1', providerKind: 'anthropic-compatible', baseUrl: 'https://r1.test', authToken: 'sk-1', activate: true });
    await svc.upsertClaudeProvider({ id: 'p2', name: 'Relay 2', providerKind: 'anthropic-compatible', baseUrl: 'https://r2.test', authToken: 'sk-2' });
    await svc.activateClaudeProvider('p2');
    await svc.deleteClaudeProvider('p1');
    await svc.importClaudeConfig({ rawSnippet: 'ANTHROPIC_BASE_URL=https://r3.test\nANTHROPIC_AUTH_TOKEN=sk-3' });

    assert.equal(usageProbes, 1);
    const after = await svc.getEnginesStatus({ refresh: false });
    assert.equal(after.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 92);
    assert.equal(after.claude.endpointUrl, 'https://r3.test');
    assert.equal(usageProbes, 1);
  });

  it('preserves lastKnownAgyQuota with quotaStale=true and quotaError when probeAgyUsage fails on refresh=true, and clears on resetAntigravityAuth', async () => {
    const sb = createSandbox();
    const isolatedPaths = seedIsolatedAgyAuth(sb.stateDir);
    let shouldFail = false;
    let usageProbes = 0;
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      probeAgyUsageFn: async () => {
        usageProbes += 1;
        if (shouldFail) return { ok: false, quotaGroups: [], error: 'agy usage timed out after 15000ms' };
        return {
          ok: true,
          quotaGroups: [{ groupName: 'Claude', buckets: [{ id: 'c-5h', label: '5h', window: '5h', remainingPercent: 64, resetTime: '2026-12-03T12:00:00Z' }] }],
        };
      },
    });

    const okStatus = await svc.getEnginesStatus({ refresh: true });
    assert.equal(okStatus.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 64);
    assert.equal(okStatus.agy.quotaStale, false);

    shouldFail = true;
    const staleStatus = await svc.getEnginesStatus({ refresh: true });
    assert.equal(staleStatus.agy.loggedIn, true);
    assert.equal(staleStatus.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 64);
    assert.equal(staleStatus.agy.quotaStale, true);
    assert.equal(staleStatus.agy.quotaError, 'agy usage timed out after 15000ms');
    assert.equal(staleStatus.agy.quotaUpdatedAt, okStatus.agy.quotaUpdatedAt);
    assert.equal(staleStatus.agy.error, undefined);

    const probesBeforeReset = usageProbes;
    const resetResult = await svc.resetAntigravityAuth();
    assert.equal(resetResult.agy.loggedIn, false);
    assert.equal(resetResult.agy.authSource, 'unauthenticated');
    assert.deepEqual(resetResult.agy.quotaGroups, []);
    assert.equal(resetResult.agy.error, undefined);
    assert.equal(usageProbes, probesBeforeReset);
    assert.equal(fs.existsSync(isolatedPaths.tokenFilePath), false);
    assert.equal(fs.existsSync(isolatedPaths.googleAccountsPath), false);
  });

  it('ignores legacy home/ token when agyAccounts pool exists, prioritizes ultra despite 3p=0%, and unions models across distinct healthy tiers', async () => {
    const sb = createSandbox();
    seedIsolatedAgyAuth(sb.stateDir, 'legacy-starter@example.com');
    const store = new EngineConfigStore(sb.stateDir);
    const now = '2026-12-20T03:00:00.000Z';
    const ultraAcc = {
      id: 'agy-ultra', label: 'stringerzuli732@gmail.com', email: 'stringerzuli732@gmail.com',
      fingerprint: 'fp-ultra', subscriptionTier: 'Google AI Ultra', plan: 'ultra' as const,
      paused: false, weight: 1, concurrencyLimit: null, verificationRequired: false, verificationUrl: null,
      quotaGroups: [
        { groupName: 'Gemini Models', pool: 'gemini' as const, buckets: [{ id: 'gemini-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 99, resetTime: null, pool: 'gemini' as const }] },
        { groupName: 'Claude and GPT models', pool: '3p' as const, buckets: [{ id: '3p-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 0, resetTime: null, pool: '3p' as const }] },
      ],
      quotaUpdatedAt: now, cooldownUntil: null, lastError: null, createdAt: now, updatedAt: now,
    };
    const freeAcc = {
      ...ultraAcc, id: 'agy-free', label: 'free@example.com', email: 'free@example.com',
      fingerprint: 'fp-free', subscriptionTier: 'Antigravity Starter Quota', plan: 'free' as const,
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini' as const, buckets: [{ id: 'gemini-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 0, resetTime: null, pool: 'gemini' as const }] }],
    };
    const proTrialAcc = {
      ...ultraAcc, id: 'agy-trial', label: 'trial@example.com', email: 'trial@example.com',
      fingerprint: 'fp-trial', subscriptionTier: 'Google AI Pro · Trial', plan: 'pro-trial' as const,
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini' as const, buckets: [{ id: 'gemini-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 81, resetTime: null, pool: 'gemini' as const }] }],
    };
    store.upsertAgyAccount(freeAcc, { setDefault: true });
    store.upsertAgyAccount(proTrialAcc);
    store.upsertAgyAccount(ultraAcc);

    const picked = selectAgyCatalogProbeAccounts([freeAcc, proTrialAcc, ultraAcc], freeAcc.id);
    assert.deepEqual(picked.map((a) => a.id), ['agy-ultra', 'agy-trial']);

    const probedHomes: string[] = [];
    const usageHomes: string[] = [];
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
      probeAgyUsageFn: async (_bin, extraEnv) => {
        usageHomes.push(extraEnv?.HOME ?? '');
        return { ok: true, quotaGroups: ultraAcc.quotaGroups };
      },
      probeAgyModelsFn: async ({ extraEnv }) => {
        const home = extraEnv?.HOME ?? '';
        probedHomes.push(home);
        if (home.includes('agy-ultra')) {
          return {
            subscriptionTier: 'Google AI Ultra',
            agyModes: ['default', 'plan'],
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], defaultEffort: 'high', supportsUltracode: false, available: true }],
          };
        }
        if (home.includes('agy-trial')) {
          return {
            subscriptionTier: 'Google AI Pro · Trial',
            agyModes: ['default'],
            models: [{ id: 'gemini-helium', name: 'Gemini Helium', engine: 'agy', isOrchestrator: false, effortLevels: ['medium'], defaultEffort: 'medium', supportsUltracode: false, available: true }],
          };
        }
        return {
          subscriptionTier: 'Antigravity Starter Quota',
          agyModes: ['default'],
          models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', engine: 'agy', isOrchestrator: false, effortLevels: ['medium'], defaultEffort: 'medium', supportsUltracode: false, available: true }],
        };
      },
    });

    assert.ok(svc.getExtraEnv('agy')?.HOME?.includes('agy-ultra'), 'getExtraEnv must pick ultra pool account instead of legacy home/');
    const catalog = await svc.getModelsCatalog({ refresh: true });
    assert.equal(probedHomes.some((h) => h.includes('agy-ultra')), true);
    assert.equal(probedHomes.some((h) => h.includes('agy-trial')), true);
    assert.equal(probedHomes.some((h) => h.endsWith(`${path.sep}home`)), false);
    assert.ok(catalog.models.some((m) => m.id === 'gemini-4-neon'), 'union catalog must include gemini-4-neon from ultra');
    assert.ok(catalog.models.some((m) => m.id === 'gemini-helium'), 'union catalog must include gemini-helium from pro-trial');

    const status = await svc.getEnginesStatus({ refresh: true });
    assert.equal(status.agy.email, 'stringerzuli732@gmail.com');
    assert.equal(status.agy.subscriptionTier, 'Google AI Ultra');
    assert.equal(usageHomes[0]?.includes('agy-ultra'), true);
  });
});
