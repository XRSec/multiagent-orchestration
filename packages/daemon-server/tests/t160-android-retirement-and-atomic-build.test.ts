/**
 * Purpose: Verification suite for Track T160 (retiring standalone Android APK client while preserving mobile Web responsive UX).
 * Context: Confirms Android APK directories, deploy script, T100 test, and CI Android jobs are removed, while mobile Web UX assets remain intact.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t160-android-retirement-and-atomic-build.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:path`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

function repoPath(relPath: string): string {
  return path.join(REPO_ROOT, relPath);
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(repoPath(relPath), 'utf8');
}

describe('Track T160: Standalone Android APK client retirement', () => {
  it('removes gen/android, icons/android, scripts/android-deploy.mjs, and t100-android-deploy-and-config.test.ts', () => {
    const retiredPaths = [
      'packages/desktop/src-tauri/gen/android',
      'packages/desktop/src-tauri/icons/android',
      'scripts/android-deploy.mjs',
      'packages/daemon-server/tests/t100-android-deploy-and-config.test.ts',
    ];
    for (const rel of retiredPaths) {
      assert.equal(fs.existsSync(repoPath(rel)), false, `${rel} must be deleted`);
    }
  });

  it('removes deploy:android from root package.json while preserving desktop/web/verify scripts', () => {
    const rootPkg = JSON.parse(readRepoFile('package.json')) as { scripts?: Record<string, string> };
    const scripts = rootPkg.scripts ?? {};
    assert.equal('deploy:android' in scripts, false, 'deploy:android script must be removed');
    for (const required of ['build:ui', 'build:desktop', 'verify', 'verify:serial', 'audit:arch']) {
      assert.ok(typeof scripts[required] === 'string' && scripts[required].length > 0, `Missing script ${required}`);
    }
  });

  it('removes Android jobs from ci-verify.yml and release-apps.yml while keeping desktop & node pipelines', () => {
    const ciVerify = readRepoFile('.github/workflows/ci-verify.yml');
    assert.equal(ciVerify.includes('verify-rust-android'), false);
    assert.equal(ciVerify.includes('aarch64-linux-android'), false);
    assert.ok(ciVerify.includes('verify-node:'));
    assert.ok(ciVerify.includes('verify-rust-desktop:'));
    assert.ok(ciVerify.includes('macos-latest'));
    assert.ok(ciVerify.includes('windows-latest'));

    const releaseApps = readRepoFile('.github/workflows/release-apps.yml');
    assert.equal(releaseApps.includes('build-android'), false);
    assert.equal(releaseApps.includes('run_android'), false);
    assert.doesNotMatch(releaseApps, /options:[\s\S]*?-\s*android\b/);
    assert.match(releaseApps, /publish-release:[\s\S]*?needs:\s*\n\s*-\s*preflight\s*\n\s*-\s*build-macos\s*\n\s*-\s*build-windows\s*\n/);
    assert.ok(releaseApps.includes('build-macos:'));
    assert.ok(releaseApps.includes('build-windows:'));
  });
});

describe('Track T160: Mobile Web browser / WebView UX preservation', () => {
  it('preserves mobile responsive stylesheets, gesture/back-stack modules, pure-client capabilities, and T103 suite', () => {
    const preservedFiles = [
      'packages/web-ui/src/styles/mobileShell.css',
      'packages/web-ui/src/features/sidebar/sidebarMobile.css',
      'packages/web-ui/src/features/sidebar/useMobileSwipeGestures.ts',
      'packages/web-ui/src/features/sidebar/useMobileBackStack.ts',
      'packages/web-ui/src/features/sidebar/useMobileTouchShell.ts',
      'packages/web-ui/src/utils/clientCapabilities.ts',
      'packages/web-ui/tests/t103-mobile-pure-client-and-gestures.test.ts',
    ];
    for (const rel of preservedFiles) {
      assert.equal(fs.existsSync(repoPath(rel)), true, `${rel} must remain intact for mobile Web UX`);
    }

    const indexHtml = readRepoFile('packages/web-ui/index.html');
    assert.match(indexHtml, /viewport-fit=cover/);

    const mobileCss = readRepoFile('packages/web-ui/src/styles/mobileShell.css');
    assert.match(mobileCss, /env\(safe-area-inset-top,\s*0px\)/);
    assert.match(mobileCss, /\.mbot-shell--mobile/);
    assert.doesNotMatch(mobileCss, /backdrop-filter\s*:\s*blur/i);
  });
});
