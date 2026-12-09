/**
 * Purpose: Unit and HTTP integration tests for Track T68 local plugin discovery and one-click capability import.
 * Context: Verifies AGY, Agent-Plugins, and Claude Code discovery, secret redaction, provenance metadata, overwrite flags, partner grants, and path-traversal guards.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t68-plugins-hub-discovery-and-import.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CapabilityRegistryService,
  SKILL_ORIGIN_FILENAME,
  listDiscoveredPlugins,
  readSkillOriginMetadata,
  type PluginDiscoveryRoots,
} from '../src/capabilities/index.ts';
import { createMbotDaemon } from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeSkill(pluginDir: string, skillId: string, name: string, description: string, body = '# Body\n'): string {
  const skillDir = path.join(pluginDir, 'skills', skillId);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    'utf8',
  );
  return skillDir;
}

function writePartner(partnersRoot: string, partnerId: string, extra: Record<string, unknown> = {}): string {
  const dir = path.join(partnersRoot, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'manifest.json'), {
    id: partnerId,
    name: `Partner ${partnerId}`,
    description: `Desc ${partnerId}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    inheritCustomizations: false,
    nativeTools: ['read_file'],
    skills: [],
    mcpServers: [],
    ...extra,
  });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\nYou are ${partnerId}.\n`, 'utf8');
  return dir;
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function setupPluginFixtures(root: string): {
  roots: PluginDiscoveryRoots;
  agyAlphaDir: string;
  agentsTargetDir: string;
  claudePluginDir: string;
} {
  const agyPluginsDir = path.join(root, 'agy-plugins');
  const agentsPluginsDir = path.join(root, 'agents-plugins');
  const claudeInstalledPluginsPath = path.join(root, 'claude', 'installed_plugins.json');
  const claudeSettingsPath = path.join(root, 'claude', 'settings.json');

  // 1. AGY plugin with mcp_config.json + skills + rules + hooks + ignored dotfiles
  const agyAlphaDir = path.join(agyPluginsDir, 'nowledge-mem');
  writeJson(path.join(agyAlphaDir, 'plugin.json'), {
    name: 'nowledge-mem-agy',
    displayName: 'Nowledge Mem',
    version: '0.1.10',
    description: 'Knowledge graph plugin',
  });
  writeJson(path.join(agyAlphaDir, 'mcp_config.json'), {
    mcpServers: {
      'nowledge-mem': {
        type: 'sse',
        url: 'https://user:secretpass@127.0.0.1:14242/mcp?token=topsecret',
        headers: { Authorization: 'Bearer sk-supersecret1234567890' },
      },
      'nmem-cli': {
        command: 'npx',
        args: ['-y', '@nowledge/mcp', '--api-key', 'my-secret-value'],
        env: { API_TOKEN: 'hidden-env-secret' },
      },
    },
  });
  writeSkill(agyAlphaDir, 'nmem-search', 'Search Memory', 'Search personal knowledge');
  writeSkill(agyAlphaDir, 'nmem-distill', 'Distill Memory', 'Distill insights');
  fs.mkdirSync(path.join(agyAlphaDir, 'skills', '.hidden-skill'), { recursive: true });
  fs.writeFileSync(path.join(agyAlphaDir, 'skills', '.hidden-skill', 'SKILL.md'), '# Hidden\n', 'utf8');
  fs.mkdirSync(path.join(agyAlphaDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(agyAlphaDir, 'rules', 'nowledge-mem.md'), '# Rule\n', 'utf8');
  fs.writeFileSync(path.join(agyAlphaDir, 'rules', '.ignored.md'), '# Ignored\n', 'utf8');
  writeJson(path.join(agyAlphaDir, 'hooks.json'), {
    'nowledge-mem-hooks': { SessionStart: [{ type: 'command', command: 'echo ok' }], Stop: [] },
  });
  fs.mkdirSync(path.join(agyAlphaDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(agyAlphaDir, 'hooks', 'gate.py'), 'print("ok")\n', 'utf8');
  fs.writeFileSync(path.join(agyPluginsDir, '.DS_Store'), 'junk', 'utf8');
  fs.writeFileSync(path.join(agyPluginsDir, 'install.lock'), 'locked', 'utf8');

  // 2. Agent-Plugins symlinked directory + broken symlink
  const agentsTargetDir = path.join(root, 'external-store', 'browser-kit');
  writeJson(path.join(agentsTargetDir, '.claude-plugin', 'plugin.json'), {
    name: 'browser-kit',
    version: '2.0.0',
    description: 'Browser automation plugin',
  });
  writeJson(path.join(agentsTargetDir, 'mcp.json'), {
    servers: {
      'browser-mcp': { command: 'uvx', args: ['browser-mcp'] },
    },
  });
  writeSkill(agentsTargetDir, 'browser-nav', 'Browser Nav', 'Navigate pages');
  fs.mkdirSync(agentsPluginsDir, { recursive: true });
  fs.symlinkSync(agentsTargetDir, path.join(agentsPluginsDir, 'browser-kit'), 'dir');
  fs.symlinkSync(path.join(root, 'non-existent-target'), path.join(agentsPluginsDir, 'broken-link'), 'dir');

  // 3. Claude Code plugins (v2 + disabled plugin in settings.json)
  const claudePluginDir = path.join(root, 'claude-cache', 'context7');
  writeJson(path.join(claudePluginDir, '.claude-plugin', 'plugin.json'), {
    name: 'context7',
    description: 'Live docs lookup',
    mcpServers: {
      'context7-inline': { url: 'https://mcp.context7.com/mcp' },
    },
  });
  writeJson(path.join(claudePluginDir, '.mcp.json'), {
    mcpServers: {
      'context7-docs': { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
    },
  });
  writeSkill(claudePluginDir, 'c7-lookup', 'C7 Lookup', 'Lookup docs');

  const claudeDisabledDir = path.join(root, 'claude-cache', 'disabled-one');
  writeJson(path.join(claudeDisabledDir, 'plugin.json'), { name: 'disabled-one', description: 'Disabled in host' });
  writeJson(claudeInstalledPluginsPath, {
    version: 2,
    plugins: {
      'context7@claude-plugins-official': [{ installPath: claudePluginDir, version: '1.2.3' }],
      'disabled-one@mkt': { installPath: claudeDisabledDir, version: '0.1.0' },
    },
  });
  writeJson(claudeSettingsPath, {
    enabledPlugins: {
      'context7@claude-plugins-official': true,
      'disabled-one@mkt': false,
    },
  });

  return {
    roots: {
      agyPluginsDir,
      agentsPluginsDir,
      claudeInstalledPluginsPath,
      claudeSettingsPath,
      enableCliFallback: false,
    },
    agyAlphaDir,
    agentsTargetDir,
    claudePluginDir,
  };
}

describe('Track T68: Local Plugins Hub Discovery & One-Click Import', () => {
  it('discovers AGY, symlinked Agent-Plugins, and Claude Code plugins with secret redaction and status transitions', () => {
    const root = mkTempDir('mbot-t68-disc-');
    const registry = new CapabilityRegistryService(path.join(root, '.mbot'));
    const { roots, agyAlphaDir } = setupPluginFixtures(root);

    const initial = listDiscoveredPlugins(registry, roots);
    assert.ok(initial.scannedAt.length > 0);
    assert.equal(initial.plugins.length, 4);

    const agy = initial.plugins.find((p) => p.source === 'antigravity' && p.id === 'nowledge-mem');
    assert.ok(agy);
    assert.equal(agy.displayName, 'Nowledge Mem');
    assert.equal(agy.version, '0.1.10');
    assert.equal(agy.enabledInHost, true);
    assert.deepEqual(agy.skills.map((s) => s.id), ['nmem-distill', 'nmem-search']);
    assert.deepEqual(agy.rules, ['nowledge-mem.md']);
    assert.deepEqual(agy.hooks, ['gate.py', 'SessionStart', 'Stop']);
    assert.equal(agy.importStatus, 'not_imported');

    const sseMcp = agy.mcpServers.find((m) => m.name === 'nowledge-mem');
    assert.equal(sseMcp?.type, 'sse');
    assert.equal(sseMcp?.urlOrCommand, 'https://127.0.0.1:14242/mcp');
    assert.equal(JSON.stringify(agy).includes('topsecret'), false);
    assert.equal(JSON.stringify(agy).includes('secretpass'), false);
    assert.equal(JSON.stringify(agy).includes('sk-supersecret'), false);
    assert.equal(JSON.stringify(agy).includes('hidden-env-secret'), false);
    assert.equal(JSON.stringify(agy).includes('my-secret-value'), false);

    const agents = initial.plugins.find((p) => p.source === 'agents' && p.id === 'browser-kit');
    assert.ok(agents);
    assert.deepEqual(agents.mcpServers.map((m) => m.name), ['browser-mcp']);
    assert.deepEqual(agents.skills.map((s) => s.id), ['browser-nav']);

    const claude = initial.plugins.find((p) => p.source === 'claude-code' && p.id === 'context7');
    assert.ok(claude);
    assert.equal(claude.version, '1.2.3');
    assert.equal(claude.enabledInHost, true);
    assert.deepEqual(claude.mcpServers.map((m) => m.name), ['context7-docs', 'context7-inline']);

    const disabledClaude = initial.plugins.find((p) => p.source === 'claude-code' && p.id === 'disabled-one');
    assert.equal(disabledClaude?.enabledInHost, false);
    assert.equal(disabledClaude?.importStatus, 'not_imported');

    // Partial -> Imported transitions
    registry.importSkillDir('nmem-search', path.join(agyAlphaDir, 'skills', 'nmem-search'), { source: 'plugin:antigravity:nowledge-mem' });
    const partial = listDiscoveredPlugins(registry, roots).plugins.find((p) => p.id === 'nowledge-mem');
    assert.equal(partial?.importStatus, 'partial');

    registry.importSkillDir('nmem-distill', path.join(agyAlphaDir, 'skills', 'nmem-distill'), { source: 'plugin:antigravity:nowledge-mem' });
    registry.upsertMcpServer('nowledge-mem', { type: 'http', url: 'https://127.0.0.1:14242/mcp' }, { source: 'antigravity' });
    registry.upsertMcpServer('nmem-cli', { type: 'stdio', command: 'npx', args: ['-y', '@nowledge/mcp'] }, { source: 'antigravity' });
    const full = listDiscoveredPlugins(registry, roots).plugins.find((p) => p.id === 'nowledge-mem');
    assert.equal(full?.importStatus, 'imported');
  });

  it('imports via HTTP endpoints with provenance metadata, overwrite semantics, partner grants, and traversal guards', async () => {
    const root = mkTempDir('mbot-t68-http-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    const initialPool = new CapabilityRegistryService(stateDir);
    initialPool.upsertSkill('existing-skill', '---\nname: Existing\ndescription: Existing skill\n---\nBody\n');
    initialPool.upsertMcpServer('existing-mcp', { type: 'stdio', command: 'echo' });
    writePartner(partnersRootDir, 'alpha-partner', { skills: ['existing-skill'], mcpServers: ['existing-mcp'] });
    const { roots, agyAlphaDir } = setupPluginFixtures(root);

    const daemon = createMbotDaemon({
      dbPath: ':memory:',
      workspaceRoot: root,
      partnersRootDir,
      stateDir,
      brokerMode: 'in-process',
      webUiDistDir: false,
      pluginDiscoveryRoots: roots,
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));

    // 1. GET /api/capabilities/plugins
    const listRes = await httpJson(addr.baseUrl, 'GET', '/api/capabilities/plugins');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.ok, true);
    const listData = listRes.json.data as { plugins: Array<{ id: string; source: string; importStatus: string }>; scannedAt: string };
    assert.equal(listData.plugins.length, 4);
    assert.ok(listData.scannedAt);

    // 2. Partial import (1 skill + 1 mcp) + partner grant
    const firstImport = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      skillIds: ['nmem-search'],
      mcpServerNames: ['nowledge-mem'],
      overwrite: false,
      grantToPartnerIds: ['alpha-partner'],
    });
    assert.equal(firstImport.status, 200);
    assert.deepEqual(firstImport.json.data, {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      importedSkills: ['nmem-search'],
      importedMcpServers: ['nowledge-mem'],
      skippedSkills: [],
      skippedMcpServers: [],
      grantedPartnerIds: ['alpha-partner'],
    });

    // Verify .mbot/mcp.json & .mbot/skills/<id>/.mbot-origin.json
    const mcpEntry = daemon.service.capabilityRegistry.getMcpConfig().servers['nowledge-mem'];
    assert.ok(mcpEntry);
    assert.equal(mcpEntry.spec.type, 'http');
    assert.equal(mcpEntry.source, 'antigravity');

    const skillDir = path.join(stateDir, 'skills', 'nmem-search');
    const origin = readSkillOriginMetadata(skillDir);
    assert.ok(origin, `Expected ${SKILL_ORIGIN_FILENAME}`);
    assert.equal(origin.source, 'plugin:antigravity:nowledge-mem');

    // Verify partner allowlist merged and deduplicated
    const partnerDetail = await daemon.service.getPartnerDetail('alpha-partner');
    assert.deepEqual(partnerDetail.manifest.skills, ['existing-skill', 'nmem-search']);
    assert.deepEqual(partnerDetail.manifest.mcpServers, ['existing-mcp', 'nowledge-mem']);

    // Verify plugin status is now partial
    const midList = await httpJson(addr.baseUrl, 'GET', '/api/capabilities/plugins');
    const midAgy = (midList.json.data as { plugins: Array<{ id: string; importStatus: string }> }).plugins.find((p) => p.id === 'nowledge-mem');
    assert.equal(midAgy?.importStatus, 'partial');

    // 3. Re-import all with overwrite: false -> skips already imported, imports remaining
    const secondImport = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      overwrite: false,
      grantToPartnerIds: ['alpha-partner'],
    });
    assert.equal(secondImport.status, 200);
    assert.deepEqual(secondImport.json.data, {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      importedSkills: ['nmem-distill'],
      importedMcpServers: ['nmem-cli'],
      skippedSkills: ['nmem-search'],
      skippedMcpServers: ['nowledge-mem'],
      grantedPartnerIds: ['alpha-partner'],
    });

    const fullList = await httpJson(addr.baseUrl, 'GET', '/api/capabilities/plugins');
    const fullAgy = (fullList.json.data as { plugins: Array<{ id: string; importStatus: string }> }).plugins.find((p) => p.id === 'nowledge-mem');
    assert.equal(fullAgy?.importStatus, 'imported');

    // 4. Modify upstream skill and re-import with overwrite: true
    writeSkill(agyAlphaDir, 'nmem-search', 'Search Memory v2', 'Updated description', '# Updated Body\n');
    const overwriteImport = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      skillIds: ['nmem-search'],
      includeMcp: false,
      overwrite: true,
    });
    assert.equal(overwriteImport.status, 200);
    assert.deepEqual((overwriteImport.json.data as { importedSkills: string[] }).importedSkills, ['nmem-search']);
    assert.equal(daemon.service.getCapabilitySkill('nmem-search')?.name, 'Search Memory v2');

    // 5. Security: path-traversal & unknown plugin guards
    const badPlugin = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: '../evil',
      source: 'antigravity',
    });
    assert.equal(badPlugin.status, 400);

    const badSkill = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      skillIds: ['../pwn'],
    });
    assert.equal(badSkill.status, 400);

    const badPartner = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'nowledge-mem',
      source: 'antigravity',
      grantToPartnerIds: ['../pwn'],
    });
    assert.equal(badPartner.status, 400);

    const missingPlugin = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/plugins/import', {
      pluginId: 'does-not-exist',
      source: 'antigravity',
    });
    assert.equal(missingPlugin.status, 404);
  });
});
