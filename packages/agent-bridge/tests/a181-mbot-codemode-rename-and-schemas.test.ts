/**
 * Purpose: Comprehensive unit and integration tests for the `mbot_codemode` rename, 100% schema coverage, and runtime guards.
 * Context: Verifies MCP tool exposure, legacy alias rejection, sandbox protections, schema completeness, normalization, and input guards.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a181-mbot-codemode-rename-and-schemas.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  CODEMODE_TOOL_SCHEMAS,
  InMemoryBlackboardReader,
  MAX_SAFE_WAIT_HARNESS_CHUNK_MS,
  MBOT_CODEMODE_TOOL_DESCRIPTOR,
  MBOT_CONTROL_TOOL_SCHEMAS,
  MBOT_RUNTIME_TOOL_NAME,
  MbotRuntimeMcpServer,
  createCodemodeBoardTools,
  createCodemodeControlTools,
  createCodemodeDispatchTools,
  createCodemodeHarnessTools,
  createCodemodeToolsApi,
  describeCodemodeTools,
  executeCodemode,
  type GroupDispatchToolBridge,
  type ManagedHarnessAbortResult,
  type ManagedHarnessListItem,
  type ManagedHarnessMessageResult,
  type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessSteerResult,
  type ManagedHarnessToolBridge,
  type ManagedHarnessWaitSummary,
  type MbotControlBridge,
  type MessageHarnessInput,
  type PartnerRuntimeSnapshot,
  type SpawnHarnessInput,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeSnapshot(partnerId = 'default'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: 'sha-soul',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'sha-epoch',
    createdAt: '2026-12-21T00:00:00.000Z',
  };
}

function makeHarnessBridge(recordedWaits: Array<{ runIds: string[]; timeoutMs?: number }>): ManagedHarnessToolBridge {
  return {
    async spawnHarness(): Promise<ManagedHarnessSpawnResult> {
      throw new Error('unused');
    },
    async waitHarnesses(input): Promise<ManagedHarnessWaitSummary[]> {
      recordedWaits.push(input);
      return input.runIds.map((runId) => ({
        runId,
        harness: 'claude-code',
        role: 'lo-worker',
        title: 'Worker',
        status: 'running',
        resolvedModel: 'auto/gemini-4-hydrogen[1m]',
        durationMs: null,
        contextTokens: 0,
        finalOutput: null,
        errorMessage: null,
      }));
    },
    async listHarnesses(): Promise<ManagedHarnessListItem[]> {
      return [];
    },
    async readHarness(): Promise<ManagedHarnessReadResult> {
      throw new Error('unused');
    },
    async steerHarness(): Promise<ManagedHarnessSteerResult> {
      throw new Error('unused');
    },
    async abortHarness(): Promise<ManagedHarnessAbortResult> {
      throw new Error('unused');
    },
  };
}

function makeDispatchBridge(recordedDispatches: Array<Record<string, unknown>>): GroupDispatchToolBridge {
  return {
    dispatchJob: (input) => {
      recordedDispatches.push(input as unknown as Record<string, unknown>);
      return { ok: true, mode: input.mode };
    },
    manageJob: () => ({ ok: true }),
    askLead: () => ({ ok: true }),
    replyLead: () => ({ ok: true }),
    answerWorker: () => ({ ok: true }),
    acquireVerifyLock: () => ({ acquired: true, token: 'tok' }),
    releaseVerifyLock: () => ({ released: true }),
  };
}

function makeControlBridge(recordedCalls: Array<{ op: string; partnerId: string }>): MbotControlBridge {
  return {
    async listPartners() {
      return [];
    },
    async getPartner({ partnerId }) {
      recordedCalls.push({ op: 'getPartner', partnerId });
      return { partnerId };
    },
    async upsertPartner() {
      return {};
    },
    async deletePartner({ partnerId }) {
      recordedCalls.push({ op: 'deletePartner', partnerId });
      return { partnerId, deleted: true };
    },
    async getSettings() {
      return {};
    },
    async updateSettings() {
      return {};
    },
    async listSmartRoutes() {
      return [];
    },
    async dispatchConversation() {
      return {};
    },
    async getStatus() {
      return {};
    },
  };
}

async function postRpc(
  url: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return (await res.json()) as Record<string, unknown>;
}

describe('A-181: mbot_codemode rename, 100% schema coverage, and runtime guards', () => {
  it('exposes only mbot_codemode on tools/list, accepts code/script fallback, and rejects legacy names with -32602', async () => {
    assert.equal(MBOT_RUNTIME_TOOL_NAME, 'mbot_codemode');
    assert.equal(MBOT_CODEMODE_TOOL_DESCRIPTOR.name, 'mbot_codemode');
    assert.strictEqual(CODEMODE_TOOL_DESCRIPTOR, MBOT_CODEMODE_TOOL_DESCRIPTOR);

    const tools = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-a181-mcp',
      workspaceRoot: os.tmpdir(),
      snapshot: makeSnapshot('default'),
    });
    const server = new MbotRuntimeMcpServer({ tools });
    const { url } = await server.start();
    cleanups.push(() => server.close());

    const listJson = (await postRpc(url, 'tools/list')) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(listJson.result.tools.map((t) => t.name), ['mbot_codemode']);

    const codeCall = (await postRpc(url, 'tools/call', {
      name: 'mbot_codemode',
      arguments: { code: 'return { via: "code" };' },
    }, 2)) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(codeCall.result.isError, false);
    assert.deepEqual(JSON.parse(codeCall.result.content[0]!.text), { via: 'code' });

    const scriptCall = (await postRpc(url, 'tools/call', {
      name: 'mbot_codemode',
      arguments: { script: 'return { via: "script" };' },
    }, 3)) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(scriptCall.result.isError, false);
    assert.deepEqual(JSON.parse(scriptCall.result.content[0]!.text), { via: 'script' });

    for (const [idx, legacyName] of ['codemode', 'codem0de'].entries()) {
      const rejected = (await postRpc(url, 'tools/call', {
        name: legacyName,
        arguments: { code: 'return 1;' },
      }, 4 + idx)) as { error?: { code: number; message: string } };
      assert.equal(rejected.error?.code, -32602);
      assert.match(rejected.error?.message ?? '', /Only "mbot_codemode" is exposed/);
    }
  });

  it('blocks nested mbot_codemode(...) and codemode(...) calls inside executeCodemode', async () => {
    for (const code of [
      'return await mbot_codemode({ code: "return 1" });',
      'return await codemode({ code: "return 1" });',
      'const fn = mbot_codemode; return await fn({ code: "return 1" });',
      'const fn = codemode; return await fn({ code: "return 1" });',
      'return await tools["mbot_codemode"]({ code: "return 1" });',
      'return await tools["codemode"]({ code: "return 1" });',
    ]) {
      const res = await executeCodemode({ code, tools: {} });
      assert.equal(res.ok, false, `Expected nested call to fail for: ${code}`);
      assert.match(res.error ?? '', /Nested codemode execution is forbidden/);
    }
  });

  it('enforces 100% schema coverage across createCodemodeToolsApi and complete field/enum metadata', () => {
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-a181-schema',
      workspaceRoot: os.tmpdir(),
      snapshot: makeSnapshot('default'),
    });

    const apiKeys = Object.keys(toolsApi);
    assert.ok(apiKeys.length >= 49);

    for (const key of apiKeys) {
      const entry = CODEMODE_TOOL_SCHEMAS[key];
      assert.ok(entry, `Missing CODEMODE_TOOL_SCHEMAS entry for tools.${key}`);
      assert.equal(entry.name, key);
      assert.ok(typeof entry.signature === 'string' && entry.signature.trim().length > 0, `Empty signature for ${key}`);
      assert.ok(typeof entry.description === 'string' && entry.description.trim().length > 0, `Empty description for ${key}`);
      assert.ok(typeof entry.returns === 'string' && entry.returns.trim().length > 0, `Empty returns hint for ${key}`);
      assert.equal(entry.inputSchema.type, 'object', `Expected object inputSchema for ${key}`);
    }

    const described = describeCodemodeTools();
    const describedNames = new Set(described.tools.map((t) => t.name));
    const controlNames = Object.keys(MBOT_CONTROL_TOOL_SCHEMAS);
    assert.equal(controlNames.length, 12);
    for (const controlName of controlNames) {
      assert.equal(describedNames.has(controlName), true, `describeCodemodeTools missing ${controlName}`);
    }

    const affairsPatchProps = (CODEMODE_TOOL_SCHEMAS.board_affairs_patch.inputSchema as {
      properties: { patches: { items: { properties: Record<string, unknown> } } };
    }).properties.patches.items.properties;
    assert.ok(Object.hasOwn(affairsPatchProps, 'deliverable'));
    assert.ok(Object.hasOwn(affairsPatchProps, 'evidence'));

    const digestPatchItems = (CODEMODE_TOOL_SCHEMAS.board_digest_patch.inputSchema as {
      properties: { patches: { items: { oneOf?: unknown[] } } };
    }).properties.patches.items;
    assert.equal(Array.isArray(digestPatchItems.oneOf), true);
    assert.equal(digestPatchItems.oneOf?.length, 3);

    const getPropEnum = (toolName: string, prop: string): readonly string[] | undefined => {
      const props = (CODEMODE_TOOL_SCHEMAS[toolName]?.inputSchema as {
        properties?: Record<string, { enum?: readonly string[] }>;
      })?.properties;
      return props?.[prop]?.enum;
    };

    assert.deepEqual(getPropEnum('dispatch_job', 'permissionMode'), ['default', 'accept-edits', 'auto', 'bypass']);
    assert.deepEqual(getPropEnum('spawn_harness', 'effort'), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(getPropEnum('spawn_harness', 'permissionMode'), ['default', 'accept-edits', 'auto', 'bypass']);
    assert.deepEqual(getPropEnum('spawn_harness', 'wakePolicy'), ['each', 'on_error_or_wave_idle', 'never']);
    assert.deepEqual(getPropEnum('message_harness', 'effort'), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(getPropEnum('message_harness', 'harness'), ['agy', 'claude-code']);
    assert.deepEqual((CODEMODE_TOOL_SCHEMAS.message_harness.inputSchema as { required?: string[] }).required, ['runId', 'text']);
    const msgProps = (CODEMODE_TOOL_SCHEMAS.message_harness.inputSchema as {
      properties: Record<string, { type?: unknown }>;
    }).properties;
    for (const nullableKey of ['model', 'routeId', 'providerId', 'accountId']) {
      assert.deepEqual(msgProps[nullableKey]?.type, ['string', 'null']);
    }
    assert.match(MBOT_CODEMODE_TOOL_DESCRIPTOR.description, /waveId\?, wakePolicy\?/);
    assert.match(
      MBOT_CODEMODE_TOOL_DESCRIPTOR.description,
      /message_harness\(\{ runId, text, model\?, routeId\?, effort\?, harness\?, notifyOnComplete\? \}\)/,
    );
    assert.deepEqual(getPropEnum('list_peers', 'scope'), ['group', 'all', 'conversations']);
    assert.deepEqual(getPropEnum('send_to_peer', 'deliveryMode'), ['queue', 'steer']);
    assert.deepEqual(getPropEnum('dispatch_cross_conversation', 'deliveryMode'), ['queue', 'steer']);
  });

  it('suggests closest tools on unknown tools.* calls and attaches Tool return shapes hints on TypeError', async () => {
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-a181-hints',
      workspaceRoot: os.tmpdir(),
      snapshot: makeSnapshot('default'),
      blackboard: new InMemoryBlackboardReader(),
    });

    const unknownToolRes = await executeCodemode({
      code: 'return await tools.list_partners();',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(unknownToolRes.ok, false);
    assert.match(unknownToolRes.error ?? '', /Unknown tool "tools\.list_partners"/);
    assert.match(unknownToolRes.error ?? '', /Did you mean:.*mbot_list_partners/);

    const describeTypeErr = await executeCodemode({
      code: 'return (await tools.describe_tools({})).filter((x) => x);',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(describeTypeErr.ok, false);
    assert.match(describeTypeErr.error ?? '', /Tool return shapes:\n- tools\.describe_tools\(\.\.\.\) ->/);

    const boardTypeErr = await executeCodemode({
      code: 'return (await tools.board_read({ preset: "affairs_only" })).filter((x) => x);',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(boardTypeErr.ok, false);
    assert.match(boardTypeErr.error ?? '', /Tool return shapes:\n- tools\.board_read\(\.\.\.\) ->/);
  });

  it('clamps wait_harness timeoutMs to 55_000, supports { runId } shorthand, normalizes dispatch_job mode, and validates control/digest inputs', async () => {
    assert.equal(MAX_SAFE_WAIT_HARNESS_CHUNK_MS, 55_000);
    const recordedWaits: Array<{ runIds: string[]; timeoutMs?: number }> = [];
    const harnessTools = createCodemodeHarnessTools(makeHarnessBridge(recordedWaits));

    await harnessTools.wait_harness({ runId: 'r-1' });
    await harnessTools.wait_harness({ runIds: ['r-2'], timeoutMs: 90_000 });
    assert.deepEqual(recordedWaits, [
      { runIds: ['r-1'], timeoutMs: 45_000 },
      { runIds: ['r-2'], timeoutMs: 55_000 },
    ]);

    const recordedDispatches: Array<Record<string, unknown>> = [];
    const dispatchTools = createCodemodeDispatchTools(makeDispatchBridge(recordedDispatches));
    for (const rawMode of ['read', 'readonly', 'read-only']) {
      await dispatchTools.dispatch_job({
        target: 'coder',
        title: 'Inspect',
        brief: 'Read only',
        mode: rawMode as never,
      });
    }
    assert.deepEqual(
      recordedDispatches.map((d) => d.mode),
      ['read_only', 'read_only', 'read_only'],
    );
    await assert.rejects(
      () => dispatchTools.dispatch_job({ target: 'coder', title: 'T', brief: 'B', mode: 'invalid' as never }),
      /\[DISPATCH_INVALID_INPUT\].*valid: "read_only" \| "write"/,
    );

    const recordedControl: Array<{ op: string; partnerId: string }> = [];
    const controlTools = createCodemodeControlTools({
      partnerId: 'default',
      bridge: makeControlBridge(recordedControl),
    });
    await assert.rejects(
      () => controlTools.mbot_get_partner('coder' as never),
      /\[MBOT_CONTROL_INVALID_INPUT\] mbot_get_partner expects a plain object argument/,
    );
    await assert.rejects(
      () => controlTools.mbot_delete_partner([] as never),
      /\[MBOT_CONTROL_INVALID_INPUT\] mbot_delete_partner expects a plain object argument/,
    );
    await controlTools.mbot_get_partner({ id: '  coder  ' });
    await controlTools.mbot_delete_partner({ id: '  coder  ' });
    assert.deepEqual(recordedControl, [
      { op: 'getPartner', partnerId: 'coder' },
      { op: 'deletePartner', partnerId: 'coder' },
    ]);

    const boardTools = createCodemodeBoardTools('conv-a181-board', new InMemoryBlackboardReader());
    for (const op of ['SUPERSEDE', 'REVOKE'] as const) {
      await assert.rejects(
        () =>
          boardTools.board_digest_patch({
            patches: [{ op, scopeType: 'group', keyId: 'S-1', content: 'next' }] as never,
          }),
        new RegExp(`board_digest_patch ${op} patch must use "targetKeyId" instead of "keyId"`),
      );
    }
  });

  it('normalizes spawn_harness waveId/wakePolicy and handles message_harness validation, fallback, and delegation', async () => {
    const recordedSpawns: SpawnHarnessInput[] = [];
    const recordedSteers: Array<{ runId: string; text: string }> = [];
    let steerOutcome: ManagedHarnessSteerResult = { runId: 'r-1', ok: true, outcome: 'injected' };

    const fallbackBridge: ManagedHarnessToolBridge = {
      ...makeHarnessBridge([]),
      async spawnHarness(input): Promise<ManagedHarnessSpawnResult> {
        recordedSpawns.push(input);
        return {
          runId: 'r-spawn',
          daemonSessionId: 'ds-spawn',
          harness: 'claude-code',
          role: 'worker',
          title: 'Spawned',
          resolvedModel: 'auto/gemini-4-hydrogen[1m]',
          modelSource: 'explicit',
          status: 'running',
          brokerManaged: true,
        };
      },
      async steerHarness(input): Promise<ManagedHarnessSteerResult> {
        recordedSteers.push(input);
        return steerOutcome;
      },
    };

    const fallbackTools = createCodemodeHarnessTools(fallbackBridge);
    await fallbackTools.spawn_harness({ prompt: 'Wave A', waveId: '  wave-1  ', wakePolicy: 'all_settled' as never });
    await fallbackTools.spawn_harness({ prompt: 'Wave B', waveId: '   ', wakePolicy: '  WAVE  ' as never });
    assert.equal(recordedSpawns[0]?.waveId, 'wave-1');
    assert.equal(recordedSpawns[0]?.wakePolicy, 'on_error_or_wave_idle');
    assert.equal(Object.hasOwn(recordedSpawns[1]!, 'waveId'), false);
    assert.equal(recordedSpawns[1]?.wakePolicy, 'on_error_or_wave_idle');

    await assert.rejects(
      () => fallbackTools.spawn_harness({ prompt: 'Bad wave', wakePolicy: 'sometimes' as never }),
      /Invalid "wakePolicy"/,
    );

    const steeredRes = await fallbackTools.message_harness({ runId: ' r-1 ', text: '  Continue  ', model: 'sonnet' });
    assert.deepEqual(recordedSteers[0], { runId: 'r-1', text: 'Continue' });
    assert.deepEqual(steeredRes, {
      runId: 'r-1',
      ok: true,
      outcome: 'steered',
      continuationTier: 'steered',
    });

    steerOutcome = { runId: 'r-1', ok: false, outcome: 'not_running', reason: 'already finished' };
    const notRunningRes = await fallbackTools.message_harness({ runId: 'r-1', text: 'Ping' });
    assert.deepEqual(notRunningRes, {
      runId: 'r-1',
      ok: false,
      outcome: 'not_running',
      reason: 'already finished',
    });
    assert.equal(notRunningRes.continuationTier, undefined);

    const recordedMessages: MessageHarnessInput[] = [];
    const directBridge: ManagedHarnessToolBridge = {
      ...fallbackBridge,
      async messageHarness(input): Promise<ManagedHarnessMessageResult> {
        recordedMessages.push(input);
        return {
          runId: input.runId,
          ok: true,
          outcome: 'continued',
          continuationTier: 'in_place_hot_switch',
          status: 'running',
          resolvedModel: input.model ?? 'default-model',
          harness: input.harness ?? 'claude-code',
          agyAccountId: input.accountId ?? null,
        };
      },
    };
    const directTools = createCodemodeHarnessTools(directBridge);
    const delegatedRes = await directTools.message_harness({
      runId: ' r-2 ',
      text: '  Switch model  ',
      model: '  gemini-4  ',
      routeId: null,
      providerId: '   ',
      accountId: ' acc-1 ',
      effort: 'high',
      harness: 'agy',
      notifyOnComplete: false,
    });
    assert.deepEqual(recordedMessages[0], {
      runId: 'r-2',
      text: 'Switch model',
      model: 'gemini-4',
      routeId: null,
      accountId: 'acc-1',
      effort: 'high',
      harness: 'agy',
      notifyOnComplete: false,
    });
    assert.equal(Object.hasOwn(recordedMessages[0]!, 'providerId'), false);
    assert.equal(delegatedRes.continuationTier, 'in_place_hot_switch');
    assert.equal(delegatedRes.outcome, 'continued');

    await assert.rejects(() => directTools.message_harness('bad' as never), /plain object/);
    await assert.rejects(() => directTools.message_harness({ runId: '', text: 'hi' }), /"runId"/);
    await assert.rejects(() => directTools.message_harness({ runId: 'r-2', text: '  ' }), /"text"/);
    await assert.rejects(
      () => directTools.message_harness({ runId: 'r-2', text: 'hi', effort: 'ultra' as never }),
      /Invalid "effort"/,
    );
    await assert.rejects(
      () => directTools.message_harness({ runId: 'r-2', text: 'hi', harness: 'codex' as never }),
      /Invalid "harness"/,
    );
    await assert.rejects(
      () => directTools.message_harness({ runId: 'r-2', text: 'hi', notifyOnComplete: 'yes' as never }),
      /"notifyOnComplete"/,
    );
    await assert.rejects(
      () => directTools.message_harness({ runId: 'r-2', text: 'hi', model: 123 as never }),
      /Expected string or null for "model"/,
    );
  });
});
