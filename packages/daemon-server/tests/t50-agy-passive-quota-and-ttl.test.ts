/**
 * Purpose: Verification tests for Track T50 long AGY quota TTLs, passive 429 error parsing, and cooldown failover.
 * Context: Validates 60m/12h TTLs in agy-usage-throttle, parseAgyQuotaExhaustedError, and AgyAccountPool.recordPassiveAccountError.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t50-agy-passive-quota-and-ttl.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../src/engines/agy-usage-throttle.ts, agy-passive-quota.ts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ACTIVE_USAGE_TTL_MS,
  AGY_USAGE_THROTTLE_FILENAME,
  IDLE_USAGE_TTL_MS,
  readAgyUsageThrottleState,
  shouldRefreshAgyUsage,
  type AgyUsageThrottleState,
} from '../src/engines/agy-usage-throttle.ts';
import {
  DEFAULT_PASSIVE_COOLDOWN_MS,
  MAX_PASSIVE_COOLDOWN_MS,
  MIN_PASSIVE_COOLDOWN_MS,
  parseAgyQuotaExhaustedError,
} from '../src/engines/agy-passive-quota.ts';
import {
  AgyAccountPool,
  EngineConfigStore,
  resolveAccountAgyAuthPaths,
  type StoredAntigravityToken,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t50-passive-ttl-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: 'ya29.test-t50-access',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function makeThrottleState(overrides: Partial<AgyUsageThrottleState>): AgyUsageThrottleState {
  return {
    checkedAtMs: 1_700_000_000_000,
    lastActivityAtMs: 0,
    ok: true,
    consecutiveFailures: 0,
    resetTimesMs: [],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Track T50 Suite 1: Long AGY Usage TTL (60m active / 12h idle)', () => {
  it('exports 60m active TTL and 12h idle TTL constants', () => {
    assert.equal(ACTIVE_USAGE_TTL_MS, 60 * 60_000);
    assert.equal(IDLE_USAGE_TTL_MS, 12 * 60 * 60_000);
  });

  it('skips refresh at 30m and refreshes at 61m when active', () => {
    const checkedAtMs = 1_700_000_000_000;
    const activeState = makeThrottleState({ checkedAtMs, lastActivityAtMs: checkedAtMs + 1_000 });

    const at30m = shouldRefreshAgyUsage({ state: activeState, nowMs: checkedAtMs + 30 * 60_000 });
    assert.equal(at30m.shouldRefresh, false);
    assert.equal(at30m.reason, 'active-ttl');
    assert.equal(at30m.retryAfterMs, 30 * 60_000);

    const at61m = shouldRefreshAgyUsage({ state: activeState, nowMs: checkedAtMs + 61 * 60_000 });
    assert.deepEqual(at61m, { shouldRefresh: true, reason: 'active-ttl-elapsed' });
  });

  it('skips refresh at 6h and refreshes at 12h+1m when idle', () => {
    const checkedAtMs = 1_700_000_000_000;
    const idleState = makeThrottleState({ checkedAtMs, lastActivityAtMs: checkedAtMs });

    const at6h = shouldRefreshAgyUsage({ state: idleState, nowMs: checkedAtMs + 6 * 60 * 60_000 });
    assert.equal(at6h.shouldRefresh, false);
    assert.equal(at6h.reason, 'idle-ttl');
    assert.equal(at6h.retryAfterMs, 6 * 60 * 60_000);

    const at12h1m = shouldRefreshAgyUsage({ state: idleState, nowMs: checkedAtMs + 12 * 60 * 60_000 + 60_000 });
    assert.deepEqual(at12h1m, { shouldRefresh: true, reason: 'idle-ttl-elapsed' });
  });

  it('always refreshes on force: true or crossed resetTime', () => {
    const checkedAtMs = 1_700_000_000_000;
    const activeState = makeThrottleState({
      checkedAtMs,
      lastActivityAtMs: checkedAtMs + 1_000,
      resetTimesMs: [checkedAtMs + 2 * 60_000],
    });

    const forced = shouldRefreshAgyUsage({ state: activeState, nowMs: checkedAtMs + 60_000, force: true });
    assert.deepEqual(forced, { shouldRefresh: true, reason: 'forced' });

    const crossedReset = shouldRefreshAgyUsage({ state: activeState, nowMs: checkedAtMs + 10 * 60_000 });
    assert.deepEqual(crossedReset, { shouldRefresh: true, reason: 'reset-boundary' });
  });
});

describe('Track T50 Suite 2: parseAgyQuotaExhaustedError Classifier & Reset Hint Parsing', () => {
  it('detects HTTP 429, RESOURCE_EXHAUSTED, quota exceeded, and rate limit with default 30m cooldown', () => {
    assert.equal(DEFAULT_PASSIVE_COOLDOWN_MS, 30 * 60_000);
    const nowMs = Date.parse('2026-12-08T08:00:00.000Z');
    const samples = ['HTTP 429 from upstream', 'RESOURCE_EXHAUSTED', 'Model quota exceeded', 'rate limit hit'];

    for (const msg of samples) {
      const parsed = parseAgyQuotaExhaustedError(msg, nowMs);
      assert.equal(parsed.exhausted, true, `expected exhausted for: ${msg}`);
      assert.equal(parsed.cooldownMs, DEFAULT_PASSIVE_COOLDOWN_MS);
      assert.equal(parsed.cooldownUntilIso, new Date(nowMs + DEFAULT_PASSIVE_COOLDOWN_MS).toISOString());
    }
  });

  it('parses retry after 90s, reset in 45m, and future ISO timestamps accurately', () => {
    const nowMs = Date.parse('2026-12-08T08:00:00.000Z');

    const retry90s = parseAgyQuotaExhaustedError('HTTP 429: retry after 90s', nowMs);
    assert.equal(retry90s.exhausted, true);
    assert.equal(retry90s.cooldownMs, 90_000);
    assert.equal(retry90s.cooldownUntilIso, '2026-12-08T08:01:30.000Z');

    const reset45m = parseAgyQuotaExhaustedError('RESOURCE_EXHAUSTED: reset in 45m', nowMs);
    assert.equal(reset45m.exhausted, true);
    assert.equal(reset45m.cooldownMs, 45 * 60_000);
    assert.equal(reset45m.cooldownUntilIso, '2026-12-08T08:45:00.000Z');

    const isoHint = parseAgyQuotaExhaustedError('429 quota exceeded until 2026-12-08T11:00:00.000Z', nowMs);
    assert.equal(isoHint.exhausted, true);
    assert.equal(isoHint.cooldownMs, 3 * 60 * 60_000);
    assert.equal(isoHint.cooldownUntilIso, '2026-12-08T11:00:00.000Z');
  });

  it('clamps parsed durations within [30s, 24h] and ignores unrelated non-quota errors', () => {
    assert.equal(MIN_PASSIVE_COOLDOWN_MS, 30_000);
    assert.equal(MAX_PASSIVE_COOLDOWN_MS, 24 * 60 * 60_000);
    const nowMs = Date.parse('2026-12-08T08:00:00.000Z');

    const tooShort = parseAgyQuotaExhaustedError('429 rate limit retry after 5s', nowMs);
    assert.equal(tooShort.exhausted, true);
    assert.equal(tooShort.cooldownMs, MIN_PASSIVE_COOLDOWN_MS);

    const tooLong = parseAgyQuotaExhaustedError('quota exceeded, reset in 36h', nowMs);
    assert.equal(tooLong.exhausted, true);
    assert.equal(tooLong.cooldownMs, MAX_PASSIVE_COOLDOWN_MS);

    const isoTooLong = parseAgyQuotaExhaustedError('RESOURCE_EXHAUSTED until 2026-12-10T08:00:00.000Z', nowMs);
    assert.equal(isoTooLong.cooldownMs, MAX_PASSIVE_COOLDOWN_MS);

    assert.deepEqual(parseAgyQuotaExhaustedError('ENOENT: missing config file', nowMs), { exhausted: false });
    assert.deepEqual(parseAgyQuotaExhaustedError('ECONNREFUSED 127.0.0.1:443', nowMs), { exhausted: false });
    assert.deepEqual(parseAgyQuotaExhaustedError('   ', nowMs), { exhausted: false });
  });

  it('T190: parses "Individual quota reached" and compound reset/retry durations accurately', () => {
    const nowMs = Date.parse('2026-12-18T00:00:00.000Z');

    const reachedLong = parseAgyQuotaExhaustedError(
      '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 160h10m36s.',
      nowMs,
    );
    assert.equal(reachedLong.exhausted, true);
    assert.equal(reachedLong.cooldownMs, MAX_PASSIVE_COOLDOWN_MS);
    assert.equal(reachedLong.cooldownUntilIso, new Date(nowMs + MAX_PASSIVE_COOLDOWN_MS).toISOString());

    const compound2h30m = parseAgyQuotaExhaustedError('Individual quota reached. Resets in 2h30m', nowMs);
    assert.equal(compound2h30m.exhausted, true);
    assert.equal(compound2h30m.cooldownMs, (2 * 60 + 30) * 60_000);

    const compound45m12s = parseAgyQuotaExhaustedError('quota limit hit, reset in 45m12s', nowMs);
    assert.equal(compound45m12s.exhausted, true);
    assert.equal(compound45m12s.cooldownMs, 45 * 60_000 + 12_000);

    const compoundSpaced = parseAgyQuotaExhaustedError('429 rate limit retry-after: 2h 15m 5s', nowMs);
    assert.equal(compoundSpaced.exhausted, true);
    assert.equal(compoundSpaced.cooldownMs, (2 * 3600 + 15 * 60 + 5) * 1_000);

    const compoundDay = parseAgyQuotaExhaustedError('usage reached, resets in 1d2h30m', nowMs);
    assert.equal(compoundDay.exhausted, true);
    assert.equal(compoundDay.cooldownMs, MAX_PASSIVE_COOLDOWN_MS);
  });
});

describe('Track T50 Suite 3: AgyAccountPool.recordPassiveAccountError Cooldown & Healthy Failover', () => {
  it('cools down acct-a, records throttle failure backoff, and immediately selects acct-b', () => {
    const stateDir = makeTempStateDir();
    const store = new EngineConfigStore(stateDir);
    const pool = new AgyAccountPool({ stateDir, store });

    pool.upsertImportedAccount(
      { accountId: 'acct-a', token: makeToken('1//0acct-a-refresh', 'acct-a@example.com') },
      { setDefault: true },
    );
    pool.upsertImportedAccount(
      { accountId: 'acct-b', token: makeToken('1//0acct-b-refresh', 'acct-b@example.com') },
    );

    const nowMs = Date.parse('2026-12-08T08:00:00.000Z');
    assert.equal(pool.selectAccount({ now: nowMs })?.id, 'acct-a');

    const nonQuota = pool.recordPassiveAccountError('acct-a', 'ETIMEDOUT: socket hang up', nowMs);
    assert.deepEqual(nonQuota, { cooledDown: false });
    assert.equal(pool.selectAccount({ now: nowMs })?.id, 'acct-a');

    const result = pool.recordPassiveAccountError('acct-a', 'HTTP 429 RESOURCE_EXHAUSTED: retry after 120s', nowMs);
    const expectedUntil = new Date(nowMs + 120_000).toISOString();
    assert.equal(result.cooledDown, true);
    assert.equal(result.cooldownUntil, expectedUntil);

    const acctA = pool.listAccounts(nowMs).find((a) => a.id === 'acct-a');
    assert.ok(acctA);
    assert.equal(acctA.status, 'cooldown');
    assert.equal(acctA.cooldownUntil, expectedUntil);

    const acctADir = resolveAccountAgyAuthPaths(stateDir, 'acct-a').accountDir;
    assert.equal(fs.existsSync(path.join(acctADir, AGY_USAGE_THROTTLE_FILENAME)), true);
    const throttle = readAgyUsageThrottleState(acctADir);
    assert.ok(throttle);
    assert.equal(throttle.ok, false);
    assert.equal(throttle.consecutiveFailures, 1);
    assert.equal(throttle.checkedAtMs, nowMs);

    assert.equal(pool.selectAccount({ now: nowMs })?.id, 'acct-b');
    assert.equal(pool.selectAccount({ now: nowMs + 120_001 })?.id, 'acct-a');

    const reachedRes = pool.recordPassiveAccountError(
      'acct-b',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 160h10m36s.',
      nowMs,
    );
    assert.equal(reachedRes.cooledDown, true);
    assert.equal(reachedRes.cooldownUntil, new Date(nowMs + MAX_PASSIVE_COOLDOWN_MS).toISOString());
  });
});
