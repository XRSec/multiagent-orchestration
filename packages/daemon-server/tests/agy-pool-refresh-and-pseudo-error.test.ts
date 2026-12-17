/**
 * Purpose: Regression tests for Antigravity usage probe verification detection, ⚠ pseudo-success failover, and concurrent engine-store writes.
 * Context: Verifies buildUsageProbeAccountPatch, extractPseudoSuccessAgyError, unknown model key M532 failover, and EngineConfigStore tmp uniqueness.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/agy-pool-refresh-and-pseudo-error.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, ../src/engines/*, ../src/orchestrator/agy-account-failover.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveSyncedAgyPlanAndWeights } from '../src/engines/agy-account-allocation.ts';
import { buildUsageProbeAccountPatch } from '../src/engines/agy-account-usage.ts';
import { AgyAccountPool } from '../src/engines/agy-account-pool.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { EngineConfigStore } from '../src/engines/engine-store.ts';
import {
  classifyAgyAccountError,
  extractPseudoSuccessAgyError,
  extractStandalonePseudoSuccessAgyError,
  recordPassiveAgySettledOutcome,
} from '../src/orchestrator/agy-account-failover.ts';

describe('Antigravity usage probe verification & ⚠ pseudo-success error handling', () => {
  it('marks verificationRequired on #3501/VALIDATION_REQUIRED usage probe failure and clears it on success', () => {
    const failPatch = buildUsageProbeAccountPatch({
      ok: false,
      quotaGroups: [],
      error: 'PERMISSION_DENIED (code 403): SUBSCRIPTION_REQUIRED (#3501) Verify your account at https://example.test/verify?t=1',
    });
    assert.equal(failPatch.verificationRequired, true);
    assert.equal(failPatch.verificationUrl, 'https://example.test/verify?t=1');

    const okPatch = buildUsageProbeAccountPatch({ ok: true, quotaGroups: [] });
    assert.equal(okPatch.verificationRequired, false);
    assert.equal(okPatch.verificationUrl, null);
    assert.equal(okPatch.cooldownUntil, null);
    assert.equal(okPatch.lastError, null);
  });

  it('classifies MODEL_PLACEHOLDER_M532 executor error and VALIDATION_REQUIRED / invalid_rapt', () => {
    assert.deepEqual(
      classifyAgyAccountError('failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'),
      { kind: 'cooldown', cooldownMs: 10 * 60_000 },
    );
    assert.deepEqual(
      classifyAgyAccountError('VALIDATION_REQUIRED: https://example.test/signin/continue?s=1'),
      { kind: 'verification-required', verificationUrl: 'https://example.test/signin/continue?s=1' },
    );
    assert.equal(classifyAgyAccountError('invalid_rapt token')?.kind, 'verification-required');
  });

  it('extracts standalone and trailing ⚠ pseudo-success errors and cools down account on completed outcome', () => {
    const standalone = '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found\n';
    assert.equal(
      extractStandalonePseudoSuccessAgyError(standalone),
      'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found',
    );
    const mixed = '已完成核查。\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n';
    assert.equal(extractStandalonePseudoSuccessAgyError(mixed), null);
    assert.match(extractPseudoSuccessAgyError(mixed) ?? '', /MODEL_PLACEHOLDER_M532/);

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-pseudo-'));
    try {
      const store = new EngineConfigStore(stateDir);
      const pool = new AgyAccountPool({ stateDir, store });
      const created = pool.upsertImportedAccount({
        token: {
          auth_method: 'consumer',
          id_token_email: 'test-ultra@example.com',
          token: { access_token: '', refresh_token: '1//0gTestRefreshToken12345', token_type: 'Bearer', expiry: '1970-01-01T00:00:00Z' },
        },
      }).account;
      recordPassiveAgySettledOutcome(pool, { harness: 'agy', agyAccountId: created.id }, { kind: 'completed', replyText: mixed });
      const after = pool.listAccounts().find((a) => a.id === created.id);
      assert.equal(after?.status, 'cooldown');
      assert.match(after?.lastError ?? '', /MODEL_PLACEHOLDER_M532/);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});


describe('Antigravity subscriptionTier / plan sync on refresh and re-import', () => {
  const makeToken = (refresh: string, email: string) => ({
    auth_method: 'consumer' as const,
    id_token_email: email,
    token: { access_token: '', refresh_token: refresh, token_type: 'Bearer', expiry: '1970-01-01T00:00:00Z' },
  });

  it('downgrades Ultra -> Free and resets modelWeights, while preserving compatible manual Pro refinements', () => {
    const downgraded = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Ultra',
        plan: 'ultra',
        modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      },
      'Antigravity Starter Quota',
    );
    assert.equal(downgraded.subscriptionTier, 'Antigravity Starter Quota');
    assert.equal(downgraded.plan, 'free');
    assert.deepEqual(downgraded.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });
    assert.equal(downgraded.planChanged, true);

    const preservedStudent = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Pro',
        plan: 'student-pro',
        modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 },
      },
      'Google AI Pro',
    );
    assert.equal(preservedStudent.plan, 'student-pro');
    assert.deepEqual(preservedStudent.modelWeights, { neon: 0, carbon: 0, claude: 10, hydrogen: 100 });
    assert.equal(preservedStudent.planChanged, false);

    const downgradedStudent = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Pro',
        plan: 'student-pro',
        modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 },
      },
      'Antigravity Starter Quota',
    );
    assert.equal(downgradedStudent.plan, 'free');
    assert.deepEqual(downgradedStudent.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });

    const selfHealed = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Antigravity Starter Quota',
        plan: 'ultra',
        modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      },
      'Antigravity Starter Quota',
    );
    assert.equal(selfHealed.plan, 'free');
    assert.deepEqual(selfHealed.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });

    const missingTier = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Ultra',
        plan: 'ultra',
        modelWeights: { neon: 80, carbon: 80, claude: 80, hydrogen: 20 },
      },
      null,
    );
    assert.equal(missingTier.subscriptionTier, 'Google AI Ultra');
    assert.equal(missingTier.plan, 'ultra');

    const trialSelfHeal = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Pro · Trial',
        plan: 'pro',
        modelWeights: { neon: 15, carbon: 10, claude: 15, hydrogen: 100 },
      },
      'Google AI Pro · Trial',
    );
    assert.equal(trialSelfHeal.plan, 'pro-trial');
    assert.deepEqual(trialSelfHeal.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });
    assert.equal(trialSelfHeal.planChanged, true);

    const customDowngradedToTrial = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Pro',
        plan: 'custom',
        modelWeights: { neon: 50, carbon: 50, claude: 50, hydrogen: 50 },
      },
      'Google AI Pro · Trial',
    );
    assert.equal(customDowngradedToTrial.plan, 'pro-trial');
    assert.deepEqual(customDowngradedToTrial.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });
    assert.equal(customDowngradedToTrial.planChanged, true);

    const upgradedFromTrial = resolveSyncedAgyPlanAndWeights(
      {
        subscriptionTier: 'Google AI Pro · Trial',
        plan: 'pro-trial',
        modelWeights: { neon: 0, carbon: 0, claude: 0, hydrogen: 100 },
      },
      'Google AI Pro',
    );
    assert.equal(upgradedFromTrial.plan, 'pro');
    assert.deepEqual(upgradedFromTrial.modelWeights, { neon: 15, carbon: 10, claude: 15, hydrogen: 100 });
    assert.equal(upgradedFromTrial.planChanged, true);
    assert.deepEqual(missingTier.modelWeights, { neon: 80, carbon: 80, claude: 80, hydrogen: 20 });
  });

  it('updates plan and modelWeights when re-importing an existing downgraded account instead of locking existing.plan', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-reimport-tier-'));
    try {
      const store = new EngineConfigStore(stateDir);
      const pool = new AgyAccountPool({ stateDir, store });
      const tok = makeToken('1//0gReimportDowngradeToken', 'downgrade@example.com');

      const first = pool.upsertImportedAccount({ token: tok, subscriptionTier: 'Google AI Ultra' }, { setDefault: true }).account;
      assert.equal(first.plan, 'ultra');
      pool.updateAccount(first.id, { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } });

      const reimported = pool.upsertImportedAccount({ token: tok, subscriptionTier: 'Antigravity Starter Quota' }).account;
      assert.equal(reimported.id, first.id);
      assert.equal(reimported.subscriptionTier, 'Antigravity Starter Quota');
      assert.equal(reimported.plan, 'free');
      assert.deepEqual(reimported.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });

      // Re-importing with null tier (e.g. skipVerify) preserves current tier/plan
      const kept = pool.upsertImportedAccount({ token: tok, subscriptionTier: null }).account;
      assert.equal(kept.subscriptionTier, 'Antigravity Starter Quota');
      assert.equal(kept.plan, 'free');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('syncs subscriptionTier/plan/modelWeights during refreshAccountUsage and degrades safely on tier probe error', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-refresh-tier-'));
    try {
      const store = new EngineConfigStore(stateDir);
      const pool = new AgyAccountPool({ stateDir, store });
      const created = pool.upsertImportedAccount(
        { token: makeToken('1//0gRefreshTierToken', 'refresh-tier@example.com'), subscriptionTier: 'Google AI Ultra' },
        { setDefault: true },
      ).account;
      pool.updateAccount(created.id, { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } });

      const okUsage = async () => ({
        ok: true,
        quotaGroups: [{ groupName: 'Gemini Models', buckets: [{ id: 'gemini-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 95, resetTime: null }] }],
      });

      // Tier probe failure must not break usage refresh or clobber existing tier
      const resilient = await pool.refreshAccountUsage(
        created.id,
        '/usr/bin/agy',
        okUsage,
        undefined,
        {
          force: true,
          probeTierFn: async () => { throw new Error('ACP handshake timeout'); },
        },
      );
      assert.equal(resilient.account.plan, 'ultra');
      assert.equal(resilient.account.quotaGroups[0]?.buckets[0]?.remainingPercent, 95);

      // Tier probe reporting Starter Quota downgrades plan -> free and resets weights
      const downgraded = await pool.refreshAccountUsage(
        created.id,
        '/usr/bin/agy',
        okUsage,
        undefined,
        {
          force: true,
          probeTierFn: async () => ({ subscriptionTier: 'Antigravity Starter Quota' }),
        },
      );
      assert.equal(downgraded.account.subscriptionTier, 'Antigravity Starter Quota');
      assert.equal(downgraded.account.plan, 'free');
      assert.deepEqual(downgraded.account.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });
      assert.equal(store.getAgyAccount(created.id)?.plan, 'free');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('wires verifyAntigravityTokenFn through EngineService.refreshAgyAccountUsage to update downgraded tier', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-eng-refresh-tier-'));
    const stateDir = path.join(root, 'state');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const fakeAgy = path.join(binDir, 'agy');
    fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try {
      let currentTier = 'Google AI Ultra';
      const engine = new EngineService({
        stateDir,
        workspaceRoot: root,
        hostHomeDir: root,
        binaryOptions: { env: { PATH: binDir }, homeDir: root },
        verifyAntigravityTokenFn: async () => ({ subscriptionTier: currentTier }),
        probeAgyUsageFn: async () => ({
          ok: true,
          quotaGroups: [{ groupName: 'Gemini Models', buckets: [{ id: 'gemini-weekly', label: 'Weekly', window: 'weekly', remainingPercent: 90, resetTime: null }] }],
        }),
      });
      const acc = engine.agyAccountPool.upsertImportedAccount(
        { token: makeToken('1//0gEngineRefreshTier', 'eng-tier@example.com'), subscriptionTier: 'Google AI Ultra' },
        { setDefault: true },
      ).account;
      engine.updateAgyAccount(acc.id, { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } });

      currentTier = 'Antigravity Starter Quota';
      const refreshed = await engine.refreshAgyAccountUsage(acc.id, { force: true });
      assert.equal(refreshed.account.subscriptionTier, 'Antigravity Starter Quota');
      assert.equal(refreshed.account.plan, 'free');
      assert.deepEqual(refreshed.account.modelWeights, { neon: 0, carbon: 0, claude: 0, hydrogen: 100 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
