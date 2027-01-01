/**
 * Purpose: Unit tests for Track T3 cross-harness model resolution, lo-* subagent cost discipline, and dispatch binding.
 * Context: Verifies AGY/Claude compilers decouple model slugs, default lightweight subagents to inherit, and inject <harness_subagent_binding>.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/compiler-t3-decoupling.test.ts`.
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
  PartnerManifestSchema,
  inferAgyModelTierFromModelId,
  isModelValidForHarness,
  loadPartnerSourceBundle,
  mapNativeToolName,
  mapNativeToolsForHarness,
  resolvePartnerHarnessModel,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-t3-'));
  tempDirs.push(dir);
  return dir;
}

function writePartnerBundle(
  rootDir: string,
  manifest: Record<string, unknown>,
  soul = '# Partner\nUse native subagent dispatch.\n',
): string {
  const partnerDir = path.join(rootDir, String(manifest.id));
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soul, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }), 'utf8');
  return partnerDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T3 cross-harness model resolver and compiler isolation', () => {
  it('validates AGY vs Claude Code model slugs and resolves harnessModels priority', () => {
    assert.equal(isModelValidForHarness('gemini-pro-orchestrator', 'agy'), true);
    assert.equal(isModelValidForHarness('gemini-pro-orchestrator', 'claude-code'), false);
    assert.equal(isModelValidForHarness('gemini-4-carbon', 'claude-code'), false);
    assert.equal(isModelValidForHarness('auto/gemini-4-hydrogen[1m]', 'claude-code'), true);
    assert.equal(isModelValidForHarness('auto/gemini-4-hydrogen[1m]', 'agy'), false);
    assert.equal(isModelValidForHarness('agy/claude-opus-5-5', 'agy'), false);
    assert.equal(isModelValidForHarness('claude-sonnet-4-6[1m]', 'agy'), false);

    const manifest = PartnerManifestSchema.parse({
      id: 'lead-orchestrator',
      name: 'Lead Orchestrator',
      description: 'Cross-harness lead',
      modelTier: 'pro',
      defaultHarness: 'agy',
      defaultModel: 'gemini-pro-orchestrator',
      harnessModels: { agy: 'gemini-pro-orchestrator', 'claude-code': 'opus' },
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      mcpServers: [],
      mainAgent: true,
      subagent: true,
    });
    assert.equal(resolvePartnerHarnessModel(manifest, 'agy'), 'gemini-pro-orchestrator');
    assert.equal(resolvePartnerHarnessModel(manifest, 'claude-code'), 'opus');
    assert.equal(
      resolvePartnerHarnessModel({ ...manifest, harnessModels: undefined }, 'claude-code'),
      undefined,
    );
    assert.equal(inferAgyModelTierFromModelId('fable'), 'flash');
  });

  it('compiles lead-orchestrator for Claude Code without leaking gemini-pro-orchestrator and injects dispatch binding', async () => {
    const sandbox = createSandbox();
    const partnerDir = writePartnerBundle(sandbox, {
      id: 'lead-orchestrator',
      name: 'Lead Orchestrator',
      description: 'Coordinates subagents',
      modelTier: 'pro',
      defaultHarness: 'agy',
      defaultModel: 'gemini-pro-orchestrator',
      nativeTools: ['read_file', 'invoke_subagent', 'send_message', 'manage_subagents'],
      skills: [],
      mcpServers: [],
    });

    const claudeCompiler = new ClaudeCodePartnerCompiler();
    const ccArt = await claudeCompiler.compile({
      partnerDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
    });
    const ccMd = fs.readFileSync(ccArt.compiledFilePath, 'utf8');
    assert.match(ccMd, /^model:\s*"opus"$/m);
    assert.doesNotMatch(ccMd, /gemini-pro-orchestrator/);
    assert.equal(ccArt.harnessModel, undefined);
    assert.match(ccMd, /<harness_subagent_binding harness="claude-code">/);

    const roster = JSON.parse(fs.readFileSync(ccArt.agentsRosterFile!, 'utf8')) as Record<
      string,
      { model: string }
    >;
    for (const role of ['lo-scout', 'lo-implementer', 'lo-worker', 'lo-verifier', 'lo-gate', 'lo-integrator']) {
      assert.equal(roster[role]?.model, 'inherit');
    }
    assert.equal(roster['lo-investigator']?.model, 'inherit');

    const agyArt = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot: sandbox });
    const agyMd = fs.readFileSync(agyArt.compiledFilePath, 'utf8');
    assert.equal(agyArt.harnessModel, 'gemini-pro-orchestrator');
    assert.match(agyMd, /<harness_subagent_binding harness="agy">/);
  });

  it('honors manifest.subagentModels and omits <harness_subagent_binding> when orchestration tools are absent', async () => {
    const sandbox = createSandbox();
    const orchDir = writePartnerBundle(sandbox, {
      id: 'custom-orch',
      name: 'Custom Orch',
      description: 'Uses subagentModels',
      modelTier: 'pro',
      subagentModels: { 'claude-code': 'haiku' },
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      mcpServers: [],
    });
    const readerDir = writePartnerBundle(sandbox, {
      id: 'plain-reader',
      name: 'Plain Reader',
      description: 'Read only',
      modelTier: 'flash',
      defaultHarness: 'claude-code',
      defaultModel: 'auto/gemini-4-hydrogen[1m]',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });

    const ccOrch = await new ClaudeCodePartnerCompiler().compile({ partnerDir: orchDir, workspaceRoot: sandbox });
    const roster = JSON.parse(fs.readFileSync(ccOrch.agentsRosterFile!, 'utf8')) as Record<string, { model: string }>;
    assert.equal(roster['lo-scout']?.model, 'haiku');
    assert.equal(roster['lo-investigator']?.model, 'haiku');

    const agyReader = await new AgyPartnerCompiler().compile({ partnerDir: readerDir, workspaceRoot: sandbox });
    const agyMd = fs.readFileSync(agyReader.compiledFilePath, 'utf8');
    assert.equal(agyReader.harnessModel, undefined);
    assert.doesNotMatch(agyMd, /<harness_subagent_binding/);
  });

  it('maps orchestration/interactive tools bidirectionally, filters Workflow/ToolSearch, and injects lo-* subagent defaults', async () => {
    assert.equal(mapNativeToolName('ask_question', 'claude-code'), 'AskUserQuestion');
    assert.equal(mapNativeToolName('AskUserQuestion', 'agy'), 'ask_question');
    assert.equal(mapNativeToolName('define_subagent', 'claude-code'), 'Agent');
    assert.equal(mapNativeToolName('invoke_subagent', 'claude-code'), 'Agent');
    assert.equal(mapNativeToolName('Agent', 'agy'), 'invoke_subagent');
    assert.equal(mapNativeToolName('Task', 'agy'), 'invoke_subagent');
    assert.equal(mapNativeToolName('send_message', 'claude-code'), 'SendMessage');
    assert.equal(mapNativeToolName('SendMessage', 'agy'), 'send_message');
    assert.equal(mapNativeToolName('ListAgents', 'agy'), 'manage_subagents');
    assert.equal(mapNativeToolName('TaskStop', 'agy'), 'manage_subagents');
    assert.equal(mapNativeToolName('run_workflow', 'claude-code'), '');
    assert.equal(mapNativeToolName('Workflow', 'claude-code'), '');
    assert.equal(mapNativeToolName('update_focus', 'claude-code'), '');
    assert.equal(mapNativeToolName('ToolSearch', 'agy'), '');

    const mappedCc = mapNativeToolsForHarness(
      ['read_file', 'list_dir', 'run_workflow', 'Workflow', 'define_subagent', 'invoke_subagent', 'send_message', 'manage_subagents', 'ask_question', 'update_focus', 'update_steps', 'enter_plan_mode', 'exit_plan_mode'],
      'claude-code',
      { hasGrantedSkills: true },
    );
    assert.deepEqual(mappedCc, ['Read', 'Glob', 'Agent', 'SendMessage', 'ListAgents', 'TaskStop', 'AskUserQuestion', 'TodoWrite', 'EnterPlanMode', 'ExitPlanMode', 'Skill', 'ToolSearch']);
    assert.deepEqual(mapNativeToolsForHarness(['read_file', 'grep_search', 'find_by_name'], 'claude-code', { hasGrantedSkills: true }), ['Read', 'Grep', 'Glob', 'Skill']);
    assert.deepEqual(mapNativeToolsForHarness(['read_file', 'run_workflow', 'Workflow'], 'claude-code'), ['Read']);

    const sandbox = createSandbox();
    const runtimeClaudeDir = path.join(sandbox, '.mbot', 'runtime', 'claude');
    const orchAll = writePartnerBundle(sandbox, {
      id: 'orch-all', name: 'orch-all', description: 'orch-all desc', modelTier: 'pro',
      nativeTools: ['read_file', 'invoke_subagent', 'send_message', 'manage_subagents', 'run_workflow'], skills: [], mcpServers: [],
    });
    const orchFiltered = writePartnerBundle(sandbox, {
      id: 'orch-filtered', name: 'orch-filtered', description: 'orch-filtered desc', modelTier: 'pro',
      delegatesTo: ['lo-scout', 'lo-verifier'], nativeTools: ['read_file', 'invoke_subagent'], skills: [], mcpServers: [],
    });
    const customScoutDir = writePartnerBundle(sandbox, {
      id: 'lo-scout', name: 'lo-scout', description: 'lo-scout desc', modelTier: 'flash',
      nativeTools: ['read_file'], skills: [], mcpServers: [],
    });
    const customScout = await loadPartnerSourceBundle(customScoutDir);

    const claudeCompiler = new ClaudeCodePartnerCompiler();
    const allArt = await claudeCompiler.compile({ partnerDir: orchAll, workspaceRoot: sandbox, runtimeClaudeDir, peerPartnerBundles: [] });
    const allRoster = JSON.parse(fs.readFileSync(allArt.agentsRosterFile!, 'utf8')) as Record<string, { tools: string[]; model: string; mcpServers: string[] }>;
    assert.deepEqual(Object.keys(allRoster).sort(), ['lo-gate', 'lo-implementer', 'lo-integrator', 'lo-investigator', 'lo-scout', 'lo-verifier', 'lo-worker']);
    assert.equal(allRoster['lo-scout']?.model, 'inherit');
    assert.equal(allRoster['lo-investigator']?.model, 'inherit');
    assert.deepEqual(allRoster['lo-worker']?.tools, ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);

    const filteredArt = await claudeCompiler.compile({ partnerDir: orchFiltered, workspaceRoot: sandbox, runtimeClaudeDir, peerPartnerBundles: [customScout] });
    const filteredRoster = JSON.parse(fs.readFileSync(filteredArt.agentsRosterFile!, 'utf8')) as Record<string, { model: string; tools: string[] }>;
    assert.deepEqual(Object.keys(filteredRoster).sort(), ['lo-scout', 'lo-verifier']);
    assert.equal(filteredRoster['lo-scout']?.model, 'sonnet');
    assert.deepEqual(filteredRoster['lo-verifier']?.tools, ['Read', 'Grep', 'Glob', 'Bash']);
  });
});
