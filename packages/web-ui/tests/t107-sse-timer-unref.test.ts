/**
 * Purpose: Track T107 frontend tests for event-loop-safe unrefTimer and daemonStore SSE timer hygiene.
 * Context: Ensures Node.js unit tests never hang indefinitely when daemonReconnect or daemonSse schedules default timers.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t107-sse-timer-unref.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (node:test, node:assert/strict, node:child_process).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unrefTimer } from '../src/store/daemonReconnect.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_DIR = path.resolve(__dirname, '..');

describe('T107 unrefTimer and SSE event-loop safety', () => {
  it('calls unref() on Node Timeout handles and safely ignores numeric browser timer IDs', () => {
    let unrefCalled = 0;
    const fakeNodeTimer = {
      unref() {
        unrefCalled += 1;
      },
    };
    const returnedObj = unrefTimer(fakeNodeTimer);
    assert.equal(returnedObj, fakeNodeTimer);
    assert.equal(unrefCalled, 1);

    const browserNumericId = unrefTimer(42);
    assert.equal(browserNumericId, 42);
    assert.equal(unrefTimer(null), null);
    assert.equal(unrefTimer(undefined), undefined);

    const realTimer = unrefTimer(globalThis.setTimeout(() => undefined, 60_000));
    assert.equal(typeof realTimer.hasRef, 'function');
    assert.equal(realTimer.hasRef(), false);
    globalThis.clearTimeout(realTimer);
  });

  it('allows a Node child process calling daemonStore.setDaemonBaseUrl without disconnectSse() to exit cleanly', () => {
    const storeUrl = pathToFileURL(path.join(WEB_UI_DIR, 'src', 'store', 'daemonStore.ts')).href;
    const script = [
      `import { daemonStore } from ${JSON.stringify(storeUrl)};`,
      `globalThis.fetch = async () => { throw new Error('offline-test'); };`,
      `daemonStore.setDaemonBaseUrl('http://127.0.0.1:59999');`,
      `await new Promise((r) => setTimeout(r, 40));`,
      `console.log('EXITED_CLEANLY');`,
    ].join('\n');

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: WEB_UI_DIR,
      encoding: 'utf8',
      timeout: 8_000,
    });
    assert.match(stdout, /EXITED_CLEANLY/);
  });
});
