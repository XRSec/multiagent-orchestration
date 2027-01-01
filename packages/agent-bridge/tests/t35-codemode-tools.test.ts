/**
 * Purpose: Unit tests for Track T35 codemode tools (workflow_advance verdicts, board_read presets/cross-cwd guard, spawn_harness affairKey, CODEMODE_TOOL_DESCRIPTOR).
 * Context: Verifies workflow-tools.ts, board-tools-read.ts, harness-tools.ts, and mbot-runtime-server.ts in packages/agent-bridge.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t35-codemode-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BOARD_CROSS_CWD_FORBIDDEN_CODE,
  createBoardReadAndAffairsTools,
} from '../src/codemode/board-tools-read.ts';
import {
  createCodemodeHarnessTools,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessToolBridge,
  type SpawnHarnessInput,
} from '../src/codemode/harness-tools.ts';
import { CODEMODE_TOOL_DESCRIPTOR } from '../src/codemode/mbot-runtime-server.ts';
import {
  createCodemodeWorkflowTools,
  type WorkflowRuntimeBridge,
} from '../src/codemode/workflow-tools.ts';

function makeWorkflowBridge(): { calls: Array<Record<string, unknown>>; bridge: WorkflowRuntimeBridge } {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    bridge: {
      activateWorkflow: (input) => ({ ...input }),
      advanceWorkflow: (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return { ok: true, ...input };
      },
      controlWorkflow: (input) => ({ ...input }),
    },
  };
}

function makeHarnessBridge(): { spawns: SpawnHarnessInput[]; bridge: ManagedHarnessToolBridge } {
  const spawns: SpawnHarnessInput[] = [];
  const bridge: ManagedHarnessToolBridge = {
    async spawnHarness(input): Promise<ManagedHarnessSpawnResult> {
      spawns.push(input);
      return {
        runId: 'run-1',
        daemonSessionId: 'ds-1',
        harness: input.harness ?? 'claude-code',
        role: input.role ?? 'worker',
        title: input.title ?? 'Worker',
        resolvedModel: 'auto/gemini-4-hydrogen',
        modelSource: 'harness-default',
        status: 'running',
        brokerManaged: true,
      };
    },
    waitHarnesses: async () => [],
    listHarnesses: async () => [],
    readHarness: async () => { throw new Error('unused'); },
    steerHarness: async () => { throw new Error('unused'); },
    abortHarness: async () => { throw new Error('unused'); },
  };
  return { spawns, bridge };
}

describe('T35 Codemode Tools: workflow_advance, board_read, spawn_harness & descriptor', () => {
  it('workflow_advance validates and forwards verdict, evidenceSummary, and failedCriteria', async () => {
    const { calls, bridge } = makeWorkflowBridge();
    const tools = createCodemodeWorkflowTools({ bridge, partnerId: 'lead' });

    await tools.workflow_advance({
      runId: 'run-1',
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      evidenceSummary: '  Missing boundary test  ',
      failedCriteria: ['  boundary check  ', ''],
    });
    assert.deepEqual(calls[0], {
      runId: 'run-1',
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      evidenceSummary: 'Missing boundary test',
      failedCriteria: ['boundary check'],
    });

    await tools.workflow_advance({
      runId: 'run-1',
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
      evidenceSummary: '  ',
      failedCriteria: ['   '],
    });
    assert.deepEqual(calls[1], {
      runId: 'run-1',
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
    });

    await assert.rejects(
      () => tools.workflow_advance({ stageId: 'verify', status: 'completed', verdict: 'pending' as 'passed' }),
      /Invalid workflow verdict/,
    );
    await assert.rejects(
      () => tools.workflow_advance({ stageId: 'verify', status: 'failed', failedCriteria: [123 as unknown as string] }),
      /failedCriteria must be an array of strings/,
    );
  });

  it('board_read projects worker_brief/verifier_audit presets and enforces [BOARD_CROSS_CWD_FORBIDDEN]', async () => {
    const cwdA = path.resolve('/tmp/mbot-t35-bridge-a');
    const cwdB = path.resolve('/tmp/mbot-t35-bridge-b');
    const entriesByConv = new Map<string, Array<Record<string, unknown>>>([
      ['conv-a1', [{
        seq: 1,
        authorId: 'lead',
        topic: 'Implement',
        affairId: 'A-1',
        touchedFiles: ['src/a.ts'],
        payload: {
          userRequest: { raw: 'Exact user request', messageId: 'm-1' },
          companionUnderstanding: { inferredIntent: 'Implement A-1' },
          botReply: { summary: 'Verbose reply' },
        },
      }]],
      ['conv-a2', [{ seq: 1, authorId: 'peer', topic: 'Peer', summary: 'Same cwd' }]],
      ['conv-b1', [{ seq: 1, authorId: 'other', topic: 'Other', summary: 'Cross cwd' }]],
    ]);
    const cwds = new Map<string, string>([['conv-a1', cwdA], ['conv-a2', cwdA], ['conv-b1', cwdB]]);

    const reader = {
      page: async ({ conversationId }: { conversationId: string }) => ({
        entries: (entriesByConv.get(conversationId) ?? []).map((e) => ({
          ...e,
          entrySeq: e.seq,
          actorId: e.authorId,
          userRequest: (e.payload as Record<string, unknown> | undefined)?.userRequest,
          companionUnderstanding: (e.payload as Record<string, unknown> | undefined)?.companionUnderstanding,
        })),
      }),
      listDigests: async () => ({ digests: [{ keyId: 'W-1', content: 'Workspace rule' }] }),
    };

    const normalTools = createBoardReadAndAffairsTools('conv-a1', reader, {
      currentConversationId: 'conv-a1',
      currentCwd: cwdA,
      resolveConversationCwd: (id) => cwds.get(id) ?? null,
    });

    const wb = await normalTools.board_read({ preset: 'worker_brief' });
    assert.deepEqual(Object.keys((wb.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId', 'companionUnderstanding', 'entrySeq', 'topic', 'touchedFiles',
    ]);
    const va = await normalTools.board_read({ preset: 'verifier_audit' });
    assert.deepEqual(Object.keys((va.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId', 'entrySeq', 'topic', 'touchedFiles', 'userRequest',
    ]);

    const sameCwd = await normalTools.board_read({ conversationId: 'conv-a2', fields: ['conversationId'] });
    assert.equal(sameCwd.conversationId, 'conv-a2');

    await assert.rejects(
      () => normalTools.board_read({ conversationId: 'conv-b1' }),
      new RegExp(BOARD_CROSS_CWD_FORBIDDEN_CODE.replace(/[[\]]/g, '\\$&')),
    );

    const adminTools = createBoardReadAndAffairsTools('conv-a1', reader, {
      currentConversationId: 'conv-a1',
      currentCwd: cwdA,
      isMbotControlAuthorized: true,
      resolveConversationCwd: (id) => cwds.get(id) ?? null,
    });
    const crossCwdAllowed = await adminTools.board_read({ conversationId: 'conv-b1', fields: ['conversationId'] });
    assert.equal(crossCwdAllowed.conversationId, 'conv-b1');
  });

  it('spawn_harness trims & forwards affairKey (omitting empty) and CODEMODE_TOOL_DESCRIPTOR reflects T35', async () => {
    const { spawns, bridge } = makeHarnessBridge();
    const tools = createCodemodeHarnessTools(bridge);

    await tools.spawn_harness({ prompt: 'Task 1', affairKey: '  A-7  ' });
    await tools.spawn_harness({ prompt: 'Task 2', affairKey: '   ' });
    assert.equal(spawns[0]?.affairKey, 'A-7');
    assert.equal(Object.hasOwn(spawns[1]!, 'affairKey'), false);

    assert.equal(CODEMODE_TOOL_DESCRIPTOR.name, 'mbot_codemode');
    for (const token of [
      'worker_brief',
      'verifier_audit',
      '[BOARD_CROSS_CWD_FORBIDDEN]',
      'verdict',
      'evidenceSummary',
      'failedCriteria',
      'affairKey',
    ]) {
      assert.ok(CODEMODE_TOOL_DESCRIPTOR.description.includes(token), `descriptor missing ${token}`);
    }
  });
});
