/**
 * Purpose: Comprehensive unit and broker integration tests for Antigravity CLI 1.5.28 alignment (Pillars 1-4).
 * Context: Verifies AGY auth diagnostics, native session/fork, silent-stop guard, MCP deduplication, and model fallback detection.
 * Exports/Usage: Executed via `node --test tests/agy-1528-alignment.test.ts` or `npm --prefix packages/agent-bridge test`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_NATIVE_FORK_UNSUPPORTED_CODE,
  AGY_SILENT_EMPTY_STOP_CODE,
  AGY_SILENT_STOP_CONTINUATION_PROMPT,
  AcpRpcError,
  AgyAuthError,
  AgyHarnessAdapter,
  MAX_MCP_CONFIG_BYTES,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createDefaultBuiltInArtifact,
  dedupeAgyHttpMcpServers,
  detectAgyModelFallback,
  extractAgyAuthDiagnostics,
  isTransientAgyAuthRaceError,
  loadNativeAgyHttpMcpServers,
  parseAgyForkCapabilities,
  type AcpTransport,
  type AcpTransportFactory,
  type CompiledPartnerArtifact,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import { terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) await task();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAgyArtifactWithHttpMcp(servers: Array<{ name: string; url: string }>): CompiledPartnerArtifact {
  const base = createDefaultBuiltInArtifact({ partnerId: 'agy-1528', harness: 'agy', harnessModel: 'gemini-4-hydrogen-high' });
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      resolvedMcpServers: servers.map((srv, idx) => ({
        name: srv.name,
        source: 'shared',
        transport: 'http',
        spec: { type: 'http', url: srv.url, warmup: false },
        configSha256: `sha-${idx}`,
      })),
    },
  };
}

function createScriptedAgyFactory(
  handler: (
    method: string,
    params: unknown,
    emitNotification: (method: string, params: unknown) => void,
  ) => Promise<unknown> | unknown,
): { factory: AcpTransportFactory; requests: Array<{ method: string; params: unknown }> } {
  const requests: Array<{ method: string; params: unknown }> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  const emitNotification = (method: string, params: unknown) => {
    for (const fn of [...listeners]) fn(method, params);
  };
  const factory: AcpTransportFactory = async () => ({
    request: async <T>(method: string, params?: unknown): Promise<T> => {
      requests.push({ method, params });
      return (await handler(method, params, emitNotification)) as T;
    },
    notify: async () => {},
    onNotification: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onServerRequest: () => {},
    close: async () => {},
  } satisfies AcpTransport);
  return { factory, requests };
}

describe('Pillar 1: AGY ACP auth diagnostics and secret sanitization', () => {
  it('classifies invalid_rapt, invalid_grant, adc_missing, token_expired, auth_rejected and ignores non-auth errors', () => {
    const rapt = extractAgyAuthDiagnostics(
      new AcpRpcError(-32000, 'Authentication required', {
        error: { reason: 'invalid_rapt', details: { verificationUrl: 'https://accounts.google.com/reauth?rapt=ok' } },
      }),
    );
    assert.equal(rapt?.reauthKind, 'invalid_rapt');
    assert.equal(rapt?.code, 'AGY_AUTH_INVALID_RAPT');
    assert.equal(rapt?.requiresReauth, true);
    assert.equal(rapt?.verificationUrl, 'https://accounts.google.com/reauth?rapt=ok');

    const grant = extractAgyAuthDiagnostics(
      new AcpRpcError(-32000, 'Authentication required', {
        error: 'invalid_grant',
        error_description: 'Token has been expired or revoked: 1//09secretRefreshToken_ABC ya29.a0SecretAccessToken Bearer tok_secret access_token=secret123',
      }),
    );
    assert.equal(grant?.reauthKind, 'invalid_grant');
    assert.equal(grant?.code, 'AGY_AUTH_INVALID_GRANT');
    assert.equal(grant?.message.includes('1//09secret'), false);
    assert.equal(grant?.message.includes('ya29.a0Secret'), false);
    assert.equal(grant?.message.includes('tok_secret'), false);
    assert.equal(grant?.message.includes('secret123'), false);
    assert.equal(grant?.message.includes('[REDACTED_REFRESH_TOKEN]'), true);

    const adc = extractAgyAuthDiagnostics(new Error('Could not load the default credentials (adc_missing)'));
    assert.equal(adc?.reauthKind, 'adc_missing');
    assert.equal(adc?.code, 'AGY_AUTH_ADC_MISSING');

    const expired = extractAgyAuthDiagnostics(new AcpRpcError(-32000, 'OAuth token expired'));
    assert.equal(expired?.reauthKind, 'token_expired');

    const rejected = extractAgyAuthDiagnostics(new AcpRpcError(-32000, 'Auth rejected', { reason: 'auth_rejected' }));
    assert.equal(rejected?.reauthKind, 'auth_rejected');

    assert.equal(extractAgyAuthDiagnostics(new AcpRpcError(-32601, 'Method not found')), undefined);
    assert.equal(extractAgyAuthDiagnostics(new Error('ENOENT: missing binary')), undefined);
  });

  it('retries only transient -32000 auth races and fails fast on genuine re-auth errors', async () => {
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32000, 'Authentication required')), true);
    assert.equal(isTransientAgyAuthRaceError(new Error('Authentication required')), true);
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32000, 'Authentication required', { reason: 'invalid_rapt' })), false);
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32000, 'Authentication required', { error: 'invalid_grant' })), false);
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32000, 'Could not load the default credentials')), false);
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32000, 'OAuth token expired')), false);
    assert.equal(isTransientAgyAuthRaceError(new AcpRpcError(-32601, 'Method not found')), false);

    let resumeCalls = 0;
    let loadCalls = 0;
    const mock = createScriptedAgyFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/resume') {
        resumeCalls += 1;
        throw new AcpRpcError(-32000, 'Authentication required', {
          reason: 'invalid_rapt',
          verificationUrl: 'https://accounts.google.com/rapt',
          refresh_token: '1//09leakedToken',
        });
      }
      if (method === 'session/load') loadCalls += 1;
      return {};
    });
    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory, authRetryDelaysMs: [1, 1, 1] });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' });

    await assert.rejects(
      () => adapter.openSession({ resumeExternalSessionId: 'ext-1', artifact, cwd: process.cwd() }),
      (err: unknown) => {
        assert.ok(err instanceof AgyAuthError);
        assert.equal(err.reauthKind, 'invalid_rapt');
        assert.equal(err.reauthRequired, true);
        assert.equal(err.diagnostics.verificationUrl, 'https://accounts.google.com/rapt');
        assert.equal(err.message.includes('1//09leakedToken'), false);
        return true;
      },
    );
    assert.equal(resumeCalls, 1);
    assert.equal(loadCalls, 0);
  });

  it('attaches structured authDiagnostics and reauthKind to turn_error on mid-turn auth failure', async () => {
    const mock = createScriptedAgyFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-turn-auth' };
      if (method === 'session/prompt') {
        throw new AcpRpcError(-32000, 'Token revoked ya29.secretTok', { error: 'invalid_grant' });
      }
      return {};
    });
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanupQueue.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    await assert.rejects(() => handle.sendPrompt({ turnId: 't-auth-fail', text: 'hello' }), AgyAuthError);
    const turnErr = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.ok(turnErr);
    assert.equal(turnErr.code, 'AGY_AUTH_INVALID_GRANT');
    assert.equal(turnErr.reauthRequired, true);
    assert.equal(turnErr.reauthKind, 'invalid_grant');
    assert.equal(turnErr.authDiagnostics?.reauthKind, 'invalid_grant');
    assert.equal(turnErr.message.includes('ya29.secretTok'), false);
  });
});

describe('Pillar 2 & Pillar 4: native ACP session/fork, acpMessageId, and model fallback detection', () => {
  it('parses forkCapabilities and detects model fallback across result shapes', () => {
    assert.deepEqual(
      parseAgyForkCapabilities({
        agentCapabilities: { sessionCapabilities: { fork: {} } },
        agentInfo: { version: '1.5.28' },
      }),
      { supportsNativeFork: true, supportsTurnLevelFork: true },
    );
    assert.deepEqual(
      parseAgyForkCapabilities({
        agentCapabilities: { session_capabilities: { fork: {} } },
        agent_info: { version: '1.5.25' },
      }),
      { supportsNativeFork: true, supportsTurnLevelFork: false },
    );
    assert.deepEqual(parseAgyForkCapabilities({ agentCapabilities: {} }), {
      supportsNativeFork: false,
      supportsTurnLevelFork: false,
    });

    assert.equal(detectAgyModelFallback('gemini-4-hydrogen-high', { models: { currentModelId: 'GEMINI-4-HYDROGEN-HIGH' } }), undefined);
    const fb1 = detectAgyModelFallback('gemini-4-hydrogen-high', { models: { currentModelId: 'gemini-4-carbon-medium' } });
    assert.equal(fb1?.requestedModelId, 'gemini-4-hydrogen-high');
    assert.equal(fb1?.resolvedModelId, 'gemini-4-carbon-medium');

    const fb2 = detectAgyModelFallback('gemini-4-hydrogen-high', {
      configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-flash' }],
    });
    assert.equal(fb2?.resolvedModelId, 'gemini-4-flash');
  });

  it('uses session/fork for latest & turn-level openSession, throws AGY_NATIVE_FORK_UNSUPPORTED when missing, and captures acpMessageId', async () => {
    const mock = createScriptedAgyFactory((method, params, emit) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { fork: {} } },
          agentInfo: { version: '1.5.28' },
        };
      }
      if (method === 'session/fork') {
        const p = params as { _meta?: { air?: { fork?: { messageId?: string } } } };
        return {
          sessionId: p._meta?.air?.fork?.messageId ? 'ext-fork-turn-1' : 'ext-fork-latest-1',
          models: { currentModelId: 'gemini-4-carbon-medium' },
        };
      }
      if (method === 'session/set_config_option') {
        throw new AcpRpcError(-32601, 'set_config_option unsupported');
      }
      if (method === 'session/set_model') {
        return { models: { currentModelId: 'gemini-4-carbon-medium' } };
      }
      if (method === 'session/prompt') {
        const p = params as { sessionId: string };
        emit('session/update', {
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'acp-msg-101', content: { text: 'Forked answer.' } },
        });
        return { stopReason: 'end_turn', messageId: 'acp-msg-102' };
      }
      return {};
    });

    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy', harnessModel: 'gemini-4-hydrogen-high' });

    const turnForkHandle = await adapter.openSession({
      resumeExternalSessionId: 'ext-source-1',
      forkSession: true,
      forkAtMessageId: 'msg-42',
      artifact,
      cwd: process.cwd(),
    });
    cleanupQueue.push(() => turnForkHandle.close());
    assert.equal(turnForkHandle.externalSessionId, 'ext-fork-turn-1');
    assert.deepEqual(turnForkHandle.forkCapabilities, { supportsNativeFork: true, supportsTurnLevelFork: true });
    assert.equal(turnForkHandle.modelFallbackNotice?.resolvedModelId, 'gemini-4-carbon-medium');
    assert.equal(mock.requests.some((r) => r.method === 'session/resume' || r.method === 'session/load'), false);

    const forkReq = mock.requests.find((r) => r.method === 'session/fork');
    assert.deepEqual((forkReq?.params as { _meta?: unknown })._meta, { air: { fork: { messageId: 'msg-42' } } });

    const events: NormalizedTurnEvent[] = [];
    turnForkHandle.subscribe((e) => events.push(e));
    await turnForkHandle.sendPrompt({ turnId: 't-fork', text: 'Continue from turn' });
    const completed = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed');
    assert.equal(completed?.acpMessageId, 'acp-msg-102');
    assert.equal(completed?.modelFallbackNotice?.resolvedModelId, 'gemini-4-carbon-medium');

    // Direct forkExternalSession does not mutate handle.externalSessionId
    const latestFork = await turnForkHandle.forkExternalSession!({ sourceExternalSessionId: 'ext-source-1' });
    assert.equal(latestFork.externalSessionId, 'ext-fork-latest-1');
    assert.equal(latestFork.mode, 'native-latest');
    assert.equal(turnForkHandle.externalSessionId, 'ext-fork-turn-1');

    // Unsupported native fork throws AGY_NATIVE_FORK_UNSUPPORTED
    const unsupportedMock = createScriptedAgyFactory((method) => (method === 'initialize' ? { protocolVersion: 1 } : {}));
    const unsupportedAdapter = new AgyHarnessAdapter({ transportFactory: unsupportedMock.factory });
    await assert.rejects(
      () => unsupportedAdapter.openSession({ resumeExternalSessionId: 'ext-source-1', forkSession: true, artifact, cwd: process.cwd() }),
      (err: Error & { code?: string }) => err.code === AGY_NATIVE_FORK_UNSUPPORTED_CODE,
    );
  });

  it('forwards forkCapabilities, modelFallbackNotice, forkAtMessageId, and session.fork through SessionRunnerBroker', async () => {
    const rootDir = createTempDir('mb-fork-broker-');
    const stateDir = path.join(rootDir, 'state');
    const mock = createScriptedAgyFactory((method, params, emit) => {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } }, agentInfo: { version: '1.5.28' } };
      }
      if (method === 'session/fork') {
        const p = params as { _meta?: { air?: { fork?: { messageId?: string } } } };
        return { sessionId: `forked-${p._meta?.air?.fork?.messageId ?? 'latest'}`, models: { currentModelId: 'gemini-4-carbon-medium' } };
      }
      if (method === 'session/set_config_option') {
        throw new AcpRpcError(-32601, 'set_config_option unsupported');
      }
      if (method === 'session/set_model') {
        return { models: { currentModelId: 'gemini-4-carbon-medium' } };
      }
      if (method === 'session/prompt') {
        emit('session/update', { sessionId: 'forked-msg-7', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'OK' } } });
        return { stopReason: 'end_turn', messageId: 'msg-8' };
      }
      return {};
    });

    const server = new SessionRunnerBrokerServer({
      stateDir,
      adapters: { agy: new AgyHarnessAdapter({ transportFactory: mock.factory }) },
    });
    let client: SessionRunnerBrokerClient | undefined;
    try {
      const discovery = await server.start();
      client = await SessionRunnerBrokerClient.connect(discovery);
      const artifact = createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy', harnessModel: 'gemini-4-hydrogen-high' });
      const handle = await client.openSession({
        daemonSessionId: 'broker-fork-1',
        resumeExternalSessionId: 'ext-base',
        forkSession: true,
        forkAtMessageId: 'msg-7',
        artifact,
        cwd: rootDir,
      });
      assert.equal(handle.externalSessionId, 'forked-msg-7');
      assert.deepEqual(handle.forkCapabilities, { supportsNativeFork: true, supportsTurnLevelFork: true });
      assert.equal(handle.modelFallbackNotice?.resolvedModelId, 'gemini-4-carbon-medium');

      const directFork = await handle.forkExternalSession!({ sourceExternalSessionId: 'ext-base', forkAtMessageId: 'msg-9' });
      assert.equal(directFork.externalSessionId, 'forked-msg-9');
      assert.equal(directFork.mode, 'native-turn');
      await handle.close();
    } finally {
      await client?.closeClientOnly().catch(() => {});
      await server.shutdown({ killSessions: true }).catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    }
  });
});

describe('Pillar 3: silent-stop continuation guard and native MCP deduplication', () => {
  it('retries once on whitespace/thinking-only end_turn, recovers when continuation outputs text, and leaves NO_REPLY untouched', async () => {
    let promptCalls = 0;
    const mock = createScriptedAgyFactory((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-silent-ok' };
      if (method === 'session/prompt') {
        promptCalls += 1;
        if (promptCalls === 1) {
          emit('session/update', { sessionId: 'ext-silent-ok', update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Thinking...' } } });
          emit('session/update', { sessionId: 'ext-silent-ok', update: { sessionUpdate: 'agent_message_chunk', content: { text: '   \n  ' } } });
          return { stopReason: 'end_turn' };
        }
        if (promptCalls === 2) {
          emit('session/update', { sessionId: 'ext-silent-ok', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Recovered answer.' } } });
          return { stopReason: 'end_turn' };
        }
        emit('session/update', { sessionId: 'ext-silent-ok', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'NO_REPLY' } } });
        return { stopReason: 'end_turn' };
      }
      return {};
    });

    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanupQueue.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    await handle.sendPrompt({ turnId: 't-recover', text: 'First turn' });
    assert.equal(promptCalls, 2);
    const promptReqs = mock.requests.filter((r) => r.method === 'session/prompt');
    assert.deepEqual((promptReqs[1]?.params as { prompt: Array<{ text: string }> }).prompt, [
      { type: 'text', text: AGY_SILENT_STOP_CONTINUATION_PROMPT },
    ]);
    assert.equal(events.filter((e) => e.kind === 'turn_started').length, 1);
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);

    await handle.sendPrompt({ turnId: 't-noreply', text: 'Second turn' });
    assert.equal(promptCalls, 3);
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 2);
  });

  it('emits AGY_SILENT_EMPTY_STOP turn_error if continuation retry still produces no text or tool calls', async () => {
    let promptCalls = 0;
    const mock = createScriptedAgyFactory((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-silent-fail' };
      if (method === 'session/prompt') {
        promptCalls += 1;
        emit('session/update', { sessionId: 'ext-silent-fail', update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Still thinking...' } } });
        return { stopReason: 'stop' };
      }
      return {};
    });
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanupQueue.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    await assert.rejects(
      () => handle.sendPrompt({ turnId: 't-empty-fail', text: 'Fail silently' }),
      (err: Error & { code?: string }) => err.code === AGY_SILENT_EMPTY_STOP_CODE,
    );
    assert.equal(promptCalls, 2);
    const errEv = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(errEv?.code, AGY_SILENT_EMPTY_STOP_CODE);
  });

  it('loads mcp_config.json safely and deduplicates HTTP/SSE MCP entries while preserving mbot-runtime and stdio', async () => {
    const geminiDir = createTempDir('mb-mcp-cfg-');
    const cfgDir = path.join(geminiDir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          Context7: { httpUrl: 'https://mcp.context7.com/mcp/' },
          'mbot-runtime': { url: 'http://127.0.0.1:9999/mcp' },
          local_stdio: { command: 'node', args: ['server.js'] },
        },
      }),
      'utf8',
    );

    const nativeServers = loadNativeAgyHttpMcpServers({ geminiDir });
    assert.equal(nativeServers.length, 2);

    const deduped = dedupeAgyHttpMcpServers(
      [
        { type: 'http', name: 'mbot-runtime', url: 'http://127.0.0.1:4100/mcp' },
        { type: 'http', name: 'context7', url: 'https://other.example/mcp' },
        { type: 'http', name: 'ctx7-alias', url: 'HTTPS://MCP.CONTEXT7.COM/mcp' },
        { type: 'http', name: 'custom-http', url: 'https://custom.example/mcp' },
        { type: 'stdio', name: 'Context7', command: 'npx', args: ['-y', 'ctx7'] },
      ],
      { geminiDir },
    );
    assert.deepEqual(
      deduped.map((e) => e.name),
      ['mbot-runtime', 'custom-http', 'Context7'],
    );

    // Oversized or malformed mcp_config.json degrades safely to []
    const badDir = createTempDir('mb-mcp-bad-');
    fs.mkdirSync(path.join(badDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(badDir, 'config', 'mcp_config.json'), '{bad json', 'utf8');
    assert.deepEqual(loadNativeAgyHttpMcpServers({ geminiDir: badDir }), []);
    fs.writeFileSync(path.join(badDir, 'config', 'mcp_config.json'), 'x'.repeat(MAX_MCP_CONFIG_BYTES + 10), 'utf8');
    assert.deepEqual(loadNativeAgyHttpMcpServers({ geminiDir: badDir }), []);

    // Adapter integration: session/new receives deduped mcpServers
    const mock = createScriptedAgyFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-dedupe-1' };
      return {};
    });
    const artifact = makeAgyArtifactWithHttpMcp([
      { name: 'mbot-runtime', url: 'http://127.0.0.1:4200/mcp' },
      { name: 'context7', url: 'https://mcp.context7.com/mcp' },
      { name: 'unique_api', url: 'https://unique.example/mcp' },
    ]);
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact,
      cwd: process.cwd(),
      geminiDir,
    });
    await handle.close();
    const newReq = mock.requests.find((r) => r.method === 'session/new')?.params as { mcpServers: Array<{ name: string }> };
    assert.deepEqual(newReq.mcpServers.map((s) => s.name), ['mbot-runtime', 'unique_api']);
  });
});

describe('Track T114 Pillar 3: post-attach session/set_model clears false-positive modelFallbackNotice', () => {
  it('clears speculative fallback notice when session/new returns default neon and session/set_model succeeds with empty {} ack', async () => {
    const mock = createScriptedAgyFactory((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return { sessionId: 'ext-hydrogen-ok', models: { currentModelId: 'gemini-4-neon-high' } };
      }
      if (method === 'session/set_model') return {};
      if (method === 'session/prompt') {
        emit('session/update', {
          sessionId: 'ext-hydrogen-ok',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Ran on hydrogen.' } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    });

    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead-code', harness: 'agy', harnessModel: 'gemini-4-hydrogen' });
    const handle = await adapter.openSession({ artifact, cwd: process.cwd(), modelOverride: 'gemini-4-hydrogen' });
    cleanupQueue.push(() => handle.close());

    assert.equal(handle.modelFallbackNotice, undefined);
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));
    await handle.sendPrompt({ turnId: 't-t114-ok', text: 'Verify no false fallback' });
    const completed = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed');
    assert.ok(completed);
    assert.equal(completed.modelFallbackNotice, undefined);
    assert.equal('modelFallbackNotice' in completed, false);
  });

  it('preserves genuine modelFallbackNotice when session/set_model fails', async () => {
    const mock = createScriptedAgyFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return { sessionId: 'ext-hydrogen-fail', models: { currentModelId: 'gemini-4-neon-high' } };
      }
      if (method === 'session/set_config_option') {
        throw new AcpRpcError(-32601, 'set_config_option unsupported');
      }
      if (method === 'session/set_model') {
        throw new AcpRpcError(-32602, 'Model gemini-4-hydrogen unavailable');
      }
      return {};
    });

    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead-code', harness: 'agy', harnessModel: 'gemini-4-hydrogen' });
    const handle = await adapter.openSession({ artifact, cwd: process.cwd(), modelOverride: 'gemini-4-hydrogen' });
    cleanupQueue.push(() => handle.close());

    assert.equal(handle.modelFallbackNotice?.requestedModelId, 'gemini-4-hydrogen');
    assert.equal(handle.modelFallbackNotice?.resolvedModelId, 'gemini-4-neon-high');
  });

  it('keeps modelFallbackNotice when session/set_model explicitly resolves a different base model', async () => {
    const mock = createScriptedAgyFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return { sessionId: 'ext-hydrogen-diff', models: { currentModelId: 'gemini-4-neon-high' } };
      }
      if (method === 'session/set_config_option') {
        throw new AcpRpcError(-32601, 'set_config_option unsupported');
      }
      if (method === 'session/set_model') {
        return { models: { currentModelId: 'gemini-4-carbon-medium' } };
      }
      return {};
    });

    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead-code', harness: 'agy', harnessModel: 'gemini-4-hydrogen' });
    const handle = await adapter.openSession({ artifact, cwd: process.cwd(), modelOverride: 'gemini-4-hydrogen' });
    cleanupQueue.push(() => handle.close());

    assert.equal(handle.modelFallbackNotice?.requestedModelId, 'gemini-4-hydrogen');
    assert.equal(handle.modelFallbackNotice?.resolvedModelId, 'gemini-4-carbon-medium');
  });
});
