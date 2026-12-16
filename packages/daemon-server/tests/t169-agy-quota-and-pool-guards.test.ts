/**
 * Purpose: Track T169 tests for AGY quota probe hardening, 403 access-denied circuit breaker, and 3p vs gemini pool isolation.
 * Context: Verifies normalizeAgyResetTime zero-epoch handling, 30-min access_denied cooldown, and non-disqualification of gemini models when 3p is exhausted.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t169-agy-quota-and-pool-guards.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../src/engines/*, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyAccountPool,
  EngineConfigStore,
  resolveAccountAgyAuthPaths,
  type AgyAccountMetadataRecord,
  type SmartRouteRecord,
  type StoredAntigravityToken,
} from '../src/index.ts';
import {
  inferAgyQuotaPoolForModel,
  isAgyPoolExhaustedForModel,
  resolveQuotaRemainingForBucket,
  resolveQuotaRemainingForModel,
  resolveQuotaRemainingForPool,
  selectModelWeightedAccount,
} from '../src/engines/agy-account-allocation.ts';
import {
  isAgyUsageAccessDeniedError,
  normalizeAgyResetTime,
  parseAgyUsageJson,
  probeAgyUsage,
} from '../src/engines/agy-account-usage.ts';
import {
  ACCESS_DENIED_COOLDOWN_MS,
  clearAgyUsageFailureBackoff,
  isAgyAccessDeniedError,
  readAgyUsageThrottleState,
  recordAgyUsageAccessDenied,
  recordAgyUsageProbeResult,
  shouldRefreshAgyUsage,
} from '../src/engines/agy-usage-throttle.ts';
import { createAgyPoolMetricsResolver } from '../src/engines/smart-route-dry-run.ts';
import { resolveSmartRouteTarget } from '../src/engines/smart-route-resolver.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t169-quota-'));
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

function makeAccount(
  id: string,
  quotaGroups: AgyAccountMetadataRecord['quotaGroups'],
  overrides?: Partial<AgyAccountMetadataRecord>,
): AgyAccountMetadataRecord {
  const now = new Date().toISOString();
  return {
    id,
    label: id,
    email: `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: 'Google AI Ultra',
    plan: 'ultra',
    paused: false,
    weight: 1,
    concurrencyLimit: null,
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups,
    quotaUpdatedAt: now,
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T169-4A: normalizeAgyResetTime zero-value epoch/date filtering', () => {
  it('treats zero-value epoch strings, zero/negative numbers, and <= 1970 dates as null', () => {
    for (const bad of [
      '0',
      '-0',
      '-1',
      '0.0',
      '0001-01-01T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '1970-01-01T00:00:00Z',
      '1970-01-01T08:00:00+08:00',
      '1969-12-31T23:59:59Z',
      0,
      -500,
      Number.NaN,
      null,
      undefined,
      '',
    ]) {
      assert.equal(normalizeAgyResetTime(bad), null, `Expected null for ${String(bad)}`);
    }
    assert.equal(normalizeAgyResetTime('2026-12-20T00:00:00Z'), '2026-12-20T00:00:00Z');
    assert.equal(normalizeAgyResetTime(1_800_000_000), new Date(1_800_000_000 * 1_000).toISOString());

    const groups = parseAgyUsageJson(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.8, reset_time: '0001-01-01T00:00:00Z' },
                  { window: 'weekly', remaining_fraction: 0.9, reset_time: '1970-01-01T00:00:00Z' },
                ],
              },
            ],
          },
        },
      }),
    );
    assert.equal(groups[0]?.buckets[0]?.resetTime, null);
    assert.equal(groups[0]?.buckets[1]?.resetTime, null);
  });
});

describe('T169-4B: 30-minute access_denied circuit breaker on HTTP 403 / PERMISSION_DENIED', () => {
  it('classifies 403 / Access Denied / PERMISSION_DENIED in probeAgyUsage and agy-usage-throttle', async () => {
    assert.equal(isAgyUsageAccessDeniedError('HTTP 403 Forbidden'), true);
    assert.equal(isAgyUsageAccessDeniedError('Access Denied for user'), true);
    assert.equal(isAgyUsageAccessDeniedError('PERMISSION_DENIED: quota api disabled'), true);
    assert.equal(isAgyAccessDeniedError('HTTP 403 Access Denied'), true);
    assert.equal(isAgyAccessDeniedError('ETIMEDOUT'), false);

    const sb = makeSandbox();
    const mock403 = path.join(sb.root, 'mock-agy-403');
    fs.writeFileSync(mock403, '#!/bin/sh\necho "PERMISSION_DENIED: HTTP 403 Access Denied" >&2\nexit 1\n', {
      mode: 0o755,
    });
    const probe = await probeAgyUsage(mock403);
    assert.equal(probe.ok, false);
    assert.equal(probe.accessDenied, true);
    assert.equal(probe.errorKind, 'access_denied');
  });

  it('opens a 30-min access_denied cooldown in usage-throttle.json and prevents refresh loops on AgyAccountPool', async () => {
    assert.equal(ACCESS_DENIED_COOLDOWN_MS, 30 * 60_000);
    const sb = makeSandbox();
    const accountDir = path.join(sb.stateDir, 'acc-denied');
    const t0 = 1_700_000_000_000;

    const recorded = recordAgyUsageProbeResult(accountDir, {
      ok: false,
      error: 'PERMISSION_DENIED (HTTP 403)',
      nowMs: t0,
    });
    assert.equal(recorded.denyReason, 'access_denied');
    assert.equal(recorded.deniedUntilMs, t0 + ACCESS_DENIED_COOLDOWN_MS);

    const persisted = readAgyUsageThrottleState(accountDir)!;
    assert.equal(persisted.deniedUntilMs, t0 + ACCESS_DENIED_COOLDOWN_MS);

    const blockedAt15m = shouldRefreshAgyUsage({ state: persisted, nowMs: t0 + 15 * 60_000 });
    assert.equal(blockedAt15m.shouldRefresh, false);
    assert.equal(blockedAt15m.reason, 'failure-backoff');
    assert.equal(blockedAt15m.circuitBreaker, 'access_denied');
    assert.equal(blockedAt15m.retryAfterMs, 15 * 60_000);

    const allowedAt30m = shouldRefreshAgyUsage({ state: persisted, nowMs: t0 + ACCESS_DENIED_COOLDOWN_MS });
    assert.equal(allowedAt30m.shouldRefresh, true);

    const forced = shouldRefreshAgyUsage({ state: persisted, nowMs: t0 + 1_000, force: true });
    assert.deepEqual(forced, { shouldRefresh: true, reason: 'forced' });

    // Clearing or succeeding resets the circuit breaker
    clearAgyUsageFailureBackoff(accountDir);
    assert.equal(readAgyUsageThrottleState(accountDir)?.deniedUntilMs, undefined);

    // AgyAccountPool skips probing on an account with quotaGroups=[] while access_denied circuit is open
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const imported = pool.upsertImportedAccount(
      { token: makeToken('1//0denied-pool', 'denied@example.com') },
      { setDefault: true },
    );
    const paths = resolveAccountAgyAuthPaths(sb.stateDir, imported.account.id);
    recordAgyUsageAccessDenied(paths.accountDir, 'HTTP 403 Access Denied', t0);

    let probeCalls = 0;
    await pool.refreshAccountUsage(
      imported.account.id,
      '/usr/bin/agy',
      async () => {
        probeCalls += 1;
        return { ok: true, quotaGroups: [] };
      },
      undefined,
      { nowMs: t0 + 10 * 60_000 },
    );
    assert.equal(probeCalls, 0);
  });
});

describe('T169-4C: 3p (Claude/GPT) exhaustion never disqualifies gemini pool models', () => {
  it('isolates gemini pool models from exhausted 3p quotas across allocation and smart routing', () => {
    assert.equal(inferAgyQuotaPoolForModel('gemini-4-neon'), 'gemini');
    assert.equal(inferAgyQuotaPoolForModel('gemini-3-pro'), 'gemini');
    assert.equal(inferAgyQuotaPoolForModel('claude-opus-5-5'), '3p');
    assert.equal(inferAgyQuotaPoolForModel('gpt-5'), '3p');

    const accGeminiHealthy3pExhausted = makeAccount('acc-a', [
      { groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 88, resetTime: null }] },
      { groupName: 'Claude and GPT models', pool: '3p', buckets: [{ id: '3p-5h', label: '5h', window: '5h', remainingPercent: 0, resetTime: null }] },
    ]);
    const accOnly3pExhausted = makeAccount('acc-only-3p', [
      { groupName: 'Claude and GPT models', pool: '3p', buckets: [{ id: '3p-5h', label: '5h', window: '5h', remainingPercent: 0, resetTime: null }] },
    ]);
    const accBothHalf = makeAccount('acc-b', [
      { groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 40, resetTime: null }] },
      { groupName: 'Claude and GPT models', pool: '3p', buckets: [{ id: '3p-5h', label: '5h', window: '5h', remainingPercent: 90, resetTime: null }] },
    ]);

    assert.equal(resolveQuotaRemainingForPool(accGeminiHealthy3pExhausted, 'gemini'), 88);
    assert.equal(resolveQuotaRemainingForPool(accGeminiHealthy3pExhausted, '3p'), 0);
    assert.equal(resolveQuotaRemainingForBucket(accGeminiHealthy3pExhausted, 'neon'), 88);
    assert.equal(resolveQuotaRemainingForBucket(accGeminiHealthy3pExhausted, 'claude'), 0);
    assert.equal(resolveQuotaRemainingForModel(accGeminiHealthy3pExhausted, 'gemini-2.5-pro'), 88);
    assert.equal(resolveQuotaRemainingForModel(accOnly3pExhausted, 'gemini-4-hydrogen'), 100);
    assert.equal(isAgyPoolExhaustedForModel(accGeminiHealthy3pExhausted, 'gemini-4-neon'), false);
    assert.equal(isAgyPoolExhaustedForModel(accGeminiHealthy3pExhausted, 'claude-opus-5-5'), true);

    // Selecting for a gemini model prefers acc-a (88% gemini) even though acc-a has 0% 3p!
    const pickedGemini = selectModelWeightedAccount({
      eligible: [accBothHalf, accGeminiHealthy3pExhausted],
      modelId: 'gemini-4-neon',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: null,
    });
    assert.equal(pickedGemini?.id, 'acc-a');

    // Selecting for claude prefers acc-b (90% 3p) over acc-a (0% 3p)
    const pickedClaude = selectModelWeightedAccount({
      eligible: [accGeminiHealthy3pExhausted, accBothHalf],
      modelId: 'claude-opus-5-5',
      activeLeasesByAccount: new Map(),
      assignedCountsByAccount: new Map(),
      defaultAccountId: null,
    });
    assert.equal(pickedClaude?.id, 'acc-b');

    // AgyAccountPool + SmartRoute resolver never disqualify gemini route when 3p is 0%
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const imported = pool.upsertImportedAccount(
      { token: makeToken('1//0pool-iso', 'iso@example.com'), subscriptionTier: 'Google AI Ultra' },
      { setDefault: true },
    ).account;
    store.updateAgyAccount(imported.id, {
      quotaGroups: accGeminiHealthy3pExhausted.quotaGroups,
    });
    pool.updatePoolStrategy('model-weighted');

    const selected = pool.selectAccount({ modelId: 'gemini-4-neon' });
    assert.equal(selected?.id, imported.id);

    const route: SmartRouteRecord = {
      id: 'r-gemini-guard',
      name: 'Gemini Guard Route',
      strategy: 'auto',
      priorityPreset: 'balanced',
      sources: [
        { engine: 'agy', modelId: 'gemini-4-neon', tier: 'primary', weight: 80 },
        { engine: 'claude-code', modelId: 'claude-sonnet-4-5', tier: 'fallback', weight: 20 },
      ],
      updatedAt: new Date().toISOString(),
    };
    const metricsResolver = createAgyPoolMetricsResolver(pool.listAccounts());
    const routed = resolveSmartRouteTarget('route:r-gemini-guard', [route], undefined, () => true, metricsResolver);
    assert.equal(routed?.engine, 'agy');
    assert.equal(routed?.modelId, 'gemini-4-neon');
  });
});
