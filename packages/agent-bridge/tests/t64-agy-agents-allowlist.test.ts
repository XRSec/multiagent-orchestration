/**
 * Purpose: Track T64 verification suite for AGY static subagent `agents:` frontmatter allowlist compilation and binding.
 * Context: Verifies `delegatesTo -> agents:` compilation, self-delegation/dedup guards, `<harness_subagent_binding harness="agy">`, and `lead-orchestrator` manifest parity.
 * Exports/Usage: Run via `node --test packages/agent-bridge/tests/t64-agy-agents-allowlist.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgyPartnerCompiler,
  buildHarnessSubagentBindingBlock,
  compileByteZeroSystemPrompt,
  PartnerManifestSchema,
  resolveAgyDelegatedAgents,
  type PartnerManifest,
} from '../src/index.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUNDLED_LEAD_DIR = path.join(
  REPO_ROOT,
  'packages',
  'daemon-server',
  'bundled-partners',
  'lead-orchestrator',
);

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t64-'));
  tempDirs.push(dir);
  return dir;
}

function writePartnerBundle(
  sandbox: string,
  manifest: Record<string, unknown>,
  soul = '# Partner\nCoordinate tasks.\n',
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

describe('Track T64: AGY static subagent agents: allowlist compilation', () => {
  it('resolves delegatesTo by trimming, deduplicating, and excluding self manifest.id', () => {
    const manifest: PartnerManifest = PartnerManifestSchema.parse({
      id: 'lead-orchestrator',
      name: 'Lead',
      description: 'Orchestrates static workers',
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      mcpServers: [],
      delegatesTo: [' lead-code ', 'lead-orchestrator', 'lead-code', '   ', 'worker-b'],
    });
    assert.deepEqual(resolveAgyDelegatedAgents(manifest), ['lead-code', 'worker-b']);

    const selfOnly: PartnerManifest = PartnerManifestSchema.parse({
      id: 'solo',
      name: 'Solo',
      description: 'Self only',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      delegatesTo: ['solo', '  '],
    });
    assert.deepEqual(resolveAgyDelegatedAgents(selfOnly), []);
  });

  it('emits agents: right after tools: while enforcing inheritCustomizations: false, and omits agents: when unset or empty', async () => {
    const sandbox = createSandbox();
    const compiler = new AgyPartnerCompiler();

    const parentDir = writePartnerBundle(sandbox, {
      id: 'lead-alpha',
      name: 'Lead Alpha',
      description: 'Delegates to static workers',
      modelTier: 'inherit',
      defaultHarness: 'agy',
      defaultModel: 'gemini-4-neon',
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      delegatesTo: [' lead-code ', 'lead-alpha', 'lead-code', 'helper-worker'],
      mcpServers: [],
    });

    const parentArt = await compiler.compile({
      partnerDir: parentDir,
      workspaceRoot: sandbox,
      compiledRootDir: path.join(sandbox, '.bridge', 'compiled'),
      runtimeAgyDir: path.join(sandbox, '.mbot', 'runtime', 'agy'),
      registerAgentsJson: 'none',
    });
    const parentMd = fs.readFileSync(parentArt.compiledFilePath, 'utf8');
    const projectedMd = fs.readFileSync(
      path.join(sandbox, '.mbot', 'runtime', 'agy', 'partners', 'lead-alpha', '.agents', 'agents', 'lead-alpha.md'),
      'utf8',
    );
    assert.equal(projectedMd, parentMd);
    assert.match(parentMd, /^inheritCustomizations:\s*false$/m);
    assert.match(
      parentMd,
      /tools:\n  - "read_file"\n  - "invoke_subagent"\nagents:\n  - "lead-code"\n  - "helper-worker"\nskills: \[\]/,
    );
    assert.doesNotMatch(parentMd, /agents:[\s\S]*?"lead-alpha"/);

    const noDelegatesDir = writePartnerBundle(sandbox, {
      id: 'plain-agent',
      name: 'Plain Agent',
      description: 'No delegates',
      modelTier: 'flash',
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      mcpServers: [],
    });
    const noDelegatesArt = await compiler.compile({
      partnerDir: noDelegatesDir,
      workspaceRoot: sandbox,
      compiledRootDir: path.join(sandbox, '.bridge', 'compiled'),
      registerAgentsJson: 'none',
    });
    const noDelegatesMd = fs.readFileSync(noDelegatesArt.compiledFilePath, 'utf8');
    assert.match(noDelegatesMd, /^inheritCustomizations:\s*false$/m);
    assert.doesNotMatch(noDelegatesMd, /^agents:/m);

    const selfOnlyDir = writePartnerBundle(sandbox, {
      id: 'self-only',
      name: 'Self Only',
      description: 'Only lists itself',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      delegatesTo: ['self-only'],
      mcpServers: [],
    });
    const selfOnlyArt = await compiler.compile({
      partnerDir: selfOnlyDir,
      workspaceRoot: sandbox,
      compiledRootDir: path.join(sandbox, '.bridge', 'compiled'),
      registerAgentsJson: 'none',
    });
    const selfOnlyMd = fs.readFileSync(selfOnlyArt.compiledFilePath, 'utf8');
    assert.doesNotMatch(selfOnlyMd, /^agents:/m);
  });

  it('emits static invoke_subagent allowlist directive on agy when delegatesTo is non-empty and preserves legacy fallback when unset', async () => {
    const staticPrompt = await compileByteZeroSystemPrompt({
      soulMarkdown: '# Lead\nDelegate work.\n',
      resolvedSkills: [],
      harness: 'agy',
      allowedNativeTools: ['read_file', 'invoke_subagent'],
      delegatesTo: ['lead-code'],
    });
    assert.match(staticPrompt, /<harness_subagent_binding harness="agy">/);
    assert.match(staticPrompt, /invoke_subagent\(\{ TypeName: "<id>", Model: "flash" \}\)/);
    assert.match(staticPrompt, /"lead-code"/);
    assert.match(staticPrompt, /Do not call `define_subagent` when an allowlisted static subagent matches\./);
    assert.doesNotMatch(staticPrompt, /exclusively via native `define_subagent` \+ `invoke_subagent`/);

    const legacyPrompt = await compileByteZeroSystemPrompt({
      soulMarkdown: '# Legacy\nDelegate work.\n',
      resolvedSkills: [],
      harness: 'agy',
      allowedNativeTools: ['read_file', 'invoke_subagent'],
    });
    assert.match(legacyPrompt, /<harness_subagent_binding harness="agy">/);
    assert.match(legacyPrompt, /exclusively via native `define_subagent` \+ `invoke_subagent`/);

    const claudeBlock = buildHarnessSubagentBindingBlock('claude-code', ['lead-code']);
    assert.match(claudeBlock, /<harness_subagent_binding harness="claude-code">/);
    assert.match(claudeBlock, /native `Agent`/);
  });

  it('verifies bundled lead-orchestrator manifest declares delegatesTo: ["lead-code"] and compiles with agents: allowlist', async () => {
    const manifestRaw = fs.readFileSync(path.join(BUNDLED_LEAD_DIR, 'manifest.json'), 'utf8');
    const manifest = PartnerManifestSchema.parse(JSON.parse(manifestRaw));
    assert.deepEqual(manifest.delegatesTo, ['lead-code']);

    const sandbox = createSandbox();
    const runtimeAgyDir = path.join(sandbox, '.mbot', 'runtime', 'agy');
    const compiler = new AgyPartnerCompiler();
    const artifact = await compiler.compile({
      partnerDir: BUNDLED_LEAD_DIR,
      workspaceRoot: sandbox,
      compiledRootDir: path.join(sandbox, '.bridge', 'compiled'),
      runtimeAgyDir,
      registerAgentsJson: 'none',
    });

    const compiledMd = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    assert.match(compiledMd, /^inheritCustomizations:\s*false$/m);
    assert.match(compiledMd, /^agents:\n  - "lead-code"$/m);
    assert.match(compiledMd, /<harness_subagent_binding harness="agy">/);
    assert.match(compiledMd, /"lead-code"/);
    assert.doesNotMatch(compiledMd, /exclusively via native `define_subagent` \+ `invoke_subagent`/);

    const projectedMd = fs.readFileSync(
      path.join(runtimeAgyDir, 'partners', 'lead-orchestrator', '.agents', 'agents', 'lead-orchestrator.md'),
      'utf8',
    );
    assert.equal(projectedMd, compiledMd);
  });
});
