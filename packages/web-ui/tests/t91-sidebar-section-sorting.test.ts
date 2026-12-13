/**
 * Purpose: Deterministic Node >= 22.18 unit, SSR, localStorage, CSS-token, and AST budget tests for Track T91 sidebar sorting.
 * Context: Verifies independent Partners & Group Chats sorting modes, pinned partitioning, storage resilience, and component wiring.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t91-sidebar-section-sorting.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_GROUP_CHAT_SORT_BY,
  DEFAULT_PARTNER_SORT_BY,
  SIDEBAR_SECTION_SORT_STORAGE_KEY,
  createDefaultSidebarSectionSort,
  getSidebarSectionSort,
  normalizeSidebarSectionSort,
  readStoredSidebarSectionSort,
  resetSidebarSectionSort,
  setGroupSortBy,
  setPartnerSortBy,
  sortGroupChats,
  sortPartners,
} from '../src/features/sidebar/sidebarSectionSort.ts';
import { deriveSidebarGroupChats, filterAndSortGroupChats } from '../src/features/sidebar/sidebarGroupChats.ts';
import { createDefaultSidebarViewOptions } from '../src/features/sidebar/sidebarViewOptions.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationMemberRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function withIsolatedLocalStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function makePartner(partnerId: string, name: string, updatedAt = '2026-12-05T10:00:00Z'): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: `${name} desc`,
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${partnerId}`,
    updatedAt,
  };
}

function makeMember(conversationId: string, partnerId: string, position = 0): ConversationMemberRecord {
  return { conversationId, partnerId, harness: 'agy', role: position === 0 ? 'lead' : 'specialist', position, lastSeenSeq: 0 };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: `Group ${overrides.id}`,
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: overrides.members ?? [makeMember(overrides.id, 'p1', 0), makeMember(overrides.id, 'p2', 1)],
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-05T08:00:00Z',
    ...overrides,
  };
}

function makeMsg(
  convId: string,
  seq: number,
  createdAt: string,
  senderKind: 'user' | 'partner' = 'partner',
  threadId: string | null = null,
): ChatMessageRecord {
  return {
    rowId: seq,
    id: `${convId}-m-${seq}`,
    streamSeq: seq,
    conversationId: convId,
    threadId,
    senderKind,
    senderId: senderKind === 'user' ? 'user' : 'p1',
    content: `msg ${seq}`,
    mentions: [],
    createdAt,
  };
}

function makeTurn(convId: string, partnerId: string): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${convId}`,
    turnId: `turn-${convId}-${partnerId}`,
    partnerId,
    conversationId: convId,
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z',
  };
}

function makeTicket(convId: string, requestId: string): PermissionTicketRecord {
  return {
    requestId,
    daemonSessionId: `ds-${convId}`,
    conversationId: convId,
    threadId: null,
    partnerId: 'p1',
    toolName: 'run_command',
    summary: 'ls',
    options: [{ optionId: 'allow', name: 'Allow' }],
    status: 'pending',
    createdAt: '2026-12-09T01:00:00Z',
  };
}

function makeManagedRun(convId: string, runId: string, status: ManagedHarnessRunRecord['status']): ManagedHarnessRunRecord {
  return {
    runId,
    parentConversationId: convId,
    parentThreadId: null,
    parentPartnerId: 'p1',
    daemonSessionId: `ds-${convId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'scout',
    title: 'Scan',
    cwd: '/repo/mbot',
    resolvedModel: 'claude-sonnet-4',
    modelSource: 'harness-default',
    effortLevel: 'medium',
    permissionMode: 'default',
    status,
    brokerManaged: true,
    prompt: 'scan',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:01:00Z',
    completedAt: null,
    durationMs: null,
  };
}

test('Partner sorting supports updated (DM activity + partner.updatedAt fallback + zh-CN tiebreak), name, status, and default', () => {
  const pDefault = makePartner('default', 'Antigravity 主代理', '2026-12-05T08:00:00Z'); // resolves to MBot
  const pAlpha = makePartner('alpha', 'Alpha 架构', '2026-12-05T14:00:00Z'); // no DM, fallback updatedAt=14:00
  const pBeta = makePartner('beta', 'Beta 审查', '2026-12-05T09:00:00Z'); // DM activity=15:00 via root message
  const pGamma = makePartner('gamma', 'Gamma 助手', '2026-12-05T14:00:00Z'); // no DM, ties Alpha updatedAt=14:00
  const pDelta = makePartner('delta', 'Delta 运维', '2026-12-05T12:00:00Z'); // DM updatedAt=11:00 (thread reply ignored)

  const partners = [pDefault, pGamma, pAlpha, pBeta, pDelta];
  const dmBeta = makeConv({
    id: 'dm-beta',
    kind: 'dm',
    dedicatedPartnerId: 'beta',
    members: [makeMember('dm-beta', 'beta')],
    updatedAt: '2026-12-05T10:00:00Z',
  });
  const dmDelta = makeConv({
    id: 'dm-delta',
    kind: 'dm',
    dedicatedPartnerId: 'delta',
    members: [makeMember('dm-delta', 'delta')],
    updatedAt: '2026-12-05T11:00:00Z',
  });
  const dmDefault = makeConv({
    id: 'dm-default',
    kind: 'dm',
    dedicatedPartnerId: 'default',
    members: [makeMember('dm-default', 'default')],
    updatedAt: '2026-12-05T13:00:00Z',
  });

  const messagesByScope: Record<ScopeKey, ChatMessageRecord[]> = {
    [toScopeKey('dm-beta', null)]: [makeMsg('dm-beta', 1, '2026-12-05T15:00:00Z')],
    [toScopeKey('dm-delta', null)]: [makeMsg('dm-delta', 1, '2026-12-05T16:00:00Z', 'partner', 'th-1')], // thread reply ignored
    [toScopeKey('dm-default', null)]: [
      makeMsg('dm-default', 1, '2026-12-05T12:00:00Z'),
      makeMsg('dm-default', 2, '2026-12-05T12:30:00Z'),
    ],
  };

  const baseCtx = {
    partners,
    sortedConversations: [dmBeta, dmDefault, dmDelta],
    activeConversationId: null,
    activeTurnsByScope: { [toScopeKey('dm-delta', null)]: { delta: makeTurn('dm-delta', 'delta') } },
    permissionsByConv: { 'dm-default': [makeTicket('dm-default', 'req-1')] },
    messagesByScope,
    lastReadSeqByConv: { 'dm-beta': 0, 'dm-default': 2 },
  };

  // updated: beta (DM 15:00) > alpha (14:00, 'Alpha' < 'Gamma') > gamma (14:00) > default (DM 13:00) > delta (DM 11:00)
  assert.deepEqual(sortPartners({ ...baseCtx, sortBy: 'updated' }).map((p) => p.partnerId), [
    'beta',
    'alpha',
    'gamma',
    'default',
    'delta',
  ]);

  // name: zh-CN displayName ascending (MBot resolves for default)
  assert.deepEqual(sortPartners({ ...baseCtx, sortBy: 'name' }).map((p) => p.partnerId), [
    'alpha',
    'beta',
    'delta',
    'gamma',
    'default',
  ]);

  // status: pending permission (default) > running (delta) > unread (beta) > idle by latest activity (alpha > gamma by name)
  assert.deepEqual(sortPartners({ ...baseCtx, sortBy: 'status' }).map((p) => p.partnerId), [
    'default',
    'delta',
    'beta',
    'alpha',
    'gamma',
  ]);

  // default: preserves original input order
  assert.deepEqual(sortPartners({ ...baseCtx, sortBy: 'default' }).map((p) => p.partnerId), [
    'default',
    'gamma',
    'alpha',
    'beta',
    'delta',
  ]);
});

test('Group chat sorting supports updated, created, title, status while always preserving pinned partition on top', () => {
  const gPinOld = makeConv({ id: 'g-pin-old', title: 'Z 置顶', createdAt: '2026-12-01T08:00:00Z', updatedAt: '2026-12-05T08:00:00Z' });
  const gPinNew = makeConv({ id: 'g-pin-new', title: 'A 置顶', createdAt: '2026-12-03T08:00:00Z', updatedAt: '2026-12-05T09:00:00Z' });
  const gAwait = makeConv({ id: 'g-await', title: 'D 审批群', createdAt: '2026-12-02T08:00:00Z', updatedAt: '2026-12-05T10:00:00Z' });
  const gSubRun = makeConv({ id: 'g-sub', title: 'C 子任务群', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-05T11:00:00Z' });
  const gUnread = makeConv({ id: 'g-unread', title: 'B 未读群', createdAt: '2026-12-05T08:00:00Z', updatedAt: '2026-12-05T12:00:00Z' });

  const convs = [gPinOld, gPinNew, gAwait, gSubRun, gUnread];
  const ctx = {
    pinnedIds: new Set(['g-pin-old', 'g-pin-new']),
    activeConversationId: null,
    activeTurnsByScope: {},
    managedHarnessesByConv: { 'g-sub': [makeManagedRun('g-sub', 'run-1', 'running')] },
    permissionsByConv: { 'g-await': [makeTicket('g-await', 'req-1')] },
    messagesByScope: {
      [toScopeKey('g-unread', null)]: [
        makeMsg('g-unread', 1, '2026-12-05T15:00:00Z'),
        makeMsg('g-unread', 2, '2026-12-05T15:01:00Z'),
      ],
      [toScopeKey('g-pin-old', null)]: [makeMsg('g-pin-old', 1, '2026-12-05T16:00:00Z')],
    },
    lastReadSeqByConv: { 'g-unread': 0, 'g-pin-old': 1 },
  };

  // updated: pinned first (g-pin-old has msg at 16:00 > g-pin-new 09:00), then g-unread (15:01) > g-sub (11:00) > g-await (10:00)
  assert.deepEqual(sortGroupChats(convs, 'updated', ctx).map((c) => c.id), [
    'g-pin-old',
    'g-pin-new',
    'g-unread',
    'g-sub',
    'g-await',
  ]);

  // created: pinned first (g-pin-new 12-03 > g-pin-old 12-01), then g-unread > g-sub > g-await
  assert.deepEqual(sortGroupChats(convs, 'created', ctx).map((c) => c.id), [
    'g-pin-new',
    'g-pin-old',
    'g-unread',
    'g-sub',
    'g-await',
  ]);

  // title: pinned first (A 置顶 < Z 置顶), then B < C < D
  assert.deepEqual(sortGroupChats(convs, 'title', ctx).map((c) => c.id), [
    'g-pin-new',
    'g-pin-old',
    'g-unread',
    'g-sub',
    'g-await',
  ]);

  // status: pinned first (g-pin-old > g-pin-new by updated within idle), then awaiting (g-await) > running subagent (g-sub) > unread (g-unread)
  assert.deepEqual(sortGroupChats(convs, 'status', ctx).map((c) => c.id), [
    'g-pin-old',
    'g-pin-new',
    'g-await',
    'g-sub',
    'g-unread',
  ]);

  // Decoupling check: filterAndSortGroupChats and deriveSidebarGroupChats honor groupSortBy independently of options.sortBy
  const options = { ...createDefaultSidebarViewOptions(), sortBy: 'created' as const };
  const derived = deriveSidebarGroupChats({
    activeConvs: convs,
    options,
    groupSortBy: 'status',
    ...ctx,
  });
  assert.deepEqual(derived.groupChats.map((c) => c.id), ['g-pin-old', 'g-pin-new', 'g-await', 'g-sub', 'g-unread']);

  // Backwards-compatible fallback when groupSortBy is omitted
  const legacy = filterAndSortGroupChats({ conversations: convs, options, ...ctx });
  assert.deepEqual(legacy.map((c) => c.id), ['g-pin-new', 'g-pin-old', 'g-unread', 'g-sub', 'g-await']);
});

test('localStorage persistence updates partnerSortBy and groupSortBy independently and degrades safely on corrupt JSON', async () => {
  assert.equal(DEFAULT_PARTNER_SORT_BY, 'updated');
  assert.equal(DEFAULT_GROUP_CHAT_SORT_BY, 'updated');
  assert.equal(SIDEBAR_SECTION_SORT_STORAGE_KEY, 'mbot.sidebarSectionSort.v1');
  assert.deepEqual(readStoredSidebarSectionSort(), createDefaultSidebarSectionSort());

  await withIsolatedLocalStorage(() => {
    resetSidebarSectionSort();
    assert.deepEqual(getSidebarSectionSort(), { partnerSortBy: 'updated', groupSortBy: 'updated' });

    setPartnerSortBy('name');
    assert.deepEqual(getSidebarSectionSort(), { partnerSortBy: 'name', groupSortBy: 'updated' });

    setGroupSortBy('status');
    assert.deepEqual(getSidebarSectionSort(), { partnerSortBy: 'name', groupSortBy: 'status' });

    const raw = globalThis.localStorage.getItem(SIDEBAR_SECTION_SORT_STORAGE_KEY);
    assert.equal(raw, JSON.stringify({ partnerSortBy: 'name', groupSortBy: 'status' }));

    globalThis.localStorage.setItem(SIDEBAR_SECTION_SORT_STORAGE_KEY, '{not-valid-json');
    assert.deepEqual(readStoredSidebarSectionSort(), { partnerSortBy: 'updated', groupSortBy: 'updated' });

    assert.deepEqual(normalizeSidebarSectionSort({ partnerSortBy: 'invalid', groupSortBy: 'title' }), {
      partnerSortBy: 'updated',
      groupSortBy: 'title',
    });
    assert.deepEqual(normalizeSidebarSectionSort(['bad']), { partnerSortBy: 'updated', groupSortBy: 'updated' });
    resetSidebarSectionSort();
  });
});

test('PartnersRosterSection (expanded + collapsed 36px strip) and GroupChatsSection SSR reflect independent sort order & controls', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { PartnersRosterSection }, { GroupChatsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/PartnersRosterSection.tsx'),
    import('../src/features/sidebar/GroupChatsSection.tsx'),
  ]);

  const pZed = makePartner('zed', 'Zed 伙伴', '2026-12-05T12:00:00Z');
  const pAmy = makePartner('amy', 'Amy 伙伴', '2026-12-05T10:00:00Z');
  const partnersProps = {
    partners: [pZed, pAmy],
    sidebarWidth: 268,
    searchQuery: '',
    activeNav: 'chat' as const,
    activeConversationId: null,
    sortedConversations: [],
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    effectiveReadSeqByConv: {},
    onToggleCollapsed: () => undefined,
    onActivatePartner: () => undefined,
  };

  // Expanded + collapsed strip under 'updated': Zed (12:00) before Amy (10:00), with sort + add actions in header
  const expandedUpdated = renderToStaticMarkup(createElement(PartnersRosterSection, { ...partnersProps, collapsed: false, partnerSortBy: 'updated' }));
  assert.ok(expandedUpdated.includes('data-testid="partners-sort-btn"'));
  assert.ok(expandedUpdated.includes('data-testid="partners-add-btn"'));
  assert.ok(expandedUpdated.includes('aria-label="新建伙伴"'));
  assert.ok(expandedUpdated.indexOf('data-testid="partners-sort-btn"') < expandedUpdated.indexOf('data-testid="partners-add-btn"'));
  assert.ok(expandedUpdated.includes('aria-haspopup="menu"'));
  assert.ok(expandedUpdated.indexOf('Zed 伙伴') < expandedUpdated.indexOf('Amy 伙伴'));

  const stripUpdated = renderToStaticMarkup(createElement(PartnersRosterSection, { ...partnersProps, collapsed: true, partnerSortBy: 'updated' }));
  assert.ok(stripUpdated.includes('data-testid="partners-add-btn"'));
  assert.ok(stripUpdated.indexOf('aria-label="Zed 伙伴"') < stripUpdated.indexOf('aria-label="Amy 伙伴"'));

  // Expanded + collapsed strip under 'name': Amy before Zed
  const expandedName = renderToStaticMarkup(createElement(PartnersRosterSection, { ...partnersProps, collapsed: false, partnerSortBy: 'name' }));
  assert.ok(expandedName.includes('mbot-section-sort-btn--custom'));
  assert.ok(expandedName.indexOf('Amy 伙伴') < expandedName.indexOf('Zed 伙伴'));

  const stripName = renderToStaticMarkup(createElement(PartnersRosterSection, { ...partnersProps, collapsed: true, partnerSortBy: 'name' }));
  assert.ok(stripName.indexOf('aria-label="Amy 伙伴"') < stripName.indexOf('aria-label="Zed 伙伴"'));

  // GroupChatsSection: pinned stays above unpinned, header includes sort button alongside restore + new buttons
  const gPin = makeConv({ id: 'g-pin', title: 'Z 置顶群', updatedAt: '2026-12-05T08:00:00Z' });
  const gAlpha = makeConv({ id: 'g-alpha', title: 'Alpha 群', updatedAt: '2026-12-05T12:00:00Z' });
  const groupHtml = renderToStaticMarkup(
    createElement(GroupChatsSection, {
      groupChats: [gAlpha, gPin],
      collapsed: false,
      attention: { unreadCount: 0, runningCount: 0, awaitingCount: 0 },
      groupSortBy: 'title',
      onToggleCollapsed: () => undefined,
      onCreateGroup: () => undefined,
      onRestoreBundledGroups: () => undefined,
      pinnedSet: new Set(['g-pin']),
      searchQuery: '',
      partners: [pZed, pAmy],
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeNav: 'chat',
      activeConversationId: null,
      onSelect: () => undefined,
      onMarkRead: () => undefined,
      onRename: () => undefined,
    }),
  );
  assert.ok(groupHtml.includes('data-testid="group-chats-sort-btn"'));
  assert.ok(groupHtml.includes('data-testid="restore-bundled-groups-btn"'));
  assert.ok(groupHtml.includes('aria-label="新建群聊"'));
  assert.ok(groupHtml.indexOf('Z 置顶群') < groupHtml.indexOf('Alpha 群'));
});

function countLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
      ts.isCatchClause(n) || ts.isCaseClause(n)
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
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('T91 CSS tokens, SectionSortMenu wiring, AST budgets (<=500L, <=300L new modules, <=50L/fn, CC<=10), and D7 cleanliness hold', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
  const definedTokens = new Set(Array.from(tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  const sortCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sectionSortMenu.css'), 'utf8');
  assert.equal(sortCss.includes('backdrop-filter'), false);
  for (const match of sortCss.matchAll(/var\((--[a-zA-Z0-9-]+)/g)) {
    assert.ok(definedTokens.has(match[1]), `Undefined CSS token in sectionSortMenu.css: ${match[1]}`);
  }

  const menuSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SectionSortMenu.tsx'), 'utf8');
  assert.match(menuSrc, /createPortal/);
  assert.match(menuSrc, /role="menuitemradio"/);
  assert.match(menuSrc, /Escape/);
  assert.match(menuSrc, /stopPropagation/);
  assert.equal(menuSrc.includes('backdrop-filter'), false);

  const rosterSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/PartnersRosterSection.tsx'), 'utf8');
  assert.match(rosterSrc, /data-testid="partners-add-btn"/);
  assert.match(rosterSrc, /<CreatePartnerDialog/);
  assert.match(rosterSrc, /openPartnerSettingsDrawer/);

  const paneSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarPane.tsx'), 'utf8');
  assert.match(paneSrc, /useSidebarSectionSort/);
  assert.match(paneSrc, /groupSortBy/);

  const newModules = ['features/sidebar/sidebarSectionSort.ts', 'features/sidebar/SectionSortMenu.tsx'];
  for (const rel of newModules) {
    const lines = countLines(fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8'));
    assert.ok(lines <= 300, `${rel} must be <= 300 lines (got ${lines})`);
  }

  const allTouched = [
    ...newModules,
    'features/sidebar/sectionSortMenu.css',
    'features/sidebar/sidebarGroupChats.ts',
    'features/sidebar/PartnersRosterSection.tsx',
    'features/sidebar/GroupChatsSection.tsx',
    'features/sidebar/SidebarPane.tsx',
    'features/sidebar/index.ts',
  ];
  for (const rel of allTouched) {
    const abs = path.join(WEB_UI_SRC, rel);
    const src = fs.readFileSync(abs, 'utf8');
    assert.equal(src.includes('/Users/'), false, `${rel} must not contain absolute home paths`);
    assert.ok(countLines(src) <= 500, `${rel} must be <= 500 lines (got ${countLines(src)})`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkNode = (n: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(n), false, `${rel} must not use TypeScript enum`);
      if (ts.isFunctionDeclaration(n) && n.body) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
        const fnName = n.name?.text ?? '<anonymous>';
        assert.ok(end - start + 1 <= 50, `${rel}:${fnName} must be <= 50 lines (got ${end - start + 1})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }
});
