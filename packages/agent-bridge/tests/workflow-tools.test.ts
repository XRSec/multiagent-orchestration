/**
 * Purpose: Unit tests for Lead workflow_* runtime tools and mbot-control workflow authoring tools.
 * Context: Verifies role/child/scout guards ([MBOT_WORKFLOW_FORBIDDEN], [SCOUT_READONLY_FORBIDDEN], [MBOT_CONTROL_FORBIDDEN]) and delegation.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/workflow-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../src/codemode/workflow-tools.ts, and ../src/codemode/control-tools.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createCodemodeControlTools,
  type MbotControlBridge,
} from '../src/codemode/control-tools.ts';
import {
  MBOT_WORKFLOW_FORBIDDEN_CODE,
  SCOUT_WORKFLOW_FORBIDDEN_CODE,
  createCodemodeWorkflowTools,
  type WorkflowRuntimeBridge,
} from '../src/codemode/workflow-tools.ts';

function createMockWorkflowBridge(): {
  calls: Array<{ method: string; input: unknown }>;
  bridge: WorkflowRuntimeBridge;
} {
  const calls: Array<{ method: string; input: unknown }> = [];
  const bridge: WorkflowRuntimeBridge = {
    async activateWorkflow(input) {
      calls.push({ method: 'activateWorkflow', input });
      return { ok: true, runId: 'run-1', ...input };
    },
    async advanceWorkflow(input) {
      calls.push({ method: 'advanceWorkflow', input });
      return { ok: true, ...input };
    },
    async controlWorkflow(input) {
      calls.push({ method: 'controlWorkflow', input });
      return { ok: true, ...input };
    },
  };
  return { calls, bridge };
}

function createMockControlWorkflowBridge(): {
  calls: Array<{ method: string; args: unknown[] }>;
  bridge: MbotControlBridge;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const noop = async () => ({ ok: true });
  const bridge: MbotControlBridge = {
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
      return { conversationId, definition: null };
    },
    async upsertWorkflow(conversationId, workflow) {
      calls.push({ method: 'upsertWorkflow', args: [conversationId, workflow] });
      return { conversationId, definition: workflow };
    },
    async deleteWorkflow(conversationId) {
      calls.push({ method: 'deleteWorkflow', args: [conversationId] });
      return { conversationId, deleted: true };
    },
  };
  return { calls, bridge };
}

describe('Lead workflow_* codemode tools', () => {
  it('allows Lead to activate, advance, and control workflows while validating inputs', async () => {
    const { calls, bridge } = createMockWorkflowBridge();
    const tools = createCodemodeWorkflowTools({ bridge, partnerId: 'lead' });

    const activated = await tools.workflow_activate({
      name: 'Feature Delivery',
      stages: [{ id: 'spec', label: 'Spec' }],
      affairId: 'aff-1',
    });
    assert.equal(activated.ok, true);

    const advanced = await tools.workflow_advance({
      runId: 'run-1',
      stageId: 'spec',
      status: 'completed',
      note: 'Spec frozen',
    });
    assert.equal(advanced.status, 'completed');

    const advancedViaDoneAlias = await tools.workflow_advance({
      runId: 'run-1',
      stageId: 'spec',
      status: 'done' as 'completed',
      note: 'Alias check',
    });
    assert.equal(advancedViaDoneAlias.status, 'completed');

    const controlled = await tools.workflow_control({ runId: 'run-1', action: 'pause' });
    assert.equal(controlled.action, 'pause');
    assert.equal(calls.length, 4);

    await assert.rejects(() => tools.workflow_advance({ stageId: '  ', status: 'completed' }), /WORKFLOW_INVALID_INPUT/);
    await assert.rejects(
      () => tools.workflow_advance({ stageId: 'spec', status: 'bogus' as 'completed' }),
      /WORKFLOW_INVALID_INPUT.*valid:.*"completed"/,
    );
    await assert.rejects(
      () => tools.workflow_control({ action: 'invalid' as 'pause' }),
      /WORKFLOW_INVALID_INPUT/,
    );
  });

  it('hard-blocks managed children with [MBOT_WORKFLOW_FORBIDDEN] and lo-scout with [SCOUT_READONLY_FORBIDDEN]', async () => {
    const { calls, bridge } = createMockWorkflowBridge();

    const childTools = createCodemodeWorkflowTools({
      bridge,
      partnerId: 'lead',
      isManagedChild: true,
    });
    await assert.rejects(() => childTools.workflow_activate({}), /\[MBOT_WORKFLOW_FORBIDDEN\]/);
    await assert.rejects(
      () => childTools.workflow_advance({ stageId: 's1', status: 'completed' }),
      /\[MBOT_WORKFLOW_FORBIDDEN\]/,
    );
    await assert.rejects(() => childTools.workflow_control({ action: 'abort' }), /\[MBOT_WORKFLOW_FORBIDDEN\]/);

    const scoutTools = createCodemodeWorkflowTools({
      bridge,
      partnerId: 'lo-scout',
      isReadonlyScout: true,
    });
    await assert.rejects(() => scoutTools.workflow_activate({}), /\[SCOUT_READONLY_FORBIDDEN\]/);
    await assert.rejects(
      () => scoutTools.workflow_advance({ stageId: 's1', status: 'completed' }),
      /\[SCOUT_READONLY_FORBIDDEN\]/,
    );
    await assert.rejects(() => scoutTools.workflow_control({ action: 'pause' }), /\[SCOUT_READONLY_FORBIDDEN\]/);

    assert.equal(calls.length, 0);
    assert.equal(MBOT_WORKFLOW_FORBIDDEN_CODE, '[MBOT_WORKFLOW_FORBIDDEN]');
    assert.equal(SCOUT_WORKFLOW_FORBIDDEN_CODE, '[SCOUT_READONLY_FORBIDDEN]');
  });
});

describe('mbot-control workflow authoring tools', () => {
  it('allows @default partners and blocks unauthorized partners and managed children with [MBOT_CONTROL_FORBIDDEN]', async () => {
    const { calls, bridge } = createMockControlWorkflowBridge();

    const allowed = createCodemodeControlTools({ partnerId: 'default', bridge });
    assert.deepEqual(await allowed.mbot_get_workflow({ conversationId: 'conv-1' }), {
      conversationId: 'conv-1',
      definition: null,
    });
    assert.deepEqual(
      await allowed.mbot_upsert_workflow({
        conversationId: 'conv-1',
        workflow: { name: 'CI', stages: [{ id: 'test', label: 'Test' }] },
      }),
      {
        conversationId: 'conv-1',
        definition: { name: 'CI', stages: [{ id: 'test', label: 'Test' }] },
      },
    );
    assert.deepEqual(await allowed.mbot_delete_workflow({ conversationId: 'conv-1' }), {
      conversationId: 'conv-1',
      deleted: true,
    });
    assert.equal(calls.length, 3);

    const unauthorized = createCodemodeControlTools({ partnerId: 'research-auditor', bridge });
    await assert.rejects(() => unauthorized.mbot_get_workflow({ conversationId: 'conv-1' }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(
      () => unauthorized.mbot_upsert_workflow({ conversationId: 'conv-1', workflow: { name: 'X' } }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => unauthorized.mbot_delete_workflow({ conversationId: 'conv-1' }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    const managedChild = createCodemodeControlTools({
      partnerId: 'default',
      mbotControlEnabled: true,
      isManagedChild: true,
      bridge,
    });
    await assert.rejects(() => managedChild.mbot_get_workflow({ conversationId: 'conv-1' }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(
      () => managedChild.mbot_upsert_workflow({ conversationId: 'conv-1', workflow: { name: 'X' } }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    await assert.rejects(
      () => managedChild.mbot_delete_workflow({ conversationId: 'conv-1' }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    assert.equal(calls.length, 3);
  });
});
