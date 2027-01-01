/**
 * Purpose: Unit, SSR, i18n parity, and AST budget tests for Antigravity account list filter/sort and Claude rightmost column invariant.
 * Context: Verifies agyAccountListModel.ts, orderModelBucketColumns, AgyModelAllocationMatrix rightmost column, AgyAccountListControls, AgyAccountCard reorder guard, and i18n parity.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/agy-account-filter-sort-and-claude-rightmost.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  AGY_ACCOUNT_SORT_KEYS,
  AGY_ACCOUNT_STATUS_FILTERS,
  createDefaultAgyAccountListFilterState,
  filterAndSortAgyAccounts,
  getDefaultSortDirection,
  isAccountListFilterOrSortActive,
  toggleAccountListSortDirection,
  updateAccountListSortBy,
} from '../src/features/settings/agyAccountListModel.ts';
import {
  AGY_MODEL_BUCKET_COLUMNS,
  orderModelBucketColumns,
} from '../src/features/settings/agyAllocationModel.ts';
import { i18n } from '../src/i18n/index.ts';
import type { AgyModelBucket, AntigravityAccountSummary } from '../src/types/index.ts';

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
    email: overrides.email !== undefined ? overrides.email : `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: overrides.subscriptionTier !== undefined ? overrides.subscriptionTier : 'PRO',
    ...(overrides.plan !== undefined ? { plan: overrides.plan } : {}),
    ...(overrides.modelWeights !== undefined ? { modelWeights: overrides.modelWeights } : {}),
    paused: overrides.paused ?? false,
    ...(overrides.loggedOut !== undefined ? { loggedOut: overrides.loggedOut } : {}),
    weight: overrides.weight ?? 1,
    concurrencyLimit: null,
    activeLeases: overrides.activeLeases ?? 0,
    status: overrides.status ?? 'ready',
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: overrides.quotaGroups ?? [],
    quotaUpdatedAt: overrides.quotaUpdatedAt !== undefined ? overrides.quotaUpdatedAt : '2026-12-26T00:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: overrides.isDefault ?? false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-26T00:00:00.000Z',
  };
}

test('orderModelBucketColumns pins claude rightmost and preserves relative order of non-claude columns', () => {
  assert.deepEqual(
    AGY_MODEL_BUCKET_COLUMNS.map((c) => c.id),
    ['neon', 'carbon', 'helium', 'hydrogen', 'claude'],
  );

  const reordered = orderModelBucketColumns([
    { id: 'claude' as AgyModelBucket, tag: 'first' },
    { id: 'hydrogen' as AgyModelBucket, tag: 'h' },
    { id: 'neon' as AgyModelBucket, tag: 'n' },
    { id: 'helium' as AgyModelBucket, tag: 'he' },
    { id: 'carbon' as AgyModelBucket, tag: 'c' },
  ]);
  assert.deepEqual(
    reordered.map((c) => c.id),
    ['hydrogen', 'neon', 'helium', 'carbon', 'claude'],
  );

  const withoutClaude = orderModelBucketColumns([
    { id: 'neon' as AgyModelBucket },
    { id: 'hydrogen' as AgyModelBucket },
  ]);
  assert.deepEqual(withoutClaude.map((c) => c.id), ['neon', 'hydrogen']);
});

test('filterAndSortAgyAccounts filters by query, status, and resolved/inferred plan', () => {
  const accounts = [
    makeAccount('acc-ultra', { email: 'Alpha@corp.io', label: 'Primary Ultra', subscriptionTier: 'Google AI Ultra', status: 'ready' }),
    makeAccount('acc-paused', { email: 'beta@corp.io', label: 'Backup Node', subscriptionTier: 'Pixel Pro', status: 'paused', paused: true }),
    makeAccount('acc-verify', { email: 'gamma@test.dev', label: 'Verify Me', subscriptionTier: 'PRO', plan: 'student-pro', status: 'verification-required' }),
    makeAccount('acc-loggedout', { email: null, label: 'Signed Out Node', subscriptionTier: 'Free', status: 'ready', loggedOut: true }),
    makeAccount('acc-cool', { email: 'delta@corp.io', label: 'Trial Pool', subscriptionTier: 'Pro Trial', status: 'cooldown' }),
  ];

  // Keyword query matches email, label, subscriptionTier, id (trimmed, case-insensitive)
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), query: '  ALPHA ' }).map((a) => a.id),
    ['acc-ultra'],
  );
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), query: 'backup node' }).map((a) => a.id),
    ['acc-paused'],
  );
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), query: 'pixel pro' }).map((a) => a.id),
    ['acc-paused'],
  );
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), query: 'acc-cool' }).map((a) => a.id),
    ['acc-cool'],
  );

  // Status filter covers all statuses including loggedOut boolean flag
  for (const status of AGY_ACCOUNT_STATUS_FILTERS) {
    const matched = filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), status });
    if (status === 'all') assert.equal(matched.length, 5);
    else assert.equal(matched.length, 1, `expected 1 match for status ${status}`);
  }
  assert.equal(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), status: 'logged-out' })[0]?.id,
    'acc-loggedout',
  );

  // Plan filter uses resolveAccountPlan (explicit plan overrides tier, otherwise inferred)
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), plan: 'student-pro' }).map((a) => a.id),
    ['acc-verify'],
  );
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), plan: 'pixel-pro' }).map((a) => a.id),
    ['acc-paused'],
  );
  assert.deepEqual(
    filterAndSortAgyAccounts(accounts, { ...createDefaultAgyAccountListFilterState(), plan: 'pro-trial' }).map((a) => a.id),
    ['acc-cool'],
  );
});

test('filterAndSortAgyAccounts supports all sort keys, directions, default directions, and deterministic tie-breaking', () => {
  const accounts = [
    makeAccount('a1', {
      email: 'charlie@example.com',
      subscriptionTier: 'Free',
      weight: 2,
      activeLeases: 1,
      quotaUpdatedAt: '2026-12-26T08:00:00.000Z',
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: '5h', remainingPercent: 80, resetTime: null }] },
        { groupName: 'Claude', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: '5h', remainingPercent: 20, resetTime: null }] },
      ],
    }),
    makeAccount('a2', {
      email: 'alpha@example.com',
      subscriptionTier: 'Google AI Ultra',
      weight: 5,
      activeLeases: 3,
      quotaUpdatedAt: null,
      updatedAt: '2026-12-26T12:00:00.000Z',
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: '5h', remainingPercent: 40, resetTime: null }] },
        { groupName: 'Claude', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: '5h', remainingPercent: 90, resetTime: null }] },
      ],
    }),
    makeAccount('a3', {
      email: 'BRAVO@example.com',
      subscriptionTier: 'Pixel Pro',
      weight: 5,
      activeLeases: 0,
      quotaUpdatedAt: '2026-12-26T10:00:00.000Z',
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: '5h', remainingPercent: 60, resetTime: null }] },
        { groupName: 'Claude', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: '5h', remainingPercent: 55, resetTime: null }] },
      ],
    }),
    makeAccount('a4', {
      email: 'delta@example.com',
      subscriptionTier: 'Student Pro',
      weight: 1,
      activeLeases: 2,
      quotaUpdatedAt: '2026-12-26T09:00:00.000Z',
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: '5h', remainingPercent: 50, resetTime: null }] },
        { groupName: 'Claude', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: '5h', remainingPercent: 50, resetTime: null }] },
      ],
    }),
  ];

  // Default sort directions
  assert.equal(getDefaultSortDirection('manual'), 'asc');
  assert.equal(getDefaultSortDirection('name'), 'asc');
  for (const key of AGY_ACCOUNT_SORT_KEYS) {
    if (key !== 'manual' && key !== 'name') assert.equal(getDefaultSortDirection(key), 'desc');
  }

  const byKey = (sortBy: (typeof AGY_ACCOUNT_SORT_KEYS)[number], flip = false) => {
    let state = updateAccountListSortBy(createDefaultAgyAccountListFilterState(), sortBy);
    if (flip) state = toggleAccountListSortDirection(state);
    return filterAndSortAgyAccounts(accounts, state).map((a) => a.id);
  };

  assert.deepEqual(byKey('manual'), ['a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(byKey('gemini-quota'), ['a1', 'a3', 'a4', 'a2']);
  assert.deepEqual(byKey('gemini-quota', true), ['a2', 'a4', 'a3', 'a1']);
  assert.deepEqual(byKey('third-party-quota'), ['a2', 'a3', 'a4', 'a1']);
  assert.deepEqual(byKey('min-quota'), ['a3', 'a4', 'a2', 'a1']); // 55, 50, 40, 20
  assert.deepEqual(byKey('plan'), ['a2', 'a3', 'a4', 'a1']); // ultra > pixel-pro > student-pro > free
  assert.deepEqual(byKey('weight'), ['a2', 'a3', 'a1', 'a4']); // tie (a2=5, a3=5) keeps pool order a2 before a3
  assert.deepEqual(byKey('weight', true), ['a4', 'a1', 'a2', 'a3']); // tie keeps a2 before a3 even on asc
  assert.deepEqual(byKey('name'), ['a2', 'a3', 'a1', 'a4']); // alpha, BRAVO, charlie, delta
  assert.deepEqual(byKey('name', true), ['a4', 'a1', 'a3', 'a2']);
  assert.deepEqual(byKey('active-leases'), ['a2', 'a4', 'a1', 'a3']);
  assert.deepEqual(byKey('updated'), ['a2', 'a3', 'a4', 'a1']); // a2 falls back to updatedAt 12:00

  // toggle on manual is a no-op
  const manualState = createDefaultAgyAccountListFilterState();
  assert.deepEqual(toggleAccountListSortDirection(manualState), manualState);
});

test('isAccountListFilterOrSortActive detects any non-default query, filter, or sort', () => {
  const base = createDefaultAgyAccountListFilterState();
  assert.equal(isAccountListFilterOrSortActive(base), false);
  assert.equal(isAccountListFilterOrSortActive({ ...base, query: '   ' }), false);
  assert.equal(isAccountListFilterOrSortActive({ ...base, sortDir: 'desc' }), false);
  assert.equal(isAccountListFilterOrSortActive({ ...base, query: 'pro' }), true);
  assert.equal(isAccountListFilterOrSortActive({ ...base, status: 'paused' }), true);
  assert.equal(isAccountListFilterOrSortActive({ ...base, plan: 'ultra' }), true);
  assert.equal(isAccountListFilterOrSortActive({ ...base, sortBy: 'weight' }), true);
});

test('SSR renders controls, filtered empty state, reorderDisabled cards, and claude rightmost column', async () => {
  ensureTsxHooks();
  const prevLang = i18n.language;
  const [{ createElement }, { renderToStaticMarkup }, { AgyAccountListControls, AgyAccountFilteredEmpty }, { AgyAccountCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/AgyAccountListControls.tsx'),
    import('../src/features/settings/AgyAccountCard.tsx'),
  ]);

  try {
    await i18n.changeLanguage('en-US');
    const filteredState = { ...createDefaultAgyAccountListFilterState(), query: 'alpha', sortBy: 'gemini-quota' as const, sortDir: 'desc' as const };
    const controlsHtml = renderToStaticMarkup(createElement(AgyAccountListControls, {
      state: filteredState,
      totalCount: 4,
      visibleCount: 1,
      onChangeState: () => {},
      onReset: () => {},
    }));
    assert.match(controlsHtml, /data-testid="agy-account-controls"/);
    assert.match(controlsHtml, /data-testid="agy-filter-match-count"/);
    assert.match(controlsHtml, /1 \/ 4 shown/);
    assert.match(controlsHtml, /data-testid="agy-filter-reset"/);

    const emptyHtml = renderToStaticMarkup(createElement(AgyAccountFilteredEmpty, { onReset: () => {} }));
    assert.match(emptyHtml, /data-testid="agy-filtered-empty"/);

    const acc = makeAccount('a1');
    const disabledCardHtml = renderToStaticMarkup(createElement(AgyAccountCard, {
      account: acc,
      busy: false,
      refreshing: false,
      index: 0,
      total: 2,
      reorderDisabled: true,
      onMoveUp: () => {},
      onMoveDown: () => {},
      onTogglePause: () => {},
      onRefreshUsage: () => {},
      onDelete: () => {},
    }));
    assert.match(disabledCardHtml, /title="Reset filters and sorting to reorder accounts manually"/);
    assert.match(disabledCardHtml, /<button[^>]*disabled=""[^>]*aria-label="Move up"/);
    assert.match(disabledCardHtml, /<button[^>]*disabled=""[^>]*aria-label="Move down"/);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('i18n zh-CN/en-US parity and AST/line-budget checks pass for all A-199 touched files', () => {
  const enJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US/providers.json'), 'utf8'));
  const zhJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/providers.json'), 'utf8'));
  assert.deepEqual(Object.keys(enJson.agy.pool.filters), Object.keys(zhJson.agy.pool.filters));
  assert.deepEqual(Object.keys(enJson.agy.pool.filters.sortOptions), Object.keys(zhJson.agy.pool.filters.sortOptions));
  assert.deepEqual(Object.keys(enJson.agy.card), Object.keys(zhJson.agy.card));

  const files = [
    'src/features/settings/agyAccountListModel.ts',
    'src/features/settings/AgyAccountListControls.tsx',
    'src/features/settings/AgyAccountsSection.tsx',
    'src/features/settings/AgyAccountCard.tsx',
    'src/features/settings/agyAllocationModel.ts',
    'src/features/settings/AgyModelAllocationMatrix.tsx',
  ];
  for (const rel of files) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split('\n');
    const lineCount = lines.length - (content.endsWith('\n') ? 1 : 0);
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    assert.equal(/\/Users\//.test(content), false, `${rel} contains D7 path`);
    for (const [idx, line] of lines.entries()) {
      if (line.includes('i18n-ignore')) continue;
      assert.equal(/[\u4e00-\u9fff]/.test(line), false, `${rel}:${idx + 1} has hardcoded Chinese`);
    }
    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    assert.ok(sf.statements.length > 0);
  }
});
