/**
 * Purpose: Deterministic Node >= 22.18 unit, SSR, wiring, CSS token, and AST budget tests for Track T182 Lane C (3-way origin split & AutomationTasksSection).
 * Context: Verifies sidebarAutomationModel, AutomationTasksSection, sidebarAutomation.css, sidebarViewOptions/Grouping, SidebarViewOptionsMenu, SidebarPane, and ConversationRow.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t182-sidebar-automation-and-origin-split.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY,
  classifyConversationOrigin,
  getConversationRowTagBadge,
  getConversationRowTagBadges,
  isAiConversation,
  isAutomationConversation,
  isEphemeralConversation,
  partitionAutomationConversations,
  readSidebarAutomationCollapsed,
  summarizeAutomationAttention,
  writeSidebarAutomationCollapsed,
} from '../src/features/sidebar/sidebarAutomationModel.ts';
import {
  createDefaultSidebarViewOptions,
  filterSortAndGroupConversations,
  hasActiveSidebarFilters,
  isBackgroundConversation,
  normalizeSidebarViewOptions,
  type SidebarViewOptions,
} from '../src/features/sidebar/sidebarViewOptions.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ConversationMemberRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type ScopeKey,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

function makeMember(conversationId: string, partnerId = 'alpha'): ConversationMemberRecord {
  return { conversationId, partnerId, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'dm',
    title: `Conv ${overrides.id}`,
    replyMode: 'all',
    cwd: '/repo/app',
    keepAlive: true,
    members: [makeMember(overrides.id)],
    createdAt: '2026-12-17T01:00:00Z',
    updatedAt: '2026-12-17T02:00:00Z',
    ...overrides,
  };
}

function makeTurn(convId: string): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${convId}`,
    turnId: `t-${convId}`,
    partnerId: 'alpha',
    conversationId: convId,
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-17T02:00:00Z',
    updatedAt: '2026-12-17T02:00:00Z',
  };
}

function makeManagedRun(convId: string, status: ManagedHarnessRunRecord['status']): ManagedHarnessRunRecord {
  return {
    runId: `run-${convId}`,
    parentConversationId: convId,
    parentThreadId: null,
    parentPartnerId: 'alpha',
    daemonSessionId: `ds-${convId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'scout',
    title: 'Nightly check',
    cwd: '/repo/app',
    resolvedModel: 'claude-sonnet-4-5',
    modelSource: 'explicit',
    effortLevel: 'medium',
    permissionMode: 'default',
    status,
    brokerManaged: true,
    prompt: 'check',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-17T02:00:00Z',
    updatedAt: '2026-12-17T02:01:00Z',
    completedAt: null,
    durationMs: null,
  };
}

test('origin classification distinguishes user, ai (api/mcp), automation (routine/system/routineId/[定时]/[Routine]), and ephemeral', () => {
  const userDefault = makeConv({ id: 'u1', title: '普通对话' });
  const userHuman = makeConv({ id: 'u2', title: '用户对话', meta: { origin: 'human' } });
  const apiConv = makeConv({ id: 'ai-api', title: 'API Task', meta: { origin: 'api' } });
  const mcpConv = makeConv({ id: 'ai-mcp', title: 'MCP Task', meta: { origin: 'mcp' } });
  const routineOrigin = makeConv({ id: 'auto-r', title: 'Daily Digest', meta: { origin: 'routine' } });
  const systemOrigin = makeConv({ id: 'auto-s', title: 'System Sweep', meta: { origin: 'system' } });
  const routineIdConv = makeConv({ id: 'auto-id', title: 'Heartbeat', meta: { routineId: 'rtn_1' } });
  const zhPrefix = makeConv({ id: 'auto-zh', title: '[定时] 晨间记忆整理' });
  const enPrefix = makeConv({ id: 'auto-en', title: '[Routine] Nightly Audit' });
  const ephConv = makeConv({ id: 'eph-1', title: '临时讨论', meta: { origin: 'human', ephemeral: true } });
  const ephApiConv = makeConv({ id: 'eph-api', title: 'Ephemeral API', meta: { origin: 'api', ephemeral: true } });

  assert.equal(classifyConversationOrigin(userDefault), 'user');
  assert.equal(classifyConversationOrigin(userHuman), 'user');
  assert.equal(classifyConversationOrigin(ephConv), 'user');

  assert.equal(classifyConversationOrigin(apiConv), 'ai');
  assert.equal(classifyConversationOrigin(mcpConv), 'ai');
  assert.equal(classifyConversationOrigin(ephApiConv), 'ai');
  assert.equal(isAiConversation(apiConv), true);
  assert.equal(isAiConversation(mcpConv), true);
  assert.equal(isAiConversation(routineOrigin), false);

  for (const auto of [routineOrigin, systemOrigin, routineIdConv, zhPrefix, enPrefix]) {
    assert.equal(isAutomationConversation(auto), true);
    assert.equal(isAiConversation(auto), false);
    assert.equal(classifyConversationOrigin(auto), 'automation');
    assert.equal(isBackgroundConversation(auto), true);
  }

  assert.equal(isEphemeralConversation(ephConv), true);
  assert.equal(isEphemeralConversation(ephApiConv), true);
  assert.equal(isEphemeralConversation(userDefault), false);
});

test('partitionAutomationConversations separates automation rows while preserving order for primary and automation lists', () => {
  const u1 = makeConv({ id: 'u1', title: 'User 1' });
  const a1 = makeConv({ id: 'a1', title: '[定时] Sync' });
  const ai1 = makeConv({ id: 'ai1', title: 'MCP', meta: { origin: 'mcp' } });
  const a2 = makeConv({ id: 'a2', title: 'Sys', meta: { origin: 'system' } });
  const u2 = makeConv({ id: 'u2', title: 'User 2', meta: { ephemeral: true } });

  const { primary, automation } = partitionAutomationConversations([u1, a1, ai1, a2, u2]);
  assert.deepEqual(primary.map((c) => c.id), ['u1', 'ai1', 'u2']);
  assert.deepEqual(automation.map((c) => c.id), ['a1', 'a2']);
});

test('collapse persistence (mbot.sidebarAutomationCollapsed.v1) defaults to true and handles SSR/storage errors safely', () => {
  assert.equal(SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY, 'mbot.sidebarAutomationCollapsed.v1');
  assert.equal(readSidebarAutomationCollapsed(null), true);
  assert.equal(readSidebarAutomationCollapsed(undefined), true);
  writeSidebarAutomationCollapsed(false, null);

  const backing = new Map<string, string>();
  const mockStorage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
  };
  assert.equal(readSidebarAutomationCollapsed(mockStorage), true);
  writeSidebarAutomationCollapsed(false, mockStorage);
  assert.equal(backing.get(SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY), '0');
  assert.equal(readSidebarAutomationCollapsed(mockStorage), false);
  writeSidebarAutomationCollapsed(true, mockStorage);
  assert.equal(backing.get(SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(readSidebarAutomationCollapsed(mockStorage), true);

  const throwingStorage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('quota'); },
  };
  assert.equal(readSidebarAutomationCollapsed(throwingStorage), true);
  writeSidebarAutomationCollapsed(false, throwingStorage);
});

test('row tag badge helpers produce subtle 定时 and 临时 descriptors', () => {
  const userConv = makeConv({ id: 'u1' });
  const autoConv = makeConv({ id: 'a1', title: '[定时] Daily', meta: { origin: 'routine' } });
  const ephConv = makeConv({ id: 'e1', meta: { ephemeral: true } });
  const bothConv = makeConv({ id: 'b1', meta: { origin: 'system', ephemeral: true } });

  assert.equal(getConversationRowTagBadge(userConv), null);
  assert.deepEqual(getConversationRowTagBadges(userConv), []);
  assert.deepEqual(getConversationRowTagBadge(autoConv), {
    kind: 'automation',
    label: '定时',
    title: '自动化定时任务',
  });
  assert.deepEqual(getConversationRowTagBadge(ephConv), {
    kind: 'ephemeral',
    label: '临时',
    title: '临时会话 · 不计入记忆整理，仍享伴生与蒸馏',
  });
  assert.deepEqual(
    getConversationRowTagBadges(bothConv).map((b) => b.label),
    ['定时', '临时'],
  );
});

test('sidebarViewOptions & sidebarViewGrouping support originFilter and showAutomationTasks while preserving T15/T17 defaults', () => {
  const defaults = createDefaultSidebarViewOptions();
  assert.equal(defaults.originFilter, 'all');
  assert.equal(defaults.showAutomationTasks, true);
  assert.equal(defaults.showBackgroundWorkspaces, true);
  assert.equal(hasActiveSidebarFilters(defaults), false);

  assert.equal(hasActiveSidebarFilters({ ...defaults, originFilter: 'ai' }), true);
  assert.equal(hasActiveSidebarFilters({ ...defaults, showAutomationTasks: false }), true);
  assert.deepEqual(normalizeSidebarViewOptions({ originFilter: 'bogus', showAutomationTasks: 'nope' }), defaults);

  const u = makeConv({ id: 'u-1', meta: { origin: 'human' } });
  const ai = makeConv({ id: 'ai-1', meta: { origin: 'mcp' } });
  const auto = makeConv({ id: 'auto-1', title: '[定时] Job', meta: { origin: 'routine' } });

  const runWith = (patch: Partial<SidebarViewOptions>) =>
    filterSortAndGroupConversations({
      conversations: [u, ai, auto],
      options: { ...defaults, groupBy: 'none', ...patch },
      partners: [],
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeConversationId: null,
    })[0]?.conversations.map((c) => c.id) ?? [];

  assert.deepEqual(runWith({ originFilter: 'all' }), ['u-1', 'ai-1', 'auto-1']);
  assert.deepEqual(runWith({ originFilter: 'user' }), ['u-1']);
  assert.deepEqual(runWith({ originFilter: 'ai' }), ['ai-1']);
  assert.deepEqual(runWith({ originFilter: 'automation' }), ['auto-1']);
  assert.deepEqual(runWith({ showBackgroundWorkspaces: false }), ['u-1']);
});

test('AutomationTasksSection & ConversationRow SSR render section collapse/expand, running dot, and 定时/临时 badges', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { AutomationTasksSection }, { ConversationRow }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/AutomationTasksSection.tsx'),
    import('../src/features/sidebar/ConversationRow.tsx'),
  ]);

  const autoIdle = makeConv({ id: 'auto-1', title: '[定时] 夜间记忆归档', meta: { origin: 'routine', routineId: 'r1' } });
  const autoRunning = makeConv({ id: 'auto-2', title: '[Routine] Health Sweep', meta: { origin: 'system', ephemeral: true } });
  const activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {
    [toScopeKey('auto-2', null)]: { alpha: makeTurn('auto-2') },
  };
  const managedHarnessesByConv: Record<string, ManagedHarnessRunRecord[]> = {
    'auto-1': [makeManagedRun('auto-1', 'completed')],
  };

  assert.deepEqual(
    summarizeAutomationAttention([autoIdle, autoRunning], {
      activeConversationId: null,
      activeTurnsByScope,
      managedHarnessesByConv,
      permissionsByConv: {},
      messagesByScope: {},
      lastReadSeqByConv: {},
    }),
    { runningCount: 1, awaitingCount: 0, unreadCount: 0 },
  );

  const baseProps = {
    automationConvs: [autoIdle, autoRunning],
    pinnedSet: new Set<string>(),
    searchQuery: '',
    partners: [],
    messagesByScope: {},
    activeTurnsByScope,
    managedHarnessesByConv,
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeNav: 'chat',
    activeConversationId: null,
    onSelect: () => undefined,
    onMarkRead: () => undefined,
    onRename: () => undefined,
  };

  const emptyHtml = renderToStaticMarkup(createElement(AutomationTasksSection, { ...baseProps, automationConvs: [] }));
  assert.equal(emptyHtml, '');

  const hiddenHtml = renderToStaticMarkup(createElement(AutomationTasksSection, { ...baseProps, visible: false }));
  assert.equal(hiddenHtml, '');

  const collapsedHtml = renderToStaticMarkup(createElement(AutomationTasksSection, { ...baseProps, collapsed: true }));
  assert.match(collapsedHtml, /data-testid="sidebar-automation-section"/);
  assert.match(collapsedHtml, /自动化任务/);
  assert.match(collapsedHtml, /data-testid="sidebar-automation-count">2</);
  assert.match(collapsedHtml, /data-testid="sidebar-automation-running-dot"/);
  assert.equal(collapsedHtml.includes('夜间记忆归档'), false);

  const expandedHtml = renderToStaticMarkup(createElement(AutomationTasksSection, { ...baseProps, collapsed: false }));
  assert.match(expandedHtml, /夜间记忆归档/);
  assert.match(expandedHtml, /data-testid="conv-tag-badge-automation"/);
  assert.match(expandedHtml, /data-testid="conv-tag-badge-ephemeral"/);

  const searchAutoExpandedHtml = renderToStaticMarkup(
    createElement(AutomationTasksSection, { ...baseProps, collapsed: true, searchQuery: '夜间' }),
  );
  assert.match(searchAutoExpandedHtml, /夜间记忆归档/);

  const rowHtml = renderToStaticMarkup(
    createElement(ConversationRow, {
      conversation: makeConv({ id: 'api-eph', title: 'API Ephemeral', meta: { origin: 'api', ephemeral: true } }),
      partners: [],
      preview: { text: 'ok', timestamp: '2026-12-17T02:00:00Z' },
      runningSummary: null,
      attention: { unreadCount: 0, pendingPermissionCount: 0, isThinking: false },
      selected: false,
      pinned: false,
      onSelect: () => undefined,
      onTogglePin: () => undefined,
      onMarkRead: () => undefined,
    }),
  );
  assert.match(rowHtml, /data-testid="conv-mcp-badge"/);
  assert.match(rowHtml, /data-testid="conv-tag-badge-ephemeral"/);
  assert.match(rowHtml, /临时/);
});

function countLines(text: string): number {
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

test('T182 Lane C wiring, CSS tokens, zero backdrop-filter, D7 clean, and AST line/CC budgets pass', () => {
  const paneSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarPane.tsx'), 'utf8');
  assert.match(paneSrc, /partitionAutomationConversations/);
  assert.match(paneSrc, /<AutomationTasksSection/);

  const menuSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarViewOptionsMenu.tsx'), 'utf8');
  assert.match(menuSrc, /SIDEBAR_ORIGIN_OPTIONS/);
  assert.match(menuSrc, /显示 AI 对话/);
  assert.match(menuSrc, /显示自动化任务/);

  const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
  const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const autoCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarAutomation.css'), 'utf8');
  assert.doesNotMatch(autoCss, /backdrop-filter/i);
  for (const match of autoCss.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
    assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in sidebarAutomation.css`);
  }

  const caps: ReadonlyArray<readonly [string, number]> = [
    ['features/sidebar/sidebarAutomationModel.ts', 220],
    ['features/sidebar/AutomationTasksSection.tsx', 220],
    ['features/sidebar/sidebarAutomation.css', 150],
    ['features/sidebar/sidebarViewGrouping.ts', 495],
    ['features/sidebar/sidebarViewOptions.ts', 495],
    ['features/sidebar/SidebarViewOptionsMenu.tsx', 495],
    ['features/sidebar/SidebarPane.tsx', 495],
    ['features/sidebar/ConversationRow.tsx', 490],
  ];

  for (const [rel, cap] of caps) {
    const abs = path.join(WEB_UI_SRC, rel);
    const text = fs.readFileSync(abs, 'utf8');
    const lines = countLines(text);
    assert.ok(lines <= cap, `${rel} exceeded ${cap}L (${lines})`);
    assert.equal(/\/Users\//.test(text), false, `D7 leak in ${rel}`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(n), false, `Disallowed enum in ${rel}`);
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
        assert.ok(end - start + 1 <= 50, `${rel}:L${start} exceeded 50L (${end - start + 1})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:L${start} exceeded CC 10 (${cc})`);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
  }
});
