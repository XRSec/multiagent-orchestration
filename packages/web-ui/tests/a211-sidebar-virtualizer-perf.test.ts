/**
 * Purpose: Verification suite for A-211 Lane 1B performance fixes (sidebar memoization, virtualizer zero-realloc sync, gated 1Hz tickers, copy-on-change LRU, and CSS paint hygiene).
 * Context: Guards P0-3, P0-4, P1-2, P1-4, and P2-1 without breaking T60, T90, T145, A-194, or A-210 contracts.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/web-ui/tests/a211-sidebar-virtualizer-perf.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { createChatVirtualizerEngine } from '../src/features/chat/chatVirtualizerEngine.ts';
import {
  computeSidebarActiveTurnsSignature,
  createSidebarActiveTurnsCache,
  reconcileSidebarActiveTurnsCache,
} from '../src/features/sidebar/useSidebarStoreSlices.ts';
import {
  compactMessageTrajectoryMemory,
  compactObjectValue,
  isMessageMemoryCompacted,
  pruneInactiveScopeTrajectories,
} from '../src/store/scopeMemoryLru.ts';
import { toScopeKey, type ActivePartnerTurn, type ChatMessageRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');
const REACT_MEMO_SYMBOL = Symbol.for('react.memo');

let tsxHooksReady = false;
function ensureTsxHooks(): void {
  if (tsxHooksReady) return;
  tsxHooksReady = true;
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

function makeTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds-1',
    turnId: 'turn-1',
    partnerId: 'lead-orchestrator',
    conversationId: 'conv-1',
    threadId: null,
    status: 'running',
    startedAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    thinkingBuffer: 'Thinking...',
    textBuffer: 'Hello',
    toolCalls: {},
    toolCallOrder: [],
    segments: [{ kind: 'text', text: 'Hello', startedAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z' }],
    ...overrides,
  };
}

function makeMsg(convId: string, rowId: number, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    id: `msg-${convId}-${rowId}`,
    rowId,
    streamSeq: rowId,
    conversationId: convId,
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content: `Body ${rowId}`,
    mentions: [],
    meta,
    createdAt: '2026-12-31T00:00:00.000Z',
  };
}

describe('A-211.1 Virtualizer zero-reallocation fast-path and layout thrash prevention', () => {
  it('preserves internal Array/Float64Array buffers when keys are unchanged and rebuilds cleanly on key changes', () => {
    const engine = createChatVirtualizerEngine(10);
    const items = Array.from({ length: 120 }, (_, i) => ({ key: `row-${i}`, estimateHeight: 80 }));
    engine.sync(items);
    const snap1 = engine.getBufferRefs();
    assert.equal(snap1.rebuildCount, 1);
    assert.equal(engine.getTotalHeight(), 120 * 80 + 119 * 10);

    // Identical keys + estimates -> zero buffer reallocation, zero rebuild
    engine.sync(items.map((r) => ({ ...r })));
    const snap2 = engine.getBufferRefs();
    assert.equal(snap2.rebuildCount, 1);
    assert.equal(snap2.keys, snap1.keys);
    assert.equal(snap2.sizes, snap1.sizes);
    assert.equal(snap2.offsets, snap1.offsets);

    // Tail streaming text_delta changes tail estimateHeight only -> zero reallocation, totalHeight updates
    const updatedTail = items.map((r, i) => (i === 119 ? { ...r, estimateHeight: 140 } : { ...r }));
    engine.sync(updatedTail);
    const snap3 = engine.getBufferRefs();
    assert.equal(snap3.rebuildCount, 1);
    assert.equal(snap3.keys, snap1.keys);
    assert.equal(snap3.sizes, snap1.sizes);
    assert.equal(snap3.offsets, snap1.offsets);
    assert.equal(engine.getTotalHeight(), 119 * 80 + 140 + 119 * 10);

    // Measured tail height survives estimate updates without reallocation
    engine.measureItem(119, 210);
    engine.sync(items.map((r, i) => (i === 119 ? { ...r, estimateHeight: 180 } : { ...r })));
    assert.equal(engine.getBufferRefs().rebuildCount, 1);
    assert.equal(engine.getTotalHeight(), 119 * 80 + 210 + 119 * 10);

    // Appending or prepending a row triggers clean rebuild and retains measured tail height
    engine.sync([{ key: 'older-0', estimateHeight: 60 }, ...items]);
    const snap4 = engine.getBufferRefs();
    assert.equal(snap4.rebuildCount, 2);
    assert.equal(snap4.keys.length, 121);
    assert.equal(engine.getOffsetForIndex(120) - engine.getOffsetForIndex(119), 80 + 10);
    assert.equal(engine.getTotalHeight(), 60 + 119 * 80 + 210 + 120 * 10);
  });

  it('avoids rowSpecs map allocation in useChatVirtualizer and excludes totalHeight from ScopeMessageStream layout sync', () => {
    const virtSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/useChatVirtualizer.ts'), 'utf8');
    assert.equal(virtSrc.includes('rows.map('), false, 'useChatVirtualizer must pass rows directly without mapping');
    assert.match(virtSrc, /structureEpoch/);

    const streamSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ScopeMessageStream.tsx'), 'utf8');
    const layoutLine = streamSrc.slice(streamSrc.indexOf('useLayoutEffect(pagination.syncAfterVirtualRange'));
    const layoutDeps = layoutLine.slice(0, layoutLine.indexOf(']);') + 3);
    assert.equal(layoutDeps.includes('virtualizer.range.totalHeight'), false, 'useLayoutEffect must not depend on totalHeight');
  });
});

describe('A-211.2 scopeMemoryLru copy-on-change and WeakSet O(1) compaction skip', () => {
  it('returns original object references on compactObjectValue when no nested property changes', () => {
    const inner = { ok: true, list: [1, 'two', { three: 3 }] };
    const clean = { a: 'short', b: 42, inner };
    const res = compactObjectValue(clean, 1024, 0);
    assert.equal(res, clean);
    assert.equal(res.inner, inner);

    const dirty = { a: 'short', big: 'Z'.repeat(2048), inner };
    const compacted = compactObjectValue(dirty, 1024, 0);
    assert.notEqual(compacted, dirty);
    assert.equal(compacted.inner, inner, 'Unchanged subtree must retain exact object reference');
    assert.ok((compacted.big as string).includes('[trimmed for inactive memory]'));
  });

  it('tracks compacted messages in WeakSet and skips previously compacted inactive scopes in O(1)', () => {
    const cleanMsg = makeMsg('conv-clean', 1, { trajectory: { thinking: 'brief', toolCalls: [] } });
    assert.equal(isMessageMemoryCompacted(cleanMsg), false);
    assert.equal(compactMessageTrajectoryMemory(cleanMsg), cleanMsg);
    assert.equal(isMessageMemoryCompacted(cleanMsg), true);

    const heavyMsg = makeMsg('conv-heavy', 1, {
      trajectory: {
        thinking: 'T'.repeat(3000),
        toolCalls: [{ toolCallId: 'tc-1', canonicalName: 'bash', kind: 'native', toolName: 'bash', arguments: { cmd: 'ls' }, status: 'completed', output: 'O'.repeat(2000) }],
      },
    });
    const compacted = compactMessageTrajectoryMemory(heavyMsg);
    assert.notEqual(compacted, heavyMsg);
    assert.equal(isMessageMemoryCompacted(compacted), true);
    assert.equal(compactMessageTrajectoryMemory(compacted), compacted);

    const activeKey = toScopeKey('conv-active', null);
    const inactiveKey = toScopeKey('conv-inactive', null);
    const uncompactedInactive = makeMsg('conv-inactive', 2, { trajectory: { thinking: 'X'.repeat(3000), toolCalls: [] } });
    const initialMap: Record<string, ChatMessageRecord[]> = {
      [activeKey]: [makeMsg('conv-active', 1, { trajectory: { thinking: 'A'.repeat(3000), toolCalls: [] } })],
      [inactiveKey]: [uncompactedInactive],
    };
    const protectedKeys = new Set([activeKey]);
    const pruned1 = pruneInactiveScopeTrajectories(initialMap, protectedKeys);
    assert.notEqual(pruned1, initialMap);
    assert.equal(pruned1[activeKey], initialMap[activeKey], 'Protected active scope must remain untouched');
    assert.equal(isMessageMemoryCompacted(pruned1[inactiveKey][0]), true);

    // Second pass with same pruned map must be a zero-copy no-op
    const pruned2 = pruneInactiveScopeTrajectories(pruned1, protectedKeys);
    assert.equal(pruned2, pruned1);
  });
});

describe('A-211.3 Sidebar active-turn snapshot short-circuit, React.memo rows, and pre-indexing', () => {
  it('short-circuits reconcileSidebarActiveTurnsCache on text_delta/thinking_delta churn without string rebuild', () => {
    const cache = createSidebarActiveTurnsCache();
    const baseTurn = makeTurn();
    const raw1 = { 'conv-1::root': { 'ds-1:p1': baseTurn } };
    const snap1 = reconcileSidebarActiveTurnsCache(raw1, cache);
    assert.equal(snap1, raw1);

    // 20 streaming text_delta/thinking_delta updates keep identical snapshot reference
    for (let i = 1; i <= 20; i += 1) {
      const nextRaw = {
        'conv-1::root': {
          'ds-1:p1': { ...baseTurn, textBuffer: `Hello ${i}`, thinkingBuffer: `Thinking ${i}` },
        },
      };
      const snap = reconcileSidebarActiveTurnsCache(nextRaw, cache);
      assert.equal(snap, raw1, `Delta ${i} must short-circuit to cached activeTurnsByScope ref`);
    }

    // Adding a tool call invalidates structural stamp and updates snapshot
    const rawTool = {
      'conv-1::root': {
        'ds-1:p1': makeTurn({
          toolCallOrder: ['tc-1'],
          toolCalls: { 'tc-1': { toolCallId: 'tc-1', canonicalName: 'bash', kind: 'native', toolName: 'bash', arguments: {}, status: 'running' } },
        }),
      },
    };
    const snapTool = reconcileSidebarActiveTurnsCache(rawTool, cache);
    assert.equal(snapTool, rawTool);
    assert.notEqual(computeSidebarActiveTurnsSignature(rawTool), computeSidebarActiveTurnsSignature(raw1));

    // Completion updates snapshot, removal resets to empty
    const rawDone = { 'conv-1::root': { 'ds-1:p1': makeTurn({ status: 'completed' }) } };
    assert.equal(reconcileSidebarActiveTurnsCache(rawDone, cache), rawDone);
    const empty1 = reconcileSidebarActiveTurnsCache({}, cache);
    const empty2 = reconcileSidebarActiveTurnsCache({}, cache);
    assert.deepEqual(empty1, {});
    assert.equal(empty1, empty2);
  });

  it('wraps ConversationRow & ConversationTreeItem in React.memo, pre-indexes activeTurns, and guards root messages', async () => {
    ensureTsxHooks();
    const [{ ConversationRow }, { indexActiveTurnsByConversation }] = await Promise.all([
      import('../src/features/sidebar/ConversationRow.tsx'),
      import('../src/features/sidebar/ProjectGroupSection.tsx'),
    ]);
    assert.equal((ConversationRow as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_SYMBOL);

    const indexed = indexActiveTurnsByConversation({
      'conv-1::root': { a: makeTurn({ conversationId: 'conv-1', turnId: 't1' }) },
      'conv-1::thread-9': { b: makeTurn({ conversationId: 'conv-1', threadId: 'thread-9', turnId: 't2' }) },
      'conv-2::root': { c: makeTurn({ conversationId: 'conv-2', turnId: 't3' }) },
    });
    assert.equal(indexed.get('conv-1')?.length, 2);
    assert.equal(indexed.get('conv-2')?.length, 1);

    const projSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ProjectGroupSection.tsx'), 'utf8');
    assert.match(projSrc, /const ConversationTreeItem = memo\(/);
    const paneSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarPane.tsx'), 'utf8');
    assert.match(paneSrc, /useGuardedRootMessages/);
    assert.match(paneSrc, /indexActiveTurnsByConversation/);
  });
});

describe('A-211.4 Gated 1Hz tickers, throttled elapsed timers, and CSS paint/glow hygiene', () => {
  it('throttles ThinkingFold to 1000ms whole seconds, BtwCards to 500ms, and gates idle tickers when closed/hidden', async () => {
    ensureTsxHooks();
    const { ThinkingFold } = await import('../src/features/chat/ThinkingFold.tsx');
    const html = renderToStaticMarkup(createElement(ThinkingFold, {
      thinkingBuffer: 'Analyzing...',
      isStreamingThinking: true,
      startedAt: new Date(Date.now() - 4200).toISOString(),
    }));
    assert.match(html, /\b4s\b/);

    const thinkingSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ThinkingFold.tsx'), 'utf8');
    assert.match(thinkingSrc, /setInterval\(\(\)\s*=>\s*setNowMs\(Date\.now\(\)\),\s*1000\)/);
    assert.equal(thinkingSrc.includes('100);'), false);

    const btwSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/BtwCards.tsx'), 'utf8');
    assert.match(btwSrc, /setInterval\(\(\)\s*=>\s*setNowMs\(Date\.now\(\)\),\s*500\)/);
    assert.equal(btwSrc.includes('200);'), false);

    const indicatorSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/LiveRunningTasksIndicator.tsx'), 'utf8');
    assert.match(indicatorSrc, /useSecondTicker\(open && items\.length > 0\)/);
    assert.match(indicatorSrc, /open \? s\.conversations : EMPTY_CONVS/);

    const bgSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/BackgroundTasksSection.tsx'), 'utf8');
    assert.match(bgSrc, /useLiveTicker\(\(active \?\? hubTasksActive\) && summary\.running\.length > 0\)/);

    const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
    assert.equal(/@keyframes\s+mbot-send-beam/.test(tokensCss), false, 'Must remove infinite box-shadow keyframe animation');
    assert.match(tokensCss, /\.mbot-send-beam\s*\{[^}]*box-shadow:/);

    const chatCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/chat.css'), 'utf8');
    assert.match(chatCss, /\.mbot-virtual-row\s*\{[\s\S]*?contain:\s*layout style;/);
  });

  it('enforces <=500L (<=430L ScopeMessageStream, <=490L ConversationRow, <=496L ProjectGroupSection), <=50L fn, CC<=10, erasableSyntaxOnly, and zero D7/Chinese', () => {
    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['packages/web-ui/src/features/sidebar/useSidebarStoreSlices.ts', 500],
      ['packages/web-ui/src/features/sidebar/ProjectGroupSection.tsx', 496],
      ['packages/web-ui/src/features/sidebar/ConversationRow.tsx', 490],
      ['packages/web-ui/src/features/sidebar/SidebarPane.tsx', 500],
      ['packages/web-ui/src/features/chat/useChatVirtualizer.ts', 500],
      ['packages/web-ui/src/features/chat/chatVirtualizerEngine.ts', 500],
      ['packages/web-ui/src/features/chat/ScopeMessageStream.tsx', 430],
      ['packages/web-ui/src/features/chat/ThinkingFold.tsx', 500],
      ['packages/web-ui/src/features/chat/LiveRunningTasksIndicator.tsx', 500],
      ['packages/web-ui/src/features/workspace-hub/BackgroundTasksSection.tsx', 500],
      ['packages/web-ui/src/features/workspace-hub/BtwCards.tsx', 500],
      ['packages/web-ui/src/store/scopeMemoryLru.ts', 500],
    ];
    const isFnNode = (node: ts.Node): boolean =>
      ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
    const calcCC = (fnNode: ts.Node): number => {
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
    };

    for (const [rel, maxLines] of budgets) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = content.trimEnd().split('\n').length;
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
      assert.equal(/\/Users\/|\/home\/[a-z]/i.test(content), false, `${rel} D7 home path`);
      assert.equal(/[\u4e00-\u9fff]/.test(content), false, `${rel} hardcoded Chinese`);
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const check = (node: ts.Node): void => {
        assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
        if (isFnNode(node)) {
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
