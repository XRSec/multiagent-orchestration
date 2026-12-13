/**
 * Purpose: Validates Track T98 multi-platform GitHub Actions workflows, Tauri Cargo/config cross-platform targets, and Rust cfg hygiene.
 * Context: Ensures Windows and macOS CI/build pipelines and Cargo target guards remain consistent with T98/T99/T160 contracts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t98-ci-workflow-and-cross-platform.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:path`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function assertBasicYamlHygiene(yamlText: string, fileLabel: string): void {
  const lines = yamlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    assert.equal(lines[i].includes('\t'), false, `${fileLabel}:${i + 1} must not contain tab indentation`);
  }
  assert.match(yamlText, /^name:\s+\S+/m, `${fileLabel} must define workflow name`);
  assert.match(yamlText, /^on:\s*$/m, `${fileLabel} must define trigger block`);
  assert.match(yamlText, /^permissions:\s*$/m, `${fileLabel} must define top-level permissions`);
  assert.match(yamlText, /^jobs:\s*$/m, `${fileLabel} must define jobs block`);
}

describe('Track T98: GitHub Actions workflows & Tauri cross-platform guards', () => {
  it('validates release-apps.yml triggers, permissions, platform jobs, and T99 CLI integration', () => {
    const yml = readRepoFile('.github/workflows/release-apps.yml');
    assertBasicYamlHygiene(yml, 'release-apps.yml');

    assert.match(yml, /tags:\s*\n\s*-\s*['"]v\*['"]/);
    assert.match(yml, /workflow_dispatch:/);
    for (const inputName of ['release_tag:', 'platforms:', 'publish_release:', 'draft:']) {
      assert.ok(yml.includes(inputName), `release-apps.yml missing workflow_dispatch input ${inputName}`);
    }

    assert.match(yml, /^permissions:\s*\n\s+contents:\s+read/m);
    for (const jobId of ['preflight:', 'build-macos:', 'build-windows:', 'publish-release:']) {
      assert.ok(yml.includes(`  ${jobId}`), `release-apps.yml missing job ${jobId}`);
    }
    assert.equal(yml.includes('  build-android:'), false, 'release-apps.yml must not define retired build-android job');
    assert.match(yml, /publish-release:[\s\S]*?permissions:\s*\n\s+contents:\s+write/);

    assert.ok(
      yml.includes('node scripts/extract-release-notes.mjs --check --file Release.md && node scripts/extract-release-notes.mjs --tag "${TAG}" --file Release.md --out release-body.md --fallback-unreleased'),
      'preflight must invoke frozen T99 extract-release-notes CLI contract',
    );
    assert.ok(
      yml.includes('node scripts/extract-release-notes.mjs --tag "${TAG}" --file Release.md --out release-body.md --fallback-unreleased --append-checksums SHA256SUMS.txt'),
      'publish-release must invoke frozen T99 extract-release-notes CLI with --append-checksums',
    );
    assert.ok(yml.includes('SHA256SUMS.txt'), 'publish-release must generate SHA256SUMS.txt');
    assert.ok(yml.includes('softprops/action-gh-release@v2'), 'publish-release must use action-gh-release');

    assert.ok(yml.includes('macos-latest') && yml.includes('aarch64-apple-darwin') && yml.includes('--bundles dmg,app'));
    assert.ok(yml.includes('windows-latest') && yml.includes('x86_64-pc-windows-msvc') && yml.includes('--bundles nsis,msi'));
  });

  it('validates ci-verify.yml triggers and cross-platform verification matrix', () => {
    const yml = readRepoFile('.github/workflows/ci-verify.yml');
    assertBasicYamlHygiene(yml, 'ci-verify.yml');

    assert.ok(yml.includes('pull_request:') && yml.includes('push:'));
    assert.ok(yml.includes("paths-ignore:") && yml.includes("'site/**'") && yml.includes("'docs/**'"));
    assert.ok(yml.includes('ubuntu-latest') && yml.includes('npm run verify'));
    assert.ok(yml.includes('macos-latest') && yml.includes('windows-latest'));
    assert.ok(yml.includes('cargo check --all-targets') && yml.includes('cargo test'));
    assert.equal(yml.includes('verify-rust-android:'), false, 'ci-verify.yml must not define retired verify-rust-android job');
  });

  it('validates Cargo.toml target-scoped dependencies, tauri.conf.json, and desktop package scripts', () => {
    const cargoToml = readRepoFile('packages/desktop/src-tauri/Cargo.toml');
    assert.ok(cargoToml.includes('crate-type = ["staticlib", "cdylib", "rlib"]'));
    assert.ok(cargoToml.includes('[target.\'cfg(not(any(target_os = "android", target_os = "ios")))\'.dependencies]'));
    assert.ok(cargoToml.includes('[target.\'cfg(target_os = "macos")\'.dependencies]'));

    const baseDepsSection = cargoToml.split('[target.')[0];
    assert.equal(/\brfd\s*=/.test(baseDepsSection), false, 'rfd must not be in unconditional [dependencies]');
    assert.equal(baseDepsSection.includes('tray-icon'), false, 'tray-icon must not be in unconditional [dependencies]');

    const desktopDepsSection = cargoToml.split('[target.\'cfg(not(any(target_os = "android", target_os = "ios")))\'.dependencies]')[1].split('[target.')[0];
    assert.match(desktopDepsSection, /\brfd\s*=/);
    assert.ok(desktopDepsSection.includes('tray-icon'));

    const tauriConf = JSON.parse(readRepoFile('packages/desktop/src-tauri/tauri.conf.json'));
    assert.equal(tauriConf.productName, 'MBot');
    assert.equal(tauriConf.identifier, 'com.xrsec.mbot');
    assert.equal(tauriConf.bundle?.targets, 'all');

    const pkg = JSON.parse(readRepoFile('packages/desktop/package.json'));
    assert.ok(pkg.scripts['build:mac']?.includes('dmg,app'));
    assert.ok(pkg.scripts['build:win']?.includes('nsis,msi'));
  });

  it('validates Rust cfg boundaries, mobile stubs, Windows guards, and file/path budgets', () => {
    const libRs = readRepoFile('packages/desktop/src-tauri/src/lib.rs');
    assert.ok(libRs.includes('#[cfg_attr(mobile, tauri::mobile_entry_point)]'));
    assert.ok(libRs.includes('#[cfg(mobile)]\nmod mobile_stubs;'));
    for (const modName of ['app_menu', 'commands', 'daemon_supervisor', 'tray', 'window_geometry']) {
      assert.ok(libRs.includes(`#[cfg(desktop)]\nmod ${modName};`), `lib.rs must gate ${modName} with #[cfg(desktop)]`);
    }

    const mobileStubs = readRepoFile('packages/desktop/src-tauri/src/mobile_stubs.rs');
    assert.ok(mobileStubs.includes('"android"'));
    assert.ok(mobileStubs.includes('connection_mode: "remote".to_string()'));
    assert.ok(mobileStubs.includes('managed_by_desktop: false'));
    assert.ok(mobileStubs.includes('daemon_status: "offline".to_string()'));

    const supervisor = readRepoFile('packages/desktop/src-tauri/src/daemon_supervisor.rs');
    assert.ok(supervisor.includes('#[cfg(unix)]\nuse std::os::unix::process::CommandExt;'));
    assert.ok(supervisor.includes('#[cfg(target_os = "windows")]'));

    const quitPolicy = readRepoFile('packages/desktop/src-tauri/src/quit_policy.rs');
    assert.ok(quitPolicy.includes('#[cfg(target_os = "windows")]'));
    assert.ok(quitPolicy.includes('taskkill'));

    const nodeResolver = readRepoFile('packages/desktop/src-tauri/src/node_resolver.rs');
    assert.ok(nodeResolver.includes('node.exe'));
    assert.ok(nodeResolver.includes('#[cfg(target_os = "windows")]'));

    const rustDir = path.join(REPO_ROOT, 'packages/desktop/src-tauri/src');
    for (const fileName of fs.readdirSync(rustDir).filter((f) => f.endsWith('.rs'))) {
      const content = fs.readFileSync(path.join(rustDir, fileName), 'utf8');
      const lineCount = content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lineCount <= 500, `${fileName} exceeds 500 lines (${lineCount})`);
      const d7Needle = ['', 'Users', ''].join('/');
      assert.equal(content.includes(d7Needle), false, `${fileName} must not embed ${d7Needle} paths`);
    }
  });
});
