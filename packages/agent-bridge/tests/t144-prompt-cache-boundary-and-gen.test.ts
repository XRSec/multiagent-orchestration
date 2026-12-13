/**
 * Purpose: Verification suite for Track T144 PROMPT_CACHE_BOUNDARY partitioning, template guard, and builtGen memoization.
 * Context: Tests static byte-0 prefix invariance, clean wire marker stripping, replace-template guards, LRU builtGen cache, and AGY/Claude compilers.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t144-prompt-cache-boundary-and-gen.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/compiler/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyPartnerCompiler,
  applyReplaceTemplate,
  assemblePartitionedPrompt,
  assertValidReplaceTemplate,
  ClaudeCodePartnerCompiler,
  compileByteZeroSystemPrompt,
  compilePartitionedSystemPrompt,
  computePromptBuiltGen,
  finalizePromptForWire,
  formatAvailableSkillsIndex,
  formatCompactAvailableSkillsXml,
  GROUP_BLACKBOARD_CONTRACT,
  partitionSkillsByPinning,
  PROMPT_CACHE_BOUNDARY,
  PromptBuildGenerationCache,
  splitAtPromptCacheBoundary,
} from '../src/compiler/index.ts';
import type { ResolvedSkillGrant } from '../src/contracts.ts';

const tempDirs: string[] = [];

function createSandbox(prefix = 'mbot-t144-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(dir: string, name: string, description: string, body: string): string {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
    'utf8',
  );
  return skillDir;
}

function writePartnerBundle(
  sandbox: string,
  manifest: Record<string, unknown>,
  soul: string,
): string {
  const partnerDir = path.join(sandbox, 'partners', String(manifest.id));
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soul, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), `${JSON.stringify({ servers: {} }, null, 2)}\n`, 'utf8');
  return partnerDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Track T144: PROMPT_CACHE_BOUNDARY partitioning & wire stripping', () => {
  it('preserves byte-0 static prefix identity across empty, single, and multi-append volatile tails', () => {
    assert.equal(PROMPT_CACHE_BOUNDARY, '{{promptCacheBoundary}}');

    const staticSections = ['# Core Rules\nFollow strict evidence discipline.', GROUP_BLACKBOARD_CONTRACT];
    const emptyVolatile = assemblePartitionedPrompt({ staticSections, volatileSections: [] });
    const turn1 = assemblePartitionedPrompt({
      staticSections,
      volatileSections: ['<available_skills>\n- alpha\n</available_skills>'],
    });
    const turn2 = assemblePartitionedPrompt({
      staticSections,
      volatileSections: [
        '<available_skills>\n- alpha\n- beta\n</available_skills>',
        '<workspace_mount>/tmp/ws-2</workspace_mount>',
      ],
    });

    const splitEmpty = splitAtPromptCacheBoundary(emptyVolatile);
    const splitTurn1 = splitAtPromptCacheBoundary(turn1);
    const splitTurn2 = splitAtPromptCacheBoundary(turn2);

    assert.equal(splitEmpty.hasBoundary, true);
    assert.equal(splitTurn1.hasBoundary, true);
    assert.equal(splitTurn2.hasBoundary, true);
    assert.equal(splitEmpty.volatileTail, '');
    assert.equal(splitEmpty.staticPrefix, splitTurn1.staticPrefix);
    assert.equal(splitTurn1.staticPrefix, splitTurn2.staticPrefix);
    assert.equal(splitEmpty.staticPrefixSha256, splitTurn1.staticPrefixSha256);
    assert.equal(splitTurn1.staticPrefixSha256, splitTurn2.staticPrefixSha256);

    const wireEmpty = finalizePromptForWire(emptyVolatile);
    const wireTurn1 = finalizePromptForWire(turn1);
    const wireTurn2 = finalizePromptForWire(turn2);

    for (const wire of [wireEmpty, wireTurn1, wireTurn2]) {
      assert.equal(wire.includes(PROMPT_CACHE_BOUNDARY), false);
      assert.equal(wire.slice(0, splitEmpty.staticPrefix.length), splitEmpty.staticPrefix);
    }
    assert.equal(finalizePromptForWire(wireTurn1), wireTurn1);

    const noBoundarySplit = splitAtPromptCacheBoundary(wireTurn1);
    assert.equal(noBoundarySplit.hasBoundary, false);
    assert.equal(noBoundarySplit.staticPrefix, wireTurn1);
    assert.equal(noBoundarySplit.volatileTail, '');
  });

  it('guards replace-mode templates against missing, duplicated, or corrupted boundary/static markers', () => {
    const valid = `# Custom Static Rules\n\n${PROMPT_CACHE_BOUNDARY}\n\n# Volatile Turn Context`;
    const split = assertValidReplaceTemplate(valid, 'SP_VARIANTS.default');
    assert.equal(split.hasBoundary, true);
    assert.equal(split.staticPrefix, '# Custom Static Rules');
    assert.equal(split.volatileTail, '# Volatile Turn Context');

    const applied = applyReplaceTemplate(valid, ['<turn_append>extra</turn_append>'], 'SP_VARIANTS.default');
    assert.equal(applied.wirePrompt.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.ok(applied.wirePrompt.startsWith('# Custom Static Rules'));
    assert.ok(applied.wirePrompt.includes('<turn_append>extra</turn_append>'));

    const invalidCases = [
      '',
      '   ',
      '# Static only without marker',
      `# Static\n${PROMPT_CACHE_BOUNDARY}\nMid\n${PROMPT_CACHE_BOUNDARY}\nEnd`,
      '# Static\n{{ promptCacheBoundary }}\nEnd',
      `# Static\n{${PROMPT_CACHE_BOUNDARY}}\nEnd`,
      '# Static\n{{promptCacheBoundary\nEnd',
      '# Static\npromptCacheBoundary}}\nEnd',
      `# Static\n${PROMPT_CACHE_BOUNDARY}\n# Extra promptCacheBoundary leak`,
      `${GROUP_BLACKBOARD_CONTRACT}\n${GROUP_BLACKBOARD_CONTRACT}\n${PROMPT_CACHE_BOUNDARY}\nTail`,
      `<harness_subagent_binding harness="agy">\n</harness_subagent_binding>\n<harness_subagent_binding harness="agy">\n</harness_subagent_binding>\n${PROMPT_CACHE_BOUNDARY}`,
    ];

    for (const badTemplate of invalidCases) {
      assert.throws(() => assertValidReplaceTemplate(badTemplate, 'SP_VARIANTS.test'));
    }
  });
});

describe('Track T144: PromptBuildGenerationCache LRU & builtGen memoization', () => {
  it('computes deterministic canonical builtGen fingerprints, memoizes static prefixes, and enforces LRU eviction', async () => {
    const genA = computePromptBuiltGen({ z: 1, a: { c: 3, b: 2 }, ignored: undefined });
    const genB = computePromptBuiltGen({ a: { b: 2, c: 3 }, z: 1 });
    assert.equal(genA, genB);
    assert.match(genA, /^[a-f0-9]{64}$/);

    const cache = new PromptBuildGenerationCache({ maxEntries: 2 });
    let computeCount = 0;

    const first = cache.getOrCompute('gen-1', () => {
      computeCount += 1;
      return 'STATIC_ONE';
    });
    assert.equal(first.hit, false);
    assert.equal(first.entry.staticPrefix, 'STATIC_ONE');
    assert.equal(computeCount, 1);

    const second = cache.getOrCompute('gen-1', () => {
      computeCount += 1;
      return 'SHOULD_NOT_RECOMPUTE';
    });
    assert.equal(second.hit, true);
    assert.equal(second.entry.staticPrefix, 'STATIC_ONE');
    assert.equal(second.entry.hitCount, 1);
    assert.equal(computeCount, 1);
    assert.equal(cache.verifyByteZeroPrefix('gen-1', 'STATIC_ONE\n\nVOLATILE_TAIL'), true);
    assert.equal(
      cache.verifyByteZeroPrefix('gen-1', `STATIC_ONE\n\n${PROMPT_CACHE_BOUNDARY}\n\nVOLATILE_TAIL`),
      true,
    );
    assert.equal(cache.verifyByteZeroPrefix('gen-1', 'MUTATED\n\nVOLATILE_TAIL'), false);

    // Insert gen-2, access gen-1 to refresh LRU, then insert gen-3 -> gen-2 should be evicted
    cache.getOrCompute('gen-2', () => 'STATIC_TWO');
    cache.get('gen-1');
    cache.getOrCompute('gen-3', () => 'STATIC_THREE');

    assert.equal(cache.size, 2);
    assert.equal(cache.has('gen-1'), true);
    assert.equal(cache.has('gen-2'), false);
    assert.equal(cache.has('gen-3'), true);
    assert.equal(cache.stats.evictions, 1);

    const asyncHit = await cache.getOrComputeAsync('gen-1', async () => 'NEVER');
    assert.equal(asyncHit.hit, true);
    assert.equal(asyncHit.entry.staticPrefix, 'STATIC_ONE');

    assert.equal(cache.delete('gen-1'), true);
    assert.equal(cache.has('gen-1'), false);
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.stats.hits, 0);
    assert.throws(() => new PromptBuildGenerationCache({ maxEntries: 0 }));
  });

  it('invalidates builtGen when pinned skill sha256 or AGY delegatesTo changes', async () => {
    const sandbox = createSandbox();
    const pinnedDir = writeSkill(sandbox, 'core-rules', 'Pinned rules', 'PINNED_V1');
    const cache = new PromptBuildGenerationCache();
    const baseInput = {
      soulMarkdown: '# Partner\nStay grounded.\n',
      resolvedSkills: [
        {
          name: 'core-rules',
          source: 'private' as const,
          sourceDir: pinnedDir,
          relativeMountPath: './skills/core-rules',
          contentSha256: 'a'.repeat(64),
          pinned: true,
          description: 'Pinned rules',
        },
      ],
      harness: 'agy' as const,
      allowedNativeTools: ['read_file', 'invoke_subagent'],
      delegatesTo: ['lead-code'],
      generationCache: cache,
    };

    const first = await compilePartitionedSystemPrompt(baseInput);
    const second = await compilePartitionedSystemPrompt({
      ...baseInput,
      resolvedSkills: [{ ...baseInput.resolvedSkills[0], contentSha256: 'b'.repeat(64) }],
    });
    const third = await compilePartitionedSystemPrompt({
      ...baseInput,
      delegatesTo: ['lead-code', 'lo-verifier'],
    });

    assert.equal(first.cacheHit, false);
    assert.equal(second.cacheHit, false);
    assert.equal(third.cacheHit, false);
    assert.notEqual(second.builtGen, first.builtGen);
    assert.notEqual(third.builtGen, first.builtGen);
  });

  it('partitions pinned skills pre-boundary and unpinned skills + dynamic appends post-boundary with builtGen reuse', async () => {
    const sandbox = createSandbox();
    const pinnedDir = writeSkill(sandbox, 'core-rules', 'Pinned rules', 'PINNED_BODY_INVARIANT');
    const unpinnedDir1 = writeSkill(sandbox, 'zeta-skill', 'Zeta helper', 'ZETA_BODY_HIDDEN');
    const unpinnedDir2 = writeSkill(sandbox, 'alpha-skill', 'Alpha helper', 'ALPHA_BODY_HIDDEN');

    const pinnedGrant: ResolvedSkillGrant = {
      name: 'core-rules',
      source: 'private',
      sourceDir: pinnedDir,
      relativeMountPath: './skills/core-rules',
      contentSha256: '1'.repeat(64),
      pinned: true,
      description: 'Pinned rules',
    };
    const unpinnedGrant1: ResolvedSkillGrant = {
      name: 'zeta-skill',
      source: 'shared',
      sourceDir: unpinnedDir1,
      relativeMountPath: './skills/zeta-skill',
      contentSha256: '2'.repeat(64),
      pinned: false,
      description: 'Zeta helper',
    };
    const unpinnedGrant2: ResolvedSkillGrant = {
      name: 'alpha-skill',
      source: 'shared',
      sourceDir: unpinnedDir2,
      relativeMountPath: './skills/alpha-skill',
      contentSha256: '3'.repeat(64),
      pinned: false,
      description: 'Alpha helper',
    };

    const { pinned, unpinned } = partitionSkillsByPinning([unpinnedGrant1, pinnedGrant, unpinnedGrant2]);
    assert.deepEqual(pinned.map((s) => s.name), ['core-rules']);
    assert.deepEqual(unpinned.map((s) => s.name), ['alpha-skill', 'zeta-skill']);

    const availableIdx = formatAvailableSkillsIndex(unpinned);
    assert.ok(availableIdx.indexOf('alpha-skill:') < availableIdx.indexOf('zeta-skill:'));
    assert.equal(availableIdx.includes('ALPHA_BODY_HIDDEN'), false);

    const xmlManifest = formatCompactAvailableSkillsXml([
      { name: 'zeta-skill', trigger: 'Zeta helper', path: 'skills/zeta-skill/SKILL.md' },
      { name: 'alpha-skill', trigger: 'Alpha helper', path: 'skills/alpha-skill/SKILL.md' },
    ]);
    assert.match(xmlManifest, /^<available_skills>/);
    assert.ok(xmlManifest.indexOf('alpha-skill') < xmlManifest.indexOf('zeta-skill'));

    const cache = new PromptBuildGenerationCache();
    const turn1 = await compilePartitionedSystemPrompt({
      soulMarkdown: '# Partner\nBe concise.\n',
      resolvedSkills: [pinnedGrant, unpinnedGrant1],
      harness: 'agy',
      allowedNativeTools: ['read_file', 'invoke_subagent'],
      delegatesTo: ['lead-code'],
      volatileSections: ['<env>turn=1</env>'],
      generationCache: cache,
    });
    assert.equal(turn1.cacheHit, false);
    assert.equal(turn1.systemPrompt.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.equal(turn1.partitionedPrompt.includes(PROMPT_CACHE_BOUNDARY), true);

    const boundaryIdx = turn1.partitionedPrompt.indexOf(PROMPT_CACHE_BOUNDARY);
    assert.ok(turn1.partitionedPrompt.indexOf('PINNED_BODY_INVARIANT') < boundaryIdx);
    assert.ok(turn1.partitionedPrompt.indexOf('<harness_subagent_binding harness="agy">') < boundaryIdx);
    assert.ok(turn1.partitionedPrompt.indexOf('zeta-skill: Zeta helper') > boundaryIdx);
    assert.ok(turn1.partitionedPrompt.indexOf('<env>turn=1</env>') > boundaryIdx);

    // Turn 2: add another unpinned skill & change volatile turn metadata -> static prefix must hit cache!
    const turn2 = await compilePartitionedSystemPrompt({
      soulMarkdown: '# Partner\nBe concise.\n',
      resolvedSkills: [pinnedGrant, unpinnedGrant1, unpinnedGrant2],
      harness: 'agy',
      allowedNativeTools: ['read_file', 'invoke_subagent'],
      delegatesTo: ['lead-code'],
      volatileSections: ['<env>turn=2</env>'],
      generationCache: cache,
    });
    assert.equal(turn2.cacheHit, true);
    assert.equal(turn2.builtGen, turn1.builtGen);
    assert.equal(turn2.staticPrefixSha256, turn1.staticPrefixSha256);
    assert.equal(turn2.staticPrefix, turn1.staticPrefix);
    assert.equal(turn2.systemPrompt.slice(0, turn1.staticPrefix.length), turn1.staticPrefix);
    assert.equal(turn2.systemPrompt.includes(PROMPT_CACHE_BOUNDARY), false);

    // Turn 3: change SOUL -> builtGen invalidated
    const turn3 = await compilePartitionedSystemPrompt({
      soulMarkdown: '# Partner\nBe ultra concise.\n',
      resolvedSkills: [pinnedGrant, unpinnedGrant1, unpinnedGrant2],
      harness: 'agy',
      allowedNativeTools: ['read_file', 'invoke_subagent'],
      delegatesTo: ['lead-code'],
      generationCache: cache,
    });
    assert.equal(turn3.cacheHit, false);
    assert.notEqual(turn3.builtGen, turn1.builtGen);
    assert.notEqual(turn3.staticPrefixSha256, turn1.staticPrefixSha256);

    const wireDirect = await compileByteZeroSystemPrompt({
      soulMarkdown: '# Partner\nBe concise.\n',
      resolvedSkills: [pinnedGrant, unpinnedGrant1],
      generationCache: cache,
    });
    assert.equal(wireDirect.includes(PROMPT_CACHE_BOUNDARY), false);
    const rawPartitioned = await compileByteZeroSystemPrompt({
      soulMarkdown: '# Partner\nBe concise.\n',
      resolvedSkills: [pinnedGrant, unpinnedGrant1],
      generationCache: cache,
      includeBoundaryMarker: true,
    });
    assert.equal(rawPartitioned.includes(PROMPT_CACHE_BOUNDARY), true);
  });
});

describe('Track T144: AGY and Claude Code compiler end-to-end cache & wire parity', () => {
  it('emits marker-free wire prompts and hits builtGen cache across unpinned skill additions on both compilers', async () => {
    const sandbox = createSandbox();
    const sharedSkillsDir = path.join(sandbox, 'shared-skills');
    writeSkill(sharedSkillsDir, 'pinned-contract', 'Pinned skill', 'PINNED_RULE_TEXT');
    writeSkill(sharedSkillsDir, 'skill-one', 'First unpinned skill', 'BODY_ONE_SHOULD_NOT_INLINE');

    const partnerDir = writePartnerBundle(
      sandbox,
      {
        id: 'cache-partner',
        name: 'Cache Partner',
        description: 'Tests prompt cache boundary',
        modelTier: 'flash',
        nativeTools: ['read_file', 'invoke_subagent'],
        skills: ['skill-one'],
        skillGrants: {
          'pinned-contract': { enabled: true, pinned: true },
          'skill-one': { enabled: true, pinned: false },
        },
        delegatesTo: ['lead-code'],
        mcpServers: [],
      },
      '# Cache Partner\nAlways verify before asserting.\n',
    );
    const peerDir = writePartnerBundle(
      sandbox,
      {
        id: 'lead-code',
        name: 'Lead Code',
        description: 'Peer worker',
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      },
      '# Lead Code\nExecute assigned slice.\n',
    );
    const { loadPartnerSourceBundle } = await import('../src/compiler/index.ts');
    const peerBundle = await loadPartnerSourceBundle(peerDir);

    const agyCompiler = new AgyPartnerCompiler();
    const claudeCompiler = new ClaudeCodePartnerCompiler();
    const runtimeAgyDir = path.join(sandbox, 'runtime', 'agy');
    const runtimeClaudeDir = path.join(sandbox, 'runtime', 'claude');

    const agyFirst = await agyCompiler.compile({
      partnerDir,
      workspaceRoot: sandbox,
      sharedSkillsRootDir: sharedSkillsDir,
      runtimeAgyDir,
      registerAgentsJson: 'none',
    });
    const claudeFirst = await claudeCompiler.compile({
      partnerDir,
      workspaceRoot: sandbox,
      sharedSkillsRootDir: sharedSkillsDir,
      runtimeClaudeDir,
      peerPartnerBundles: [peerBundle],
    });

    const agyMeta1 = agyCompiler.getLastPromptMetadata('cache-partner');
    const claudeMeta1 = claudeCompiler.getLastPromptMetadata('cache-partner');
    assert.ok(agyMeta1 && claudeMeta1);
    assert.equal(agyMeta1.cacheHit, false);
    assert.equal(claudeMeta1.cacheHit, false);

    // Ensure ZERO {{promptCacheBoundary}} leaks in any emitted files or specs
    const agyDiskMd1 = fs.readFileSync(agyFirst.compiledFilePath, 'utf8');
    const claudeDiskMd1 = fs.readFileSync(claudeFirst.compiledFilePath, 'utf8');
    const claudePromptDisk1 = fs.readFileSync(claudeFirst.systemPromptFile!, 'utf8');
    const claudeRosterDisk1 = fs.readFileSync(claudeFirst.agentsRosterFile!, 'utf8');
    for (const serialized of [
      agyDiskMd1,
      claudeDiskMd1,
      claudePromptDisk1,
      claudeRosterDisk1,
      agyFirst.subagentSpec.systemPrompt,
      claudeFirst.subagentSpec.systemPrompt,
    ]) {
      assert.equal(serialized.includes(PROMPT_CACHE_BOUNDARY), false);
    }

    // Add a second unpinned skill and recompile: static prefix & builtGen MUST hit cache!
    writeSkill(sharedSkillsDir, 'skill-two', 'Second unpinned skill', 'BODY_TWO_SHOULD_NOT_INLINE');
    const manifestPath = path.join(partnerDir, 'manifest.json');
    const nextManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    nextManifest.skills = ['skill-one', 'skill-two'];
    fs.writeFileSync(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8');

    const agySecond = await agyCompiler.compile({
      partnerDir,
      workspaceRoot: sandbox,
      sharedSkillsRootDir: sharedSkillsDir,
      runtimeAgyDir,
      registerAgentsJson: 'none',
    });
    const claudeSecond = await claudeCompiler.compile({
      partnerDir,
      workspaceRoot: sandbox,
      sharedSkillsRootDir: sharedSkillsDir,
      runtimeClaudeDir,
      peerPartnerBundles: [peerBundle],
    });

    const agyMeta2 = agyCompiler.getLastPromptMetadata('cache-partner');
    const claudeMeta2 = claudeCompiler.getLastPromptMetadata('cache-partner');
    assert.ok(agyMeta2 && claudeMeta2);
    assert.equal(agyMeta2.cacheHit, true);
    assert.equal(claudeMeta2.cacheHit, true);
    assert.equal(agyMeta2.builtGen, agyMeta1.builtGen);
    assert.equal(claudeMeta2.builtGen, claudeMeta1.builtGen);
    assert.equal(agyMeta2.staticPrefixSha256, agyMeta1.staticPrefixSha256);
    assert.equal(claudeMeta2.staticPrefixSha256, claudeMeta1.staticPrefixSha256);

    assert.equal(
      agySecond.subagentSpec.systemPrompt.slice(0, agyMeta1.staticPrefix.length),
      agyMeta1.staticPrefix,
    );
    assert.equal(
      claudeSecond.subagentSpec.systemPrompt.slice(0, claudeMeta1.staticPrefix.length),
      claudeMeta1.staticPrefix,
    );
    assert.ok(agySecond.subagentSpec.systemPrompt.includes('skill-two: Second unpinned skill'));
    assert.equal(agySecond.subagentSpec.systemPrompt.includes('BODY_TWO_SHOULD_NOT_INLINE'), false);
    assert.equal(agyCompiler.getPromptCacheStats().hits >= 1, true);
    assert.equal(claudeCompiler.getPromptCacheStats().hits >= 1, true);
  });
});
