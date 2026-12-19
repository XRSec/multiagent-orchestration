/** Purpose: Regress hold timing, sliding, hit testing, layout and message permissions.
 * Context: Deterministic Node timers and React SSR, with no browser or live services.
 * Usage: node --test tests/haptic-long-press.test.ts */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HapticLongPress, idleHapticState, triggerHaptic, type HapticState } from '../src/utils/hapticLongPress.ts';
import { fitHapticMenu } from '../src/components/ui/hapticMenuLayout.ts';
import type { ChatMessageRecord } from '../src/types/index.ts';
import { ensureTsxHooks } from './registerTsxHooks.ts';

ensureTsxHooks();
const { canHoldMessage, MessageHapticMenu } = await import('../src/features/chat/MessageHapticMenu.tsx');
const { MessageActionBar } = await import('../src/features/chat/MessageActionBar.tsx');
const { hitHapticItem, selectHapticItem } = await import('../src/components/ui/HapticMenu.tsx');
const point = { pointerId: 8, button: 0, isPrimary: true, clientX: 40, clientY: 20 };

function fixture(canOpen = () => true) {
  const states: HapticState[] = [];
  const feedback: string[] = [];
  const selected: string[] = [];
  const press = new HapticLongPress({
    canOpen, onChange: s => states.push(s), feedback: kind => feedback.push(kind), onSelect: id => selected.push(id),
    resolveItem: (x, y) => x > 100 ? null : y < 50 ? 'copy' : 'quote',
  });
  return { press, states, feedback, selected };
}

test('hold, slide between enabled items, release once and block only the generated click', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, feedback, selected } = fixture();
  press.down(point);
  assert.deepEqual(states, [{ ...idleHapticState, pressing: true }]);
  press.move({ ...point, clientX: 46, clientY: 28 });
  t.mock.timers.tick(349);
  assert.deepEqual(feedback, []);
  t.mock.timers.tick(1);
  assert.deepEqual(states.at(-1), { ...idleHapticState, open: true });
  assert.deepEqual(feedback, ['impact']);
  press.move({ ...point, pointerId: 3 });
  assert.equal(states.length, 2);
  press.move(point);
  press.move(point);
  press.move({ ...point, clientY: 80 });
  assert.deepEqual(states.slice(2).map(s => s.activeItemId), ['copy', 'quote']);
  assert.deepEqual(feedback, ['impact', 'tick', 'tick']);
  press.up({ pointerId: 3 });
  assert.deepEqual(selected, []);
  press.up(point);
  press.up(point);
  assert.deepEqual(selected, ['quote']);
  assert.deepEqual(states.at(-1), idleHapticState);
  assert.equal(press.consumeClick(), true);
  assert.equal(press.consumeClick(), false);
});

test('release on empty space keeps menu open, clears highlighting and ignores later pointer motion', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, selected, feedback } = fixture();
  press.down(point);
  t.mock.timers.tick(350);
  press.move(point);
  press.move({ ...point, clientX: 150 });
  press.up(point);
  press.move(point);
  assert.deepEqual(states.at(-1), { ...idleHapticState, open: true });
  assert.deepEqual(selected, []);
  assert.deepEqual(feedback, ['impact', 'tick']);
  assert.equal(press.consumeClick(), true);
  press.cancel();
  assert.equal(press.isOpen, false);
});

test('early release, pan, cancellation, new selection or a second touch disarm without swallowing short clicks', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, feedback } = fixture();
  for (const stop of [() => press.up(point), () => press.move({ ...point, clientX: 51 }),
    () => press.cancel(), () => press.down({ ...point, pointerId: 9, isPrimary: false })]) {
    press.down(point);
    t.mock.timers.tick(349);
    stop();
    t.mock.timers.tick(351);
    assert.deepEqual(states.at(-1), idleHapticState);
    assert.equal(press.consumeClick(), false);
  }
  assert.deepEqual(feedback, []);
  const withSelection = fixture(() => false);
  withSelection.press.down(point);
  t.mock.timers.tick(350);
  assert.deepEqual(withSelection.states.at(-1), idleHapticState);
  assert.deepEqual(withSelection.feedback, []);
});

test('vibration respects reduced motion and silently tolerates blocked or missing APIs', t => {
  const calls: number[] = [];
  for (const name of ['navigator', 'matchMedia']) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  let reduced = false;
  const stub = { vibrate: (n: number) => { calls.push(n); } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: stub });
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: reduced }) });
  triggerHaptic('impact');
  triggerHaptic('tick');
  reduced = true;
  triggerHaptic('impact');
  assert.deepEqual(calls, [12, 6]);
  reduced = false;
  stub.vibrate = () => { throw Error('blocked'); };
  assert.doesNotThrow(() => triggerHaptic('tick'));
  Reflect.deleteProperty(globalThis, 'navigator');
  assert.doesNotThrow(() => triggerHaptic('impact'));
});

test('message hold ignores mouse, pen, selections, attachments, links, form controls and code buttons', () => {
  const target = (tag: string) => ({ closest: (selector: string) => selector.split(',').includes(tag) ? {} : null }) as Pick<Element, 'closest'>;
  assert.equal(canHoldMessage('touch', target('p'), false), true);
  assert.equal(canHoldMessage('touch', target('p'), true), false);
  for (const pointer of ['mouse', 'pen']) assert.equal(canHoldMessage(pointer, target('p'), false), false);
  for (const tag of ['a', 'button', 'select', 'input', 'textarea', 'img', '.mbot-msg-attachment-btn', '.mbot-md__code-copy']) {
    assert.equal(canHoldMessage('touch', target(tag), false), false, tag);
  }
});

test('hit testing excludes disabled and unrelated controls even when a child icon is under the pointer', () => {
  const button = { dataset: { hapticItem: 'queue' }, matches: () => false };
  const child = { closest: () => button } as unknown as Element;
  const panel = { contains: (node: unknown) => node === button } as unknown as HTMLElement;
  assert.equal(hitHapticItem(panel, child), 'queue');
  assert.equal(hitHapticItem(null, child), null);
  assert.equal(hitHapticItem(panel, null), null);
  button.matches = () => true;
  assert.equal(hitHapticItem(panel, child), null);
});

test('send anchors above the button and message menus fit either edge and oversized replies', () => {
  const viewport = { top: 20, left: 10, bottom: 620, right: 360 };
  const low = { top: 550, bottom: 590, left: 310, right: 350 };
  assert.deepEqual(fitHapticMenu('send', low, viewport, 296, 160, 570),
    { left: 44, maxHeight: 522, up: true, origin: 'bottom right' });
  assert.equal(fitHapticMenu('message', low, viewport, 246, 320, 570).up, true);
  const high = { top: 40, bottom: 110, left: 4, right: 176 };
  const below = fitHapticMenu('message', high, viewport, 246, 320, 80);
  assert.equal(below.up, false);
  assert.equal(below.left, 0);
  const huge = fitHapticMenu('message', { ...high, top: -100, bottom: 1400 }, viewport, 246, 360, 500);
  assert.equal(huge.up, true);
  assert.equal(huge.maxHeight, 456);
});

function messageMenu(senderKind: 'user' | 'partner', threadId: string | null, inspect: boolean) {
  const message: ChatMessageRecord = { id: 'm', rowId: 1, streamSeq: 1, conversationId: 'c', threadId,
    senderKind, senderId: 's', content: 'text', mentions: [], createdAt: '2026-01-01T00:00:00Z' };
  const html = renderToStaticMarkup(createElement(MessageActionBar, {
    message, conversationId: 'c', threadId, copySource: 'text', canInspectProcess: inspect, hasThread: false,
    onStartEdit() {}, onOpenRewind() {}, onInspectProcess() {},
  }, createElement(MessageHapticMenu)));
  return html.split('role="toolbar"')[0];
}

test('SSR uses the live action set for user, partner and thread messages', () => {
  const user = messageMenu('user', null, false);
  assert.equal(user.match(/role="menuitem"/g)?.length, 7);
  assert.match(user, /data-haptic-item="copy".*data-haptic-item="quote".*data-haptic-item="edit"/);
  assert.match(user, /msg-menu-thread.*msg-menu-copy-link.*msg-action-rewind.*msg-action-fork/);
  assert.doesNotMatch(user, /action-inspect-process-btn/);
  const partner = messageMenu('partner', null, true);
  assert.equal(partner.match(/role="menuitem"/g)?.length, 6);
  assert.match(partner, /msg-menu-thread.*action-inspect-process-btn.*msg-menu-copy-link.*msg-action-fork/);
  assert.doesNotMatch(partner, /data-haptic-item="edit"|msg-action-rewind/);
  assert.doesNotMatch(messageMenu('partner', 'thread', false), /msg-menu-thread|action-inspect-process-btn/);
});

test('closing a held menu before pointerup still suppresses its click, then a fresh press works', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, selected } = fixture();
  press.down(point);
  t.mock.timers.tick(350);
  press.move(point);
  press.cancel();
  press.up(point);
  assert.deepEqual(selected, []);
  assert.equal(press.consumeClick(), true);
  press.down(point);
  press.up(point);
  assert.equal(press.consumeClick(), false);
});

test('role-only buttons use the existing click handler and recheck availability at release', () => {
  let clicks = 0;
  const button = { dataset: {}, textContent: 'Fork', matches: () => false, click: () => { clicks++; }, closest: () => button };
  const panel = { contains: () => true, querySelectorAll: () => [button] } as unknown as HTMLElement;
  const id = hitHapticItem(panel, button as unknown as Element);
  assert.ok(id);
  selectHapticItem(panel, id);
  assert.equal(clicks, 1);
  button.matches = () => true;
  selectHapticItem(panel, id);
  assert.equal(clicks, 1);
});
