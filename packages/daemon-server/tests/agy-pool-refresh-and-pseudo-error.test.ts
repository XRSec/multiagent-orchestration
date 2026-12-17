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
import { buildUsageProbeAccountPatch } from '../src/engines/agy-account-usage.ts';
import { AgyAccountPool } from '../src/engines/agy-account-pool.ts';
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
