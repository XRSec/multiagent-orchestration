/**
 * Purpose: Integration & unit tests for Track T143: (1) B2 mid-session model upgrade AGY account rebinding and (2) 3.2 stdio MCP self-exec-blocked guard.
 * Context: Verifies Pro->Ultra gemini-4-neon rebinding (live, cold, Smart Route, least-busy, non-ready), compatible sticky retention, and SelfExecBlockedError enforcement.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t143-model-upgrade-rebind-and-mcp-self-exec.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SELF_EXEC_BLOCKED_CODE,
  SelfExecBlockedError,
  StdioMcpPool,
  assertNotSelfExecMcpCommand,
  isSelfExecMcpCommand,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  RuntimeMcpBinding,
  StdioMcpServerSpec,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  type AgyAccountMetadataRecord,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { isPreferredAccountAllowedForModel } from '../src/engines/agy-account-allocation.ts';
import { createRuntimeMcpLazyResolver, resolveRuntimeMcpHostContext } from '../src/orchestrator/runtime-mcp-rebind.ts';
import { updateConversationSessionsConfig } from '../src/orchestrator/scope-session-lifecycle.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeSandbox(prefix = 'mbot-t143-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: '', token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

function writePartnerFixture(partnersRootDir: string, partnerId = 'coder', defaultModel = 'gemini-4-hydrogen'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: 'Coder',
      description: 'Writes code cleanly',
      defaultHarness: 'agy',
      modelTier: 'pro',
      defaultModel,
      nativeTools: [],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '# Coder\nSolve tasks cleanly.\n', 'utf8');
}

function createScriptedAgyRig(proAccountRef?: { id?: string }) {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const closedSessionIds: string[] = [];
  const sentPrompts: Array<{ sessionId: string; text: string; accountDir?: string }> = [];
  let seqSeed = 0;

  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const idx = ++seqSeed;
      const sessionId = `t143_sess_${idx}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const accountDir = request.extraEnv?.ANTIGRAVITY_CLI_HOME;
      let activeModel = request.modelOverride;
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: request.resumeExternalSessionId ?? `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness: 'agy', cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          sentPrompts.push({ sessionId, text, accountDir });
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({ kind: 'turn_started', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, promptText: text });
            const isProHandle = Boolean(proAccountRef?.id && accountDir?.includes(proAccountRef.id));
            if (isProHandle && /neon/i.test(activeModel ?? '')) {
              state = 'idle';
              emit({
                kind: 'turn_error', sessionId, partnerId: request.artifact.partnerId,
                timestamp: new Date().toISOString(), turnId: tid,
                code: 'AGY_EXECUTOR_ERROR', message: 'failed to construct executor: plan model not specified',
              });
              return;
            }
            state = 'idle';
            emit({ kind: 'text_delta', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, delta: `ok:${activeModel ?? 'default'}` });
            emit({ kind: 'turn_completed', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig(patch) {
          if (patch.model) activeModel = patch.model;
        },
        async abort() { state = 'idle'; },
        async close() {
          state = 'closed';
          closedSessionIds.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests, closedSessionIds, sentPrompts };
}

function makeAccountRecord(overrides: Partial<AgyAccountMetadataRecord> & { id: string }): AgyAccountMetadataRecord {
  const now = new Date().toISOString();
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    email: overrides.email ?? `${overrides.id}@example.com`,
    fingerprint: overrides.fingerprint ?? `fp_${overrides.id}`,
    subscriptionTier: overrides.subscriptionTier ?? 'Google AI Ultra',
    plan: overrides.plan,
    modelWeights: overrides.modelWeights,
    paused: overrides.paused ?? false,
    loggedOut: overrides.loggedOut ?? false,
    weight: overrides.weight ?? 1,
    concurrencyLimit: overrides.concurrencyLimit ?? null,
    verificationRequired: overrides.verificationRequired ?? false,
    verificationUrl: overrides.verificationUrl ?? null,
    quotaGroups: overrides.quotaGroups ?? [],
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Track T143 (B2): Mid-Session Model Upgrade AGY Account Rebinding', () => {
  it('rebinds live Pro handle & sticky agyAccountId to Ultra when upgrading to gemini-4-neon even under least-busy default strategy', async () => {
    const sb = makeSandbox('mbot-t143-b2-live-');
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-hydrogen');
    const proRef: { id?: string } = {};
    const rig = createScriptedAgyRig(proRef);
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true, killSessions: true }));
    await daemon.start();

    const pool = daemon.service.engineService.agyAccountPool;
    const studentPro = pool.upsertImportedAccount(
      { token: makeToken('1//0pro', 'pro@example.com'), subscriptionTier: 'Google AI Student Pro', label: 'StudentPro' },
      { setDefault: true },
    ).account;
    proRef.id = studentPro.id;
    const ultra = pool.upsertImportedAccount(
      { token: makeToken('1//0ultra', 'ultra@example.com'), subscriptionTier: 'Google AI Ultra', label: 'Ultra' },
    ).account;
    // Explicitly test default non-model-weighted strategy ('least-busy') where default is StudentPro
    pool.updateAllocations({
      strategy: 'least-busy',
      accounts: [
        { id: studentPro.id, plan: 'student-pro' },
        { id: ultra.id, plan: 'ultra' },
      ],
    });

    await daemon.service.createConversation({
      id: 'conv_t143_live', kind: 'dm', title: 'Live Upgrade', cwd: sb.root,
      partnerIds: ['coder'], modelOverride: 'gemini-4-hydrogen',
    });

    const turn1 = await daemon.service.sessionPool.dispatchAndWait({
      conversationId: 'conv_t143_live', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      promptText: 'Turn 1: keep context token T143-CTX-ALPHA', deliveryMode: 'queue',
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });
    assert.equal(turn1.replyText, 'ok:gemini-4-hydrogen');
    assert.equal(daemon.service.store.getPartnerScopeSession('conv_t143_live', null, 'coder')?.agyAccountId, studentPro.id);
    assert.equal(pool.getActiveLeases(studentPro.id), 1);

    // Upgrade mid-session to Ultra-only gemini-4-neon via runtime config
    await daemon.service.updateConversationRuntimeConfig('conv_t143_live', { modelOverride: 'gemini-4-neon' });
    const turn2 = await daemon.service.sessionPool.dispatchAndWait({
      conversationId: 'conv_t143_live', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      promptText: 'Turn 2: continue with gemini-4-neon', deliveryMode: 'queue',
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });

    assert.equal(turn2.replyText, 'ok:gemini-4-neon');
    assert.equal(rig.openRequests.length, 2);
    assert.equal(rig.openRequests[1].resumeExternalSessionId, undefined);
    assert.equal(rig.closedSessionIds.includes('t143_sess_1'), true);
    assert.equal(pool.getActiveLeases(studentPro.id), 0);
    assert.equal(pool.getActiveLeases(ultra.id), 1);
    const persisted = daemon.service.store.getPartnerScopeSession('conv_t143_live', null, 'coder');
    assert.equal(persisted?.agyAccountId, ultra.id);
  });

  it('rebinds persisted Pro scope to Ultra on Smart Route change and non-ready sticky account while preserving turn context', async () => {
    const sb = makeSandbox('mbot-t143-b2-cold-');
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-hydrogen');
    const rig = createScriptedAgyRig();
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true, killSessions: true }));
    await daemon.start();

    const pool = daemon.service.engineService.agyAccountPool;
    const studentPro = pool.upsertImportedAccount(
      { token: makeToken('1//0pro2', 'pro2@example.com'), subscriptionTier: 'Pixel Pro' },
      { setDefault: true },
    ).account;
    const ultra1 = pool.upsertImportedAccount(
      { token: makeToken('1//0u1', 'u1@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;
    const ultra2 = pool.upsertImportedAccount(
      { token: makeToken('1//0u2', 'u2@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;
    pool.updateAllocations({
      strategy: 'model-weighted',
      accounts: [
        { id: studentPro.id, plan: 'pixel-pro' },
        { id: ultra1.id, plan: 'ultra' },
        { id: ultra2.id, plan: 'ultra' },
      ],
    });

    daemon.service.sessionPool.smartRouteStore.upsertRoute({
      id: 'smart-auto',
      name: 'Smart Auto',
      strategy: 'ordered',
      sources: [{ engine: 'agy', modelId: 'gemini-4-hydrogen', tier: 'primary' }],
    });

    await daemon.service.createConversation({
      id: 'conv_t143_smart', kind: 'dm', title: 'Smart Upgrade', cwd: sb.root,
      partnerIds: ['coder'], modelOverride: 'route:smart-auto',
    });
    const r1 = await daemon.service.postMessage({
      conversationId: 'conv_t143_smart',
      content: 'Remember context anchor CTX-9981',
    });
    assert.equal(r1.dispatches.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const firstSession = daemon.service.store.getPartnerScopeSession('conv_t143_smart', null, 'coder');
    assert.equal(firstSession?.agyAccountId, studentPro.id);

    // Close live handle (idle release) leaving persisted partner_thread_sessions pointing to studentPro
    await daemon.service.sessionPool.closeScopeSession(firstSession!.scopeKey);

    // Update Smart Route target to Ultra-only gemini-4-neon
    daemon.service.sessionPool.smartRouteStore.upsertRoute({
      id: 'smart-auto',
      name: 'Smart Auto',
      strategy: 'ordered',
      sources: [{ engine: 'agy', modelId: 'gemini-4-neon', tier: 'primary' }],
    });

    const upgraded = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'conv_t143_smart', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
    });
    assert.ok(upgraded.agyAccountId === ultra1.id || upgraded.agyAccountId === ultra2.id);
    assert.equal(upgraded.modelOverride, 'gemini-4-neon');
    assert.equal(rig.openRequests.at(-1)?.resumeExternalSessionId, undefined);
    // Prior chat messages & blackboard entries remain intact for context continuity
    const history = daemon.service.store.listMessages({ conversationId: 'conv_t143_smart', threadId: null, limit: 20 });
    assert.equal(history.some((m) => m.content.includes('CTX-9981')), true);

    // Now pause the bound Ultra account while session is live and verify non-ready sticky rebind
    const boundUltra = upgraded.agyAccountId!;
    const expectedOtherUltra = boundUltra === ultra1.id ? ultra2.id : ultra1.id;
    pool.updateAccount(boundUltra, { paused: true });

    const reselected = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'conv_t143_smart', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
    });
    assert.equal(reselected.agyAccountId, expectedOtherUltra);
    assert.equal(pool.getActiveLeases(boundUltra), 0);
    assert.equal(pool.getActiveLeases(expectedOtherUltra), 1);
  });

  it('retains compatible sticky account across compatible model switches and enforces eligibility in isPreferredAccountAllowedForModel', async () => {
    const pixel = makeAccountRecord({ id: 'pixel', plan: 'pixel-pro' });
    const ultra = makeAccountRecord({ id: 'ultra', plan: 'ultra' });
    assert.equal(isPreferredAccountAllowedForModel(pixel, [ultra], 'gemini-4-hydrogen'), false);
    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel, ultra], 'gemini-4-hydrogen'), true);
    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel, ultra], 'gemini-4-neon'), false);
    assert.equal(isPreferredAccountAllowedForModel(pixel, [pixel], 'gemini-4-neon'), true);

    const sb = makeSandbox('mbot-t143-b2-compat-');
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-hydrogen');
    const rig = createScriptedAgyRig();
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true, killSessions: true }));
    await daemon.start();

    const pool = daemon.service.engineService.agyAccountPool;
    const studentPro = pool.upsertImportedAccount(
      { token: makeToken('1//0pro3', 'pro3@example.com'), subscriptionTier: 'Student Pro' },
      { setDefault: true },
    ).account;
    const ultraAcc = pool.upsertImportedAccount(
      { token: makeToken('1//0ultra3', 'ultra3@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;
    pool.updateAllocations({
      strategy: 'model-weighted',
      accounts: [
        { id: studentPro.id, plan: 'student-pro' },
        { id: ultraAcc.id, plan: 'ultra' },
      ],
    });

    await daemon.service.createConversation({
      id: 'conv_t143_compat', kind: 'dm', title: 'Compatible Sticky', cwd: sb.root,
      partnerIds: ['coder'], modelOverride: 'gemini-4-hydrogen',
    });
    const s1 = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'conv_t143_compat', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
    });
    assert.equal(s1.agyAccountId, studentPro.id);

    // Compatible switch within hydrogen bucket keeps the live handle & sticky account intact
    await daemon.service.updateConversationRuntimeConfig('conv_t143_compat', { modelOverride: 'gemini-4-flash' });
    const s2 = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'conv_t143_compat', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
    });
    assert.equal(s2, s1);
    assert.equal(s2.agyAccountId, studentPro.id);
    assert.equal(rig.openRequests.length, 1);

    // updateConversationSessionsConfig resets immediately when engineService & store are supplied and model is incompatible
    let closedKey = '';
    const sessions = new Map([[s2.scopeKey, s2]]);
    await updateConversationSessionsConfig({
      sessions,
      activeRouteTargets: new Map(),
      conversationId: 'conv_t143_compat',
      patch: { model: 'gemini-4-neon' },
      resetSessions: false,
      engineService: daemon.service.engineService,
      store: daemon.service.store,
      closeScopeSession: async (k) => {
        closedKey = k;
        await daemon.service.sessionPool.closeScopeSession(k);
      },
    });
    assert.equal(closedKey, s2.scopeKey);
    const clearedRow = daemon.service.store.getPartnerScopeSession('conv_t143_compat', null, 'coder');
    assert.equal(clearedRow?.agyAccountId, null);
    assert.equal(clearedRow?.externalSessionId, undefined);
  });
});

describe('Track T143 (3.2): Local Stdio MCP self-exec-blocked Anti-Recursion Guard', () => {
  it('blocks recursive launches of MBot host binary, symlinks, Tauri binaries, process.execPath, and daemon/broker CLIs', () => {
    const sb = makeSandbox('mbot-t143-selfexec-');
    const hostBin = path.join(sb.root, 'MBotHostBinary');
    fs.writeFileSync(hostBin, '#!/bin/sh\necho host\n', { mode: 0o755 });
    const hostSymlink = path.join(sb.root, 'mcp-wrapper-link');
    fs.symlinkSync(hostBin, hostSymlink);

    const cliScript = path.join(sb.root, 'packages/daemon-server/src/cli.ts');
    fs.mkdirSync(path.dirname(cliScript), { recursive: true });
    fs.writeFileSync(cliScript, 'console.log("daemon");\n', 'utf8');
    const cliSymlink = path.join(sb.root, 'daemon-link.ts');
    fs.symlinkSync(cliScript, cliSymlink);

    const prevEnv = process.env.MBOT_HOST_BINARY_PATH;
    process.env.MBOT_HOST_BINARY_PATH = hostBin;
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.MBOT_HOST_BINARY_PATH;
      else process.env.MBOT_HOST_BINARY_PATH = prevEnv;
    });

    const blockedVectors: Array<[string, string[]]> = [
      [hostBin, []],
      [hostSymlink, ['--stdio']],
      ['mbot-desktop', []],
      ['/Applications/MBot.app/Contents/MacOS/MBot', ['--workspace', sb.root]],
      ['MBot.exe', []],
      [process.execPath, []],
      [process.execPath, ['--inspect']],
      ['node', [cliScript, '--workspace', sb.root]],
      ['node', [cliSymlink]],
      ['bun', ['run', 'packages/agent-bridge/src/broker/cli.ts', '--state-dir', '.mbot']],
      [cliScript, []],
    ];

    for (const [cmd, args] of blockedVectors) {
      assert.equal(isSelfExecMcpCommand(cmd, args), true, `Expected blocked: ${cmd} ${args.join(' ')}`);
      assert.throws(
        () => assertNotSelfExecMcpCommand(cmd, args),
        (err: unknown) => err instanceof SelfExecBlockedError && err.code === SELF_EXEC_BLOCKED_CODE,
        `Expected SelfExecBlockedError for ${cmd} ${args.join(' ')}`,
      );
    }

    // Explicit packaged hostContext.execPath is also blocked even with arbitrary flags
    assert.throws(
      () => assertNotSelfExecMcpCommand('/opt/MBot/custom-host', ['--run'], { execPath: '/opt/MBot/custom-host' }),
      (err: unknown) => err instanceof SelfExecBlockedError && err.code === SELF_EXEC_BLOCKED_CODE,
    );
  });

  it('allows legitimate external Node/Bun/Python/npx MCP servers and explicit MCP subcommand flags', () => {
    const sb = makeSandbox('mbot-t143-allow-');
    const externalMcp = path.join(sb.root, 'external-mcp-server.mjs');
    fs.writeFileSync(externalMcp, 'console.log("mcp");\n', 'utf8');

    const allowedVectors: Array<[string, string[]]> = [
      [process.execPath, [externalMcp]],
      ['node', [externalMcp, '--stdio']],
      ['bun', ['run', '/opt/mcp/weather-server.ts']],
      ['npx', ['-y', '@modelcontextprotocol/server-filesystem', sb.root]],
      ['python3', ['-m', 'mcp_server_sqlite', '--db-path', path.join(sb.root, 'data.db')]],
      ['node', ['packages/daemon-server/src/cli.ts', '--mcp-server']],
      ['node', ['packages/agent-bridge/src/broker/cli.ts', 'mcp-server']],
    ];

    for (const [cmd, args] of allowedVectors) {
      assert.equal(isSelfExecMcpCommand(cmd, args), false, `Expected allowed: ${cmd} ${args.join(' ')}`);
      assert.doesNotThrow(() => assertNotSelfExecMcpCommand(cmd, args));
    }
  });

  it('blocks self-exec in StdioMcpPool before child spawn and wires hostContext via runtime-mcp-rebind', async () => {
    const sb = makeSandbox('mbot-t143-pool-');
    const hostBin = path.join(sb.root, 'fake-host-bin');
    fs.writeFileSync(hostBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const externalScript = path.join(sb.root, 'echo-mcp.mjs');
    fs.writeFileSync(
      externalScript,
      [
        'import readline from "node:readline";',
        'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25" } }) + "\\n");',
        '  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping_ext" }] } }) + "\\n");',
        '});',
      ].join('\n'),
      'utf8',
    );

    const pool = new StdioMcpPool({ idleTimeoutMs: 5_000 });
    cleanups.push(() => pool.dispose());

    // Propagate hostContext the same way createRuntimeMcpLazyResolver does
    const resolvedCtx = resolveRuntimeMcpHostContext({
      workspaceRoot: sb.root,
      mcpHostContext: { hostBinaryPath: hostBin },
    });
    const fakeLazyDeps = {
      store: { listPartnerScopeSessions: () => [] } as never,
      registry: {} as never,
      runtimeMcpHost: { stdioPool: pool } as never,
      workspaceRoot: sb.root,
      mcpHostContext: resolvedCtx,
    };
    createRuntimeMcpLazyResolver(fakeLazyDeps);

    const blockedSpec: StdioMcpServerSpec = { type: 'stdio', command: hostBin, args: [] };
    const blockedBinding: RuntimeMcpBinding = {
      name: 'recursive_self', transport: 'stdio', effectiveSpec: blockedSpec, warmedUp: false, fallbackUsed: false,
    };
    await assert.rejects(
      () => pool.listTools(blockedBinding, 2_000),
      (err: unknown) => err instanceof SelfExecBlockedError && err.code === SELF_EXEC_BLOCKED_CODE,
    );

    const validSpec: StdioMcpServerSpec = { type: 'stdio', command: process.execPath, args: [externalScript] };
    const validBinding: RuntimeMcpBinding = {
      name: 'external_echo', transport: 'stdio', effectiveSpec: validSpec, warmedUp: false, fallbackUsed: false,
    };
    const tools = await pool.listTools(validBinding, 5_000);
    assert.deepEqual(tools.map((t) => t.name), ['ping_ext']);
  });
});
