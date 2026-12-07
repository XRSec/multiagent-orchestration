/**
 * Purpose: Unit & HTTP integration tests for Cindy-style Smart Routes persistence, resolver, error matrix, and REST endpoints.
 * Context: Verifies SmartRouteStore, smart-route-resolver.ts, contracts-settings schemas, and /api/models/routes endpoints.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/phase8-smart-routes.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createMbotDaemon, type SmartRouteRecord, type UpsertSmartRouteInput } from '../src/index.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import {
  buildSmartRouteSourceKey,
  extractSmartRouteId,
  isRecoverableRoutingError,
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  SMART_ROUTE_PREFIX,
} from '../src/engines/smart-route-resolver.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-smart-routes-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('SmartRouteStore CRUD and persistence', () => {
  it('returns empty list when file is missing or corrupt and persists routes atomically', () => {
    const sb = makeSandbox();
    const store = new SmartRouteStore(sb.stateDir);
    assert.deepEqual(store.listRoutes(), []);
    assert.equal(store.getRoute('missing'), null);

    fs.writeFileSync(store.filePath, '{corrupt-json', 'utf8');
    assert.deepEqual(store.listRoutes(), []);

    const created = store.upsertRoute({
      name: 'Partner Model',
      description: 'Primary partner composite route',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', label: 'AGY Pro', effortLevel: 'high' },
        { engine: 'claude-code', providerId: 'relay-1', providerName: 'Relay 1', modelId: 'claude-sonnet-4-6' },
      ],
    });
    assert.equal(created.id, 'partner-model');
    assert.equal(created.strategy, 'ordered');
    assert.equal(created.sources.length, 2);

    const freshStore = new SmartRouteStore(sb.stateDir);
    assert.equal(freshStore.listRoutes().length, 1);
    assert.equal(freshStore.getRoute('partner-model')?.name, 'Partner Model');
  });

  it('generates collision-safe slugs, handles CJK names, validates sources >= 1, and updates/deletes cleanly', () => {
    const sb = makeSandbox();
    const store = new SmartRouteStore(sb.stateDir);

    assert.throws(
      () => store.upsertRoute({ name: 'Empty', sources: [] } as unknown as UpsertSmartRouteInput),
      /Invalid smart route input/,
    );

    const first = store.upsertRoute({
      name: 'Partner Model',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    });
    const second = store.upsertRoute({
      name: 'Partner Model',
      sources: [{ engine: 'claude-code', modelId: 'claude-haiku-4-5' }],
    });
    const cjk = store.upsertRoute({
      name: '伙伴模型',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }],
    });
    assert.equal(first.id, 'partner-model');
    assert.equal(second.id, 'partner-model-2');
    assert.match(cjk.id, /^route-[0-9a-f]{8}$/);

    const updated = store.upsertRoute({
      id: first.id,
      name: 'Partner Model Updated',
      sources: [{ engine: 'claude-code', providerId: 'sub2api', modelId: 'claude-opus-4-6' }],
    });
    assert.equal(updated.id, 'partner-model');
    assert.equal(updated.name, 'Partner Model Updated');
    assert.equal(store.listRoutes().length, 3);

    assert.equal(store.deleteRoute('non-existent'), false);
    assert.equal(store.deleteRoute('partner-model-2'), true);
    assert.equal(store.listRoutes().length, 2);
  });
});

describe('smart-route-resolver ordered failover and error matrix', () => {
  it('parses route prefixes and builds source keys', () => {
    assert.equal(SMART_ROUTE_PREFIX, 'route:');
    assert.equal(isSmartRouteModelId('route:partner-model'), true);
    assert.equal(isSmartRouteModelId('route:   '), false);
    assert.equal(isSmartRouteModelId('claude-sonnet-4-6'), false);
    assert.equal(isSmartRouteModelId(null), false);
    assert.equal(extractSmartRouteId('route:partner-model'), 'partner-model');
    assert.equal(extractSmartRouteId('route:'), null);
    assert.equal(extractSmartRouteId('gemini-2.5-pro'), null);

    assert.equal(buildSmartRouteSourceKey({ engine: 'agy', modelId: 'gemini-2.5-pro' }), 'agy::gemini-2.5-pro');
    assert.equal(
      buildSmartRouteSourceKey({ engine: 'claude-code', providerId: 'cpa', modelId: 'claude-sonnet-4-6' }),
      'claude-code:cpa:claude-sonnet-4-6',
    );
    assert.equal(
      buildSmartRouteSourceKey({ engine: 'claude-code', modelId: 'claude-opus-4-6' }),
      'claude-code::claude-opus-4-6',
    );
  });

  it('resolves ordered targets with visitedKeys failover', () => {
    const routes: SmartRouteRecord[] = [
      {
        id: 'partner-model',
        name: '伙伴模型',
        strategy: 'ordered',
        updatedAt: '2026-12-04T00:00:00.000Z',
        sources: [
          { engine: 'agy', modelId: 'gemini-2.5-pro', effortLevel: 'high' },
          { engine: 'claude-code', providerId: 'cpa', providerName: 'CPA Relay', modelId: 'claude-sonnet-4-6' },
          { engine: 'claude-code', modelId: 'claude-opus-4-6', effortLevel: 'max' },
        ],
      },
    ];
    const [k0, k1, k2] = routes[0].sources.map(buildSmartRouteSourceKey);

    const first = resolveSmartRouteTarget('route:partner-model', routes);
    assert.equal(first?.sourceIndex, 0);
    assert.equal(first?.totalSources, 3);
    assert.equal(first?.engine, 'agy');
    assert.equal(first?.effortLevel, 'high');

    const second = resolveSmartRouteTarget('route:partner-model', routes, new Set([k0]));
    assert.equal(second?.sourceIndex, 1);
    assert.equal(second?.providerId, 'cpa');
    assert.equal(second?.providerName, 'CPA Relay');

    const third = resolveSmartRouteTarget('route:partner-model', routes, new Set([k0, k1]));
    assert.equal(third?.sourceIndex, 2);
    assert.equal(third?.effortLevel, 'max');

    assert.equal(resolveSmartRouteTarget('route:partner-model', routes, new Set([k0, k1, k2])), null);
    assert.equal(resolveSmartRouteTarget('route:unknown', routes), null);
    assert.equal(resolveSmartRouteTarget('gemini-2.5-pro', routes), null);
  });

  it('classifies recoverable vs non-recoverable routing errors per Cindy matrix', () => {
    const nonRecoverable: ReadonlyArray<readonly [string | null, string | null]> = [
      ['context_length', 'Prompt exceeded context_length'],
      [null, 'context_window limit reached'],
      ['max_tokens', 'Reached max_tokens'],
      ['permission_denied', 'Tool permission_denied'],
      ['user_cancelled', 'Cancelled by user'],
      ['aborted', 'Turn aborted'],
      ['invalid_argument', 'HTTP 400 invalid_argument'],
      ['429', 'aborted by user during retry'],
    ];
    for (const [code, msg] of nonRecoverable) {
      assert.equal(isRecoverableRoutingError(code, msg), false, `Expected non-recoverable for ${code}/${msg}`);
    }

    const recoverable: ReadonlyArray<readonly [string | null, string | null]> = [
      ['401', 'Unauthorized'], ['402', 'Payment Required'], ['403', 'Forbidden'],
      ['429', 'Too Many Requests'], ['500', 'Internal Server Error'], [null, 'Bad Gateway 502'],
      [null, 'HTTP 503 Service Unavailable'], ['504', 'Gateway Timeout'], ['rate_limit', 'rate_limit exceeded'],
      ['quota', 'Quota exceeded'], [null, 'Server overloaded'], [null, 'Insufficient capacity'],
      ['unavailable', 'Upstream unavailable'], ['model_not_found', 'Requested model_not_found'],
      ['authentication', 'authentication failed'], ['billing', 'billing issue'],
      ['insufficient_quota', 'insufficient_quota'], ['timeout', 'Request timeout'], ['ECONNRESET', 'read ECONNRESET'],
    ];
    for (const [code, msg] of recoverable) {
      assert.equal(isRecoverableRoutingError(code, msg), true, `Expected recoverable for ${code}/${msg}`);
    }

    assert.equal(isRecoverableRoutingError(null, null), false);
    assert.equal(isRecoverableRoutingError('UNKNOWN', 'Port 5000 refused'), false);
  });
});

async function withDaemonServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const sb = makeSandbox();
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
  });
  try {
    const addr = await daemon.start();
    await run(addr.baseUrl);
  } finally {
    await daemon.stop({ shutdownSessions: true, killSessions: true });
  }
}

describe('HTTP REST endpoints /api/models/routes', () => {
  it('supports GET, PUT (create/update/validate), and DELETE with 404 on missing id', async () => {
    await withDaemonServer(async (baseUrl) => {
      const list0 = await fetch(`${baseUrl}/api/models/routes`).then((r) => r.json());
      assert.deepEqual(list0, { ok: true, data: { routes: [] } });

      const badRes = await fetch(`${baseUrl}/api/models/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bad Route', sources: [] }),
      });
      assert.equal(badRes.status, 400);

      const putRes = await fetch(`${baseUrl}/api/models/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'partner-default',
          name: '伙伴模型',
          description: 'Ordered fallback across AGY and Claude relay',
          sources: [
            { engine: 'agy', modelId: 'gemini-2.5-pro', label: 'AGY Pro' },
            { engine: 'claude-code', providerId: 'relay-a', providerName: 'Relay A', modelId: 'claude-sonnet-4-6' },
          ],
        }),
      });
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as { ok: boolean; data: { route: SmartRouteRecord; routes: SmartRouteRecord[] } };
      assert.equal(putBody.data.route.id, 'partner-default');
      assert.equal(putBody.data.routes.length, 1);

      const delOk = await fetch(`${baseUrl}/api/models/routes/partner-default`, { method: 'DELETE' });
      assert.equal(delOk.status, 200);
      assert.deepEqual(await delOk.json(), { ok: true, data: { deleted: true, routes: [] } });

      const delMissing = await fetch(`${baseUrl}/api/models/routes/partner-default`, { method: 'DELETE' });
      assert.equal(delMissing.status, 404);
      const delMissingBody = (await delMissing.json()) as { ok: boolean; error: { code: string } };
      assert.equal(delMissingBody.ok, false);
      assert.equal(delMissingBody.error.code, 'NOT_FOUND');
    });
  });
});
