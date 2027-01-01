/**
 * Purpose: Regression tests for A-215 Wave 1 Slice A (ACP timeouts, write queue, AGY compaction & config diagnostics).
 * Context: Verifies control RPC timeouts, sliding session/load deadlines, drain/afterReply barrier, rpcCode/rpcData, 1M working budget, prompt order, and config diagnostics.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a215-acp-transport-and-compaction.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge harness modules.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyHarnessAdapter,
  createDefaultBuiltInArtifact,
  createStdioAcpTransport,
  type AcpTransport,
  type AcpTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import {
  ACP_RPC_TIMEOUT_CODE,
  AcpWriteQueue,
  type AcpWritableTarget,
} from '../src/harness/acp-write-queue.ts';
import {
  AGY_COMPACTION_RECOVERY_HINT,
  AGY_CLAUDE55_WORKING_BUDGET,
  AGY_GEMINI4_WORKING_BUDGET,
  AGY_RAW_1M_CONTEXT_WINDOW,
  buildAgyPromptEnvelope,
  calibrateAgyContextWindow,
  normalizeAgyPromptEnvelopeOrder,
  type AgyConfigDiagnostic,
  type AgyContextSnapshot,
} from '../src/harness/agy-compaction-budget.ts';
import {
  buildAcpPromptBlocks,
  buildAgySpawnEnv,
  extractAcpTurnUsage,
  syncAgySessionConfig,
} from '../src/harness/agy-session-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('A-215-1: ACP control RPC timeouts, write queue backpressure, afterReply barrier, and rpcCode/rpcData', () => {
  it('times out hung non-turn control RPCs cleanly and extends session/load deadline on activity updates', async () => {
    const childScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          return;
        }
        if (msg.method === 'session/load') {
          const mode = msg.params?.mode;
          if (mode === 'stream_then_ok') {
            setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', text: 'a' } } }) + '\\n'), 35);
            setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', text: 'b' } } }) + '\\n'), 75);
            setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\\n'), 115);
          }
          return;
        }
        if (msg.method === 'session/error_test') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32004, message: 'Session missing', data: { reason: 'stale', detail: 'expired' } },
          }) + '\\n');
        }
      });
    `;
    const transport = await createStdioAcpTransport(
      { command: process.execPath, args: ['-e', childScript], cwd: process.cwd() },
      { controlTimeoutMs: 60, sessionLoadTimeoutMs: 65 },
    );
    cleanups.push(() => transport.close());

    await transport.request('initialize', { protocolVersion: 1 });

    // Hung control RPC fails fast with ACP_RPC_TIMEOUT
    for (const method of ['authenticate', 'session/new', 'session/resume', 'session/fork', 'session/set_config_option', 'session/set_model', 'session/set_mode']) {
      await assert.rejects(
        () => transport.request(method, {}),
        (err: Error & { code?: string; method?: string }) =>
          err.code === ACP_RPC_TIMEOUT_CODE && err.method === method,
      );
    }

    // session/load sliding deadline succeeds when activity updates keep arriving (<65ms apart over 115ms)
    const loadRes = await transport.request<{ sessionId: string }>('session/load', { mode: 'stream_then_ok' });
    assert.equal(loadRes.sessionId, 's1');

    // session/load with zero activity times out cleanly
    await assert.rejects(
      () => transport.request('session/load', { mode: 'hang' }),
      (err: Error & { code?: string; method?: string }) =>
        err.code === ACP_RPC_TIMEOUT_CODE && err.method === 'session/load',
    );

    // Structured JSON-RPC error preserves both code/data and rpcCode/rpcData
    await assert.rejects(
      () => transport.request('session/error_test', {}),
      (err: unknown) => {
        assert.ok(err instanceof AcpRpcError);
        assert.equal(err.code, -32004);
        assert.equal(err.rpcCode, -32004);
        assert.deepEqual(err.data, { reason: 'stale', detail: 'expired' });
        assert.deepEqual(err.rpcData, { reason: 'stale', detail: 'expired' });
        return true;
      },
    );
  });

  it('serializes backpressure writes, honors afterReply barrier, and surfaces reply write failures', async () => {
    class MockBackpressureTarget extends EventEmitter implements AcpWritableTarget {
      writable = true;
      readonly written: string[] = [];
      pauseNext = false;
      failNext = false;
      write(chunk: string, _encoding: BufferEncoding, cb: (err?: Error | null) => void): boolean {
        if (this.failNext) {
          this.failNext = false;
          const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          queueMicrotask(() => cb(err));
          return false;
        }
        this.written.push(chunk);
        queueMicrotask(() => cb(null));
        if (this.pauseNext) {
          this.pauseNext = false;
          return false;
        }
        return true;
      }
    }

    const target = new MockBackpressureTarget();
    const queue = new AcpWriteQueue({
      getTarget: () => target,
      isClosed: () => false,
      mapWriteError: async (err) => (err instanceof Error ? err : new Error(String(err))),
    });

    // Prompt queued with afterReply waits for reply write + drain
    target.pauseNext = true;
    const replyP = queue.enqueue('{"kind":"reply"}\n', { kind: 'reply' });
    const promptP = queue.enqueue('{"kind":"prompt"}\n', { kind: 'normal', afterReply: true });
    assert.equal(queue.hasPendingReplies(), true);

    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(target.written, ['{"kind":"reply"}\n'], 'afterReply prompt must wait until reply drains');
    target.emit('drain');
    await Promise.all([replyP, promptP]);
    assert.equal(queue.hasPendingReplies(), false);
    assert.deepEqual(target.written, ['{"kind":"reply"}\n', '{"kind":"prompt"}\n']);

    // Real stdio transport: reply frame is flushed before queued prompt, and reply write failure triggers onWriteError
    const writeErrors: Array<{ message: string; kind: string }> = [];
    const childScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      const seen = [];
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: {} }) + '\\n');
          return;
        }
        seen.push(msg.id === 77 ? 'reply' : msg.method);
        if (msg.method === 'session/prompt') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', order: seen } }) + '\\n');
        }
      });
    `;
    const transport = await createStdioAcpTransport(
      { command: process.execPath, args: ['-e', childScript], cwd: process.cwd() },
      { onWriteError: (err, ctx) => writeErrors.push({ message: err.message, kind: ctx.kind }) },
    );
    cleanups.push(() => transport.close());
    const gateHold = createDeferred<unknown>();
    const serverReqArrived = createDeferred<void>();
    transport.onServerRequest(async () => {
      serverReqArrived.resolve();
      return gateHold.promise;
    });
    await transport.request('initialize', {});
    await serverReqArrived.promise;
    // Resolve permission reply and immediately send session/prompt; reply must land first
    gateHold.resolve({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    const promptRes = await transport.request<{ order: string[] }>('session/prompt', { prompt: [] });
    assert.deepEqual(promptRes.order, ['reply', 'session/prompt']);

    // Verify reply write failure propagates to onWriteError instead of silent swallow
    const failScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 88, method: 'session/request_permission', params: {} }) + '\\n');
        }
      });
    `;
    const failErrors: Array<{ kind: string; msg: string }> = [];
    const failTransport = await createStdioAcpTransport(
      { command: process.execPath, args: ['-e', failScript], cwd: process.cwd() },
      { onWriteError: (err, ctx) => failErrors.push({ kind: ctx.kind, msg: err.message }) },
    );
    cleanups.push(() => failTransport.close());
    const reqSeen = createDeferred<void>();
    const replyGate = createDeferred<unknown>();
    failTransport.onServerRequest(async () => {
      reqSeen.resolve();
      return replyGate.promise;
    });
    await failTransport.request('initialize', {});
    await reqSeen.promise;
    // Close stdin via child crash/close while reply is about to flush
    await failTransport.close();
    replyGate.resolve({ ok: true });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(failErrors.some((e) => e.kind === 'reply'), true);
  });
});

describe('A-215-2: AGY 1M working budget calibration, prompt order, compaction recovery, and contextSnapshot', () => {
  it('calibrates 1_048_576 working budgets (512K Gemini 4, 840K Claude 5.5) and respects AGY_CLI_AUTO_COMPACT_OVERRIDE', () => {
    const prev = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    try {
      delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'gemini-4-hydrogen' }), AGY_GEMINI4_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'claude-opus-5-5' }), AGY_CLAUDE55_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'gemini-4-neon', autoCompactOverride: '700K' }), 700_000);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'claude-sonnet-5-5', autoCompactOverride: '0.9M' }), 900_000);

      const g4Artifact = createDefaultBuiltInArtifact({ partnerId: 'p1', harness: 'agy', harnessModel: 'gemini-4-hydrogen' });
      const c55Artifact = createDefaultBuiltInArtifact({ partnerId: 'p2', harness: 'agy', harnessModel: 'claude-opus-5-5' });
      assert.equal(buildAgySpawnEnv({ artifact: g4Artifact, cwd: '/tmp/ws' })?.AGY_CLI_AUTO_COMPACT_OVERRIDE, '512K');
      assert.equal(buildAgySpawnEnv({ artifact: c55Artifact, cwd: '/tmp/ws' })?.AGY_CLI_AUTO_COMPACT_OVERRIDE, '840K');

      const parsedUsage = extractAcpTurnUsage(
        { usage: { inputTokens: 1200, outputTokens: 300, contextWindow: AGY_RAW_1M_CONTEXT_WINDOW } },
        { modelId: 'gemini-4-hydrogen' },
      );
      assert.equal(parsedUsage?.contextWindow, 512_000);
    } finally {
      if (prev === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prev;
    }
  });

  it('orders user request before trailing system blocks, emits compact_boundary + recovery hint, and attaches contextSnapshot to turn_error', async () => {
    const prevCompact = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    try {
      const reordered = normalizeAgyPromptEnvelopeOrder(
        '<group_blackboard>board ctx</group_blackboard>\n<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>\nFix transport\n</USER_REQUEST>',
      );
      assert.ok(reordered.indexOf('<USER_REQUEST>') < reordered.indexOf('<group_blackboard>'));
      assert.match(reordered, /<USER_REQUEST>\nFix transport\n<\/USER_REQUEST>/);

      const envelope = buildAgyPromptEnvelope({
        userRequest: 'Implement feature',
        trailingBlocks: ['<group_blackboard>ctx</group_blackboard>'],
        compactionRecoveryHint: true,
        wrapUserRequest: true,
      });
      assert.ok(envelope.indexOf('<USER_REQUEST>') < envelope.indexOf('<group_blackboard>'));
      assert.ok(envelope.indexOf('<group_blackboard>') < envelope.indexOf(AGY_COMPACTION_RECOVERY_HINT));

      const trailingBlocks = buildAcpPromptBlocks('User task', [], { trailingBlocks: ['/plan trailing context'] });
      assert.equal(trailingBlocks[0]?.text, 'User task\n\n');
      assert.equal(trailingBlocks[1]?.text, '/\u200bplan trailing context');

      let turnNum = 0;
      const capturedPrompts: Array<Array<{ type: string; text?: string }>> = [];
      const listeners = new Set<(method: string, params: unknown) => void>();
      const emit = (method: string, params: unknown) => { for (const fn of [...listeners]) fn(method, params); };
      const factory: AcpTransportFactory = async () =>
        ({
          request: async <T>(method: string, params?: unknown): Promise<T> => {
            if (method === 'initialize') return { protocolVersion: 1 } as T;
            if (method === 'session/new') return { sessionId: 'ext-compact-1' } as T;
            if (method === 'session/prompt') {
              turnNum += 1;
              const p = params as { prompt: Array<{ type: string; text?: string }> };
              capturedPrompts.push(p.prompt);
              if (turnNum === 1) {
                emit('session/update', {
                  sessionId: 'ext-compact-1',
                  update: { sessionUpdate: 'checkpoint', stepType: 23, trigger: 'auto', usage: { inputTokens: 1000, cacheReadInputTokens: 499000, contextWindow: AGY_RAW_1M_CONTEXT_WINDOW } },
                });
                return { stopReason: 'end_turn' } as T;
              }
              if (turnNum === 2) {
                emit('session/update', { sessionId: 'ext-compact-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Recovered.' } });
                return { stopReason: 'end_turn', usage: { inputTokens: 2000, outputTokens: 150, totalContextTokens: 32000, contextWindow: AGY_RAW_1M_CONTEXT_WINDOW } } as T;
              }
              throw new AcpRpcError(-32603, 'Upstream crash');
            }
            return {} as T;
          },
          notify: async () => {},
          onNotification: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          onServerRequest: () => {},
          close: async () => {},
        }) satisfies AcpTransport;

      const handle = await new AgyHarnessAdapter({ transportFactory: factory }).openSession({
        artifact: createDefaultBuiltInArtifact({ partnerId: 'p-cmp', harness: 'agy', harnessModel: 'gemini-4-hydrogen' }),
        cwd: process.cwd(),
      });
      cleanups.push(() => handle.close());
      const events: NormalizedTurnEvent[] = [];
      handle.subscribe((e) => events.push(e));

      // Turn 1 settles cleanly via compact_boundary without silent-stop retry
      await handle.sendPrompt({ turnId: 't-compact', text: '/compact' });
      const notice = events.find((e) => e.kind === 'status_notice' && e.subtype === 'compact_boundary');
      assert.ok(notice && notice.kind === 'status_notice');
      assert.equal(notice.metadata?.stepType, 23);

      // Turn 2 receives trailing compaction recovery hint AFTER user text
      await handle.sendPrompt({ turnId: 't-after-compact', text: '<group_blackboard>ctx</group_blackboard>\n<USER_REQUEST>\nContinue\n</USER_REQUEST>' });
      const t2Blocks = capturedPrompts[1] ?? [];
      assert.equal(t2Blocks.length, 2);
      assert.ok((t2Blocks[0]?.text ?? '').startsWith('<USER_REQUEST>'));
      assert.ok((t2Blocks[1]?.text ?? '').includes('Compaction Recovery Context'));

      // Turn 3 fails -> turn_error carries structured contextSnapshot
      await assert.rejects(() => handle.sendPrompt({ turnId: 't-err', text: 'Fail' }));
      const errEv = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
      const snap = (errEv as unknown as { contextSnapshot?: AgyContextSnapshot })?.contextSnapshot;
      assert.ok(snap);
      assert.equal(snap.workingBudgetTokens, 512_000);
      assert.equal(snap.compactionCount, 1);
      assert.equal(snap.latestContextTokens, 32_000);
    } finally {
      if (prevCompact === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prevCompact;
    }
  });
});

describe('A-215-3: Config option / model / mode structured diagnostics & mismatch detection', () => {
  it('distinguishes unsupported vs rpc_failure vs verification_mismatch instead of silent catch {}', async () => {
    const observed: AgyConfigDiagnostic[] = [];
    const mockFactory: AcpTransportFactory = async () =>
      ({
        request: async <T>(method: string, params?: unknown): Promise<T> => {
          if (method === 'initialize') return { protocolVersion: 1 } as T;
          if (method === 'session/new') {
            return {
              sessionId: 'ext-diag-1',
              configOptions: [
                { id: 'cfg-model', category: 'model', currentValue: 'gemini-4-hydrogen' },
                { id: 'cfg-thought', category: 'thought_level', currentValue: 'medium' },
                { id: 'cfg-mode', category: 'mode', currentValue: 'default' },
              ],
            } as T;
          }
          const p = params as { configId?: string };
          if (method === 'session/set_config_option' && p.configId === 'cfg-model') {
            throw new AcpRpcError(-32601, 'Method not found');
          }
          if (method === 'session/set_model') {
            return { models: { currentModelId: 'gemini-4-hydrogen' } } as T;
          }
          if (method === 'session/set_config_option' && p.configId === 'cfg-thought') {
            return { configOptions: [{ id: 'cfg-thought', category: 'thought_level', currentValue: 'low' }] } as T;
          }
          if (method === 'session/set_config_option' && p.configId === 'cfg-mode') {
            throw new AcpRpcError(-32603, 'Internal config failure');
          }
          return {} as T;
        },
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      }) satisfies AcpTransport;

    const adapter = new AgyHarnessAdapter({
      transportFactory: mockFactory,
      onConfigDiagnostic: (d) => observed.push(d),
    });
    const handle = await adapter.openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'p-diag', harness: 'agy', harnessModel: 'gemini-4-hydrogen' }),
      cwd: process.cwd(),
      effortLevel: 'high',
      permissionMode: 'auto',
    });
    cleanups.push(() => handle.close());

    assert.equal(observed.some((d) => d.kind === 'unsupported' && d.method === 'session/set_config_option' && d.setting === 'model'), true);
    assert.equal(observed.some((d) => d.kind === 'verification_mismatch' && d.setting === 'effort' && d.requestedValue === 'high' && d.resolvedValue === 'low'), true);
    assert.equal(observed.some((d) => d.kind === 'rpc_failure' && d.setting === 'permission_mode' && d.rpcCode === -32603), true);

    // Direct syncAgySessionConfig also surfaces diagnostics on set_mode RPC failure
    const modeSync = await syncAgySessionConfig({
      transport: {
        request: async () => { throw new AcpRpcError(-32603, 'Mode RPC boom'); },
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      },
      sessionId: 's1',
      configOptions: [],
      patch: { permissionMode: 'auto' },
    });
    assert.equal(modeSync.diagnostics.length, 1);
    assert.equal(modeSync.diagnostics[0]?.kind, 'rpc_failure');
    assert.equal(modeSync.diagnostics[0]?.method, 'session/set_mode');
  });
});
