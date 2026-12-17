/**
 * Purpose: Unit, store, SSR, wiring, and AST budget tests for Track T44 bundled built-in groups UI.
 * Context: Tests bundledGroupsClient, daemonStoreGroupBundledActions, bundledGroupsModel, GroupChatsSection zero-group recovery, and RestoreBundledGroupsDialog.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t44-bundled-groups-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import { listBundledGroups, restoreBundledGroups } from '../src/api/bundledGroupsClient.ts';
import { createDaemonClient, DaemonApiError, HUMAN_CALLER_HEADERS } from '../src/api/daemonClient.ts';
import {
  canSubmitBundledGroupRestore,
  getBundledGroupRestoreHint,
  getInitialSelectedBundledGroupIds,
  resolveBundledGroupSelectionOnOverwriteToggle,
  resolveEligibleRestoreGroupIds,
  shouldRenderGroupChatsSection,
} from '../src/features/sidebar/bundledGroupsModel.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import type {
  BundledGroupTemplateSummary,
  ConversationRecord,
  RegisteredPartnerRecord,
  RestoreBundledGroupsResult,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

function makeGroupSummary(
  id: string,
  installed: boolean,
  memberPartnerIds: readonly string[] = ['default', 'ops-steward'],
): BundledGroupTemplateSummary {
  return {
    id,
    title: id === 'ops-hub' ? '服务器与软件运维' : `群聊 ${id}`,
    description: `${id} summary`,
    replyMode: 'mentioned',
    cwdTemplate: '~',
    memberPartnerIds,
    installed,
    conversationId: installed ? `conv_bundled_${id}` : null,
  };
}

function makePartner(partnerId: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId === 'default' ? 'MBot' : partnerId,
    description: `${partnerId} desc`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha-123',
    updatedAt: '2026-12-08T01:00:00.000Z',
    builtIn: false,
    readOnly: false,
  };
}

function makeGroupConv(id: string, title: string, updatedAt = '2026-12-08T01:00:00.000Z'): ConversationRecord {
  return {
    id,
    kind: 'group',
    title,
    replyMode: 'mentioned',
    cwd: '/repo/app',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'ops-steward', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt,
  };
}

test('listBundledGroups and restoreBundledGroups verify HTTP contract, headers, body, and DaemonApiError handling', async () => {
  const summaries: BundledGroupTemplateSummary[] = [
    makeGroupSummary('screen-remote', true, ['default', 'sr-protocol', 'sr-desktop', 'sr-android']),
    makeGroupSummary('ops-hub', false, ['default', 'ops-steward']),
  ];
  const calls: Array<{ url: string; method: string; headers?: HeadersInit; body?: string }> = [];

  const listed = await listBundledGroups({
    baseUrl: 'http://127.0.0.1:4310/',
    fetch: async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', headers: init?.headers });
      return new Response(JSON.stringify({ ok: true, data: { groups: summaries } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  assert.equal(calls[0]?.url, 'http://127.0.0.1:4310/api/groups/bundled');
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(listed.length, 2);
  assert.equal(listed[1]?.id, 'ops-hub');
  assert.equal(listed[1]?.installed, false);

  const restorePayload: RestoreBundledGroupsResult = {
    restoredIds: ['ops-hub'],
    skippedIds: ['screen-remote'],
    bundledIds: ['screen-remote', 'ops-hub'],
    restoredPartnerIds: ['ops-steward'],
    conversations: [makeGroupConv('conv_bundled_ops-hub', '服务器与软件运维')],
  };

  const restored = await restoreBundledGroups(
    { groupIds: ['ops-hub'], overwriteExisting: false, restoreMissingPartners: true },
    {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          headers: init?.headers,
          body: String(init?.body ?? ''),
        });
        return new Response(JSON.stringify({ ok: true, data: restorePayload }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );

  assert.equal(calls[1]?.url, 'http://127.0.0.1:4310/api/groups/restore-bundled');
  assert.equal(calls[1]?.method, 'POST');
  const postHeaders = new Headers(calls[1]?.headers);
  assert.equal(postHeaders.get('Content-Type'), 'application/json');
  assert.equal(postHeaders.get('X-MBot-Caller-Kind'), HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
  assert.equal(postHeaders.get('X-MBot-Caller-Id'), HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), {
    groupIds: ['ops-hub'],
    overwriteExisting: false,
    restoreMissingPartners: true,
  });
  assert.deepEqual(restored.restoredIds, ['ops-hub']);
  assert.deepEqual(restored.restoredPartnerIds, ['ops-steward']);

  await assert.rejects(
    () =>
      restoreBundledGroups(
        { groupIds: ['missing'] },
        {
          baseUrl: 'http://127.0.0.1:4310',
          fetch: async () =>
            new Response(JSON.stringify({ ok: false, error: { code: 'UNKNOWN_GROUP', message: 'unknown group' } }), {
              status: 400,
            }),
        },
      ),
    (err: unknown) => err instanceof DaemonApiError && err.status === 400 && err.code === 'UNKNOWN_GROUP',
  );

  await assert.rejects(
    () =>
      listBundledGroups({
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () => new Response('{bad-json', { status: 502 }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 502 && err.code === 'INVALID_RESPONSE',
  );

  await assert.rejects(
    () =>
      listBundledGroups({
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 200 && err.code === 'INVALID_ENVELOPE',
  );
});

test('daemonStore listBundledGroups and restoreBundledGroups sort conversations and conditionally refresh partners', async () => {
  const summaries = [makeGroupSummary('ops-hub', false), makeGroupSummary('intel-center', true)];
  let partnerListCalls = 0;
  let restoreCallIndex = 0;

  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/api/groups/bundled')) {
      return new Response(JSON.stringify({ ok: true, data: { groups: summaries } }), { status: 200 });
    }
    if (url.endsWith('/api/groups/restore-bundled')) {
      restoreCallIndex += 1;
      const payload: RestoreBundledGroupsResult = restoreCallIndex === 1
        ? {
            restoredIds: ['ops-hub'],
            skippedIds: [],
            bundledIds: ['ops-hub', 'intel-center'],
            restoredPartnerIds: ['ops-steward'],
            conversations: [
              makeGroupConv('conv_older', 'Older Group', '2026-12-08T01:00:00.000Z'),
              makeGroupConv('conv_newer', 'Newer Group', '2026-12-08T05:00:00.000Z'),
            ],
          }
        : {
            restoredIds: ['intel-center'],
            skippedIds: [],
            bundledIds: ['ops-hub', 'intel-center'],
            restoredPartnerIds: [],
            conversations: [
              makeGroupConv('conv_newest', 'Newest Group', '2026-12-08T06:00:00.000Z'),
              makeGroupConv('conv_older', 'Older Group', '2026-12-08T01:00:00.000Z'),
            ],
          };
      return new Response(JSON.stringify({ ok: true, data: payload }), { status: 200 });
    }
    if (url.endsWith('/api/partners')) {
      partnerListCalls += 1;
      return new Response(
        JSON.stringify({ ok: true, data: [makePartner('default'), makePartner('ops-steward')] }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: url } }), { status: 404 });
  };

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    fetch: mockFetch,
    createClient: (url) => createDaemonClient(url, { fetch: mockFetch }),
  });

  const listed = await store.listBundledGroups();
  assert.equal(listed.length, 2);
  assert.equal(partnerListCalls, 0);

  const res1 = await store.restoreBundledGroups({ groupIds: ['ops-hub'], restoreMissingPartners: true });
  assert.deepEqual(res1.restoredPartnerIds, ['ops-steward']);
  assert.equal(partnerListCalls, 1);
  assert.deepEqual(store.getState().conversations.map((c) => c.id), ['conv_newer', 'conv_older']);
  assert.deepEqual(store.getState().partners.map((p) => p.partnerId), ['default', 'ops-steward']);
  assert.deepEqual(store.getState().partnerSoulCache, {});
  assert.deepEqual(store.getState().partnerDetailsById, {});

  const res2 = await store.restoreBundledGroups({ groupIds: ['intel-center'], overwriteExisting: true });
  assert.deepEqual(res2.restoredPartnerIds, []);
  assert.equal(partnerListCalls, 1, 'Expected GET /api/partners to be skipped when restoredPartnerIds is empty');
  assert.deepEqual(store.getState().conversations.map((c) => c.id), ['conv_newest', 'conv_older']);
});

test('bundledGroupsModel visibility and selection helpers cover zero-group recovery and overwrite semantics', () => {
  assert.equal(shouldRenderGroupChatsSection({ groupCount: 0, filterStatus: 'all', searchQuery: '' }), true);
  assert.equal(shouldRenderGroupChatsSection({ groupCount: 0, filterStatus: 'active', searchQuery: '   ' }), true);
  assert.equal(shouldRenderGroupChatsSection({ groupCount: 0, filterStatus: 'dm', searchQuery: '' }), false);
  assert.equal(shouldRenderGroupChatsSection({ groupCount: 0, filterStatus: 'all', searchQuery: 'ops' }), false);
  assert.equal(shouldRenderGroupChatsSection({ groupCount: 2, filterStatus: 'dm', searchQuery: 'ops' }), true);

  const partial = [
    makeGroupSummary('screen-remote', true),
    makeGroupSummary('ops-hub', false),
    makeGroupSummary('intel-center', false),
  ];
  assert.deepEqual(getInitialSelectedBundledGroupIds(partial), ['ops-hub', 'intel-center']);
  assert.deepEqual(
    resolveEligibleRestoreGroupIds(partial, ['screen-remote', 'ops-hub'], false),
    ['ops-hub'],
  );
  assert.equal(canSubmitBundledGroupRestore(partial, ['screen-remote'], false), false);
  assert.match(
    getBundledGroupRestoreHint(partial, ['screen-remote'], false) ?? '',
    /覆盖并重置已存在的内置群聊为出厂配置/,
  );
  assert.equal(canSubmitBundledGroupRestore(partial, ['screen-remote'], true), true);
  assert.equal(getBundledGroupRestoreHint(partial, ['screen-remote'], true), null);
  assert.equal(canSubmitBundledGroupRestore(partial, [], false), false);
  assert.match(getBundledGroupRestoreHint(partial, [], false) ?? '', /请至少选择一个内置群聊/);

  const allInstalled = [makeGroupSummary('screen-remote', true), makeGroupSummary('ops-hub', true)];
  assert.deepEqual(getInitialSelectedBundledGroupIds(allInstalled), []);
  assert.deepEqual(
    resolveBundledGroupSelectionOnOverwriteToggle(allInstalled, [], true),
    ['screen-remote', 'ops-hub'],
  );
  assert.deepEqual(resolveBundledGroupSelectionOnOverwriteToggle(allInstalled, ['ops-hub'], true), ['ops-hub']);
  assert.equal(getBundledGroupRestoreHint([], [], false), null);
});

test('GroupChatsSection SSR renders zero-group recovery entry, hides on dm filter, and keeps header button with groups', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupChatsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/GroupChatsSection.tsx'),
  ]);

  const baseProps = {
    collapsed: false,
    attention: { unreadCount: 0, runningCount: 0, awaitingCount: 0 },
    onToggleCollapsed: () => undefined,
    onCreateGroup: () => undefined,
    onRestoreBundledGroups: () => undefined,
    pinnedSet: new Set<string>(),
    searchQuery: '',
    partners: [makePartner('default'), makePartner('ops-steward')],
    messagesByScope: {},
    activeTurnsByScope: {},
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeNav: 'chat' as const,
    activeConversationId: null,
    onSelect: () => undefined,
    onMarkRead: () => undefined,
    onRename: () => undefined,
  };

  const zeroHtml = renderToStaticMarkup(
    createElement(GroupChatsSection, { ...baseProps, groupChats: [], filterStatus: 'all' }),
  );
  assert.equal(zeroHtml.includes('<span class="mbot-section-header__count">0</span>'), true);
  assert.equal(zeroHtml.includes('data-testid="restore-bundled-groups-btn"'), true);
  assert.equal(zeroHtml.includes('aria-label="恢复内置群聊"'), true);
  assert.equal(zeroHtml.includes('title="恢复内置群聊"'), true);
  assert.equal(zeroHtml.includes('aria-label="新建群聊"'), true);
  assert.equal(zeroHtml.includes('data-testid="group-chats-empty-hint"'), true);
  assert.equal(zeroHtml.includes('data-testid="empty-restore-bundled-groups-btn"'), true);

  const dmHiddenHtml = renderToStaticMarkup(
    createElement(GroupChatsSection, { ...baseProps, groupChats: [], filterStatus: 'dm' }),
  );
  assert.equal(dmHiddenHtml, '');

  const populatedHtml = renderToStaticMarkup(
    createElement(GroupChatsSection, {
      ...baseProps,
      groupChats: [makeGroupConv('conv_bundled_ops-hub', '服务器与软件运维')],
      filterStatus: 'all',
    }),
  );
  assert.equal(populatedHtml.includes('服务器与软件运维'), true);
  assert.equal(populatedHtml.includes('data-testid="restore-bundled-groups-btn"'), true);
  assert.equal(populatedHtml.includes('data-testid="empty-restore-bundled-groups-btn"'), false);
});

test('RestoreBundledGroupsDialog SSR and SidebarPane / barrel integration satisfy T44 contracts', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RestoreBundledGroupsDialog }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/RestoreBundledGroupsDialog.tsx'),
  ]);

  const closedHtml = renderToStaticMarkup(
    createElement(RestoreBundledGroupsDialog, { open: false, onClose: () => undefined }),
  );
  assert.equal(closedHtml, '');

  const openHtml = renderToStaticMarkup(
    createElement(RestoreBundledGroupsDialog, { open: true, onClose: () => undefined }),
  );
  assert.equal(openHtml.includes('role="dialog"'), true);
  assert.equal(openHtml.includes('恢复内置群聊'), true);
  assert.equal(openHtml.includes('id="mbot-restore-bundled-groups-form"'), true);

  const dialogSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/RestoreBundledGroupsDialog.tsx'), 'utf8');
  assert.equal(dialogSrc.includes('restoreGroups.memberCount'), true);
  assert.equal(dialogSrc.includes('restoreGroups.installed'), true);
  assert.equal(dialogSrc.includes('restoreGroups.deleted'), true);
  assert.equal(dialogSrc.includes('restoreGroups.overwriteLabel'), true);
  assert.equal(dialogSrc.includes('restoreGroups.restorePartnersLabel'), true);
  assert.match(dialogSrc, /useState\(true\)/);
  assert.equal(dialogSrc.includes('common:retry'), true);
  assert.equal(dialogSrc.includes('showToast'), true);
  assert.match(i18n.t('sidebar:restoreGroups.memberCount', { count: 3 }), /位成员/);
  assert.equal(i18n.t('sidebar:restoreGroups.installed'), '已安装');
  assert.equal(i18n.t('sidebar:restoreGroups.deleted'), '已删除');
  assert.equal(i18n.t('sidebar:restoreGroups.overwriteLabel'), '覆盖并重置已存在的内置群聊为出厂配置');
  assert.equal(i18n.t('sidebar:restoreGroups.restorePartnersLabel'), '自动补齐缺失的内置群成员');
  assert.equal(i18n.t('common:retry'), '重试');

  const sidebarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarPane.tsx'), 'utf8');
  assert.equal(sidebarSrc.includes('restoreGroupsOpen'), true);
  assert.match(sidebarSrc, /<RestoreBundledGroupsDialog\s+open=\{restoreGroupsOpen\}\s+onClose=\{onCloseRestoreGroups\}\s*\/>/);
  assert.match(sidebarSrc, /onRestoreBundledGroups=\{\(\)\s*=>\s*setRestoreGroupsOpen\(true\)\}/);

  const indexSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/index.ts'), 'utf8');
  assert.equal(indexSrc.includes('RestoreBundledGroupsDialog'), true);
  assert.equal(indexSrc.includes('shouldRenderGroupChatsSection'), true);
});

function countFileLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (
      n !== node &&
      (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))
    ) {
      return;
    }
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

function getAstFnName(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  if (node.parent && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  return '<anonymous>';
}

test('T44 frontend owned files satisfy <= 500L, <= 50L/fn, CC <= 10, and erasableSyntaxOnly', () => {
  const ownedFiles = [
    'src/types/bundledGroups.ts',
    'src/api/bundledGroupsClient.ts',
    'src/store/daemonStoreGroupBundledActions.ts',
    'src/features/sidebar/bundledGroupsModel.ts',
    'src/features/sidebar/RestoreBundledGroupsDialog.tsx',
    'src/features/sidebar/GroupChatsSection.tsx',
    'src/features/sidebar/SidebarPane.tsx',
    'src/features/sidebar/sidebarGroupChats.css',
    'src/features/sidebar/index.ts',
  ];

  for (const rel of ownedFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countFileLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(n), false, `${rel} must not use enum (erasableSyntaxOnly)`);
      if (ts.isParameter(n) && n.modifiers && n.modifiers.length > 0) {
        assert.fail(`${rel} must not use parameter properties (erasableSyntaxOnly)`);
      }
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
        const fnLines = end - start + 1;
        const cc = calcCyclomaticComplexity(n);
        const fnName = `${getAstFnName(n)}@L${start}`;
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
  }
});
