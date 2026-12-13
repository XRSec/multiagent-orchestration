/**
 * Purpose: Cross-wave Round 3 backend soak regression suite covering T143, T144, T146, T147, and T149 together.
 * Context: Wave 11 (A-99 / T148) end-to-end convergence gate before release notes sync and final verify.
 * Exports/Usage: Executed via node --test packages/daemon-server/tests/t148-round3-claude-desktop-parity-soak.test.ts.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_CACHE_BOUNDARY,
  PromptBuildGenerationCache,
  SELF_EXEC_BLOCKED_CODE,
  SelfExecBlockedError,
  assemblePartitionedPrompt,
  assertNotSelfExecMcpCommand,
  computePromptBuiltGen,
  finalizePromptForWire,
  splitAtPromptCacheBoundary,
} from '@multiagent/agent-bridge';
import {
  decodeSkillArchiveZip,
  discoverShardsFromArchivePaths,
  encodeSkillArchiveZip,
} from '../src/capabilities/skill-archive-codec.ts';
import { projectCompactSkillManifestEntries } from '../src/capabilities/capability-facade-helper.ts';
import { isPreferredAccountAllowedForModel } from '../src/engines/agy-account-allocation.ts';
import { FileIndexClient, StallSamplerService } from '../src/workers/index.ts';
import {
  ProjectStore,
  foldWorktreePath,
  parseAndValidateGitRepositoryUrl,
} from '../src/projects/index.ts';
import type { AgyAccountMetadataRecord } from '../src/contracts-agy-accounts.ts';

function makeAgyAccount(
  id: string,
  plan: 'pixel-pro' | 'ultra',
): AgyAccountMetadataRecord {
  return {
    id,
    label: id,
    email: `${id}@example.test`,
    fingerprint: `fp-${id}`,
    subscriptionTier: plan === 'ultra' ? 'Google AI Ultra' : 'Google AI Pixel Pro',
    plan,
    paused: false,
    weight: 1,
    concurrencyLimit: 4,
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: [],
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastError: null,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

describe('T148 Round 3 Cross-Wave Backend Convergence Soak', () => {
  it('T144 (2.1): keeps byte-0 static prefix bit-identical across multi-turn volatile updates and strips wire boundary', () => {
    const cache = new PromptBuildGenerationCache();
    const staticSections = ['# Partner Core SOUL', 'Rule 1: Always stay deterministic.'];
    const gen1 = computePromptBuiltGen({ staticSections, harness: 'agy' });
    const gen2 = computePromptBuiltGen({ staticSections, harness: 'agy' });
    assert.equal(gen1, gen2);

    const turn1 = assemblePartitionedPrompt({
      staticSections,
      volatileSections: ['<available_skills>alpha</available_skills>', 'turn=1 ts=1000'],
    });
    const turn2 = assemblePartitionedPrompt({
      staticSections,
      volatileSections: ['<available_skills>alpha,beta</available_skills>', 'turn=2 ts=2000'],
    });
    const split1 = splitAtPromptCacheBoundary(turn1);
    const split2 = splitAtPromptCacheBoundary(turn2);
    assert.equal(split1.hasBoundary, true);
    assert.equal(split1.staticPrefix, split2.staticPrefix);
    assert.equal(split1.staticPrefixSha256, split2.staticPrefixSha256);

    cache.set(gen1, split1.staticPrefix);
    assert.equal(cache.get(gen2)?.staticPrefixSha256, split2.staticPrefixSha256);

    const wire1 = finalizePromptForWire(turn1);
    const wire2 = finalizePromptForWire(turn2);
    assert.equal(wire1.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.equal(wire2.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.equal(wire1.startsWith(split1.staticPrefix), true);
    assert.equal(wire2.startsWith(split1.staticPrefix), true);
  });

  it('T143 (B2 + 3.2): flags Pro->Ultra gemini-4-neon mismatch for rebind and blocks stdio MCP self-exec', () => {
    const proAcc = makeAgyAccount('agy-pro-1', 'pixel-pro');
    const ultraAcc = makeAgyAccount('agy-ultra-1', 'ultra');
    const pool = [proAcc, ultraAcc];

    assert.equal(isPreferredAccountAllowedForModel(proAcc, pool, 'gemini-4-neon'), false);
    assert.equal(isPreferredAccountAllowedForModel(proAcc, pool, 'gemini-4-hydrogen'), true);
    assert.equal(isPreferredAccountAllowedForModel(ultraAcc, pool, 'gemini-4-neon'), true);

    assert.throws(
      () =>
        assertNotSelfExecMcpCommand(
          '/Applications/MBot.app/Contents/MacOS/mbot-desktop',
          ['--stdio'],
          { hostBinaryPath: '/Applications/MBot.app/Contents/MacOS/mbot-desktop' },
        ),
      (err: unknown) => err instanceof SelfExecBlockedError && err.code === SELF_EXEC_BLOCKED_CODE,
    );

    assert.doesNotThrow(() =>
      assertNotSelfExecMcpCommand('node', ['/opt/external-mcp/server.mjs'], {
        hostBinaryPath: '/Applications/MBot.app/Contents/MacOS/mbot-desktop',
      }),
    );
  });

  it('T146 (2.2): round-trips .skill ZIP archives with progressive reference/*.md shards and 0-body-token manifests', () => {
    const secretRefBody = 'VERY_LONG_REFERENCE_BODY_MUST_NOT_LEAK_INTO_MANIFEST';
    const archive = encodeSkillArchiveZip([
      { path: 'demo-skill/SKILL.md', content: Buffer.from('---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n') },
      { path: 'demo-skill/reference/guide.md', content: Buffer.from(secretRefBody) },
      { path: 'demo-skill/shards/part-1.md', content: Buffer.from('# Shard 1\n') },
    ]);
    const decoded = decodeSkillArchiveZip(archive);
    const shards = discoverShardsFromArchivePaths(decoded.entries.map((e) => e.path));
    assert.equal(shards.referenceCount, 2);
    assert.deepEqual(shards.shardPaths, ['reference/guide.md', 'shards/part-1.md']);

    const compact = projectCompactSkillManifestEntries([
      {
        id: 'demo-skill',
        name: 'demo-skill',
        description: 'Demo',
        skillMdPath: '/skills/demo-skill/SKILL.md',
      },
    ]);
    const serialized = JSON.stringify(compact);
    assert.equal(serialized.includes(secretRefBody), false);
    assert.equal(compact[0]?.id, 'demo-skill');

    assert.throws(() =>
      encodeSkillArchiveZip([{ path: '../escape.txt', content: Buffer.from('bad') }]),
    );
  });

  it('T147 (3.1): runs atomic stage->discard->commit FileIndexClient and StallSamplerService cleanly without handle leaks', async () => {
    const sampler = new StallSamplerService({ pollIntervalMs: 40, stallThresholdMs: 250 });
    sampler.start();
    assert.equal(Array.isArray(sampler.getSnapshots()), true);
    await sampler.stop();

    const client = new FileIndexClient();
    const root = '/virtual/repo-soak';
    try {
      await client.stageGitListing({ root, paths: ['src/alpha.ts', 'src/beta.ts'] });
      await client.commitStagedGit(root);
      const beforeDiscard = await client.search('alpha', { roots: [root] });
      assert.equal(beforeDiscard.some((item) => item.relativePath === 'src/alpha.ts'), true);

      await client.stageGitListing({ root, paths: ['src/gamma.ts'] });
      await client.discardStagedGit(root);
      const afterDiscard = await client.search('gamma', { roots: [root] });
      assert.equal(afterDiscard.some((item) => item.relativePath === 'src/gamma.ts'), false);
    } finally {
      await client.close();
    }
  });

  it('T149: folds multi-convention worktree paths, blocks unsafe git clone URLs, and keeps rootPath safe in SQLite store', () => {
    const mbotTree = foldWorktreePath('/workspace/.mbot-worktrees/my-repo/feat-auth');
    assert.equal(mbotTree?.baseRepoPath, '/workspace/my-repo');
    const cindyTree = foldWorktreePath('/workspace/my-repo/.cindy-worktrees/fix-ui');
    assert.equal(cindyTree?.baseRepoPath, '/workspace/my-repo');
    const claudeTree = foldWorktreePath('/workspace/my-repo/.claude/worktrees/w1');
    assert.equal(claudeTree?.baseRepoPath, '/workspace/my-repo');

    assert.throws(() => parseAndValidateGitRepositoryUrl('ext::sh -c touch /tmp/pwn'));
    assert.throws(() => parseAndValidateGitRepositoryUrl('file:///etc/passwd'));
    const parsed = parseAndValidateGitRepositoryUrl('https://github.com/example/mbot-demo.git');
    assert.equal(parsed.defaultProjectName, 'mbot-demo');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't148-soak-proj-'));
    const repoDir = path.join(tmpDir, 'sample-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const store = new ProjectStore({ stateDir: tmpDir });
    try {
      const created = store.createProject({ name: 'Sample Repo', rootPath: repoDir, worktreeEnabled: true });
      assert.equal(created.rootPath, fs.realpathSync(repoDir));
      const deleted = store.deleteProject(created.id);
      assert.equal(deleted, true);
      assert.equal(fs.existsSync(repoDir), true);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
