/**
 * Purpose: Track T154 tests for first-class built-in REA partner, complete reverse-engineer-anything skill/references/scripts, portable launcher, and seeder permission/backfill behavior.
 * Context: Verifies A-106 deliverables across bundled-bot-skills, bundled-partners/rea, rea-launcher.mjs, and BundledPartnerSeeder.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t154-bundled-rea-partner-and-skill-scripts.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../src/orchestrator/bundled-partner-seeder.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPartnerSourceBundle, resolvePartnerRuntimeSnapshot } from '@multiagent/agent-bridge';
import { PartnerMcpConfigSchema } from '@multiagent/agent-bridge/contracts';
import { BundledPartnerSeeder } from '../src/orchestrator/bundled-partner-seeder.ts';

const DAEMON_DIR = fileURLToPath(new URL('..', import.meta.url));
const BOT_SKILL_DIR = path.join(DAEMON_DIR, 'bundled-bot-skills', 'reverse-engineer-anything');
const PARTNER_REA_DIR = path.join(DAEMON_DIR, 'bundled-partners', 'rea');
const PARTNER_SKILL_DIR = path.join(PARTNER_REA_DIR, 'skills', 'reverse-engineer-anything');

const EXPECTED_REFS = [
  'android-applications.md',
  'connection-and-recovery.md',
  'desktop-build.md',
  'environments.md',
  'evidence-workflows.md',
  'javascript-applications.md',
  'native-and-artifacts.md',
  'runtime-observation.md',
] as const;

const EXPECTED_SCRIPTS = [
  'electron-active-hook-boundaries.cjs',
  'electron-active-hook.cjs',
  'hopper-demo-x11.py',
  'rea-android-workspace-guardian.mjs',
  'rea-launcher.mjs',
] as const;

const EXECUTABLE_SCRIPTS = [
  'hopper-demo-x11.py',
  'rea-android-workspace-guardian.mjs',
  'rea-launcher.mjs',
] as const;

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t154-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Track T154: Built-in REA partner, reverse-engineer-anything skill/references/scripts, launcher & seeder', () => {
  it('ships synced SKILL.md, all 8 references, and all helper scripts in both bundled pools with executable permissions', () => {
    for (const rootDir of [BOT_SKILL_DIR, PARTNER_SKILL_DIR]) {
      assert.equal(fs.existsSync(path.join(rootDir, 'SKILL.md')), true, `Missing SKILL.md in ${rootDir}`);
      const actualRefs = fs.readdirSync(path.join(rootDir, 'references')).filter((n) => n.endsWith('.md')).sort();
      assert.deepEqual(actualRefs, [...EXPECTED_REFS]);
      for (const script of EXPECTED_SCRIPTS) {
        assert.equal(fs.existsSync(path.join(rootDir, 'scripts', script)), true, `Missing scripts/${script} in ${rootDir}`);
      }
      if (process.platform !== 'win32') {
        for (const script of EXECUTABLE_SCRIPTS) {
          const mode = fs.statSync(path.join(rootDir, 'scripts', script)).mode & 0o777;
          assert.equal((mode & 0o111) !== 0, true, `Expected executable mode on ${rootDir}/scripts/${script}`);
        }
      }
    }

    assert.equal(
      fs.readFileSync(path.join(BOT_SKILL_DIR, 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(PARTNER_SKILL_DIR, 'SKILL.md'), 'utf8'),
    );
    for (const ref of EXPECTED_REFS) {
      assert.equal(
        fs.readFileSync(path.join(BOT_SKILL_DIR, 'references', ref), 'utf8'),
        fs.readFileSync(path.join(PARTNER_SKILL_DIR, 'references', ref), 'utf8'),
      );
    }
    for (const script of EXPECTED_SCRIPTS) {
      assert.equal(
        fs.readFileSync(path.join(BOT_SKILL_DIR, 'scripts', script), 'utf8'),
        fs.readFileSync(path.join(PARTNER_SKILL_DIR, 'scripts', script), 'utf8'),
      );
    }
  });

  it('configures bundled REA manifest.json, pure en-US SOUL.md, and D7-clean portable mcp.json', async () => {
    const manifestRaw = fs.readFileSync(path.join(PARTNER_REA_DIR, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    assert.equal('defaultModel' in manifest, false, 'manifest.json must not hardcode defaultModel');
    assert.equal(manifest.modelTier, 'inherit');
    assert.equal(manifest.defaultHarness, 'agy');
    assert.equal(manifest.defaultEffort, 'high');
    assert.equal(manifest.defaultPermissionMode, 'bypass');
    assert.equal(manifest.avatar, 'mbot://avatar/icon/shield');
    assert.deepEqual(manifest.skills, ['reverse-engineer-anything']);
    assert.equal(manifest.mcpMode, 'allowlist');
    assert.deepEqual(manifest.mcpServers, ['rea']);

    const soul = fs.readFileSync(path.join(PARTNER_REA_DIR, 'SOUL.md'), 'utf8');
    assert.equal(/[\u4e00-\u9fff\u3400-\u4dbf]/.test(soul), false, 'SOUL.md must be pure en-US with zero CJK');
    assert.match(soul, /desktop-build\.md/);
    assert.match(soul, /rea-launcher\.mjs/);

    const mcpRaw = fs.readFileSync(path.join(PARTNER_REA_DIR, 'mcp.json'), 'utf8');
    const mcp = PartnerMcpConfigSchema.parse(JSON.parse(mcpRaw));
    assert.equal(mcp.servers.rea?.type, 'stdio');
    if (mcp.servers.rea?.type === 'stdio') {
      assert.equal(mcp.servers.rea.command, 'node');
    }

    const bundle = await loadPartnerSourceBundle(PARTNER_REA_DIR);
    const snapshot = await resolvePartnerRuntimeSnapshot({ bundle, harness: 'agy' });
    assert.deepEqual(snapshot.resolvedMcpServers.map((s) => s.name), ['rea']);
    assert.deepEqual(snapshot.resolvedSkills.map((s) => s.name), ['reverse-engineer-anything']);

    const launcherRaw = fs.readFileSync(path.join(BOT_SKILL_DIR, 'scripts', 'rea-launcher.mjs'), 'utf8');
    assert.ok(launcherRaw.split(/\r?\n/).length <= 120, 'rea-launcher.mjs must stay <= 120 lines');
    for (const [label, content] of [
      ['manifest.json', manifestRaw],
      ['SOUL.md', soul],
      ['mcp.json', mcpRaw],
      ['rea-launcher.mjs', launcherRaw],
    ] as const) {
      assert.equal(/\/Users\/|\/home\/[A-Za-z0-9._-]+/.test(content), false, `D7 home path leak in ${label}`);
    }
  });

  it('resolves rea binary via REA_BIN -> PATH -> homedir global bins -> npx fallback', async () => {
    const launcherUrl = pathToFileURL(path.join(BOT_SKILL_DIR, 'scripts', 'rea-launcher.mjs')).href;
    const mod = await import(launcherUrl) as {
      resolveReaCommand: (
        args?: string[],
        options?: {
          env?: Record<string, string | undefined>;
          platform?: NodeJS.Platform;
          homeDir?: string;
          fileExists?: (filePath: string, platform: NodeJS.Platform) => boolean;
        },
      ) => { command: string; args: string[]; source: string };
    };

    const customBin = '/opt/custom/bin/rea';
    const envHit = mod.resolveReaCommand(['mcp'], {
      env: { REA_BIN: customBin, PATH: '/usr/bin' },
      platform: 'darwin',
      homeDir: '/tmp/fake-home',
      fileExists: (p) => p === customBin,
    });
    assert.deepEqual(envHit, { command: customBin, args: ['mcp'], source: 'env' });

    const pathHit = mod.resolveReaCommand(['doctor'], {
      env: { REA_BIN: '/missing/rea', PATH: `/usr/local/bin${path.delimiter}/opt/homebrew/bin` },
      platform: 'linux',
      homeDir: '/tmp/fake-home',
      fileExists: (p) => p === path.join('/opt/homebrew/bin', 'rea'),
    });
    assert.deepEqual(pathHit, { command: path.join('/opt/homebrew/bin', 'rea'), args: ['doctor'], source: 'path' });

    const fakeHome = '/tmp/t154-home';
    const pnpmMacBin = path.join(fakeHome, 'Library', 'pnpm', 'bin', 'rea');
    const homeHit = mod.resolveReaCommand(['mcp'], {
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      homeDir: fakeHome,
      fileExists: (p) => p === pnpmMacBin,
    });
    assert.deepEqual(homeHit, { command: pnpmMacBin, args: ['mcp'], source: 'homedir' });

    const winPnpmBin = path.join(fakeHome, 'AppData', 'Local', 'pnpm', 'rea.cmd');
    const winHomeHit = mod.resolveReaCommand(['mcp'], {
      env: { PATH: '' },
      platform: 'win32',
      homeDir: fakeHome,
      fileExists: (p) => p === winPnpmBin,
    });
    assert.deepEqual(winHomeHit, { command: winPnpmBin, args: ['mcp'], source: 'homedir' });

    const npxFallback = mod.resolveReaCommand(['analyze-javascript-application', '/tmp/app'], {
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      homeDir: fakeHome,
      fileExists: () => false,
    });
    assert.deepEqual(npxFallback, {
      command: 'npx',
      args: ['-y', 'rea-agents@latest', 'analyze-javascript-application', '/tmp/app'],
      source: 'npx',
    });
  });

  it('BundledPartnerSeeder seeds scripts with 0o755 and backfills missing bot-skills/partner files without clobbering user edits', async () => {
    const sandbox = makeTempDir();
    const partnersRootDir = path.join(sandbox, 'partners');
    const stateDir = path.join(sandbox, '.mbot');
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const seeder = new BundledPartnerSeeder({ partnersRootDir, stateDir });
    await seeder.seedMissingBundledPartners();

    const seededBotLauncher = path.join(stateDir, 'bot-skills', 'reverse-engineer-anything', 'scripts', 'rea-launcher.mjs');
    const seededPartnerLauncher = path.join(stateDir, 'partners', 'rea', 'skills', 'reverse-engineer-anything', 'scripts', 'rea-launcher.mjs');
    assert.equal(fs.existsSync(seededBotLauncher), true);
    assert.equal(fs.existsSync(seededPartnerLauncher), true);
    assert.equal(
      fs.existsSync(path.join(stateDir, 'bot-skills', 'reverse-engineer-anything', 'references', 'desktop-build.md')),
      true,
    );
    if (process.platform !== 'win32') {
      for (const script of EXECUTABLE_SCRIPTS) {
        const botMode = fs.statSync(path.join(stateDir, 'bot-skills', 'reverse-engineer-anything', 'scripts', script)).mode & 0o777;
        const partnerMode = fs.statSync(path.join(stateDir, 'partners', 'rea', 'skills', 'reverse-engineer-anything', 'scripts', script)).mode & 0o777;
        assert.equal((botMode & 0o111) !== 0, true, `Expected executable bot-skill script ${script}`);
        assert.equal((partnerMode & 0o111) !== 0, true, `Expected executable partner script ${script}`);
      }
    }

    // Simulate an older install with custom user edit in SKILL.md and missing scripts/ + desktop-build.md.
    const botSkillPath = path.join(stateDir, 'bot-skills', 'reverse-engineer-anything');
    const partnerSkillPath = path.join(stateDir, 'partners', 'rea', 'skills', 'reverse-engineer-anything');
    const customSkillMd = '---\nname: reverse-engineer-anything\n---\n# User Customized SKILL\n';
    fs.writeFileSync(path.join(botSkillPath, 'SKILL.md'), customSkillMd, 'utf8');
    fs.writeFileSync(path.join(partnerSkillPath, 'SKILL.md'), customSkillMd, 'utf8');
    fs.rmSync(path.join(botSkillPath, 'scripts'), { recursive: true, force: true });
    fs.rmSync(path.join(botSkillPath, 'references', 'desktop-build.md'));
    fs.rmSync(path.join(partnerSkillPath, 'scripts'), { recursive: true, force: true });
    fs.rmSync(path.join(partnerSkillPath, 'references', 'desktop-build.md'));

    await seeder.seedMissingBundledPartners();

    assert.equal(fs.readFileSync(path.join(botSkillPath, 'SKILL.md'), 'utf8'), customSkillMd);
    assert.equal(fs.readFileSync(path.join(partnerSkillPath, 'SKILL.md'), 'utf8'), customSkillMd);
    assert.equal(fs.existsSync(path.join(botSkillPath, 'references', 'desktop-build.md')), true);
    assert.equal(fs.existsSync(path.join(partnerSkillPath, 'references', 'desktop-build.md')), true);
    for (const script of EXPECTED_SCRIPTS) {
      assert.equal(fs.existsSync(path.join(botSkillPath, 'scripts', script)), true);
      assert.equal(fs.existsSync(path.join(partnerSkillPath, 'scripts', script)), true);
    }
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(botSkillPath, 'scripts', 'rea-launcher.mjs')).mode & 0o777;
      assert.equal((mode & 0o111) !== 0, true);
    }
  });
});
