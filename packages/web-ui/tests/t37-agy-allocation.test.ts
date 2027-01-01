/**
 * Purpose: Unit, HTTP contract, store, and AST complexity/line-budget tests for Pillar 4 Antigravity model-weighted account allocation UI.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or backend daemon dependencies.
 * Exports/Usage: Executed via `node --test tests/t37-agy-allocation.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, node:fs, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import {
  AGY_MODEL_BUCKET_COLUMNS,
  RECOMMENDED_MODEL_WEIGHTS,
  applyRecommendedPresetsToAll,
  buildAllocationDrafts,
  computeAllBucketShares,
  computeBucketColumnShares,
  getRecommendedModelWeightsForPlan,
  inferAgyAccountPlan,
  isAllocationDraftDirty,
  resolveAccountPlan,
  resolveAccountPoolRemaining,
  resolveBucketQuotaPool,
  resolveDraftBucketQuotaState,
  resolveQuotaWeightFactor,
  toUpdateAllocationsPayload,
  updateDraftAccountWeight,
  updateDraftCellWeight,
  updateDraftPlan,
} from '../src/features/settings/agyAllocationModel.ts';
import {
  AGY_MODEL_BUCKETS,
  type AntigravityAccountSummary,
  type AntigravityAccountsSnapshot,
  type EnginesStatusSnapshot,
  type ModelsCatalogSnapshot,
} from '../src/types/index.ts';

import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

function makeAccount(id: string, overrides: Partial<AntigravityAccountSummary> = {}): AntigravityAccountSummary {
  return {
    id,
    label: overrides.label ?? `Account ${id}`,
    email: overrides.email ?? `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: overrides.subscriptionTier !== undefined ? overrides.subscriptionTier : 'PRO',
    ...(overrides.plan !== undefined ? { plan: overrides.plan } : {}),
    ...(overrides.modelWeights !== undefined ? { modelWeights: overrides.modelWeights } : {}),
    paused: overrides.paused ?? false,
    weight: overrides.weight ?? 1,
    concurrencyLimit: null,
    activeLeases: 0,
    status: overrides.status ?? 'ready',
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: overrides.quotaGroups ?? [],
    quotaUpdatedAt: '2026-12-08T00:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: overrides.isDefault ?? id === 'acc-1',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

const SAMPLE_ENGINES: EnginesStatusSnapshot = {
  agy: {
    engine: 'agy', binaryPath: '/usr/local/bin/agy', customPath: null, isCustomPath: false,
    installed: true, version: '1.2.3', loggedIn: true, authSource: 'imported-token',
    email: 'acc-1@example.com', subscriptionTier: 'Google AI Ultra', quotaGroups: [], checkedAt: '2026-12-08T00:00:00.000Z',
  },
  claude: {
    engine: 'claude-code', binaryPath: '/usr/local/bin/claude', customPath: null, isCustomPath: false,
    installed: true, version: '2.1.0', loggedIn: true, authSource: 'default',
    email: null, subscriptionTier: null, quotaGroups: [], checkedAt: '2026-12-08T00:00:00.000Z',
  },
};

const SAMPLE_CATALOG: ModelsCatalogSnapshot = {
  models: [], agyModes: [], fetchedAt: '2026-12-08T00:00:00.000Z', fromCache: false,
};

test('inferAgyAccountPlan, resolveAccountPlan, and getRecommendedModelWeightsForPlan cover all tiers', () => {
  assert.equal(inferAgyAccountPlan('Google AI Ultra'), 'ultra');
  assert.equal(inferAgyAccountPlan('Pixel Pro'), 'pixel-pro');
  assert.equal(inferAgyAccountPlan('Google AI Student Pro'), 'student-pro');
  assert.equal(inferAgyAccountPlan('PRO'), 'pro');
  assert.equal(inferAgyAccountPlan('Google AI Pro · Trial'), 'pro-trial');
  assert.equal(inferAgyAccountPlan('Free'), 'free');
  assert.equal(inferAgyAccountPlan(null), 'custom');
  assert.equal(inferAgyAccountPlan(''), 'custom');

  assert.equal(resolveAccountPlan({ plan: 'pixel-pro', subscriptionTier: 'PRO' }), 'pixel-pro');
  assert.equal(resolveAccountPlan({ subscriptionTier: 'Google AI Ultra' }), 'ultra');

  assert.deepEqual(AGY_MODEL_BUCKETS, ['neon', 'carbon', 'helium', 'claude', 'hydrogen']);
  assert.deepEqual(AGY_MODEL_BUCKET_COLUMNS.map((c) => c.id), ['neon', 'carbon', 'helium', 'hydrogen', 'claude']);
  assert.equal(resolveBucketQuotaPool('helium'), 'gemini');

  assert.deepEqual(RECOMMENDED_MODEL_WEIGHTS.ultra, { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('ultra'), { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('pro'), { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('pro-trial'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('pixel-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('student-pro'), { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('free'), { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 });
  assert.deepEqual(getRecommendedModelWeightsForPlan('custom'), { neon: 50, carbon: 50, helium: 50, claude: 50, hydrogen: 50 });

  const legacyDrafts = buildAllocationDrafts([
    makeAccount('legacy-ultra', { plan: 'ultra', modelWeights: { neon: 90, carbon: 80, claude: 70, hydrogen: 30 } }),
    makeAccount('legacy-pro', { plan: 'pro', modelWeights: { neon: 15, carbon: 10, claude: 15, hydrogen: 100 } }),
  ]);
  assert.deepEqual(legacyDrafts[0]?.modelWeights, { neon: 90, carbon: 80, helium: 60, claude: 70, hydrogen: 30 });
  assert.deepEqual(legacyDrafts[1]?.modelWeights, { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 });
  assert.equal(resolveAccountPoolRemaining([
    { groupName: 'Helium', buckets: [{ id: 'h', label: 'Helium', window: '5h', remainingPercent: 42, resetTime: null }] },
    { groupName: 'o3-mini', buckets: [{ id: 'o', label: 'o3', window: '5h', remainingPercent: 18, resetTime: null }] },
  ], 'gemini'), 42);
  assert.equal(resolveAccountPoolRemaining([
    { groupName: 'Helium', buckets: [{ id: 'h', label: 'Helium', window: '5h', remainingPercent: 42, resetTime: null }] },
    { groupName: 'o3-mini', buckets: [{ id: 'o', label: 'o3', window: '5h', remainingPercent: 18, resetTime: null }] },
  ], '3p'), 18);
});

test('computeBucketColumnShares normalizes to exact 100%, handles all-zero disabled, and scales by account weight', () => {
  const equalDrafts = buildAllocationDrafts([
    makeAccount('a', { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } }),
    makeAccount('b', { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } }),
    makeAccount('c', { plan: 'ultra', modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } }),
  ]);
  const equalShares = computeBucketColumnShares(equalDrafts, 'neon');
  assert.deepEqual(equalShares, { a: 34, b: 33, c: 33 });
  assert.equal(Object.values(equalShares).reduce((s, n) => s + n, 0), 100);

  const disabledDrafts = buildAllocationDrafts([
    makeAccount('a', { plan: 'pixel-pro', modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 } }),
    makeAccount('b', { plan: 'free', modelWeights: { neon: 0, carbon: 0, claude: 0, hydrogen: 100 } }),
  ]);
  assert.deepEqual(computeBucketColumnShares(disabledDrafts, 'neon'), { a: 0, b: 0 });

  const scaledDrafts = buildAllocationDrafts([
    makeAccount('a', { plan: 'ultra', weight: 2, modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } }),
    makeAccount('b', { plan: 'pixel-pro', weight: 5, modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 } }),
    makeAccount('c', { plan: 'ultra', weight: 1, modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 } }),
  ]);
  const neonScaled = computeBucketColumnShares(scaledDrafts, 'neon');
  assert.deepEqual(neonScaled, { a: 67, b: 0, c: 33 });
  assert.equal(Object.values(neonScaled).reduce((s, n) => s + n, 0), 100);
});

test('computeBucketColumnShares excludes inactive/exhausted accounts and applies quota-aware derating', () => {
  assert.equal(resolveQuotaWeightFactor(0), 0);
  assert.equal(resolveQuotaWeightFactor(2), 0.1);
  assert.equal(resolveQuotaWeightFactor(10), 0.4);
  assert.equal(resolveQuotaWeightFactor(50), 1.0);

  const drafts = buildAllocationDrafts([
    makeAccount('paused-acc', {
      status: 'paused',
      paused: true,
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
    }),
    makeAccount('exhausted-gem', {
      status: 'ready',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g-w', label: 'Weekly', window: 'weekly', remainingPercent: 0, resetTime: null }] },
        { groupName: 'Claude & GPT', pool: '3p', buckets: [{ id: 'c-w', label: 'Weekly', window: 'weekly', remainingPercent: 80, resetTime: null }] },
      ],
    }),
    makeAccount('low-gem', {
      status: 'ready',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g-w', label: 'Weekly', window: 'weekly', remainingPercent: 5, resetTime: null }] },
        { groupName: 'Claude & GPT', pool: '3p', buckets: [{ id: 'c-w', label: 'Weekly', window: 'weekly', remainingPercent: 80, resetTime: null }] },
      ],
    }),
    makeAccount('healthy', {
      status: 'ready',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g-w', label: 'Weekly', window: 'weekly', remainingPercent: 75, resetTime: null }] },
        { groupName: 'Claude & GPT', pool: '3p', buckets: [{ id: 'c-w', label: 'Weekly', window: 'weekly', remainingPercent: 75, resetTime: null }] },
      ],
    }),
  ]);

  const neonShares = computeBucketColumnShares(drafts, 'neon');
  assert.equal(neonShares['paused-acc'], 0);
  assert.equal(neonShares['exhausted-gem'], 0);
  assert.equal(neonShares['low-gem'], 9); // 10 / 110 = 9.09%
  assert.equal(neonShares['healthy'], 91); // 100 / 110 = 90.91%
  assert.equal(Object.values(neonShares).reduce((s, n) => s + n, 0), 100);

  const claudeShares = computeBucketColumnShares(drafts, 'claude');
  assert.equal(claudeShares['paused-acc'], 0);
  assert.deepEqual(claudeShares, { 'paused-acc': 0, 'exhausted-gem': 34, 'low-gem': 33, healthy: 33 });
  assert.equal(resolveDraftBucketQuotaState(drafts[1]!, 'neon').kind, 'exhausted');
  assert.equal(resolveDraftBucketQuotaState(drafts[1]!, 'claude').kind, 'healthy');
});

test('applyRecommendedPresetsToAll, draft mutators, dirty detection, and payload serialization behave deterministically', () => {
  const accounts = [
    makeAccount('u1', { subscriptionTier: 'Google AI Ultra', modelWeights: { neon: 10, carbon: 10, claude: 10, hydrogen: 10 } }),
    makeAccount('p1', { subscriptionTier: 'PRO', plan: 'pixel-pro', modelWeights: { neon: 80, carbon: 80, claude: 80, hydrogen: 80 } }),
    makeAccount('s1', { subscriptionTier: 'Student Pro', modelWeights: { neon: 0, carbon: 0, claude: 10, hydrogen: 100 } }),
  ];
  const drafts = buildAllocationDrafts(accounts);
  assert.equal(isAllocationDraftDirty(accounts, drafts), false);

  const presetDrafts = applyRecommendedPresetsToAll(drafts);
  assert.equal(isAllocationDraftDirty(accounts, presetDrafts), true);
  assert.deepEqual(presetDrafts[0]?.modelWeights, { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 });
  assert.deepEqual(presetDrafts[1]?.modelWeights, { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
  assert.deepEqual(presetDrafts[2]?.modelWeights, { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });

  const allShares = computeAllBucketShares(presetDrafts);
  assert.deepEqual(Object.keys(allShares), ['neon', 'carbon', 'helium', 'claude', 'hydrogen']);
  assert.equal(Object.values(allShares.helium).reduce((s, n) => s + n, 0), 100);

  const switchedToCustom = updateDraftPlan(presetDrafts, 'p1', 'custom');
  assert.equal(switchedToCustom[1]?.plan, 'custom');
  assert.deepEqual(switchedToCustom[1]?.modelWeights, { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });

  const switchedToPro = updateDraftPlan(switchedToCustom, 'p1', 'pro');
  assert.deepEqual(switchedToPro[1]?.modelWeights, { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 });

  const clampedCell = updateDraftCellWeight(drafts, 's1', 'neon', 150);
  assert.equal(clampedCell[2]?.modelWeights.neon, 100);
  const clampedWeight = updateDraftAccountWeight(clampedCell, 's1', 0);
  assert.equal(clampedWeight[2]?.weight, 1);

  const payload = toUpdateAllocationsPayload(presetDrafts, 'model-weighted');
  assert.equal(payload.strategy, 'model-weighted');
  assert.equal(payload.accounts.length, 3);
  assert.deepEqual(payload.accounts[0], {
    id: 'u1',
    plan: 'ultra',
    weight: 1,
    modelWeights: { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 },
  });
});

test('PUT /api/engines/antigravity/allocations updates store snapshot via updateAntigravityAllocations', async () => {
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  let accounts = [
    makeAccount('u1', { subscriptionTier: 'Google AI Ultra' }),
    makeAccount('p1', { subscriptionTier: 'PRO' }),
  ];
  let strategy: AntigravityAccountsSnapshot['strategy'] = 'least-busy';

  const makeSnap = (): AntigravityAccountsSnapshot => ({
    strategy,
    defaultAccountId: accounts[0]?.id ?? null,
    accounts,
    browserLogin: { running: false, startedAt: null, stage: null, lastError: null },
  });

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, ...(body ? { body } : {}) });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/engines/status') {
        res.end(JSON.stringify({ ok: true, data: SAMPLE_ENGINES }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models/catalog') {
        res.end(JSON.stringify({ ok: true, data: SAMPLE_CATALOG }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/engines/antigravity/accounts') {
        res.end(JSON.stringify({ ok: true, data: makeSnap() }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/engines/antigravity/allocations') {
        if (typeof body?.strategy === 'string') {
          strategy = body.strategy as AntigravityAccountsSnapshot['strategy'];
        }
        const patches = Array.isArray(body?.accounts) ? (body.accounts as Array<Record<string, unknown>>) : [];
        accounts = accounts.map((acc) => {
          const patch = patches.find((p) => p.id === acc.id);
          if (!patch) return acc;
          return {
            ...acc,
            ...(typeof patch.plan === 'string' ? { plan: patch.plan as AntigravityAccountSummary['plan'] } : {}),
            ...(typeof patch.weight === 'number' ? { weight: patch.weight } : {}),
            ...(patch.modelWeights && typeof patch.modelWeights === 'object'
              ? { modelWeights: patch.modelWeights as AntigravityAccountSummary['modelWeights'] }
              : {}),
          };
        });
        const snap = makeSnap();
        // Match real daemon-server PUT /api/engines/antigravity/allocations response ({ ok: true, data: snapshot, snapshot })
        const legacyWrapped = body?.strategy === "round-robin";
        res.end(JSON.stringify(legacyWrapped ? { ok: true, data: { ok: true, snapshot: snap } } : { ok: true, data: snap, snapshot: snap }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const store = createDaemonStore({
      initialBaseUrl: baseUrl,
      createClient: (u) => createDaemonClient(u, { fetch: globalThis.fetch }),
      createEventSource: (u) => new NoopEventSource(u),
    });

    await store.loadAntigravityAccounts!();
    const drafts = applyRecommendedPresetsToAll(buildAllocationDrafts(store.getState().agyAccounts));
    const edited = updateDraftPlan(drafts, 'p1', 'pixel-pro');
    const ok = await store.updateAntigravityAllocations!(toUpdateAllocationsPayload(edited, 'model-weighted'));
    assert.equal(ok, true);

    const putReq = requests.find((r) => r.method === 'PUT' && r.path === '/api/engines/antigravity/allocations');
    assert.ok(putReq);
    assert.equal(putReq.body?.strategy, 'model-weighted');
    assert.equal(store.getState().agyPoolStrategy, 'model-weighted');
    const updatedPixel = store.getState().agyAccounts.find((a) => a.id === 'p1');
    assert.equal(updatedPixel?.plan, 'pixel-pro');
    assert.deepEqual(updatedPixel?.modelWeights, { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 });
    const okLegacy = await store.updateAntigravityAllocations!(toUpdateAllocationsPayload(edited, 'round-robin'));
    assert.equal(okLegacy, true);
    assert.equal(store.getState().agyPoolStrategy, 'round-robin');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function isFunctionLikeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFunctionLikeNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isForStatement(child) || ts.isForInStatement(child) ||
      ts.isForOfStatement(child) || ts.isWhileStatement(child) || ts.isDoStatement(child) ||
      ts.isCaseClause(child) || ts.isCatchClause(child) || ts.isConditionalExpression(child)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(child) &&
      (child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

const TOUCHED_FN_NAMES = new Set([
  'buildAgyAccountsClientMethods',
  'buildAccountCrudActions',
  'AccountIdentityBlock',
  'saveAgyAllocationsAction',
  'AgyAccountsSection',
]);

function readFunctionName(node: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText();
  }
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  if (ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  return null;
}

test('all Pillar 4 created/modified web-ui source files satisfy <= 500L, and new/touched functions satisfy <= 50L and CC <= 10', () => {
  const newFiles = new Set([
    'src/types/agyAccounts.ts',
    'src/features/settings/agyAllocationModel.ts',
    'src/features/settings/AgyModelAllocationMatrix.tsx',
  ]);
  const filesToAudit = [
    'src/types/agyAccounts.ts',
    'src/types/engines.ts',
    'src/types/index.ts',
    'src/api/agyAccountsClient.ts',
    'src/store/daemonStoreAgyPool.ts',
    'src/features/settings/agyAllocationModel.ts',
    'src/features/settings/AgyModelAllocationMatrix.tsx',
    'src/features/settings/agyAllocation.css',
    'src/features/settings/AgyAccountsSection.tsx',
    'src/features/settings/AgyAccountCard.tsx',
  ];

  const violations: string[] = [];
  for (const rel of filesToAudit) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    if (lineCount > 500) violations.push(`${rel}: ${lineCount} lines (> 500)`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const isNewFile = newFiles.has(rel);
    const visitNode = (node: ts.Node): void => {
      if (isFunctionLikeNode(node)) {
        const fnName = readFunctionName(node);
        if (isNewFile || (fnName && TOUCHED_FN_NAMES.has(fnName))) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const fnLen = end - start + 1;
          if (fnLen > 50) violations.push(`${rel}:${start} (${fnName ?? 'anon'}) length ${fnLen} (> 50)`);
          const cc = computeCyclomaticComplexity(node);
          if (cc > 10) violations.push(`${rel}:${start} (${fnName ?? 'anon'}) cyclomatic complexity ${cc} (> 10)`);
        }
      }
      ts.forEachChild(node, visitNode);
    };
    ts.forEachChild(sf, visitNode);
  }
  assert.deepEqual(violations, []);
});
