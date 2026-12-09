/**
 * Purpose: Unit and integration tests for Track T39 persistent Antigravity usage probe throttling and failure backoff.
 * Context: Verifies agy-usage-throttle.ts pure rules, atomic 0o600 persistence, AgyAccountPool gating, and HTTP routes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t39-agy-usage-throttle.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/engines/agy-usage-throttle.ts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ACTIVE_USAGE_TTL_MS,
  AGY_USAGE_THROTTLE_FILENAME,
  clearAgyUsageFailureBackoff,
  computeAgyUsageFailureBackoffMs,
  IDLE_USAGE_TTL_MS,
  readAgyUsageThrottleState,
  recordAgyUsageActivity,
  recordAgyUsageProbeResult,
  RESET_BOUNDARY_MIN_INTERVAL_MS,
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
  createMbotDaemon,
  EngineConfigStore,
  EngineService,
  ManagedHarnessManager,
  resolveAccountAgyAuthPaths,
  type AgyAccountMutationResult,
  type DaemonServiceFacade,
  type QuotaGroupStatus,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { buildAgyAccountsRoutes } from '../src/http/agy-accounts-routes.ts';
import type { HttpRouteHelpers, RouteDef } from '../src/http/settings-partner-routes.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t39-throttle-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const hostHomeDir = path.join(root, 'host-home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(hostHomeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, hostHomeDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: 'ya29.test-secret-access',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function makeQuotaGroups(resetTime: string | null = null): QuotaGroupStatus[] {
  return [
    {
      groupName: 'Gemini Pro',
      buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 85, resetTime }],
    },
  ];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Track T39: agy-usage-throttle unit rules & persistence', () => {
  it('allows refresh on missing state, zero checkedAtMs, or clock skew', () => {
    const now = 1_700_000_000_000;
    assert.deepEqual(shouldRefreshAgyUsage({ state: null, nowMs: now }), { shouldRefresh: true, reason: 'no-state' });
    const zeroState: AgyUsageThrottleState = {
      checkedAtMs: 0,
      lastActivityAtMs: 0,
      ok: true,
      consecutiveFailures: 0,
      resetTimesMs: [],
    };
    assert.deepEqual(shouldRefreshAgyUsage({ state: zeroState, nowMs: now }), { shouldRefresh: true, reason: 'no-state' });
    const skewed: AgyUsageThrottleState = { ...zeroState, checkedAtMs: now + 10_000 };
    assert.deepEqual(shouldRefreshAgyUsage({ state: skewed, nowMs: now }), { shouldRefresh: true, reason: 'clock-skew' });
  });

  it('enforces active 60m TTL when activity occurred after last check', () => {
    assert.equal(ACTIVE_USAGE_TTL_MS, 60 * 60_000);
    const checkedAt = 1_700_000_000_000;
    const state: AgyUsageThrottleState = {
      checkedAtMs: checkedAt,
      lastActivityAtMs: checkedAt + 1_000,
      ok: true,
      consecutiveFailures: 0,
      resetTimesMs: [],
    };
    const blocked = shouldRefreshAgyUsage({ state, nowMs: checkedAt + ACTIVE_USAGE_TTL_MS - 1_000 });
    assert.equal(blocked.shouldRefresh, false);
    assert.equal(blocked.reason, 'active-ttl');
    assert.equal(blocked.retryAfterMs, 1_000);

    const allowed = shouldRefreshAgyUsage({ state, nowMs: checkedAt + ACTIVE_USAGE_TTL_MS });
    assert.deepEqual(allowed, { shouldRefresh: true, reason: 'active-ttl-elapsed' });
  });

  it('enforces idle 12h TTL when no activity occurred after last check', () => {
    assert.equal(IDLE_USAGE_TTL_MS, 12 * 60 * 60_000);
    const checkedAt = 1_700_000_000_000;
    const state: AgyUsageThrottleState = {
      checkedAtMs: checkedAt,
      lastActivityAtMs: checkedAt,
      ok: true,
      consecutiveFailures: 0,
      resetTimesMs: [],
    };
    const blocked = shouldRefreshAgyUsage({ state, nowMs: checkedAt + IDLE_USAGE_TTL_MS - 1_000 });
    assert.equal(blocked.shouldRefresh, false);
    assert.equal(blocked.reason, 'idle-ttl');
    assert.equal(blocked.retryAfterMs, 1_000);

    const allowed = shouldRefreshAgyUsage({ state, nowMs: checkedAt + IDLE_USAGE_TTL_MS });
    assert.deepEqual(allowed, { shouldRefresh: true, reason: 'idle-ttl-elapsed' });
  });

  it('allows early refresh on crossed reset boundary only after 5m minimum interval', () => {
    const checkedAt = 1_700_000_000_000;
    const resetMs = checkedAt + 60_000;
    const state: AgyUsageThrottleState = {
      checkedAtMs: checkedAt,
      lastActivityAtMs: 0,
      ok: true,
      consecutiveFailures: 0,
      resetTimesMs: [resetMs],
    };
    const tooEarly = shouldRefreshAgyUsage({ state, nowMs: checkedAt + RESET_BOUNDARY_MIN_INTERVAL_MS - 1_000 });
    assert.equal(tooEarly.shouldRefresh, false);
    assert.equal(tooEarly.reason, 'idle-ttl');

    const atBoundaryMin = shouldRefreshAgyUsage({ state, nowMs: checkedAt + RESET_BOUNDARY_MIN_INTERVAL_MS });
    assert.deepEqual(atBoundaryMin, { shouldRefresh: true, reason: 'reset-boundary' });
  });

  it('computes exponential failure backoff 5m -> 10m -> 20m -> 40m -> 60m capped and bypasses on force', () => {
    assert.equal(computeAgyUsageFailureBackoffMs(1), 5 * 60_000);
    assert.equal(computeAgyUsageFailureBackoffMs(2), 10 * 60_000);
    assert.equal(computeAgyUsageFailureBackoffMs(3), 20 * 60_000);
    assert.equal(computeAgyUsageFailureBackoffMs(4), 40 * 60_000);
    assert.equal(computeAgyUsageFailureBackoffMs(5), 60 * 60_000);
    assert.equal(computeAgyUsageFailureBackoffMs(6), 60 * 60_000);

    const checkedAt = 1_700_000_000_000;
    const failed3: AgyUsageThrottleState = {
      checkedAtMs: checkedAt,
      lastActivityAtMs: checkedAt + 10_000,
      ok: false,
      consecutiveFailures: 3,
      resetTimesMs: [],
    };
    const blocked = shouldRefreshAgyUsage({ state: failed3, nowMs: checkedAt + 20 * 60_000 - 1_000 });
    assert.equal(blocked.shouldRefresh, false);
    assert.equal(blocked.reason, 'failure-backoff');
    assert.equal(blocked.retryAfterMs, 1_000);

    const forced = shouldRefreshAgyUsage({ state: failed3, nowMs: checkedAt + 1_000, force: true });
    assert.deepEqual(forced, { shouldRefresh: true, reason: 'forced' });

    const elapsed = shouldRefreshAgyUsage({ state: failed3, nowMs: checkedAt + 20 * 60_000 });
    assert.deepEqual(elapsed, { shouldRefresh: true, reason: 'backoff-elapsed' });
  });

  it('persists state atomically with 0o600 permissions, bounded resetTimesMs, and clearAgyUsageFailureBackoff', () => {
    const sb = makeSandbox();
    const accountDir = path.join(sb.stateDir, 'acc-1');
    const baseMs = 1_700_000_000_000;

    recordAgyUsageActivity(accountDir, baseMs - 5_000);
    const manyBuckets = Array.from({ length: 24 }, (_, idx) => ({
      id: `b-${idx}`,
      label: `b-${idx}`,
      window: '5h',
      remainingPercent: 90,
      resetTime: new Date(baseMs + (idx + 1) * 60_000).toISOString(),
    }));
    const saved = recordAgyUsageProbeResult(accountDir, {
      ok: true,
      quotaGroups: [{ groupName: 'Pro', buckets: manyBuckets }],
      nowMs: baseMs,
    });
    assert.equal(saved.resetTimesMs.length, 16);
    assert.equal(saved.consecutiveFailures, 0);

    const filePath = path.join(accountDir, AGY_USAGE_THROTTLE_FILENAME);
    assert.equal(fs.existsSync(filePath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    }

    const fail1 = recordAgyUsageProbeResult(accountDir, { ok: false, nowMs: baseMs + 10_000 });
    assert.equal(fail1.consecutiveFailures, 1);
    assert.equal(fail1.resetTimesMs.length, 16);

    clearAgyUsageFailureBackoff(accountDir);
    const cleared = readAgyUsageThrottleState(accountDir)!;
    assert.equal(cleared.ok, true);
    assert.equal(cleared.consecutiveFailures, 0);
    assert.equal(cleared.checkedAtMs, 0);
  });
});

describe('Track T39: AgyAccountPool & HTTP route throttle integration', () => {
  it('throttles repeated refreshes, accelerates via acquireLease activity, respects force, and clears backoff on recovery', async () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const imported = pool.upsertImportedAccount({ token: makeToken('1//0pool-throttle', 'pool@example.com') }, { setDefault: true });
    const accountId = imported.account.id;
    const paths = resolveAccountAgyAuthPaths(sb.stateDir, accountId);

    let probeCount = 0;
    let shouldFail = false;
    const probeFn = async () => {
      probeCount += 1;
      if (shouldFail) return { ok: false, quotaGroups: [], error: 'rate limited' };
      return { ok: true, quotaGroups: makeQuotaGroups() };
    };

    const t0 = 1_700_000_000_000;
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: t0 });
    assert.equal(probeCount, 1);

    // Immediate non-forced refresh is throttled by idle 12h TTL
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: t0 + 60_000 });
    assert.equal(probeCount, 1);

    // Still throttled at 11h59m59s when idle
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: t0 + IDLE_USAGE_TTL_MS - 1_000 });
    assert.equal(probeCount, 1);

    // Force bypasses throttle
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { force: true, nowMs: t0 + 120_000 });
    assert.equal(probeCount, 2);

    // acquireLease records activity (at real Date.now() > t0 + 120_000), enabling 60m active TTL from t0 + 120_000
    const release = pool.acquireLease(accountId);
    release();
    const afterLease = readAgyUsageThrottleState(paths.accountDir)!;
    assert.equal(afterLease.lastActivityAtMs > afterLease.checkedAtMs, true);

    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: t0 + 120_000 + ACTIVE_USAGE_TTL_MS - 1_000 });
    assert.equal(probeCount, 2);

    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: t0 + 120_000 + ACTIVE_USAGE_TTL_MS });
    assert.equal(probeCount, 3);

    // Failure triggers backoff; immediate retry blocked; clearAccountHealthFlags resets backoff
    shouldFail = true;
    const tFail = t0 + 120_000 + ACTIVE_USAGE_TTL_MS + 60_000;
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { force: true, nowMs: tFail });
    assert.equal(probeCount, 4);
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: tFail + 60_000 });
    assert.equal(probeCount, 4);

    shouldFail = false;
    pool.clearAccountHealthFlags(accountId);
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: tFail + 60_000 });
    assert.equal(probeCount, 5);

    // Re-importing same account also clears failure backoff
    shouldFail = true;
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { force: true, nowMs: tFail + 120_000 });
    assert.equal(probeCount, 6);
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: tFail + 180_000 });
    assert.equal(probeCount, 6);
    shouldFail = false;
    pool.upsertImportedAccount({ token: makeToken('1//0pool-throttle', 'pool@example.com') });
    await pool.refreshAccountUsage(accountId, null, probeFn, undefined, { nowMs: tFail + 180_000 });
    assert.equal(probeCount, 7);
  });

  it('forwards ?force=false and /refresh alias on HTTP account usage routes', async () => {
    const sb = makeSandbox();
    let probeCalls = 0;
    const engineService = new EngineService({
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      hostHomeDir: sb.hostHomeDir,
      binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir },
      probeAgyUsageFn: async () => {
        probeCalls += 1;
        return { ok: true, quotaGroups: makeQuotaGroups() };
      },
    });
    const imported = engineService.agyAccountPool.upsertImportedAccount(
      { token: makeToken('1//0http-throttle', 'http-throttle@example.com') },
      { setDefault: true },
    );
    const id = imported.account.id;

    const payloads: Array<{ status: number; body: unknown }> = [];
    const helpers: HttpRouteHelpers = {
      route(method, pathSpec, handler): RouteDef {
        const paramNames: string[] = [];
        const regexSource = pathSpec.replace(/:([a-zA-Z0-9_]+)/g, (_m, name: string) => {
          paramNames.push(name);
          return '([^/]+)';
        });
        return { method, pattern: new RegExp(`^${regexSource}$`), paramNames, handler };
      },
      sendJson(_res, status, body) {
        payloads.push({ status, body });
      },
      async readJsonBody() {
        return {};
      },
      parseSchema(schema, raw) {
        return schema.parse(raw);
      },
    };
    const routes = buildAgyAccountsRoutes({ engineService } as unknown as DaemonServiceFacade, helpers);
    const dispatchRoute = async (method: string, pathWithQuery: string) => {
      const url = new URL(`http://127.0.0.1${pathWithQuery}`);
      const matched = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
      assert.ok(matched, `Route not found: ${method} ${url.pathname}`);
      const match = matched.pattern.exec(url.pathname)!;
      const params: Record<string, string> = {};
      matched.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(match[idx + 1]);
      });
      await matched.handler({ req: {} as never, res: {} as never, url }, params);
      return payloads.at(-1)!;
    };

    const res1 = await dispatchRoute('POST', `/api/engines/antigravity/accounts/${id}/refresh?force=false`);
    assert.equal(res1.status, 200);
    const body1 = res1.body as { ok: true; data: AgyAccountMutationResult };
    assert.equal(body1.data.account.quotaGroups[0]?.buckets[0]?.remainingPercent, 85);
    assert.equal(probeCalls, 1);

    const res2 = await dispatchRoute('POST', `/api/engines/antigravity/accounts/${id}/refresh-usage?force=false`);
    assert.equal(res2.status, 200);
    assert.equal(probeCalls, 1);

    const res3 = await dispatchRoute('POST', `/api/engines/antigravity/accounts/${id}/usage`);
    assert.equal(res3.status, 200);
    assert.equal(probeCalls, 2);
  });
});

describe('Track T50: Passive 429/quota parser, pool cooldown, and session/managed error hooks', () => {
  it('classifies quota errors and parses ISO, retry-after, reset-in, clamp bounds, and default 30m cooldown', () => {
    const now = Date.parse('2026-12-08T08:00:00.000Z');
    assert.deepEqual(parseAgyQuotaExhaustedError('ENOENT: file not found', now), { exhausted: false });

    const iso = parseAgyQuotaExhaustedError('429 RESOURCE_EXHAUSTED until 2026-12-08T09:30:00.000Z', now);
    assert.equal(iso.exhausted, true);
    assert.equal(iso.cooldownMs, 90 * 60_000);
    assert.equal(iso.cooldownUntilIso, '2026-12-08T09:30:00.000Z');

    const retry = parseAgyQuotaExhaustedError('Rate limit exceeded, retry after 45s', now);
    assert.equal(retry.exhausted, true);
    assert.equal(retry.cooldownMs, 45_000);

    const clampedMin = parseAgyQuotaExhaustedError('429 rate limit retry-after: 2s', now);
    assert.equal(clampedMin.cooldownMs, MIN_PASSIVE_COOLDOWN_MS);

    const resetHours = parseAgyQuotaExhaustedError('Quota exceeded, resets in 48h', now);
    assert.equal(resetHours.cooldownMs, MAX_PASSIVE_COOLDOWN_MS);

    const fallback = parseAgyQuotaExhaustedError('quota exceeded for 1//0secret-token', now);
    assert.equal(fallback.exhausted, true);
    assert.equal(fallback.cooldownMs, DEFAULT_PASSIVE_COOLDOWN_MS);
    assert.equal(fallback.reason?.includes('1//0secret'), false);
  });

  it('cools down account on recordPassiveAccountError, updates throttle backoff, and fails over selectAccount', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const a1 = pool.upsertImportedAccount({ token: makeToken('1//0p1', 'p1@example.com') }, { setDefault: true }).account;
    const a2 = pool.upsertImportedAccount({ token: makeToken('1//0p2', 'p2@example.com') }).account;

    const now = Date.parse('2026-12-08T08:00:00.000Z');
    const ignored = pool.recordPassiveAccountError(a1.id, 'SyntaxError: bad json', now);
    assert.deepEqual(ignored, { cooledDown: false });
    assert.equal(pool.selectAccount({ now })?.id, a1.id);

    const res = pool.recordPassiveAccountError(a1.id, '429 RESOURCE_EXHAUSTED: reset in 20m', now);
    assert.equal(res.cooledDown, true);
    assert.equal(res.cooldownUntil, new Date(now + 20 * 60_000).toISOString());
    assert.equal(pool.selectAccount({ now })?.id, a2.id);

    const throttle = readAgyUsageThrottleState(resolveAccountAgyAuthPaths(sb.stateDir, a1.id).accountDir)!;
    assert.equal(throttle.ok, false);
    assert.equal(throttle.consecutiveFailures, 1);

    // Recovers after cooldown expires
    assert.equal(pool.selectAccount({ now: now + 20 * 60_000 + 1 })?.id, a1.id);
  });

  it('records passive cooldown on single-account AGY turn_error in PartnerSessionPool and ManagedHarnessManager', async () => {
    const sb = makeSandbox();
    const partnerDir = path.join(sb.partnersRootDir, 'coder');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify({
      id: 'coder', name: 'Coder', description: 'Coder', defaultHarness: 'agy', modelTier: 'pro',
      defaultModel: 'gemini-2.5-pro', nativeTools: [], mcpServers: [],
    }), 'utf8');
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Coder\n', 'utf8');

    const scriptedAdapter = {
      id: 'agy' as const,
      async openSession(request: { cwd: string; artifact: { partnerId: string; snapshot: unknown } }) {
        const listeners = new Set<(ev: unknown) => void>();
        let state: 'idle' | 'running' | 'closed' = 'idle';
        let seq = 0;
        const emit = (ev: Record<string, unknown>) => {
          const stamped = { ...ev, seq: ++seq };
          for (const fn of [...listeners]) fn(stamped);
        };
        return {
          sessionId: 'sess_single', externalSessionId: 'ext_single', partnerId: request.artifact.partnerId,
          harness: 'agy' as const, snapshot: request.artifact.snapshot as never,
          getState: () => ({
            sessionId: 'sess_single', partnerId: request.artifact.partnerId, harness: 'agy' as const,
            cwd: request.cwd, state, latestSeq: seq, runtimeEpochSha256: 'sha', driftDetected: false, updatedAt: new Date().toISOString(),
          }),
          async sendPrompt({ turnId }: { turnId?: string; text: string }) {
            const tid = turnId ?? 't1';
            state = 'running';
            queueMicrotask(() => {
              if (state === 'closed') return;
              state = 'idle';
              emit({ kind: 'turn_error', sessionId: 'sess_single', partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, code: '429', message: 'RESOURCE_EXHAUSTED: quota exceeded' });
            });
            return { turnId: tid };
          },
          async steer() { return { outcome: 'fallback_queued' as const }; },
          async respondPermission() {},
          async updateSessionConfig() {},
          async abort() { state = 'idle'; },
          async close() { state = 'closed'; listeners.clear(); },
          subscribe(fn: (ev: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
        };
      },
    };

    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: scriptedAdapter as never },
      engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir } },
    });

    try {
      await daemon.start();
      const acc = daemon.service.engineService.agyAccountPool.upsertImportedAccount(
        { token: makeToken('1//0single-agy', 'single@example.com') },
        { setDefault: true },
      ).account;
      await daemon.service.createConversation({ id: 'conv_single_429', kind: 'dm', title: 'Single 429', cwd: sb.root, partnerIds: ['coder'] });
      await assert.rejects(() => daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_single_429', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
        promptText: 'Trigger 429', deliveryMode: 'queue', provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
      }), /RESOURCE_EXHAUSTED/);

      const afterPool = daemon.service.engineService.agyAccountPool.listAccounts().find((a) => a.id === acc.id)!;
      assert.equal(afterPool.status, 'cooldown');

      // Also verify ManagedHarnessManager passive cooldown on AGY turn_error
      daemon.service.engineService.agyAccountPool.clearAccountHealthFlags(acc.id);
      const sqliteStore = new DaemonSqliteStore(sb.dbPath);
      const managedStore = new ManagedHarnessStore(sqliteStore.db);
      const mgr = new ManagedHarnessManager({
        managedStore, sqliteStore, workspaceRoot: sb.root, engineService: daemon.service.engineService,
        emitStreamEvent: (ev) => ({ seq: 1, timestamp: new Date().toISOString(), ...ev }),
        getBrokerClient: async () => ({
          openSession: async (req: unknown) => scriptedAdapter.openSession(req as never),
        } as never),
      });
      const run = await mgr.spawnManagedHarness({
        parentConversationId: 'conv_single_429', harness: 'agy', prompt: 'Child 429', wait: true,
      });
      assert.equal(run.status, 'failed');
      const afterManaged = daemon.service.engineService.agyAccountPool.listAccounts().find((a) => a.id === acc.id)!;
      assert.equal(afterManaged.status, 'cooldown');
      sqliteStore.close();
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});
