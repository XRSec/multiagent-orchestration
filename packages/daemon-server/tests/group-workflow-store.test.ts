/**
 * Purpose: Unit tests for GroupWorkflowStore SQLite persistence, workflow run lifecycle, and SSE callback emissions.
 * Context: Verifies stored workflow CRUD, stored & ad-hoc activation, [WORKFLOW_ALREADY_ACTIVE] guard, advance, control, and callbacks.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/group-workflow-store.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { GroupWorkflowStore } from '../src/blackboard/group-workflow-store.ts';
import type { WorkflowUpdatedStreamPayload } from '../src/contracts-workflow.ts';

function createTestStore(): { store: GroupWorkflowStore; events: WorkflowUpdatedStreamPayload[] } {
  const db = new DatabaseSync(':memory:');
  const events: WorkflowUpdatedStreamPayload[] = [];
  const store = new GroupWorkflowStore(db, {
    onWorkflowUpdated: (ev) => events.push(ev),
  });
  return { store, events };
}

describe('GroupWorkflowStore', () => {
  it('supports declarative workflow CRUD, validation, and delete with SSE notifications', () => {
    const { store, events } = createTestStore();
    assert.equal(store.getWorkflow('conv-1'), null);

    assert.throws(
      () => store.upsertWorkflow('conv-1', { name: '  ', stages: [{ id: 's1', label: 'Stage 1' }] }),
      /WORKFLOW_INVALID_INPUT/,
    );
    assert.throws(() => store.upsertWorkflow('conv-1', { name: 'WF', stages: [] }), /WORKFLOW_INVALID_INPUT/);
    assert.throws(
      () =>
        store.upsertWorkflow('conv-1', {
          name: 'WF',
          stages: [
            { id: 'dup', label: 'A' },
            { id: 'dup', label: 'B' },
          ],
        }),
      /duplicate stage id/,
    );
    assert.throws(
      () =>
        store.upsertWorkflow('conv-1', {
          name: 'TooMany',
          stages: Array.from({ length: 21 }, (_, i) => ({ id: `s${i}`, label: `S${i}` })),
        }),
      /at most 20/,
    );

    const snap1 = store.upsertWorkflow('conv-1', {
      name: 'Release Pipeline',
      description: 'Build, test, ship',
      activationHint: 'When releasing',
      stages: [
        { id: 'build', label: 'Build', ownerPartnerId: 'builder' },
        { id: 'verify', label: 'Verify', ownerPartnerId: 'qa', optional: true },
        { id: 'ship', label: 'Ship' },
      ],
    });
    assert.equal(snap1.definition?.name, 'Release Pipeline');
    assert.equal(snap1.definition?.enabled, true);
    assert.equal(snap1.definition?.stages.length, 3);
    const createdId = snap1.definition?.id;
    assert.ok(createdId);

    const snap2 = store.upsertWorkflow('conv-1', {
      name: 'Release Pipeline v2',
      enabled: false,
      stages: [{ id: 'build', label: 'Build Only' }],
    });
    assert.equal(snap2.definition?.id, createdId);
    assert.equal(snap2.definition?.enabled, false);

    const deletedSnap = store.deleteWorkflow('conv-1');
    assert.equal(deletedSnap.definition, null);
    assert.equal(store.getWorkflow('conv-1'), null);
    assert.equal(events.length, 3);
    assert.ok(events.every((e) => e.type === 'workflow_updated' && e.conversationId === 'conv-1'));
  });

  it('activates stored & ad-hoc workflows and enforces [WORKFLOW_ALREADY_ACTIVE]', () => {
    const { store, events } = createTestStore();

    assert.throws(() => store.activateWorkflow('conv-2', {}), /WORKFLOW_NOT_FOUND/);

    store.upsertWorkflow('conv-2', {
      id: 'wf-disabled',
      name: 'Disabled',
      enabled: false,
      stages: [{ id: 's1', label: 'One' }],
    });
    assert.throws(() => store.activateWorkflow('conv-2', {}), /WORKFLOW_DISABLED/);

    store.upsertWorkflow('conv-2', {
      id: 'wf-main',
      name: 'Main Flow',
      enabled: true,
      stages: [
        { id: 'plan', label: 'Plan' },
        { id: 'exec', label: 'Execute' },
      ],
    });
    assert.throws(() => store.activateWorkflow('conv-2', { workflowId: 'other-id' }), /WORKFLOW_ID_MISMATCH/);

    const { workflow, run } = store.activateWorkflow('conv-2', {
      affairId: 'aff-1',
      initialNote: 'Starting plan',
      activatedBy: 'default',
    });
    assert.equal(run.workflowId, 'wf-main');
    assert.equal(run.status, 'running');
    assert.equal(run.currentStageId, 'plan');
    assert.equal(run.affairId, 'aff-1');
    assert.equal(run.activatedBy, 'default');
    assert.equal(run.stageStates.plan?.status, 'running');
    assert.equal(run.stageStates.plan?.note, 'Starting plan');
    assert.equal(run.stageStates.exec?.status, 'pending');
    assert.equal(workflow.activeRun?.runId, run.runId);

    assert.throws(() => store.activateWorkflow('conv-2', {}), /\[WORKFLOW_ALREADY_ACTIVE\]/);

    store.controlWorkflowRun('conv-2', run.runId, 'abort');
    const adhoc = store.activateWorkflow('conv-2', {
      stages: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta' },
      ],
    });
    assert.equal(adhoc.run.workflowName, '临时工作流');
    assert.match(adhoc.run.workflowId, /^adhoc_/);
    assert.equal(adhoc.run.currentStageId, 'a');
    assert.equal(events.length, 5);
  });

  it('advances stages, handles skipped/failed->paused, and auto-completes on final stage', () => {
    const { store, events } = createTestStore();
    const lateEvents: WorkflowUpdatedStreamPayload[] = [];
    store.setOnWorkflowUpdated((ev) => lateEvents.push(ev));

    const { run } = store.activateWorkflow('conv-3', {
      name: '3-Step Flow',
      stages: [
        { id: 's1', label: 'Step 1' },
        { id: 's2', label: 'Step 2' },
        { id: 's3', label: 'Step 3' },
      ],
    });

    const step1Done = store.advanceWorkflow('conv-3', {
      stageId: 's1',
      status: 'completed',
      note: 'Step 1 ok',
    });
    assert.equal(step1Done.run.status, 'running');
    assert.equal(step1Done.run.currentStageId, 's2');
    assert.equal(step1Done.run.stageStates.s1?.status, 'completed');
    assert.ok(step1Done.run.stageStates.s1?.completedAt);
    assert.equal(step1Done.run.stageStates.s2?.status, 'running');

    const step2Failed = store.advanceWorkflow('conv-3', {
      runId: run.runId,
      stageId: 's2',
      status: 'failed',
      note: 'Transient error',
    });
    assert.equal(step2Failed.run.status, 'paused');
    assert.equal(step2Failed.run.stageStates.s2?.status, 'failed');
    assert.equal(step2Failed.run.stageStates.s2?.note, 'Transient error');

    const step2Skipped = store.advanceWorkflow('conv-3', {
      stageId: 's2',
      status: 'skipped',
      note: 'Skipped after inspection',
    });
    assert.equal(step2Skipped.run.status, 'running');
    assert.equal(step2Skipped.run.currentStageId, 's3');
    assert.equal(step2Skipped.run.stageStates.s3?.status, 'running');

    const completed = store.advanceWorkflow('conv-3', {
      stageId: 's3',
      status: 'completed',
      note: 'All done',
    });
    assert.equal(completed.run.status, 'completed');
    assert.equal(completed.run.currentStageId, null);
    assert.ok(completed.run.completedAt);
    assert.equal(completed.workflow.activeRun, null);
    assert.equal(completed.workflow.recentRuns.length, 1);
    assert.equal(events.length, 0);
    assert.equal(lateEvents.length, 5);
  });

  it('supports controlWorkflowRun pause, resume, skip, and abort with SSE callbacks', () => {
    const { store, events } = createTestStore();
    const { run } = store.activateWorkflow('conv-4', {
      name: 'Control Flow',
      stages: [
        { id: 's1', label: 'One' },
        { id: 's2', label: 'Two' },
      ],
    });

    const paused = store.controlWorkflowRun('conv-4', run.runId, 'pause');
    assert.equal(paused.run.status, 'paused');
    assert.throws(() => store.controlWorkflowRun('conv-4', run.runId, 'pause'), /WORKFLOW_INVALID_TRANSITION/);

    const resumed = store.controlWorkflowRun('conv-4', run.runId, 'resume');
    assert.equal(resumed.run.status, 'running');

    const skipped = store.controlWorkflowRun('conv-4', run.runId, 'skip');
    assert.equal(skipped.run.status, 'running');
    assert.equal(skipped.run.currentStageId, 's2');
    assert.equal(skipped.run.stageStates.s1?.status, 'skipped');

    const aborted = store.controlWorkflowRun('conv-4', run.runId, 'abort');
    assert.equal(aborted.run.status, 'aborted');
    assert.equal(aborted.run.currentStageId, null);
    assert.ok(aborted.run.completedAt);
    assert.equal(aborted.workflow.activeRun, null);
    assert.equal(events.length, 5);
  });
});
