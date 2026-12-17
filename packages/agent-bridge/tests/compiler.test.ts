/**
 * Purpose: Unit and integration tests for Folder-per-Partner compilers, agents.json mounting, and drift detection.
 * Context: Verifies AGY and Claude Code compilation using an isolated deterministic research-auditor fixture.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyPartnerCompiler,
  ClaudeCodePartnerCompiler,
  GROUP_BLACKBOARD_CONTRACT,
  createCodemodeToolsApi,
  createPartnerCompiler,
  extractCleanSoulBody,
  hasRuntimeEpochDrifted,
  loadPartnerSourceBundle,
  mapNativeToolName,
  mapNativeToolsForHarness,
  materializeSkillsToDir,
  resolvePartnerRuntimeSnapshot,
  type ExternalSkillSource,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createTempSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-'));
  tempDirs.push(dir);
  return dir;
}

function createResearchAuditorFixture(parentDir = createTempSandbox()): string {
  const partnerDir = path.join(parentDir, 'research-auditor');
  const skillDir = path.join(partnerDir, 'skills', 'evidence-verification');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify(
      {
        id: 'research-auditor',
        name: 'Research Auditor',
        description: 'Evidence-driven code and architecture verifier with isolated skill and MCP grants.',
        modelTier: 'flash',
        defaultHarness: 'agy',
        defaultEffort: 'high',
        ultracode: false,
        mainAgent: true,
        subagent: true,
        inheritCustomizations: false,
        nativeTools: ['read_file', 'grep_search', 'find_by_name'],
        skillMode: 'allowlist',
        skills: ['evidence-verification'],
        mcpMode: 'allowlist',
        mcpServers: ['citation_index'],
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(partnerDir, 'SOUL.md'),
    [
      '# Research Auditor',
      '',
      'You are the Research Auditor, an adversarial, evidence-driven verifier of codebases, contracts, and architectural claims.',
      '',
      '## Epistemic Discipline',
      '1. Never assert that a file, symbol, config key, or behavior exists unless you observed it directly in tool output during the current session.',
      '2. Treat search hits as pointers only; read the enclosing definition and call sites before stating semantics or edge-case behavior.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(partnerDir, 'mcp.json'),
    JSON.stringify(
      {
        servers: {
          citation_index: { type: 'http', url: 'http://127.0.0.1:43110/mcp', warmup: true },
          unused_internal_admin: { type: 'stdio', command: 'node', args: ['-e', 'process.exit(1)'] },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: evidence-verification',
      'description: Deterministic verification protocol for auditing claims against primary source files, schemas, and citation indexes.',
      '---',
      '',
      '# Evidence Verification Rules',
      '1. Resolve every target claim to a concrete file path and symbol identifier before issuing a verdict.',
    ].join('\n'),
    'utf8',
  );
  return partnerDir;
}

function splitFrontmatterAndBody(markdown: string): { frontmatter: string; body: string } {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/);
  assert.ok(match, 'Compiled markdown must begin with YAML frontmatter followed by blank line and SOUL body');
  return { frontmatter: match[1], body: match[2] };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Folder-per-Partner compilers', () => {
  it('compiles partners/research-auditor for AGY with strict isolation and verbatim SOUL.md', async () => {
    const workspaceRoot = createTempSandbox();
    const partnerDir = createResearchAuditorFixture();
    const compiler = new AgyPartnerCompiler();
    const artifact = await compiler.compile({
      partnerDir,
      workspaceRoot,
    });

    assert.equal(artifact.partnerId, 'research-auditor');
    assert.equal(artifact.harness, 'agy');
    assert.equal(
      artifact.compiledFilePath,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'research-auditor.md'),
    );

    const compiledMd = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    const { frontmatter, body } = splitFrontmatterAndBody(compiledMd);
    assert.match(frontmatter, /^inheritCustomizations:\s*false$/m);
    assert.doesNotMatch(frontmatter, /inheritScopes/);
    const expectedSkillPath = path.join(artifact.compiledSkillsDir, 'evidence-verification').split(path.sep).join('/');
    assert.ok(frontmatter.includes(`skills:\n  - ${JSON.stringify(expectedSkillPath)}`), `Expected absolute skill path in frontmatter:\n${frontmatter}`);
    assert.match(frontmatter, /^mcpServers:\n\s+- name:\s*"?mbot-runtime"?$/m);
    assert.doesNotMatch(compiledMd, /unused_internal_admin/);

    const rawSoul = fs.readFileSync(path.join(partnerDir, 'SOUL.md'), 'utf8');
    assert.ok(body.startsWith(extractCleanSoulBody(rawSoul).trimEnd()));
    assert.ok(body.includes(GROUP_BLACKBOARD_CONTRACT));
    assert.match(body, /^evidence-verification: .+ \[sha256:[a-f0-9]{64}\]$/m);

    const mountedSkill = path.join(
      artifact.compiledSkillsDir,
      'evidence-verification',
      'SKILL.md',
    );
    assert.equal(fs.existsSync(mountedSkill), true);
    assert.equal(artifact.subagentSpec.enableMcpTools, true);
    assert.equal(artifact.subagentSpec.enableWriteTools, false);
    assert.equal(artifact.snapshot.resolvedMcpServers.length, 1);
    assert.equal(artifact.snapshot.resolvedMcpServers[0]?.name, 'citation_index');
  });

  it('preserves pre-existing .agents/agents.json entries when registering compiled partners', async () => {
    const workspaceRoot = createTempSandbox();
    const agentsJsonPath = path.join(workspaceRoot, '.agents', 'agents.json');
    fs.mkdirSync(path.dirname(agentsJsonPath), { recursive: true });
    fs.writeFileSync(
      agentsJsonPath,
      JSON.stringify(
        {
          entries: [{ path: './legacy-partners', exclude: ['deprecated-bot'] }],
          inherits: ['~/.agents/agents.json'],
        },
        null,
        2,
      ),
      'utf8',
    );

    const partnerDir = createResearchAuditorFixture();
    const compiler = createPartnerCompiler('agy');
    await compiler.compile({ partnerDir, workspaceRoot });
    await compiler.compile({ partnerDir, workspaceRoot });

    const registry = JSON.parse(fs.readFileSync(agentsJsonPath, 'utf8')) as {
      entries: Array<{ path: string; exclude?: string[] }>;
      inherits?: string[];
    };
    assert.deepEqual(registry.inherits, ['~/.agents/agents.json']);
    assert.equal(registry.entries.length, 2);
    assert.deepEqual(registry.entries[0], { path: './legacy-partners', exclude: ['deprecated-bot'] });
    assert.deepEqual(registry.entries[1], { path: '.bridge/compiled-partners' });
  });

  it('produces deterministic SHA-256 snapshots and detects SKILL.md or SOUL.md drift', async () => {
    const sandbox = createTempSandbox();
    const partnerCopy = createResearchAuditorFixture(sandbox);
    const workspaceRoot = path.join(sandbox, 'workspace');

    const compiler = new AgyPartnerCompiler();
    const first = await compiler.compile({ partnerDir: partnerCopy, workspaceRoot });
    const second = await compiler.compile({ partnerDir: partnerCopy, workspaceRoot });

    assert.equal(first.snapshot.runtimeEpochSha256, second.snapshot.runtimeEpochSha256);
    assert.equal(hasRuntimeEpochDrifted(first.snapshot, second.snapshot), false);

    const skillPath = path.join(partnerCopy, 'skills', 'evidence-verification', 'SKILL.md');
    fs.appendFileSync(skillPath, '\n- Drift probe amendment.\n', 'utf8');
    const afterSkillEdit = await resolvePartnerRuntimeSnapshot({
      bundle: await loadPartnerSourceBundle(partnerCopy),
      harness: 'agy',
    });
    assert.equal(hasRuntimeEpochDrifted(first.snapshot, afterSkillEdit), true);

    const soulPath = path.join(partnerCopy, 'SOUL.md');
    fs.appendFileSync(soulPath, '\n- Additional epistemic rule.\n', 'utf8');
    const afterSoulEdit = await resolvePartnerRuntimeSnapshot({
      bundle: await loadPartnerSourceBundle(partnerCopy),
      harness: 'agy',
    });
    assert.equal(hasRuntimeEpochDrifted(afterSkillEdit, afterSoulEdit), true);
  });

  it('compiles the exact same source bundle via ClaudeCodePartnerCompiler without source edits', async () => {
    const workspaceRoot = createTempSandbox();
    const partnerDir = createResearchAuditorFixture();
    const claudeCompiler = new ClaudeCodePartnerCompiler();
    const artifact = await claudeCompiler.compile({
      partnerDir,
      workspaceRoot,
    });

    assert.equal(artifact.harness, 'claude-code');
    assert.equal(
      artifact.compiledFilePath,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'claude-agents', 'research-auditor.md'),
    );

    const compiledMd = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    const { frontmatter, body } = splitFrontmatterAndBody(compiledMd);
    assert.match(frontmatter, /^model:\s*"sonnet"$/m);
    assert.match(frontmatter, /^mcpServers:\n\s+- "mbot-runtime"$/m);
    assert.match(frontmatter, /"Read"/);
    assert.match(frontmatter, /"Grep"/);
    assert.match(frontmatter, /"Glob"/);
    assert.match(frontmatter, /"Skill"/);
    assert.doesNotMatch(frontmatter, /"read_file"|"grep_search"|"find_by_name"/);

    const rawSoul = fs.readFileSync(path.join(partnerDir, 'SOUL.md'), 'utf8');
    assert.ok(body.startsWith(extractCleanSoulBody(rawSoul).trimEnd()));
    assert.ok(body.includes(GROUP_BLACKBOARD_CONTRACT));
    assert.match(body, /^evidence-verification: .+ \[sha256:[a-f0-9]{64}\]$/m);
    assert.equal(
      artifact.compiledPluginDir,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'claude-plugins', 'research-auditor'),
    );
    assert.equal(
      fs.existsSync(path.join(artifact.compiledPluginDir!, '.claude-plugin', 'plugin.json')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(artifact.compiledPluginDir!, 'skills', 'evidence-verification', 'SKILL.md')),
      true,
    );
    assert.equal(
      artifact.compiledSkillsDir,
      path.join(workspaceRoot, '.bridge', 'compiled-partners', 'skills', 'research-auditor'),
    );
    assert.equal(
      fs.existsSync(path.join(artifact.compiledSkillsDir, 'evidence-verification', 'SKILL.md')),
      true,
    );
  });

  it('maps native tools bidirectionally between agy and claude-code and grants Skill only on claude-code with skills', () => {
    assert.equal(mapNativeToolName('read_file', 'claude-code'), 'Read');
    assert.equal(mapNativeToolName('Read', 'agy'), 'read_file');
    assert.equal(mapNativeToolName('grep_search', 'claude-code'), 'Grep');
    assert.equal(mapNativeToolName('Grep', 'agy'), 'grep_search');
    assert.equal(mapNativeToolName('find_by_name', 'claude-code'), 'Glob');
    assert.equal(mapNativeToolName('Glob', 'agy'), 'find_by_name');
    assert.equal(mapNativeToolName('replace_file_content', 'claude-code'), 'Edit');
    assert.equal(mapNativeToolName('multi_replace_file_content', 'claude-code'), 'Edit');
    assert.equal(mapNativeToolName('Edit', 'agy'), 'edit_file');
    assert.equal(mapNativeToolName('write_to_file', 'claude-code'), 'Write');
    assert.equal(mapNativeToolName('Write', 'agy'), 'write_file');
    assert.equal(mapNativeToolName('run_command', 'claude-code'), 'Bash');
    assert.equal(mapNativeToolName('Bash', 'agy'), 'run_command');
    assert.equal(mapNativeToolName('search_web', 'claude-code'), 'WebSearch');
    assert.equal(mapNativeToolName('WebSearch', 'agy'), 'search_web');
    assert.equal(mapNativeToolName('fetch_url', 'claude-code'), 'WebFetch');
    assert.equal(mapNativeToolName('WebFetch', 'agy'), 'read_url_content');

    assert.deepEqual(
      mapNativeToolsForHarness(
        ['read_file', 'edit_file', 'replace_file_content', 'write_file', 'run_command', 'search_web'],
        'claude-code',
        { hasGrantedSkills: true },
      ),
      ['Read', 'Edit', 'Write', 'Bash', 'WebSearch', 'Skill'],
    );
    assert.deepEqual(
      mapNativeToolsForHarness(['Read', 'Edit', 'Write', 'Bash', 'WebSearch'], 'agy', { hasGrantedSkills: true }),
      ['read_file', 'edit_file', 'write_file', 'run_command', 'search_web'],
    );
    assert.deepEqual(
      mapNativeToolsForHarness(['read_file', 'Skill'], 'claude-code', { hasGrantedSkills: true }),
      ['Read', 'Skill'],
    );
  });

  it('registers external compiledRootDir in workspace or custom agents.json and omits compiledPluginDir when skills are empty', async () => {
    const sandbox = createTempSandbox();
    const workspaceRoot = path.join(sandbox, 'session-cwd');
    const externalCompiledRoot = path.join(sandbox, 'daemon-compiled');
    const customAgentsJsonPath = path.join(sandbox, 'custom', 'agents.json');

    const partnerDir = createResearchAuditorFixture(sandbox);
    const agyCompiler = new AgyPartnerCompiler();
    const wsArtifact = await agyCompiler.compile({
      partnerDir,
      workspaceRoot,
      compiledRootDir: externalCompiledRoot,
      registerAgentsJson: 'workspace',
    });
    assert.equal(wsArtifact.agentsRegistryPath, path.join(workspaceRoot, '.agents', 'agents.json'));
    const wsRegistry = JSON.parse(fs.readFileSync(wsArtifact.agentsRegistryPath!, 'utf8')) as {
      entries: Array<{ path: string }>;
    };
    assert.deepEqual(wsRegistry.entries, [{ path: externalCompiledRoot.split(path.sep).join('/') }]);

    const customArtifact = await agyCompiler.compile({
      partnerDir,
      workspaceRoot,
      compiledRootDir: externalCompiledRoot,
      registerAgentsJson: 'custom',
      customAgentsJsonPath,
    });
    assert.equal(customArtifact.agentsRegistryPath, customAgentsJsonPath);
    const customRegistry = JSON.parse(fs.readFileSync(customAgentsJsonPath, 'utf8')) as {
      entries: Array<{ path: string }>;
    };
    assert.deepEqual(customRegistry.entries, [{ path: externalCompiledRoot.split(path.sep).join('/') }]);

    const noSkillParent = createTempSandbox();
    const partnerNoSkills = createResearchAuditorFixture(noSkillParent);
    const manifestPath = path.join(partnerNoSkills, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.skills = [];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const claudeCompiler = new ClaudeCodePartnerCompiler();
    await claudeCompiler.compile({ partnerDir, workspaceRoot });
    const noSkillArtifact = await claudeCompiler.compile({ partnerDir: partnerNoSkills, workspaceRoot });
    assert.equal(noSkillArtifact.compiledPluginDir, undefined);
    assert.deepEqual(noSkillArtifact.snapshot.allowedNativeTools, ['Read', 'Grep', 'Glob']);
    assert.equal(
      fs.existsSync(path.join(workspaceRoot, '.bridge', 'compiled-partners', 'claude-plugins', 'research-auditor', '.claude-plugin', 'plugin.json')),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(noSkillArtifact.compiledSkillsDir, 'evidence-verification', 'SKILL.md')),
      false,
    );
  });

  it('keeps AGY frontmatter model strictly at ModelTier while storing harnessModels.agy in artifact.harnessModel', async () => {
    const sandbox = createTempSandbox();
    const partnerCopy = createResearchAuditorFixture(sandbox);
    const workspaceRoot = path.join(sandbox, 'workspace');

    const manifestPath = path.join(partnerCopy, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.modelTier = 'flash';
    manifest.harnessModels = { agy: 'gemini-4-carbon-high' };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const compiler = new AgyPartnerCompiler();
    const artifact = await compiler.compile({ partnerDir: partnerCopy, workspaceRoot });

    assert.equal(artifact.harnessModel, 'gemini-4-carbon-high');
    const compiledMd = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    const { frontmatter } = splitFrontmatterAndBody(compiledMd);
    assert.match(frontmatter, /^model:\s*"flash"$/m);
    assert.doesNotMatch(frontmatter, /gemini-4-carbon-high/);
  });

  it('projects AGY runtimeAgyDir to .agents/agents/<id>.md and returns addDirs', async () => {
    const sandbox = createTempSandbox();
    const partnerDir = createResearchAuditorFixture(sandbox);
    const workspaceRoot = path.join(sandbox, 'workspace');
    const runtimeAgyDir = path.join(workspaceRoot, '.mbot', 'runtime', 'agy');

    const compiler = new AgyPartnerCompiler();
    const artifact = await compiler.compile({
      partnerDir,
      workspaceRoot,
      runtimeAgyDir,
    });

    const partnerRuntimeDir = path.join(path.resolve(runtimeAgyDir), 'partners', 'research-auditor');
    assert.deepEqual(artifact.addDirs, [partnerRuntimeDir]);
    const projectedPath = path.join(partnerRuntimeDir, '.agents', 'agents', 'research-auditor.md');
    assert.equal(fs.existsSync(projectedPath), true);
    const projectedMd = fs.readFileSync(projectedPath, 'utf8');
    const compiledMd = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    const projectedParts = splitFrontmatterAndBody(projectedMd);
    const compiledParts = splitFrontmatterAndBody(compiledMd);
    assert.equal(projectedParts.body, compiledParts.body);
    const expectedRuntimeSkillPath = path.join(partnerRuntimeDir, '.agents', 'skills', 'evidence-verification').split(path.sep).join('/');
    assert.ok(projectedParts.frontmatter.includes(`skills:\n  - ${JSON.stringify(expectedRuntimeSkillPath)}`));
    const projectedSkillMd = path.join(partnerRuntimeDir, '.agents', 'skills', 'evidence-verification', 'SKILL.md');
    assert.equal(fs.existsSync(projectedSkillMd), true);
  });

  it('resolves externalSkills across AGY/Claude compilers, keeps skills: [] when empty, and serves tools.read_skill + extraSkills', async () => {
    const sandbox = createTempSandbox();
    const workspaceRoot = path.join(sandbox, 'workspace');
    const runtimeAgyDir = path.join(workspaceRoot, '.mbot', 'runtime', 'agy');
    const partnerDir = path.join(sandbox, 'partners', 'ext-partner');
    const extSkillDir = path.join(sandbox, 'external-skills', 'mbot-audit');
    const turnSkillDir = path.join(sandbox, 'external-skills', 'turn-only-skill');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.mkdirSync(extSkillDir, { recursive: true });
    fs.mkdirSync(path.join(turnSkillDir, 'refs'), { recursive: true });

    fs.writeFileSync(
      path.join(extSkillDir, 'SKILL.md'),
      '---\ndescription: External mbot audit skill\n---\nExternal body.',
      'utf8',
    );
    fs.writeFileSync(
      path.join(turnSkillDir, 'SKILL.md'),
      '---\ndescription: Per-turn skill\n---\nTurn body.',
      'utf8',
    );
    fs.writeFileSync(path.join(turnSkillDir, 'refs', 'note.txt'), 'TURN_REF_OK', 'utf8');
    fs.writeFileSync(
      path.join(partnerDir, 'manifest.json'),
      JSON.stringify(
        {
          id: 'ext-partner',
          name: 'External Partner',
          description: 'Uses external skill',
          modelTier: 'flash',
          nativeTools: ['read_file'],
          skills: ['mbot-audit'],
          mcpServers: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Ext Partner\nAudit carefully.', 'utf8');

    const externalSkills: ExternalSkillSource[] = [
      {
        id: 'mbot-audit',
        source: 'mbot',
        sourceDir: extSkillDir,
        skillMdPath: path.join(extSkillDir, 'SKILL.md'),
      },
    ];

    const agyArtifact = await new AgyPartnerCompiler().compile({
      partnerDir,
      workspaceRoot,
      runtimeAgyDir,
      externalSkills,
    });
    const agyMd = fs.readFileSync(agyArtifact.compiledFilePath, 'utf8');
    const { frontmatter } = splitFrontmatterAndBody(agyMd);
    assert.match(frontmatter, /^inheritCustomizations:\s*false$/m);
    const expectedExtSkillPath = path.join(agyArtifact.compiledSkillsDir, 'mbot-audit').split(path.sep).join('/');
    assert.ok(frontmatter.includes(`skills:\n  - ${JSON.stringify(expectedExtSkillPath)}`));
    const runtimePartnerMd = fs.readFileSync(path.join(runtimeAgyDir, 'partners', 'ext-partner', '.agents', 'agents', 'ext-partner.md'), 'utf8');
    const expectedRuntimeExtSkillPath = path.join(path.resolve(runtimeAgyDir), 'partners', 'ext-partner', '.agents', 'skills', 'mbot-audit').split(path.sep).join('/');
    assert.ok(runtimePartnerMd.includes(`skills:\n  - ${JSON.stringify(expectedRuntimeExtSkillPath)}`));
    assert.equal(
      fs.existsSync(path.join(runtimeAgyDir, 'partners', 'ext-partner', '.agents', 'skills', 'mbot-audit', 'SKILL.md')),
      true,
    );

    const claudeArtifact = await new ClaudeCodePartnerCompiler().compile({
      partnerDir,
      workspaceRoot,
      externalSkills,
    });
    assert.ok(claudeArtifact.compiledPluginDir);
    const pluginJson = JSON.parse(
      fs.readFileSync(path.join(claudeArtifact.compiledPluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    ) as { name: string; version: string };
    assert.equal(pluginJson.name, 'ext-partner');
    assert.equal(pluginJson.version, '1.0.0');
    assert.equal(
      fs.existsSync(path.join(claudeArtifact.compiledPluginDir, 'skills', 'mbot-audit', 'SKILL.md')),
      true,
    );

    let turnSkills: ExternalSkillSource[] = [];
    const tools = createCodemodeToolsApi({
      partnerId: 'ext-partner',
      conversationId: 'conv-ext',
      workspaceRoot,
      snapshot: agyArtifact.snapshot,
      extraSkills: () => turnSkills,
    });
    assert.equal((await tools.list_skills()).skills.map((s) => s.id).join(','), 'mbot-audit');
    assert.match((await tools.read_skill({ id: 'mbot-audit' })).content, /External body/);
    assert.match((await tools.load_skill({ id: 'mbot-audit' })).content, /External body/);
    await assert.rejects(() => tools.read_skill({ id: 'turn-only-skill' }), /not granted/);

    turnSkills = [
      {
        id: 'turn-only-skill',
        description: 'Per-turn skill',
        source: 'workspace',
        sourceDir: turnSkillDir,
        skillMdPath: path.join(turnSkillDir, 'SKILL.md'),
      },
    ];
    assert.deepEqual(
      (await tools.list_skills()).skills.map((s) => s.id),
      ['mbot-audit', 'turn-only-skill'],
    );
    assert.equal(
      (await tools.read_skill({ id: 'turn-only-skill', resourcePath: 'refs/note.txt' })).content,
      'TURN_REF_OK',
    );
    await assert.rejects(
      () => materializeSkillsToDir(path.join(sandbox, 'bad'), [{ id: '../escape', sourceDir: extSkillDir }]),
      /Invalid skill identifier/,
    );

    // Zero-skill partner keeps skills: [] in AGY frontmatter
    fs.writeFileSync(
      path.join(partnerDir, 'manifest.json'),
      JSON.stringify(
        {
          id: 'ext-partner',
          name: 'External Partner',
          description: 'No skills',
          modelTier: 'flash',
          nativeTools: ['read_file'],
          skills: [],
          mcpServers: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    const emptyAgy = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot });
    const emptyFm = splitFrontmatterAndBody(fs.readFileSync(emptyAgy.compiledFilePath, 'utf8')).frontmatter;
    assert.match(emptyFm, /^skills:\s*\[\]$/m);
  });

  it('projects Claude prompts/<id>.md and rosters/<id>.json for unrestricted and delegatesTo allowlists', async () => {
    const sandbox = createTempSandbox();
    const workspaceRoot = path.join(sandbox, 'workspace');
    const runtimeClaudeDir = path.join(workspaceRoot, '.mbot', 'runtime', 'claude');

    const createPeer = async (
      id: string,
      overrides: Record<string, unknown>,
      soul: string,
    ) => {
      const dir = path.join(sandbox, 'partners', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify(
          {
            id,
            name: id,
            description: `${id} desc`,
            modelTier: 'flash',
            nativeTools: ['read_file', 'edit_file', 'run_command'],
            skills: [],
            mcpServers: [],
            ...overrides,
          },
          null,
          2,
        ),
        'utf8',
      );
      fs.writeFileSync(path.join(dir, 'SOUL.md'), soul, 'utf8');
      fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: {} }), 'utf8');
      return loadPartnerSourceBundle(dir);
    };

    const leadUnrestricted = await createPeer('lead-open', {}, '# Lead Open\nCoordinate.');
    const leadRestricted = await createPeer(
      'lead-allowlist',
      { delegatesTo: ['worker-hidden', 'lead-allowlist'] },
      '# Lead Allowlist\nDelegate.',
    );
    const workerExec = await createPeer(
      'worker-exec',
      { modelTier: 'pro', harnessModels: { 'claude-code': 'claude-opus-4-1' } },
      '# Worker Exec\nExecute.',
    );
    const workerHidden = await createPeer(
      'worker-hidden',
      { subagent: false, defaultModel: 'claude-haiku-4-5' },
      '# Worker Hidden\nHidden.',
    );
    const peers = [leadUnrestricted, leadRestricted, workerExec, workerHidden];

    const claudeCompiler = new ClaudeCodePartnerCompiler();
    const openArtifact = await claudeCompiler.compile({
      partnerDir: leadUnrestricted.partnerDir,
      workspaceRoot,
      runtimeClaudeDir,
      peerPartnerBundles: peers,
    });

    assert.equal(openArtifact.systemPromptFile, path.join(runtimeClaudeDir, 'prompts', 'lead-open.md'));
    assert.equal(fs.readFileSync(openArtifact.systemPromptFile!, 'utf8'), openArtifact.subagentSpec.systemPrompt);
    assert.equal(openArtifact.agentsRosterFile, path.join(runtimeClaudeDir, 'rosters', 'lead-open.json'));

    const openRoster = JSON.parse(fs.readFileSync(openArtifact.agentsRosterFile!, 'utf8')) as Record<
      string,
      { description: string; prompt: string; tools: string[]; model: string; mcpServers: string[] }
    >;
    assert.deepEqual(Object.keys(openRoster).sort(), ['lead-allowlist', 'worker-exec']);
    assert.deepEqual(openRoster['worker-exec']?.tools, ['Read', 'Edit', 'Bash']);
    assert.equal(openRoster['worker-exec']?.model, 'claude-opus-4-1');
    assert.deepEqual(openRoster['worker-exec']?.mcpServers, ['mbot-runtime']);
    assert.ok(openRoster['worker-exec']?.prompt.includes('# Worker Exec'));
    assert.equal(openRoster['worker-hidden'], undefined);

    const allowArtifact = await claudeCompiler.compile({
      partnerDir: leadRestricted.partnerDir,
      workspaceRoot,
      runtimeClaudeDir,
      peerPartnerBundles: peers,
    });
    const allowRoster = JSON.parse(fs.readFileSync(allowArtifact.agentsRosterFile!, 'utf8')) as Record<
      string,
      { model: string }
    >;
    assert.deepEqual(Object.keys(allowRoster), ['worker-hidden']);
    assert.equal(allowRoster['worker-hidden']?.model, 'claude-haiku-4-5');

    // Re-compiling without peers removes any stale roster file and omits agentsRosterFile.
    const noPeersArtifact = await claudeCompiler.compile({
      partnerDir: leadRestricted.partnerDir,
      workspaceRoot,
      runtimeClaudeDir,
      peerPartnerBundles: [],
    });
    assert.equal(noPeersArtifact.agentsRosterFile, undefined);
    assert.equal(fs.existsSync(allowArtifact.agentsRosterFile!), false);
  });
});
