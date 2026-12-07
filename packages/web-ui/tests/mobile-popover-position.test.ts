/**
 * Purpose: Unit tests for mobile (<= 640px) UnifiedModelSelector popover viewport clamping.
 * Context: Ensures model selector popover never clips off the left/right/top/bottom edges on narrow phones.
 * Exports/Usage: Run via `npm --prefix packages/web-ui run test`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`) and ../src/features/model-selector/mobilePopoverPosition.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { computeMobilePopoverStyle } from '../src/features/model-selector/mobilePopoverPosition.ts';

test('computeMobilePopoverStyle returns undefined on desktop viewports (> 640px)', () => {
  const style = computeMobilePopoverStyle({
    anchorRect: { top: 700, bottom: 730 },
    placement: 'top',
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(style, undefined);
});

test('computeMobilePopoverStyle pins popover to 8px left/right margins above composer on phone', () => {
  const style = computeMobilePopoverStyle({
    anchorRect: { top: 760, bottom: 788 },
    placement: 'top',
    viewportWidth: 390,
    viewportHeight: 844,
  });
  assert.ok(style);
  assert.equal(style.position, 'fixed');
  assert.equal(style.left, 8);
  assert.equal(style.right, 8);
  assert.equal(style.width, 'auto');
  assert.equal(style.top, 'auto');
  assert.equal(style.bottom, 92); // 844 - 760 + 8
  assert.equal(style.maxHeight, 744); // 844 - 92 - 8
});

test('computeMobilePopoverStyle flips below when top placement has insufficient space above', () => {
  const style = computeMobilePopoverStyle({
    anchorRect: { top: 60, bottom: 88 },
    placement: 'top',
    viewportWidth: 375,
    viewportHeight: 667,
  });
  assert.ok(style);
  assert.equal(style.bottom, 'auto');
  assert.equal(style.top, 96); // 88 + 8
  assert.equal(style.maxHeight, 563);
});

test('computeMobilePopoverStyle flips above when bottom placement is near viewport bottom', () => {
  const style = computeMobilePopoverStyle({
    anchorRect: { top: 580, bottom: 610 },
    placement: 'bottom',
    viewportWidth: 375,
    viewportHeight: 667,
  });
  assert.ok(style);
  assert.equal(style.top, 'auto');
  assert.equal(style.bottom, 95); // 667 - 580 + 8
});
