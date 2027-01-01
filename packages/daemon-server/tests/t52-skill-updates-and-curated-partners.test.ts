/**
 * Purpose: Track T52 tests for copy-mode skill provenance, 24h update detection/sync, and 17 curated bundled partners + 5 groups.
 * Context: Verifies Lane 3 (CapabilityRegistryService + skill-update-checker) and Lane 4 (bundled-partners, skills, MCP, groups, D7/D11).
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t52-skill-updates-and-curated-partners.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../src/capabilities/index.ts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPartnerSourceBundle } from '@multiagent/agent-bridge';
import { PartnerMcpConfigSchema } from '@multiagent/agent-bridge/contracts';
import {
  CapabilityRegistryService,
  SKILL_ORIGIN_FILENAME,
  SKILL_UPDATE_COOLDOWN_MS,
  checkImportedSkillUpdates,
  computeSkillDirSha256,
  readSkillOriginMetadata,
  syncImportedSkillUpdate,
} from '../src/capabilities/index.ts';
import { BundledGroupTemplateSchema, BundledPartnerSeeder } from '../src/index.ts';

const BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../bundled-partners', import.meta.url));
const BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../bundled-groups', import.meta.url));

const EXPECTED_18_PARTNER_IDS = [
  'aura', 'castor', 'cem', 'default', 'gemini-deep-research', 'gemini-quick-intel', 'github-monitor',
  'lead-code', 'lead-orchestrator', 'mtcode-demo', 'ops-steward', 'prism', 'rea', 'research-auditor',
  'sr-android', 'sr-desktop', 'sr-protocol', 'track-dispatcher', 'tunnelflow', 'x-intel', 'xhs-intel',
] as const;

const EXPECTED_5_GROUP_IDS = [
  'aura-dev', 'castor-dev', 'cem-dev', 'cross-collab', 'intel-center',
  'mbot-core', 'ops-hub', 'quant-research', 'screen-remote', 'tunnelflow-dev',
] as const;

const CURATED_CINDY_PARTNERS: Readonly<Record<string, string>> = {
  rea: 'REA',
  prism: 'Prism',
  'x-intel': 'X 订阅官',
  'xhs-intel': '小红书订阅官',
  'github-monitor': 'GitHub',
  'gemini-quick-intel': 'Gemini 速查情报员',
  'gemini-deep-research': 'Gemini 深度研报官',
  'ops-steward': '运维管家',
  'sr-protocol': 'SR-协议',
  'sr-android': 'SR-Android',
  'sr-desktop': 'SR-Desktop',
  tunnelflow: 'TunnelFlow',
  cem: 'CEM',
  aura: 'Aura',
  castor: 'Castor',
};

const VERBATIM_CJK_ALLOWLIST = [
  ...Object.values(CURATED_CINDY_PARTNERS).filter((name) => /[\u4e00-\u9fff]/.test(name)),
  '服务器与软件运维',
  '情报中心',
  '开发文档-专题-UI-设计.md',
].sort((a, b) => b.length - a.length);

const SECRET_OR_IP_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
];

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t52-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeSkillFixture(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
}

function readPartnerManifest(id: string): { skills?: string[]; mcpServers?: string[] } {
  return JSON.parse(fs.readFileSync(path.join(BUNDLED_PARTNERS_DIR, id, 'manifest.json'), 'utf8')) as {
    skills?: string[];
    mcpServers?: string[];
  };
}

function collectFilesByName(rootDir: string, targetNames: ReadonlySet<string>, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const absPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) collectFilesByName(absPath, targetNames, out);
    else if (entry.isFile() && targetNames.has(entry.name)) out.push(absPath);
  }
  return out;
}

function stripAllowlistedCjk(text: string): string {
  let remaining = text;
  for (const token of VERBATIM_CJK_ALLOWLIST) {
    remaining = remaining.split(token).join(' ');
  }
  return remaining;
}

describe('Suite 1: Copy-mode skill provenance, 24h cooldown check, and sync update', () => {
  it('imports recursively as a real directory (not symlink) and writes valid .mbot-origin.json', () => {
    const sandbox = makeTempDir();
    const srcSkillDir = path.join(sandbox, 'external-skills', 'alpha-skill');
    writeSkillFixture(srcSkillDir, {
      'SKILL.md': '---\nname: Alpha Skill\ndescription: v1\n---\n# Alpha v1\n',
      'scripts/run.mjs': 'console.log("v1");\n',
      'references/notes.md': '# Notes v1\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      'stale.lock': 'locked\n',
    });

    const registry = new CapabilityRegistryService(path.join(sandbox, '.mbot'));
    const importedAt = '2026-12-01T00:00:00.000Z';
    const summary = registry.importSkillDir('alpha-skill', srcSkillDir, { source: 'claude', importedAt });
    assert.equal(summary.id, 'alpha-skill');
    assert.equal(summary.name, 'Alpha Skill');

    const localSkillDir = path.join(registry.skillsDir, 'alpha-skill');
    assert.equal(fs.lstatSync(localSkillDir).isDirectory(), true);
    assert.equal(fs.lstatSync(localSkillDir).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(localSkillDir, 'scripts', 'run.mjs')), true);
    assert.equal(fs.existsSync(path.join(localSkillDir, 'references', 'notes.md')), true);
    assert.equal(fs.existsSync(path.join(localSkillDir, '.git')), false);
    assert.equal(fs.existsSync(path.join(localSkillDir, 'stale.lock')), false);

    const origin = readSkillOriginMetadata(localSkillDir);
    assert.ok(origin, `Expected valid ${SKILL_ORIGIN_FILENAME}`);
    assert.equal(origin.version, 1);
    assert.equal(origin.sourceDir, path.resolve(srcSkillDir));
    assert.equal(origin.source, 'claude');
    assert.equal(origin.importedAt, importedAt);
    assert.equal(origin.sourceDirSha256, computeSkillDirSha256(srcSkillDir));
    assert.equal(origin.importedLocalSha256, computeSkillDirSha256(localSkillDir));
  });

  it('detects up-to-date, respects 24h cooldown cache, and detects update-available with force or >=24h', () => {
    const sandbox = makeTempDir();
    const srcSkillDir = path.join(sandbox, 'external-skills', 'alpha-skill');
    writeSkillFixture(srcSkillDir, { 'SKILL.md': '---\nname: Alpha Skill\ndescription: v1\n---\n# v1\n' });
    const registry = new CapabilityRegistryService(path.join(sandbox, '.mbot'));
    registry.importSkillDir('alpha-skill', srcSkillDir, { source: 'claude' });

    const t0 = Date.parse('2026-12-01T01:00:00.000Z');
    const initial = checkImportedSkillUpdates(registry, { now: t0 });
    assert.equal(initial.fromCache, false);
    assert.equal(initial.cooldownMs, SKILL_UPDATE_COOLDOWN_MS);
    assert.equal(initial.items['alpha-skill']?.status, 'up-to-date');

    fs.writeFileSync(path.join(srcSkillDir, 'SKILL.md'), '---\nname: Alpha Skill\ndescription: v2\n---\n# v2\n', 'utf8');
    const cached = checkImportedSkillUpdates(registry, { now: t0 + SKILL_UPDATE_COOLDOWN_MS - 1_000 });
    assert.equal(cached.fromCache, true);
    assert.equal(cached.items['alpha-skill']?.status, 'up-to-date');

    const forced = checkImportedSkillUpdates(registry, { force: true, now: t0 + 5_000 });
    assert.equal(forced.fromCache, false);
    assert.equal(forced.items['alpha-skill']?.status, 'update-available');

    fs.writeFileSync(path.join(srcSkillDir, 'SKILL.md'), '---\nname: Alpha Skill\ndescription: v3\n---\n# v3\n', 'utf8');
    const expired = checkImportedSkillUpdates(registry, { now: t0 + 5_000 + SKILL_UPDATE_COOLDOWN_MS });
    assert.equal(expired.fromCache, false);
    assert.equal(expired.items['alpha-skill']?.status, 'update-available');
  });

  it('syncs updates cleanly (removing stale files) and detects local-modified, source-missing, and no-origin', () => {
    const sandbox = makeTempDir();
    const srcSkillDir = path.join(sandbox, 'external-skills', 'beta-skill');
    writeSkillFixture(srcSkillDir, {
      'SKILL.md': '---\nname: Beta Skill\ndescription: v1\n---\n# Beta v1\n',
      'obsolete.txt': 'remove me on v2\n',
    });

    const registry = new CapabilityRegistryService(path.join(sandbox, '.mbot'));
    registry.importSkillDir('beta-skill', srcSkillDir, { source: 'agents' });
    registry.upsertSkill('manual-skill', '---\nname: Manual\ndescription: local\n---\n# Manual\n');

    writeSkillFixture(srcSkillDir, {
      'SKILL.md': '---\nname: Beta Skill\ndescription: v2\n---\n# Beta v2\n',
      'scripts/new.mjs': 'console.log("new");\n',
    });
    fs.rmSync(path.join(srcSkillDir, 'obsolete.txt'));

    const beforeSync = checkImportedSkillUpdates(registry, { force: true });
    assert.equal(beforeSync.items['beta-skill']?.status, 'update-available');
    assert.equal(beforeSync.items['manual-skill']?.status, 'no-origin');

    const syncResult = syncImportedSkillUpdate(registry, 'beta-skill');
    assert.equal(syncResult.entry.status, 'up-to-date');
    assert.equal(syncResult.snapshot.items['beta-skill']?.status, 'up-to-date');

    const localSkillDir = path.join(registry.skillsDir, 'beta-skill');
    assert.equal(fs.existsSync(path.join(localSkillDir, 'obsolete.txt')), false);
    assert.equal(fs.existsSync(path.join(localSkillDir, 'scripts', 'new.mjs')), true);
    assert.match(fs.readFileSync(path.join(localSkillDir, 'SKILL.md'), 'utf8'), /Beta v2/);

    const refreshedOrigin = readSkillOriginMetadata(localSkillDir);
    assert.ok(refreshedOrigin);
    assert.equal(refreshedOrigin.sourceDirSha256, computeSkillDirSha256(srcSkillDir));
    assert.equal(refreshedOrigin.importedLocalSha256, computeSkillDirSha256(localSkillDir));
    assert.equal(checkImportedSkillUpdates(registry, { force: true }).items['beta-skill']?.status, 'up-to-date');

    fs.writeFileSync(path.join(localSkillDir, 'local-note.md'), 'edited locally\n', 'utf8');
    assert.equal(checkImportedSkillUpdates(registry, { force: true }).items['beta-skill']?.status, 'local-modified');

    fs.rmSync(srcSkillDir, { recursive: true, force: true });
    assert.equal(checkImportedSkillUpdates(registry, { force: true }).items['beta-skill']?.status, 'source-missing');
  });
});

describe('Suite 2: 18 curated bundled partners, equipped skills/MCP, seeder copy, 5 groups, and D7/D11', () => {
  it('ships curated partner directories and valid manifests alongside the internal curator', async () => {
    const actualIds = fs
      .readdirSync(BUNDLED_PARTNERS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(actualIds, [...EXPECTED_18_PARTNER_IDS, 'memory-curator'].sort());

    for (const id of EXPECTED_18_PARTNER_IDS) {
      const bundle = await loadPartnerSourceBundle(path.join(BUNDLED_PARTNERS_DIR, id));
      assert.equal(bundle.manifest.id, id);
    }
  });

  it('verifies xhs-intel, ops-steward, github-monitor, and prism equipped skills, MCP, and hygiene', () => {
    assert.equal(fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'xhs-intel', 'skills', 'ego-browser', 'SKILL.md')), true);
    assert.equal(readPartnerManifest('xhs-intel').skills?.includes('ego-browser'), true);

    assert.equal(fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'ops-steward', 'skills', 'cslite-remote', 'SKILL.md')), true);
    assert.equal(readPartnerManifest('ops-steward').skills?.includes('cslite-remote'), true);
    for (const id of ['ops-steward', 'github-monitor']) {
      const soul = fs.readFileSync(path.join(BUNDLED_PARTNERS_DIR, id, 'SOUL.md'), 'utf8');
      assert.equal(/\.cindy\/memory\//.test(soul), false, `Legacy .cindy/memory/ ref in ${id}/SOUL.md`);
    }

    assert.equal(fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'prism', 'skills', 'prism-browser', 'SKILL.md')), true);
    assert.equal(readPartnerManifest('prism').skills?.includes('prism-browser'), true);
    assert.equal(readPartnerManifest('prism').mcpServers?.includes('custom_prism'), true);
    const prismMcp = PartnerMcpConfigSchema.parse(
      JSON.parse(fs.readFileSync(path.join(BUNDLED_PARTNERS_DIR, 'prism', 'mcp.json'), 'utf8')),
    );
    assert.equal(prismMcp.servers.custom_prism?.type, 'stdio');
    if (prismMcp.servers.custom_prism?.type === 'stdio') {
      assert.equal(
        prismMcp.servers.custom_prism.command,
        '/Applications/Prism Browser.app/Contents/Resources/pro-agent/prism-pro-agent',
      );
    }
  });

  it('verifies x-intel bundled skills including read_twitter.mjs', () => {
    assert.equal(fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'x-intel', 'skills', 'read-twitter', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'x-intel', 'skills', 'ego-browser', 'SKILL.md')), true);
    assert.equal(readPartnerManifest('x-intel').skills?.includes('read-twitter'), true);
    assert.equal(readPartnerManifest('x-intel').skills?.includes('ego-browser'), true);
    assert.equal(
      fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'x-intel', 'skills', 'read-twitter', 'scripts', 'read_twitter.mjs')),
      true,
      'Missing x-intel/skills/read-twitter/scripts/read_twitter.mjs',
    );
  });

  it('verifies rea bundled reverse-engineer-anything skill and zero legacy .agents/agents/rea/references/ ref', () => {
    assert.equal(readPartnerManifest('rea').skills?.includes('reverse-engineer-anything'), true);
    const reaSoul = fs.readFileSync(path.join(BUNDLED_PARTNERS_DIR, 'rea', 'SOUL.md'), 'utf8');
    assert.equal(/\.agents\/agents\/rea\/references\//.test(reaSoul), false);
    assert.equal(
      fs.existsSync(path.join(BUNDLED_PARTNERS_DIR, 'rea', 'skills', 'reverse-engineer-anything', 'SKILL.md')),
      true,
      'Missing rea/skills/reverse-engineer-anything/SKILL.md',
    );
  });

  it('BundledPartnerSeeder recursively copies template skills/ subdirectories and mcp.json cleanly', async () => {
    const sandbox = makeTempDir();
    const partnersRootDir = path.join(sandbox, 'partners');
    const stateDir = path.join(sandbox, '.mbot');
    const seeder = new BundledPartnerSeeder({ partnersRootDir, stateDir });

    await seeder.seedMissingBundledPartners();
    const seededOpsSkills = path.join(stateDir, 'partners', 'ops-steward', 'skills', 'cslite-remote');
    assert.equal(fs.existsSync(path.join(seededOpsSkills, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(seededOpsSkills, 'scripts')), true);
    assert.equal(fs.existsSync(path.join(seededOpsSkills, 'shards')), true);
    assert.equal(fs.lstatSync(seededOpsSkills).isSymbolicLink(), false);

    assert.equal(fs.existsSync(path.join(stateDir, 'partners', 'x-intel', 'skills', 'ego-browser', 'scripts')), true);
    const seededPrismMcp = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'partners', 'prism', 'mcp.json'), 'utf8'),
    ) as { servers?: Record<string, unknown> };
    assert.ok(seededPrismMcp.servers?.custom_prism);
  });

  it('ships exact 5 bundled groups led by lead-orchestrator with zero dangling member or workflow ownerPartnerId references', () => {
    const actualGroupIds = fs
      .readdirSync(BUNDLED_GROUPS_DIR)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.basename(name, '.json'))
      .sort();
    assert.deepEqual(actualGroupIds, [...EXPECTED_5_GROUP_IDS]);

    const partnerSet = new Set<string>(EXPECTED_18_PARTNER_IDS);
    for (const groupId of EXPECTED_5_GROUP_IDS) {
      const raw = fs.readFileSync(path.join(BUNDLED_GROUPS_DIR, `${groupId}.json`), 'utf8');
      assert.equal(/\/Users\//.test(raw), false, `D7 violation (/Users/) in bundled-groups/${groupId}.json`);
      const tpl = BundledGroupTemplateSchema.parse(JSON.parse(raw));
      assert.equal(tpl.id, groupId);
      assert.equal(tpl.members[0]?.partnerId, 'lead-orchestrator');
      assert.equal(tpl.members[0]?.role, 'lead');

      const memberSet = new Set(tpl.members.map((m) => m.partnerId));
      for (const member of tpl.members) {
        assert.equal(partnerSet.has(member.partnerId), true, `Dangling member "${member.partnerId}" in ${groupId}`);
      }
      for (const stage of tpl.defaultWorkflow?.stages ?? []) {
        if (stage.ownerPartnerId) {
          assert.equal(partnerSet.has(stage.ownerPartnerId), true, `Dangling workflow owner "${stage.ownerPartnerId}" in ${groupId}`);
          assert.equal(memberSet.has(stage.ownerPartnerId), true, `Workflow owner "${stage.ownerPartnerId}" not in ${groupId} members`);
        }
      }
    }
  });

  it('passes agent-first-docs D7 (/Users/), zero-secret/private-IP, and D11 checks across bundled SOUL.md & SKILL.md files', () => {
    const mdFiles = collectFilesByName(BUNDLED_PARTNERS_DIR, new Set(['SOUL.md', 'SKILL.md']));
    assert.ok(mdFiles.length >= EXPECTED_18_PARTNER_IDS.length);

    for (const filePath of mdFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(BUNDLED_PARTNERS_DIR, filePath);
      assert.equal(/\/Users\//.test(content), false, `D7 violation (/Users/) in ${rel}`);
      for (const pat of SECRET_OR_IP_PATTERNS) {
        assert.equal(pat.test(content), false, `Secret/private-IP leak (${pat}) in ${rel}`);
      }

      const partnerId = rel.split(path.sep)[0] ?? '';
      if (path.basename(filePath) === 'SKILL.md' || partnerId in CURATED_CINDY_PARTNERS) {
        const strayCjk = stripAllowlistedCjk(content).match(/[\u4e00-\u9fff]+/g);
        assert.equal(strayCjk, null, `D11 violation in ${rel}: ${JSON.stringify(strayCjk)}`);
      }
    }
  });
});
