/**
 * Purpose: Unit & router tests for A-179 MBot-managed Claude Code and non-OAuth AGY runtime home isolation.
 * Context: Verifies unconditional host ~/.claude and ~/.gemini protection, plugin-friendly settings, managed routing, and isolated read paths.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/a179-harness-runtime-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/engines/*, ../src/imports/*, ../src/orchestrator/*, ../src/usage/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupOrphanAgyBrainDirs } from '../src/engines/agy-brain-gc.ts';
import { buildClaudeCatalogProbeArgs } from '../src/engines/claude-model-catalog.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import {
  resolveIsolatedAgyApiHome,
  resolveIsolatedClaudeHomeEnv,
  resolveMbotAgyApiHomeDir,
  resolveMbotClaudeProjectsDir,
} from '../src/engines/harness-runtime-isolation.ts';
import {
  resolveAgyRuntimeIsolation,
  resolveEngineExtraEnvWithProvider,
} from '../src/engines/model-harness-router.ts';
import { resolveClaudeCliSubagentSession } from '../src/imports/claude-cli-subagent-resolver.ts';
import { resolveRawSessionFilePath } from '../src/imports/trajectory-cache-reader.ts';
import { readLatestAgyContextTokens } from '../src/orchestrator/epoch-usage-helper.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-routing.ts';
import { discoverAgyUsageFiles } from '../src/usage/agy-usage-reader.ts';
import { discoverClaudeUsageFiles } from '../src/usage/claude-usage-reader.ts';

const tempDirs: string[] = [];

function createTempDir(prefix = 'a179-isolation-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('A-179 harness runtime isolation', () => {
  it('(a) isolates CC home to <stateDir>/engines/claude/home with empty settings.json (allowing future MBot plugin hooks)', async () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const hostClaudeDir = path.join(root, 'host-claude');
    fs.mkdirSync(hostClaudeDir, { recursive: true });

    const isolatedDir = path.join(stateDir, 'engines', 'claude', 'home');
    const envWithToken = resolveIsolatedClaudeHomeEnv(
      stateDir,
      { ANTHROPIC_AUTH_TOKEN: 'sk-relay-token' },
      { hostClaudeDir, processEnv: {} },
    );
    assert.deepEqual(envWithToken, { CLAUDE_CONFIG_DIR: isolatedDir });

    const settingsPath = path.join(isolatedDir, 'settings.json');
    assert.equal(fs.existsSync(settingsPath), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {});

    // Existing settings.json must not be overwritten
    fs.writeFileSync(settingsPath, '{"customPlugin":true}\n', 'utf8');
    const envWithApiKey = resolveIsolatedClaudeHomeEnv(
      stateDir,
      { ANTHROPIC_API_KEY: 'sk-ant-api' },
      { hostClaudeDir, processEnv: {} },
    );
    assert.deepEqual(envWithApiKey, { CLAUDE_CONFIG_DIR: isolatedDir });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { customPlugin: true });

    // Router & EngineService.getExtraEnv both inject CLAUDE_CONFIG_DIR
    const engineService = new EngineService({ stateDir, workspaceRoot: root });
    await engineService.upsertClaudeProvider({
      id: 'relay-cc',
      name: 'Relay CC',
      baseUrl: 'https://relay.example.test',
      authToken: 'sk-router-token',
      activate: true,
    });
    const routedEnv = resolveEngineExtraEnvWithProvider(engineService, 'claude-code', 'relay-cc');
    assert.equal(routedEnv?.ANTHROPIC_AUTH_TOKEN, 'sk-router-token');
    assert.equal(routedEnv?.CLAUDE_CONFIG_DIR, isolatedDir);
    assert.equal(engineService.getExtraEnv('claude-code')?.CLAUDE_CONFIG_DIR, isolatedDir);
  });

  it('(b) unconditionally isolates CC without copying host ~/.claude/.credentials.json or falling back to host ~/.claude', () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const hostClaudeDir = path.join(root, 'host-claude');
    fs.mkdirSync(hostClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(hostClaudeDir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"host-only"}}\n');

    const isolatedDir = path.join(stateDir, 'engines', 'claude', 'home');
    const res = resolveIsolatedClaudeHomeEnv(stateDir, undefined, { hostClaudeDir, processEnv: {} });
    assert.deepEqual(res, { CLAUDE_CONFIG_DIR: isolatedDir });
    assert.equal(fs.existsSync(path.join(isolatedDir, '.credentials.json')), false);

    // Even if process.env.CLAUDE_CONFIG_DIR points to host ~/.claude, isolation still engages
    const overrideHostEnv = resolveIsolatedClaudeHomeEnv(stateDir, undefined, {
      hostClaudeDir,
      processEnv: { CLAUDE_CONFIG_DIR: hostClaudeDir },
    });
    assert.deepEqual(overrideHostEnv, { CLAUDE_CONFIG_DIR: isolatedDir });
  });

  it('(c) respects MBOT_DISABLE_CLAUDE_HOME_ISOLATION=1 and explicit non-host CLAUDE_CONFIG_DIR overrides', () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const hostClaudeDir = path.join(root, 'host-claude');
    fs.mkdirSync(hostClaudeDir, { recursive: true });

    assert.equal(
      resolveIsolatedClaudeHomeEnv(
        stateDir,
        { ANTHROPIC_AUTH_TOKEN: 'sk-relay' },
        { hostClaudeDir, processEnv: { MBOT_DISABLE_CLAUDE_HOME_ISOLATION: '1' } },
      ),
      undefined,
    );
    assert.equal(
      resolveIsolatedClaudeHomeEnv(
        stateDir,
        { ANTHROPIC_AUTH_TOKEN: 'sk-relay', CLAUDE_CONFIG_DIR: '/custom/cc-dir' },
        { hostClaudeDir, processEnv: {} },
      ),
      undefined,
    );
    assert.equal(
      resolveIsolatedClaudeHomeEnv(
        stateDir,
        { ANTHROPIC_AUTH_TOKEN: 'sk-relay' },
        { hostClaudeDir, processEnv: { CLAUDE_CONFIG_DIR: '/env/cc-dir' } },
      ),
      undefined,
    );
  });

  it('(d) isolates non-OAuth AGY API provider in both primary router and ManagedHarnessManager routing', async () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const engineService = new EngineService({ stateDir, workspaceRoot: root });
    await engineService.upsertAgyApiProvider({
      id: 'gemini-relay',
      name: 'Gemini Relay',
      baseUrl: 'https://gemini-relay.example.test',
      apiKey: 'AIzaTestKey999',
      enabled: true,
    });

    const expectedGeminiDir = resolveMbotAgyApiHomeDir(stateDir);
    const resolved = resolveAgyRuntimeIsolation({
      harness: 'agy',
      providerId: 'gemini-relay',
      effectiveModel: 'gemini-2.5-pro',
      engineService,
    });
    assert.equal(resolved.agyAccountId, undefined);
    assert.equal(resolved.geminiDir, expectedGeminiDir);
    assert.equal(resolved.appDataDir, 'antigravity-cli');
    assert.equal(fs.existsSync(expectedGeminiDir), true);
    assert.deepEqual(resolved.extraEnv, {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      GEMINI_API_KEY: 'AIzaTestKey999',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example.test',
    });

    const managed = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      providerId: 'gemini-relay',
      model: 'gemini-2.5-pro',
      smartRoutes: [],
      engineService,
    });
    assert.equal(managed.geminiDir, expectedGeminiDir);
    assert.equal(managed.appDataDir, 'antigravity-cli');
    assert.equal(managed.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(managed.extraEnv?.GEMINI_API_KEY, 'AIzaTestKey999');
  });

  it('(e) falls back to isolated api-home geminiDir for AGY OAuth when pool returns null and hardens catalog probe args', () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const expectedApiHome = resolveIsolatedAgyApiHome(stateDir);

    const engineService = new EngineService({ stateDir, workspaceRoot: root });
    const oauthFallback = resolveAgyRuntimeIsolation({
      harness: 'agy',
      effectiveModel: 'gemini-2.5-pro',
      engineService,
    });
    assert.equal(oauthFallback.agyAccountId, undefined);
    assert.equal(oauthFallback.geminiDir, expectedApiHome.geminiDir);
    assert.equal(oauthFallback.appDataDir, 'antigravity-cli');
    assert.deepEqual(oauthFallback.extraEnv, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });

    const probeArgs = buildClaudeCatalogProbeArgs();
    assert.ok(probeArgs.includes('--no-session-persistence'));
    assert.ok(probeArgs.includes('--strict-mcp-config'));
    assert.equal(probeArgs[probeArgs.indexOf('--setting-sources') + 1], '');

    const minimalMock = { agyAccountPool: { stateDir } } as unknown as EngineService;
    const mockAgyFallback = resolveAgyRuntimeIsolation({ harness: 'agy', engineService: minimalMock });
    assert.equal(mockAgyFallback.geminiDir, expectedApiHome.geminiDir);
    assert.doesNotThrow(() => resolveAgyRuntimeIsolation({ harness: 'claude-code', engineService: minimalMock }));
  });

  it('(f) reads isolated Claude projects and AGY api-home transcripts across trajectory, subagent, usage, epoch, and GC', () => {
    const root = createTempDir();
    const stateDir = path.join(root, '.mbot');
    const hostEmptyProjects = path.join(root, 'empty-host-claude-projects');
    fs.mkdirSync(hostEmptyProjects, { recursive: true });

    // 1. Isolated Claude session + nested subagent transcript
    const ccProjects = resolveMbotClaudeProjectsDir(stateDir);
    const cwd = path.join(root, 'repo');
    const encodedCwd = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
    const sid = '11111111-2222-3333-4444-555555555555';
    const projDir = path.join(ccProjects, encodedCwd);
    const subDir = path.join(projDir, sid, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const mainJsonl = path.join(projDir, `${sid}.jsonl`);
    const subJsonl = path.join(subDir, 'agent-a1.jsonl');
    const sampleLine = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-21T06:00:00.000Z',
      message: { id: 'msg-1', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } },
    });
    fs.writeFileSync(mainJsonl, `${sampleLine}\n`, 'utf8');
    fs.writeFileSync(subJsonl, `${sampleLine}\n`, 'utf8');

    const rawFound = resolveRawSessionFilePath('claude-code', sid, { stateDir, claudeProjectsDir: hostEmptyProjects });
    assert.equal(rawFound?.filePath, mainJsonl);

    const subSnap = resolveClaudeCliSubagentSession({ sessionId: sid, cwd }, { stateDir, claudeProjectsDir: hostEmptyProjects });
    assert.equal(subSnap.available, true);

    const ccUsageFiles = discoverClaudeUsageFiles({ stateDir, claudeGlobalProjectsDir: hostEmptyProjects });
    assert.ok(ccUsageFiles.some((f) => f.filePath === fs.realpathSync(mainJsonl) && f.scope === 'mbot'));
    assert.ok(ccUsageFiles.some((f) => f.filePath === fs.realpathSync(subJsonl) && f.scope === 'mbot'));

    // 2. Isolated AGY api-home conversations, brain transcript, and GC
    const apiCliRoot = path.join(resolveMbotAgyApiHomeDir(stateDir), 'antigravity-cli');
    const convDb = path.join(apiCliRoot, 'conversations', 'agy-api-sess-1.db');
    const brainLogDir = path.join(apiCliRoot, 'brain', 'agy-api-sess-1', '.system_generated', 'logs');
    fs.mkdirSync(path.dirname(convDb), { recursive: true });
    fs.mkdirSync(brainLogDir, { recursive: true });
    fs.writeFileSync(convDb, '', 'utf8');
    fs.writeFileSync(
      path.join(brainLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1200, cache_read_tokens: 800, output_tokens: 150 })}\n`,
      'utf8',
    );

    const agyUsageFiles = discoverAgyUsageFiles({ stateDir, agyGlobalDirs: [] });
    assert.ok(agyUsageFiles.some((f) => f.filePath === fs.realpathSync(convDb) && f.scope === 'mbot'));

    const epochTokens = readLatestAgyContextTokens({ stateDir, externalSessionId: 'agy-api-sess-1' });
    assert.equal(epochTokens?.totalContextTokens, 2000);

    const gcRes = cleanupOrphanAgyBrainDirs({ stateDir, activeExternalSessionIds: ['agy-api-sess-1'], dryRun: true });
    assert.equal(gcRes.scannedDirs, 1);
    assert.equal(gcRes.preservedDirs, 1);
  });
});
