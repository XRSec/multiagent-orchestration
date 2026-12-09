/**
 * Purpose: Unit tests for per-platform passiveModels schema validation and AGY/Claude Code compiler resolution.
 * Context: Verifies passive model fallback chains across PartnerManifestSchema, AgyPartnerCompiler, and ClaudeCodePartnerCompiler.
 * Exports/Usage: Executed via `node --test tests/passive-models.test.ts` (`npm --prefix packages/agent-bridge run verify`).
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
  filterAgyToolsForModel,
  inferAgyModelTierFromModelId,
  isAgyPlanExecuteModel,
  loadPartnerSourceBundle,
  PassiveModelsConfigSchema,
  syncAgyAgentFilesModelTier,
  type PassiveModelsConfig,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-passive-'));
  tempDirs.push(dir);
  return dir;
}

function writePartnerBundle(
  rootDir: string,
  manifest: Record<string, unknown>,
  soul = '# Partner\nReady.\n',
): string {
  const partnerDir = path.join(rootDir, String(manifest.id));
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soul, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }), 'utf8');
  return partnerDir;
}

function readFrontmatterModel(markdown: string): string | undefined {
  const fm = markdown.match(/^---\n([\s\S]*?)\n---/);
  assert.ok(fm, 'Expected YAML frontmatter');
  const match = fm[1].match(/^model:\s*(.+)$/m);
  return match ? (JSON.parse(match[1].trim()) as string) : undefined;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PassiveModelsConfigSchema validation', () => {
  it('enforces ModelTier for agy and non-empty string or null for claude-code', () => {
    const valid = PassiveModelsConfigSchema.parse({ agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
    assert.deepEqual(valid, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
    assert.deepEqual(PassiveModelsConfigSchema.parse({ agy: null, 'claude-code': null }), {
      agy: null,
      'claude-code': null,
    });
    assert.throws(() => PassiveModelsConfigSchema.parse({ agy: 'claude-sonnet-4-6' }));
    assert.throws(() => PassiveModelsConfigSchema.parse({ 'claude-code': '   ' }));
  });
});

describe('AgyPartnerCompiler passiveModels resolution', () => {
  it('resolves partner.passiveModels.agy -> defaultPassiveModels.agy -> modelTier -> inherit', async () => {
    const sandbox = createSandbox();
    const partnersDir = path.join(sandbox, 'partners');
    const compiler = new AgyPartnerCompiler();

    const explicitDir = writePartnerBundle(partnersDir, {
      id: 'explicit-agy',
      name: 'Explicit AGY',
      description: 'Has passiveModels.agy',
      modelTier: 'pro',
      passiveModels: { agy: 'flash_lite', 'claude-code': 'haiku' },
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    const inheritDir = writePartnerBundle(partnersDir, {
      id: 'inherit-agy',
      name: 'Inherit AGY',
      description: 'Falls back to defaultPassiveModels or modelTier',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });

    const defaults: PassiveModelsConfig = { agy: 'pro', 'claude-code': 'sonnet' };
    const explicitArt = await compiler.compile({
      partnerDir: explicitDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: defaults,
    });
    assert.equal(readFrontmatterModel(fs.readFileSync(explicitArt.compiledFilePath, 'utf8')), 'flash_lite');
    assert.equal(explicitArt.subagentSpec.model, 'flash_lite');

    const defaultArt = await compiler.compile({
      partnerDir: inheritDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: defaults,
    });
    assert.equal(readFrontmatterModel(fs.readFileSync(defaultArt.compiledFilePath, 'utf8')), 'pro');
    assert.equal(defaultArt.subagentSpec.model, 'pro');

    const tierFallbackArt = await compiler.compile({
      partnerDir: inheritDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: null,
    });
    assert.equal(readFrontmatterModel(fs.readFileSync(tierFallbackArt.compiledFilePath, 'utf8')), 'flash');
    assert.equal(tierFallbackArt.subagentSpec.model, 'flash');
  });
});

describe('ClaudeCodePartnerCompiler passiveModels roster resolution', () => {
  it('resolves peer passiveModels["claude-code"] -> defaultPassiveModels -> defaultModel -> harnessModels -> modelTier', async () => {
    const sandbox = createSandbox();
    const partnersDir = path.join(sandbox, 'partners');
    const compiler = new ClaudeCodePartnerCompiler();

    const leadDir = writePartnerBundle(partnersDir, {
      id: 'lead-bot',
      name: 'Lead',
      description: 'Lead orchestrator',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    const peerExplicitDir = writePartnerBundle(partnersDir, {
      id: 'peer-explicit',
      name: 'Peer Explicit',
      description: 'Explicit claude passive model',
      modelTier: 'pro',
      defaultModel: 'opus',
      passiveModels: { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' },
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    const peerDefaultDir = writePartnerBundle(partnersDir, {
      id: 'peer-default',
      name: 'Peer Default',
      description: 'Uses defaultPassiveModels',
      modelTier: 'flash_lite',
      defaultModel: 'opus',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    const peerTierDir = writePartnerBundle(partnersDir, {
      id: 'peer-tier',
      name: 'Peer Tier',
      description: 'Uses harnessModels or modelTier when no passive default is set',
      modelTier: 'pro',
      harnessModels: { 'claude-code': 'claude-sonnet-4-6' },
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });

    const peers = await Promise.all([
      loadPartnerSourceBundle(peerExplicitDir),
      loadPartnerSourceBundle(peerDefaultDir),
      loadPartnerSourceBundle(peerTierDir),
    ]);

    const withDefaults = await compiler.compile({
      partnerDir: leadDir,
      workspaceRoot: sandbox,
      peerPartnerBundles: peers,
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'sonnet' },
    });
    assert.ok(withDefaults.agentsRosterFile);
    const rosterWithDefaults = JSON.parse(fs.readFileSync(withDefaults.agentsRosterFile, 'utf8')) as Record<
      string,
      { model: string }
    >;
    assert.equal(rosterWithDefaults['peer-explicit']?.model, 'claude-haiku-4-5');
    assert.equal(rosterWithDefaults['peer-default']?.model, 'sonnet');
    assert.equal(rosterWithDefaults['peer-tier']?.model, 'sonnet');

    const withoutDefaults = await compiler.compile({
      partnerDir: leadDir,
      workspaceRoot: sandbox,
      peerPartnerBundles: peers,
      defaultPassiveModels: null,
    });
    assert.ok(withoutDefaults.agentsRosterFile);
    const rosterWithoutDefaults = JSON.parse(fs.readFileSync(withoutDefaults.agentsRosterFile, 'utf8')) as Record<
      string,
      { model: string }
    >;
    assert.equal(rosterWithoutDefaults['peer-explicit']?.model, 'claude-haiku-4-5');
    assert.equal(rosterWithoutDefaults['peer-default']?.model, 'opus');
    assert.equal(rosterWithoutDefaults['peer-tier']?.model, 'claude-sonnet-4-6');
  });
});

describe('inferAgyModelTierFromModelId and automatic defaultModel tier inference', () => {
  it('maps concrete model identifiers to AGY ModelTier and returns null for empty or route: inputs', () => {
    assert.equal(inferAgyModelTierFromModelId('auto/gemini-4-hydrogen'), 'flash');
    assert.equal(inferAgyModelTierFromModelId('Gemini 4 Hydrogen'), 'flash');
    assert.equal(inferAgyModelTierFromModelId('auto/gemini-4-carbon'), 'pro');
    assert.equal(inferAgyModelTierFromModelId('auto/gemini-3.5-flash-lite'), 'flash_lite');
    assert.equal(inferAgyModelTierFromModelId('GEMINI-3.5-FLASH_LITE'), 'flash_lite');
    assert.equal(inferAgyModelTierFromModelId('claude-haiku-4-5'), 'flash_lite');
    assert.equal(inferAgyModelTierFromModelId('gpt-4o-mini'), 'flash_lite');
    assert.equal(inferAgyModelTierFromModelId('claude-sonnet-4-6'), 'flash');
    assert.equal(inferAgyModelTierFromModelId('gemini-3-neon'), 'flash');
    assert.equal(inferAgyModelTierFromModelId('claude-opus-4-6'), 'pro');
    assert.equal(inferAgyModelTierFromModelId('gemini-2.5-pro'), 'pro');
    assert.equal(inferAgyModelTierFromModelId('inherit'), 'inherit');
    assert.equal(inferAgyModelTierFromModelId('route:partner-model'), null);
    assert.equal(inferAgyModelTierFromModelId('route:gemini-4-hydrogen'), null);
    assert.equal(inferAgyModelTierFromModelId(''), null);
    assert.equal(inferAgyModelTierFromModelId('   '), null);
    assert.equal(inferAgyModelTierFromModelId(null), null);
    assert.equal(inferAgyModelTierFromModelId(undefined), null);
    assert.equal(inferAgyModelTierFromModelId('custom-model-v1'), null);
  });

  it('infers AGY frontmatter tier from manifest.defaultModel when modelTier is inherit and passiveModels.agy is unset', async () => {
    const sandbox = createSandbox();
    const partnersDir = path.join(sandbox, 'partners');
    const compiler = new AgyPartnerCompiler();

    const inferredDir = writePartnerBundle(partnersDir, {
      id: 'inferred-hydrogen',
      name: 'Inferred Hydrogen',
      description: 'Infers flash from Gemini 4 Hydrogen',
      modelTier: 'inherit',
      defaultModel: 'auto/gemini-4-hydrogen',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    const explicitTierDir = writePartnerBundle(partnersDir, {
      id: 'explicit-model-tier',
      name: 'Explicit Tier',
      description: 'Explicit modelTier wins over defaultModel',
      modelTier: 'pro',
      defaultModel: 'auto/gemini-4-hydrogen',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });

    const artUnset = await compiler.compile({ partnerDir: inferredDir, workspaceRoot: sandbox, defaultPassiveModels: null });
    assert.equal(readFrontmatterModel(fs.readFileSync(artUnset.compiledFilePath, 'utf8')), 'flash');
    assert.equal(artUnset.subagentSpec.model, 'flash');

    const firstSync = await syncAgyAgentFilesModelTier([artUnset.compiledFilePath], 'pro');
    assert.deepEqual(firstSync, { changed: true, previousTier: 'flash' });
    assert.equal(readFrontmatterModel(fs.readFileSync(artUnset.compiledFilePath, 'utf8')), 'pro');

    const secondSync = await syncAgyAgentFilesModelTier([artUnset.compiledFilePath], 'pro');
    assert.deepEqual(secondSync, { changed: false, previousTier: 'pro' });

    const artSettingsDefault = await compiler.compile({
      partnerDir: inferredDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
    });
    assert.equal(readFrontmatterModel(fs.readFileSync(artSettingsDefault.compiledFilePath, 'utf8')), 'flash');

    const artExplicitGlobal = await compiler.compile({
      partnerDir: inferredDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: { agy: 'pro', 'claude-code': 'sonnet' },
    });
    assert.equal(readFrontmatterModel(fs.readFileSync(artExplicitGlobal.compiledFilePath, 'utf8')), 'pro');

    const artExplicitTier = await compiler.compile({ partnerDir: explicitTierDir, workspaceRoot: sandbox, defaultPassiveModels: null });
    assert.equal(readFrontmatterModel(fs.readFileSync(artExplicitTier.compiledFilePath, 'utf8')), 'pro');
  });

  it('strips enter_plan_mode/exit_plan_mode for direct AGY models and preserves or restores them for orchestrator models', async () => {
    assert.equal(isAgyPlanExecuteModel('gemini-pro-orchestrator'), true);
    assert.equal(isAgyPlanExecuteModel('gemini-pro-orchestrator-neon'), true);
    assert.equal(isAgyPlanExecuteModel(undefined), true);
    assert.equal(isAgyPlanExecuteModel('gemini-4-neon'), false);
    assert.equal(isAgyPlanExecuteModel('gemini-4-hydrogen'), false);

    const fullTools = ['ask_question', 'enter_plan_mode', 'exit_plan_mode', 'invoke_subagent', 'read_file'];
    assert.deepEqual(filterAgyToolsForModel(fullTools, 'gemini-4-neon'), ['ask_question', 'invoke_subagent', 'read_file']);
    assert.deepEqual(filterAgyToolsForModel(fullTools, 'gemini-pro-orchestrator'), fullTools);

    const sandbox = createSandbox();
    const partnersDir = path.join(sandbox, 'partners');
    const compiler = new AgyPartnerCompiler();
    const directDir = writePartnerBundle(partnersDir, {
      id: 'lead-direct',
      name: 'Lead Direct',
      description: 'Direct Neon orchestrator',
      modelTier: 'inherit',
      defaultHarness: 'agy',
      defaultModel: 'gemini-4-neon',
      nativeTools: fullTools,
      skills: [],
      mcpServers: [],
    });
    const art = await compiler.compile({ partnerDir: directDir, workspaceRoot: sandbox, defaultPassiveModels: null });
    const compiledMd = fs.readFileSync(art.compiledFilePath, 'utf8');
    assert.doesNotMatch(compiledMd, /enter_plan_mode|exit_plan_mode/);
    assert.match(compiledMd, /invoke_subagent/);
    assert.deepEqual(art.snapshot.allowedNativeTools, fullTools);

    // Switching runtime model back to Orchestrator restores plan tools on disk
    const toOrch = await syncAgyAgentFilesModelTier([art.compiledFilePath], 'pro', {
      allowedTools: art.snapshot.allowedNativeTools,
      modelId: 'gemini-pro-orchestrator',
    });
    assert.equal(toOrch.changed, true);
    assert.match(fs.readFileSync(art.compiledFilePath, 'utf8'), /enter_plan_mode/);
    assert.match(fs.readFileSync(art.compiledFilePath, 'utf8'), /exit_plan_mode/);

    // Switching back to a direct model strips plan tools again
    const toDirect = await syncAgyAgentFilesModelTier([art.compiledFilePath], 'flash', {
      allowedTools: art.snapshot.allowedNativeTools,
      modelId: 'gemini-4-hydrogen',
    });
    assert.equal(toDirect.changed, true);
    assert.doesNotMatch(fs.readFileSync(art.compiledFilePath, 'utf8'), /enter_plan_mode|exit_plan_mode/);
  });
});
