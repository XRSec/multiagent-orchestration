/**
 * Purpose: Unit and broker tests for Phase 6B partner defaults, dual session modes, 4-tier permissions, and Ultracode co-preservation.
 * Context: Verifies manifest fields, AGY/Claude main-agent vs custom-partner args, permissionMode mapping, and broker config forwarding.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` or `npm --prefix packages/agent-bridge run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgyHarnessAdapter,
  AgyPartnerCompiler,
  ClaudeCodeHarnessAdapter,
  ClaudeCodePartnerCompiler,
  PartnerManifestSchema,
  buildClaudeSettingsJson,
  clampEffortForClaude,
  ensureSessionRunnerBroker,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type SessionPermissionMode,
  type SessionRunnerBrokerClient,
} from '../src/index.ts';
import { safeShutdownBrokerClients, terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..', '..', '..');
const REAL_PARTNER_DIR = path.join(REPO_ROOT, 'partners', 'research-auditor');
const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createTempSandbox(manifestPatch?: Record<string, unknown>): {
  root: string;
  partnerDir: string;
  workspaceRoot: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-phase6b-'));
  cleanupQueue.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const partnerDir = path.join(root, 'research-auditor');
  const workspaceRoot = path.join(root, 'workspace');
  fs.cpSync(REAL_PARTNER_DIR, partnerDir, { recursive: true });
  const mcpPath = path.join(partnerDir, 'mcp.json');
  fs.writeFileSync(mcpPath, JSON.stringify({ servers: {} }, null, 2), 'utf8');
  const manifestPath = path.join(partnerDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.mcpServers = [];
  if (manifestPatch) Object.assign(manifest, manifestPatch);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { root, partnerDir, workspaceRoot };
}

function readArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function createMockClaudeFactory() {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    return {
      async send(frame) { sentFrames.push(frame); },
      onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
      onClose() { return () => {}; },
      async close() {},
    } satisfies ClaudeStreamTransport;
  };
  return {
    spawnSpecs,
    sentFrames,
    factory,
    emitFrame: (frame: Record<string, unknown>) => { for (const h of [...frameListeners]) h(frame); },
  };
}

function createMockAgyFactory(configOptions?: Array<{ id: string; category?: string }>) {
  const spawnSpecs: AcpSpawnSpec[] = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  let serverReqHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  const factory: AcpTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    return {
      async request<T>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        if (method === 'initialize') return { protocolVersion: 1 } as T;
        if (method === 'session/new') {
          return { sessionId: 'agy-ext-6b', ...(configOptions ? { configOptions } : {}) } as T;
        }
        return {} as T;
      },
      async notify() {},
      onNotification: () => () => {},
      onServerRequest: (h) => { serverReqHandler = h; },
      async close() {},
    } satisfies AcpTransport;
  };
  return {
    spawnSpecs,
    requests,
    factory,
    invokePermission: (params: unknown) => {
      if (!serverReqHandler) throw new Error('No serverRequestHandler registered');
      return serverReqHandler('session/request_permission', params);
    },
  };
}

function createFakeClaudeConfigScript(scriptDir: string, logPath: string): string {
  const scriptPath = path.join(scriptDir, 'fake-claude.mjs');
  const source = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  fs.appendFileSync(LOG_PATH, `${trimmed}\\n`, "utf8");',
    '});',
  ].join('\n');
  fs.writeFileSync(scriptPath, source, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

describe('Phase 6B manifest defaults, compilers, and Ultracode co-preservation', () => {
  it('parses Phase 6B manifest fields and emits mainAgent/subagent + defaultModel in compilers', async () => {
    const parsed = PartnerManifestSchema.parse({
      id: 'phase6b-partner',
      name: 'Phase 6B Partner',
      description: 'Tests new defaults',
      defaultHarness: 'claude-code',
      defaultModel: 'claude-sonnet-4-5',
      defaultEffort: 'xhigh',
      ultracode: true,
      fallbackModels: ['claude-haiku-4-5'],
      defaultPermissionMode: 'accept-edits',
      mainAgent: false,
      subagent: true,
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    });
    assert.equal(parsed.modelTier, 'inherit');
    assert.equal(parsed.defaultHarness, 'claude-code');
    assert.equal(parsed.defaultEffort, 'xhigh');
    assert.equal(parsed.ultracode, true);
    assert.deepEqual(parsed.fallbackModels, ['claude-haiku-4-5']);
    assert.equal(parsed.defaultPermissionMode, 'accept-edits');
    assert.equal(parsed.mainAgent, false);
    assert.equal(parsed.subagent, true);

    const { partnerDir, workspaceRoot } = createTempSandbox({
      mainAgent: false,
      subagent: true,
      defaultModel: 'gemini-4-carbon-pro',
      harnessModels: { agy: 'gemini-4-carbon-pro', 'claude-code': 'claude-sonnet-4-5' },
      ultracode: true,
      defaultEffort: 'high',
    });
    const agyArtifact = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot });
    const ccArtifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const agyMd = fs.readFileSync(agyArtifact.compiledFilePath, 'utf8');
    assert.match(agyMd, /^mainAgent: false$/m);
    assert.match(agyMd, /^subagent: true$/m);
    assert.equal(agyArtifact.harnessModel, 'gemini-4-carbon-pro');
    assert.equal(ccArtifact.harnessModel, 'claude-sonnet-4-5');
    assert.equal(ccArtifact.manifest?.ultracode, true);
    assert.equal(ccArtifact.manifest?.defaultEffort, 'high');

    // Bare AGY defaultModel without harnessModels['claude-code'] must NOT leak into Claude Code artifacts.
    const isolatedSandbox = createTempSandbox({ defaultModel: 'gemini-4-carbon-pro' });
    const isolatedCc = await new ClaudeCodePartnerCompiler().compile({
      partnerDir: isolatedSandbox.partnerDir,
      workspaceRoot: isolatedSandbox.workspaceRoot,
    });
    assert.equal(isolatedCc.harnessModel, undefined);
  });

  it('ClaudeCodeHarnessAdapter writes startup --settings JSON and co-preserves ultracode across effortLevel updates', async () => {
    assert.equal(clampEffortForClaude('minimal'), 'low');
    assert.equal(clampEffortForClaude('xhigh'), 'xhigh');
    assert.deepEqual(
      JSON.parse(buildClaudeSettingsJson({ ultracode: true, effortLevel: 'minimal' }) ?? '{}'),
      { ultracode: true, effortLevel: 'low' },
    );
    assert.equal(buildClaudeSettingsJson({ ultracode: false }), undefined);

    const { partnerDir, workspaceRoot } = createTempSandbox({
      ultracode: true,
      defaultEffort: 'high',
    });
    const artifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });

    const handle = await adapter.openSession({
      sessionId: 'cc-ultra-1',
      artifact,
      cwd: workspaceRoot,
    });
    cleanupQueue.push(() => handle.close());

    const spawnArgs = mock.spawnSpecs[0]?.args ?? [];
    assert.deepEqual(JSON.parse(readArgValue(spawnArgs, '--settings') ?? '{}'), {
      disableAllHooks: true,
      ultracode: true,
      effortLevel: 'high',
    });

    await handle.updateSessionConfig({ effortLevel: 'max' });
    const firstCtrl = mock.sentFrames.at(-1) as { type: string; request: Record<string, unknown> };
    assert.equal(firstCtrl.type, 'control_request');
    assert.deepEqual(firstCtrl.request, {
      subtype: 'apply_flag_settings',
      settings: { ultracode: true, effortLevel: 'max' },
    });

    await handle.updateSessionConfig({ ultracode: false });
    const disableCtrl = mock.sentFrames.at(-1) as { request: Record<string, unknown> };
    assert.deepEqual(disableCtrl.request, {
      subtype: 'apply_flag_settings',
      settings: { ultracode: false },
    });

    await handle.updateSessionConfig({ effortLevel: 'medium' });
    const postDisableCtrl = mock.sentFrames.at(-1) as { request: Record<string, unknown> };
    assert.deepEqual(postDisableCtrl.request, {
      subtype: 'apply_flag_settings',
      settings: { effortLevel: 'medium' },
    });
  });

  it('distinguishes Main Agent vs Custom Partner Agent spawn args and forwards binaryPathOverride/extraEnv', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const agyArtifact = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot });
    const ccArtifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });

    const agyMock = createMockAgyFactory();
    const agyAdapter = new AgyHarnessAdapter({ transportFactory: agyMock.factory });
    const agyMain = await agyAdapter.openSession({
      artifact: agyArtifact,
      cwd: workspaceRoot,
      sessionMode: 'main-agent',
      binaryPathOverride: '/opt/custom/agy-bin',
      extraEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    });
    const agyCustom = await agyAdapter.openSession({
      artifact: agyArtifact,
      cwd: workspaceRoot,
      sessionMode: 'custom-partner',
    });
    cleanupQueue.push(() => agyMain.close(), () => agyCustom.close());

    assert.equal(agyMock.spawnSpecs[0]?.command, '/opt/custom/agy-bin');
    assert.equal(agyMock.spawnSpecs[0]?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(agyMock.spawnSpecs[0]?.args.includes('--agent'), false);
    assert.equal(readArgValue(agyMock.spawnSpecs[1]?.args ?? [], '--agent'), 'research-auditor');

    const ccMock = createMockClaudeFactory();
    const ccAdapter = new ClaudeCodeHarnessAdapter({ transportFactory: ccMock.factory });
    const ccMain = await ccAdapter.openSession({
      artifact: ccArtifact,
      cwd: workspaceRoot,
      sessionMode: 'main-agent',
      binaryPathOverride: '/opt/custom/claude-bin',
      extraEnv: { ANTHROPIC_BASE_URL: 'https://proxy.example.test' },
    });
    const ccCustom = await ccAdapter.openSession({
      artifact: ccArtifact,
      cwd: workspaceRoot,
      sessionMode: 'custom-partner',
    });
    cleanupQueue.push(() => ccMain.close(), () => ccCustom.close());

    assert.equal(ccMock.spawnSpecs[0]?.command, '/opt/custom/claude-bin');
    assert.equal(ccMock.spawnSpecs[0]?.env?.ANTHROPIC_BASE_URL, 'https://proxy.example.test');
    assert.equal(ccMock.spawnSpecs[0]?.args.includes('--system-prompt'), false);
    assert.equal(ccMock.spawnSpecs[0]?.args.includes('--system-prompt-file'), false);
    assert.equal(ccMock.spawnSpecs[0]?.args.includes('--tools'), false);
    assert.equal(ccMock.spawnSpecs[0]?.args.includes('--plugin-dir'), false);

    assert.equal(readArgValue(ccMock.spawnSpecs[1]?.args ?? [], '--system-prompt-file'), ccArtifact.systemPromptFile);
    assert.equal(ccMock.spawnSpecs[1]?.args.includes('--system-prompt'), false);
    assert.equal(readArgValue(ccMock.spawnSpecs[1]?.args ?? [], '--tools'), ccArtifact.snapshot.allowedNativeTools.join(','));
    assert.equal(readArgValue(ccMock.spawnSpecs[1]?.args ?? [], '--plugin-dir'), ccArtifact.compiledPluginDir);
  });

  it('handles 4-tier permissionMode across Claude, AGY configOptions/fallback, and broker session.configure', async () => {
    const { root, partnerDir, workspaceRoot } = createTempSandbox();
    const ccArtifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const agyArtifact = await new AgyPartnerCompiler().compile({ partnerDir, workspaceRoot });

    const expectedWire: Record<SessionPermissionMode, string> = {
      default: 'default',
      'accept-edits': 'acceptEdits',
      auto: 'auto',
      bypass: 'default',
    };
    const ccMock = createMockClaudeFactory();
    const ccAdapter = new ClaudeCodeHarnessAdapter({ transportFactory: ccMock.factory });
    for (const mode of Object.keys(expectedWire) as SessionPermissionMode[]) {
      const h = await ccAdapter.openSession({ artifact: ccArtifact, cwd: workspaceRoot, permissionMode: mode });
      const args = ccMock.spawnSpecs.at(-1)?.args ?? [];
      assert.equal(readArgValue(args, '--permission-mode'), expectedWire[mode]);
      assert.equal(args.includes('--dangerously-skip-permissions'), false);
      ccMock.emitFrame({
        type: 'control_request',
        request_id: `req-${mode}`,
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' }, tool_use_id: `tu-${mode}` },
      });
      const lastSent = ccMock.sentFrames.at(-1) as { response?: { response?: { behavior?: string } } } | undefined;
      if (mode === 'bypass') assert.equal(lastSent?.response?.response?.behavior, 'allow');
      else assert.notEqual(lastSent?.response?.response?.behavior, 'allow');
      await h.close();
    }

    const agyConfigMock = createMockAgyFactory([
      { id: 'cfg-mode', category: 'mode' },
      { id: 'cfg-thought', category: 'thought_level' },
    ]);
    const agyHandle = await new AgyHarnessAdapter({ transportFactory: agyConfigMock.factory }).openSession({
      artifact: agyArtifact,
      cwd: workspaceRoot,
      permissionMode: 'accept-edits',
      effortLevel: 'high',
    });
    cleanupQueue.push(() => agyHandle.close());
    assert.deepEqual(
      agyConfigMock.requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params),
      [
        { sessionId: 'agy-ext-6b', configId: 'cfg-mode', value: 'default' },
        { sessionId: 'agy-ext-6b', configId: 'cfg-thought', value: 'high' },
      ],
    );
    await agyHandle.updateSessionConfig({ permissionMode: 'bypass', effortLevel: 'max', model: 'gemini-4-carbon-pro' });
    assert.deepEqual(
      agyConfigMock.requests.slice(-3),
      [
        { method: 'session/set_config_option', params: { sessionId: 'agy-ext-6b', configId: 'cfg-mode', value: 'default' } },
        { method: 'session/set_config_option', params: { sessionId: 'agy-ext-6b', configId: 'cfg-thought', value: 'max' } },
        { method: 'session/set_model', params: { sessionId: 'agy-ext-6b', modelId: 'gemini-4-carbon-pro' } },
      ],
    );
    const permRes = await agyConfigMock.invokePermission({
      toolCall: { title: 'run_command' },
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
    });
    assert.deepEqual(permRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const agyFallbackMock = createMockAgyFactory();
    const agyFallback = await new AgyHarnessAdapter({ transportFactory: agyFallbackMock.factory }).openSession({
      artifact: agyArtifact,
      cwd: workspaceRoot,
      permissionMode: 'auto',
    });
    cleanupQueue.push(() => agyFallback.close());
    assert.deepEqual(
      agyFallbackMock.requests.find((r) => r.method === 'session/set_mode')?.params,
      { sessionId: 'agy-ext-6b', modeId: 'auto' },
    );

    const stateDir = path.join(root, 'broker-state');
    const logPath = path.join(root, 'claude-stdin.ndjson');
    const fakeClaude = createFakeClaudeConfigScript(root, logPath);
    let brokerClient: SessionRunnerBrokerClient | undefined;
    try {
      brokerClient = await ensureSessionRunnerBroker({ stateDir, connectTimeoutMs: 5_000 });

      const brokerHandle = await brokerClient.openSession({
        daemonSessionId: 'broker-cfg-1',
        artifact: ccArtifact,
        cwd: root,
        binaryPathOverride: fakeClaude,
        ultracode: true,
        effortLevel: 'high',
      });
      await brokerHandle.updateSessionConfig({ effortLevel: 'max', model: 'claude-opus-4-5', permissionMode: 'auto' });

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').trim().split('\n').length >= 3) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(logPath), true, `Expected ${logPath} to be created before timeout`);
      const frames = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { request: Record<string, unknown> });
      assert.deepEqual(frames.map((f) => f.request), [
        { subtype: 'apply_flag_settings', settings: { ultracode: true, effortLevel: 'max' } },
        { subtype: 'set_model', model: 'claude-opus-4-5' },
        { subtype: 'set_permission_mode', mode: 'auto' },
      ]);
    } finally {
      await safeShutdownBrokerClients([brokerClient]);
      terminateBrokerFromStateDir(stateDir);
    }
  });

  it('forwards --agents roster in both main-agent and custom-partner Claude sessions when agentsRosterFile is present', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const baseArtifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const rosterPath = path.join(workspaceRoot, '.mbot', 'runtime', 'claude', 'rosters', 'research-auditor.json');
    fs.mkdirSync(path.dirname(rosterPath), { recursive: true });
    fs.writeFileSync(rosterPath, JSON.stringify({ peer: { description: 'Peer', prompt: 'Hi', tools: ['Read'], model: 'sonnet', mcpServers: ['mbot-runtime'] } }), 'utf8');
    const artifact = { ...baseArtifact, agentsRosterFile: rosterPath };

    const customHandle = await adapter.openSession({ sessionId: 'cc-roster-custom', artifact, cwd: workspaceRoot, sessionMode: 'custom-partner' });
    const mainHandle = await adapter.openSession({ sessionId: 'cc-roster-main', artifact, cwd: workspaceRoot, sessionMode: 'main-agent' });
    cleanupQueue.push(() => customHandle.close(), () => mainHandle.close());

    assert.equal(readArgValue(mock.spawnSpecs[0]?.args ?? [], '--agents'), rosterPath);
    assert.equal(readArgValue(mock.spawnSpecs[0]?.args ?? [], '--system-prompt-file'), artifact.systemPromptFile);
    assert.equal(readArgValue(mock.spawnSpecs[1]?.args ?? [], '--agents'), rosterPath);
    assert.equal(mock.spawnSpecs[1]?.args.includes('--system-prompt-file'), false);
  });
});
