/**
 * Purpose: Regression tests for upstream AGY updates in @multiagent/daemon-server (Modules 1 & 3).
 * Context: Covers 5-bucket Helium allocation + legacy fallback, catalog/pricing/protobuf updates, managed-account usage notes, and failover quota refresh.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/agy-upstream-updates.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_MODEL_BUCKETS,
  AgyAccountPool,
  EngineConfigStore,
  buildSyncFallbackCatalog,
  classifyAgyQuotaPool,
  detectAgyRuntimeModelFallback,
  getRecommendedModelWeightsForPlan,
  lookupModelRate,
  parseAgyUsageJson,
  priceUsageRecord,
  probeAgyUsage,
  resolveAgyRateModel,
  sanitizeAgyAccountMetadata,
  type AgyAccountMetadataRecord,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  inferAgyModelBucket,
  inferAgyQuotaPoolForModel,
  resolveEffectiveAccountModelWeight,
  resolveQuotaRemainingForModel,
  selectModelWeightedAccount,
} from '../src/engines/agy-account-allocation.ts';
import { parseAgyQuotaExhaustedError } from '../src/engines/agy-passive-quota.ts';
import {
  classifyAgyAccountError,
  isPoisonedAgySessionError,
  tryExecuteAgyAccountFailover,
} from '../src/orchestrator/agy-account-failover.ts';
import type { PooledScopeSession } from '../src/orchestrator/scope-turn-handler.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-upstream-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: `ya29.${refreshToken}`,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function makeAccount(overrides: Partial<AgyAccountMetadataRecord> & { id: string }): AgyAccountMetadataRecord {
  const now = new Date().toISOString();
  return {
    label: overrides.id,
    email: `${overrides.id}@example.com`,
    fingerprint: `fp-${overrides.id}`,
    subscriptionTier: null,
    paused: false,
    weight: 1,
    concurrencyLimit: null,
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: [],
    quotaUpdatedAt: now,
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Module 1: 5-bucket Helium allocation, catalog, variants, protobuf & pricing', () => {
  it('enforces frozen AGY_MODEL_BUCKETS order, RECOMMENDED_MODEL_WEIGHTS, and legacy missing-helium fallback', () => {
    assert.deepEqual(AGY_MODEL_BUCKETS, ['neon', 'carbon', 'helium', 'claude', 'hydrogen']);
    assert.equal(inferAgyModelBucket('gemini-helium'), 'helium');
    assert.equal(inferAgyModelBucket('gemini-helium-xhigh'), 'helium');

    assert.deepEqual(getRecommendedModelWeightsForPlan('ultra'), { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pro'), { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pro-trial'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pixel-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('student-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('free'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('custom'), { neon: 50, carbon: 50, helium: 50, claude: 50, hydrogen: 50 });

    // Legacy persisted account lacking 'helium' in modelWeights falls back gracefully to plan's recommended helium weight
    const legacySanitized = sanitizeAgyAccountMetadata({
      id: 'legacy-pro',
      fingerprint: 'fp-legacy',
      subscriptionTier: 'Google AI Pro',
      plan: 'pro',
      modelWeights: { neon: 15, carbon: 10, claude: 15, hydrogen: 100 },
    });
    assert.ok(legacySanitized);
    assert.equal(legacySanitized.modelWeights?.helium, undefined);
    assert.equal(resolveEffectiveAccountModelWeight(legacySanitized, 'helium'), 80);

    const ultra = makeAccount({ id: 'u', plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } });
    assert.equal(resolveEffectiveAccountModelWeight(ultra, 'helium'), 60);
    const chosen = selectModelWeightedAccount({
      eligible: [ultra, legacySanitized],
      modelId: 'gemini-helium',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: null,
    });
    assert.equal(chosen?.id, 'legacy-pro');
  });

  it('aligns inferAgyQuotaPoolForModel with frozen 3p vs gemini pool rules and handles single-pool accounts cleanly', () => {
    assert.equal(inferAgyQuotaPoolForModel('gemini-helium'), 'gemini');
    assert.equal(inferAgyQuotaPoolForModel('gemma-3-27b'), 'gemini');
    assert.equal(inferAgyQuotaPoolForModel('tab_autocomplete_v2'), 'gemini');
    assert.equal(inferAgyQuotaPoolForModel('o1-preview'), '3p');
    assert.equal(inferAgyQuotaPoolForModel('o3'), '3p');
    assert.equal(inferAgyQuotaPoolForModel('o4-mini'), '3p');
    assert.equal(inferAgyQuotaPoolForModel('openai/o3'), '3p');
    assert.equal(inferAgyQuotaPoolForModel('anthropic/claude-opus-5-6'), '3p');

    const geminiOnlyZero = makeAccount({
      id: 'gemini-only',
      quotaGroups: [{ groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: '5h', window: '5h', remainingPercent: 0, resetTime: null }] }],
    });
    assert.equal(resolveQuotaRemainingForModel(geminiOnlyZero, 'claude-opus-5-6'), 100);
    assert.equal(resolveQuotaRemainingForModel(geminiOnlyZero, 'gemini-helium'), 0);
  });

  it('includes gemini-helium, claude-opus-5-6, and claude-sonnet-5-6 in fallback catalog and handles effort variants', () => {
    const catalog = buildSyncFallbackCatalog(null, undefined, undefined, undefined, true);
    const helium = catalog.models.find((m) => m.id === 'gemini-helium');
    const opus56 = catalog.models.find((m) => m.id === 'claude-opus-5-6');
    const sonnet56 = catalog.models.find((m) => m.id === 'claude-sonnet-5-6');

    assert.equal(helium?.name, 'Gemini Helium');
    assert.equal(helium?.isOrchestrator, false);
    assert.deepEqual(helium?.effortLevels, ['minimal', 'low', 'medium', 'high', 'xhigh']);
    assert.equal(helium?.defaultEffort, 'high');

    assert.equal(opus56?.name, 'Claude Opus 5.6');
    assert.deepEqual(opus56?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(opus56?.defaultEffort, 'high');

    assert.equal(sonnet56?.name, 'Claude Sonnet 5.6');
    assert.deepEqual(sonnet56?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(sonnet56?.defaultEffort, 'high');

    assert.equal(detectAgyRuntimeModelFallback('gemini-helium:xhigh', 'gemini-helium'), undefined);
    assert.equal(detectAgyRuntimeModelFallback('gemini-4-neon:high', 'gemini-4-neon-high'), undefined);
    assert.equal(detectAgyRuntimeModelFallback('claude-opus-5-6:max', 'claude-opus-5-6-xhigh'), undefined);
  });

  it('strips -[bh] suffix on gemini-* in resolveAgyRateModel and prices new models accurately', () => {
    assert.equal(resolveAgyRateModel('gemini-4-neon-b'), 'gemini-4-neon');
    assert.equal(resolveAgyRateModel('gemini-4-hydrogen-h'), 'gemini-4-hydrogen');
    assert.equal(resolveAgyRateModel('gemini-helium-b'), 'gemini-helium');
    assert.equal(resolveAgyRateModel('gemini-3-flash-b'), 'gemini-3.5-flash');

    const opusRate = lookupModelRate('claude-opus-5-6');
    assert.deepEqual(opusRate, { inputPerMillion: 4, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5, outputPerMillion: 20 });
    const sonnetRate = lookupModelRate('claude-sonnet-5-6');
    assert.deepEqual(sonnetRate, { inputPerMillion: 2, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5, outputPerMillion: 10 });
    const heliumRate = lookupModelRate('gemini-helium-xhigh');
    assert.ok(heliumRate);

    const priced = priceUsageRecord({
      provider: 'agy',
      scope: 'mbot',
      accountId: 'a',
      accountLabel: 'a',
      sessionId: 's',
      timestampMs: Date.now(),
      model: 'claude-opus-5-6',
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 1_000_000,
      outputTokens: 100_000,
      reasoningTokens: 0,
      reportedCostUsd: null,
      dedupeKey: null,
    });
    // 1M * $4 + 1M * $0.2 + 1M * $5 + 0.1M * $20 = $11.20
    assert.ok(Math.abs(priced.costUsd - 11.2) < 1e-6);
  });
});

describe('Module 3: Quota, Managed Accounts & Failover', () => {
  it('recognizes Workspace/prepaid quota notices, framed warnings, and aiplatform 403 without false-cooling poisoned/transient-400', () => {
    for (const notice of [
      'Your usage limit has been reached',
      'Your AI credits balance is too low to continue',
      "Your organization's prepaid balance is insufficient",
      '\n⚠ Your usage limit has been reached. Resets in 2h.\n',
      "step-2: \n⚠ Your organization's prepaid balance is insufficient\n",
    ]) {
      assert.equal(parseAgyQuotaExhaustedError(notice).exhausted, true, `Expected quota exhaustion for: ${notice}`);
      assert.equal(classifyAgyAccountError(notice)?.kind, 'cooldown', `Expected cooldown for: ${notice}`);
    }

    assert.equal(
      classifyAgyAccountError('Google 403 PERMISSION_DENIED on aiplatform.endpoints.predict')?.kind,
      'cooldown',
    );
    assert.equal(
      classifyAgyAccountError('403 PERMISSION_DENIED aiplatform.endpoints.predict VALIDATION_REQUIRED https://accounts.google.com/v')?.kind,
      'verification-required',
    );
    assert.equal(
      classifyAgyAccountError('-32000 403 PERMISSION_DENIED aiplatform.endpoints.predict API_KEY_INVALID'),
      null,
    );

    // Poisoned session and transient 400 INVALID_ARGUMENT must NOT falsely cool down accounts
    for (const nonCooldown of [
      '-32000 mediaresolve: request inline media budget exceeded',
      '-32000 400 INVALID_ARGUMENT: transient mismatch',
    ]) {
      assert.equal(parseAgyQuotaExhaustedError(nonCooldown).exhausted, false);
      assert.equal(classifyAgyAccountError(nonCooldown), null);
    }
    assert.equal(isPoisonedAgySessionError('mediaresolve: request inline media budget exceeded'), true);
  });

  it('aligns classifyAgyQuotaPool and treats managed-account empty buckets + description as quota note rather than failure', async () => {
    assert.equal(classifyAgyQuotaPool('Gemini / Gemma'), 'gemini');
    assert.equal(classifyAgyQuotaPool('tab_completions'), 'gemini');
    assert.equal(classifyAgyQuotaPool('Helium Preview'), 'gemini');
    assert.equal(classifyAgyQuotaPool('o3 / o4-mini'), '3p');

    const managedPayload = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Contact your administrator for usage details.',
              buckets: [],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageJson(managedPayload);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.pool, 'gemini');
    assert.equal((parsed[0] as { description?: string }).description, 'Contact your administrator for usage details.');

    const sb = makeSandbox();
    const mockAgy = path.join(sb.root, 'mock-managed-agy');
    fs.writeFileSync(mockAgy, `#!/bin/sh\nprintf '%s\\n' '${managedPayload}'\n`, { mode: 0o755 });
    const probe = await probeAgyUsage(mockAgy);
    assert.equal(probe.ok, true);
    assert.equal(probe.managedQuotaNote, 'Contact your administrator for usage details.');
    assert.equal(probe.error, undefined);
  });

  it('triggers non-blocking best-effort async quota refresh on quota failover without blocking or throwing', async () => {
    const sb = makeSandbox();
    const dbStore = new DaemonSqliteStore(':memory:');
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const a1 = pool.upsertImportedAccount(
      { token: makeToken('1//0a1', 'a1@example.com'), subscriptionTier: 'Google AI Ultra' },
      { setDefault: true },
    ).account;
    const a2 = pool.upsertImportedAccount(
      { token: makeToken('1//0a2', 'a2@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;

    const refreshedCalls: Array<{ id: string; opts: unknown }> = [];
    let releaseRefresh!: () => void;
    const neverBlocks = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let transitionStarted = false;

    const fakeEngine = {
      agyAccountPool: pool,
      refreshAgyAccountUsage: async (id: string, opts?: unknown) => {
        refreshedCalls.push({ id, opts });
        await neverBlocks;
        throw new Error('simulated async refresh failure');
      },
    };

    const pooled = {
      scopeKey: 'conv:1:main',
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'lead-code',
      harness: 'agy' as const,
      cwd: sb.root,
      agyAccountId: a1.id,
      modelOverride: 'gemini-4-neon',
    } as unknown as PooledScopeSession;

    const handled = await tryExecuteAgyAccountFailover(
      {
        store: dbStore,
        engineService: fakeEngine as never,
        closeScopeSession: async () => {},
        ensureScopeSession: async (inp: { preferredAgyAccountId?: string }) =>
          ({ ...pooled, agyAccountId: inp.preferredAgyAccountId }) as PooledScopeSession,
        startBackgroundTurn: () => {
          transitionStarted = true;
        },
      },
      pooled,
      "Your organization's prepaid balance is insufficient",
    );

    assert.equal(handled, true);
    assert.equal(transitionStarted, true);
    assert.equal(refreshedCalls.length, 1);
    assert.equal(refreshedCalls[0]?.id, a1.id);
    assert.notEqual(a1.id, a2.id);

    // Resolve and let the simulated rejection settle cleanly through the guarded .catch()
    releaseRefresh();
    await new Promise((r) => setTimeout(r, 15));
    dbStore.close();
  });
});
