/**
 * Purpose: Comprehensive unit and integration tests for Track T45 Gemini-native skills discovery, projection, and per-turn injection.
 * Context: Covers multi-source precedence, symlink cycle safety, HTTP routes, AGY/Claude materialization, mbot-runtime read_skill, and per-turn requestedSkills.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t45-gemini-native-skills.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { executeCodemode } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import {
  CapabilityRegistryService,
  discoverMergedSkills,
  resolveRequestedSkillEntries,
} from '../src/capabilities/index.ts';
import { PostConversationMessageInputSchema } from '../src/contracts.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createMbotDaemon } from '../src/index.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { PartnerRegistryManager } from '../src/orchestrator/partner-registry.ts';
import {
  extractRequestedSkillTokensFromText,
  prepareTurnRequestedSkills,
} from '../src/orchestrator/requested-skills-helper.ts';
import { RuntimeMcpHost, deriveRuntimeSessionToken } from '../src/orchestrator/runtime-mcp-host.ts';
import { buildScoutReadonlyToolsApi } from '../src/orchestrator/scout-readonly-binding.ts';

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

function writeSkill(rootDir: string, folderName: string, skillMd: string): string {
  const dir = path.join(rootDir, folderName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd, 'utf8');
  return dir;
}

function writePartner(
  partnersRoot: string,
  partnerId: string,
  manifestExtra: Record<string, unknown> = {},
): string {
  const dir = path.join(partnersRoot, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: partnerId,
    name: `Partner ${partnerId}`,
    description: `Desc ${partnerId}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    inheritCustomizations: false,
    nativeTools: ['read_file'],
    skills: [],
    mcpServers: [],
    ...manifestExtra,
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\nYou are ${partnerId}.\n`, 'utf8');
  return dir;
}

async function withTempHome<T>(homeDir: string, fn: () => Promise<T>): Promise<T> {
  const prevHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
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

function createCapturingAdapter(harness: HarnessId, sentPrompts: string[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          sentPrompts.push(text);
          const tid = turnId ?? `turn_${evSeq + 1}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'ack' });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

describe('Track T45 Gemini-native skills discovery, projection & per-turn injection', () => {
  it('Test 1: enforces strict multi-source precedence (partner > workspace(.gemini > .agents) > mbot > gemini-native)', () => {
    const root = mkTempDir('t45-prec-');
    const cwd = path.join(root, 'ws');
    const stateDir = path.join(root, 'state');
    const partnerDir = path.join(root, 'partner');
    const hostHomeDir = path.join(root, 'host-home');

    writeSkill(path.join(partnerDir, 'skills'), 'shared-x', '---\nname: shared-x\ndescription: from-partner\n---\n');
    writeSkill(path.join(cwd, '.gemini', 'skills'), 'shared-x', '---\nname: shared-x\ndescription: from-ws-gemini\n---\n');
    writeSkill(path.join(cwd, '.gemini', 'skills'), 'ws-skill', '---\nname: ws-skill\ndescription: ws-gemini\n---\n');
    writeSkill(path.join(cwd, '.agents', 'skills'), 'ws-skill', '---\nname: ws-skill\ndescription: ws-agents\n---\n');
    writeSkill(path.join(cwd, '.agents', 'skills'), 'agents-ws', '---\nname: agents-ws\ndescription: agents-ws-desc\n---\n');
    writeSkill(path.join(stateDir, 'skills'), 'ws-skill', '---\nname: ws-skill\ndescription: from-mbot\n---\n');
    writeSkill(path.join(stateDir, 'skills'), 'mbot-only', '---\nname: mbot-only\ndescription: mbot-desc\n---\n');
    writeSkill(path.join(hostHomeDir, '.gemini', 'config', 'skills'), 'native-prio', '---\nname: native-prio\ndescription: cfg\n---\n');
    writeSkill(path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'skills'), 'native-prio', '---\nname: native-prio\ndescription: agy-cli\n---\n');
    writeSkill(path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'skills'), 'agy-only', '---\nname: agy-only\ndescription: agy-only-desc\n---\n');
    writeSkill(path.join(hostHomeDir, '.agents', 'skills'), 'host-agents', '---\nname: host-agents\ndescription: host-agents-desc\n---\n');

    const skills = discoverMergedSkills({ cwd, stateDir, partnerDir, hostHomeDir });
    const byId = new Map(skills.map((s) => [s.id, s]));

    assert.equal(byId.get('shared-x')?.source, 'partner');
    assert.equal(byId.get('shared-x')?.description, 'from-partner');
    assert.equal(byId.get('shared-x')?.imported, false);

    assert.equal(byId.get('ws-skill')?.source, 'workspace');
    assert.equal(byId.get('ws-skill')?.description, 'ws-gemini');
    assert.equal(byId.get('ws-skill')?.imported, true);

    assert.equal(byId.get('agents-ws')?.source, 'workspace');
    assert.equal(byId.get('mbot-only')?.source, 'mbot');
    assert.equal(byId.get('mbot-only')?.imported, true);

    assert.equal(byId.get('native-prio')?.source, 'gemini-native');
    assert.equal(byId.get('native-prio')?.description, 'cfg');
    assert.equal(byId.get('agy-only')?.source, 'gemini-native');
    assert.equal(byId.get('host-agents')?.source, 'gemini-native');
  });

  it('Test 2: resolves valid symlinks, guards against symlink cycles/broken links, and leaves host dirs untouched', () => {
    const root = mkTempDir('t45-sym-');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    const externalStore = path.join(root, 'external-repo');

    const realSkillDir = writeSkill(externalStore, 'linked-skill', '---\nname: linked-skill\ndescription: symlinked\n---\nBody\n');
    const nativeConfigSkills = path.join(hostHomeDir, '.gemini', 'config', 'skills');
    const hostAgentsSkills = path.join(hostHomeDir, '.agents', 'skills');
    fs.mkdirSync(nativeConfigSkills, { recursive: true });
    fs.mkdirSync(hostAgentsSkills, { recursive: true });

    fs.symlinkSync(realSkillDir, path.join(nativeConfigSkills, 'linked-skill'), 'dir');
    const loopA = path.join(hostAgentsSkills, 'loopA');
    const loopB = path.join(hostAgentsSkills, 'loopB');
    fs.symlinkSync(loopB, loopA, 'dir');
    fs.symlinkSync(loopA, loopB, 'dir');
    fs.symlinkSync(path.join(hostAgentsSkills, 'selfLoop'), path.join(hostAgentsSkills, 'selfLoop'), 'dir');
    fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(hostAgentsSkills, 'brokenLink'), 'dir');

    const skillMdFile = path.join(realSkillDir, 'SKILL.md');
    const beforeStat = fs.statSync(skillMdFile);
    const beforeDirEntries = fs.readdirSync(nativeConfigSkills).sort();

    const discovered = discoverMergedSkills({ stateDir, hostHomeDir });
    const resolved = resolveRequestedSkillEntries(['linked-skill', 'loopA', 'brokenLink'], { stateDir, hostHomeDir });

    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, 'linked-skill');
    assert.equal(discovered[0].sourceDir, fs.realpathSync(realSkillDir));
    assert.equal(resolved.length, 1);

    const afterStat = fs.statSync(skillMdFile);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.deepEqual(fs.readdirSync(nativeConfigSkills).sort(), beforeDirEntries);
    assert.equal(fs.readFileSync(skillMdFile, 'utf8'), '---\nname: linked-skill\ndescription: symlinked\n---\nBody\n');
  });

  it('Test 3: parses SKILL.md YAML frontmatter including quotes, BOM, and disable-model-invocation', () => {
    const root = mkTempDir('t45-fm-');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    const skillsDir = path.join(hostHomeDir, '.gemini', 'config', 'skills');

    writeSkill(
      skillsDir,
      'folder-fallback',
      '\uFEFF---\nname: "custom-id"\ndescription: \'Quoted description\'\ndisable-model-invocation: true\n---\n# Body\n',
    );
    writeSkill(skillsDir, 'plain-folder', '# No frontmatter\nJust content.\n');

    const discovered = discoverMergedSkills({ stateDir, hostHomeDir });
    const byId = new Map(discovered.map((s) => [s.id, s]));

    assert.equal(byId.get('custom-id')?.name, 'custom-id');
    assert.equal(byId.get('custom-id')?.description, 'Quoted description');
    assert.equal(byId.get('custom-id')?.disableModelInvocation, true);
    assert.equal(byId.get('plain-folder')?.id, 'plain-folder');
    assert.equal(byId.get('plain-folder')?.disableModelInvocation, false);
  });

  it('Test 4: serves GET /api/capabilities/skills and read-only POST /api/capabilities/skills/import', async () => {
    const root = mkTempDir('t45-http-');
    const workspaceRoot = path.join(root, 'ws');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    writePartner(partnersRootDir, 'alpha');

    const nativeDir = writeSkill(
      path.join(hostHomeDir, '.gemini', 'config', 'skills'),
      'host-helper',
      '---\nname: host-helper\ndescription: Host helper skill\n---\n# Host Helper\n',
    );
    writeSkill(
      path.join(workspaceRoot, '.gemini', 'skills'),
      'ws-helper',
      '---\nname: ws-helper\ndescription: Workspace helper\n---\n# WS Helper\n',
    );

    await withTempHome(hostHomeDir, async () => {
      const daemon = createMbotDaemon({
        workspaceRoot,
        partnersRootDir,
        stateDir,
        port: 0,
        webUiDistDir: false,
        brokerMode: 'in-process',
        registerAgentsJson: 'none',
        adapters: {
          agy: createCapturingAdapter('agy', []),
          'claude-code': createCapturingAdapter('claude-code', []),
        },
      });
      cleanups.push(() => daemon.stop({ killSessions: true }));
      const addr = await daemon.start();

      const listRes = await httpJson(
        addr.baseUrl,
        'GET',
        `/api/capabilities/skills?cwd=${encodeURIComponent(workspaceRoot)}&partnerId=alpha`,
      );
      assert.equal(listRes.status, 200);
      const items = ((listRes.json.data as { items: Array<Record<string, unknown>> }).items) ?? [];
      const hostItem = items.find((i) => i.id === 'host-helper');
      const wsItem = items.find((i) => i.id === 'ws-helper');
      assert.equal(hostItem?.source, 'gemini-native');
      assert.equal(hostItem?.imported, false);
      assert.equal(wsItem?.source, 'workspace');

      const importRes = await httpJson(addr.baseUrl, 'POST', '/api/capabilities/skills/import', {
        id: 'host-helper',
        sourceDir: nativeDir,
        cwd: workspaceRoot,
        partnerId: 'alpha',
      });
      assert.equal(importRes.status, 200);
      assert.equal(fs.existsSync(path.join(stateDir, 'skills', 'host-helper', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(nativeDir, 'SKILL.md')), true);

      const listAfter = await httpJson(
        addr.baseUrl,
        'GET',
        `/api/capabilities/skills?cwd=${encodeURIComponent(workspaceRoot)}&partnerId=alpha`,
      );
      const afterItems = ((listAfter.json.data as { items: Array<Record<string, unknown>> }).items) ?? [];
      assert.equal(afterItems.find((i) => i.id === 'host-helper')?.imported, true);
    });
  });

  it('Test 5: projects manifest-granted gemini-native skills into AGY .agents/skills and frontmatter with inheritCustomizations: false', async () => {
    const root = mkTempDir('t45-agy-proj-');
    const workspaceRoot = path.join(root, 'ws');
    const partnersRoot = path.join(root, 'partners');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    writeSkill(
      path.join(hostHomeDir, '.gemini', 'config', 'skills'),
      'native-oracle',
      '---\nname: native-oracle\ndescription: Native AGY skill\n---\nUse native oracle.\n',
    );
    writePartner(partnersRoot, 'coder', { skills: ['native-oracle'] });

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const registry = new PartnerRegistryManager({
      store,
      importStore: new DaemonImportStore(store),
      partnersRootDir: partnersRoot,
      stateDir,
      workspaceRoot,
      registerAgentsJson: 'none',
    });

    await withTempHome(hostHomeDir, async () => {
      const artifact = await registry.compilePartner('coder', 'agy', workspaceRoot);
      assert.ok(artifact.snapshot.resolvedSkills.some((s) => s.name === 'native-oracle'));
      const partnerRuntimeDir = path.join(registry.runtimeAgyDir, 'partners', 'coder');
      assert.ok(artifact.addDirs?.includes(partnerRuntimeDir));

      const projectedSkillMd = path.join(partnerRuntimeDir, '.agents', 'skills', 'native-oracle', 'SKILL.md');
      assert.equal(fs.existsSync(projectedSkillMd), true);

      const runtimeAgentMd = fs.readFileSync(path.join(partnerRuntimeDir, '.agents', 'agents', 'coder.md'), 'utf8');
      assert.match(runtimeAgentMd, /inheritCustomizations:\s*false/);
      const expectedRuntimeSkillPath = path.join(partnerRuntimeDir, '.agents', 'skills', 'native-oracle').split(path.sep).join('/');
      assert.ok(runtimeAgentMd.includes(`skills:\n  - ${JSON.stringify(expectedRuntimeSkillPath)}`), `Expected absolute skill path in runtime agent frontmatter:\n${runtimeAgentMd}`);
    });
  });

  it('Test 6: mirrors Claude plugin skills, exposes ephemeral extraSkills via tools.list_skills/read_skill, and guards lo-scout read_skill', async () => {
    const root = mkTempDir('t45-claude-mcp-');
    const workspaceRoot = path.join(root, 'ws');
    const partnersRoot = path.join(root, 'partners');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    writeSkill(
      path.join(workspaceRoot, '.gemini', 'skills'),
      'granted-ws',
      '---\nname: granted-ws\ndescription: Granted workspace skill\n---\nGranted body.\n',
    );
    const turnSkillDir = writeSkill(
      path.join(hostHomeDir, '.gemini', 'config', 'skills'),
      'ephemeral-turn',
      '---\nname: ephemeral-turn\ndescription: Per-turn skill\n---\nEphemeral body.\n',
    );
    writePartner(partnersRoot, 'claude-worker', { defaultHarness: 'claude-code', skills: ['granted-ws'] });

    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const capabilityRegistry = new CapabilityRegistryService(stateDir);
    const blackboardStore = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const registry = new PartnerRegistryManager({
      store,
      importStore: new DaemonImportStore(store),
      partnersRootDir: partnersRoot,
      stateDir,
      workspaceRoot,
      registerAgentsJson: 'none',
      capabilityRegistry,
    });
    const host = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });
    cleanups.push(() => host.close());

    await withTempHome(hostHomeDir, async () => {
      const artifact = await registry.compilePartner('claude-worker', 'claude-code', workspaceRoot);
      assert.ok(artifact.compiledPluginDir);
      assert.equal(fs.existsSync(path.join(artifact.compiledPluginDir, 'skills', 'granted-ws', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(artifact.compiledPluginDir, '.claude-plugin', 'plugin.json')), true);

      const { token, tools } = await host.bindSession({
        partnerId: 'claude-worker',
        conversationId: 'conv-t6',
        workspaceRoot,
        snapshot: artifact.snapshot,
        partnerDir: registry.resolvePartnerDir('claude-worker'),
      });
      assert.equal(token, deriveRuntimeSessionToken('conv-t6', 'claude-worker'));

      host.setTurnRequestedSkills('conv-t6::claude-worker', [
        {
          id: 'ephemeral-turn',
          description: 'Per-turn skill',
          source: 'gemini-native',
          sourceDir: turnSkillDir,
          skillMdPath: path.join(turnSkillDir, 'SKILL.md'),
        },
      ]);

      const listed = await tools.list_skills();
      assert.deepEqual(listed.skills.map((s) => s.id), ['ephemeral-turn', 'granted-ws']);
      const readRes = await tools.read_skill({ id: 'ephemeral-turn' });
      assert.match(readRes.content, /Ephemeral body\./);

      const cmRes = await executeCodemode({
        code: 'return await tools.read_skill({ id: "ephemeral-turn" });',
        tools: tools as unknown as Record<string, unknown>,
      });
      assert.equal(cmRes.ok, true);
      assert.match(JSON.stringify(cmRes.result), /Ephemeral body\./);

      host.setTurnRequestedSkills('conv-t6::claude-worker', []);
      const listedAfter = await tools.list_skills();
      assert.deepEqual(listedAfter.skills.map((s) => s.id), ['granted-ws']);
      await assert.rejects(() => tools.read_skill({ id: 'ephemeral-turn' }), /not granted/);
    });

    const scoutTools = buildScoutReadonlyToolsApi({
      workspaceRoot,
      conversationId: 'conv-t6',
      blackboard: host.blackboard,
    });
    await assert.rejects(() => scoutTools.read_skill({ id: 'granted-ws' }), /SCOUT_READONLY_FORBIDDEN/);
  });

  it('Test 7: validates PostConversationMessageInputSchema.requestedSkills and injects per-turn <requested_skills> without mutating partner manifest', async () => {
    const valid = PostConversationMessageInputSchema.parse({
      conversationId: 'conv-1',
      content: 'hello',
      requestedSkills: ['alpha', 'beta'],
    });
    assert.deepEqual(valid.requestedSkills, ['alpha', 'beta']);
    assert.throws(() => PostConversationMessageInputSchema.parse({ conversationId: 'conv-1', content: 'hi', requestedSkills: [''] }));
    assert.throws(() =>
      PostConversationMessageInputSchema.parse({
        conversationId: 'conv-1',
        content: 'hi',
        requestedSkills: Array.from({ length: 13 }, (_, i) => `s${i}`),
      }),
    );

    const extracted = extractRequestedSkillTokensFromText(
      'Check `/ignored` and ```\n/fenced\n``` and ~~~\n/tilde\n~~~ plus src/app.ts https://foo/bar /Users/xr/app.ts, then use /real-skill and /second_skill.',
    );
    assert.deepEqual(extracted, ['real-skill', 'second_skill']);

    const root = mkTempDir('t45-turn-');
    const workspaceRoot = path.join(root, 'ws');
    const partnersRoot = path.join(root, 'partners');
    const stateDir = path.join(root, 'state');
    const hostHomeDir = path.join(root, 'host-home');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const partnerDir = writePartner(partnersRoot, 'lead');
    const manifestPath = path.join(partnerDir, 'manifest.json');
    const manifestBefore = fs.readFileSync(manifestPath, 'utf8');

    const inlineSkillDir = writeSkill(
      path.join(workspaceRoot, '.agents', 'skills'),
      'inline-skill',
      '---\nname: inline-skill\ndescription: Inline skill\n---\nInline instructions.\n',
    );
    const nativeSkillDir = writeSkill(
      path.join(hostHomeDir, '.gemini', 'config', 'skills'),
      'native-explicit',
      '---\nname: native-explicit\ndescription: Native explicit skill\n---\nExplicit instructions.\n',
    );

    const preparedDirect = await prepareTurnRequestedSkills({
      explicitIds: ['native-explicit'],
      messageText: 'Apply /inline-skill here.',
      cwd: workspaceRoot,
      stateDir,
      partnerDir,
      hostHomeDir,
    });
    assert.deepEqual(preparedDirect.resolvedEntries.map((e) => e.id), ['native-explicit', 'inline-skill']);
    assert.match(preparedDirect.promptBlock, /<requested_skills>/);

    await withTempHome(hostHomeDir, async () => {
      const sentPrompts: string[] = [];
      const store = new DaemonSqliteStore(':memory:');
      cleanups.push(() => store.close());
      const coordinator = new ConversationCoordinator({
        store,
        workspaceRoot,
        poolConfig: {
          partnersRootDir: partnersRoot,
          stateDir,
          workspaceRoot,
          brokerMode: 'in-process',
          registerAgentsJson: 'none',
          adapters: { agy: createCapturingAdapter('agy', sentPrompts) },
        },
      });
      cleanups.push(() => coordinator.close({ killSessions: true }));
      await coordinator.reloadPartners();

      const conv = await coordinator.createConversation({
        kind: 'dm',
        title: 'T45 Turn Test',
        cwd: workspaceRoot,
        members: [{ partnerId: 'lead', harness: 'agy', role: 'lead' }],
      });

      await coordinator.postMessage({
        conversationId: conv.id,
        content: 'Please check /inline-skill now.',
        requestedSkills: ['native-explicit'],
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0], /<requested_skills>/);
      assert.match(sentPrompts[0], /id="native-explicit"/);
      assert.match(sentPrompts[0], /id="inline-skill"/);
      assert.ok(sentPrompts[0].includes(path.join(fs.realpathSync(nativeSkillDir), 'SKILL.md')));
      assert.ok(sentPrompts[0].includes(path.join(fs.realpathSync(inlineSkillDir), 'SKILL.md')));

      const agySkillsDir = path.join(coordinator.sessionPool.registry.runtimeAgyDir, 'partners', 'lead', '.agents', 'skills');
      assert.equal(fs.existsSync(path.join(agySkillsDir, 'native-explicit', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(agySkillsDir, 'inline-skill', 'SKILL.md')), true);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestBefore);

      await coordinator.postMessage({
        conversationId: conv.id,
        content: 'Plain follow-up turn without skills.',
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(sentPrompts.length, 2);
      assert.equal(sentPrompts[1].includes('<requested_skills>'), false);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestBefore);
    });
  });
});
