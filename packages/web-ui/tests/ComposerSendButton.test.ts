/** Purpose: Verify the single send/stop control and its delivery menu.
 * Context: React SSR and deterministic pointer timing without browser dependencies.
 * Usage: node --test tests/ComposerSendButton.test.ts */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HapticLongPress } from '../src/utils/hapticLongPress.ts';
import { ensureTsxHooks } from './registerTsxHooks.ts';

ensureTsxHooks();
const { ComposerSendButton, SendModePopover } = await import('../src/features/composer/ComposerSendButton.tsx');
const { canOpenSendContext } = await import('../src/features/composer/composerSendPress.ts');
const point = { pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 0, clientX: 20, clientY: 20 };

for (const isRunning of [false, true]) {
  for (const canSend of [false, true]) {
    test(`single primary control when running=${isRunning}, sendable=${canSend}`, () => {
      const html = renderToStaticMarkup(createElement(ComposerSendButton, {
        isRunning, canSend, sending: false, sendLabel: 'Send', stopLabel: 'Stop',
        onSend() {}, onStop() {}, onSendWithMode() {}, onInterruptAndSend() {},
      }));
      assert.equal(html.match(/<button\b/g)?.length, 1);
      assert.equal(html.includes('disabled='), !isRunning && !canSend);
      assert.equal(html.includes('aria-label="Stop"'), isRunning && !canSend);
      assert.equal(html.includes('mbot-composer-send-btn--stop'), isRunning && !canSend);
      assert.equal(html.includes('aria-haspopup="menu"'), isRunning && canSend);
      assert.doesNotMatch(html, /send-mode-trigger|send-btn--secondary|send-mode-popover/);
    });
  }
}

test('delivery menu renders Steer, danger interrupt and Queue in order', () => {
  const html = renderToStaticMarkup(createElement(SendModePopover, {
    engine: 'claude-code', deliveryMode: 'queue', onChooseMode() {}, onInterruptAndSend() {},
  }));
  const items = html.split('<button ').slice(1);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.match(/data-haptic-item="([^"]+)"/)?.[1]), ['steer', 'interrupt', 'queue']);
  assert.match(items[0], /Steer.*原生支持实时引导/);
  assert.match(items[1], /mbot-send-mode-option--danger.*中断并发送/);
  assert.match(items[2], /Queue.*等待当前任务完成后自动发送/);
});

function fixture() {
  const calls: string[] = [];
  const press = new HapticLongPress({
    onChange: (state) => { if (state.open && !state.activeItemId) calls.push('open'); },
    resolveItem: (_, y) => y < 0 ? 'steer' : null,
    onSelect: (id) => calls.push(id),
  });
  const click = () => { if (!press.consumeClick()) calls.push('send'); };
  return { calls, press, click };
}

test('350 ms hold opens once, suppresses release and allows the next short click', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, press, click } = fixture();
  press.down(point);
  press.move({ ...point, clientX: 26, clientY: 28 });
  t.mock.timers.tick(349);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, ['open']);
  press.up(point);
  click();
  assert.deepEqual(calls, ['open']);
  press.down(point);
  t.mock.timers.tick(349);
  press.up(point);
  click();
  t.mock.timers.tick(350);
  assert.deepEqual(calls, ['open', 'send']);
});

test('movement over 10 px cancels the hold even after returning to the origin', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, press, click } = fixture();
  press.down(point);
  press.move({ ...point, clientX: 28, clientY: 28 });
  press.move(point);
  t.mock.timers.tick(350);
  click();
  assert.deepEqual(calls, ['send']);
});

test('disabled menus, secondary input, multiple touches and pointer cancellation never open a menu', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, press } = fixture();
  assert.equal(canOpenSendContext(false, 'mouse'), false);
  t.mock.timers.tick(350);
  press.down({ ...point, button: 2 });
  t.mock.timers.tick(350);
  press.down(point);
  press.down({ ...point, pointerId: 2, isPrimary: false });
  t.mock.timers.tick(350);
  press.down(point);
  press.cancel();
  t.mock.timers.tick(350);
  assert.deepEqual(calls, []);
});

test('a running turn remains stoppable while the send request settles', () => {
  const html = renderToStaticMarkup(createElement(ComposerSendButton, {
    isRunning: true, canSend: false, sending: true, onSend() {}, onStop() {},
  }));
  assert.match(html, /mbot-composer-send-btn--stop/);
  assert.doesNotMatch(html, /disabled=|mbot-spinner/);
});

test('touch contextmenu waits for the hold and desktop right-click opens immediately', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, press, click } = fixture();
  press.down(point);
  assert.equal(canOpenSendContext(true, 'touch'), false);
  t.mock.timers.tick(349);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  press.up(point);
  click();
  assert.deepEqual(calls, ['open']);
  press.down({ ...point, button: 2 });
  assert.equal(canOpenSendContext(true, 'mouse'), true);
  press.open();
  assert.deepEqual(calls, ['open', 'open']);
  press.down(point);
  press.up(point);
  click();
  assert.deepEqual(calls, ['open', 'open', 'send']);
});

test('sliding upward invokes only the selected delivery and blocks the default send', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { press, calls, click } = fixture();
  press.down(point);
  t.mock.timers.tick(350);
  press.move({ ...point, clientY: -50 });
  press.up(point);
  click();
  assert.deepEqual(calls, ['open', 'steer']);
  assert.equal(press.isOpen, false);
});
