/**
 * Purpose: Unit and HTTP integration tests for T37 AGY plan-aware model-weighted account allocation.
 * Context: Covers bucket/plan inference, deficit weighted router, sticky rebind, peek safety, router passthrough, and bulk allocations API.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t37-agy-account-allocation.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/index.ts, and ../src/engines/agy-account-allocation.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyAccountPool,
  createMbotDaemon,
  EngineConfigStore,
  getRecommendedModelWeightsForPlan,
  inferAgyAccountPlan,
  resolveScopeRuntimeModelAndEnv,
  type AgyAccountMetadataRecord,
  type AgyAccountMutationResult,
  type AntigravityAccountsSnapshot,
  type StoredAntigravityToken,
} from '../src/index.ts';
import {
  computeAllocationShares,
  filterCompatibleAccountsForModel,
  inferAgyModelBucket,
  isPreferredAccountAllowedForModel,
  resolveEffectiveAccountModelWeight,
  resolveQuotaAwareAccountModelWeight,
  resolveQuotaRemainingForBucket,
  resolveQuotaWeightFactor,
  selectModelWeightedAccount,
} from '../src/engines/agy-account-allocation.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t37-agy-alloc-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, 'agy');
  fs.writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, fakeAgy, dbPath: path.join(stateDir, 'daemon.sqlite') };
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

function makeRecord(overrides: Partial<AgyAccountMetadataRecord> & { id: string }): AgyAccountMetadataRecord {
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
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T37.1: Model bucket & account plan inference', () => {
  it('infers AGY model buckets across neon, carbon, claude, hydrogen, and unknown models', () => {
    assert.equal(inferAgyModelBucket('gemini-4-neon'), 'neon');
    assert.equal(inferAgyModelBucket('gemini-pro-orchestrator-neon'), 'neon');
    assert.equal(inferAgyModelBucket('gemini-4-carbon'), 'carbon');
    assert.equal(inferAgyModelBucket('gemini-pro-orchestrator'), 'carbon');
    assert.equal(inferAgyModelBucket('gemini-argon-preview'), 'carbon');
    assert.equal(inferAgyModelBucket('claude-opus-5-5'), 'claude');
    assert.equal(inferAgyModelBucket('claude-sonnet-4'), 'claude');
    assert.equal(inferAgyModelBucket('gemini-4-hydrogen'), 'hydrogen');
    assert.equal(inferAgyModelBucket('gemini-flash'), 'hydrogen');
    assert.equal(inferAgyModelBucket('unknown-model'), null);
    assert.equal(inferAgyModelBucket(null), null);
    assert.equal(inferAgyModelBucket(undefined), null);
  });

  it('infers account plans from subscriptionTier and returns recommended weights', () => {
    assert.equal(inferAgyAccountPlan('Google AI Ultra'), 'ultra');
    assert.equal(inferAgyAccountPlan('Google AI Pro'), 'pro');
    assert.equal(inferAgyAccountPlan('Pixel Pro Bundle'), 'pixel-pro');
    assert.equal(inferAgyAccountPlan('Google Student Pro'), 'student-pro');
    assert.equal(inferAgyAccountPlan('EDU Workspace'), 'student-pro');
    assert.equal(inferAgyAccountPlan(null), 'free');

    assert.deepEqual(getRecommendedModelWeightsForPlan('ultra'), { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pro'), { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pro-trial'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('pixel-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('student-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('free'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
    assert.deepEqual(getRecommendedModelWeightsForPlan('custom'), { neon: 50, carbon: 50, helium: 50, claude: 50, hydrogen: 50 });
  });
});

describe('T37.2: Pure deficit weighted selection, quota tie-break, and safe fallback', () => {
  it('excludes weight === 0 accounts when positive alternative exists, and falls back safely when all are 0', () => {
    const pixel = makeRecord({ id: 'pixel', plan: 'pixel-pro' });
    const ultra = makeRecord({ id: 'ultra', plan: 'ultra' });

    assert.equal(resolveEffectiveAccountModelWeight(pixel, 'neon'), 0);
    assert.equal(resolveEffectiveAccountModelWeight(ultra, 'neon'), 100);

    const chosenNeon = selectModelWeightedAccount({
      eligible: [pixel, ultra],
      modelId: 'gemini-4-neon',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: pixel.id,
    });
    assert.equal(chosenNeon?.id, 'ultra');

    // Safe fallback when all ready accounts have weight === 0 for neon
    const free = makeRecord({ id: 'free', plan: 'free' });
    const fallbackPick = selectModelWeightedAccount({
      eligible: [pixel, free],
      modelId: 'gemini-4-neon',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: free.id,
    });
    assert.equal(fallbackPick?.id, 'free');
  });

  it('splits dispatches proportionally (70/30) across two Ultra accounts and tie-breaks by bucket quota', () => {
    const u1 = makeRecord({ id: 'u1', plan: 'ultra', modelWeights: { neon: 70 } });
    const u2 = makeRecord({ id: 'u2', plan: 'ultra', modelWeights: { neon: 30 } });
    const shares = computeAllocationShares([u1, u2], 'neon');
    assert.ok(Math.abs((shares.get('u1') ?? 0) - 0.7) < 1e-6);
    assert.ok(Math.abs((shares.get('u2') ?? 0) - 0.3) < 1e-6);

    const assigned = new Map<string, number>();
    const counts = { u1: 0, u2: 0 };
    for (let i = 0; i < 10; i++) {
      const pick = selectModelWeightedAccount({
        eligible: [u1, u2],
        modelId: 'gemini-4-neon',
        activeLeasesByAccount: new Map(),
        assignedCountsByAccount: assigned,
        defaultAccountId: null,
      })!;
      counts[pick.id as 'u1' | 'u2'] += 1;
      assigned.set(pick.id, (assigned.get(pick.id) ?? 0) + 1);
    }
    assert.deepEqual(counts, { u1: 7, u2: 3 });

    // Quota tie-break on equal weights
    const lowClaude = makeRecord({
      id: 'low-claude',
      plan: 'ultra',
      quotaGroups: [
        { groupName: 'Gemini Pro', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 95, resetTime: null }] },
        { groupName: 'Claude', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 20, resetTime: null }] },
      ],
    });
    const highClaude = makeRecord({
      id: 'high-claude',
      plan: 'ultra',
      quotaGroups: [
        { groupName: 'Gemini Pro', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 30, resetTime: null }] },
        { groupName: 'Claude / GPT', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 85, resetTime: null }] },
      ],
    });
    assert.equal(resolveQuotaRemainingForBucket(lowClaude, 'claude'), 20);
    assert.equal(resolveQuotaRemainingForBucket(highClaude, 'claude'), 85);
    const tieWinner = selectModelWeightedAccount({
      eligible: [lowClaude, highClaude],
      modelId: 'claude-opus-5-5',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: 'low-claude',
    });
    assert.equal(tieWinner?.id, 'high-claude');
  });

  it('honors sticky preferred account when weight > 0 and triggers controlled rebind when weight === 0', () => {
    const pixel = makeRecord({ id: 'pixel', plan: 'pixel-pro' });
    const ultra = makeRecord({ id: 'ultra', plan: 'ultra' });

    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel, ultra], 'gemini-4-hydrogen'), true);
    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel, ultra], 'gemini-4-neon'), false);
    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel], 'gemini-4-neon'), true);
  });
});

describe('T37.3: AgyAccountPool model-weighted routing, sticky rebind, peek, and router passthrough', () => {
  it('routes neon/carbon/claude to Ultra and hydrogen/flash to Pro/Pixel-Pro while keeping peek non-mutating', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });

    const pixel = pool.upsertImportedAccount(
      { token: makeToken('1//0pixel', 'pixel@example.com'), subscriptionTier: 'Pixel Pro', label: 'Pixel' },
      { setDefault: true },
    ).account;
    const ultra = pool.upsertImportedAccount(
      { token: makeToken('1//0ultra', 'ultra@example.com'), subscriptionTier: 'Google AI Ultra', label: 'Ultra' },
    ).account;
    pool.updatePoolStrategy('model-weighted');

    // Peek does not mutate counters
    const peeked = pool.selectAccount({ modelId: 'gemini-4-neon', peek: true });
    assert.equal(peeked?.id, ultra.id);
    assert.equal(pool.selectAccount({ modelId: 'gemini-4-neon', peek: true })?.id, ultra.id);

    // Neon/Carbon/Claude go to Ultra; Hydrogen/Flash prefer Pixel Pro (5:1 share vs Ultra 20)
    assert.equal(pool.selectAccount({ modelId: 'gemini-4-neon' })?.id, ultra.id);
    assert.equal(pool.selectAccount({ modelId: 'gemini-pro-orchestrator' })?.id, ultra.id);
    assert.equal(pool.selectAccount({ modelId: 'claude-opus-5-5' })?.id, ultra.id);
    assert.equal(pool.selectAccount({ modelId: 'gemini-4-hydrogen', peek: true })?.id, pixel.id);
    assert.equal(pool.selectAccount({ modelId: 'gemini-flash', peek: true })?.id, pixel.id);
    const hydrogenPicks = Array.from({ length: 6 }, () => pool.selectAccount({ modelId: 'gemini-4-hydrogen' })?.id);
    assert.equal(hydrogenPicks.filter((id) => id === pixel.id).length, 5);
    assert.equal(hydrogenPicks.filter((id) => id === ultra.id).length, 1);

    // Sticky preferred account honored when allowed (pixel on hydrogen)
    assert.equal(pool.selectAccount({ preferredAccountId: pixel.id, modelId: 'gemini-4-hydrogen' })?.id, pixel.id);
    // Controlled rebind when preferred account has weight === 0 for neon while ultra is ready
    assert.equal(pool.selectAccount({ preferredAccountId: pixel.id, modelId: 'gemini-4-neon' })?.id, ultra.id);
  });

  it('forwards effectiveModel from resolveScopeRuntimeModelAndEnv to resolveAgyLaunchIsolation', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const pro = pool.upsertImportedAccount(
      { token: makeToken('1//0pro', 'pro@example.com'), subscriptionTier: 'Student Pro' },
      { setDefault: true },
    ).account;
    const ultra = pool.upsertImportedAccount(
      { token: makeToken('1//0ultra2', 'ultra2@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;
    pool.updatePoolStrategy('model-weighted');

    const fakeEngineService = {
      hasReadyAgyCredential: () => true,
      getAgyAccountsSnapshot: () => pool.getSnapshot(),
      resolveAgyLaunchIsolation: (preferredAccountId?: string, modelId?: string | null) =>
        pool.resolveLaunchIsolation(preferredAccountId, modelId),
    } as never;

    const neonRes = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'gemini-4-neon',
      harness: 'agy',
      smartRoutes: [],
      engineService: fakeEngineService,
    });
    assert.equal(neonRes.effectiveModel, 'gemini-4-neon');
    assert.equal(neonRes.agyAccountId, ultra.id);

    const flashRes = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'gemini-4-hydrogen',
      harness: 'agy',
      smartRoutes: [],
      engineService: fakeEngineService,
    });
    assert.equal(flashRes.effectiveModel, 'gemini-4-hydrogen');
    assert.equal(flashRes.agyAccountId, pro.id);
  });
});

describe('T37.4: HTTP PUT /allocations & PATCH /accounts/:id persistence with zero secret leaks', () => {
  it('bulk-saves strategy, plans, and modelWeights and persists across store reload without leaking tokens', async () => {
    const sb = makeSandbox();
    const rawSecretA = '1//0secret-alloc-alpha-111';
    const rawSecretB = '1//0secret-alloc-beta-222';

    const daemon = createMbotDaemon({
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      dbPath: sb.dbPath,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { env: { PATH: sb.binDir } },
      },
    });

    const responses: string[] = [];
    try {
      const addr = await daemon.start();
      const base = `${addr.baseUrl}/api/engines/antigravity`;
      const pool = daemon.service.engineService.agyAccountPool;
      const a = pool.upsertImportedAccount({ token: makeToken(rawSecretA, 'a@example.com'), subscriptionTier: 'Google AI Ultra' }, { setDefault: true }).account;
      const b = pool.upsertImportedAccount({ token: makeToken(rawSecretB, 'b@example.com'), subscriptionTier: 'Google AI Pro' }).account;

      const patchRes = await fetch(`${base}/accounts/${b.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pixel-pro', modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 } }),
      });
      const patchRaw = await patchRes.text();
      responses.push(patchRaw);
      assert.equal(patchRes.status, 200);
      const patchJson = JSON.parse(patchRaw) as { ok: true; data: AgyAccountMutationResult };
      assert.equal(patchJson.data.account.plan, 'pixel-pro');
      assert.deepEqual(patchJson.data.account.modelWeights, { neon: 0, carbon: 0, claude: 10, hydrogen: 100 });

      const putRes = await fetch(`${base}/allocations`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          strategy: 'model-weighted',
          accounts: [
            { id: a.id, plan: 'ultra', weight: 2, modelWeights: { neon: 90, carbon: 80, claude: 100, hydrogen: 10 } },
            { id: b.id, plan: 'student-pro', weight: 1, modelWeights: { neon: 0 } },
          ],
        }),
      });
      const putRaw = await putRes.text();
      responses.push(putRaw);
      assert.equal(putRes.status, 200);
      const putJson = JSON.parse(putRaw) as { ok: true; snapshot: AntigravityAccountsSnapshot; data: AntigravityAccountsSnapshot };
      assert.equal(putJson.ok, true);
      assert.equal(putJson.snapshot.strategy, 'model-weighted');
      assert.equal(putJson.data.strategy, 'model-weighted');

      const reloadedStore = new EngineConfigStore(sb.stateDir);
      const cfg = reloadedStore.getConfig();
      assert.equal(cfg.agyPoolStrategy, 'model-weighted');
      const savedA = cfg.agyAccounts.find((x) => x.id === a.id)!;
      const savedB = cfg.agyAccounts.find((x) => x.id === b.id)!;
      assert.equal(savedA.plan, 'ultra');
      assert.equal(savedA.weight, 2);
      assert.deepEqual(savedA.modelWeights, { neon: 90, carbon: 80, claude: 100, hydrogen: 10 });
      assert.equal(savedB.plan, 'student-pro');
      assert.deepEqual(savedB.modelWeights, { neon: 0, carbon: 0, claude: 10, hydrogen: 100 });

      const enginesJson = fs.readFileSync(path.join(sb.stateDir, 'engines.json'), 'utf8');
      const combined = [...responses, enginesJson].join('\n');
      for (const secret of [rawSecretA, rawSecretB, `ya29.${rawSecretA}`, `ya29.${rawSecretB}`]) {
        assert.equal(combined.includes(secret), false, `Secret leaked: ${secret}`);
      }
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});

describe('T190: Quota-aware weighting, 0%-exhausted filtering, and strategy consistency', () => {
  const geminiQuota = (remainingPercent: number) => [
    { groupName: 'Gemini Models', pool: 'gemini' as const, buckets: [{ id: 'g-weekly', label: 'Weekly', window: 'weekly', remainingPercent, resetTime: null }] },
  ];

  it('applies exact frozen quota weight factors and keeps static resolveEffectiveAccountModelWeight unchanged', () => {
    assert.equal(resolveQuotaWeightFactor(0), 0);
    assert.equal(resolveQuotaWeightFactor(-5), 0);
    assert.equal(resolveQuotaWeightFactor(2), 0.1);
    assert.equal(resolveQuotaWeightFactor(5), 0.1);
    assert.equal(resolveQuotaWeightFactor(6), 0.4);
    assert.equal(resolveQuotaWeightFactor(15), 0.4);
    assert.equal(resolveQuotaWeightFactor(16), 1);
    assert.equal(resolveQuotaWeightFactor(100), 1);

    const lowUltra = makeRecord({ id: 'u-low', plan: 'ultra', quotaGroups: geminiQuota(2) });
    assert.equal(resolveEffectiveAccountModelWeight(lowUltra, 'neon'), 100);
    assert.equal(resolveQuotaAwareAccountModelWeight(lowUltra, 'neon', 'gemini-4-neon'), 10);
  });

  it('excludes 0%-exhausted accounts from filterCompatibleAccountsForModel, sticky rebind, and computeAllocationShares', () => {
    const exhaustedFree = makeRecord({ id: 'free-0', plan: 'free', quotaGroups: geminiQuota(0) });
    const healthyPro = makeRecord({ id: 'pro-80', plan: 'pro', quotaGroups: geminiQuota(80) });
    const lowPro = makeRecord({ id: 'pro-2', plan: 'pro', quotaGroups: geminiQuota(2) });
    const pausedPro = makeRecord({ id: 'pro-paused', plan: 'pro', paused: true, quotaGroups: geminiQuota(90) });

    assert.deepEqual(
      filterCompatibleAccountsForModel([exhaustedFree, healthyPro], 'gemini-4-hydrogen').map((a) => a.id),
      ['pro-80'],
    );
    // Sticky rotates off 0%-exhausted account when non-exhausted alternative exists
    assert.equal(isPreferredAccountAllowedForModel(exhaustedFree, [exhaustedFree, healthyPro], 'gemini-4-hydrogen'), false);
    assert.equal(isPreferredAccountAllowedForModel(exhaustedFree, [exhaustedFree], 'gemini-4-hydrogen'), true);

    // Low-quota account is derated (0.1x) so healthy account gets ~10x share and wins first pick despite lower static weight
    const highWeightLowQuota = makeRecord({ id: 'ultra-2', plan: 'ultra', quotaGroups: geminiQuota(2) }); // 100 * 0.1 = 10
    const lowerWeightHealthy = makeRecord({ id: 'pro-84', plan: 'pro', modelWeights: { neon: 20 }, quotaGroups: geminiQuota(84) }); // 20 * 1.0 = 20
    const picked = selectModelWeightedAccount({
      eligible: [highWeightLowQuota, lowerWeightHealthy],
      modelId: 'gemini-4-neon',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: 'ultra-2',
    });
    assert.equal(picked?.id, 'pro-84');

    // computeAllocationShares excludes 0% and paused, and reflects derated 2% weight; healthy shares sum to 1
    const shares = computeAllocationShares([exhaustedFree, pausedPro, healthyPro, lowPro], 'hydrogen');
    assert.equal(shares.get('free-0'), 0);
    assert.equal(shares.get('pro-paused'), 0);
    assert.ok(Math.abs((shares.get('pro-80') ?? 0) - 100 / 110) < 1e-6);
    assert.ok(Math.abs((shares.get('pro-2') ?? 0) - 10 / 110) < 1e-6);
  });

  it('skips 0%-exhausted accounts across all pool strategies when modelId is given and falls back when all exhausted', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const a0 = pool.upsertImportedAccount({ token: makeToken('1//0z0', 'z0@example.com'), subscriptionTier: 'Google AI Pro' }, { setDefault: true }).account;
    const a1 = pool.upsertImportedAccount({ token: makeToken('1//0z1', 'z1@example.com'), subscriptionTier: 'Google AI Pro' }).account;
    store.updateAgyAccount(a0.id, { quotaGroups: geminiQuota(0) });
    store.updateAgyAccount(a1.id, { quotaGroups: geminiQuota(75) });

    for (const strategy of ['order', 'round-robin', 'least-busy', 'model-weighted'] as const) {
      pool.updatePoolStrategy(strategy);
      assert.equal(pool.selectAccount({ modelId: 'gemini-4-hydrogen' })?.id, a1.id, `strategy=${strategy}`);
    }

    // Fallback when ALL eligible accounts are 0%-exhausted
    store.updateAgyAccount(a1.id, { quotaGroups: geminiQuota(0) });
    pool.updatePoolStrategy('order');
    assert.equal(pool.selectAccount({ modelId: 'gemini-4-hydrogen' })?.id, a0.id);
  });
});
