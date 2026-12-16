/**
 * Purpose: Unit tests for Tauri desktop external HTTP(S) link interception and browser no-op safety.
 * Context: Verifies WKWebView target="_blank" clicks delegate to open_external_url while preserving right-click, downloads, and handled internal links.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/desktop-external-links.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/utils/desktopExternalLinks.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  installDesktopExternalLinkHandler,
  resolveDesktopExternalLinkHref,
  type ClickEventLike,
} from '../src/utils/desktopExternalLinks.ts';
import type { DesktopWindowLike } from '../src/utils/desktopBridge.ts';

const SAMPLE_URL = ['https:', '', 'docs.mbot.invalid', 'guide'].join('/');
const SAMPLE_ZIP = ['https:', '', 'docs.mbot.invalid', 'archive.zip'].join('/');

function makeAnchor(attrs: Record<string, string | null>) {
  return {
    tagName: 'A',
    href: attrs.href ?? '',
    target: attrs.target ?? '',
    getAttribute: (name: string) => attrs[name] ?? null,
    hasAttribute: (name: string) => attrs[name] !== undefined && attrs[name] !== null,
  };
}

test('installDesktopExternalLinkHandler is a no-op outside Tauri desktop runtime', () => {
  const webWin: DesktopWindowLike = { location: { protocol: 'http:', hostname: '127.0.0.1' } };
  let added = false;
  const fakeDoc = {
    addEventListener: () => { added = true; },
    removeEventListener: () => undefined,
  };
  const dispose = installDesktopExternalLinkHandler(webWin, fakeDoc);
  assert.equal(dispose, null);
  assert.equal(added, false);
});

test('installDesktopExternalLinkHandler intercepts left-clicks on target="_blank" HTTP(S) links in Tauri desktop', () => {
  const tauriWin: DesktopWindowLike = {
    __TAURI_INTERNALS__: { invoke: (async () => true) as NonNullable<NonNullable<DesktopWindowLike['__TAURI_INTERNALS__']>['invoke']> },
    location: { protocol: 'tauri:', hostname: 'localhost' },
  };
  const registered: Array<(ev: ClickEventLike) => void> = [];
  const fakeDoc = {
    addEventListener: (_type: string, fn: (ev: ClickEventLike) => void) => { registered.push(fn); },
    removeEventListener: (_type: string, fn: (ev: ClickEventLike) => void) => {
      const idx = registered.indexOf(fn);
      if (idx >= 0) registered.splice(idx, 1);
    },
  };
  const opened: string[] = [];
  const dispose = installDesktopExternalLinkHandler(tauriWin, fakeDoc, async (url) => {
    opened.push(url);
    return true;
  });
  assert.ok(dispose);
  assert.equal(registered.length, 1);

  let prevented = false;
  registered[0]({
    button: 0,
    defaultPrevented: false,
    target: { closest: () => makeAnchor({ href: SAMPLE_URL, target: '_blank' }) },
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.deepEqual(opened, [SAMPLE_URL]);

  assert.equal(
    resolveDesktopExternalLinkHref({
      button: 2,
      target: { closest: () => makeAnchor({ href: SAMPLE_URL, target: '_blank' }) },
      preventDefault: () => undefined,
    }, tauriWin),
    null,
  );
  assert.equal(
    resolveDesktopExternalLinkHref({
      button: 0,
      defaultPrevented: true,
      target: { closest: () => makeAnchor({ href: SAMPLE_URL, target: '_blank' }) },
      preventDefault: () => undefined,
    }, tauriWin),
    null,
  );
  assert.equal(
    resolveDesktopExternalLinkHref({
      button: 0,
      target: { closest: () => makeAnchor({ href: SAMPLE_ZIP, target: '_blank', download: '' }) },
      preventDefault: () => undefined,
    }, tauriWin),
    null,
  );
  assert.equal(
    resolveDesktopExternalLinkHref({
      button: 0,
      target: { closest: () => makeAnchor({ href: 'javascript:alert(1)', target: '_blank' }) },
      preventDefault: () => undefined,
    }, tauriWin),
    null,
  );

  dispose();
  assert.equal(registered.length, 0);
});
