/**
 * Purpose: Track T62 backend verification suite for static AGY partner `lead-code`, stale runtime AGY agent pruning, and two-tier `lead-orchestrator` SOUL routing.
 * Context: Verifies bundled/active manifest & SOUL parity (D7/D11), AgyPartnerCompiler frontmatter output, BundledPartnerSeeder priority, and PartnerRegistryManager orphan `.md` cleanup.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t62-lead-code-and-agy-pruning.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgyPartnerCompiler,
  loadPartnerSourceBundle,
  pruneStaleRuntimeAgyAgents,
} from '@multiagent/agent-bridge';
import { PartnerMcpConfigSchema, PartnerManifestSchema } from '@multiagent/agent-bridge/contracts';
import {
  BundledPartnerSeeder,
  DaemonImportStore,
  DaemonSqliteStore,
} from '../src/index.ts';
import { PartnerRegistryManager } from '../src/orchestrator/partner-registry.ts';
import {
  isLegacyUnmodifiedBundledManifest,
  normalizeLegacyUnmodifiedPartnerManifest,
} from '../src/orchestrator/managed-harness-partner-resolver.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../bundled-partners', import.meta.url));
const ACTIVE_STATE_PARTNERS_DIR = path.join(REPO_ROOT, '.mbot', 'partners');

const SECRET_OR_IP_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
];

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t62-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Track T62 Part B: Static AGY execution partner lead-code & compilation', () => {
  it('validates bundled and active lead-code manifest, SOUL.md (D7/D11), mcp.json, and AGY compilation output', async () => {
    const bundledDir = path.join(BUNDLED_PARTNERS_DIR, 'lead-code');
    const activeDir = path.join(ACTIVE_STATE_PARTNERS_DIR, 'lead-code');

    const bundledManifestRaw = fs.readFileSync(path.join(bundledDir, 'manifest.json'), 'utf8');
    const bundledSoulRaw = fs.readFileSync(path.join(bundledDir, 'SOUL.md'), 'utf8');
    const bundledMcpRaw = fs.readFileSync(path.join(bundledDir, 'mcp.json'), 'utf8');

    if (fs.existsSync(path.join(activeDir, 'manifest.json'))) {
      const activeManifestObj = JSON.parse(fs.readFileSync(path.join(activeDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      const normalizedActive = isLegacyUnmodifiedBundledManifest(activeManifestObj)
        ? normalizeLegacyUnmodifiedPartnerManifest(activeManifestObj)
        : activeManifestObj;
      assert.deepEqual(normalizedActive, JSON.parse(bundledManifestRaw));
      assert.equal(fs.readFileSync(path.join(activeDir, 'SOUL.md'), 'utf8'), bundledSoulRaw);
      assert.equal(fs.readFileSync(path.join(activeDir, 'mcp.json'), 'utf8'), bundledMcpRaw);
    }

    const manifest = PartnerManifestSchema.parse(JSON.parse(bundledManifestRaw));
    const mcp = PartnerMcpConfigSchema.parse(JSON.parse(bundledMcpRaw));

    assert.equal(manifest.id, 'lead-code');
    assert.equal(manifest.name, 'lead-code');
    assert.equal(manifest.defaultHarness, 'agy');
    assert.equal(manifest.modelTier, 'inherit');
    assert.equal(manifest.harnessModels, undefined);
    assert.equal(manifest.defaultModel, undefined);
    assert.equal(manifest.defaultEffort, 'high');
    assert.equal(manifest.defaultPermissionMode, 'bypass');
    assert.equal(manifest.mainAgent, true);
    assert.equal(manifest.subagent, true);
    assert.equal(manifest.mbotControlEnabled, false);
    assert.equal(manifest.inheritCustomizations, false);
    assert.deepEqual(manifest.mcpServers, []);
    assert.deepEqual(mcp, { servers: {} });

    const expectedTools = [
      'read_file', 'write_file', 'edit_file', 'run_command',
      'list_dir', 'find_by_name', 'grep_search', 'update_steps', 'update_focus',
    ];
    assert.deepEqual(manifest.nativeTools, expectedTools);
    assert.equal(manifest.nativeTools.includes('define_subagent'), false);
    assert.equal(manifest.nativeTools.includes('invoke_subagent'), false);

    for (const content of [bundledManifestRaw, bundledSoulRaw, bundledMcpRaw]) {
      assert.equal(/\/Users\//.test(content), false, 'D7 violation (/Users/) in lead-code');
      for (const pattern of SECRET_OR_IP_PATTERNS) {
        assert.equal(pattern.test(content), false, `Secret/IP leak in lead-code: ${pattern}`);
      }
    }
    assert.equal(/[\u4e00-\u9fff]/.test(bundledSoulRaw), false, 'D11 violation: stray CJK in lead-code/SOUL.md');

    const bundle = await loadPartnerSourceBundle(bundledDir);
    assert.equal(bundle.manifest.id, 'lead-code');

    const sandbox = makeTempDir();
    const runtimeAgyDir = path.join(sandbox, '.mbot', 'runtime', 'agy');
    const compiler = new AgyPartnerCompiler();
    const artifact = await compiler.compile({
      partnerDir: bundledDir,
      workspaceRoot: sandbox,
      compiledRootDir: path.join(sandbox, '.bridge', 'compiled-partners'),
      runtimeAgyDir,
      registerAgentsJson: 'none',
    });

    const projectedPath = path.join(runtimeAgyDir, 'partners', 'lead-code', '.agents', 'agents', 'lead-code.md');
    assert.equal(fs.existsSync(projectedPath), true);
    const compiledMd = fs.readFileSync(projectedPath, 'utf8');
    assert.match(compiledMd, /^name:\s*"lead-code"$/m);
    assert.match(compiledMd, /^subagent:\s*true$/m);
    assert.match(compiledMd, /^model:\s*"inherit"$/m);
    assert.match(compiledMd, /^inheritCustomizations:\s*false$/m);
    assert.match(compiledMd, /name:\s*"mbot-runtime"/m);
    for (const tool of expectedTools) {
      assert.match(compiledMd, new RegExp(`-\\s*"${tool}"`));
    }
    assert.equal(artifact.subagentSpec.model, 'inherit');
    assert.equal(artifact.subagentSpec.enableWriteTools, true);
  });

  it('orders lead-code right after lead-orchestrator in BundledPartnerSeeder priority order', async () => {
    const sandbox = makeTempDir();
    const seeder = new BundledPartnerSeeder({
      partnersRootDir: path.join(sandbox, 'partners'),
      stateDir: path.join(sandbox, '.mbot'),
    });
    const templates = await seeder.listTemplates();
    const ids = templates.map((item) => item.id);
    const leadIdx = ids.indexOf('lead-orchestrator');
    const codeIdx = ids.indexOf('lead-code');
    assert.ok(leadIdx >= 0, 'lead-orchestrator should be in bundled templates');
    assert.equal(codeIdx, leadIdx + 1, 'lead-code must appear immediately after lead-orchestrator');
  });
});

describe('Track T62 Part B: Automatic stale runtime AGY agent pruning', () => {
  it('prunes orphaned .md files while keeping active partners, non-md files, and agy-distiller intact', async () => {
    const sandbox = makeTempDir();
    const runtimeAgyDir = path.join(sandbox, '.mbot', 'runtime', 'agy');
    const agentsDir = path.join(runtimeAgyDir, '.agents', 'agents');
    const distillerDir = path.join(sandbox, '.mbot', 'runtime', 'agy-distiller', '.agents', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(distillerDir, { recursive: true });

    fs.writeFileSync(path.join(agentsDir, 'default.md'), '# default\n', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'lead-code.md'), '# lead-code\n', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'mocode.md'), '# legacy orphan\n', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'moadmin.md'), '# legacy orphan\n', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'README.txt'), 'keep non-md\n', 'utf8');
    fs.writeFileSync(path.join(distillerDir, 'companion_distiller.md'), '# keep distiller\n', 'utf8');

    const pruned = await pruneStaleRuntimeAgyAgents(runtimeAgyDir, ['default', 'lead-code']);
    assert.deepEqual(pruned, ['moadmin', 'mocode']);
    assert.equal(fs.existsSync(path.join(agentsDir, 'default.md')), true);
    assert.equal(fs.existsSync(path.join(agentsDir, 'lead-code.md')), true);
    assert.equal(fs.existsSync(path.join(agentsDir, 'README.txt')), true);
    assert.equal(fs.existsSync(path.join(agentsDir, 'mocode.md')), false);
    assert.equal(fs.existsSync(path.join(agentsDir, 'moadmin.md')), false);
    assert.equal(fs.existsSync(path.join(distillerDir, 'companion_distiller.md')), true);
  });

  it('prunes stale runtime AGY agent files automatically during PartnerRegistryManager.reloadPartners()', async () => {
    const sandbox = makeTempDir();
    const stateDir = path.join(sandbox, '.mbot');
    const partnersRootDir = path.join(sandbox, 'partners');
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const agentsDir = path.join(stateDir, 'runtime', 'agy', '.agents', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'obsolete-ghost.md'), '# stale\n', 'utf8');
    fs.writeFileSync(path.join(agentsDir, 'mocode.md'), '# stale\n', 'utf8');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    const importStore = new DaemonImportStore(store);
    try {
      const registry = new PartnerRegistryManager({
        store,
        importStore,
        partnersRootDir,
        stateDir,
        workspaceRoot: sandbox,
        seedOptionalBundled: true,
        registerAgentsJson: 'none',
      });
      const partners = await registry.reloadPartners();
      const ids = partners.map((p) => p.partnerId);
      assert.ok(ids.includes('lead-code'));
      assert.ok(ids.includes('lead-orchestrator'));

      const partnersRuntimeDir = path.join(stateDir, 'runtime', 'agy', 'partners');
      assert.equal(fs.existsSync(path.join(partnersRuntimeDir, 'lead-code', '.agents', 'agents', 'lead-code.md')), true);
      assert.equal(fs.existsSync(path.join(partnersRuntimeDir, 'lead-orchestrator', '.agents', 'agents', 'lead-orchestrator.md')), true);
      assert.equal(fs.existsSync(path.join(agentsDir, 'obsolete-ghost.md')), false);
      assert.equal(fs.existsSync(path.join(agentsDir, 'mocode.md')), false);
    } finally {
      store.close();
    }
  });
});

describe('Track T62 Part B: Pure-dispatcher Neon + specialist/lead-code routing in lead-orchestrator SOUL.md', () => {
  it('documents read-only pure-dispatcher boundary, <group_roster> delegation, tools.dispatch_job + invoke_subagent fallback to lead-code (Model: flash), and retry stop-loss', () => {
    const bundledSoul = fs.readFileSync(path.join(BUNDLED_PARTNERS_DIR, 'lead-orchestrator', 'SOUL.md'), 'utf8');
    const activeSoulPath = path.join(ACTIVE_STATE_PARTNERS_DIR, 'lead-orchestrator', 'SOUL.md');
    if (fs.existsSync(activeSoulPath)) {
      assert.equal(bundledSoul, fs.readFileSync(activeSoulPath, 'utf8'), 'Bundled and active lead-orchestrator SOUL.md must match');
    }
    assert.equal(/\/Users\//.test(bundledSoul), false, 'D7 violation in lead-orchestrator SOUL.md');
    assert.equal(/[\u4e00-\u9fff]/.test(bundledSoul), false, 'D11 violation: stray CJK in lead-orchestrator SOUL.md');

    assert.ok(bundledSoul.includes('Zero Hands-On Execution'));
    assert.ok(bundledSoul.includes('<group_roster>'));
    assert.ok(bundledSoul.includes('tools.dispatch_job'));
    assert.ok(bundledSoul.includes('invoke_subagent'));
    assert.ok(bundledSoul.includes('TypeName: "lead-code"'));
    assert.ok(bundledSoul.includes('Model: "flash"'));
    assert.ok(bundledSoul.includes('static compiled `lead-code`'));
    assert.ok(bundledSoul.includes('read-only recon'));
    assert.ok(bundledSoul.includes('Retry Stop-Loss'));
    assert.ok(bundledSoul.includes('spawn_harness'));
  });
});
