/**
 * Purpose: Unit tests for Open With UI model helpers, URL builders, and client endpoints.
 * Context: Verifies fileViewerOpenWithModel.ts and workspaceFilesClient.ts additions in @multiagent/web-ui.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/src/features/file-viewer/fileViewerOpenWith.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, ./fileViewerOpenWithModel.ts, ../../api/workspaceFilesClient.ts.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  buildWorkspaceFileRawUrl,
  fetchWorkspaceOpenApps,
  openWorkspaceFileExternally,
  type OpenWithAppOption,
} from '../../api/workspaceFilesClient.ts';
import {
  getRevealLabelKey,
  LAST_USED_OPEN_APP_STORAGE_KEY,
  loadLastUsedOpenAppId,
  orderOpenWithApps,
  saveLastUsedOpenAppId,
} from './fileViewerOpenWithModel.ts';

const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;

afterEach(() => {
  Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true, writable: true });
  globalThis.fetch = originalFetch;
});

describe('fileViewerOpenWithModel', () => {
  it('selects platform-specific reveal i18n keys for darwin, win32, and linux', () => {
    assert.equal(getRevealLabelKey('darwin'), 'revealInFinder');
    assert.equal(getRevealLabelKey('win32'), 'revealInExplorer');
    assert.equal(getRevealLabelKey('linux'), 'revealInFileManager');
    assert.equal(getRevealLabelKey('unknown'), 'revealInFileManager');
  });

  it('orders last-used app first, followed by recommended apps, then remaining apps', () => {
    const apps: OpenWithAppOption[] = [
      { id: 'typora', name: 'Typora', category: 'markdown', recommended: true },
      { id: 'cursor', name: 'Cursor', category: 'editor', recommended: true },
      { id: 'chrome', name: 'Google Chrome', category: 'browser' },
      { id: 'obsidian', name: 'Obsidian', category: 'markdown', recommended: true },
    ];
    const ordered = orderOpenWithApps(apps, 'chrome');
    assert.deepEqual(
      ordered.map((app) => ({ id: app.id, isLastUsed: Boolean(app.isLastUsed) })),
      [
        { id: 'chrome', isLastUsed: true },
        { id: 'typora', isLastUsed: false },
        { id: 'cursor', isLastUsed: false },
        { id: 'obsidian', isLastUsed: false },
      ],
    );
    const noRecent = orderOpenWithApps(apps, 'not-installed');
    assert.deepEqual(
      noRecent.map((app) => app.id),
      ['typora', 'cursor', 'obsidian', 'chrome'],
    );
  });

  it('persists and loads last-used app ID safely when localStorage works or throws', () => {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, val: string) => { map.set(key, val); },
      },
    });
    assert.equal(loadLastUsedOpenAppId(), null);
    saveLastUsedOpenAppId('cursor');
    assert.equal(map.get(LAST_USED_OPEN_APP_STORAGE_KEY), 'cursor');
    assert.equal(loadLastUsedOpenAppId(), 'cursor');

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: () => { throw new Error('blocked'); },
        setItem: () => { throw new Error('quota'); },
      },
    });
    assert.doesNotThrow(() => saveLastUsedOpenAppId('typora'));
    assert.equal(loadLastUsedOpenAppId(), null);
  });
});

describe('workspaceFilesClient Open With helpers', () => {
  it('appends download=1 in buildWorkspaceFileRawUrl for both object and positional signatures', () => {
    const objUrl = buildWorkspaceFileRawUrl({
      baseUrl: 'http://127.0.0.1:4312/',
      filePath: 'docs/测试.md',
      cwd: '/repo',
      conversationId: 'conv-1',
      download: true,
    });
    const parsedObj = new URL(objUrl);
    assert.equal(parsedObj.pathname, '/api/files/raw');
    assert.equal(parsedObj.searchParams.get('path'), 'docs/测试.md');
    assert.equal(parsedObj.searchParams.get('cwd'), '/repo');
    assert.equal(parsedObj.searchParams.get('conversationId'), 'conv-1');
    assert.equal(parsedObj.searchParams.get('download'), '1');

    const posUrl = buildWorkspaceFileRawUrl('http://127.0.0.1:4312', 'README.md', undefined, undefined, undefined, false);
    assert.equal(new URL(posUrl).searchParams.get('download'), null);
  });

  it('calls GET /api/files/open-apps and POST /api/files/open with expected payloads', async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('/api/files/open-apps')) {
        return new Response(
          JSON.stringify({ ok: true, data: { localOpenAvailable: true, platform: 'darwin', apps: [] } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { opened: true, mode: 'app', appId: 'cursor', appName: 'Cursor', path: '/repo/a.ts' } }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;

    const apps = await fetchWorkspaceOpenApps('http://127.0.0.1:4312', { path: 'a.ts', cwd: '/repo' });
    assert.equal(apps.localOpenAvailable, true);
    assert.ok(requests[0]?.url.includes('/api/files/open-apps?path=a.ts&cwd=%2Frepo'));

    const opened = await openWorkspaceFileExternally('http://127.0.0.1:4312', {
      path: 'a.ts',
      cwd: '/repo',
      mode: 'app',
      appId: 'cursor',
    });
    assert.equal(opened.opened, true);
    assert.equal(opened.appName, 'Cursor');
    assert.equal(requests[1]?.method, 'POST');
    assert.deepEqual(JSON.parse(requests[1]?.body ?? '{}'), { path: 'a.ts', cwd: '/repo', mode: 'app', appId: 'cursor' });
  });
});
