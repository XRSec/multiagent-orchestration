/**
 * Purpose: Unit tests for Track T90 Part A codemode skill/MCP schemas, tolerant load_skill, prompt signatures, and isolated AGY runtime projection.
 * Context: Verifies Section 1.1-1.4 and Section 4.1 acceptance criteria in @multiagent/agent-bridge.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t90-codemode-skill-and-agy-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyPartnerCompiler,
  CODEMODE_TOOL_SCHEMAS,
  GROUP_BLACKBOARD_CONTRACT,
  createCodemodeToolsApi,
  describeCodemodeTools,
  pruneStaleRuntimeAgyAgents,
  resolvePartnerRuntimeAgyDir,
  type PartnerRuntimeSnapshot,
} from '../src/index.ts';

const tempDirs: string[] = [];

function mkTempDir(prefix = 'mbot-t90-a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Track T90 Part A: Skill/MCP schemas, tolerant load_skill & per-partner AGY isolation', () => {
  it('supports load_skill/read_skill with { id } and { name }, validates missing id/name, and returns skillRoot + filePath', async () => {
    const sandbox = mkTempDir();
    const skillDir = path.join(sandbox, 'skills', 'ego-browser');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: ego-browser\ndescription: Browser\n---\n# Ego\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.mjs'), 'console.log("ok");\n', 'utf8');

    const snapshot: PartnerRuntimeSnapshot = {
      partnerId: 'x-intel',
      harness: 'agy',
      soulSha256: 'sha-soul',
      allowedNativeTools: ['read_file'],
      resolvedSkills: [
        {
          name: 'ego-browser',
          source: 'private',
          sourceDir: skillDir,
          relativeMountPath: './skills/ego-browser',
          contentSha256: 'sha-skill',
          pinned: false,
          description: 'Browser',
        },
      ],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'epoch-1',
      createdAt: new Date().toISOString(),
    };

    const tools = createCodemodeToolsApi({
      partnerId: 'x-intel',
      conversationId: 'conv-t90',
      workspaceRoot: sandbox,
      snapshot,
    });

    const byId = await tools.load_skill({ id: 'ego-browser' });
    const byName = await tools.load_skill({ name: 'ego-browser' });
    const subFile = await tools.read_skill({ name: 'ego-browser', resourcePath: 'scripts/run.mjs' });

    assert.equal(byId.id, 'ego-browser');
    assert.equal(byName.id, 'ego-browser');
    assert.equal(byId.skillRoot, fs.realpathSync(skillDir));
    assert.equal(byId.filePath, fs.realpathSync(path.join(skillDir, 'SKILL.md')));
    assert.equal(byName.filePath, byId.filePath);
    assert.match(byName.content, /# Ego/);
    assert.equal(subFile.resourcePath, 'scripts/run.mjs');
    assert.equal(subFile.filePath, fs.realpathSync(path.join(skillDir, 'scripts', 'run.mjs')));

    const expectedMsg = /Invalid skill identifier: pass \{ id: "<skill-id>" \} \(or \{ name: "<skill-id>" \}\)\./;
    await assert.rejects(() => tools.load_skill({}), expectedMsg);
    await assert.rejects(() => tools.load_skill(undefined), expectedMsg);
    await assert.rejects(() => tools.read_skill({ name: '   ' }), expectedMsg);
  });

  it('supports call_mcp with both args and arguments and exposes all 6 skill/MCP schemas in describe_tools', async () => {
    const res = describeCodemodeTools({
      names: ['load_skill', 'list_skills', 'read_skill', 'call_mcp', 'search_tools', 'describe_namespace'],
    });
    assert.equal(res.unknownNames, undefined);
    assert.equal(res.tools.length, 6);
    assert.ok(CODEMODE_TOOL_SCHEMAS.load_skill.signature.includes('name?'));
    assert.ok(CODEMODE_TOOL_SCHEMAS.call_mcp.signature.includes('arguments?'));

    let capturedArgs: Record<string, unknown> | undefined;
    const tools = createCodemodeToolsApi({
      partnerId: 'tester',
      conversationId: 'conv-mcp',
      workspaceRoot: os.tmpdir(),
      snapshot: {
        partnerId: 'tester',
        harness: 'agy',
        soulSha256: 's',
        allowedNativeTools: [],
        resolvedSkills: [],
        resolvedMcpServers: [{ name: 'srv', source: 'shared', transport: 'http', spec: { type: 'http', url: 'http://127.0.0.1:9999' }, configSha256: 'c' }],
        runtimeEpochSha256: 'e',
        createdAt: new Date().toISOString(),
      },
      preparedMcp: {
        partnerId: 'tester',
        blockedServers: [],
        activeBindings: [{ name: 'srv', transport: 'http', effectiveSpec: { type: 'http', url: 'http://127.0.0.1:9999' }, warmedUp: true, fallbackUsed: false }],
        dispose: async () => {},
      },
      customMcpInvoker: async ({ args }) => {
        capturedArgs = args;
        return { ok: true };
      },
    });

    await tools.call_mcp({ server: 'srv', tool: 'ping', arguments: { hello: 'world' } });
    assert.deepEqual(capturedArgs, { hello: 'world' });
  });

  it('includes exact tool signatures in GROUP_BLACKBOARD_CONTRACT and Available Skills prompt', async () => {
    assert.ok(GROUP_BLACKBOARD_CONTRACT.includes('tools.list_skills()'));
    assert.ok(GROUP_BLACKBOARD_CONTRACT.includes('tools.load_skill({ id })'));
    assert.ok(GROUP_BLACKBOARD_CONTRACT.includes('tools.call_mcp({ server, tool, arguments })'));
  });

  it('isolates per-partner AGY runtime projections under <runtimeAgyDir>/partners/<partnerId> and prunes cleanly', async () => {
    const sandbox = mkTempDir();
    const workspaceRoot = path.join(sandbox, 'ws');
    const runtimeAgyDir = path.join(sandbox, 'runtime', 'agy');
    const sharedSkillsDir = path.join(sandbox, 'skills');

    const globalSameName = path.join(sharedSkillsDir, 'ego-browser');
    fs.mkdirSync(globalSameName, { recursive: true });
    fs.writeFileSync(path.join(globalSameName, 'SKILL.md'), '---\nname: ego-browser\ndescription: Global copy\n---\nGLOBAL\n', 'utf8');

    const partnerA = path.join(sandbox, 'partners', 'alpha');
    const partnerB = path.join(sandbox, 'partners', 'beta');
    fs.mkdirSync(path.join(partnerA, 'skills', 'ego-browser'), { recursive: true });
    fs.mkdirSync(partnerB, { recursive: true });
    fs.writeFileSync(
      path.join(partnerA, 'skills', 'ego-browser', 'SKILL.md'),
      '---\nname: ego-browser\ndescription: Bot copy\n---\nBOT_ALPHA\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(partnerA, 'manifest.json'),
      JSON.stringify({ id: 'alpha', name: 'Alpha', description: 'A', modelTier: 'flash', nativeTools: ['read_file'], skills: ['ego-browser'], mcpServers: [] }),
      'utf8',
    );
    fs.writeFileSync(path.join(partnerA, 'SOUL.md'), '# Alpha\n', 'utf8');
    fs.writeFileSync(
      path.join(partnerB, 'manifest.json'),
      JSON.stringify({ id: 'beta', name: 'Beta', description: 'B', modelTier: 'flash', nativeTools: ['read_file'], skills: ['ego-browser'], mcpServers: [] }),
      'utf8',
    );
    fs.writeFileSync(path.join(partnerB, 'SOUL.md'), '# Beta\n', 'utf8');

    const compiler = new AgyPartnerCompiler();
    const artA = await compiler.compile({
      partnerDir: partnerA,
      workspaceRoot,
      runtimeAgyDir,
      sharedSkillsRootDir: sharedSkillsDir,
      registerAgentsJson: 'none',
    });
    const artB = await compiler.compile({
      partnerDir: partnerB,
      workspaceRoot,
      runtimeAgyDir,
      sharedSkillsRootDir: sharedSkillsDir,
      registerAgentsJson: 'none',
    });

    const dirA = resolvePartnerRuntimeAgyDir(runtimeAgyDir, 'alpha');
    const dirB = resolvePartnerRuntimeAgyDir(runtimeAgyDir, 'beta');
    assert.deepEqual(artA.addDirs, [dirA]);
    assert.deepEqual(artB.addDirs, [dirB]);
    assert.match(fs.readFileSync(path.join(dirA, '.agents', 'skills', 'ego-browser', 'SKILL.md'), 'utf8'), /BOT_ALPHA/);
    assert.match(fs.readFileSync(path.join(dirB, '.agents', 'skills', 'ego-browser', 'SKILL.md'), 'utf8'), /GLOBAL/);

    const pruned = await pruneStaleRuntimeAgyAgents(runtimeAgyDir, ['alpha']);
    assert.deepEqual(pruned, ['beta']);
    assert.equal(fs.existsSync(dirA), true);
    assert.equal(fs.existsSync(dirB), false);
  });
});
