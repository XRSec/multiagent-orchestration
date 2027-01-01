/**
 * Purpose: End-to-end codemode wiring and unit tests for Track T34 blackboard and workflow tools.
 * Context: Verifies createCodemodeToolsApi, MbotRuntimeMcpServer, barrel exports, CODEMODE_TOOL_DESCRIPTOR, and T34 guards.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  InMemoryBlackboardReader,
  MBOT_CONTROL_FORBIDDEN_CODE,
  MBOT_WORKFLOW_FORBIDDEN_CODE,
  MbotRuntimeMcpServer,
  SCOUT_WORKFLOW_FORBIDDEN_CODE,
  createCodemodeToolsApi,
  type MbotControlBridge,
  type PartnerRuntimeSnapshot,
  type WorkflowRuntimeBridge,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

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
        return { ok: true, runId: 'wf-run-1', ...input };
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

function createMockControlBridge(): {
  calls: Array<{ method: string; args: unknown[] }>;
  bridge: MbotControlBridge;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const noop = async () => ({ ok: true });
  return {
    calls,
    bridge: {
      listPartners: noop,
      getPartner: noop,
      upsertPartner: noop,
      deletePartner: noop,
      getSettings: noop,
      updateSettings: noop,
      listSmartRoutes: noop,
      dispatchConversation: noop,
      getStatus: noop,
      async getWorkflow(conversationId) {
        calls.push({ method: 'getWorkflow', args: [conversationId] });
        return { conversationId, workflow: { name: 'Default Flow' } };
      },
      async upsertWorkflow(conversationId, workflow) {
        calls.push({ method: 'upsertWorkflow', args: [conversationId, workflow] });
        return { conversationId, workflow, saved: true };
      },
      async deleteWorkflow(conversationId) {
        calls.push({ method: 'deleteWorkflow', args: [conversationId] });
        return { conversationId, deleted: true };
      },
    },
  };
}

async function callRuntimeCodemode(
  url: string,
  code: string,
): Promise<{ isError: boolean; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mbot_codemode', arguments: { code } },
    }),
  });
  const payload = (await res.json()) as {
    result: { isError: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: payload.result.isError,
    text: payload.result.content[0]?.text ?? '',
  };
}

describe('T34 codemode wiring: board_read, board_affairs_patch, workflow_*, mbot_*_workflow', () => {
  it('documents all T34 tools in CODEMODE_TOOL_DESCRIPTOR and exports workflow error codes', () => {
    const expectedTools = [
      'board_read',
      'board_affairs_patch',
      'workflow_activate',
      'workflow_advance',
      'workflow_control',
      'mbot_get_workflow',
      'mbot_upsert_workflow',
      'mbot_delete_workflow',
    ];
    for (const tool of expectedTools) {
      assert.match(CODEMODE_TOOL_DESCRIPTOR.description, new RegExp(`\\b${tool}\\b`));
    }
    assert.equal(SCOUT_WORKFLOW_FORBIDDEN_CODE, '[SCOUT_READONLY_FORBIDDEN]');
    assert.equal(MBOT_WORKFLOW_FORBIDDEN_CODE, '[MBOT_WORKFLOW_FORBIDDEN]');
    assert.equal(MBOT_CONTROL_FORBIDDEN_CODE, '[MBOT_CONTROL_FORBIDDEN]');
  });

  it('forwards board_read and board_affairs_patch with validation and isCrossConvAuthorized control', async () => {
    const blackboard = new InMemoryBlackboardReader();
    blackboard.append('conv-peer', {
      seq: 1,
      authorId: 'mtcode',
      kind: 'turn',
      summary: 'Peer implementation ready',
      topic: 'impl',
      affairId: 'aff-1',
      createdAt: '2026-12-07T00:00:00.000Z',
    });

    const restrictedApi = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-self',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('research-auditor'),
      blackboard,
    });
    const crossAuthorizedApi = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-self',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('research-auditor'),
      blackboard,
      isCrossConvAuthorized: true,
    });

    await assert.rejects(
      () => restrictedApi.board_affairs_patch!({ patches: [] }),
      /non-empty "patches"/,
    );
    await assert.rejects(
      () =>
        restrictedApi.board_affairs_patch!({
          patches: [{ action: 'INVALID' as 'ADD', affairKey: 'k-1' }],
        }),
      /action: ADD, UPDATE, DONE, or DROP/,
    );
    await assert.rejects(
      () =>
        restrictedApi.board_affairs_patch!({
          conversationId: 'conv-peer',
          patches: [{ action: 'ADD', affairKey: 'peer-1', title: 'Unauthorized cross patch' }],
        }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    const patched = await crossAuthorizedApi.board_affairs_patch!({
      conversationId: 'conv-peer',
      patches: [{ action: 'ADD', affairKey: 'peer-1', title: 'Authorized patch', status: 'in_progress' }],
    });
    assert.equal(patched.applied, 1);

    const projected = await restrictedApi.board_read!({
      conversationId: 'conv-peer',
      fields: ['conversationId', 'affairs.inProgress', 'entries.summary'],
    });
    assert.equal(projected.conversationId, 'conv-peer');
    assert.deepEqual(projected.entries, [{ summary: 'Peer implementation ready' }]);
    assert.equal(
      ((projected.affairs as { inProgress: Array<{ affairKey: string }> }).inProgress)[0]?.affairKey,
      'peer-1',
    );
  });

  it('wires workflow_activate/advance/control and blocks lo-scout and managed children', async () => {
    const { calls, bridge } = createMockWorkflowBridge();
    const leadApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-wf-1',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('lead'),
      workflow: bridge,
    });
    const scoutApi = createCodemodeToolsApi({
      partnerId: 'lo-scout',
      conversationId: 'conv-wf-1',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('lo-scout'),
      workflow: bridge,
      isReadonlyScout: true,
    });
    const childApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-wf-1',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('lead'),
      workflow: bridge,
      isManagedChild: true,
    });

    const act = await leadApi.workflow_activate({
      workflowId: 'wf-1',
      name: 'Release Flow',
      stages: [{ id: 'build', label: 'Build' }],
    });
    assert.equal(act.ok, true);
    assert.equal(act.runId, 'wf-run-1');

    const adv = await leadApi.workflow_advance({
      runId: 'wf-run-1',
      stageId: 'build',
      status: 'completed',
      note: 'Green',
    });
    assert.equal(adv.status, 'completed');

    const ctrl = await leadApi.workflow_control({ runId: 'wf-run-1', action: 'resume' });
    assert.equal(ctrl.action, 'resume');
    assert.equal(calls.length, 3);

    await assert.rejects(() => scoutApi.workflow_activate({}), /\[SCOUT_READONLY_FORBIDDEN\]/);
    await assert.rejects(
      () => scoutApi.workflow_advance({ stageId: 'build', status: 'completed' }),
      /\[SCOUT_READONLY_FORBIDDEN\]/,
    );
    await assert.rejects(() => scoutApi.workflow_control({ action: 'pause' }), /\[SCOUT_READONLY_FORBIDDEN\]/);

    await assert.rejects(() => childApi.workflow_activate({}), /\[MBOT_WORKFLOW_FORBIDDEN\]/);
    await assert.rejects(
      () => childApi.workflow_advance({ stageId: 'build', status: 'completed' }),
      /\[MBOT_WORKFLOW_FORBIDDEN\]/,
    );
    await assert.rejects(() => childApi.workflow_control({ action: 'abort' }), /\[MBOT_WORKFLOW_FORBIDDEN\]/);
    assert.equal(calls.length, 3);

    const server = new MbotRuntimeMcpServer();
    const { url } = await server.start();
    cleanupQueue.push(() => server.close());
    server.registerSession('tok-lead', leadApi);
    server.registerSession('tok-scout', scoutApi);
    server.registerSession('tok-child', childApi);

    const leadRpc = await callRuntimeCodemode(
      `${url}/tok-lead`,
      'return await tools.workflow_control({ runId: "wf-run-1", action: "pause" });',
    );
    assert.equal(leadRpc.isError, false);
    assert.match(leadRpc.text, /"action":\s*"pause"/);

    const scoutRpc = await callRuntimeCodemode(
      `${url}/tok-scout`,
      'return await tools.workflow_activate({});',
    );
    assert.equal(scoutRpc.isError, true);
    assert.match(scoutRpc.text, /\[SCOUT_READONLY_FORBIDDEN\]/);

    const childRpc = await callRuntimeCodemode(
      `${url}/tok-child`,
      'return await tools.workflow_advance({ stageId: "build", status: "completed" });',
    );
    assert.equal(childRpc.isError, true);
    assert.match(childRpc.text, /\[MBOT_WORKFLOW_FORBIDDEN\]/);
  });

  it('wires mbot_get/upsert/delete_workflow with authorization and [MBOT_CONTROL_FORBIDDEN] guard', async () => {
    const { calls, bridge } = createMockControlBridge();
    const defaultApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-ctrl-1',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('default'),
      controlBridge: bridge,
    });
    const optedInApi = createCodemodeToolsApi({
      partnerId: 'workflow-admin',
      conversationId: 'conv-ctrl-2',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('workflow-admin'),
      mbotControlEnabled: true,
      controlBridge: bridge,
    });
    const deniedApi = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-ctrl-3',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('research-auditor'),
      controlBridge: bridge,
    });

    assert.deepEqual(await defaultApi.mbot_get_workflow({ conversationId: 'conv-target' }), {
      conversationId: 'conv-target',
      workflow: { name: 'Default Flow' },
    });
    assert.deepEqual(
      await optedInApi.mbot_upsert_workflow({
        conversationId: 'conv-target',
        workflow: { name: 'Custom Flow', stages: [{ id: 's1', label: 'Stage 1' }] },
      }),
      {
        conversationId: 'conv-target',
        workflow: { name: 'Custom Flow', stages: [{ id: 's1', label: 'Stage 1' }] },
        saved: true,
      },
    );
    assert.deepEqual(await defaultApi.mbot_delete_workflow({ conversationId: 'conv-target' }), {
      conversationId: 'conv-target',
      deleted: true,
    });
    assert.equal(calls.length, 3);

    await assert.rejects(
      () => deniedApi.mbot_get_workflow({ conversationId: 'conv-target' }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => deniedApi.mbot_upsert_workflow({ conversationId: 'conv-target', workflow: { name: 'X' } }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => deniedApi.mbot_delete_workflow({ conversationId: 'conv-target' }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    assert.equal(calls.length, 3);
  });
});
