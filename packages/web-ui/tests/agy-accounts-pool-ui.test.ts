/**
 * Purpose: Unit, HTTP contract, store, and AST complexity/line-budget tests for Track T28 Antigravity multi-account pool Web UI.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or backend daemon dependencies.
 * Exports/Usage: Executed via `node --test tests/agy-accounts-pool-ui.test.ts`.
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
import { parseAntigravityBatchImportTokens } from '../src/features/settings/tokenAutocomplete.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type {
  AntigravityAccountSummary,
  AntigravityAccountsSnapshot,
  EnginesStatusSnapshot,
  ModelsCatalogSnapshot,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

function makeAccount(id: string, overrides: Partial<AntigravityAccountSummary> = {}): AntigravityAccountSummary {
  return {
    id,
    label: overrides.label ?? `Account ${id}`,
    email: overrides.email ?? `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: overrides.subscriptionTier ?? 'PRO',
    paused: overrides.paused ?? false,
    weight: overrides.weight ?? 1,
    concurrencyLimit: overrides.concurrencyLimit !== undefined ? overrides.concurrencyLimit : null,
    activeLeases: overrides.activeLeases ?? 0,
    status: overrides.status ?? 'ready',
    verificationRequired: overrides.verificationRequired ?? false,
    verificationUrl: overrides.verificationUrl ?? null,
    quotaGroups: overrides.quotaGroups ?? [
      {
        groupName: 'Gemini',
        buckets: [{ id: 'g-5h', label: 'Gemini', window: '5h', remainingPercent: 85, resetTime: '2026-12-07T18:00:00.000Z' }],
      },
    ],
    quotaUpdatedAt: '2026-12-07T15:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: overrides.isDefault ?? id === 'acc-1',
    createdAt: '2026-12-07T14:00:00.000Z',
    updatedAt: '2026-12-07T15:00:00.000Z',
  };
}

function makeSnapshot(accounts: AntigravityAccountSummary[], strategy: AntigravityAccountsSnapshot['strategy'] = 'least-busy'): AntigravityAccountsSnapshot {
  return {
    strategy,
    defaultAccountId: accounts.find((a) => a.isDefault)?.id ?? accounts[0]?.id ?? null,
    accounts,
    browserLogin: { running: false, startedAt: null, stage: null, lastError: null },
  };
}

const SAMPLE_ENGINES: EnginesStatusSnapshot = {
  agy: {
    engine: 'agy', binaryPath: '/usr/local/bin/agy', customPath: null, isCustomPath: false,
    installed: true, version: '1.2.3', loggedIn: true, authSource: 'imported-token',
    email: 'acc-1@example.com', subscriptionTier: 'PRO', quotaGroups: [], checkedAt: '2026-12-07T15:00:00.000Z',
  },
  claude: {
    engine: 'claude-code', binaryPath: '/usr/local/bin/claude', customPath: null, isCustomPath: false,
    installed: true, version: '2.1.0', loggedIn: true, authSource: 'default',
    email: null, subscriptionTier: null, quotaGroups: [], checkedAt: '2026-12-07T15:00:00.000Z',
  },
};

const SAMPLE_CATALOG: ModelsCatalogSnapshot = {
  models: [],
  agyModes: [],
  fetchedAt: '2026-12-07T15:00:00.000Z',
  fromCache: false,
};

test('parseAntigravityBatchImportTokens handles empty, single JSON, multi-line bare tokens, and JSON arrays without leaking raw tokens', () => {
  assert.deepEqual(parseAntigravityBatchImportTokens('   '), { validCount: 0, items: [] });

  const secretA = '1//0gSecretTokenAlphaValue123456';
  const secretB = '1//0gSecretTokenBetaValue654321';
  const multiLine = parseAntigravityBatchImportTokens(`\n  "${secretA}" \n\n  ${secretB} \n invalid short \n`);
  assert.equal(multiLine.validCount, 2);
  assert.equal(multiLine.items.length, 3);
  assert.equal(multiLine.items[0]?.ok, true);
  assert.equal(multiLine.items[2]?.ok, false);
  assert.equal(JSON.stringify(multiLine).includes(secretA), false);
  assert.equal(JSON.stringify(multiLine).includes(secretB), false);

  const jsonArray = parseAntigravityBatchImportTokens(
    JSON.stringify([
      { email: 'alice@example.com', token: { refresh_token: secretA } },
      secretB,
      { email: 'bad@example.com' },
    ]),
  );
  assert.equal(jsonArray.validCount, 2);
  assert.equal(jsonArray.items.length, 3);
  assert.equal(jsonArray.items[0]?.email, 'alice@example.com');
  assert.equal(jsonArray.items[2]?.ok, false);
  assert.equal(JSON.stringify(jsonArray).includes(secretA), false);
  assert.equal(JSON.stringify(jsonArray).includes(secretB), false);

  const singleObj = parseAntigravityBatchImportTokens(JSON.stringify({ email: 'solo@example.com', refresh_token: secretA }));
  assert.equal(singleObj.validCount, 1);
  assert.equal(singleObj.items[0]?.email, 'solo@example.com');
  assert.equal(JSON.stringify(singleObj).includes(secretA), false);
});

test('agyAccountsClient and daemonStoreAgyPool cover all 9 endpoints, snapshot hydration, login errors, and zero raw token leaks', async () => {
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  let accounts = [makeAccount('acc-1')];
  let strategy: AntigravityAccountsSnapshot['strategy'] = 'least-busy';
  let loginFailNext = false;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, ...(parsedBody ? { body: parsedBody } : {}) });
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
        res.end(JSON.stringify({ ok: true, data: makeSnapshot(accounts, strategy) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/accounts/import-token') {
        const added = makeAccount('acc-2', { label: String(parsedBody?.label ?? 'Imported') });
        accounts = [accounts[0]!, added];
        res.end(JSON.stringify({
          ok: true,
          data: {
            importedCount: 1, createdCount: 1, updatedCount: 0, failedCount: 0,
            results: [{ ok: true, account: added, action: 'created', email: added.email }],
            snapshot: makeSnapshot(accounts, strategy),
          },
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/accounts/import-local') {
        const added = makeAccount('acc-3');
        accounts = [...accounts, added];
        res.end(JSON.stringify({
          ok: true,
          data: {
            importedCount: 1, createdCount: 1, updatedCount: 0, failedCount: 0,
            results: [{ ok: true, account: added, action: 'created', email: added.email, source: 'cc-switch' }],
            snapshot: makeSnapshot(accounts, strategy),
          },
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/accounts/login') {
        if (loginFailNext) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: { code: 'LOGIN_FAILED', message: 'Keyring guard aborted' } }));
          return;
        }
        const added = makeAccount('acc-4');
        accounts = [...accounts, added];
        res.end(JSON.stringify({ ok: true, data: { account: added, action: 'created', snapshot: makeSnapshot(accounts, strategy) } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/accounts/login/cancel') {
        res.end(JSON.stringify({ ok: true, data: { cancelled: true, snapshot: makeSnapshot(accounts, strategy) } }));
        return;
      }
      if (req.method === 'PATCH' && url.pathname === '/api/engines/antigravity/pool') {
        strategy = parsedBody?.strategy as AntigravityAccountsSnapshot['strategy'];
        res.end(JSON.stringify({ ok: true, data: makeSnapshot(accounts, strategy) }));
        return;
      }
      if (req.method === 'PATCH' && url.pathname.startsWith('/api/engines/antigravity/accounts/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        accounts = accounts.map((a) => (a.id === id ? { ...a, paused: Boolean(parsedBody?.paused), status: parsedBody?.paused ? 'paused' : 'ready' } : a));
        const updated = accounts.find((a) => a.id === id)!;
        res.end(JSON.stringify({ ok: true, data: { account: updated, snapshot: makeSnapshot(accounts, strategy) } }));
        return;
      }
      if (req.method === 'POST' && url.pathname.endsWith('/refresh-usage')) {
        const parts = url.pathname.split('/');
        const id = decodeURIComponent(parts[parts.length - 2] ?? '');
        const target = accounts.find((a) => a.id === id)!;
        res.end(JSON.stringify({ ok: true, data: { account: target, snapshot: makeSnapshot(accounts, strategy) } }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/engines/antigravity/accounts/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        accounts = accounts.filter((a) => a.id !== id);
        res.end(JSON.stringify({ ok: true, data: { deletedId: id, snapshot: makeSnapshot(accounts, strategy) } }));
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

    const initial = await store.loadAntigravityAccounts!();
    assert.equal(initial.accounts.length, 1);
    assert.equal(initial.accounts[0]?.concurrencyLimit, null);
    assert.equal(store.getState().agyAccounts.length, 1);

    const rawSecret = '1//0gNeverStoreRawTokenInState99999';
    await store.importAntigravityTokens!(rawSecret, 'Work');
    assert.equal(store.getState().agyAccounts.length, 2);
    assert.equal(JSON.stringify(store.getState()).includes(rawSecret), false);
    const importTokenReq = requests.find((r) => r.method === 'POST' && r.path === '/api/engines/antigravity/accounts/import-token');
    assert.deepEqual(importTokenReq?.body, { rawInput: rawSecret, label: 'Work' });

    await store.importLocalAntigravityAccounts!();
    assert.equal(store.getState().agyAccounts.length, 3);

    await store.loginAntigravityAccountBrowser!('Browser');
    assert.equal(store.getState().agyAccounts.length, 4);
    assert.equal(store.getState().agyBrowserLoginRunning, false);

    loginFailNext = true;
    await assert.rejects(() => store.loginAntigravityAccountBrowser!('Fail'), /Keyring guard aborted/);
    assert.equal(store.getState().agyBrowserLoginRunning, false);
    assert.equal(store.getState().agyBrowserLoginError, 'Keyring guard aborted');

    await store.cancelAntigravityBrowserLogin!();
    await store.updateAntigravityAccount!('acc-2', { paused: true });
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'acc-2')?.paused, true);

    await store.updateAntigravityPoolStrategy!('round-robin');
    assert.equal(store.getState().agyPoolStrategy, 'round-robin');

    await store.refreshAntigravityAccountUsage!('acc-1');
    await store.deleteAntigravityAccount!('acc-4');
    assert.equal(store.getState().agyAccounts.some((a) => a.id === 'acc-4'), false);

    const routeLog = requests.map((r) => `${r.method} ${r.path}`);
    assert.ok(routeLog.includes('GET /api/engines/antigravity/accounts'));
    assert.ok(routeLog.includes('POST /api/engines/antigravity/accounts/import-token'));
    assert.ok(routeLog.includes('POST /api/engines/antigravity/accounts/import-local'));
    assert.ok(routeLog.includes('POST /api/engines/antigravity/accounts/login'));
    assert.ok(routeLog.includes('POST /api/engines/antigravity/accounts/login/cancel'));
    assert.ok(routeLog.includes('PATCH /api/engines/antigravity/accounts/acc-2'));
    assert.ok(routeLog.includes('PATCH /api/engines/antigravity/pool'));
    assert.ok(routeLog.includes('POST /api/engines/antigravity/accounts/acc-1/refresh-usage'));
    assert.ok(routeLog.includes('DELETE /api/engines/antigravity/accounts/acc-4'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('loadAntigravityAccounts gracefully degrades on legacy mock clients without pool methods', async () => {
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:1',
    createClient: () => ({} as ReturnType<typeof createDaemonClient>),
    createEventSource: (u) => new NoopEventSource(u),
  });
  const snap = await store.loadAntigravityAccounts!();
  assert.deepEqual(snap.accounts, []);
  assert.equal(snap.strategy, 'least-busy');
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
      ts.isIfStatement(child) ||
      ts.isForStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child) ||
      ts.isCaseClause(child) ||
      ts.isCatchClause(child) ||
      ts.isConditionalExpression(child)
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

const TOUCHED_EDITED_FN_NAMES = new Set([
  'buildAgyAccountsClientMethods',
  'buildPhase6Methods',
  'buildInitialConfigSlice',
  'buildAntigravityStoreActions',
  'updateAntigravityModelsAction',
  'readOptionalEmail',
  'toBatchObjectItem',
  'toBatchUnknownItem',
  'parseBatchJsonArray',
  'parseBatchSingleOrLines',
  'parseAntigravityBatchImportTokens',
  'AntigravityDetailHeader',
  'AntigravityDetailPane',
  'hydrateAllProvidersInitial',
  'useProvidersSplitController',
  'EnginesSettingsSection',
  'resolveAntigravityRailMeta',
  'AntigravityRailRow',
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


test('AgyAccountCard & agyAccounts.css expose reorder/setDefault controls and prevent narrow-card vertical email crush', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  const css = fs.readFileSync(path.join(srcDir, 'features/settings/agyAccounts.css'), 'utf8');
  assert.match(css, /\.mbot-agy-card__head\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.mbot-agy-card__identity\s*\{[^}]*flex:\s*1 1 220px/s);
  assert.match(css, /\.mbot-agy-card__email\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(css, /\.mbot-agy-card__actions\s*\{[^}]*flex-wrap:\s*wrap/s);
  const cardSrc = fs.readFileSync(path.join(srcDir, 'features/settings/AgyAccountCard.tsx'), 'utf8');
  const providersZh = fs.readFileSync(path.join(srcDir, 'i18n/locales/zh-CN/providers.json'), 'utf8');
  assert.match(cardSrc, /agy\.card\.moveUp/);
  assert.match(cardSrc, /agy\.card\.moveDown/);
  assert.match(cardSrc, /agy\.card\.setDefault/);
  assert.match(providersZh, /上移优先级/);
  assert.match(providersZh, /下移优先级/);
  assert.match(providersZh, /设为默认/);
  const clientSrc = fs.readFileSync(path.join(srcDir, 'api/agyAccountsClient.ts'), 'utf8');
  assert.match(clientSrc, /\/api\/engines\/antigravity\/accounts\/order/);
});
test('all Track T28 created/modified web-ui source files satisfy <= 500L, and new/touched functions satisfy <= 50L and CC <= 10', () => {
  const newFiles = new Set([
    'src/api/agyAccountsClient.ts',
    'src/store/daemonStoreAgyPool.ts',
    'src/features/settings/AgyAccountCard.tsx',
    'src/features/settings/AgyAccountsSection.tsx',
  ]);
  const filesToAudit = [
    'src/types/engines.ts',
    'src/api/agyAccountsClient.ts',
    'src/api/daemonClientPhase6.ts',
    'src/store/daemonState.ts',
    'src/store/daemonStoreAgyPool.ts',
    'src/store/daemonStoreAntigravity.ts',
    'src/features/settings/tokenAutocomplete.ts',
    'src/features/settings/AgyAccountCard.tsx',
    'src/features/settings/AgyAccountsSection.tsx',
    'src/features/settings/AntigravityDetailPane.tsx',
    'src/features/settings/EnginesSettingsSection.tsx',
    'src/features/settings/ProviderRailSidebar.tsx',
  ];

  const violations: string[] = [];
  for (const rel of filesToAudit) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    if (lineCount > 500) violations.push(`${rel}: ${lineCount} lines (> 500)`);

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const isNewFile = newFiles.has(rel);
    const checkNode = (node: ts.Node): void => {
      if (isFunctionLikeNode(node)) {
        const fnName = readFunctionName(node);
        if (isNewFile || (fnName && TOUCHED_EDITED_FN_NAMES.has(fnName))) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const fnLen = end - start + 1;
          if (fnLen > 50) violations.push(`${rel}:${start} (${fnName ?? 'anon'}) length ${fnLen} (> 50)`);
          const cc = computeCyclomaticComplexity(node);
          if (cc > 10) violations.push(`${rel}:${start} (${fnName ?? 'anon'}) cyclomatic complexity ${cc} (> 10)`);
        }
      }
      ts.forEachChild(node, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }
  assert.deepEqual(violations, []);
});
