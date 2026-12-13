/**
 * Purpose: Unit and regression tests for ScopeMessageStream scroll restoration and content-visibility bottom-pinning.
 * Context: Guards against mid-stream scroll stranding after returning from subagent routes when long messages expand.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/stream-scroll-restoration.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/features/chat/useStreamPaginationScroll.ts, and ../src/features/chat/chat.css.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clearStreamScrollCache,
  isNearStreamBottom,
  readStreamScrollState,
  resolveInitialScopeScrollState,
  saveStreamScrollState,
  scrollElementToBottomFast,
  shouldMaintainStickToBottomOnScroll,
  shouldShowScrollToBottomButton,
  syncPaginationScrollPosition,
} from '../src/features/chat/useStreamPaginationScroll.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHAT_DIR = path.resolve(HERE, '../src/features/chat');

test('scroll state cache stores, updates, clamps negative scrollTop, and evicts oldest beyond 64 scopes', () => {
  clearStreamScrollCache();
  saveStreamScrollState('conv-1::root', { scrollTop: -25, stickToBottom: false });
  assert.deepEqual(readStreamScrollState('conv-1::root'), { scrollTop: 0, stickToBottom: false });

  saveStreamScrollState('conv-1::root', { scrollTop: 1420, stickToBottom: false });
  assert.deepEqual(readStreamScrollState('conv-1::root'), { scrollTop: 1420, stickToBottom: false });

  for (let i = 0; i < 70; i += 1) {
    saveStreamScrollState(`scope-${i}`, { scrollTop: i * 10, stickToBottom: i % 2 === 0 });
  }
  assert.equal(readStreamScrollState('conv-1::root'), undefined);
  assert.equal(readStreamScrollState('scope-0'), undefined);
  assert.deepEqual(readStreamScrollState('scope-69'), { scrollTop: 690, stickToBottom: false });
  clearStreamScrollCache();
});

test('syncPaginationScrollPosition prioritizes pagination anchor, saved scrollTop restoration, and bottom pinning with guard window', () => {
  const makeEl = (scrollHeight: number, clientHeight: number, scrollTop = 0) =>
    ({ scrollHeight, clientHeight, scrollTop }) as unknown as HTMLDivElement;

  // 1. Pagination anchor preserves reading offset when older messages prepend
  const el1 = makeEl(3200, 700, 0);
  const anchorRef = { current: { prevScrollHeight: 2000, prevScrollTop: 60 } };
  const lastTopRef = { current: 0 };
  const ignoreUntilRef = { current: 0 };
  syncPaginationScrollPosition(el1, anchorRef, true, false, undefined, lastTopRef, ignoreUntilRef);
  assert.equal(el1.scrollTop, 1260);
  assert.equal(anchorRef.current, null);
  assert.equal(lastTopRef.current, 1260);
  assert.ok(ignoreUntilRef.current > 0);

  // 2. Pending restore scrollTop restores non-bottom position after returning from subagent pane
  const el2 = makeEl(4800, 700, 0);
  const pendingRestore = { current: 1850 as number | null };
  syncPaginationScrollPosition(el2, { current: null }, false, false, pendingRestore, lastTopRef, ignoreUntilRef);
  assert.equal(el2.scrollTop, 1850);
  assert.equal(pendingRestore.current, null);

  // 3. Stick-to-bottom pins to full scrollHeight and detects near-bottom threshold accurately
  const el3 = makeEl(5400, 700, 1200);
  syncPaginationScrollPosition(el3, { current: null }, true, false, { current: null }, lastTopRef, ignoreUntilRef);
  assert.equal(el3.scrollTop, 5400);
  assert.equal(isNearStreamBottom(5400, 4650, 700), true);
  assert.equal(isNearStreamBottom(5400, 4000, 700), false);
});

test('chat.css uses virtualized layout containment and ScopeMessageStream wires useChatVirtualizer + ResizeObserver + user intent guards', () => {
  const chatCss = fs.readFileSync(path.join(CHAT_DIR, 'chat.css'), 'utf8');
  assert.match(chatCss, /\.mbot-chat-stream\s*\{[\s\S]*?overflow-anchor:\s*none;/);
  assert.match(chatCss, /\.mbot-virtual-row\s*\{[\s\S]*?contain:\s*layout style;/);

  const streamSrc = fs.readFileSync(path.join(CHAT_DIR, 'ScopeMessageStream.tsx'), 'utf8');
  assert.match(streamSrc, /from '\.\/useStreamPaginationScroll\.ts'/);
  assert.match(streamSrc, /from '\.\/useChatVirtualizer\.ts'/);
  assert.match(streamSrc, /ref=\{(?:pagination\.)?contentRef\}/);
  assert.match(streamSrc, /onWheel=\{(?:pagination\.)?handleUserScrollIntent\}/);
  assert.match(streamSrc, /onPointerDown=\{(?:pagination\.)?handleUserScrollIntent\}/);

  const hookSrc = fs.readFileSync(path.join(CHAT_DIR, 'useStreamPaginationScroll.ts'), 'utf8');
  assert.match(hookSrc, /new ResizeObserver\(/);
  assert.match(hookSrc, /requestAnimationFrame\(/);
});


test('shouldShowScrollToBottomButton hides near bottom or non-scrollable lists and shows when scrolled up', () => {
  assert.equal(shouldShowScrollToBottomButton(600, 0, 700), false);
  assert.equal(shouldShowScrollToBottomButton(780, 0, 700), false);
  assert.equal(shouldShowScrollToBottomButton(2400, 1650, 700), false);
  assert.equal(shouldShowScrollToBottomButton(2400, 1500, 700), true);
  assert.equal(shouldShowScrollToBottomButton(2400, 0, 700), true);
});

test('scrollElementToBottomFast smoothly scrolls short distances, pre-jumps huge distances, and falls back when scrollTo unavailable', () => {
  const calls: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
  const nearEl = {
    scrollHeight: 2400,
    clientHeight: 700,
    scrollTop: 900,
    scrollTo(opts: ScrollToOptions) {
      calls.push({ top: opts.top, behavior: opts.behavior });
    },
  } as unknown as HTMLDivElement;
  const lastTop = { current: 900 };
  const ignoreUntil = { current: 0 };
  scrollElementToBottomFast(nearEl, lastTop, ignoreUntil);
  assert.equal(nearEl.scrollTop, 900);
  assert.deepEqual(calls, [{ top: 2400, behavior: 'smooth' }]);
  assert.equal(lastTop.current, 1700);
  assert.ok(ignoreUntil.current > 0);

  const farCalls: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
  const farEl = {
    scrollHeight: 12000,
    clientHeight: 700,
    scrollTop: 100,
    scrollTo(opts: ScrollToOptions) {
      farCalls.push({ top: opts.top, behavior: opts.behavior });
    },
  } as unknown as HTMLDivElement;
  scrollElementToBottomFast(farEl, lastTop, ignoreUntil);
  assert.ok(farEl.scrollTop > 9000 && farEl.scrollTop < 11300);
  assert.deepEqual(farCalls, [{ top: 12000, behavior: 'smooth' }]);

  const fallbackEl = { scrollHeight: 3000, clientHeight: 700, scrollTop: 200 } as unknown as HTMLDivElement;
  scrollElementToBottomFast(fallbackEl, lastTop, ignoreUntil);
  assert.equal(fallbackEl.scrollTop, 3000);
});

test('ScopeMessageStream and chat.css wire the floating scroll-to-bottom button cleanly without blur', () => {
  const streamSrc = fs.readFileSync(path.join(CHAT_DIR, 'ScopeMessageStream.tsx'), 'utf8');
  assert.match(streamSrc, /mbot-chat-stream-wrap/);
  assert.match(streamSrc, /data-testid="chat-scroll-to-bottom-btn"/);
  assert.match(streamSrc, /pagination\.scrollToBottom\(\)/);

  const chatCss = fs.readFileSync(path.join(CHAT_DIR, 'chat.css'), 'utf8');
  assert.match(chatCss, /\.mbot-chat-scroll-bottom-btn\s*\{[\s\S]*?position:\s*absolute;/);
  assert.doesNotMatch(chatCss, /\.mbot-chat-scroll-bottom-btn[\s\S]*?backdrop-filter:/);
});

test('conversation switch resets to bottom-first while same-scope remount restores reading offset and content growth never unsticks', () => {
  clearStreamScrollCache();
  saveStreamScrollState('conv-a::root', { scrollTop: 920, stickToBottom: false });
  saveStreamScrollState('conv-b::root', { scrollTop: 410, stickToBottom: false });

  // Same-conversation remount (e.g. closing subagent pane) restores saved mid-stream scrollTop
  assert.deepEqual(resolveInitialScopeScrollState('conv-a::root', 'conv-a::root'), { scrollTop: 920, stickToBottom: false });
  // Switching to a different conversation always opens bottom-first (stickToBottom: true)
  assert.deepEqual(resolveInitialScopeScrollState('conv-b::root', 'conv-a::root'), { scrollTop: 0, stickToBottom: true });
  assert.deepEqual(resolveInitialScopeScrollState('conv-a::root', 'conv-b::root'), { scrollTop: 0, stickToBottom: true });

  // Content height expansion without user scroll intent keeps stickToBottom pinned instead of stranding at top
  assert.equal(shouldMaintainStickToBottomOnScroll({ prevStickToBottom: true, scrollHeight: 12000, prevScrollHeight: 700, scrollTop: 0, prevScrollTop: 0, hasUserIntent: false }), true);
  // Explicit user upward scroll intent releases stickToBottom immediately
  assert.equal(shouldMaintainStickToBottomOnScroll({ prevStickToBottom: true, scrollHeight: 12000, prevScrollHeight: 700, scrollTop: 10000, prevScrollTop: 11200, hasUserIntent: true }), false);
  assert.equal(shouldMaintainStickToBottomOnScroll({ prevStickToBottom: true, scrollHeight: 12000, prevScrollHeight: 12000, scrollTop: 10000, prevScrollTop: 11200, hasUserIntent: false }), false);

  // ChatTimelinePane keys ScopeMessageStream by conversation.id & ScopeMessageStream syncs scroll after virtualizer layout
  const timelineSrc = fs.readFileSync(path.join(CHAT_DIR, 'ChatTimelinePane.tsx'), 'utf8');
  assert.match(timelineSrc, /<ScopeMessageStream\s+key=\{conversation\.id\}/);
  const streamSrc = fs.readFileSync(path.join(CHAT_DIR, 'ScopeMessageStream.tsx'), 'utf8');
  assert.match(streamSrc, /pagination\.syncAfterVirtualRange/);
  clearStreamScrollCache();
});
