/**
 * Purpose: Regression tests for Track T191 per-account 15-50m randomized AGY usage refresher and timeout hardening.
 * Context: Verifies AgyUsageRefresher serialization/stagger/filters, timeoutMs + SIGKILL fallback, skipTierProbeIfKnown, and MbotDaemonService lifecycle.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t191-agy-usage-refresher-and-timeout.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_ACP_VERIFY_TIMEOUT_MS,
  AGY_BG_REFRESH_MAX_MS,
  AGY_BG_REFRESH_MIN_MS,
  AGY_USAGE_TIMEOUT_MS,
  AgyAccountPool,
  AgyUsageRefresher,
  computeRandomAgyRefreshIntervalMs,
  createAgyUsageRefresherForEngine,
  EngineConfigStore,
  EngineService,
  MbotDaemonService,
  probeAgyUsage,
  resolveAccountAgyAuthPaths,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { recordAgyUsageAccessDenied } from '../src/engines/agy-usage-throttle.ts';

const tempDirs: string[] = [];

function makeSandbox(): { root: string; stateDir: string; partnersDir: string; binDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t191-refresher-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.6.0"\n', { mode: 0o755 });
  return { root, stateDir, partnersDir, binDir };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: 'ya29.t191-access',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function makeDeterministicRng(values: readonly number[]): () => number {
  let idx = 0;
  return () => {
    const val = values[idx % values.length] ?? 0.5;
    idx += 1;
    return val;
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Track T191: Constants, random intervals, and timeout hardening', () => {
  it('exports expected timeout and 15-50m refresh window constants', () => {
    assert.equal(AGY_USAGE_TIMEOUT_MS, 45_000);
    assert.equal(AGY_ACP_VERIFY_TIMEOUT_MS, 30_000);
    assert.equal(AGY_BG_REFRESH_MIN_MS, 900_000);
    assert.equal(AGY_BG_REFRESH_MAX_MS, 3_000_000);

    assert.equal(computeRandomAgyRefreshIntervalMs(() => 0), 900_000);
    assert.equal(computeRandomAgyRefreshIntervalMs(() => 0.999999999), 3_000_000);
    const mid = computeRandomAgyRefreshIntervalMs(() => 0.5);
    assert.equal(Number.isInteger(mid), true);
    assert.equal(mid >= 900_000 && mid <= 3_000_000, true);
  });

  it('probeAgyUsage honors custom timeoutMs and escalates SIGTERM to SIGKILL if child ignores SIGTERM', async () => {
    const sb = makeSandbox();
    const pidFile = path.join(sb.root, 'stub.pid');
    const stubbornAgy = path.join(sb.binDir, 'stubborn-agy');
    fs.writeFileSync(
      stubbornAgy,
      [
        '#!/bin/sh',
        'if [ "${1:-}" = "--warmup" ]; then exit 0; fi',
        "trap '' TERM",
        `printf '%s\\n' "$$" > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"`,
        'while true; do sleep 1; done',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    // Pre-execute once so macOS first-exec script verification finishes before the timeoutMs clock starts.
    execFileSync(stubbornAgy, ['--warmup']);

    const timeoutMs = 800;
    const startedAt = Date.now();
    const res = await probeAgyUsage(stubbornAgy, undefined, { timeoutMs });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /agy usage timed out after 800ms/);
    assert.equal(elapsedMs >= timeoutMs - 50 && elapsedMs < 3_000, true);

    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.equal(Number.isInteger(childPid) && childPid > 0, true);

    // Child ignored SIGTERM so it must still be alive before the 2_000ms SIGKILL grace period elapses.
    if (elapsedMs < timeoutMs + 1_500) {
      assert.doesNotThrow(() => process.kill(childPid, 0));
    }

    // Wait up to 3s for the 2_000ms unref'd SIGKILL escalation to terminate the stubborn process.
    let alive = true;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 80));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false);
  });
});

describe('Track T191: AgyUsageRefresher staggered per-account scheduling & serialization', () => {
  it('assigns 5 accounts distinct staggered timestamps in [15m, 50m] and re-rolls only the refreshed account', async () => {
    const sb = makeSandbox();
    let nowMs = 1_700_000_000_000;
    const accounts = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ id }));
    const refreshedOrder: string[] = [];

    const refresher = new AgyUsageRefresher({
      listAccounts: () => accounts,
      getAccountDir: (id) => path.join(sb.stateDir, 'accounts', id),
      refreshAccount: async (id) => {
        refreshedOrder.push(id);
        return { ok: true };
      },
      now: () => nowMs,
      rng: makeDeterministicRng([0.1, 0.3, 0.5, 0.7, 0.9, 0.25]),
    });

    refresher.start();
    try {
      const snap1 = refresher.getScheduleSnapshot();
      assert.equal(snap1.running, true);
      assert.equal(snap1.entries.length, 5);

      const distinctTimestamps = new Set(snap1.entries.map((e) => e.nextRefreshAtMs));
      assert.equal(distinctTimestamps.size, 5);
      for (const entry of snap1.entries) {
        const delay = entry.nextRefreshAtMs - nowMs;
        assert.equal(delay >= AGY_BG_REFRESH_MIN_MS && delay <= AGY_BG_REFRESH_MAX_MS, true);
      }

      // Calling tickNow before earliest due timestamp triggers 0 refreshes.
      nowMs += 10 * 60_000;
      await refresher.tickNow();
      assert.deepEqual(refreshedOrder, []);

      // Advance just past earliest account (a1) only.
      const earliest = snap1.entries[0]!;
      const second = snap1.entries[1]!;
      nowMs = earliest.nextRefreshAtMs;
      await refresher.tickNow();

      assert.deepEqual(refreshedOrder, [earliest.accountId]);
      const snap2 = refresher.getScheduleSnapshot();
      assert.equal(snap2.nextRefreshAtByAccountId[earliest.accountId]! > earliest.nextRefreshAtMs, true);
      assert.equal(
        snap2.nextRefreshAtByAccountId[earliest.accountId]! - nowMs >= AGY_BG_REFRESH_MIN_MS,
        true,
      );
      // Other accounts keep their exact original scheduled timestamps.
      for (const entry of snap1.entries.slice(1)) {
        assert.equal(snap2.nextRefreshAtByAccountId[entry.accountId], entry.nextRefreshAtMs);
      }
      assert.equal(snap2.nextRefreshAtByAccountId[second.accountId], second.nextRefreshAtMs);
    } finally {
      refresher.stop();
    }
  });

  it('schedules and refreshes paused accounts while skipping loggedOut/verificationRequired/deniedUntilMs, pruning deleted, and applying failure backoff', async () => {
    const sb = makeSandbox();
    let nowMs = 1_700_000_000_000;
    const deniedDir = path.join(sb.stateDir, 'accounts', 'acc-denied');
    recordAgyUsageAccessDenied(deniedDir, 'HTTP 403', nowMs, 30 * 60_000);

    let accounts = [
      { id: 'acc-ok' },
      { id: 'acc-fail' },
      { id: 'acc-paused', paused: true },
      { id: 'acc-out', loggedOut: true },
      { id: 'acc-verify', verificationRequired: true },
      { id: 'acc-denied' },
    ];
    const refreshed: string[] = [];

    const refresher = new AgyUsageRefresher({
      listAccounts: () => accounts,
      getAccountDir: (id) => path.join(sb.stateDir, 'accounts', id),
      refreshAccount: async (id) => {
        refreshed.push(id);
        if (id === 'acc-fail') return { account: { lastError: 'transient failure' } };
        return { ok: true };
      },
      now: () => nowMs,
      rng: () => 0, // always picks 15m (900_000ms)
    });

    refresher.start();
    try {
      const snap = refresher.getScheduleSnapshot();
      assert.equal('acc-paused' in snap.nextRefreshAtByAccountId, true);
      assert.equal('acc-out' in snap.nextRefreshAtByAccountId, false);
      assert.equal('acc-verify' in snap.nextRefreshAtByAccountId, false);
      assert.equal('acc-ok' in snap.nextRefreshAtByAccountId, true);
      assert.equal('acc-fail' in snap.nextRefreshAtByAccountId, true);
      // Circuit breaker pushes acc-denied to >= deniedUntilMs (30m) + rand (15m) = 45m.
      assert.equal(snap.nextRefreshAtByAccountId['acc-denied'], nowMs + 30 * 60_000 + 15 * 60_000);

      // Advance 15m: acc-ok, acc-fail, and acc-paused run; acc-denied, acc-out, and acc-verify do not.
      nowMs += 15 * 60_000;
      await refresher.tickNow();
      assert.deepEqual(refreshed, ['acc-ok', 'acc-fail', 'acc-paused']);
      const afterDue = refresher.getScheduleSnapshot();
      assert.equal(afterDue.nextRefreshAtByAccountId['acc-paused'], nowMs + 15 * 60_000);

      // Simulate repeated failures on acc-fail -> 3rd failure pushes backoff to 20m (> 15m rng).
      nowMs += 15 * 60_000;
      await refresher.tickNow();
      nowMs += 15 * 60_000;
      await refresher.tickNow();
      const after3Fails = refresher.getScheduleSnapshot();
      assert.equal(after3Fails.nextRefreshAtByAccountId['acc-fail'], nowMs + 20 * 60_000);

      // Prune deleted account on next sync/tick.
      accounts = [{ id: 'acc-ok' }];
      await refresher.tickNow();
      const afterPrune = refresher.getScheduleSnapshot();
      assert.deepEqual(Object.keys(afterPrune.nextRefreshAtByAccountId), ['acc-ok']);
    } finally {
      refresher.stop();
    }
  });

  it('enforces strict concurrency = 1 serialization when multiple accounts collide and stops cleanly', async () => {
    const sb = makeSandbox();
    let nowMs = 1_700_000_000_000;
    const accounts = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    const refresher = new AgyUsageRefresher({
      listAccounts: () => accounts,
      getAccountDir: (id) => path.join(sb.stateDir, 'accounts', id),
      refreshAccount: async (id) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(id);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return { ok: true };
      },
      now: () => nowMs,
      rng: () => 0, // all 3 accounts collide at nowMs + 900_000
      maxWakeIntervalMs: 50,
    });

    refresher.start();
    nowMs += AGY_BG_REFRESH_MIN_MS;
    // Trigger overlapping tickNow() calls concurrently; in-flight guard must keep concurrency === 1.
    await Promise.all([refresher.tickNow(), refresher.tickNow()]);

    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, ['c1', 'c2', 'c3']);

    refresher.stop();
    const stoppedSnap = refresher.getScheduleSnapshot();
    assert.equal(stoppedSnap.running, false);
    assert.equal(stoppedSnap.inFlightAccountId, null);
  });
});

describe('Track T191: skipTierProbeIfKnown & MbotDaemonService lifecycle wiring', () => {
  it('skips ACP tier probe when skipTierProbeIfKnown=true and subscriptionTier is known, but runs when missing', async () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const knownAcc = pool.upsertImportedAccount(
      { accountId: 'acc-known', token: makeToken('1//0known', 'known@example.com'), subscriptionTier: 'Google AI Pro' },
      { setDefault: true },
    ).account;
    const unknownAcc = pool.upsertImportedAccount(
      { accountId: 'acc-unknown', token: makeToken('1//0unknown', 'unknown@example.com'), subscriptionTier: null },
    ).account;

    let tierProbes = 0;
    const okUsage = async () => ({
      ok: true,
      quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 80, resetTime: null }] }],
    });
    const probeTierFn = async () => {
      tierProbes += 1;
      return { subscriptionTier: 'Google AI Ultra' };
    };

    const skippedRes = await pool.refreshAccountUsage(knownAcc.id, '/usr/bin/agy', okUsage, undefined, {
      force: true,
      skipTierProbeIfKnown: true,
      probeTierFn,
    });
    assert.equal(tierProbes, 0);
    assert.equal(skippedRes.account.subscriptionTier, 'Google AI Pro');

    const probedRes = await pool.refreshAccountUsage(unknownAcc.id, '/usr/bin/agy', okUsage, undefined, {
      force: true,
      skipTierProbeIfKnown: true,
      probeTierFn,
    });
    assert.equal(tierProbes, 1);
    assert.equal(probedRes.account.subscriptionTier, 'Google AI Ultra');
  });

  it('wires EngineService background refresher with force + skipTierProbeIfKnown and MbotDaemonService autoStart/close', async () => {
    const sb = makeSandbox();
    let tierProbes = 0;
    let usageProbes = 0;
    const engine = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      hostHomeDir: sb.root,
      binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.root },
      verifyAntigravityTokenFn: async () => {
        tierProbes += 1;
        return { subscriptionTier: 'Google AI Pro' };
      },
      probeAgyUsageFn: async () => {
        usageProbes += 1;
        return {
          ok: true,
          quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 75, resetTime: null }] }],
        };
      },
    });
    const acc = engine.agyAccountPool.upsertImportedAccount(
      { accountId: 'acc-eng', token: makeToken('1//0eng', 'eng@example.com'), subscriptionTier: 'Google AI Pro' },
      { setDefault: true },
    ).account;
    let nowMs = 1_700_000_000_000;
    const engineRefresher = createAgyUsageRefresherForEngine(engine, { now: () => nowMs, rng: () => 0 });
    engineRefresher.start();
    nowMs += AGY_BG_REFRESH_MIN_MS;
    await engineRefresher.tickNow();
    engineRefresher.stop();
    assert.equal(usageProbes, 1);
    assert.equal(tierProbes, 0);
    assert.equal(engine.agyAccountPool.listAccounts().find((a) => a.id === acc.id)?.quotaGroups[0]?.buckets[0]?.remainingPercent, 75);

    const daemonDefault = new MbotDaemonService({
      partnersRootDir: sb.partnersDir,
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      brokerMode: 'in-process',
    });
    try {
      assert.equal(daemonDefault.agyUsageRefresher.getScheduleSnapshot().running, false);
    } finally {
      await daemonDefault.close();
    }

    const daemonEnabled = new MbotDaemonService({
      partnersRootDir: sb.partnersDir,
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      brokerMode: 'in-process',
      autoStartAgyUsageRefresher: true,
    });
    try {
      assert.equal(daemonEnabled.agyUsageRefresher.getScheduleSnapshot().running, true);
    } finally {
      await daemonEnabled.close();
      assert.equal(daemonEnabled.agyUsageRefresher.getScheduleSnapshot().running, false);
    }
  });
});
