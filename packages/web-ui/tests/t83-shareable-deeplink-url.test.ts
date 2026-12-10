/**
 * Purpose: Unit tests for Track T83 Part B shareable deep-link base URL resolution and bootstrap wiring.
 * Context: Verifies resolveShareableBaseUrl, registerDeepLinkBaseUrlResolver, deep-link builders, and resolveDaemonShareableBaseUrl.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t83-shareable-deeplink-url.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildConversationDeepLink,
  buildMessageDeepLink,
  buildProcessDeepLink,
  buildSubagentDeepLink,
  registerDeepLinkBaseUrlResolver,
  resolveShareableBaseUrl,
} from '../src/utils/deepLinks.ts';
import { resolveDaemonShareableBaseUrl } from '../src/utils/deepLinkBootstrap.ts';

afterEach(() => {
  registerDeepLinkBaseUrlResolver(null);
});

test('resolveShareableBaseUrl prioritizes daemonBaseUrl in remote mode over publicBaseUrl and tauri origin', () => {
  const result = resolveShareableBaseUrl({
    connectionMode: 'remote',
    daemonBaseUrl: 'https://remote.example.com/api///',
    publicBaseUrl: 'https://local-public.example.com/',
    windowOrigin: 'tauri://localhost',
    windowPathname: '/',
    isDesktopRuntime: true,
  });
  assert.equal(result, 'https://remote.example.com/api/');
});

test('resolveShareableBaseUrl falls back to publicBaseUrl in remote mode if daemonBaseUrl is invalid', () => {
  const result = resolveShareableBaseUrl({
    connectionMode: 'remote',
    daemonBaseUrl: 'not-a-url',
    publicBaseUrl: 'https://public.example.com/mbot/',
    windowOrigin: 'http://127.0.0.1:15173',
    windowPathname: '/',
  });
  assert.equal(result, 'https://public.example.com/mbot/');
});

test('resolveShareableBaseUrl uses publicBaseUrl in local mode, stripping trailing slashes and preserving subpath', () => {
  const result = resolveShareableBaseUrl({
    connectionMode: 'local',
    publicBaseUrl: '  https://studio.example.com/workbench///  ',
    daemonBaseUrl: 'http://127.0.0.1:7026',
    windowOrigin: 'http://127.0.0.1:15173',
    windowPathname: '/',
    isDesktopRuntime: true,
  });
  assert.equal(result, 'https://studio.example.com/workbench/');
});

test('resolveShareableBaseUrl ignores invalid publicBaseUrl schemes like ftp or javascript', () => {
  for (const invalidPublicUrl of ['ftp://files.example.com', 'javascript:alert(1)', 'file:///tmp/x', 'invalid']) {
    const desktopResult = resolveShareableBaseUrl({
      connectionMode: 'local',
      publicBaseUrl: invalidPublicUrl,
      daemonBaseUrl: 'http://127.0.0.1:7026',
      windowOrigin: 'tauri://localhost',
      windowPathname: '/',
      isDesktopRuntime: true,
    });
    assert.equal(desktopResult, 'http://127.0.0.1:7026/');

    const browserResult = resolveShareableBaseUrl({
      connectionMode: 'local',
      publicBaseUrl: invalidPublicUrl,
      daemonBaseUrl: 'http://127.0.0.1:7026',
      windowOrigin: 'http://192.168.1.50:7026',
      windowPathname: '/',
      isDesktopRuntime: false,
    });
    assert.equal(browserResult, 'http://192.168.1.50:7026/');
  }
});

test('resolveShareableBaseUrl falls back to daemonBaseUrl for desktop runtime and dev origins', () => {
  const cases: readonly { readonly windowOrigin: string; readonly isDesktopRuntime: boolean }[] = [
    { windowOrigin: 'tauri://localhost', isDesktopRuntime: true },
    { windowOrigin: 'http://tauri.localhost', isDesktopRuntime: true },
    { windowOrigin: 'http://tauri.localhost', isDesktopRuntime: false },
    { windowOrigin: 'http://127.0.0.1:15173', isDesktopRuntime: false },
    { windowOrigin: 'http://localhost:15173', isDesktopRuntime: false },
    { windowOrigin: 'http://192.168.1.50:7026', isDesktopRuntime: true },
  ];

  for (const c of cases) {
    const result = resolveShareableBaseUrl({
      connectionMode: 'local',
      publicBaseUrl: '',
      daemonBaseUrl: 'http://127.0.0.1:7026/',
      windowOrigin: c.windowOrigin,
      windowPathname: '/',
      isDesktopRuntime: c.isDesktopRuntime,
    });
    assert.equal(result, 'http://127.0.0.1:7026/');
  }
});

test('resolveShareableBaseUrl returns window origin + pathname for standard browser Web UI', () => {
  const result = resolveShareableBaseUrl({
    connectionMode: 'local',
    publicBaseUrl: '',
    daemonBaseUrl: 'http://127.0.0.1:7026',
    windowOrigin: 'http://192.168.1.50:7026',
    windowPathname: '/',
    isDesktopRuntime: false,
  });
  assert.equal(result, 'http://192.168.1.50:7026/');

  const withSubpath = resolveShareableBaseUrl({
    connectionMode: 'local',
    daemonBaseUrl: 'http://127.0.0.1:7026',
    windowOrigin: 'https://lan.example.local',
    windowPathname: '/mbot/',
    isDesktopRuntime: false,
  });
  assert.equal(withSubpath, 'https://lan.example.local/mbot/');
});

test('registerDeepLinkBaseUrlResolver wires into all deep-link builders and respects explicit overrides', () => {
  registerDeepLinkBaseUrlResolver(() => 'http://127.0.0.1:7026/');

  assert.equal(buildConversationDeepLink('conv-1'), 'http://127.0.0.1:7026/?conv=conv-1');
  assert.equal(
    buildMessageDeepLink({ conversationId: 'conv-1', messageId: 'msg-2', threadId: 'th-3' }),
    'http://127.0.0.1:7026/?conv=conv-1&msg=msg-2&thread=th-3',
  );
  assert.equal(
    buildProcessDeepLink({ conversationId: 'conv-1', messageId: 'proc-4' }),
    'http://127.0.0.1:7026/?conv=conv-1&process=proc-4',
  );
  assert.equal(
    buildSubagentDeepLink({ conversationId: 'conv-1', managedRunId: 'run-5' }),
    'http://127.0.0.1:7026/?conv=conv-1&run=run-5',
  );

  // Explicit origin or pathname bypasses the registered resolver.
  assert.equal(
    buildMessageDeepLink({ conversationId: 'conv-1', messageId: 'msg-2' }, 'https://override.test', '/app'),
    'https://override.test/app?conv=conv-1&msg=msg-2',
  );
  assert.equal(
    buildConversationDeepLink('conv-1', '', '/only-path'),
    '/only-path?conv=conv-1',
  );

  // Whitespace/empty resolver output falls back to DOM-free empty string when window is absent.
  registerDeepLinkBaseUrlResolver(() => '   ');
  assert.equal(buildConversationDeepLink('conv-1'), '?conv=conv-1');
});

test('resolveDaemonShareableBaseUrl triggers remote mode from isRemoteActive() or settings.connectionMode', () => {
  const fromActiveProfile = resolveDaemonShareableBaseUrl({
    getDaemonState: () => ({
      daemonBaseUrl: 'https://remote-host.example.com:8443',
      settings: { remoteAccess: { connectionMode: 'local', publicBaseUrl: 'https://ignored.local' } },
    }),
    isRemoteActive: () => true,
    isDesktop: () => false,
    getWindowLocation: () => ({ origin: 'http://127.0.0.1:15173', pathname: '/' }),
  });
  assert.equal(fromActiveProfile, 'https://remote-host.example.com:8443/');

  const fromSettingsMode = resolveDaemonShareableBaseUrl({
    getDaemonState: () => ({
      daemonBaseUrl: 'https://remote-settings.example.com/',
      settings: { remoteAccess: { connectionMode: 'remote', publicBaseUrl: 'https://ignored.local' } },
    }),
    isRemoteActive: () => false,
    isDesktop: () => true,
    getWindowLocation: () => ({ origin: 'tauri://localhost', pathname: '/' }),
  });
  assert.equal(fromSettingsMode, 'https://remote-settings.example.com/');
});

test('resolveDaemonShareableBaseUrl resolves local publicBaseUrl and desktop fallback end-to-end', () => {
  const localPublic = resolveDaemonShareableBaseUrl({
    getDaemonState: () => ({
      daemonBaseUrl: 'http://127.0.0.1:7026',
      settings: { remoteAccess: { connectionMode: 'local', publicBaseUrl: 'https://mbot.company.com/sub/' } },
    }),
    isRemoteActive: () => false,
    isDesktop: () => true,
    getWindowLocation: () => ({ origin: 'tauri://localhost', pathname: '/' }),
  });
  assert.equal(localPublic, 'https://mbot.company.com/sub/');

  const desktopFallback = resolveDaemonShareableBaseUrl({
    getDaemonState: () => ({
      daemonBaseUrl: 'http://127.0.0.1:7026',
      settings: { remoteAccess: { connectionMode: 'local', publicBaseUrl: '' } },
    }),
    isRemoteActive: () => false,
    isDesktop: () => true,
    getWindowLocation: () => ({ origin: 'tauri://localhost', pathname: '/' }),
  });
  assert.equal(desktopFallback, 'http://127.0.0.1:7026/');
});

test('deepLinks.ts stays free of React, DOM, and store imports and satisfies line budget', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const utilsDir = path.resolve(testDir, '../src/utils');
  const deepLinksSrc = fs.readFileSync(path.join(utilsDir, 'deepLinks.ts'), 'utf8');
  const bootstrapSrc = fs.readFileSync(path.join(utilsDir, 'deepLinkBootstrap.ts'), 'utf8');

  assert.equal(/\bfrom\s+['"]react['"]/.test(deepLinksSrc), false);
  assert.equal(/\bfrom\s+['"]\.\.\/store\//.test(deepLinksSrc), false);
  assert.ok(deepLinksSrc.split('\n').length <= 500);
  assert.ok(bootstrapSrc.split('\n').length <= 500);
});
