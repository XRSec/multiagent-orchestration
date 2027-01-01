/**
 * Purpose: Targeted unit, i18n parity, QuotaBar pool classification, and AST budget tests for A-186 5-column Helium matrix & AGY sync.
 * Context: Verifies frozen contracts for AGY_MODEL_BUCKETS, RECOMMENDED_MODEL_WEIGHTS, QuotaBar resolveQuotaGroupPool, and i18n parity.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/a186-helium-matrix-and-quotabar.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  AGY_MODEL_BUCKET_COLUMNS,
  RECOMMENDED_MODEL_WEIGHTS,
  buildAllocationDrafts,
  computeAllBucketShares,
} from '../src/features/settings/agyAllocationModel.ts';
import { i18n } from '../src/i18n/index.ts';
import { AGY_ACCOUNT_PLANS, AGY_MODEL_BUCKETS, type AntigravityAccountSummary } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function makeAccount(id: string, overrides: Partial<AntigravityAccountSummary> = {}): AntigravityAccountSummary {
  return {
    id,
    label: overrides.label ?? `Account ${id}`,
    email: overrides.email ?? `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: overrides.subscriptionTier ?? 'PRO',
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
    quotaUpdatedAt: '2026-12-25T00:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: overrides.isDefault ?? false,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

test('QuotaBar.resolveQuotaGroupPool aligns with frozen Gemini and 3P regex rules', async () => {
  ensureTsxHooks();
  const { resolveQuotaGroupPool, partitionQuotaGroupsByPool } = await import('../src/features/settings/QuotaBar.tsx');

  for (const name of ['Gemini', 'Gemma 3', 'tab_flash_lite', 'Neon', 'Carbon', 'Argon', 'Helium', 'Hydrogen', 'Flash']) {
    assert.equal(resolveQuotaGroupPool({ groupName: name }), 'gemini', `expected gemini for ${name}`);
  }
  for (const name of ['Claude', 'GPT-4o', 'o1', 'o3', 'o3-mini', 'o4-mini', 'OpenAI o3', '3P Models', 'Anthropic']) {
    assert.equal(resolveQuotaGroupPool({ groupName: name }), '3p', `expected 3p for ${name}`);
  }
  assert.equal(resolveQuotaGroupPool({ groupName: 'DeepSeek' }), 'other');
  assert.equal(resolveQuotaGroupPool({ groupName: 'Custom', pool: 'gemini' }), 'gemini');
  assert.equal(resolveQuotaGroupPool({ groupName: 'Custom', pool: '3p' }), '3p');

  const partitioned = partitionQuotaGroupsByPool([
    { groupName: 'o3-mini', buckets: [] },
    { groupName: 'Helium', buckets: [] },
    { groupName: 'Unknown', buckets: [] },
  ]);
  assert.deepEqual(partitioned.map((p) => p.pool), ['gemini', '3p', 'other']);
});

test('5-column Helium allocation matrix supports legacy accounts, i18n parity, and 0 hardcoded CJK', async () => {
  assert.deepEqual(AGY_MODEL_BUCKETS, ['neon', 'carbon', 'helium', 'claude', 'hydrogen']);
  assert.deepEqual(AGY_MODEL_BUCKET_COLUMNS.map((c) => c.id), ['neon', 'carbon', 'helium', 'hydrogen', 'claude']);

  for (const plan of AGY_ACCOUNT_PLANS) {
    const legacy = makeAccount(`legacy-${plan}`, {
      plan,
      modelWeights: { neon: 25, carbon: 35, claude: 45, hydrogen: 55 },
    });
    const [draft] = buildAllocationDrafts([legacy]);
    assert.equal(draft?.modelWeights.helium, RECOMMENDED_MODEL_WEIGHTS[plan].helium);
    assert.equal(draft?.modelWeights.neon, 25);
  }

  const shares = computeAllBucketShares(buildAllocationDrafts([
    makeAccount('u1', { plan: 'ultra' }),
    makeAccount('p1', { plan: 'pro' }),
  ]));
  assert.deepEqual(shares.helium, { u1: 43, p1: 57 });

  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('en-US');
    assert.equal(AGY_MODEL_BUCKET_COLUMNS.find((c) => c.id === 'helium')?.hint, 'Next-Gen Light');
    await i18n.changeLanguage('zh-CN');
    assert.equal(AGY_MODEL_BUCKET_COLUMNS.find((c) => c.id === 'helium')?.hint, '新一代轻量');
  } finally {
    await i18n.changeLanguage(prevLang);
  }

  const enJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US/providers.json'), 'utf8'));
  const zhJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/providers.json'), 'utf8'));
  assert.deepEqual(Object.keys(enJson.agy.buckets), Object.keys(zhJson.agy.buckets));
  assert.deepEqual(Object.keys(enJson.agy.allocation), Object.keys(zhJson.agy.allocation));
  assert.match(enJson.agy.allocation.desc, /Neon \/ Carbon \/ Helium \/ Claude \/ Hydrogen/);
  assert.match(zhJson.agy.allocation.desc, /Neon \/ Carbon \/ Helium \/ Claude \/ Hydrogen/);
});

test('all A-186 touched source files satisfy <= 500L, 0 hardcoded CJK, and 0 D7 paths', () => {
  const files = [
    'src/types/agyAccounts.ts',
    'src/features/settings/agyAllocationModel.ts',
    'src/features/settings/AgyModelAllocationMatrix.tsx',
    'src/features/settings/QuotaBar.tsx',
    'src/features/model-selector/modelSelectorCompatibility.ts',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n');
    const lineCount = lines.length - (content.endsWith('\n') ? 1 : 0);
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    assert.equal(/\/Users\//.test(content), false, `${rel} contains D7 path`);
    for (const [idx, line] of lines.entries()) {
      if (line.includes('i18n-ignore')) continue;
      assert.equal(/[\u4e00-\u9fff]/.test(line), false, `${rel}:${idx + 1} has hardcoded Chinese`);
    }
  }
});
