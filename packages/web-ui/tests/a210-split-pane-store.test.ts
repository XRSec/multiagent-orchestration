/**
 * Purpose: Comprehensive unit & AST-budget tests for A-210 Wave 1 split-pane model, store bridges, and singleton isolation.
 * Context: Verifies flat 2-pane Left/Right transitions, subagent Right/Full-page handoffs, LRU pinning, quote/read/find/notify/F6 isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a210-split-pane-store.test.ts`.
 * Prerequisites: node:test, node:assert/strict, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH,
  SPLIT_PANE_MIN_WIDTH_PX,
  SPLIT_PANE_RATIO_DEFAULT,
  SPLIT_PANE_RATIO_MAX,
  SPLIT_PANE_RATIO_MIN,
  applyCloseSplitSlot,
  applyFocusSplitSlot,
  applyOpenConversationInSplit,
  applyOpenSubagentInSplit,
  applyReconcileSplitWithConversations,
  applySelectConversationFromSidebar,
  applySwapSplitPanes,
  clampSplitRatio,
  createInitialSplitPaneState,
  getConversationSplitSlot,
  getFocusedConversationId,
  getVisibleConversationIds,
  isSplitActive,
  isSubagentOpenInRightSplit,
  registerSplitVisibilityProvider,
} from '../src/store/splitPaneModel.ts';
import {
  SPLIT_PANE_RATIO_STORAGE_KEY,
  createSplitPaneStore,
  splitPaneStore,
} from '../src/store/splitPaneStore.ts';
import { createDaemonStore, getDaemonStoreNavCapability, type DaemonState } from '../src/store/daemonStore.ts';
import { createInitialDaemonState } from '../src/store/daemonState.ts';
import {
  evictInactiveScopeMemory,
  registerExtraProtectedScopesProvider,
} from '../src/store/scopeMemoryLru.ts';
import {
  applyForegroundReadForEnvelope,
  markActiveForegroundConversationRead,
} from '../src/store/conversationReadState.ts';
import {
  SplitPaneFocusContext,
  useSplitPaneContext,
  useSplitPaneFocus,
} from '../src/features/split-pane/splitPaneFocusContext.ts';
import {
  addQuote,
  clearQuotes,
  consumeQuotes,
  getComposerQuotes,
  registerDefaultQuoteScopeProvider,
} from '../src/features/composer/composerQuoteStore.ts';
import { resolveChatFindTargetScope } from '../src/features/chat/chatFindBus.ts';
import { collectWorkbenchLandmarks } from '../src/features/chat/landmarkFocusCycle.ts';
import { collectAttentionItems } from '../src/features/attention/attentionInboxModel.ts';
import { dispatchNotificationForStreamEnvelope } from '../src/utils/notificationDispatcher.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type SubagentPaneEntry,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

function makeSubagentEntry(convId: string, id: string, depth = 1, pathIds?: string[]): SubagentPaneEntry {
  return {
    paneId: `pane-${id}`,
    conversationId: convId,
    threadId: null,
    rootToolCallId: pathIds?.[0] ?? id,
    pathToolCallIds: pathIds ?? [id],
    depth,
    roleLabel: `Worker-${id}`,
  };
}

function makeConv(id: string, trashedAt: string | null = null): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Chat ${id}`,
    replyMode: 'lead',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    trashedAt,
  };
}

function makeMsg(convId: string, seq: number, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    rowId: seq,
    id: `m-${convId}-${seq}`,
    streamSeq: seq,
    conversationId: convId,
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: `Reply ${seq}`,
    mentions: [],
    meta,
    createdAt: '2026-12-31T00:01:00.000Z',
  };
}

describe('A-210 pure splitPaneModel state transitions', () => {
  it('enforces ratio bounds and initial defaults', () => {
    assert.equal(SPLIT_PANE_MIN_VIEWPORT_WIDTH, 900);
    assert.equal(SPLIT_PANE_MIN_WIDTH_PX, 340);
    assert.equal(clampSplitRatio(Number.NaN), SPLIT_PANE_RATIO_DEFAULT);
    assert.equal(clampSplitRatio(0.1), SPLIT_PANE_RATIO_MIN);
    assert.equal(clampSplitRatio(0.95), SPLIT_PANE_RATIO_MAX);
    assert.equal(clampSplitRatio(0.62), 0.62);

    const init = createInitialSplitPaneState(0.42);
    assert.deepEqual(init, {
      enabled: false,
      leftConversationId: null,
      rightPane: null,
      focusedSlot: 'left',
      leftRatio: 0.42,
    });
    assert.equal(isSplitActive(init), false);
    assert.deepEqual(getVisibleConversationIds(init), []);
  });

  it('opens conversation in right split, prevents duplicates, and swaps L<->R cleanly', () => {
    const s0 = createInitialSplitPaneState();
    // Splitting active conversation with itself stays single
    assert.equal(applyOpenConversationInSplit(s0, 'c1', 'c1'), s0);

    // Unsplit c1 -> split c2 to right
    const s1 = applyOpenConversationInSplit(s0, 'c1', 'c2');
    assert.equal(isSplitActive(s1), true);
    assert.equal(s1.leftConversationId, 'c1');
    assert.deepEqual(s1.rightPane, { kind: 'conversation', conversationId: 'c2' });
    assert.equal(s1.focusedSlot, 'right');
    assert.equal(getFocusedConversationId(s1), 'c2');
    assert.deepEqual(getVisibleConversationIds(s1), ['c1', 'c2']);
    assert.equal(getConversationSplitSlot(s1, 'c1'), 'left');
    assert.equal(getConversationSplitSlot(s1, 'c2'), 'right');
    assert.equal(getConversationSplitSlot(s1, 'c3'), null);

    // Duplicate open without preferredSlot just focuses existing slot
    const s2 = applyOpenConversationInSplit(s1, 'c2', 'c1');
    assert.equal(s2.focusedSlot, 'left');
    assert.equal(s2.leftConversationId, 'c1');

    // Preferred left with right conv swaps slots instead of duplicating
    const s3 = applyOpenConversationInSplit(s2, 'c1', 'c2', 'left');
    assert.equal(s3.leftConversationId, 'c2');
    assert.deepEqual(s3.rightPane, { kind: 'conversation', conversationId: 'c1' });
    assert.equal(s3.focusedSlot, 'left');

    // Swap panes preserves focused conversation
    const s4 = applySwapSplitPanes(s3);
    assert.equal(s4.leftConversationId, 'c1');
    assert.deepEqual(s4.rightPane, { kind: 'conversation', conversationId: 'c2' });
    assert.equal(s4.focusedSlot, 'right');
    assert.equal(getFocusedConversationId(s4), 'c2');
  });

  it('supports single-pane preferred left/right slots and preserves same-conversation no-op', () => {
    const initial = createInitialSplitPaneState();
    const left = applyOpenConversationInSplit(initial, 'c1', 'c2', 'left');
    assert.equal(left.enabled, true);
    assert.equal(left.leftConversationId, 'c2');
    assert.deepEqual(left.rightPane, { kind: 'conversation', conversationId: 'c1' });
    assert.equal(left.focusedSlot, 'left');

    const right = applyOpenConversationInSplit(initial, 'c1', 'c2', 'right');
    assert.equal(right.leftConversationId, 'c1');
    assert.deepEqual(right.rightPane, { kind: 'conversation', conversationId: 'c2' });
    assert.equal(right.focusedSlot, 'right');
    assert.equal(applyOpenConversationInSplit(initial, 'c1', 'c1'), initial);
    assert.equal(applyOpenConversationInSplit(left, 'c2', 'c2', 'left').focusedSlot, 'left');
  });

  it('routes sidebar selection: single_select, focus_existing, and replace_focused (including replacing right subagent)', () => {
    const s0 = createInitialSplitPaneState();
    assert.equal(applySelectConversationFromSidebar(s0, 'c1', 'c2').action, 'single_select');

    const s1 = applyOpenConversationInSplit(s0, 'c1', 'c2');
    const focusLeft = applySelectConversationFromSidebar(s1, 'c2', 'c1');
    assert.equal(focusLeft.action, 'focus_existing');
    assert.equal(focusLeft.nextState.focusedSlot, 'left');

    const replaceLeft = applySelectConversationFromSidebar(focusLeft.nextState, 'c1', 'c3');
    assert.equal(replaceLeft.action, 'replace_focused');
    assert.equal(replaceLeft.nextState.leftConversationId, 'c3');
    assert.deepEqual(replaceLeft.nextState.rightPane, { kind: 'conversation', conversationId: 'c2' });

    // Open subagent in right split, then select c4 from sidebar -> replaces right subagent
    const withSub = applyOpenSubagentInSplit(replaceLeft.nextState, 'c3', makeSubagentEntry('c3', 'tc1', 1));
    assert.equal(withSub.focusedSlot, 'right');
    assert.equal(withSub.rightPane?.kind, 'subagent');
    const replaceSub = applySelectConversationFromSidebar(withSub, 'c3', 'c4');
    assert.equal(replaceSub.action, 'replace_focused');
    assert.deepEqual(replaceSub.nextState.rightPane, { kind: 'conversation', conversationId: 'c4' });
  });

  it('manages subagent lineage in right split, prevents swap, and collapses/reconciles safely', () => {
    const rootSub = makeSubagentEntry('c1', 'root-tc', 1, ['root-tc']);
    const childSub = makeSubagentEntry('c1', 'child-tc', 2, ['root-tc', 'child-tc']);

    const s1 = applyOpenSubagentInSplit(createInitialSplitPaneState(), 'c1', rootSub);
    assert.equal(s1.leftConversationId, 'c1');
    assert.equal(s1.focusedSlot, 'right');
    assert.equal(isSubagentOpenInRightSplit(s1, 'c1', 'root-tc'), true);
    assert.equal(isSubagentOpenInRightSplit(s1, 'c2', 'root-tc'), false);

    // Swap is a no-op when rightPane is a subagent
    assert.equal(applySwapSplitPanes(s1), s1);

    // Nested depth stacks cleanly on lineage
    const s2 = applyOpenSubagentInSplit(s1, 'c1', childSub);
    assert.equal(s2.rightPane?.kind, 'subagent');
    if (s2.rightPane?.kind === 'subagent') {
      assert.deepEqual(s2.rightPane.lineage.map((p) => p.paneId), ['pane-root-tc', 'pane-child-tc']);
    }
    assert.equal(isSubagentOpenInRightSplit(s2, 'c1', 'child-tc'), true);

    // Closing left on subagent split preserves parentConversationId
    const closeLeftSub = applyCloseSplitSlot(s2, 'left');
    assert.equal(isSplitActive(closeLeftSub), false);
    assert.equal(closeLeftSub.leftConversationId, 'c1');

    // Closing left on 2-conversation split promotes right conversation
    const twoConv = applyOpenConversationInSplit(createInitialSplitPaneState(), 'c1', 'c2');
    const closeLeft = applyCloseSplitSlot(twoConv, 'left');
    assert.equal(closeLeft.leftConversationId, 'c2');
    assert.equal(isSplitActive(closeLeft), false);

    // Closing right on 2-conversation split keeps left conversation
    const closeRight = applyCloseSplitSlot(twoConv, 'right');
    assert.equal(closeRight.leftConversationId, 'c1');

    // Reconcile missing/deleted conversations
    const healedLeftDeleted = applyReconcileSplitWithConversations(twoConv, new Set(['c2']));
    assert.equal(isSplitActive(healedLeftDeleted), false);
    assert.equal(healedLeftDeleted.leftConversationId, 'c2');

    const healedRightDeleted = applyReconcileSplitWithConversations(twoConv, new Set(['c1']));
    assert.equal(isSplitActive(healedRightDeleted), false);
    assert.equal(healedRightDeleted.leftConversationId, 'c1');

    const healedBothDeleted = applyReconcileSplitWithConversations(twoConv, new Set(['c9']));
    assert.equal(healedBothDeleted.leftConversationId, null);
  });
});

describe('A-210 splitPaneStore + daemonStore bridge & ratio persistence', () => {
  it('maintains Core Invariant, hydrates focused pane, promotes/demotes subagents, and auto-reconciles trashed convs', async (t) => {
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const storeMap = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v); },
        removeItem: (k: string) => { storeMap.delete(k); },
      },
    });
    const hydratedIds: string[] = [];
    const ds = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4310',
      createClient: () => ({
        baseUrl: 'http://127.0.0.1:4310',
        listThreads: async () => [],
        listTaskHandoffs: async () => [],
        listMessages: async () => [],
        listMessagesPage: async (input: { conversationId: string }) => {
          hydratedIds.push(input.conversationId);
          return { messages: [makeMsg(input.conversationId, 1)], hasMore: false, oldestRowId: 1, newestRowId: 1 };
        },
      }) as never,
    });
    const sp = createSplitPaneStore({ daemonStore: ds, bindGlobalBridges: false });
    t.after(() => {
      sp.dispose();
      ds.disconnectSse();
      if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });

    getDaemonStoreNavCapability(ds)?.setState((prev) => ({
      ...prev,
      conversations: [makeConv('c1'), makeConv('c2'), makeConv('c3')],
      activeConversationId: 'c1',
    }));

    await sp.openConversationInSplit('c2');
    assert.equal(ds.getState().activeConversationId, 'c2');
    assert.equal(sp.getFocusedConversationId(), 'c2');
    assert.equal(hydratedIds.includes('c2'), true);

    await sp.focusSlot('left');
    assert.equal(ds.getState().activeConversationId, 'c1');
    assert.equal(sp.isSplitActive(), true);

    const sidebarRes = await sp.selectConversationRespectingSplit('c3');
    assert.equal(sidebarRes, 'replace_focused');
    assert.equal(sp.getState().leftConversationId, 'c3');
    assert.equal(ds.getState().activeConversationId, 'c3');

    // Persist clamped ratio
    sp.setLeftRatio(0.64);
    assert.equal(storeMap.get(SPLIT_PANE_RATIO_STORAGE_KEY), '0.64');

    // Full-page subagent -> Right Split -> Full-page promotion
    const entry = makeSubagentEntry('c3', 'tc-sub', 1);
    ds.openSubagentPane(entry);
    assert.equal(ds.getState().openSubagentPanes.length, 1);
    await sp.openConversationInSplit('c2');
    assert.equal(ds.getState().openSubagentPanes.length, 0);
    ds.openSubagentPane(entry);
    sp.moveFullPageSubagentToRightSplit();
    assert.equal(ds.getState().openSubagentPanes.length, 0);
    assert.equal(sp.getState().rightPane?.kind, 'subagent');
    assert.equal(ds.getState().activeConversationId, 'c3');

    await sp.promoteRightSubagentToFullPage();
    assert.equal(sp.isSplitActive(), false);
    assert.equal(ds.getState().openSubagentPanes.length, 1);
    assert.equal(ds.getState().openSubagentPanes[0]?.paneId, 'pane-tc-sub');

    // Auto-reconcile when right conversation is trashed
    await sp.openConversationInSplit('c2');
    assert.equal(sp.isSplitActive(), true);
    getDaemonStoreNavCapability(ds)?.setState((prev) => ({
      ...prev,
      conversations: [makeConv('c3'), makeConv('c2', '2026-12-31T01:00:00.000Z')],
    }));
    assert.equal(sp.isSplitActive(), false);
    assert.equal(sp.getState().leftConversationId, 'c3');
    assert.equal(ds.getState().activeConversationId, 'c3');
  });
});

describe('A-210 singleton seam isolation across split panes', () => {
  it('scopeMemoryLru protects secondary split pane from eviction and trajectory compaction', (t) => {
    const bigStr = 'X'.repeat(3000);
    let state = createInitialDaemonState();
    state = { ...state, activeConversationId: 'conv-left', activeThreadId: null };
    const unreg = registerExtraProtectedScopesProvider(() => ({
      conversationIds: ['conv-right'],
      scopeKeys: [toScopeKey('conv-right', null)],
    }));
    t.after(unreg);

    for (const cid of ['conv-right', 'conv-cold-1', 'conv-cold-2', 'conv-left']) {
      const sk = toScopeKey(cid, null);
      const msg = makeMsg(cid, 1, { trajectory: { thinking: bigStr, toolCalls: [] } });
      state = {
        ...state,
        messagesByScope: { ...state.messagesByScope, [sk]: [msg] },
        blackboardByConv: { ...state.blackboardByConv, [cid]: { digests: [] } as never },
      };
      state = evictInactiveScopeMemory(state, sk, 2);
    }

    assert.ok(state.messagesByScope[toScopeKey('conv-right', null)], 'Secondary split pane must survive LRU eviction');
    assert.ok(state.blackboardByConv['conv-right'], 'Secondary split pane conversation metadata must be retained');
    const rightThinking = (state.messagesByScope[toScopeKey('conv-right', null)]?.[0]?.meta?.trajectory as { thinking: string }).thinking;
    assert.equal(rightThinking.length, 3000, 'Secondary split pane trajectory must not be pruned');
  });

  it('composerQuoteStore isolates quotes per scope and resolves via default quote scope provider', (t) => {
    const s1 = toScopeKey('c1', null);
    const s2 = toScopeKey('c2', null);
    let activeScope = s1;
    const unreg = registerDefaultQuoteScopeProvider(() => activeScope);
    t.after(() => {
      unreg();
      clearQuotes(s1);
      clearQuotes(s2);
    });

    addQuote({ path: 'src/a.ts', startLine: 1, endLine: 2, language: 'ts', snippet: 'a' });
    activeScope = s2;
    addQuote({ path: 'src/b.ts', startLine: 3, endLine: 4, language: 'ts', snippet: 'b' });

    assert.equal(getComposerQuotes(s1).length, 1);
    assert.equal(getComposerQuotes(s1)[0]?.path, 'src/a.ts');
    assert.equal(getComposerQuotes(s2).length, 1);
    assert.equal(getComposerQuotes(s2)[0]?.path, 'src/b.ts');

    const consumed2 = consumeQuotes();
    assert.equal(consumed2.length, 1);
    assert.equal(getComposerQuotes(s2).length, 0);
    assert.equal(getComposerQuotes(s1).length, 1);
  });

  it('suppresses unread state, attention unread replies, and desktop notifications for all visible split panes', async (t) => {
    const unregVis = registerSplitVisibilityProvider(() => ['c1', 'c2']);
    t.after(unregVis);

    const envC1: DaemonStreamEnvelope = {
      seq: 10,
      conversationId: 'c1',
      threadId: null,
      timestamp: '2026-12-31T00:01:00.000Z',
      payload: { type: 'message_created', message: makeMsg('c1', 10) },
    };
    const baseState: DaemonState = {
      ...createInitialDaemonState(),
      activeNav: 'chat',
      activeConversationId: 'c2',
      conversations: [makeConv('c1'), makeConv('c2'), makeConv('c3')],
      messagesByScope: {
        [toScopeKey('c1', null)]: [makeMsg('c1', 10)],
        [toScopeKey('c3', null)]: [makeMsg('c3', 11)],
      },
      lastReadSeqByConv: { c1: 0, c2: 0, c3: 0 },
    };

    const afterRead = applyForegroundReadForEnvelope(baseState, envC1, () => true);
    assert.equal(afterRead.lastReadSeqByConv.c1, 10);

    let committedState: DaemonState = baseState;
    markActiveForegroundConversationRead(
      () => committedState,
      (updater) => { committedState = updater(committedState); },
    );
    assert.equal(committedState.lastReadSeqByConv.c1, 10);

    const attention = collectAttentionItems({
      conversations: baseState.conversations,
      partners: [],
      activeConversationId: 'c2',
      permissionsByConv: {},
      messagesByScope: baseState.messagesByScope,
      lastReadSeqByConv: { c1: 0, c2: 0, c3: 0 },
    });
    assert.equal(attention.some((i) => i.kind === 'unread_reply' && i.conversationId === 'c1'), false);
    assert.equal(attention.some((i) => i.kind === 'unread_reply' && i.conversationId === 'c3'), true);

    const toasts: string[] = [];
    const notifyEnv = (convId: string): DaemonStreamEnvelope => ({
      seq: 20,
      conversationId: convId,
      threadId: null,
      timestamp: '2026-12-31T00:02:00.000Z',
      payload: {
        type: 'notification',
        notification: { id: `n-${convId}`, kind: 'partner_reply', title: convId, body: 'hi', conversationId: convId, threadId: null, createdAt: '2026-12-31T00:02:00.000Z' } as never,
      },
    });
    const fakeDoc = { visibilityState: 'visible', hidden: false, hasFocus: () => true };
    const suppressed = await dispatchNotificationForStreamEnvelope(
      notifyEnv('c1'),
      { activeConversationId: 'c2', activeThreadId: null },
      { enabled: true, win: null, doc: fakeDoc, onToast: (x) => toasts.push(x.title) },
    );
    const delivered = await dispatchNotificationForStreamEnvelope(
      notifyEnv('c3'),
      { activeConversationId: 'c2', activeThreadId: null },
      { enabled: true, win: null, doc: fakeDoc, onToast: (x) => toasts.push(x.title) },
    );
    assert.equal(suppressed, false);
    assert.equal(delivered, true);
    assert.deepEqual(toasts, ['c3']);
  });

  it('routes chatFind across visible split panes, cycles F6 over [data-split-pane], and provides SplitPaneFocusContext', (t) => {
    const unregVis = registerSplitVisibilityProvider(() => ['c1', 'c2']);
    t.after(unregVis);

    const leftTarget = {
      closest: (sel: string) => (sel === '[data-chat-find-scope]' ? { dataset: { chatFindScope: 'c1::root' } } : null),
    };
    assert.equal(resolveChatFindTargetScope(leftTarget, 'c2', null, null), 'c1::root');
    assert.equal(resolveChatFindTargetScope(null, 'c2', null, null), 'c2::root');

    const sidebar = { id: 'sidebar' };
    const splitLeft = { id: 'split-left' };
    const splitRight = { id: 'split-right' };
    const hub = { id: 'hub' };
    const landmarks = collectWorkbenchLandmarks({
      querySelector: (sel: string) => {
        if (sel === '.mbot-shell__sidebar') return sidebar;
        if (sel.includes('workspace-hub-pane')) return hub;
        return null;
      },
      querySelectorAll: (sel: string) => (sel === '[data-split-pane]' ? [splitLeft, splitRight] : []),
    } as unknown as Document);
    assert.deepEqual(landmarks.map((el) => el.id), ['sidebar', 'split-left', 'split-right', 'hub']);

    function FocusProbe() {
      const focused = useSplitPaneFocus();
      const ctx = useSplitPaneContext();
      return createElement('span', null, `${focused}:${ctx.slot ?? 'none'}:${ctx.isSplit}`);
    }
    assert.match(renderToStaticMarkup(createElement(FocusProbe)), /true:none:false/);
    assert.match(
      renderToStaticMarkup(
        createElement(
          SplitPaneFocusContext.Provider,
          { value: { isFocused: false, slot: 'left', isSplit: true, conversationId: 'c1' } },
          createElement(FocusProbe),
        ),
      ),
      /false:left:true/,
    );
    splitPaneStore.reset();
  });
});

function isFnNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function calcCC(fnNode: ts.Node): number {
  let cc = 1;
  const walk = (child: ts.Node): void => {
    if (child !== fnNode && isFnNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child) ||
      (ts.isBinaryExpression(child) && (
        child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ))
    ) cc += 1;
    ts.forEachChild(child, walk);
  };
  ts.forEachChild(fnNode, walk);
  return cc;
}

describe('A-210 Wave 1 file, function, CC, and hygiene budgets', () => {
  it('enforces <=350L new / <=500L existing, <=50L fn, CC<=10, erasableSyntaxOnly, zero D7/Chinese', () => {
    const ownedFiles: ReadonlyArray<readonly [string, number]> = [
      ['packages/web-ui/src/store/splitPaneModel.ts', 350],
      ['packages/web-ui/src/store/splitPaneStore.ts', 350],
      ['packages/web-ui/src/store/scopeMemoryLru.ts', 500],
      ['packages/web-ui/src/store/conversationReadState.ts', 300],
      ['packages/web-ui/src/features/split-pane/splitPaneFocusContext.ts', 350],
      ['packages/web-ui/src/features/composer/composerQuoteStore.ts', 110],
      ['packages/web-ui/src/features/chat/chatFindBus.ts', 500],
      ['packages/web-ui/src/features/chat/useChatScopeSearch.ts', 500],
      ['packages/web-ui/src/features/chat/useAskQuestionStepper.ts', 500],
      ['packages/web-ui/src/features/chat/landmarkFocusCycle.ts', 120],
      ['packages/web-ui/src/features/subagent-columns/SubagentColumnsHost.tsx', 500],
      ['packages/web-ui/src/features/attention/attentionInboxCollectors.ts', 500],
      ['packages/web-ui/src/utils/notificationDispatcher.ts', 500],
    ];
    const strictFnCheck = new Set([
      'packages/web-ui/src/store/splitPaneModel.ts',
      'packages/web-ui/src/store/splitPaneStore.ts',
      'packages/web-ui/src/store/scopeMemoryLru.ts',
      'packages/web-ui/src/store/conversationReadState.ts',
      'packages/web-ui/src/features/split-pane/splitPaneFocusContext.ts',
      'packages/web-ui/src/features/composer/composerQuoteStore.ts',
      'packages/web-ui/src/features/chat/chatFindBus.ts',
      'packages/web-ui/src/features/chat/landmarkFocusCycle.ts',
      'packages/web-ui/src/features/subagent-columns/SubagentColumnsHost.tsx',
      'packages/web-ui/src/features/attention/attentionInboxCollectors.ts',
      'packages/web-ui/src/utils/notificationDispatcher.ts',
    ]);
    for (const [rel, maxLines] of ownedFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = content.trimEnd().split('\n').length;
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
      assert.equal(/\/Users\/|\/home\/[a-z]/i.test(content), false, `${rel} D7 home path`);
      assert.equal(/[\u4e00-\u9fff]/.test(content), false, `${rel} hardcoded Chinese`);
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const check = (node: ts.Node): void => {
        assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
        if (strictFnCheck.has(rel) && isFnNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} fn > 50L (${end - start + 1})`);
          assert.ok(calcCC(node) <= 10, `${rel}:${start + 1} fn CC > 10 (${calcCC(node)})`);
        }
        ts.forEachChild(node, check);
      };
      ts.forEachChild(sf, check);
    }
  });
});
