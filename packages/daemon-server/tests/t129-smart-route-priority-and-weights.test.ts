/**
 * Purpose: Unit & HTTP integration tests for Track T129 Smart Route 3-tier priority presets ('speed' | 'balanced' | 'quality'), per-source weights (1..100), and selection reasons.
 * Context: Verifies contracts-settings, smart-route-resolver, smart-route-store, smart-route-dry-run, and HTTP REST round-trip.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t129-smart-route-priority-and-weights.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/contracts.ts, ../src/engines/*, and ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SMART_ROUTE_PRIORITY_PRESETS,
  SmartRoutePriorityPresetSchema,
  SmartRouteSourceSchema,
  UpsertSmartRouteInputSchema,
  type AntigravityAccountSummary,
  type DaemonServiceFacade,
  type SmartRouteDryRunResult,
  type SmartRouteRecord,
} from '../src/contracts.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { evaluateSmartRouteDryRun } from '../src/engines/smart-route-dry-run.ts';
import {
  buildSmartRouteSourceKey,
  describeSmartRouteSelectionReason,
  normalizeSmartRoutePriorityPreset,
  normalizeSmartRouteSourceWeight,
  resolveSmartRouteTarget,
  type SmartRouteSourceMetrics,
} from '../src/engines/smart-route-resolver.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t129-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeAccountSummary(
  id: string,
  remainingPercent: number,
  activeLeases = 0,
): AntigravityAccountSummary {
  const now = '2026-12-12T00:00:00.000Z';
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
    quotaGroups: [
      {
        groupName: 'gemini',
        buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent, resetTime: null }],
      },
    ],
    quotaUpdatedAt: now,
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    activeLeases,
    status: 'ready',
    isDefault: true,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T129 contracts, normalization, and SmartRouteStore persistence', () => {
  it('validates SMART_ROUTE_PRIORITY_PRESETS and weight 1..100 bounds in Zod schemas', () => {
    assert.deepEqual(SMART_ROUTE_PRIORITY_PRESETS, ['speed', 'balanced', 'quality']);
    assert.equal(SmartRoutePriorityPresetSchema.safeParse('speed').success, true);
    assert.equal(SmartRoutePriorityPresetSchema.safeParse('balanced').success, true);
    assert.equal(SmartRoutePriorityPresetSchema.safeParse('quality').success, true);
    assert.equal(SmartRoutePriorityPresetSchema.safeParse('ultra').success, false);

    assert.equal(SmartRouteSourceSchema.safeParse({ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 1 }).success, true);
    assert.equal(SmartRouteSourceSchema.safeParse({ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 100 }).success, true);
    assert.equal(SmartRouteSourceSchema.safeParse({ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 0 }).success, false);
    assert.equal(SmartRouteSourceSchema.safeParse({ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 101 }).success, false);
    assert.equal(SmartRouteSourceSchema.safeParse({ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 42.5 }).success, false);

    const parsedUpsert = UpsertSmartRouteInputSchema.safeParse({
      name: 'Fast Route',
      strategy: 'auto',
      priorityPreset: 'speed',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash', weight: 85 }],
    });
    assert.equal(parsedUpsert.success, true);
  });

  it('normalizes priorityPreset (default balanced) and source weight (clamp 1..100, default 50)', () => {
    assert.equal(normalizeSmartRoutePriorityPreset(undefined), 'balanced');
    assert.equal(normalizeSmartRoutePriorityPreset(null), 'balanced');
    assert.equal(normalizeSmartRoutePriorityPreset('speed'), 'speed');
    assert.equal(normalizeSmartRoutePriorityPreset('quality'), 'quality');

    assert.equal(normalizeSmartRouteSourceWeight(undefined), 50);
    assert.equal(normalizeSmartRouteSourceWeight(null), 50);
    assert.equal(normalizeSmartRouteSourceWeight(Number.NaN), 50);
    assert.equal(normalizeSmartRouteSourceWeight(-10), 1);
    assert.equal(normalizeSmartRouteSourceWeight(0), 1);
    assert.equal(normalizeSmartRouteSourceWeight(150), 100);
    assert.equal(normalizeSmartRouteSourceWeight(72.6), 73);
  });

  it('persists priorityPreset and per-source weights while preserving backward compatibility when omitted', () => {
    const sb = makeSandbox();
    const store = new SmartRouteStore(sb.stateDir);

    const configured = store.upsertRoute({
      id: 't129-auto',
      name: 'T129 Auto',
      strategy: 'auto',
      priorityPreset: 'quality',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary', weight: 90 },
        { engine: 'claude-code', providerId: 'relay-1', modelId: 'claude-sonnet-4-6', tier: 'secondary' },
      ],
    });
    assert.equal(configured.priorityPreset, 'quality');
    assert.equal(configured.sources[0]?.weight, 90);
    assert.equal('weight' in (configured.sources[1] ?? {}), false);

    const legacy = store.upsertRoute({
      id: 't129-legacy',
      name: 'Legacy Route',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    });
    assert.equal('priorityPreset' in legacy, false);
    assert.equal('weight' in (legacy.sources[0] ?? {}), false);

    const reloaded = new SmartRouteStore(sb.stateDir);
    assert.equal(reloaded.getRoute('t129-auto')?.priorityPreset, 'quality');
    assert.equal(reloaded.getRoute('t129-auto')?.sources[0]?.weight, 90);
    assert.equal('priorityPreset' in (reloaded.getRoute('t129-legacy') ?? {}), false);
  });
});

describe('T129 resolver 3-tier priority presets, source weights, and selectionReason', () => {
  it('balanced preset preserves exact tierRank -> remainingPercent -> activeLeases -> sourceIndex when weights are equal/unset, and uses weight DESC within same tier when weights differ', () => {
    const baseRoute: SmartRouteRecord = {
      id: 'bal',
      name: 'Balanced',
      strategy: 'auto',
      priorityPreset: 'balanced',
      updatedAt: '2026-12-12T00:00:00.000Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
        { engine: 'claude-code', providerId: 'relay-a', modelId: 'claude-sonnet-4-6', tier: 'primary' },
        { engine: 'claude-code', providerId: 'relay-b', modelId: 'claude-opus-4-6', tier: 'secondary', weight: 100 },
      ],
    };

    const metrics = new Map<string, SmartRouteSourceMetrics>([
      [buildSmartRouteSourceKey(baseRoute.sources[0]!), { remainingPercent: 60, activeLeases: 0 }],
      [buildSmartRouteSourceKey(baseRoute.sources[1]!), { remainingPercent: 90, activeLeases: 1 }],
      [buildSmartRouteSourceKey(baseRoute.sources[2]!), { remainingPercent: 100, activeLeases: 0 }],
    ]);

    // Equal unset weights -> remainingPercent DESC picks source 1 (90% > 60%) within primary tier
    const equalWeightsPick = resolveSmartRouteTarget('route:bal', [baseRoute], undefined, undefined, (s) =>
      metrics.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(equalWeightsPick?.sourceIndex, 1);
    assert.match(equalWeightsPick?.selectionReason ?? '', /均衡默认/);

    // Explicit weight 85 on source 0 beats source 1 (default 50) within primary tier, while primary still beats secondary weight=100
    const weightedRoute: SmartRouteRecord = {
      ...baseRoute,
      sources: [
        { ...baseRoute.sources[0]!, weight: 85 },
        { ...baseRoute.sources[1]!, weight: 40 },
        baseRoute.sources[2]!,
      ],
    };
    const weightedPick = resolveSmartRouteTarget('route:bal', [weightedRoute], undefined, undefined, (s) =>
      metrics.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(weightedPick?.sourceIndex, 0);
    assert.match(weightedPick?.selectionReason ?? '', /权重 85/);
  });

  it('speed preset favors fast models (flash/haiku/mini/fast/lite), low activeLeases, and higher weight', () => {
    const speedRoute: SmartRouteRecord = {
      id: 'spd',
      name: 'Speed Route',
      strategy: 'auto',
      priorityPreset: 'speed',
      updatedAt: '2026-12-12T00:00:00.000Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary', weight: 50 },
        { engine: 'claude-code', providerId: 'r-haiku', modelId: 'claude-haiku-4-5', tier: 'secondary', weight: 50 },
        { engine: 'agy', providerId: 'r-flash', modelId: 'gemini-2.5-flash-lite', tier: 'primary', weight: 75 },
      ],
    };

    const busyMap = new Map<string, SmartRouteSourceMetrics>([
      [buildSmartRouteSourceKey(speedRoute.sources[0]!), { remainingPercent: 100, activeLeases: 0 }],
      [buildSmartRouteSourceKey(speedRoute.sources[1]!), { remainingPercent: 80, activeLeases: 0 }],
      [buildSmartRouteSourceKey(speedRoute.sources[2]!), { remainingPercent: 80, activeLeases: 0 }],
    ]);

    const first = resolveSmartRouteTarget('route:spd', [speedRoute], undefined, undefined, (s) =>
      busyMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(first?.modelId, 'gemini-2.5-flash-lite');
    assert.match(first?.selectionReason ?? '', /极速优先/);
    assert.match(first?.selectionReason ?? '', /极速模型亲和/);

    // When flash-lite is heavily loaded (activeLeases: 8), idle claude-haiku-4-5 wins cleanly
    busyMap.set(buildSmartRouteSourceKey(speedRoute.sources[2]!), { remainingPercent: 80, activeLeases: 8 });
    const lessLoaded = resolveSmartRouteTarget('route:spd', [speedRoute], undefined, undefined, (s) =>
      busyMap.get(buildSmartRouteSourceKey(s)),
    );
    assert.equal(lessLoaded?.modelId, 'claude-haiku-4-5');
    assert.match(lessLoaded?.selectionReason ?? '', /并发 0/);
  });

  it('quality preset prioritizes higher tierRank, heavyweight/reasoning models, weight, and remainingPercent', () => {
    const qualityRoute: SmartRouteRecord = {
      id: 'qual',
      name: 'Quality Route',
      strategy: 'auto',
      priorityPreset: 'quality',
      updatedAt: '2026-12-12T00:00:00.000Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-flash', tier: 'primary', weight: 80 },
        { engine: 'claude-code', providerId: 'r-sonnet', modelId: 'claude-sonnet-4-6', tier: 'primary', weight: 50 },
        { engine: 'claude-code', providerId: 'r-opus', modelId: 'claude-opus-4-6', tier: 'primary', weight: 70 },
        { engine: 'claude-code', providerId: 'r-reason', modelId: 'deepseek-reasoning', tier: 'fallback', weight: 100 },
      ],
    };

    const first = resolveSmartRouteTarget('route:qual', [qualityRoute]);
    assert.equal(first?.modelId, 'claude-opus-4-6');
    assert.match(first?.selectionReason ?? '', /质量优先/);
    assert.match(first?.selectionReason ?? '', /高阶推理模型亲和/);

    // Excluding opus -> sonnet (primary) still beats flash (primary even with w=80) and reasoning (fallback)
    const excluded = new Set([buildSmartRouteSourceKey(qualityRoute.sources[2]!)]);
    const second = resolveSmartRouteTarget('route:qual', [qualityRoute], excluded);
    assert.equal(second?.modelId, 'claude-sonnet-4-6');

    const reasonText = describeSmartRouteSelectionReason(qualityRoute, second!, { remainingPercent: 88, activeLeases: 1 });
    assert.match(reasonText, /质量优先/);
    assert.match(reasonText, /余量 88%/);
    assert.match(reasonText, /并发 1/);
  });

  it('ordered strategy preserves strict list order and emits ordered selectionReason', () => {
    const route: SmartRouteRecord = {
      id: 'ord',
      name: 'Ordered Route',
      strategy: 'ordered',
      priorityPreset: 'quality',
      updatedAt: '2026-12-12T00:00:00.000Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-flash', weight: 10 },
        { engine: 'claude-code', providerId: 'r-opus', modelId: 'claude-opus-4-6', weight: 100 },
      ],
    };
    const picked = resolveSmartRouteTarget('route:ord', [route]);
    assert.equal(picked?.sourceIndex, 0);
    assert.equal(picked?.modelId, 'gemini-2.5-flash');
    assert.match(picked?.selectionReason ?? '', /按顺序路由命中第 #1 顺位/);
  });
});

describe('T129 dry-run attribution and HTTP REST persistence', () => {
  it('surfaces priorityPreset and selectionReason in evaluateSmartRouteDryRun and HTTP /api/smart-routes/:id/dry-run', async () => {
    const sb = makeSandbox();
    const engineService = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    const acc = makeAccountSummary('acc-1', 82, 0);
    engineService.configStore.upsertAgyAccount(acc, { setDefault: true });
    await engineService.upsertAgyApiProvider({
      id: 'agy-fast',
      name: 'Fast Relay',
      baseUrl: 'https://fast.example.com',
      apiKey: 'AIzaFastKey123',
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

    const server = createDaemonHttpServer(facade, { host: '127.0.0.1', port: 0, webUiDistDir: false });
    const addr = await server.start();
    try {
      const putRes = await fetch(`${addr.baseUrl}/api/models/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'speed-combo',
          name: 'Speed Combo',
          strategy: 'auto',
          priorityPreset: 'speed',
          sources: [
            { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary', weight: 40 },
            { engine: 'agy', providerId: 'agy-fast', providerName: 'Fast Relay', modelId: 'gemini-2.5-flash', tier: 'primary', weight: 90 },
          ],
        }),
      });
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as { ok: boolean; data: { route: SmartRouteRecord } };
      assert.equal(putBody.data.route.priorityPreset, 'speed');
      assert.equal(putBody.data.route.sources[1]?.weight, 90);

      const dryRunRes = await fetch(`${addr.baseUrl}/api/smart-routes/speed-combo/dry-run`, { method: 'POST' });
      assert.equal(dryRunRes.status, 200);
      const dryRunBody = (await dryRunRes.json()) as { ok: boolean; data: SmartRouteDryRunResult };
      assert.equal(dryRunBody.ok, true);
      assert.equal(dryRunBody.data.priorityPreset, 'speed');
      assert.equal(dryRunBody.data.selectedSource?.modelId, 'gemini-2.5-flash');
      assert.match(dryRunBody.data.selectionReason ?? '', /极速优先/);
      assert.match(dryRunBody.data.selectionReason ?? '', /权重 90/);
      assert.match(dryRunBody.data.explanation, /极速优先/);

      // Pure helper dry-run check with empty/unavailable route
      const emptyDryRun = evaluateSmartRouteDryRun({
        id: 'empty-speed',
        name: 'Empty',
        strategy: 'auto',
        priorityPreset: 'quality',
        updatedAt: '2026-12-12T00:00:00.000Z',
        sources: [],
      });
      assert.equal(emptyDryRun.priorityPreset, 'quality');
      assert.match(emptyDryRun.selectionReason ?? '', /未配置/);
    } finally {
      await server.stop();
    }
  });
});
