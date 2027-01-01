/** Purpose: Regress hold timing, sliding, hit testing, layout and message permissions.
 * Context: Deterministic Node timers and React SSR, with no browser or live services.
 * Usage: node --test tests/haptic-long-press.test.ts */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HapticLongPress, idleHapticState, triggerHaptic, type HapticState } from '../src/utils/hapticLongPress.ts';
import { clipSpotlightBounds, fitHapticMenu, positionHapticMenu } from '../src/components/ui/hapticMenuLayout.ts';
import type { ChatMessageRecord } from '../src/types/index.ts';
import { ensureTsxHooks } from './registerTsxHooks.ts';

ensureTsxHooks();
const { canHoldMessage, HapticMessageBubble, listenForSelectionExit, MessageHapticMenu, MessageBubbleSurface } = await import('../src/features/chat/MessageHapticMenu.tsx');
const { MessageActionBar } = await import('../src/features/chat/MessageActionBar.tsx');
const { hapticMaskHandlers, hitHapticItem, lockHapticBackground, selectHapticItem, trackHapticPointer } = await import('../src/components/ui/HapticMenu.tsx');
const point = { pointerId: 8, button: 0, isPrimary: true, clientX: 40, clientY: 20 };

function fixture(canOpen = () => true, pressDelayMs = 0, slideThresholdPx = 0) {
  const states: HapticState[] = [];
  const feedback: string[] = [];
  const selected: string[] = [];
  const press = new HapticLongPress({
    canOpen, pressDelayMs, slideThresholdPx, onChange: s => states.push(s), feedback: kind => feedback.push(kind), onSelect: id => selected.push(id),
    resolveItem: (x, y) => x > 100 ? null : y < 50 ? 'copy' : 'quote',
  });
  return { press, states, feedback, selected };
}

test('message scroll, short tap and cancellation stay silent through the first 119 ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, feedback, selected } = fixture(undefined, 120);
  for (const stop of [() => press.move({ ...point, clientY: 31 }), () => press.up(point),
    () => press.detachPointer(point.pointerId)]) {
    press.down(point);
    t.mock.timers.tick(80);
    assert.equal(states.length, 0);
    stop();
    assert.equal(press.pointerId, undefined);
    t.mock.timers.tick(400);
    assert.equal(states.length, 0);
    assert.equal(press.consumeClick(), false);
  }
  assert.deepEqual(feedback, []);
  assert.deepEqual(selected, []);
});

test('message feedback starts at 120 ms while opening stays anchored to 350 ms from down', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, feedback } = fixture(undefined, 120);
  press.down(point);
  press.move({ ...point, clientX: 46, clientY: 28 });
  t.mock.timers.tick(119);
  assert.equal(states.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(states, [{ ...idleHapticState, pressing: true }]);
  t.mock.timers.tick(229);
  assert.equal(press.isOpen, false);
  t.mock.timers.tick(1);
  assert.deepEqual(states.at(-1), { ...idleHapticState, open: true });
  assert.deepEqual(feedback, ['impact']);
});

function pointerFixture(canOpen = () => true) {
  const doc = Object.assign(new EventTarget(), { defaultView: new EventTarget(), visibilityState: 'visible' });
  const fx = fixture(canOpen, 120, 12);
  const down = () => trackHapticPointer(doc as unknown as Document, fx.press, point);
  const fire = (type: string, patch: Partial<typeof point> = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), point, patch);
    assert.equal(doc.dispatchEvent(event), true, 'tracking never prevents native scrolling');
  };
  const assertReleased = () => {
    for (const name of ['pointermove', 'pointerup', 'pointercancel', 'contextmenu', 'visibilitychange']) assert.equal(getEventListeners(doc, name).length, 0);
    assert.equal(getEventListeners(doc.defaultView, 'blur').length, 0);
    assert.equal(fx.press.pointerId, undefined);
  };
  return { ...fx, doc, down, fire, assertReleased };
}

test('document tracking disarms on scroll, second touch, Escape, veto, early release or pointercancel', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { doc, down, fire, states, assertReleased, press } = pointerFixture();
  for (const end of [() => fire('pointermove', { clientY: 31 }), () => fire('pointerup'),
    () => fire('pointerdown', { pointerId: 9 }), () => doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
    () => fire('pointercancel'), () => press.cancel()]) {
    down();
    t.mock.timers.tick(80);
    end();
    assertReleased();
    t.mock.timers.tick(400);
    assert.equal(states.length, 0);
  }
  down();
  t.mock.timers.tick(180);
  fire('pointercancel');
  assertReleased();
  t.mock.timers.tick(350);
  assert.deepEqual(states.at(-1), idleHapticState);
  const veto = pointerFixture(() => false);
  veto.down();
  t.mock.timers.tick(350);
  veto.assertReleased();
  assert.equal(veto.press.isOpen, false);
});

test('opening point excludes pre-hold drift and release jitter, even directly over an item', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { down, fire, press, states, selected, feedback, assertReleased } = pointerFixture();
  down();
  fire('pointermove', { clientX: 49 });
  t.mock.timers.tick(350);
  for (const dx of [0.5, 5, 10, 11.99]) fire('pointermove', { clientX: 49 + dx });
  assert.equal(states.at(-1)?.activeItemId, null);
  fire('pointerup');
  assertReleased();
  assert.equal(press.isOpen, true);
  assert.deepEqual(selected, []);
  assert.deepEqual(feedback, ['impact']);
});

test('sliding unlocks at exactly 12 px, stays unlocked on return and resets for each hold', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, states, feedback, selected } = fixture(undefined, 120, 12);
  press.down(point);
  t.mock.timers.tick(350);
  press.move({ ...point, clientX: 52 });
  assert.equal(states.at(-1)?.activeItemId, 'copy');
  press.move({ ...point, clientX: 140 });
  press.move(point);
  assert.equal(states.at(-1)?.activeItemId, 'copy');
  press.up(point);
  assert.deepEqual(selected, ['copy']);
  assert.deepEqual(feedback, ['impact', 'tick', 'tick']);
  press.down(point);
  t.mock.timers.tick(350);
  press.move(point);
  press.up(point);
  assert.equal(press.isOpen, true);
  assert.deepEqual(selected, ['copy']);
});

test('pointercancel detaches only the active pointer and a late synthetic mask click cannot dismiss', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { doc, down, fire, press, states, selected, assertReleased } = pointerFixture();
  down();
  t.mock.timers.tick(350);
  const mask = hapticMaskHandlers(press, Date.now());
  fire('pointermove', { clientY: 80 });
  fire('pointercancel', { pointerId: 9 });
  assert.equal(press.pointerId, point.pointerId);
  assert.equal(states.at(-1)?.activeItemId, 'quote');
  t.mock.timers.tick(50);
  fire('pointercancel');
  assertReleased();
  assert.deepEqual(states.at(-1), { ...idleHapticState, open: true });
  fire('pointermove');
  fire('pointerup');
  assert.deepEqual(selected, []);
  assert.equal(getEventListeners(doc, 'click').length, 1);
  t.mock.timers.tick(1000);
  assert.equal(getEventListeners(doc, 'click').length, 0);
  const click = new Event('click', { cancelable: true });
  mask.onClick(click);
  assert.equal(click.defaultPrevented, true);
  assert.equal(click.cancelBubble, true);
  assert.equal(press.isOpen, true);
  mask.onPointerDown(Object.assign(new Event('pointerdown'), point, { pointerId: 9 }));
  assert.equal(press.isOpen, false);
});

test('only a fresh primary mask down at or after 120 ms can dismiss the open menu', t => {
  t.mock.timers.enable({ apis: ['Date','setTimeout'] });
  const { down, fire, press } = pointerFixture();
  down();
  t.mock.timers.tick(350);
  const mask = hapticMaskHandlers(press, Date.now());
  const tap = (patch: Partial<typeof point>) => {
    fire('pointerdown', patch);
    assert.equal(press.isOpen, true, 'document capture must defer to the mask');
    const event = Object.assign(new Event('pointerdown', { cancelable: true }), point, patch);
    mask.onPointerDown(event);
    return event;
  };
  t.mock.timers.tick(119);
  assert.equal(tap({ pointerId: 9 }).defaultPrevented, false);
  t.mock.timers.tick(1);
  for (const patch of [{}, { pointerId: 9, isPrimary: false }, { pointerId: 9, button: 2 }]) {
    assert.equal(tap(patch).defaultPrevented, false);
    assert.equal(press.isOpen, true);
  }
  const outside = tap({ pointerId: 9 });
  assert.equal(outside.defaultPrevented, true);
  assert.equal(outside.cancelBubble, true);
  assert.equal(press.isOpen, false);
});

test('native context menu and transient blur cannot interrupt a hold, hidden documents and Escape dismiss', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reason of ['hidden', 'Escape']) {
    const { doc, down, press, assertReleased } = pointerFixture();
    down();
    assert.equal(doc.dispatchEvent(new Event('contextmenu', { cancelable: true })), false);
    t.mock.timers.tick(500);
    assert.equal(doc.dispatchEvent(new Event('contextmenu', { cancelable: true })), false);
    doc.defaultView.dispatchEvent(new Event('blur'));
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(press.isOpen, true);
    if (reason === 'hidden') {
      doc.visibilityState = 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
    } else doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    assert.equal(press.isOpen, false);
    assertReleased();
    assert.equal(doc.dispatchEvent(new Event('contextmenu', { cancelable: true })), true);
  }
});

test('document slide selection survives leaving the trigger and dispatches once on the matching release', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { doc, down, fire, selected, feedback, assertReleased } = pointerFixture();
  down();
  t.mock.timers.tick(350);
  fire('pointermove', { clientY: 80 });
  fire('pointerup', { pointerId: 9 });
  assert.deepEqual(selected, []);
  fire('pointerup');
  fire('pointerup');
  assertReleased();
  assert.deepEqual(feedback, ['impact', 'tick']);
  assert.deepEqual(selected, ['quote']);
  t.mock.timers.tick(650);
  assert.equal(getEventListeners(doc, 'click').length, 0);
});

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
  assert.equal(canHoldMessage('touch', target('p'), false, true), false);
  assert.equal(canHoldMessage('touch', target('p'), false, false), true);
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

test('send stays above the button while messages follow the finger independently of bubble edges', () => {
  const viewport = { top: 20, left: 10, bottom: 620, right: 360 };
  const low = { top: 550, bottom: 590, left: 310, right: 350 };
  assert.deepEqual(fitHapticMenu('send', low, viewport, 296, 160, 330, 570),
    { left: 44, maxHeight: 522, up: true, origin: 'bottom right' });
  const long = { top: -600, bottom: 1900, left: -100, right: 600 };
  for (const box of [low, long]) {
    const up = fitHapticMenu('message', box, viewport, 220, 320, 180, 500);
    assert.deepEqual(up, { left: 60, maxHeight: 466, up: true, origin: '110px 100%' });
    assert.equal(viewport.top + up.maxHeight, 500 - 14);
    const down = fitHapticMenu('message', box, viewport, 220, 320, 32, 110);
    assert.deepEqual(down, { left: 0, maxHeight: 496, up: false, origin: '22px 0%' });
    assert.equal(viewport.bottom - down.maxHeight, 110 + 14);
    assert.deepEqual(fitHapticMenu('message', box, viewport, 220, 220, 350, 320),
      { left: 130, maxHeight: 286, up: true, origin: '210px 100%' });
  }
});

test('long messages leave a 14 px finger gap and scroll internally whenever one side offers 180 px', () => {
  const box = { left: 0, right: 350, top: -800, bottom: 1900 };
  for (const height of [220, 387, 388, 420, 600, 640, 810]) {
    const viewport = { left: 10, top: 20, right: 360, bottom: 20 + height };
    for (const y of [0, height / 2 - 1, height / 2, height / 2 + 1, height - 1]) {
      const pressY = viewport.top + y;
      const space = Math.max(y, height - y) - 14;
      for (const menuHeight of [160, 220, 320, 350, 900]) {
        const fit = fitHapticMenu('message', box, viewport, 220, menuHeight, 185, pressY);
        assert.equal(fit.up, y >= height / 2);
        assert.ok(fit.maxHeight <= height);
        if (space >= 180) {
          assert.equal(fit.maxHeight, space);
          const edge = fit.up ? viewport.top + fit.maxHeight : viewport.bottom - fit.maxHeight;
          assert.equal(Math.abs(edge - pressY), 14);
        } else if (menuHeight > space) assert.equal(fit.maxHeight, Math.min(height, menuHeight));
      }
    }
  }
});

test('spotlight intersects the safe viewport and stream on both axes and rejects empty intersections', () => {
  const box = { top: -500, bottom: 1200, left: -20, right: 420 };
  const stream = { top: 94, bottom: 510, left: 0, right: 340 };
  const viewport = { top: 12, bottom: 620, left: 12, right: 365 };
  const clip = clipSpotlightBounds(stream, viewport)!;
  assert.deepEqual(clipSpotlightBounds(box, clip), { top: 94, bottom: 510, left: 12, right: 340 });
  assert.equal(clipSpotlightBounds({ ...box, top: 510 }, clip), null);
  assert.equal(clipSpotlightBounds({ ...box, right: 8 }, clip), null);
  assert.equal(clipSpotlightBounds({ ...box, bottom: 90 }, clip), null);
});

function messageMenu(senderKind: 'user' | 'partner', threadId: string | null, inspect: boolean) {
  const message: ChatMessageRecord = { id: 'm', rowId: 1, streamSeq: 1, conversationId: 'c', threadId,
    senderKind, senderId: 's', content: 'text', mentions: [], createdAt: '2026-01-01T00:00:00Z' };
  const html = renderToStaticMarkup(createElement(MessageActionBar, {
    message, conversationId: 'c', threadId, copySource: 'text', canInspectProcess: inspect, hasThread: false,
    onStartEdit() {}, onOpenRewind() {}, onInspectProcess() {},
  }, createElement(MessageHapticMenu, { onSelectText() {} })));
  return html.split('role="toolbar"')[0];
}

test('SSR uses the live action set for user, partner and thread messages', () => {
  const user = messageMenu('user', null, false);
  assert.equal(user.match(/role="menuitem"/g)?.length, 8);
  assert.match(user, /data-haptic-item="copy".*data-haptic-item="quote".*data-haptic-item="edit"/);
  assert.match(user, /msg-menu-thread.*msg-menu-copy-link.*msg-action-rewind.*msg-action-fork/);
  assert.doesNotMatch(user, /action-inspect-process-btn/);
  const partner = messageMenu('partner', null, true);
  assert.equal(partner.match(/role="menuitem"/g)?.length, 7);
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

test('Select text is the first item before Copy for user, partner and thread messages', () => {
  for (const html of [messageMenu('user', null, false), messageMenu('partner', null, true), messageMenu('partner', 'thread', false)]) {
    const items = Array.from(html.matchAll(/<button[^>]*role="menuitem"[^>]*>/g), match => match[0]);
    assert.match(items[0], /data-haptic-item="select-text"/);
    assert.match(items[1], /data-haptic-item="copy"/);
    assert.match(html, /选择文本/);
    assert.match(html, /data-haptic-item="quote".*mbot-msg-haptic-menu__divider/);
  }
});

test('the selection bar is opt-in and exposes the hint and Done button', () => {
  const idle = renderToStaticMarkup(createElement(HapticMessageBubble, { className: 'mbot-msg-bubble', children: 'test' }));
  assert.doesNotMatch(idle, /mbot-msg-bubble--selecting|msg-selecting-bar/);
  assert.doesNotMatch(idle, /data-swipe-ignore/);
  const bar = renderToStaticMarkup(createElement(MessageBubbleSurface, {
    className: 'mbot-msg-bubble', selecting: true, onDone() {}, children: 'text',
  }));
  assert.match(bar, /mbot-msg-bubble--selecting" data-swipe-ignore="true"/);
  assert.match(bar, /class="mbot-msg-selecting-bar" data-testid="msg-selecting-bar"/);
  assert.match(bar, /自由选字中.*data-testid="msg-selecting-done".*完成选字/);
});

test('sliding onto Select text activates its click handler once on release', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const click = t.mock.fn();
  const item = { dataset: { hapticItem: 'select-text' }, matches: () => false, closest: () => item, click };
  const panel = { contains: () => true, querySelectorAll: () => [item] } as unknown as HTMLElement;
  const press = new HapticLongPress({
    onChange() {}, feedback() {}, resolveItem: () => hitHapticItem(panel, item as unknown as Element),
    onSelect: id => selectHapticItem(panel, id),
  });
  press.down(point);
  t.mock.timers.tick(350);
  press.move(point);
  assert.equal(click.mock.callCount(), 0);
  press.up(point);
  assert.equal(click.mock.callCount(), 1);
  assert.equal(press.isOpen, false);
});

test('selection survives bubble and portaled toolbar taps, exits on outside press or Escape, and cleans up', t => {
  class Target {
    toolbar = false;
    closest(selector: string) { return this.toolbar && selector === '.mbot-selection-toolbar' ? this : null; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: Target });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Element', original);
    else Reflect.deleteProperty(globalThis, 'Element');
  });
  const doc = new EventTarget();
  const inside = new Target();
  const toolbarChild = new Target();
  toolbarChild.toolbar = true;
  const bubble = { ownerDocument: doc, contains: (target: Target) => target === inside } as unknown as HTMLElement;
  const finish = t.mock.fn();
  const detach = listenForSelectionExit(bubble, finish);
  const outside = new Target();
  const pointer = (type: string, target: Target, x = 0, y = 0) => {
    const event = Object.assign(new Event(type), { ...point, clientX: x, clientY: y });
    doc.dispatchEvent(Object.defineProperty(event, 'target', { value: target }));
  };
  const key = (value: string) => doc.dispatchEvent(Object.assign(new Event('keydown'), { key: value }));
  for (const target of [inside, toolbarChild]) {
    pointer('pointerdown', target);
    pointer('pointerup', outside);
  }
  key('Enter');
  pointer('pointerdown', outside);
  pointer('pointerup', outside, 0, 11);
  pointer('pointerdown', outside);
  pointer('pointermove', outside, 0, 90);
  pointer('pointerup', outside);
  pointer('pointerdown', outside);
  pointer('pointercancel', outside);
  pointer('pointerup', outside);
  pointer('pointerdown', outside);
  pointer('pointerup', toolbarChild);
  pointer('pointerdown', outside);
  assert.equal(finish.mock.callCount(), 0);
  pointer('pointerup', outside, 6, 8);
  assert.equal(finish.mock.callCount(), 1);
  key('Escape');
  assert.equal(finish.mock.callCount(), 2);
  detach();
  pointer('pointerdown', outside);
  pointer('pointerup', outside);
  key('Escape');
  assert.equal(finish.mock.callCount(), 2);
});

test('selection CSS enables native text handles and excludes the compact action bar', () => {
  const css = readFileSync(new URL('../src/styles/hapticMenu.css', import.meta.url), 'utf8');
  const selecting = css.match(/\.mbot-msg-bubble--selecting\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(selecting, /(?:^|\s)user-select:\s*text;/);
  assert.match(selecting, /-webkit-user-select:\s*text;/);
  assert.match(selecting, /-webkit-touch-callout:\s*default;/);
  const bar = css.match(/\.mbot-msg-selecting-bar\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(bar, /(?:^|\s)user-select:\s*none;/);
  assert.match(bar, /-webkit-user-select:\s*none;/);
  const height = css.match(/\.mbot-msg-selecting-bar > button\s*\{[^}]*min-height:\s*(\d+)px/);
  assert.ok(Number(height?.[1]) >= 28);
  assert.doesNotMatch(css, /backdrop-filter\s*:[^;{}]*blur\s*\(/i);
});

function installGlobal(t: import('node:test').TestContext, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  });
}

test('positioning keeps the panel at the press and cuts only the visible stream out of the mask', t => {
  installGlobal(t, 'window', { innerWidth: 400, innerHeight: 800 });
  class Menu { scrollHeight = 318; offsetHeight = 320; clientHeight = 318; }
  installGlobal(t, 'HTMLElement', Menu);
  const stream = { top: 100, bottom: 620, left: 0, right: 400 };
  const element = {
    offsetWidth: 400, offsetHeight: 2000,
    getBoundingClientRect: () => ({ top: -500, left: 0, width: 400, height: 2000 }),
    closest: (selector: string) => {
      assert.equal(selector, '.mbot-chat-stream, .mbot-thread-drawer__body');
      return { getBoundingClientRect: () => stream };
    },
  } as unknown as HTMLElement;
  const vars = new Map<string, string>();
  const bounds = { top: 30, left: 12, right: 388, bottom: 770 };
  const panel = {
    offsetWidth: 220, firstElementChild: new Menu(), style: {},
    parentElement: {
      parentElement: { style: { setProperty: (name: string, value: string) => vars.set(name, value) } },
      getBoundingClientRect: () => bounds,
    },
  } as unknown as HTMLElement;
  const anchor = { element, x: 235, y: 440 };
  positionHapticMenu(panel, anchor, 'message');
  assert.equal(panel.style.left, '113px');
  assert.equal(panel.style.bottom, '344px');
  assert.equal(panel.style.transformOrigin, '110px 100%');
  assert.match(vars.get('--haptic-spotlight')!, /M26 100 .*H26 Q12 620/);
  // A 320 px menu is taller than either side of a 600 px safe viewport.
  bounds.bottom = 630;
  for (const y of [329, 331]) {
    positionHapticMenu(panel, { ...anchor, y }, 'message');
    const offset = parseFloat(y < 330 ? panel.style.top : panel.style.bottom);
    assert.equal(panel.style.maxHeight, '287px');
    assert.equal(y < 330 ? 30 + offset : 630 - offset, y < 330 ? y + 14 : y - 14);
  }
  bounds.bottom = 390;
  positionHapticMenu(panel, { ...anchor, y: 210 }, 'message');
  assert.equal(panel.style.maxHeight, '320px');
  assert.equal(panel.style.bottom, '20px');
  bounds.bottom = 770;
  stream.top = 810;
  positionHapticMenu(panel, anchor, 'message');
  assert.equal(vars.get('--haptic-spotlight'), 'none');
});

test('open layers block background wheel and touchmove until final cleanup, while their panel scrolls', t => {
  const flags = new Map<string, string>();
  const doc = Object.assign(new EventTarget(), { documentElement: {
    setAttribute: (name: string, value: string) => flags.set(name, value), removeAttribute: (name: string) => flags.delete(name),
  } });
  class Target { closest(selector: string) { return selector === '.mbot-haptic-panel' ? this : null; } }
  installGlobal(t, 'document', doc);
  installGlobal(t, 'Element', Target);
  const scroll = (type: string, target: object) => {
    const event = Object.defineProperty(new Event(type, { cancelable: true }), 'target', { value: target });
    doc.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const unlock = lockHapticBackground();
  const unlockSecond = lockHapticBackground();
  unlockSecond();
  assert.equal(flags.get('data-haptic-open'), 'true');
  assert.equal(scroll('contextmenu', doc), true);
  assert.equal(scroll('contextmenu', new Target()), true);
  for (const type of ['wheel', 'touchmove']) {
    assert.equal(scroll(type, doc), true);
    assert.equal(scroll(type, new Target()), false);
  }
  unlock();
  assert.equal(flags.has('data-haptic-open'), false);
  assert.equal(scroll('contextmenu', doc), false);
  assert.equal(scroll('wheel', doc), false);
  assert.equal(scroll('touchmove', doc), false);
});

test('menu density, stream clipping and the mobile task pill leave adjacent controls unobstructed', () => {
  const css = readFileSync(new URL('../src/styles/hapticMenu.css', import.meta.url), 'utf8');
  assert.match(css, /--haptic-edge: 12px/);
  assert.match(css, /\.mbot-msg-haptic-menu\s*\{[^}]*width: min\(220px,[^}]*padding: 4px;[^}]*border-radius: 14px;/);
  assert.match(css, /\.mbot-msg-haptic-menu \.mbot-msg-more-menu__item\s*\{[^}]*min-height: 38px;/);
  assert.match(css, /\.mbot-msg-selecting-bar\s*\{[^}]*height: 28px;/);
  assert.match(css, /:root\[data-haptic-open='true'\] \.mbot-chat-scroll-bottom-btn\s*\{[^}]*opacity: 0;[^}]*pointer-events: none;/);
  for (const block of css.matchAll(/\.mbot-msg-bubble--(?:lifted|selecting)\s*\{([^}]+)\}/g)) {
    assert.doesNotMatch(block[1], /z-index:|top:|position:\s*(fixed|sticky)/);
  }
  const live = readFileSync(new URL('../src/features/chat/liveRunningTasks.css', import.meta.url), 'utf8');
  assert.doesNotMatch(live, /margin-bottom:\s*44px/);
  assert.match(live, /\.mbot-live-tasks-header-btn--compact\s*\{/);
});

test('message surface keeps text stationary and reserves native selection for explicit touch selection mode', () => {
  const css = readFileSync(new URL('../src/styles/hapticMenu.css', import.meta.url), 'utf8');
  const pressing = Array.from(css.matchAll(/\.mbot-msg-bubble--pressing\s*\{([^}]+)\}/g), match => match[1]).join('\n');
  assert.match(pressing, /box-shadow:|background-color:/);
  assert.doesNotMatch(pressing, /transform|scale\(/);
  assert.doesNotMatch(css, /:root\[data-haptic-open='true'\][^{]*\{[^}]*overflow-y:\s*hidden/);
  assert.match(css, /\.mbot-composer-send-btn--pressing[^{]*\{[^}]*transform:\s*scale\(0\.90\)/);
  const coarse = css.match(/@media \(pointer: coarse\)\s*\{\s*\.mbot-msg-bubble:not\(\.mbot-msg-bubble--selecting\)\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(coarse, /-webkit-touch-callout:\s*none;/);
  assert.match(coarse, /-webkit-user-select:\s*none;/);
  assert.match(coarse, /\suser-select:\s*none;/);
  assert.match(css, /\.mbot-msg-bubble--selecting\s*\{[^}]*user-select:\s*text;/);
  const trigger = readFileSync(new URL('../src/features/chat/MessageHapticMenu.tsx', import.meta.url), 'utf8');
  assert.match(trigger, /useHapticMenu\(!selecting, noSelection, \{ pressDelayMs: 120, slideThresholdPx: 12 \}\)/);
  const fallback = css.match(/\.mbot-msg-bubble--pressing,\s*\.mbot-msg-bubble--lifted\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(fallback, /-webkit-touch-callout:\s*none;/);
  assert.match(fallback, /-webkit-user-select:\s*none;/);
  assert.match(fallback, /\suser-select:\s*none;/);
  const menu = readFileSync(new URL('../src/components/ui/HapticMenu.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(menu, /setPointerCapture|onLostPointerCapture|releasePointerCapture/);
});
