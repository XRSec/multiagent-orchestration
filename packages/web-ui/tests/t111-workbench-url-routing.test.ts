/**
 * Purpose: Comprehensive unit and AST budget tests for Track T111 workbench URL routing, refresh hydration, history sync, and deep-link anchoring.
 * Context: Verifies workbenchRouter.ts, deepLinks.ts, useWorkbenchUrlSync.ts, App.tsx, and useMobileBackStack.ts against all Section 5 DoD items.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t111-workbench-url-routing.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  SETTINGS_TAB_IDS,
  buildWorkbenchRouteUrl,
  hasAuthPairQuery,
  isSettingsTabId,
  parseWorkbenchRoute,
  stripWorkbenchRoutePath,
  type ParsedWorkbenchRoute,
} from '../src/utils/workbenchRouter.ts';
import {
  buildConversationDeepLink,
  buildMessageDeepLink,
  buildSubagentDeepLink,
  getPendingDeepLinkTarget,
  resolveShareableBaseUrl,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';
import {
  areWorkbenchRoutesEqual,
  computeWorkbenchRouteFromState,
  createWorkbenchUrlSyncController,
  type WorkbenchStoreAdapter,
  type WorkbenchWindowLike,
} from '../src/hooks/useWorkbenchUrlSync.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import { createInitialSubagentRouteState } from '../src/store/subagentRouteModel.ts';
import type { ConversationRecord, SettingsTabId, SubagentPaneEntry, WorkbenchNavTab } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

function makeConversation(id: string): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Conv ${id}`,
    replyMode: 'all',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  };
}

interface HistoryOp {
  readonly kind: 'push' | 'replace';
  readonly url: string;
}

function createMockBrowserHarness(initialUrl: string) {
  const parsed = new URL(initialUrl, 'https://mbot.local');
  const historyStack: { state: unknown; url: string }[] = [{ state: null, url: `${parsed.pathname}${parsed.search}` }];
  let cursor = 0;
  const ops: HistoryOp[] = [];
  const listeners = new Set<() => void>();

  const win: WorkbenchWindowLike = {
    location: {
      get pathname() {
        return new URL(historyStack[cursor]!.url, 'https://mbot.local').pathname;
      },
      get search() {
        return new URL(historyStack[cursor]!.url, 'https://mbot.local').search;
      },
    },
    history: {
      get state() {
        return historyStack[cursor]!.state;
      },
      pushState(data, _unused, url) {
        const nextUrl = String(url ?? '/');
        historyStack.splice(cursor + 1);
        historyStack.push({ state: data, url: nextUrl });
        cursor = historyStack.length - 1;
        ops.push({ kind: 'push', url: nextUrl });
      },
      replaceState(data, _unused, url) {
        const nextUrl = String(url ?? '/');
        historyStack[cursor] = { state: data, url: nextUrl };
        ops.push({ kind: 'replace', url: nextUrl });
      },
    },
    addEventListener(type, listener) {
      if (type === 'popstate') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') listeners.delete(listener);
    },
  };

  const back = () => {
    assert.ok(cursor > 0, 'Cannot go back past start of history stack');
    cursor -= 1;
    for (const l of listeners) l();
  };

  const forward = () => {
    assert.ok(cursor < historyStack.length - 1, 'Cannot go forward past end of history stack');
    cursor += 1;
    for (const l of listeners) l();
  };

  return {
    win,
    ops,
    get currentUrl() {
      return historyStack[cursor]!.url;
    },
    get stack() {
      return historyStack.map((e) => e.url);
    },
    back,
    forward,
  };
}

function createMockStore(initial?: Partial<DaemonState>): WorkbenchStoreAdapter & {
  setState(patch: Partial<DaemonState>): void;
} {
  let state: DaemonState = { ...createInitialDaemonState(), ...initial };
  return {
    getState: () => state,
    setState(patch) {
      state = { ...state, ...patch };
    },
    setActiveNav(tab: WorkbenchNavTab) {
      const nextTab = tab === 'partners' ? 'partners' : tab === 'routines' ? 'routines' : state.activeSettingsTab;
      state = { ...state, activeNav: tab, activeSettingsTab: nextTab };
    },
    openSettings(tab?: SettingsTabId) {
      state = { ...state, activeNav: 'settings', ...(tab ? { activeSettingsTab: tab } : {}) };
    },
    openNewCollaborationHome() {
      state = { ...state, activeNav: 'chat', activeConversationId: null, activeThreadId: null, openSubagentPanes: [] };
    },
    async selectConversation(id: string | null) {
      state = { ...state, activeConversationId: id, activeThreadId: null, openSubagentPanes: state.activeConversationId === id ? state.openSubagentPanes : [] };
    },
    async openThread(conversationId: string, threadId: string) {
      state = { ...state, activeConversationId: conversationId, activeThreadId: threadId };
    },
    closeThread() {
      state = { ...state, activeThreadId: null };
    },
    clearSubagentPanes() {
      state = { ...state, openSubagentPanes: [] };
    },
  };
}

function countCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      n !== fnNode &&
      (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n))
    ) {
      return;
    }
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isForStatement(n) ||
      ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n)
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
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T111 DoD 1: Canonical route codec round-trips and compatibility', () => {
  it('round-trips /, /chat/:convId with query params, all 10 /settings/:tab, and legacy routes', () => {
    assert.deepEqual(parseWorkbenchRoute('/'), { kind: 'home' });
    assert.equal(buildWorkbenchRouteUrl({ kind: 'home' }), '/');

    for (const tab of SETTINGS_TAB_IDS) {
      assert.equal(isSettingsTabId(tab), true);
      const parsed = parseWorkbenchRoute(`/settings/${tab}`);
      assert.deepEqual(parsed, { kind: 'settings', tab });
      assert.equal(buildWorkbenchRouteUrl(parsed), `/settings/${tab}`);
    }
    assert.equal(isSettingsTabId('nonexistent'), false);

    assert.deepEqual(parseWorkbenchRoute('/settings'), { kind: 'settings', tab: 'general' });
    assert.deepEqual(parseWorkbenchRoute('/settings/unknown-tab'), { kind: 'settings', tab: 'general' });
    assert.deepEqual(parseWorkbenchRoute('/settings/engines', '?sub=agy-pool'), { kind: 'settings', tab: 'engines', sub: 'agy-pool' });
    assert.equal(buildWorkbenchRouteUrl({ kind: 'settings', tab: 'engines', sub: 'agy-pool' }), '/settings/engines?sub=agy-pool');

    assert.deepEqual(parseWorkbenchRoute('/partners'), { kind: 'settings', tab: 'partners' });
    assert.deepEqual(parseWorkbenchRoute('/routines'), { kind: 'settings', tab: 'routines' });
    assert.deepEqual(parseWorkbenchRoute('/unknown/path'), { kind: 'home' });

    const chatRoute: ParsedWorkbenchRoute = {
      kind: 'chat',
      convId: 'conv/123',
      threadId: 'th_1',
      msgId: 'msg_2',
      subagentToolCallId: null,
      managedRunId: 'run_3',
      isCompanion: false,
    };
    const chatUrl = buildWorkbenchRouteUrl(chatRoute);
    assert.equal(chatUrl, '/chat/conv%2F123?thread=th_1&msg=msg_2&run=run_3');
    const urlObj = new URL(chatUrl, 'https://mbot.local');
    assert.deepEqual(parseWorkbenchRoute(urlObj.pathname, urlObj.search), chatRoute);

    // Companion, subagent, process, and legacy ?conv= compatibility
    assert.deepEqual(parseWorkbenchRoute('/chat/c1', '?subagent=companion'), {
      kind: 'chat', convId: 'c1', threadId: null, msgId: null, subagentToolCallId: null, managedRunId: null, isCompanion: true,
    });
    assert.deepEqual(parseWorkbenchRoute('/chat/c1', '?subagent=tc_9&process=proc_4'), {
      kind: 'chat', convId: 'c1', threadId: null, msgId: null, subagentToolCallId: 'tc_9', managedRunId: null, isCompanion: false, process: 'proc_4',
    });
    assert.deepEqual(parseWorkbenchRoute('/', '?conv=legacy_1&thread=th_9&msg=m_8'), {
      kind: 'chat', convId: 'legacy_1', threadId: 'th_9', msgId: 'm_8', subagentToolCallId: null, managedRunId: null, isCompanion: false,
    });
  });
});

describe('T111 DoD 2 & 3: Deep-link root anchoring and ?pair= guard', () => {
  it('strips workbench route suffixes without breaking /mbot/, /app, /only-path and prevents nested deep links', () => {
    assert.equal(stripWorkbenchRoutePath('/settings/callbacks'), '/');
    assert.equal(stripWorkbenchRoutePath('/settings'), '/');
    assert.equal(stripWorkbenchRoutePath('/chat/conv_a'), '/');
    assert.equal(stripWorkbenchRoutePath('/chat'), '/');
    assert.equal(stripWorkbenchRoutePath('/partners'), '/');
    assert.equal(stripWorkbenchRoutePath('/routines'), '/');
    assert.equal(stripWorkbenchRoutePath('/mbot/settings/callbacks'), '/mbot/');
    assert.equal(stripWorkbenchRoutePath('/mbot/chat/conv_a'), '/mbot/');
    assert.equal(stripWorkbenchRoutePath('/'), '/');
    assert.equal(stripWorkbenchRoutePath('/mbot/'), '/mbot/');
    assert.equal(stripWorkbenchRoutePath('/app'), '/app');
    assert.equal(stripWorkbenchRoutePath('/only-path'), '/only-path');
    assert.equal(stripWorkbenchRoutePath(''), '');

    assert.equal(
      resolveShareableBaseUrl({ connectionMode: 'local', windowOrigin: 'https://mbot.local', windowPathname: '/settings/callbacks' }),
      'https://mbot.local/',
    );
    assert.equal(
      resolveShareableBaseUrl({ connectionMode: 'local', windowOrigin: 'https://mbot.local', windowPathname: '/mbot/chat/conv_a' }),
      'https://mbot.local/mbot/',
    );
    assert.equal(buildConversationDeepLink('conv_b', 'https://mbot.local', '/settings/callbacks'), 'https://mbot.local/?conv=conv_b');
    assert.equal(
      buildMessageDeepLink({ conversationId: 'conv_b', messageId: 'm1' }, 'https://mbot.local', '/chat/conv_a'),
      'https://mbot.local/?conv=conv_b&msg=m1',
    );
    assert.equal(
      buildSubagentDeepLink({ conversationId: 'conv_b', managedRunId: 'run_1' }, 'https://mbot.local', '/chat/conv_a'),
      'https://mbot.local/?conv=conv_b&run=run_1',
    );
  });

  it('detects ?pair= and blocks initial hydration, outbound sync, and popstate from clobbering pairing links', () => {
    assert.equal(hasAuthPairQuery('?pair=abc123'), true);
    assert.equal(hasAuthPairQuery('?foo=1&pair=code_9'), true);
    assert.equal(hasAuthPairQuery('?pair='), false);
    assert.equal(hasAuthPairQuery('?conv=c1'), false);
    assert.equal(hasAuthPairQuery(''), false);

    const browser = createMockBrowserHarness('/?pair=pair_5min');
    const store = createMockStore();
    const ctrl = createWorkbenchUrlSyncController({ win: browser.win, store });
    ctrl.hydrateInitial();
    store.openSettings('callbacks');
    ctrl.syncOnStoreChange();
    assert.equal(browser.currentUrl, '/?pair=pair_5min');
    assert.equal(browser.ops.length, 0);

    const switcherBrowser = createMockBrowserHarness('/?shell=switcher&offline=http%3A%2F%2F10.0.0.1');
    const switcherCtrl = createWorkbenchUrlSyncController({ win: switcherBrowser.win, store: createMockStore() });
    switcherCtrl.hydrateInitial();
    switcherCtrl.syncOnStoreChange();
    assert.equal(switcherBrowser.currentUrl, '/?shell=switcher&offline=http%3A%2F%2F10.0.0.1');
    assert.equal(switcherBrowser.ops.length, 0);
  });
});

describe('T111 DoD 4 & 5: Initial hydration, outbound sync, and popstate round-trip', () => {
  it('keeps Home (/) on refresh even when bootstrap auto-selects conversations[0]', () => {
    const homeBrowser = createMockBrowserHarness('/');
    const homeStore = createMockStore({ conversations: [], activeConversationId: null });
    const homeCtrl = createWorkbenchUrlSyncController({ win: homeBrowser.win, store: homeStore });
    homeCtrl.hydrateInitial();
    // Simulate daemonSse executeBootstrapSequence auto-selecting conversations[0]
    homeStore.setState({ conversations: [makeConversation('conv_1'), makeConversation('conv_2')], activeConversationId: 'conv_1' });
    homeCtrl.syncOnStoreChange();
    assert.equal(homeStore.getState().activeConversationId, null);
    assert.equal(homeBrowser.currentUrl, '/');
    assert.equal(homeBrowser.ops.length, 0);

    // Subsequent explicit user selection navigates to /chat/conv_1
    void homeStore.selectConversation('conv_1');
    homeCtrl.syncOnStoreChange();
    assert.equal(homeBrowser.currentUrl, '/chat/conv_1');
    assert.deepEqual(homeBrowser.ops, [{ kind: 'push', url: '/chat/conv_1' }]);
  });
  it('hydrates /settings/callbacks immediately, holds /chat/conv_1 until loaded, canonicalizes /?conv=, and falls back on deleted conv', async () => {
    setPendingDeepLinkTarget(null);
    // 1. Settings immediate hydration (without waiting for conversations)
    const settingsBrowser = createMockBrowserHarness('/settings/callbacks');
    const settingsStore = createMockStore({ conversations: [] });
    const settingsCtrl = createWorkbenchUrlSyncController({ win: settingsBrowser.win, store: settingsStore });
    settingsCtrl.hydrateInitial();
    assert.equal(settingsStore.getState().activeNav, 'settings');
    assert.equal(settingsStore.getState().activeSettingsTab, 'callbacks');
    settingsCtrl.syncOnStoreChange();
    assert.equal(settingsBrowser.currentUrl, '/settings/callbacks');
    assert.equal(settingsBrowser.ops.length, 0);

    // 2. Bare /settings canonicalizes via replaceState
    const bareSettingsBrowser = createMockBrowserHarness('/settings');
    const bareStore = createMockStore();
    const bareCtrl = createWorkbenchUrlSyncController({ win: bareSettingsBrowser.win, store: bareStore });
    bareCtrl.hydrateInitial();
    assert.equal(bareStore.getState().activeNav, 'settings');
    assert.equal(bareStore.getState().activeSettingsTab, 'general');
    assert.deepEqual(bareSettingsBrowser.ops, [{ kind: 'replace', url: '/settings/general' }]);

    // 3. /chat/conv_1 waits for conversations without clobbering URL to /
    const chatBrowser = createMockBrowserHarness('/chat/conv_1?thread=th_2&msg=m_9');
    const chatStore = createMockStore({ conversations: [], connectionStatus: 'connecting' });
    const chatCtrl = createWorkbenchUrlSyncController({ win: chatBrowser.win, store: chatStore });
    chatCtrl.hydrateInitial();
    chatCtrl.syncOnStoreChange();
    assert.equal(chatBrowser.currentUrl, '/chat/conv_1?thread=th_2&msg=m_9');
    assert.equal(chatBrowser.ops.length, 0);

    // Conversations arrive -> activates conv_1 + thread th_2
    chatStore.setState({ conversations: [makeConversation('conv_1')], connectionStatus: 'connected' });
    chatCtrl.syncOnStoreChange();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(chatStore.getState().activeConversationId, 'conv_1');
    assert.equal(chatStore.getState().activeThreadId, 'th_2');
    assert.equal(getPendingDeepLinkTarget()?.msgId, 'm_9');
    assert.equal(chatBrowser.currentUrl, '/chat/conv_1?thread=th_2&msg=m_9');

    // 4. Legacy /?conv=conv_1 canonicalizes via replaceState
    const legacyBrowser = createMockBrowserHarness('/?conv=conv_1');
    const legacyStore = createMockStore({ conversations: [makeConversation('conv_1')] });
    const legacyCtrl = createWorkbenchUrlSyncController({ win: legacyBrowser.win, store: legacyStore });
    legacyCtrl.hydrateInitial();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(legacyStore.getState().activeConversationId, 'conv_1');
    assert.deepEqual(legacyBrowser.ops, [{ kind: 'replace', url: '/chat/conv_1' }]);

    // 5. Deleted conversation fallback when connected
    const deletedBrowser = createMockBrowserHarness('/chat/conv_deleted');
    const deletedStore = createMockStore({ conversations: [makeConversation('conv_1')], connectionStatus: 'connected' });
    const deletedCtrl = createWorkbenchUrlSyncController({ win: deletedBrowser.win, store: deletedStore });
    deletedCtrl.hydrateInitial();
    deletedCtrl.syncOnStoreChange();
    assert.equal(deletedStore.getState().activeConversationId, null);
    assert.equal(deletedBrowser.currentUrl, '/');
    assert.deepEqual(deletedBrowser.ops, [{ kind: 'replace', url: '/' }]);

    // 6. Pure-client hidden-tab redirect uses replaceState
    const hiddenBrowser = createMockBrowserHarness('/settings/daemon');
    const hiddenStore = createMockStore({ activeNav: 'settings', activeSettingsTab: 'daemon' });
    const hiddenCtrl = createWorkbenchUrlSyncController({
      win: hiddenBrowser.win,
      store: hiddenStore,
      isHiddenSettingsTab: (tab) => tab === 'daemon',
    });
    hiddenCtrl.hydrateInitial();
    hiddenStore.openSettings('remote');
    hiddenCtrl.syncOnStoreChange();
    assert.deepEqual(hiddenBrowser.ops, [{ kind: 'replace', url: '/settings/remote' }]);
    setPendingDeepLinkTarget(null);
  });

  it('pushes history on store navigation and restores Home, Chat, and Settings on popstate without loops', async () => {
    setPendingDeepLinkTarget(null);
    const browser = createMockBrowserHarness('/');
    const convA = makeConversation('conv_a');
    const convB = makeConversation('conv_b');
    const store = createMockStore({ conversations: [convA, convB], connectionStatus: 'connected' });
    let subagentState = createInitialSubagentRouteState();
    const ctrl = createWorkbenchUrlSyncController({
      win: browser.win,
      store,
      getSubagentState: () => subagentState,
    });
    const onPop = () => ctrl.handlePopState();
    browser.win.addEventListener('popstate', onPop);

    ctrl.hydrateInitial();
    await store.selectConversation('conv_a');
    ctrl.syncOnStoreChange();
    await store.selectConversation('conv_b');
    ctrl.syncOnStoreChange();
    store.openSettings('callbacks');
    ctrl.syncOnStoreChange();
    store.openSettings('engines');
    ctrl.syncOnStoreChange();

    assert.deepEqual(browser.stack, ['/', '/chat/conv_a', '/chat/conv_b', '/settings/callbacks', '/settings/engines']);

    // Same-URL popstate (e.g. mobile overlay dismissal) is a clean no-op
    const pane: SubagentPaneEntry = {
      paneId: 'p1', conversationId: 'conv_b', threadId: null, rootToolCallId: 'tc_1',
      pathToolCallIds: ['tc_1'], depth: 1, roleLabel: 'Worker',
    };
    const sameRoute = computeWorkbenchRouteFromState(store.getState(), subagentState);
    assert.equal(areWorkbenchRoutesEqual(sameRoute, parseWorkbenchRoute('/settings/engines')), true);

    // Pop back: /settings/engines -> /settings/callbacks -> /chat/conv_b -> /chat/conv_a -> /
    browser.back();
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeNav, 'settings');
    assert.equal(store.getState().activeSettingsTab, 'callbacks');
    assert.equal(browser.ops.length, 4); // No duplicate pushState!

    browser.back();
    await new Promise((r) => setTimeout(r, 0));
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeNav, 'chat');
    assert.equal(store.getState().activeConversationId, 'conv_b');
    assert.equal(browser.ops.length, 4);

    // Open subagent pane and verify outbound route includes ?subagent=tc_1
    store.setState({ openSubagentPanes: [pane] });
    subagentState = { visibleByConv: { conv_b: true }, rememberedPanesByConv: { conv_b: [pane] } };
    ctrl.syncOnStoreChange();
    assert.equal(browser.currentUrl, '/chat/conv_b?subagent=tc_1');

    browser.back();
    await new Promise((r) => setTimeout(r, 0));
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeConversationId, 'conv_b');
    assert.equal(store.getState().openSubagentPanes.length, 0);

    browser.back();
    await new Promise((r) => setTimeout(r, 0));
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeConversationId, 'conv_a');

    browser.back();
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeConversationId, null);
    assert.equal(store.getState().activeNav, 'chat');

    browser.forward();
    await new Promise((r) => setTimeout(r, 0));
    ctrl.syncOnStoreChange();
    assert.equal(store.getState().activeConversationId, 'conv_a');
    browser.win.removeEventListener('popstate', onPop);
    setPendingDeepLinkTarget(null);
  });
});

describe('T111 DoD 6: AST, line/complexity, erasableSyntaxOnly, and D7 budgets', () => {
  it('enforces file line budgets, <= 50L functions, CC <= 10, erasableSyntaxOnly, D7, and zero forbidden imports', () => {
    const fileBudgets: readonly [string, number][] = [
      ['src/utils/workbenchRouter.ts', 220],
      ['src/utils/deepLinks.ts', 320],
      ['src/hooks/useWorkbenchUrlSync.ts', 220],
      ['src/App.tsx', 460],
      ['src/features/sidebar/useMobileBackStack.ts', 160],
    ];

    for (const [rel, maxLines] of fileBudgets) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lineCount = content.split('\n').length;
      assert.ok(lineCount <= maxLines, `${rel} has ${lineCount} lines (budget <= ${maxLines})`);
      assert.ok(lineCount <= 500, `${rel} exceeded 500L`);

      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden constructor parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = endLine - startLine + 1;
          assert.ok(fnLines <= 50, `Function in ${rel}:${startLine + 1} is ${fnLines}L (> 50L)`);
          const cc = countCyclomaticComplexity(node);
          assert.ok(cc <= 10, `Function in ${rel}:${startLine + 1} has CC=${cc} (> 10)`);
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }

    const routerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'utils/workbenchRouter.ts'), 'utf8');
    assert.equal(/\bfrom\s+['"]react['"]/.test(routerSrc), false);
    assert.equal(/\bfrom\s+['"]\.\.\/store\//.test(routerSrc), false);
    assert.equal(/\bwindow\b|\bdocument\b/.test(routerSrc), false);
  });
});
