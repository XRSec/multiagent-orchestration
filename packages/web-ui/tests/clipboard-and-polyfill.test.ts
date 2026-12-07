/**
 * Purpose: Unit tests for unified clipboard fallback and insecure-context polyfills (plain HTTP / LAN).
 * Context: Verifies copyTextToClipboard fallback behavior and installInsecureContextPolyfills without DOM framework overhead.
 * Exports/Usage: Run via `npm --prefix packages/web-ui run test`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`), ../src/utils/clipboard.ts, ../src/utils/insecureContextPolyfill.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyTextToClipboard, copyViaExecCommand } from '../src/utils/clipboard.ts';
import { installInsecureContextPolyfills } from '../src/utils/insecureContextPolyfill.ts';

function withMockBrowserEnv<T>(
  opts: {
    clipboard?: { writeText?: (text: string) => Promise<void> } | undefined;
    execCommandResult?: boolean;
    onExecCopy?: (copiedText: string) => void;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let capturedTextarea: { value: string; focused: boolean; selected: boolean; removed: boolean } | null = null;

  const mockDocument = {
    body: {
      appendChild(node: unknown) {
        capturedTextarea = node as typeof capturedTextarea;
      },
    },
    activeElement: null,
    createElement(tag: string) {
      assert.equal(tag, 'textarea');
      const el = {
        value: '',
        style: {} as Record<string, string>,
        focused: false,
        selected: false,
        removed: false,
        setAttribute() {},
        focus() { el.focused = true; },
        select() { el.selected = true; },
        setSelectionRange() {},
        remove() { el.removed = true; },
      };
      return el;
    },
    execCommand(cmd: string) {
      assert.equal(cmd, 'copy');
      if (capturedTextarea) opts.onExecCopy?.(capturedTextarea.value);
      return opts.execCommandResult ?? true;
    },
  };

  Object.defineProperty(globalThis, 'navigator', {
    value: opts.clipboard === undefined ? {} : { clipboard: opts.clipboard },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: mockDocument,
    configurable: true,
    writable: true,
  });

  return fn().finally(() => {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (prevDocDesc) Object.defineProperty(globalThis, 'document', prevDocDesc);
    else delete (globalThis as Record<string, unknown>).document;
  });
}

test('copyTextToClipboard uses navigator.clipboard.writeText when available and succeeds', async () => {
  const written: string[] = [];
  let fallbackCalled = false;
  await withMockBrowserEnv(
    {
      clipboard: { writeText: async (text) => { written.push(text); } },
      onExecCopy: () => { fallbackCalled = true; },
    },
    async () => {
      const ok = await copyTextToClipboard('hello-secure');
      assert.equal(ok, true);
      assert.deepEqual(written, ['hello-secure']);
      assert.equal(fallbackCalled, false);
    },
  );
});

test('copyTextToClipboard falls back to execCommand on plain HTTP when navigator.clipboard is missing', async () => {
  const fallbackCopied: string[] = [];
  await withMockBrowserEnv(
    {
      clipboard: undefined,
      execCommandResult: true,
      onExecCopy: (text) => fallbackCopied.push(text),
    },
    async () => {
      const ok = await copyTextToClipboard('lan-link-sample?conv=abc');
      assert.equal(ok, true);
      assert.deepEqual(fallbackCopied, ['lan-link-sample?conv=abc']);
    },
  );
});

test('copyTextToClipboard falls back to execCommand when navigator.clipboard.writeText rejects', async () => {
  const fallbackCopied: string[] = [];
  await withMockBrowserEnv(
    {
      clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } },
      execCommandResult: true,
      onExecCopy: (text) => fallbackCopied.push(text),
    },
    async () => {
      const ok = await copyTextToClipboard('retry-via-exec');
      assert.equal(ok, true);
      assert.deepEqual(fallbackCopied, ['retry-via-exec']);
    },
  );
});

test('copyViaExecCommand returns false on empty string or failing execCommand', async () => {
  await withMockBrowserEnv({ execCommandResult: false }, async () => {
    assert.equal(copyViaExecCommand(''), false);
    assert.equal(copyViaExecCommand('non-empty'), false);
  });
});

test('installInsecureContextPolyfills installs clipboard and randomUUID only when missing', async () => {
  const copied: string[] = [];
  await withMockBrowserEnv(
    {
      clipboard: undefined,
      execCommandResult: true,
      onExecCopy: (text) => copied.push(text),
    },
    async () => {
      const fakeGlobal: Record<string, unknown> = { crypto: {} };
      const fakeNav: Record<string, unknown> = {};
      installInsecureContextPolyfills({ globalObject: fakeGlobal, navigatorObject: fakeNav });

      const cryptoObj = fakeGlobal.crypto as { randomUUID?: () => string };
      assert.equal(typeof cryptoObj.randomUUID, 'function');
      const uuid = cryptoObj.randomUUID!();
      assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      const clip = fakeNav.clipboard as { writeText?: (text: string) => Promise<void> };
      assert.equal(typeof clip?.writeText, 'function');
      await clip.writeText!('polyfilled-text');
      assert.deepEqual(copied, ['polyfilled-text']);
    },
  );
});
