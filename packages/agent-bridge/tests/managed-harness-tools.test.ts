/**
 * Purpose: Unit and integration tests for Broker-managed child harness codemode tools.
 * Context: Verifies createCodemodeHarnessTools, CodemodeToolsApi composition, MbotRuntimeMcpServer wiring, and input validation.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  MbotRuntimeMcpServer,
  createCodemodeHarnessTools,
  createCodemodeToolsApi,
  type ManagedHarnessAbortResult,
  type ManagedHarnessListItem,
  type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessSteerResult,
  type ManagedHarnessToolBridge,
  type ManagedHarnessWaitSummary,
  type SpawnHarnessInput,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

interface RecordedCalls {
  spawn: SpawnHarnessInput[];
  wait: Array<{ runIds: string[]; timeoutMs?: number }>;
  list: number;
  read: Array<{ runId: string }>;
  steer: Array<{ runId: string; text: string }>;
  abort: Array<{ runId: string }>;
}

function createMockBridge(): { bridge: ManagedHarnessToolBridge; calls: RecordedCalls } {
  const calls: RecordedCalls = { spawn: [], wait: [], list: 0, read: [], steer: [], abort: [] };
  const bridge: ManagedHarnessToolBridge = {
    async spawnHarness(input): Promise<ManagedHarnessSpawnResult> {
      calls.spawn.push(input);
      return {
        runId: 'run-1',
        daemonSessionId: 'ds-1',
        harness: input.harness ?? 'claude-code',
        role: input.role ?? 'lo-worker',
        title: input.title ?? 'Worker 1',
        resolvedModel: input.model ?? 'auto/gemini-4-hydrogen[1m]',
        modelSource: input.model ? 'explicit' : 'provider-slot',
        status: input.wait ? 'completed' : 'running',
        brokerManaged: true,
        ...(input.wait ? { finalOutput: 'done', errorMessage: null, durationMs: 42 } : {}),
      };
    },
    async waitHarnesses(input): Promise<ManagedHarnessWaitSummary[]> {
      calls.wait.push(input);
      return input.runIds.map((runId) => ({
        runId,
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Worker 1',
        status: 'completed',
        resolvedModel: 'auto/gemini-4-hydrogen[1m]',
        durationMs: 120,
        contextTokens: 512,
        finalOutput: `result:${runId}`,
        errorMessage: null,
      }));
    },
    async listHarnesses(): Promise<ManagedHarnessListItem[]> {
      calls.list += 1;
      return [
        {
          runId: 'run-1',
          daemonSessionId: 'ds-1',
          harness: 'claude-code',
          role: 'lo-worker',
          title: 'Worker 1',
          resolvedModel: 'auto/gemini-4-hydrogen[1m]',
          status: 'running',
          brokerManaged: true,
          contextTokens: 128,
          durationMs: null,
          startedAt: '2026-12-04T00:00:00.000Z',
          updatedAt: '2026-12-04T00:00:05.000Z',
        },
      ];
    },
    async readHarness(input): Promise<ManagedHarnessReadResult> {
      calls.read.push(input);
      return {
        runId: input.runId,
        daemonSessionId: 'ds-1',
        harness: 'agy',
        role: 'lo-scout',
        title: 'Scout 1',
        resolvedModel: 'flash',
        modelSource: 'partner-passive',
        status: 'running',
        brokerManaged: true,
        contextTokens: 256,
        durationMs: null,
        toolCallCount: 1,
        recentToolCalls: [{ toolCallId: 'tc-1', toolName: 'Read', status: 'completed' }],
        thinkingTail: 'Checking schema...',
        textTail: 'Found contract.',
        finalOutput: null,
        errorMessage: null,
      };
    },
    async steerHarness(input): Promise<ManagedHarnessSteerResult> {
      calls.steer.push(input);
      return { runId: input.runId, ok: true, outcome: 'injected' };
    },
    async abortHarness(input): Promise<ManagedHarnessAbortResult> {
      calls.abort.push(input);
      return { runId: input.runId, ok: true, status: 'aborted' };
    },
  };
  return { bridge, calls };
}

describe('Managed Harness codemode tools', () => {
  it('documents all 6 managed harness tools in CODEMODE_TOOL_DESCRIPTOR', () => {
    for (const toolName of [
      'spawn_harness',
      'wait_harness',
      'list_harnesses',
      'read_harness',
      'steer_harness',
      'abort_harness',
    ]) {
      assert.match(CODEMODE_TOOL_DESCRIPTOR.description, new RegExp(`\\b${toolName}\\b`));
    }
  });

  it('forwards all 6 tools directly through createCodemodeHarnessTools', async () => {
    const { bridge, calls } = createMockBridge();
    const tools = createCodemodeHarnessTools(bridge);

    const spawned = await tools.spawn_harness({
      harness: 'claude-code',
      role: 'lo-worker',
      prompt: '  Implement harness-tools  ',
      effort: 'high',
      permissionMode: 'accept-edits',
      wait: true,
      timeoutMs: 5000,
    });
    assert.equal(spawned.runId, 'run-1');
    assert.equal(spawned.brokerManaged, true);
    assert.equal(calls.spawn[0]?.prompt, 'Implement harness-tools');
    assert.equal(calls.spawn[0]?.timeoutMs, 5000);

    const waited = await tools.wait_harness({ runIds: [' run-1 ', 'run-2'], timeoutMs: 2000 });
    assert.deepEqual(waited.map((w) => w.finalOutput), ['result:run-1', 'result:run-2']);
    assert.deepEqual(calls.wait[0], { runIds: ['run-1', 'run-2'], timeoutMs: 2000 });

    const listed = await tools.list_harnesses();
    assert.equal(listed.length, 1);
    assert.equal(calls.list, 1);

    const read = await tools.read_harness({ runId: ' run-1 ' });
    assert.equal(read.toolCallCount, 1);
    assert.deepEqual(calls.read[0], { runId: 'run-1' });

    const steered = await tools.steer_harness({ runId: ' run-1 ', text: '  Focus on tests  ' });
    assert.equal(steered.outcome, 'injected');
    assert.deepEqual(calls.steer[0], { runId: 'run-1', text: 'Focus on tests' });

    const aborted = await tools.abort_harness({ runId: ' run-1 ' });
    assert.equal(aborted.status, 'aborted');
    assert.deepEqual(calls.abort[0], { runId: 'run-1' });
  });

  it('exposes all 6 tools on CodemodeToolsApi and executes them inside MbotRuntimeMcpServer', async () => {
    const { bridge, calls } = createMockBridge();
    const tools = createCodemodeToolsApi({
      partnerId: 'mtcode',
      conversationId: 'conv-t7',
      workspaceRoot: os.tmpdir(),
      managedHarnesses: bridge,
      snapshot: {
        partnerId: 'mtcode',
        harness: 'claude-code',
        soulSha256: 'soul-sha',
        allowedNativeTools: ['Read'],
        resolvedSkills: [],
        resolvedMcpServers: [],
        runtimeEpochSha256: 'epoch-t7',
        createdAt: new Date().toISOString(),
      },
    });

    const server = new MbotRuntimeMcpServer({ tools });
    const { url } = await server.start();
    cleanupQueue.push(() => server.close());

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: {
            code: `
              const spawned = await tools.spawn_harness({ prompt: 'Run lane 1', role: 'lo-worker' });
              const list = await tools.list_harnesses();
              const read = await tools.read_harness({ runId: spawned.runId });
              const steer = await tools.steer_harness({ runId: spawned.runId, text: 'Keep it concise' });
              const wait = await tools.wait_harness({ runIds: [spawned.runId], timeoutMs: 3000 });
              const abort = await tools.abort_harness({ runId: spawned.runId });
              return { spawned, listCount: list.length, readRole: read.role, steer, wait, abort };
            `,
          },
        },
      }),
    });

    const json = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(json.result.isError, false);
    const parsed = JSON.parse(json.result.content[0]!.text) as {
      spawned: ManagedHarnessSpawnResult;
      listCount: number;
      readRole: string;
      steer: ManagedHarnessSteerResult;
      wait: ManagedHarnessWaitSummary[];
      abort: ManagedHarnessAbortResult;
    };
    assert.equal(parsed.spawned.runId, 'run-1');
    assert.equal(parsed.listCount, 1);
    assert.equal(parsed.readRole, 'lo-scout');
    assert.equal(parsed.steer.ok, true);
    assert.equal(parsed.wait[0]?.finalOutput, 'result:run-1');
    assert.equal(parsed.abort.status, 'aborted');
    assert.equal(calls.spawn.length, 1);
    assert.equal(calls.wait.length, 1);
    assert.equal(calls.list, 1);
    assert.equal(calls.read.length, 1);
    assert.equal(calls.steer.length, 1);
    assert.equal(calls.abort.length, 1);
  });

  it('rejects invalid inputs and unconfigured bridges', async () => {
    const { bridge } = createMockBridge();
    const tools = createCodemodeHarnessTools(bridge);

    await assert.rejects(() => tools.spawn_harness({ prompt: '   ' }), /"prompt"/);
    await assert.rejects(
      () => tools.spawn_harness({ prompt: 'ok', timeoutMs: 0 }),
      /"timeoutMs"/,
    );
    await assert.rejects(
      () => tools.spawn_harness({ prompt: 'ok', timeoutMs: Number.POSITIVE_INFINITY }),
      /"timeoutMs"/,
    );
    await assert.rejects(() => tools.wait_harness({ runIds: [] }), /non-empty "runIds"/);
    await assert.rejects(() => tools.wait_harness({ runIds: ['  '] }), /"runIds\[\]"/);
    await assert.rejects(
      () => tools.wait_harness({ runIds: ['run-1'], timeoutMs: -10 }),
      /"timeoutMs"/,
    );
    await assert.rejects(() => tools.read_harness({ runId: '' }), /"runId"/);
    await assert.rejects(() => tools.steer_harness({ runId: 'run-1', text: '  ' }), /"text"/);
    await assert.rejects(() => tools.steer_harness({ runId: '', text: 'hi' }), /"runId"/);
    await assert.rejects(() => tools.abort_harness({ runId: '   ' }), /"runId"/);

    const unconfigured = createCodemodeHarnessTools();
    await assert.rejects(
      () => unconfigured.spawn_harness({ prompt: 'hello' }),
      /bridge is not configured/,
    );
    await assert.rejects(
      () => unconfigured.wait_harness({ runIds: ['run-1'] }),
      /bridge is not configured/,
    );
    await assert.rejects(() => unconfigured.list_harnesses(), /bridge is not configured/);
    await assert.rejects(
      () => unconfigured.read_harness({ runId: 'run-1' }),
      /bridge is not configured/,
    );
    await assert.rejects(
      () => unconfigured.steer_harness({ runId: 'run-1', text: 'hello' }),
      /bridge is not configured/,
    );
    await assert.rejects(
      () => unconfigured.abort_harness({ runId: 'run-1' }),
      /bridge is not configured/,
    );
  });
});
