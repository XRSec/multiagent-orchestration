/**
 * Purpose: Unit and integration tests for T35 Pillar 4 cross-CWD board_read enforcement, workflow_advance verdicts, and spawn_harness affairKey forwarding.
 * Context: Verifies CreateCodemodeToolsApiOptions.resolveConversationCwd forwarding, [BOARD_CROSS_CWD_FORBIDDEN], workflow verdict validation, and harness affairKey normalization.
 * Exports/Usage: Executed via `node --test tests/t35-cross-cwd-and-verdict.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BOARD_CROSS_CWD_FORBIDDEN_CODE } from '../src/codemode/board-tools.ts';
import {
  InMemoryBlackboardReader,
  createCodemodeHarnessTools,
  createCodemodeToolsApi,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessToolBridge,
  type PartnerRuntimeSnapshot,
  type SpawnHarnessInput,
  type WorkflowRuntimeBridge,
} from '../src/index.ts';

function createDummySnapshot(partnerId: string): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: 'sha-soul',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'sha-epoch',
    createdAt: '2026-12-07T00:00:00.000Z',
  };
}

function createMockWorkflowBridge(): {
  calls: Array<{ method: string; input: unknown }>;
  bridge: WorkflowRuntimeBridge;
} {
  const calls: Array<{ method: string; input: unknown }> = [];
  return {
    calls,
    bridge: {
      async activateWorkflow(input) {
        calls.push({ method: 'activateWorkflow', input });
        return { ok: true, ...input };
      },
      async advanceWorkflow(input) {
        calls.push({ method: 'advanceWorkflow', input });
        return { ok: true, ...input };
      },
      async controlWorkflow(input) {
        calls.push({ method: 'controlWorkflow', input });
        return { ok: true, ...input };
      },
    },
  };
}

function createMockHarnessBridge(): {
  spawns: SpawnHarnessInput[];
  bridge: ManagedHarnessToolBridge;
} {
  const spawns: SpawnHarnessInput[] = [];
  const bridge: ManagedHarnessToolBridge = {
    async spawnHarness(input): Promise<ManagedHarnessSpawnResult> {
      spawns.push(input);
      return {
        runId: 'run-t35-1',
        daemonSessionId: 'ds-t35-1',
        harness: input.harness ?? 'claude-code',
        role: input.role ?? 'lo-worker',
        title: input.title ?? 'T35 Worker',
        resolvedModel: 'auto/gemini-4-hydrogen[1m]',
        modelSource: 'provider-slot',
        status: 'running',
        brokerManaged: true,
      };
    },
    async waitHarnesses() {
      return [];
    },
    async listHarnesses() {
      return [];
    },
    async readHarness() {
      throw new Error('not used');
    },
    async steerHarness() {
      throw new Error('not used');
    },
    async abortHarness() {
      throw new Error('not used');
    },
  };
  return { spawns, bridge };
}

describe('T35 Pillar 4 cross-CWD board_read, workflow_advance verdict, and spawn_harness affairKey', () => {
  it('allows same-cwd board_read for normal partners and rejects cross-cwd with [BOARD_CROSS_CWD_FORBIDDEN]', async () => {
    const cwdA = path.resolve('/tmp/mbot-t35-repo-a');
    const cwdB = path.resolve('/tmp/mbot-t35-repo-b');
    const blackboard = new InMemoryBlackboardReader();
    blackboard.setConversationWorkspace('conv-a1', cwdA);
    blackboard.setConversationWorkspace('conv-a2-peer', cwdA);
    blackboard.setConversationWorkspace('conv-b1-other', cwdB);

    blackboard.append('conv-a2-peer', {
      seq: 1,
      authorId: 'mtcode',
      kind: 'turn',
      summary: 'Same workspace peer update',
      createdAt: '2026-12-07T00:00:00.000Z',
    });
    blackboard.append('conv-b1-other', {
      seq: 1,
      authorId: 'default',
      kind: 'turn',
      summary: 'Different workspace secret',
      createdAt: '2026-12-07T00:01:00.000Z',
    });
    blackboard.append('conv-dm-null', {
      seq: 1,
      authorId: 'default',
      kind: 'turn',
      summary: 'DM without cwd',
      createdAt: '2026-12-07T00:02:00.000Z',
    });

    const cwdLookup = new Map<string, string | null>([
      ['conv-a1', cwdA],
      ['conv-a2-peer', cwdA],
      ['conv-b1-other', cwdB],
      ['conv-dm-null', null],
    ]);

    const normalApi = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-a1',
      workspaceRoot: cwdA,
      snapshot: createDummySnapshot('research-auditor'),
      blackboard,
      resolveConversationCwd: async (convId) => cwdLookup.get(convId) ?? null,
    });

    const sameConv = await normalApi.board_read!({ fields: ['conversationId'] });
    assert.equal(sameConv.conversationId, 'conv-a1');

    const sameCwdPeer = await normalApi.board_read!({
      conversationId: 'conv-a2-peer',
      fields: ['conversationId', 'entries.summary'],
    });
    assert.equal(sameCwdPeer.conversationId, 'conv-a2-peer');
    assert.deepEqual(sameCwdPeer.entries, [{ summary: 'Same workspace peer update' }]);

    const sameCwdByPrefix = await normalApi.board_read!({
      conversationId: 'conv-a2',
      fields: ['conversationId'],
    });
    assert.equal(sameCwdByPrefix.conversationId, 'conv-a2-peer');

    await assert.rejects(
      () => normalApi.board_read!({ conversationId: 'conv-b1-other' }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => normalApi.board_read!({ cwd: cwdB }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => normalApi.board_read!({ conversationId: 'conv-dm-null' }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );

    const managedDefaultChild = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-a1',
      workspaceRoot: cwdA,
      snapshot: createDummySnapshot('default'),
      blackboard,
      isManagedChild: true,
      mbotControlEnabled: true,
      resolveConversationCwd: (convId) => cwdLookup.get(convId) ?? null,
    });
    await assert.rejects(
      () => managedDefaultChild.board_read!({ conversationId: 'conv-b1-other' }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );
    assert.equal(BOARD_CROSS_CWD_FORBIDDEN_CODE, '[BOARD_CROSS_CWD_FORBIDDEN]');
  });

  it('allows cross-cwd board_read for @default and mbot-control authorized partners', async () => {
    const cwdA = path.resolve('/tmp/mbot-t35-auth-a');
    const cwdB = path.resolve('/tmp/mbot-t35-auth-b');
    const blackboard = new InMemoryBlackboardReader();
    blackboard.setConversationWorkspace('conv-a', cwdA);
    blackboard.setConversationWorkspace('conv-b', cwdB);
    blackboard.append('conv-b', {
      seq: 1,
      authorId: 'mtcode',
      kind: 'turn',
      summary: 'Repo B summary',
      createdAt: '2026-12-07T00:00:00.000Z',
    });

    const defaultApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-a',
      workspaceRoot: cwdA,
      snapshot: createDummySnapshot('default'),
      blackboard,
      resolveConversationCwd: async (id) => (id === 'conv-b' ? cwdB : cwdA),
    });
    const defaultRead = await defaultApi.board_read!({
      conversationId: 'conv-b',
      fields: ['conversationId', 'entries.summary'],
    });
    assert.equal(defaultRead.conversationId, 'conv-b');
    assert.deepEqual(defaultRead.entries, [{ summary: 'Repo B summary' }]);

    const optedInApi = createCodemodeToolsApi({
      partnerId: 'ops-coordinator',
      conversationId: 'conv-a',
      workspaceRoot: cwdA,
      snapshot: createDummySnapshot('ops-coordinator'),
      blackboard,
      mbotControlEnabled: true,
      resolveConversationCwd: async (id) => (id === 'conv-b' ? cwdB : cwdA),
    });
    const optedInRead = await optedInApi.board_read!({ cwd: cwdB, fields: ['conversationId'] });
    assert.equal(optedInRead.conversationId, 'conv-b');
  });

  it('validates and forwards workflow_advance verdict, evidenceSummary, and failedCriteria', async () => {
    const { calls, bridge } = createMockWorkflowBridge();
    const api = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-wf',
      workspaceRoot: path.resolve('/tmp/mbot-t35-wf'),
      snapshot: createDummySnapshot('lead'),
      workflow: bridge,
    });

    const passedRes = await api.workflow_advance({
      runId: 'run-1',
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
      evidenceSummary: '  All targeted checks passed  ',
      failedCriteria: ['   ', ''],
    });
    assert.equal(passedRes.verdict, 'passed');
    assert.equal(passedRes.evidenceSummary, 'All targeted checks passed');
    assert.equal(passedRes.failedCriteria, undefined);

    const failedRes = await api.workflow_advance({
      runId: 'run-1',
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      evidenceSummary: '  ',
      failedCriteria: ['  missing edge case  ', 'unit test failed'],
    });
    assert.equal(failedRes.verdict, 'failed');
    assert.equal(failedRes.evidenceSummary, undefined);
    assert.deepEqual(failedRes.failedCriteria, ['missing edge case', 'unit test failed']);

    assert.deepEqual(calls[0]?.input, {
      runId: 'run-1',
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
      evidenceSummary: 'All targeted checks passed',
    });
    assert.deepEqual(calls[1]?.input, {
      runId: 'run-1',
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      failedCriteria: ['missing edge case', 'unit test failed'],
    });

    await assert.rejects(
      () =>
        api.workflow_advance({
          stageId: 'verify',
          status: 'completed',
          verdict: 'pending' as 'passed',
        }),
      /\[WORKFLOW_INVALID_INPUT\] Invalid workflow verdict/,
    );
    await assert.rejects(
      () =>
        api.workflow_advance({
          stageId: 'verify',
          status: 'completed',
          evidenceSummary: 123 as unknown as string,
        }),
      /\[WORKFLOW_INVALID_INPUT\] evidenceSummary must be a string/,
    );
    await assert.rejects(
      () =>
        api.workflow_advance({
          stageId: 'verify',
          status: 'failed',
          failedCriteria: ['ok', 42 as unknown as string],
        }),
      /\[WORKFLOW_INVALID_INPUT\] failedCriteria must be an array of strings/,
    );
  });

  it('normalizes and forwards affairKey on spawn_harness', async () => {
    const { spawns, bridge } = createMockHarnessBridge();
    const directTools = createCodemodeHarnessTools(bridge);
    const api = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-h',
      workspaceRoot: path.resolve('/tmp/mbot-t35-h'),
      snapshot: createDummySnapshot('lead'),
      managedHarnesses: bridge,
    });

    await directTools.spawn_harness({
      prompt: 'Implement affair',
      affairKey: '  affair-t35-1  ',
    });
    await api.spawn_harness({
      prompt: 'Blank affair ignored',
      affairKey: '   ',
    });

    assert.equal(spawns[0]?.affairKey, 'affair-t35-1');
    assert.equal(Object.hasOwn(spawns[1]!, 'affairKey'), false);

    await assert.rejects(
      () =>
        api.spawn_harness({
          prompt: 'Bad affairKey',
          affairKey: 99 as unknown as string,
        }),
      /Expected string for "affairKey"/,
    );
  });
});
