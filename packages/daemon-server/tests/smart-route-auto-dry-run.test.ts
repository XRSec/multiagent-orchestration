/**
 * Purpose: Unit & HTTP route tests for Smart Route 'auto' strategy, source tiers, and read-only dry-run evaluation.
 * Context: Verifies tier inference, auto scoring, read-only dry-run diagnostics, zero AgyAccountPool side effects, and /api/smart-routes/:id/dry-run.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/smart-route-auto-dry-run.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/contracts.ts, ../src/engines/*, and ../src/http/smart-routes-routes.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { z } from 'zod';
import type {
  AntigravityAccountSummary,
  DaemonServiceFacade,
  SmartRouteDryRunResult,
  SmartRouteRecord,
} from '../src/contracts.ts';
import { AgyAccountPool } from '../src/engines/agy-account-pool.ts';
import { EngineConfigStore } from '../src/engines/engine-store.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { resolveModelOrRouteSelection, resolveScopeRuntimeModelAndEnv } from '../src/engines/model-harness-router.ts';
import {
  computeAccountTightestRemainingPercent,
  createAgyPoolMetricsResolver,
  evaluateSmartRouteDryRun,
  peekBestReadyAgyAccount,
} from '../src/engines/smart-route-dry-run.ts';
import {
  buildSmartRouteSourceKey,
  inferDefaultSmartRouteSourceTier,
  resolveSmartRouteTarget,
  type SmartRouteSourceMetrics,
} from '../src/engines/smart-route-resolver.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import type { HttpRouteHelpers, RouteDef, RouteHandler } from '../src/http/settings-partner-routes.ts';
import { buildSmartRoutesRoutes } from '../src/http/smart-routes-routes.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-smart-auto-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeAccountSummary(
  id: string,
  overrides: Partial<AntigravityAccountSummary> = {},
): AntigravityAccountSummary {
  const now = '2026-12-07T00:00:00.000Z';
  return {
    id,
    label: `Account ${id}`,
    email: `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: 'pro',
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
    activeLeases: 0,
    status: 'ready',
    isDefault: false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('inferDefaultSmartRouteSourceTier and SmartRouteStore tier/strategy persistence', () => {
  it('infers primary for OAuth AGY, fallback for API providers, and respects explicit overrides', () => {
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'agy' }), 'primary');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'agy', providerId: 'agy-proxy' }), 'fallback');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'claude-code' }), 'fallback');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'claude-code', providerId: 'relay-1' }), 'fallback');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'claude-code', providerId: 'relay-1', tier: 'primary' }), 'primary');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'claude-code', providerId: 'relay-2', tier: 'secondary' }), 'secondary');
    assert.equal(inferDefaultSmartRouteSourceTier({ engine: 'agy', tier: 'fallback' }), 'fallback');
  });

  it('persists strategy=auto and source.tier while defaulting omitted strategy to ordered', () => {
    const sb = makeSandbox();
    const store = new SmartRouteStore(sb.stateDir);
    const autoRoute = store.upsertRoute({
      id: 'auto-main',
      name: 'Auto Main',
      strategy: 'auto',
      sources: [
        { engine: 'claude-code', providerId: 'relay-1', modelId: 'claude-sonnet-4-6', tier: 'secondary' },
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
      ],
    });
    const orderedRoute = store.upsertRoute({
      id: 'ordered-legacy',
      name: 'Legacy Ordered',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    });

    assert.equal(autoRoute.strategy, 'auto');
    assert.equal(autoRoute.sources[0].tier, 'secondary');
    assert.equal(autoRoute.sources[1].tier, undefined);
    assert.equal(orderedRoute.strategy, 'ordered');

    const reloaded = new SmartRouteStore(sb.stateDir);
    assert.equal(reloaded.getRoute('auto-main')?.strategy, 'auto');
    assert.equal(reloaded.getRoute('auto-main')?.sources[0].tier, 'secondary');
    assert.equal(reloaded.getRoute('ordered-legacy')?.strategy, 'ordered');
  });
});

describe('resolveSmartRouteTarget auto strategy vs ordered strategy', () => {
  it('ranks auto candidates by tier -> remainingPercent DESC -> activeLeases ASC -> original index ASC', () => {
    const route: SmartRouteRecord = {
      id: 'r-auto',
      name: 'Auto Route',
      strategy: 'auto',
      updatedAt: '2026-12-07T00:00:00.000Z',
      sources: [
        { engine: 'claude-code', providerId: 'fb', modelId: 'claude-sonnet-4-6' },
        { engine: 'claude-code', providerId: 'sec-low', modelId: 'claude-opus-4-6', tier: 'secondary' },
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
        { engine: 'agy', modelId: 'gemini-2.5-flash', tier: 'primary' },
      ],
    };

    const metricsMap = new Map<string, SmartRouteSourceMetrics>([
      [buildSmartRouteSourceKey(route.sources[0]), { remainingPercent: 100, activeLeases: 0 }],
      [buildSmartRouteSourceKey(route.sources[1]), { remainingPercent: 95, activeLeases: 0 }],
      [buildSmartRouteSourceKey(route.sources[2]), { remainingPercent: 45, activeLeases: 0 }],
      [buildSmartRouteSourceKey(route.sources[3]), { remainingPercent: 80, activeLeases: 2 }],
    ]);

    const first = resolveSmartRouteTarget('route:r-auto', [route], undefined, undefined, (s) =>
      metricsMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(first?.sourceIndex, 3);
    assert.equal(first?.modelId, 'gemini-2.5-flash');

    // Equal quota within same tier: lower activeLeases wins
    metricsMap.set(buildSmartRouteSourceKey(route.sources[2]), { remainingPercent: 80, activeLeases: 1 });
    const tieQuotaLowerLease = resolveSmartRouteTarget('route:r-auto', [route], undefined, undefined, (s) =>
      metricsMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(tieQuotaLowerLease?.sourceIndex, 2);
    assert.equal(tieQuotaLowerLease?.modelId, 'gemini-2.5-pro');

    // Null/undefined remainingPercent is treated as 100
    metricsMap.set(buildSmartRouteSourceKey(route.sources[2]), { remainingPercent: null, activeLeases: 3 });
    metricsMap.set(buildSmartRouteSourceKey(route.sources[3]), { remainingPercent: 90, activeLeases: 0 });
    const nullTreatedAs100 = resolveSmartRouteTarget('route:r-auto', [route], undefined, undefined, (s) =>
      metricsMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(nullTreatedAs100?.sourceIndex, 2);

    // Excluded primary sources fall back to secondary, then fallback
    const excludedPrimaries = new Set([
      buildSmartRouteSourceKey(route.sources[2]),
      buildSmartRouteSourceKey(route.sources[3]),
    ]);
    const secondaryPick = resolveSmartRouteTarget('route:r-auto', [route], excludedPrimaries, undefined, (s) =>
      metricsMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(secondaryPick?.sourceIndex, 1);
    assert.equal(secondaryPick?.providerId, 'sec-low');

    // Unavailable secondary falls back to fallback
    const availableCheck = (s: SmartRouteRecord['sources'][number]) => s.providerId !== 'sec-low';
    const fallbackPick = resolveSmartRouteTarget('route:r-auto', [route], excludedPrimaries, availableCheck, (s) =>
      metricsMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(fallbackPick?.sourceIndex, 0);
    assert.equal(fallbackPick?.providerId, 'fb');
  });

  it('keeps ordered strategy strictly first-available-in-order even when metrics favor later sources', () => {
    const route: SmartRouteRecord = {
      id: 'r-ordered',
      name: 'Ordered Route',
      strategy: 'ordered',
      updatedAt: '2026-12-07T00:00:00.000Z',
      sources: [
        { engine: 'claude-code', providerId: 'fb', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
      ],
    };
    const picked = resolveSmartRouteTarget(
      'route:r-ordered',
      [route],
      undefined,
      undefined,
      (s) => (s.engine === 'agy' ? { remainingPercent: 100, activeLeases: 0 } : { remainingPercent: 5, activeLeases: 9 }),
    );
    assert.equal(picked?.sourceIndex, 0);
    assert.equal(picked?.providerId, 'fb');
  });
});

describe('smart-route-dry-run helpers and zero-mutation AgyAccountPool guarantee', () => {
  it('computes tightest quota and peeks best ready account purely read-only', () => {
    const pausedAcc = makeAccountSummary('paused', {
      paused: true,
      status: 'paused',
      quotaGroups: [{ groupName: 'g', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 99, resetTime: null }] }],
    });
    const lowAcc = makeAccountSummary('low', {
      quotaGroups: [
        {
          groupName: 'g1',
          buckets: [
            { id: 'b1', label: '5h', window: '5h', remainingPercent: 90, resetTime: null },
            { id: 'b2', label: 'weekly', window: 'weekly', remainingPercent: 35, resetTime: null },
          ],
        },
      ],
    });
    const highBusy = makeAccountSummary('high-busy', {
      activeLeases: 2,
      quotaGroups: [{ groupName: 'g1', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 80, resetTime: null }] }],
    });
    const highIdle = makeAccountSummary('high-idle', {
      activeLeases: 0,
      quotaGroups: [{ groupName: 'g1', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 80, resetTime: null }] }],
    });
    const noQuota = makeAccountSummary('no-quota');

    assert.equal(computeAccountTightestRemainingPercent(lowAcc), 35);
    assert.equal(computeAccountTightestRemainingPercent(noQuota), null);

    const best = peekBestReadyAgyAccount([pausedAcc, lowAcc, highBusy, highIdle]);
    assert.deepEqual(best, {
      id: 'high-idle',
      label: 'Account high-idle',
      email: 'high-idle@example.com',
      remainingPercent: 80,
    });

    const resolver = createAgyPoolMetricsResolver([pausedAcc, lowAcc, highBusy, highIdle]);
    assert.deepEqual(resolver({ engine: 'agy', modelId: 'gemini-2.5-pro' }), { remainingPercent: 80, activeLeases: 0 });
    assert.deepEqual(resolver({ engine: 'agy', providerId: 'proxy', modelId: 'gemini-2.5-pro' }), {
      remainingPercent: null,
      activeLeases: 0,
    });
  });

  it('evaluates dry-run with selectedAccount, Chinese skipped reasons, and Chinese explanation', () => {
    const route: SmartRouteRecord = {
      id: 'composite-zh',
      name: '主力路由',
      strategy: 'auto',
      updatedAt: '2026-12-07T00:00:00.000Z',
      sources: [
        { engine: 'claude-code', providerId: 'offline-relay', providerName: '离线中继', modelId: 'claude-sonnet-4-6', tier: 'secondary' },
        { engine: 'agy', modelId: 'gemini-2.5-pro', label: 'AGY 主力' },
        { engine: 'claude-code', providerId: 'backup-relay', providerName: '备用中继', modelId: 'claude-haiku-4-5' },
      ],
    };
    const acc = makeAccountSummary('acc-1', {
      label: '主力账号A',
      email: 'a@example.com',
      quotaGroups: [{ groupName: 'gemini', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 72, resetTime: null }] }],
    });

    const result = evaluateSmartRouteDryRun(route, {
      agyAccounts: [acc],
      isSourceAvailable: (s) => s.providerId !== 'offline-relay',
    });

    assert.equal(result.routeId, 'composite-zh');
    assert.equal(result.strategy, 'auto');
    assert.equal(result.selectedSource?.modelId, 'gemini-2.5-pro');
    assert.equal(result.selectedTier, 'primary');
    assert.deepEqual(result.selectedAccount, {
      id: 'acc-1',
      label: '主力账号A',
      email: 'a@example.com',
      remainingPercent: 72,
    });
    assert.equal(result.skippedSources.length, 2);
    assert.match(result.skippedSources[0].reason, /未激活|不可用/);
    assert.equal(result.skippedSources[1].tier, 'fallback');
    assert.match(result.skippedSources[1].reason, /层级优先级低于/);
    assert.match(result.explanation, /智能自动路由/);
    assert.match(result.explanation, /主力账号A/);
    assert.match(result.explanation, /72%/);
  });

  it('never acquires leases or advances round-robin cursor on a real AgyAccountPool', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const now = new Date().toISOString();

    store.upsertAgyAccount({
      id: 'acc-1',
      label: 'Acc 1',
      email: 'one@example.com',
      fingerprint: 'fp-1',
      subscriptionTier: 'pro',
      paused: false,
      weight: 1,
      concurrencyLimit: null,
      verificationRequired: false,
      verificationUrl: null,
      quotaGroups: [{ groupName: 'g', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 60, resetTime: null }] }],
      quotaUpdatedAt: now,
      cooldownUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    });
    store.upsertAgyAccount({
      id: 'acc-2',
      label: 'Acc 2',
      email: 'two@example.com',
      fingerprint: 'fp-2',
      subscriptionTier: 'pro',
      paused: false,
      weight: 1,
      concurrencyLimit: null,
      verificationRequired: false,
      verificationUrl: null,
      quotaGroups: [{ groupName: 'g', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 90, resetTime: null }] }],
      quotaUpdatedAt: now,
      cooldownUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    });
    pool.updatePoolStrategy('round-robin');

    const route: SmartRouteRecord = {
      id: 'rr-check',
      name: 'RR Check',
      strategy: 'auto',
      updatedAt: now,
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }],
    };

    for (let i = 0; i < 5; i += 1) {
      const dryRun = evaluateSmartRouteDryRun(route, { agyAccounts: pool.listAccounts() });
      assert.equal(dryRun.selectedAccount?.id, 'acc-2');
      assert.equal(pool.getActiveLeases('acc-1'), 0);
      assert.equal(pool.getActiveLeases('acc-2'), 0);
    }

    // RR cursor must still start at index 0 ('acc-1'), then index 1 ('acc-2')
    assert.equal(pool.selectAccount()?.id, 'acc-1');
    assert.equal(pool.selectAccount()?.id, 'acc-2');
  });
});

function createRouteTestHelpers(): HttpRouteHelpers {
  const route = (method: string, pathSpec: string, handler: RouteHandler): RouteDef => {
    const paramNames: string[] = [];
    const regexBody = pathSpec
      .split('/')
      .map((seg) => {
        if (seg.startsWith(':')) {
          paramNames.push(seg.slice(1));
          return '([^/]+)';
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    return { method, pattern: new RegExp(`^${regexBody}$`), paramNames, handler };
  };
  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };
  const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? (JSON.parse(raw) as unknown) : {};
  };
  const parseSchema = <T, Input = T>(schema: z.ZodType<T, z.ZodTypeDef, Input>, raw: unknown): T => {
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    throw Object.assign(new Error('Validation error'), { status: 400, code: 'VALIDATION_ERROR' });
  };
  return { route, sendJson, readJsonBody, parseSchema };
}

describe('buildSmartRoutesRoutes HTTP POST /api/smart-routes/:id/dry-run', () => {
  it('returns 200 SmartRouteDryRunResult for valid route (both paths) and 404 for unknown route', async () => {
    const sb = makeSandbox();
    const engineService = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const now = new Date().toISOString();
    engineService.configStore.upsertAgyAccount({
      id: 'acc-http-1',
      label: 'HTTP Acc 1',
      email: 'http1@example.com',
      fingerprint: 'fp-http-1',
      subscriptionTier: 'pro',
      paused: false,
      weight: 1,
      concurrencyLimit: null,
      verificationRequired: false,
      verificationUrl: null,
      quotaGroups: [{ groupName: 'g', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 85, resetTime: null }] }],
      quotaUpdatedAt: now,
      cooldownUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    });
    engineService.agyAccountPool.updatePoolStrategy('round-robin');

    const smartRouteStore = new SmartRouteStore(sb.stateDir);
    smartRouteStore.upsertRoute({
      id: 'http-auto',
      name: 'HTTP Auto Route',
      strategy: 'auto',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', label: 'AGY Pro' },
        { engine: 'claude-code', providerId: 'missing-p', modelId: 'claude-sonnet-4-6' },
      ],
    });

    const facade = { engineService, smartRouteStore } as unknown as DaemonServiceFacade;
    const routes = buildSmartRoutesRoutes(facade, createRouteTestHelpers());
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const method = req.method ?? 'GET';
        for (const r of routes) {
          if (r.method !== method) continue;
          const m = r.pattern.exec(url.pathname);
          if (!m) continue;
          const params: Record<string, string> = {};
          r.paramNames.forEach((name, idx) => {
            params[name] = decodeURIComponent(m[idx + 1] ?? '');
          });
          await r.handler({ req, res, url }, params);
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
      } catch (err) {
        const httpErr = err as { status?: number; code?: string; message?: string };
        res.statusCode = httpErr.status ?? 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: { code: httpErr.code ?? 'ERR', message: httpErr.message ?? 'Error' } }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const res1 = await fetch(`${baseUrl}/api/smart-routes/http-auto/dry-run`, { method: 'POST' });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { ok: boolean; data: SmartRouteDryRunResult };
      assert.equal(body1.ok, true);
      assert.equal(body1.data.routeId, 'http-auto');
      assert.equal(body1.data.strategy, 'auto');
      assert.equal(body1.data.selectedSource?.modelId, 'gemini-2.5-pro');
      assert.equal(body1.data.selectedAccount?.id, 'acc-http-1');
      assert.equal(body1.data.selectedAccount?.remainingPercent, 85);
      assert.equal(body1.data.skippedSources.length, 1);

      const resAlias = await fetch(`${baseUrl}/api/models/routes/http-auto/dry-run`, { method: 'POST' });
      assert.equal(resAlias.status, 200);
      const bodyAlias = (await resAlias.json()) as { ok: boolean; data: SmartRouteDryRunResult };
      assert.deepEqual(bodyAlias.data, body1.data);

      // Verify zero leases acquired
      assert.equal(engineService.agyAccountPool.getActiveLeases('acc-http-1'), 0);

      const res404 = await fetch(`${baseUrl}/api/smart-routes/does-not-exist/dry-run`, { method: 'POST' });
      assert.equal(res404.status, 404);
      const body404 = (await res404.json()) as { ok: boolean; error: { code: string } };
      assert.equal(body404.ok, false);
      assert.equal(body404.error.code, 'NOT_FOUND');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('createDaemonHttpServer wiring + runtime resolveScopeRuntimeModelAndEnv auto metrics', () => {
  it('mounts POST /api/smart-routes/:id/dry-run on createDaemonHttpServer and wires AGY pool quota into auto runtime routing', async () => {
    const sb = makeSandbox();
    const engineService = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const now = new Date().toISOString();
    engineService.configStore.upsertAgyAccount(
      {
        id: 'acc-low-quota',
        label: 'Low Quota Acc',
        email: 'low@example.com',
        fingerprint: 'fp-low-1',
        subscriptionTier: 'pro',
        paused: false,
        weight: 1,
        concurrencyLimit: null,
        verificationRequired: false,
        verificationUrl: null,
        quotaGroups: [{ groupName: 'g', buckets: [{ id: 'b1', label: '5h', window: '5h', remainingPercent: 25, resetTime: null }] }],
        quotaUpdatedAt: now,
        cooldownUntil: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
      { setDefault: true },
    );
    await engineService.upsertAgyApiProvider({
      id: 'agy-proxy-disabled',
      name: 'Disabled Proxy',
      baseUrl: 'https://disabled.proxy.example.com',
      apiKey: 'AIzaDisabledKey111',
      models: [{ id: 'gemini-2.5-pro', enabled: true }],
      enabled: false,
    });
    await engineService.upsertAgyApiProvider({
      id: 'agy-proxy-live',
      name: 'Live Proxy',
      baseUrl: 'https://live.proxy.example.com',
      apiKey: 'AIzaLiveKey222',
      models: [{ id: 'gemini-2.5-flash', enabled: true }],
      enabled: true,
    });

    const smartRouteStore = new SmartRouteStore(sb.stateDir);
    const facade = {
      engineService,
      smartRouteStore,
      stateDir: sb.stateDir,
      listPartners: () => [],
      listConversations: () => [],
      subscribeStream: () => () => {},
      getHealth: () => ({ ok: true, keepDaemonAlive: false, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
    } as unknown as DaemonServiceFacade;

    const httpServer = createDaemonHttpServer(facade, { host: '127.0.0.1', port: 0, webUiDistDir: false });
    const addr = await httpServer.start();
    try {
      const putRes = await fetch(`${addr.baseUrl}/api/models/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'e2e-auto',
          name: 'E2E Auto Route',
          strategy: 'auto',
          sources: [
            { engine: 'agy', providerId: 'agy-proxy-disabled', providerName: 'Disabled Proxy', modelId: 'gemini-2.5-pro', tier: 'primary' },
            { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
            { engine: 'agy', providerId: 'agy-proxy-live', providerName: 'Live Proxy', modelId: 'gemini-2.5-flash', tier: 'primary' },
          ],
        }),
      });
      assert.equal(putRes.status, 200);

      const dryRunRes = await fetch(`${addr.baseUrl}/api/smart-routes/e2e-auto/dry-run`, { method: 'POST' });
      assert.equal(dryRunRes.status, 200);
      const dryRunBody = (await dryRunRes.json()) as { ok: boolean; data: SmartRouteDryRunResult };
      assert.equal(dryRunBody.ok, true);
      assert.equal(dryRunBody.data.routeId, 'e2e-auto');
      assert.equal(dryRunBody.data.selectedSource?.providerId, 'agy-proxy-live');
      assert.equal(dryRunBody.data.selectedTier, 'primary');
      assert.equal(dryRunBody.data.skippedSources.length, 2);
      assert.match(dryRunBody.data.skippedSources[0].reason, /已停用/);
      assert.match(dryRunBody.data.skippedSources[1].reason, /剩余配额|降级备用/);

      // Runtime resolution with engineService uses AGY pool metrics (25% vs API 100%) and picks agy-proxy-live
      const runtimeWin = resolveScopeRuntimeModelAndEnv({
        rawModelOverride: 'route:e2e-auto',
        harness: 'agy',
        smartRoutes: smartRouteStore.listRoutes(),
        engineService,
      });
      assert.equal(runtimeWin.providerId, 'agy-proxy-live');
      assert.equal(runtimeWin.effectiveModel, 'gemini-2.5-flash');
      assert.equal(runtimeWin.extraEnv?.GEMINI_API_KEY, 'AIzaLiveKey222');

      const selectionWin = resolveModelOrRouteSelection('route:e2e-auto', smartRouteStore.listRoutes(), undefined, { engineService });
      assert.equal(selectionWin?.providerId, 'agy-proxy-live');
      assert.equal(selectionWin?.modelId, 'gemini-2.5-flash');

      // When OAuth is primary (higher tier) and live API provider is secondary, tier wins over quota
      smartRouteStore.upsertRoute({
        id: 'e2e-tier',
        name: 'E2E Tier Route',
        strategy: 'auto',
        sources: [
          { engine: 'agy', providerId: 'agy-proxy-live', modelId: 'gemini-2.5-flash', tier: 'secondary' },
          { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
        ],
      });
      const tierWin = resolveScopeRuntimeModelAndEnv({
        rawModelOverride: 'route:e2e-tier',
        harness: 'agy',
        smartRoutes: smartRouteStore.listRoutes(),
        engineService,
      });
      assert.equal(tierWin.providerId, undefined);
      assert.equal(tierWin.effectiveModel, 'gemini-2.5-pro');
      assert.equal(tierWin.agyAccountId, 'acc-low-quota');
      assert.equal(engineService.agyAccountPool.getActiveLeases('acc-low-quota'), 0);
    } finally {
      await httpServer.stop();
    }
  });
});
