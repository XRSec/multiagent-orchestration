/**
 * Purpose: Unit, SSR, CSS, i18n bilingual, and AST budget tests for Track T190 Lane B Antigravity pool mobile UI & effective quota-aware shares.
 * Context: Verifies mobile 220px gap fix, QuotaBar/AgyAccountCard localization & no-wrap layout, fold-bar & toolbar narrow layout, and effective 100% shares.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t190-agy-pool-ui-and-shares.test.ts`.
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
  buildAllocationDrafts,
  computeBucketColumnShares,
  resolveAccountPoolRemaining,
  resolveDraftBucketQuotaState,
  resolveQuotaWeightFactor,
} from '../src/features/settings/agyAllocationModel.ts';
import { i18n } from '../src/i18n/index.ts';
import type { AntigravityAccountSummary } from '../src/types/index.ts';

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
    subscriptionTier: overrides.subscriptionTier ?? 'Google AI Ultra',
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
    quotaUpdatedAt: '2026-12-18T00:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: overrides.isDefault ?? id === 'acc-1',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };
}

test('CSS fixes 220px mobile identity gap, keeps no-wrap quota tokens, and arranges mobile toolbar & strategy grid', () => {
  const accountsCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/agyAccounts.css'), 'utf8');
  const allocCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/agyAllocation.css'), 'utf8');

  assert.match(accountsCss, /\.mbot-agy-card__identity\s*\{[^}]*flex:\s*1 1 220px/s);
  const mobileBlock = accountsCss.split('@media (max-width: 640px)')[1] ?? '';
  assert.match(mobileBlock, /\.mbot-agy-card__identity\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*100%/s);
  assert.match(mobileBlock, /\.mbot-agy-pool__actions-secondary\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(mobileBlock, /\.mbot-agy-pool__strategy\s+\.mbot-segmented\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);

  assert.match(accountsCss, /\.mbot-agy-card__quota-pct\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(accountsCss, /\.mbot-agy-card__quota-reset\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(allocCss, /\.mbot-agy-alloc__plan-pill\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(allocCss, /\.mbot-agy-alloc__toggle-label\s*\{[^}]*white-space:\s*nowrap/s);
  assert.equal(/backdrop-filter/i.test(accountsCss) || /backdrop-filter/i.test(allocCss), false);
});

test('QuotaBar and AgyAccountCard localize verbose labels without duplicate window badges and keep critical 2% bar visible', async () => {
  ensureTsxHooks();
  const prevLang = i18n.language;
  const [{ createElement }, { renderToStaticMarkup }, quotaMod, { AgyAccountCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/QuotaBar.tsx'),
    import('../src/features/settings/AgyAccountCard.tsx'),
  ]);

  try {
    await i18n.changeLanguage('zh-CN');
    assert.deepEqual(quotaMod.localizeQuotaBucketLabel('Weekly Limit Remaining', 'weekly'), { text: '周度额度', windowCovered: true });
    assert.deepEqual(quotaMod.localizeQuotaBucketLabel('5-Hour Limit Remaining', '5h'), { text: '5h 额度', windowCovered: true });

    const critBarHtml = renderToStaticMarkup(createElement(quotaMod.QuotaBar, { usedPercent: 98, showRemaining: true }));
    assert.match(critBarHtml, /data-severity="crit"/);
    assert.match(critBarHtml, /width:2%;min-width:12px/);

    const account = makeAccount('acc-crit', {
      quotaGroups: [
        {
          groupName: 'Gemini',
          pool: 'gemini',
          buckets: [
            { id: 'g-5h', label: '5-Hour', window: '5h', remainingPercent: 100, resetTime: null },
            { id: 'g-w', label: 'Weekly Limit Remaining', window: 'weekly', remainingPercent: 2, resetTime: null },
          ],
        },
      ],
    });
    const zhCard = renderToStaticMarkup(createElement(AgyAccountCard, {
      account, busy: false, refreshing: false, onTogglePause: () => {}, onRefreshUsage: () => {}, onDelete: () => {},
    }));
    assert.match(zhCard, /Gemini · 5h 额度/);
    assert.match(zhCard, /Gemini · 周度额度/);
    assert.doesNotMatch(zhCard, /Weekly Limit Remaining/);
    assert.doesNotMatch(zhCard, /周度窗口/);
    assert.match(zhCard, /class="mbot-agy-card__quota-pct mbot-agy-card__quota-pct--crit">剩余 2%<\/strong>/);
    assert.match(zhCard, /class="mbot-agy-card__quota-reset">重置时间未知<\/span>/);
    assert.match(zhCard, /mbot-agy-card__action-group/);

    await i18n.changeLanguage('en-US');
    assert.deepEqual(quotaMod.localizeQuotaBucketLabel('Weekly Limit Remaining', 'weekly'), { text: 'Weekly quota', windowCovered: true });
    const enCard = renderToStaticMarkup(createElement(AgyAccountCard, {
      account, busy: false, refreshing: false, onTogglePause: () => {}, onRefreshUsage: () => {}, onDelete: () => {},
    }));
    assert.match(enCard, /Gemini · Weekly quota/);
    assert.match(enCard, /2% left/);
    assert.doesNotMatch(enCard, /Weekly Limit Remaining/);
    assert.doesNotMatch(enCard, /Weekly Window/);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('AgyAccountsSection toolbar & AgyModelAllocationMatrix fold bar render structured mobile wrappers', async () => {
  ensureTsxHooks();
  const prevLang = i18n.language;
  const [{ createElement }, { renderToStaticMarkup }, { AgyAccountsSection }, { AgyModelAllocationMatrix }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/AgyAccountsSection.tsx'),
    import('../src/features/settings/AgyModelAllocationMatrix.tsx'),
  ]);

  try {
    await i18n.changeLanguage('zh-CN');
    const sectionHtml = renderToStaticMarkup(createElement(AgyAccountsSection));
    assert.match(sectionHtml, /mbot-agy-pool__actions-primary/);
    assert.match(sectionHtml, /mbot-agy-pool__actions-secondary/);

    const matrixHtml = renderToStaticMarkup(createElement(AgyModelAllocationMatrix, {
      accounts: [makeAccount('a', { plan: 'ultra' }), makeAccount('b', { plan: 'pro' })],
      strategy: 'model-weighted',
      busy: false,
      onSave: async () => true,
    }));
    assert.match(matrixHtml, /mbot-agy-alloc__toggle-title-row/);
    assert.match(matrixHtml, /class="mbot-agy-alloc__plan-pill">Ultra × 1<\/span>/);
    assert.match(matrixHtml, /class="mbot-agy-alloc__plan-pill">Pro × 1<\/span>/);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('effective allocation shares exclude non-ready/exhausted accounts, derate low quota, and normalize active pool to 100%', () => {
  assert.equal(resolveQuotaWeightFactor(-5), 0);
  assert.equal(resolveQuotaWeightFactor(0), 0);
  assert.equal(resolveQuotaWeightFactor(1), 0.1);
  assert.equal(resolveQuotaWeightFactor(5), 0.1);
  assert.equal(resolveQuotaWeightFactor(6), 0.4);
  assert.equal(resolveQuotaWeightFactor(15), 0.4);
  assert.equal(resolveQuotaWeightFactor(16), 1.0);

  const accounts: AntigravityAccountSummary[] = [
    makeAccount('ready-high', {
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: 'weekly', remainingPercent: 80, resetTime: null }] },
        { groupName: 'Claude & GPT', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: 'weekly', remainingPercent: 60, resetTime: null }] },
      ],
    }),
    makeAccount('ready-warn', {
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
      quotaGroups: [
        { groupName: 'Gemini', pool: 'gemini', buckets: [{ id: 'g', label: 'Gemini', window: 'weekly', remainingPercent: 12, resetTime: null }] },
        { groupName: 'Claude & GPT', pool: '3p', buckets: [{ id: 'c', label: 'Claude', window: 'weekly', remainingPercent: 0, resetTime: null }] },
      ],
    }),
    makeAccount('cooldown-acc', {
      status: 'cooldown',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
    }),
    makeAccount('loggedout-acc', {
      status: 'logged-out',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
    }),
    makeAccount('verify-acc', {
      status: 'verification-required',
      plan: 'ultra',
      modelWeights: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
    }),
  ];

  assert.equal(resolveAccountPoolRemaining(accounts[1]!.quotaGroups, 'gemini'), 12);
  assert.equal(resolveAccountPoolRemaining(accounts[1]!.quotaGroups, '3p'), 0);

  const drafts = buildAllocationDrafts(accounts);
  assert.equal(resolveDraftBucketQuotaState(drafts[1]!, 'neon').kind, 'warn-low');
  assert.equal(resolveDraftBucketQuotaState(drafts[1]!, 'claude').kind, 'exhausted');
  assert.equal(resolveDraftBucketQuotaState(drafts[2]!, 'neon').kind, 'inactive-status');

  const neonShares = computeBucketColumnShares(drafts, 'neon');
  assert.deepEqual(neonShares, {
    'ready-high': 71, // 100 / 140
    'ready-warn': 29, // 40 / 140
    'cooldown-acc': 0,
    'loggedout-acc': 0,
    'verify-acc': 0,
  });
  assert.equal(Object.values(neonShares).reduce((s, n) => s + n, 0), 100);

  const claudeShares = computeBucketColumnShares(drafts, 'claude');
  assert.deepEqual(claudeShares, {
    'ready-high': 100,
    'ready-warn': 0,
    'cooldown-acc': 0,
    'loggedout-acc': 0,
    'verify-acc': 0,
  });

  const allBlocked = computeBucketColumnShares(drafts.slice(2), 'neon');
  assert.deepEqual(allBlocked, { 'cooldown-acc': 0, 'loggedout-acc': 0, 'verify-acc': 0 });
});

test('all Track T190 Lane B modified files satisfy <= 500L, <= 50L/fn, CC <= 10, and D7 hygiene', () => {
  const files = [
    'src/features/settings/agyAccounts.css',
    'src/features/settings/agyAllocation.css',
    'src/features/settings/QuotaBar.tsx',
    'src/features/settings/AgyAccountCard.tsx',
    'src/features/settings/AgyAccountsSection.tsx',
    'src/features/settings/AgyModelAllocationMatrix.tsx',
    'src/features/settings/agyAllocationModel.ts',
  ];
  const isFn = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const fnName = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    if (ts.isPropertyAssignment(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    return null;
  };
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (c: ts.Node): void => {
      if (c !== fnNode && isFn(c)) return;
      if (ts.isIfStatement(c) || ts.isForStatement(c) || ts.isForInStatement(c) || ts.isForOfStatement(c)
        || ts.isWhileStatement(c) || ts.isDoStatement(c) || ts.isCaseClause(c) || ts.isCatchClause(c) || ts.isConditionalExpression(c)) cc += 1;
      else if (ts.isBinaryExpression(c) && (c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || c.operatorToken.kind === ts.SyntaxKind.BarBarToken || c.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) cc += 1;
      ts.forEachChild(c, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };

  const violations: string[] = [];
  for (const rel of files) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    const maxLines = rel === 'src/features/settings/AgyAccountsSection.tsx' ? 450 : 500;
    if (lines > maxLines) violations.push(`${rel}: ${lines} lines (> ${maxLines})`);
    if (/\/Users\//.test(content)) violations.push(`${rel}: contains D7 path`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const check = (node: ts.Node): void => {
      if (isFn(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const len = end - start + 1;
        if (len > 50) violations.push(`${rel}:${start} (${fnName(node) ?? 'anon'}) len ${len}`);
        const cc = countCc(node);
        if (cc > 10) violations.push(`${rel}:${start} (${fnName(node) ?? 'anon'}) cc ${cc}`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
  assert.deepEqual(violations, []);
});
