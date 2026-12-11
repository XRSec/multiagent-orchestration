/**
 * Purpose: Comprehensive unit, SSR render, HTTP/store integration, CSS token, and AST budget tests for Antigravity CLI 1.5.28 Web UI alignment.
 * Context: Covers headless --no-browser login, per-account logout, null/zero-reset/multi-pool quota rendering, chat re-auth CTA, and model fallback notice.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/agy-1528-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:net, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { formatEngineQuotaSummary } from '../src/features/model-selector/modelSelectorModel.ts';
import {
  consumeProviderNavSelection,
  requestAntigravityProviderNavigation,
  resetProviderNavTarget,
} from '../src/features/settings/providerNavTarget.ts';
import {
  computeTightestAccountQuotaPercent,
  formatAgyAccountPoolStatus,
} from '../src/features/settings/smartRouteTopologyModel.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  createDefaultEnginesStatus,
  type AntigravityAccountSummary,
  type AntigravityAccountsSnapshot,
  type AntigravityHeadlessLoginStatus,
  type ChatMessageRecord,
} from '../src/types/index.ts';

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
    paused: overrides.paused ?? false,
    weight: overrides.weight ?? 1,
    concurrencyLimit: null,
    activeLeases: 0,
    status: overrides.status ?? 'ready',
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: overrides.quotaGroups ?? [],
    quotaUpdatedAt: '2026-12-10T10:00:00.000Z',
    cooldownUntil: null,
    lastError: null,
    isDefault: id === 'acc-1',
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(
  accounts: AntigravityAccountSummary[],
  headlessLogin?: AntigravityHeadlessLoginStatus,
): AntigravityAccountsSnapshot {
  return {
    strategy: 'least-busy',
    defaultAccountId: accounts.find((a) => a.isDefault)?.id ?? accounts[0]?.id ?? null,
    accounts,
    browserLogin: { running: false, startedAt: null, stage: null, lastError: null },
    ...(headlessLogin ? { headlessLogin } : {}),
  };
}

test('agyAccountsClient and daemonStoreAgyPool handle headless login lifecycle and account logout', async () => {
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  let accounts = [makeAccount('acc-1')];
  let headless: AntigravityHeadlessLoginStatus = {
    running: false, sessionId: null, authUrl: null, startedAt: null, stage: null, lastError: null,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      requests.push({ method: req.method ?? 'GET', path: pathname, ...(body ? { body } : {}) });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && pathname === '/api/engines/antigravity/accounts/login/headless/start') {
        headless = {
          running: true, sessionId: 'hl-sess-1',
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
          startedAt: '2026-12-10T12:00:00.000Z', stage: 'awaiting-code', lastError: null,
        };
        res.end(JSON.stringify({
          ok: true,
          data: { sessionId: 'hl-sess-1', authUrl: headless.authUrl, status: headless, snapshot: makeSnapshot(accounts, headless) },
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/engines/antigravity/accounts/login/headless/complete') {
        const added = makeAccount('acc-hl', { label: 'Headless' });
        accounts = [...accounts, added];
        headless = { running: false, sessionId: null, authUrl: null, startedAt: null, stage: null, lastError: null };
        res.end(JSON.stringify({ ok: true, data: { account: added, action: 'created', snapshot: makeSnapshot(accounts, headless) } }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/engines/antigravity/accounts/login/headless/cancel') {
        headless = { running: false, sessionId: null, authUrl: null, startedAt: null, stage: null, lastError: null };
        res.end(JSON.stringify({ ok: true, data: { cancelled: true, snapshot: makeSnapshot(accounts, headless) } }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/engines/antigravity/accounts/acc-1/logout') {
        accounts = accounts.map((a) => (a.id === 'acc-1' ? { ...a, status: 'logged-out', loggedOut: true } : a));
        res.end(JSON.stringify({
          ok: true,
          data: { accountId: 'acc-1', loggedOut: true, retiredSessions: 2, snapshot: makeSnapshot(accounts, headless) },
        }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/engines/status') {
        res.end(JSON.stringify({ ok: true, data: createDefaultEnginesStatus() }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/models/catalog') {
        res.end(JSON.stringify({ ok: true, data: { models: [], agyModes: [], fetchedAt: '', fromCache: true } }));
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

    const started = await store.startAntigravityHeadlessLogin!({ label: 'SSH Box' });
    assert.equal(started.sessionId, 'hl-sess-1');
    assert.equal(store.getState().agyHeadlessLogin?.running, true);
    assert.equal(store.getState().agyHeadlessLogin?.stage, 'awaiting-code');

    const completed = await store.completeAntigravityHeadlessLogin!({ sessionId: 'hl-sess-1', code: '4/0AcvD' });
    assert.equal(completed.action, 'created');
    assert.equal(store.getState().agyAccounts.some((a) => a.id === 'acc-hl'), true);
    assert.equal(store.getState().agyHeadlessLogin?.running, false);

    await store.startAntigravityHeadlessLogin!();
    const cancelled = await store.cancelAntigravityHeadlessLogin!();
    assert.equal(cancelled.cancelled, true);
    assert.equal(store.getState().agyHeadlessLogin?.running, false);

    const loggedOut = await store.logoutAntigravityAccount!('acc-1');
    assert.equal(loggedOut.loggedOut, true);
    assert.equal(loggedOut.retiredSessions, 2);
    assert.equal(store.getState().agyAccounts.find((a) => a.id === 'acc-1')?.status, 'logged-out');

    const routes = requests.map((r) => `${r.method} ${r.path}`);
    assert.ok(routes.includes('POST /api/engines/antigravity/accounts/login/headless/start'));
    assert.ok(routes.includes('POST /api/engines/antigravity/accounts/login/headless/complete'));
    assert.ok(routes.includes('POST /api/engines/antigravity/accounts/login/headless/cancel'));
    assert.ok(routes.includes('POST /api/engines/antigravity/accounts/acc-1/logout'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AgyHeadlessLoginBox, AgyAccountsSection, and AgyAccountCard render headless OAuth flow and logged-out state', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { AgyHeadlessLoginBox }, { AgyAccountsSection }, { AgyAccountCard }] =
    await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/AgyHeadlessLoginBox.tsx'),
      import('../src/features/settings/AgyAccountsSection.tsx'),
      import('../src/features/settings/AgyAccountCard.tsx'),
    ]);

  const startHtml = renderToStaticMarkup(createElement(AgyHeadlessLoginBox, {
    open: true, status: null, busy: false, onClose: () => {}, onSuccess: () => {}, onError: () => {},
  }));
  assert.match(startHtml, /无头授权码登录/);
  assert.match(startHtml, /生成授权链接/);

  const awaitingHtml = renderToStaticMarkup(createElement(AgyHeadlessLoginBox, {
    open: true,
    status: {
      running: true, sessionId: 'hl-2',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?scope=openid',
      startedAt: '2026-12-10T12:00:00.000Z', stage: 'awaiting-code', lastError: null,
    },
    busy: false, onClose: () => {}, onSuccess: () => {}, onError: () => {},
  }));
  assert.match(awaitingHtml, /等待授权码/);
  assert.match(awaitingHtml, /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
  assert.match(awaitingHtml, /复制链接/);
  assert.match(awaitingHtml, /打开授权页/);
  assert.match(awaitingHtml, /提交授权码/);
  assert.match(awaitingHtml, /取消登录/);

  const sectionHtml = renderToStaticMarkup(createElement(AgyAccountsSection));
  assert.match(sectionHtml, /浏览器登录添加/);
  assert.match(sectionHtml, /无头授权码登录/);

  const readyHtml = renderToStaticMarkup(createElement(AgyAccountCard, {
    account: makeAccount('acc-ready', { status: 'ready' }),
    busy: false, refreshing: false,
    onTogglePause: () => {}, onRefreshUsage: () => {}, onLogout: () => {}, onDelete: () => {},
  }));
  assert.match(readyHtml, /就绪/);
  assert.match(readyHtml, /登出/);
  assert.doesNotMatch(readyHtml, /agy-logged-out-banner/);

  const loggedOutHtml = renderToStaticMarkup(createElement(AgyAccountCard, {
    account: makeAccount('acc-out', { status: 'logged-out', loggedOut: true }),
    busy: false, refreshing: false,
    onTogglePause: () => {}, onRefreshUsage: () => {}, onLogout: () => {}, onDelete: () => {},
  }));
  assert.match(loggedOutHtml, /已登出/);
  assert.match(loggedOutHtml, /账号已安全登出，需重新登录后才可恢复调度/);
  assert.doesNotMatch(loggedOutHtml, />登出<\/span>/);
});

test('Quota helpers and components preserve remainingPercent: null, zero resetTime, and Gemini-first multi-pool separation', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, quotaMod, { AgyAccountCard }, { QuotaProgressSection }] =
    await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/QuotaBar.tsx'),
      import('../src/features/settings/AgyAccountCard.tsx'),
      import('../src/features/settings/EngineDetailShared.tsx'),
    ]);

  assert.equal(quotaMod.normalizeQuotaPercent(null), null);
  assert.equal(quotaMod.formatQuotaRemainingLabel(null), '剩余 未知');
  assert.equal(quotaMod.formatQuotaResetTimeLabel(null), '重置时间未知');
  assert.equal(quotaMod.formatQuotaResetTimeLabel('0'), '重置时间未知');
  assert.equal(quotaMod.formatQuotaResetTimeLabel('1970-01-01T00:00:00.000Z'), '重置时间未知');

  const barHtml = renderToStaticMarkup(createElement(quotaMod.QuotaBar, { usedPercent: null, showRemaining: true }));
  assert.match(barHtml, /data-severity="unknown"/);
  assert.match(barHtml, /aria-valuetext="剩余 未知"/);
  assert.doesNotMatch(barHtml, /aria-valuenow="0"/);

  const mixedAccount = makeAccount('acc-pools', {
    quotaGroups: [
      {
        groupName: 'Claude & GPT',
        pool: '3p',
        buckets: [{ id: '3p-5h', label: 'Claude & GPT', window: '5h', remainingPercent: null, resetTime: '1970-01-01T00:00:00.000Z' }],
      },
      {
        groupName: 'Gemini',
        pool: 'gemini',
        buckets: [{ id: 'gem-5h', label: 'Gemini', window: '5h', remainingPercent: 72, resetTime: null }],
      },
    ],
  });

  const cardHtml = renderToStaticMarkup(createElement(AgyAccountCard, {
    account: mixedAccount, busy: false, refreshing: false,
    onTogglePause: () => {}, onRefreshUsage: () => {}, onDelete: () => {},
  }));
  assert.match(cardHtml, /Gemini 配额池（主池）/);
  assert.match(cardHtml, /Claude \/ GPT 配额池（3P）/);
  assert.ok(cardHtml.indexOf('data-pool="gemini"') < cardHtml.indexOf('data-pool="3p"'));
  assert.match(cardHtml, /剩余 未知/);
  assert.match(cardHtml, /重置时间未知/);
  assert.doesNotMatch(cardHtml, /剩余 0%/);

  const engineHtml = renderToStaticMarkup(createElement(QuotaProgressSection, {
    status: { ...createDefaultEnginesStatus().agy, quotaGroups: mixedAccount.quotaGroups },
  }));
  assert.ok(engineHtml.indexOf('data-pool="gemini"') < engineHtml.indexOf('data-pool="3p"'));
  assert.match(engineHtml, /剩余 未知 · 重置时间未知/);
  assert.doesNotMatch(engineHtml, /剩余 0%/);

  assert.equal(computeTightestAccountQuotaPercent(mixedAccount), 72);
  assert.equal(
    computeTightestAccountQuotaPercent(makeAccount('acc-null', {
      quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g', label: 'Gemini', window: '5h', remainingPercent: null, resetTime: null }] }],
    })),
    null,
  );
  assert.deepEqual(formatAgyAccountPoolStatus('logged-out'), { label: '已登出', tone: 'paused' });

  const baseEngines = createDefaultEnginesStatus();
  const nullSummary = formatEngineQuotaSummary({
    ...baseEngines,
    agy: {
      ...baseEngines.agy,
      quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g1', label: 'Gemini', window: '5h', remainingPercent: null, resetTime: null }] }],
    },
  }, 'agy');
  assert.equal(nullSummary, 'Gemini 未知');
});

test('TurnDiagnosticBanners, MessageBubble, and providerNavTarget render re-auth CTA and model fallback notice', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { MessageBubble }, { extractTurnReauthHint }, { daemonStore }] =
    await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/chat/MessageBubble.tsx'),
      import('../src/features/chat/TurnDiagnosticBanners.tsx'),
      import('../src/store/daemonStore.ts'),
    ]);

  const errMsg: ChatMessageRecord = {
    rowId: 10, id: 'm-err', streamSeq: 10, conversationId: 'c1', threadId: null,
    senderKind: 'partner', senderId: 'arch', content: 'Authentication failed: invalid_rapt',
    mentions: [], createdAt: '2026-12-10T12:00:00.000Z',
    meta: {
      kind: 'turn_error',
      code: 'AGY_REAUTH_REQUIRED',
      reauthRequired: true,
      reauthKind: 'invalid_rapt',
      authDiagnostics: {
        code: 'AGY_REAUTH_REQUIRED', reason: 'invalid_rapt', requiresReauth: true,
        reauthKind: 'invalid_rapt', message: 'Re-auth required',
      },
    },
  };
  assert.equal(extractTurnReauthHint(errMsg)?.reauthKind, 'invalid_rapt');

  const errHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: errMsg, conversationId: 'c1', threadId: null, senderLabel: '架构师',
  }));
  assert.match(errHtml, /data-testid="turn-error-card"/);
  assert.match(errHtml, /AGY_REAUTH_REQUIRED/);
  assert.match(errHtml, /data-testid="turn-reauth-cta"/);
  assert.match(errHtml, /Google OAuth 凭证已过期（invalid_rapt）/);
  assert.match(errHtml, /前往重新登录/);

  const invalidGrantMsg: ChatMessageRecord = {
    ...errMsg, id: 'm-err-2', content: 'invalid_grant: token revoked',
    meta: { kind: 'turn_error', errorCode: 'AGY_REAUTH_REQUIRED' },
  };
  assert.equal(extractTurnReauthHint(invalidGrantMsg)?.reauthKind, 'invalid_grant');

  resetProviderNavTarget();
  requestAntigravityProviderNavigation();
  assert.equal(daemonStore.getState().activeNav, 'settings');
  assert.equal(daemonStore.getState().activeSettingsTab, 'engines');
  assert.equal(consumeProviderNavSelection(), 'agy');

  const fallbackMsg: ChatMessageRecord = {
    rowId: 11, id: 'm-ok', streamSeq: 11, conversationId: 'c1', threadId: null,
    senderKind: 'partner', senderId: 'arch', content: '已完成处理。',
    mentions: [], createdAt: '2026-12-10T12:01:00.000Z',
    meta: {
      modelFallbackNotice: {
        requestedModelId: 'gemini-2.5-pro-preview',
        resolvedModelId: 'gemini-2.5-pro',
        reason: 'Deprecated preview model redirected',
      },
    },
  };
  const fallbackHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: fallbackMsg, conversationId: 'c1', threadId: null, senderLabel: '架构师',
  }));
  assert.match(fallbackHtml, /data-testid="model-fallback-notice"/);
  assert.match(fallbackHtml, /模型已自动回退：实际使用 gemini-2\.5-pro（原请求 gemini-2\.5-pro-preview）/);
});

test('CSS custom properties exist in tokens.css and all touched files satisfy line/function/complexity/D7 budgets', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set([...tokensCss.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((m) => `--${m[1]}`));
  const cssFiles = [
    'src/features/settings/agyAccounts.css',
    'src/features/settings/enginesSettings.css',
    'src/features/chat/chatCards.css',
  ];
  const missingTokens: string[] = [];
  for (const rel of cssFiles) {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi)) {
      const token = m[1]!;
      if (!definedTokens.has(token) && !token.startsWith('--mbot-')) {
        missingTokens.push(`${rel}: ${token}`);
      }
    }
  }
  assert.deepEqual(missingTokens, []);

  const lineBudgets: Record<string, number> = {
    'src/types/engines.ts': 500,
    'src/types/index.ts': 500,
    'src/types/phase7.ts': 500,
    'src/api/agyAccountsClient.ts': 500,
    'src/store/daemonState.ts': 500,
    'src/store/daemonStoreAgyPool.ts': 260,
    'src/features/settings/AgyHeadlessLoginBox.tsx': 220,
    'src/features/settings/AgyAccountsSection.tsx': 450,
    'src/features/settings/AgyAccountCard.tsx': 500,
    'src/features/settings/QuotaBar.tsx': 500,
    'src/features/settings/EngineDetailShared.tsx': 500,
    'src/features/settings/providerNavTarget.ts': 500,
    'src/features/settings/smartRouteTopologyModel.ts': 500,
    'src/features/model-selector/modelSelectorModel.ts': 500,
    'src/features/chat/TurnDiagnosticBanners.tsx': 160,
    'src/features/chat/MessageBubble.tsx': 490,
  };
  for (const [rel, maxLines] of Object.entries(lineBudgets)) {
    const src = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines (> ${maxLines})`);
    assert.equal(src.includes('/Users/'), false, `${rel} contains absolute home path`);
  }

  const newFiles = new Set([
    'src/features/settings/AgyHeadlessLoginBox.tsx',
    'src/features/chat/TurnDiagnosticBanners.tsx',
  ]);
  const touchedFns = new Set([
    'AgyPoolFeedbackBanner', 'AccountWarnAlert', 'resolveQuotaBarMetrics', 'buildHeadlessAndLogoutMethods',
    'buildAgyAccountsClientMethods', 'buildHeadlessAndLogoutActions',
    'applyPoolSnapshot', 'PoolActionToolbar', 'runAccountBusyAction', 'useAgyPoolAccountActions',
    'useAgyPoolSectionController', 'AgyPoolAccountsBody', 'AgyAccountsSection', 'AccountQuotaRow',
    'AccountQuotaPoolSection', 'AccountAlertStrip', 'AccountCardActions', 'AgyAccountCard',
    'normalizeQuotaPercent', 'formatQuotaRemainingLabel', 'formatQuotaResetTimeLabel',
    'resolveQuotaGroupPool', 'partitionQuotaGroupsByPool', 'QuotaBar', 'QuotaBucketRow',
    'QuotaGroupsBody', 'formatBucketPercentText', 'findMinFinitePercent', 'formatQuotaGroupsSummary',
    'computeTightestAccountQuotaPercent', 'formatAgyAccountPoolStatus', 'requestAntigravityProviderNavigation',
    'readTurnErrorCode', 'TurnErrorCard', 'MessageBubbleContent',
  ]);
  const isFnNode = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const readFnName = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    if (ts.isPropertyAssignment(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    return null;
  };
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (c: ts.Node): void => {
      if (c !== fnNode && isFnNode(c)) return;
      if (ts.isIfStatement(c) || ts.isForStatement(c) || ts.isForInStatement(c) || ts.isForOfStatement(c)
        || ts.isWhileStatement(c) || ts.isDoStatement(c) || ts.isCaseClause(c) || ts.isCatchClause(c) || ts.isConditionalExpression(c)) cc += 1;
      else if (ts.isBinaryExpression(c) && (c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || c.operatorToken.kind === ts.SyntaxKind.BarBarToken || c.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) cc += 1;
      ts.forEachChild(c, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };

  const astViolations: string[] = [];
  for (const rel of Object.keys(lineBudgets)) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const check = (node: ts.Node): void => {
      if (isFnNode(node)) {
        const fnName = readFnName(node);
        if (newFiles.has(rel) || (fnName && touchedFns.has(fnName))) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          if (end - start + 1 > 50) astViolations.push(`${rel}:${start} (${fnName ?? 'anon'}) len ${end - start + 1}`);
          const cc = countCc(node);
          if (cc > 10) astViolations.push(`${rel}:${start} (${fnName ?? 'anon'}) cc ${cc}`);
        }
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
  assert.deepEqual(astViolations, []);
});


test('extractModelFallbackNotice ignores thinking-effort suffix variants of the same base AGY model', async () => {
  ensureTsxHooks();
  const { extractModelFallbackNotice } = await import('../src/features/chat/TurnDiagnosticBanners.tsx');
  const effortOnly = extractModelFallbackNotice({
    rowId: 1,
    id: 'msg-effort-1',
    streamSeq: 1,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content: 'Done',
    mentions: [],
    createdAt: '2026-12-10T16:00:00.000Z',
    meta: {
      modelFallbackNotice: {
        requestedModelId: 'gemini-4-neon',
        resolvedModelId: 'gemini-4-neon-high',
        reason: 'Variant suffix only',
      },
    },
  });
  assert.equal(effortOnly, null);

  const realFallback = extractModelFallbackNotice({
    rowId: 2,
    id: 'msg-fallback-1',
    streamSeq: 2,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content: 'Done',
    mentions: [],
    createdAt: '2026-12-10T16:00:01.000Z',
    meta: {
      modelFallbackNotice: {
        requestedModelId: 'gemini-4-neon',
        resolvedModelId: 'gemini-4-hydrogen-high',
        reason: 'Deprecated model fallback',
      },
    },
  });
  assert.equal(realFallback?.resolvedModelId, 'gemini-4-hydrogen-high');
});
