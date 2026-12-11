/**
 * Purpose: Track T61 regression tests verifying MBot (com.xrsec.mbot) rebrand metadata, Apple-native surface IPC, GPU scroll CSS containment, and D7 doc hygiene.
 * Context: Executes under node:test without browser or Tauri runtime dependencies.
 * Exports/Usage: Run via `node --test tests/t61-rebrand-and-rendering.test.ts`.
 * Prerequisites: Node >= 22.18.0.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setWindowThemeSurface, type DesktopWindowLike } from '../src/utils/desktopBridge.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(WEB_UI_ROOT, '..', '..');
const TAURI_ROOT = resolve(REPO_ROOT, 'packages/desktop/src-tauri');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

describe('Track T61: Rebrand to MBot (com.xrsec.mbot)', () => {
  it('configures tauri.conf.json with MBot, com.xrsec.mbot, and light backing color', () => {
    const raw = readRepoFile('packages/desktop/src-tauri/tauri.conf.json');
    const conf = JSON.parse(raw) as {
      productName: string;
      identifier: string;
      app: { windows: Array<{ title: string; backgroundColor?: string }> };
    };
    assert.equal(conf.productName, 'MBot');
    assert.equal(conf.identifier, 'com.xrsec.mbot');
    assert.equal(conf.app.windows[0]?.title, 'MBot');
    assert.equal(conf.app.windows[0]?.backgroundColor, '#FAF9F6');
  });

  it('sets index.html title to MBot and preserves macOS Info.plist GPU hints', () => {
    const html = readRepoFile('packages/web-ui/index.html');
    assert.match(html, /<title>MBot<\/title>/);

    const plistPath = resolve(TAURI_ROOT, 'Info.plist');
    assert.equal(existsSync(plistPath), true);
    const plist = readFileSync(plistPath, 'utf8');
    assert.match(plist, /<key>NSHighResolutionCapable<\/key>\s*<true\/>/);
    assert.match(plist, /<key>NSSupportsAutomaticGraphicsSwitching<\/key>\s*<true\/>/);
  });

  it('wires setWindowThemeSurface IPC safely across Tauri and browser runtimes', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const tauriWin: DesktopWindowLike = {
      __TAURI__: {
        core: {
          invoke: async <T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> => {
            calls.push({ command, args });
            return undefined as T;
          },
        },
      },
    };

    await setWindowThemeSurface(true, tauriWin);
    await setWindowThemeSurface(false, tauriWin);
    assert.deepEqual(calls, [
      { command: 'set_window_theme_surface', args: { dark: true } },
      { command: 'set_window_theme_surface', args: { dark: false } },
    ]);

    // Non-Tauri browser window must resolve cleanly as a no-op
    await assert.doesNotReject(() => setWindowThemeSurface(true, {}));
  });
});

describe('Track T61: Cross-platform GPU scroll containment & compositor hygiene', () => {
  it('enables overscroll-behavior: contain on primary scroll containers without deprecated WebKit momentum hacks in chat/settings', () => {
    const targets: Array<{ file: string; selector: RegExp; forbidDeprecatedWebkit?: boolean }> = [
      { file: 'packages/web-ui/src/features/chat/chat.css', selector: /\.mbot-chat-stream\s*\{[^}]*\}/s, forbidDeprecatedWebkit: true },
      { file: 'packages/web-ui/src/features/settings/settings.css', selector: /\.mbot-settings-main\s*\{[^}]*\}/s, forbidDeprecatedWebkit: true },
      { file: 'packages/web-ui/src/features/sidebar/sidebar.css', selector: /\.mbot-sidebar-scroll\s*\{[^}]*\}/s },
      { file: 'packages/web-ui/src/features/home/home.css', selector: /\.mbot-home\s*\{[^}]*\}/s },
    ];

    for (const target of targets) {
      const css = readRepoFile(target.file);
      const block = css.match(target.selector)?.[0] ?? '';
      assert.ok(block.length > 0, `Expected rule block in ${target.file}`);
      assert.match(block, /overscroll-behavior:\s*contain;/, `${target.file} missing overscroll-behavior: contain`);
      if (target.forbidDeprecatedWebkit) {
        assert.equal(/-webkit-overflow-scrolling:\s*touch;/i.test(block), false, `${target.file} must not use deprecated -webkit-overflow-scrolling: touch`);
      }
    }
  });

  it('applies isolation: isolate and contain: layout style on heavy static panes and avoids transition: all', () => {
    const paneRules: Array<{ file: string; selector: RegExp }> = [
      { file: 'packages/web-ui/src/features/settings/settings.css', selector: /\.mbot-settings-main\s*\{[^}]*\}/s },
      { file: 'packages/web-ui/src/features/settings/usage/usageSettings.css', selector: /\.mbot-usage-page\s*\{[^}]*\}/s },
      { file: 'packages/web-ui/src/features/settings/daemonSettings.css', selector: /\.mbot-daemon-page\s*\{[^}]*\}/s },
    ];

    for (const rule of paneRules) {
      const css = readRepoFile(rule.file);
      const block = css.match(rule.selector)?.[0] ?? '';
      assert.match(block, /isolation:\s*isolate;/, `${rule.file} missing isolation: isolate`);
      assert.match(block, /contain:\s*layout style;/, `${rule.file} missing contain: layout style`);
    }

    for (const file of [
      'packages/web-ui/src/features/settings/usage/usageSettings.css',
      'packages/web-ui/src/features/home/home.css',
    ]) {
      const css = readRepoFile(file);
      assert.equal(/transition\s*:\s*all\b/i.test(css), false, `${file} must not use transition: all`);
    }
  });
});

describe('Track T61: D7 Documentation hygiene', () => {
  it('contains zero /Users/ absolute paths and keeps MBot + com.xrsec.mbot synced across updated docs', () => {
    const docs = [
      'README.md',
      'packages/desktop/README.md',
      'docs/project/shards/01-repository-overview.md',
      'docs/design/mbot/shards/05-web-ui-workbench.md',
    ];
    for (const docPath of docs) {
      const content = readRepoFile(docPath);
      assert.equal(content.includes('/Users/'), false, `${docPath} must not contain /Users/ paths`);
      assert.ok(content.includes('MBot'), `${docPath} should reference MBot`);
      assert.ok(content.includes('com.xrsec.mbot'), `${docPath} should reference com.xrsec.mbot`);
    }
  });
});
