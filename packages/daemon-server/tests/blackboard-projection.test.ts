/**
 * Purpose: Unit tests for Blackboard field projection, preset filtering, dot-path include/exclude, and prototype-pollution guards.
 * Context: Verifies Track T34 Pillar 1 projection utilities in packages/daemon-server/src/blackboard/blackboard-projection.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/blackboard-projection.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildProjectedEntry,
  parseFieldsQueryParam,
  projectBlackboardPayload,
  type BlackboardEntryRecord,
  type BlackboardJsonProjection,
} from '../src/blackboard/index.ts';

function makeSampleProjection(): BlackboardJsonProjection {
  const richEntry = buildProjectedEntry({
    id: 'bb-1',
    conversationId: 'conv-proj',
    entrySeq: 1,
    actorId: 'partner:lead',
    summary: 'Implemented Pillar 1',
    fact: 'Added affairs store and multi-item distiller',
    inferredIntent: '目标: 落地事务总线',
    rawMessageId: 'msg-1',
    rawBytes: 256,
    touchedFiles: ['src/blackboard/group-affairs-store.ts'],
    archived: false,
    createdAt: '2026-12-07T18:00:00.000Z',
    topic: 'Affairs Store',
    affairId: 'A-1',
    subIndex: 0,
    payload: {
      topic: 'Affairs Store',
      userRequest: { raw: 'Add affairs table', messageId: 'msg-1' },
      companionUnderstanding: {
        normalized: 'Create SQLite affairs store',
        inferredIntent: '目标: 落地事务总线',
        anchors: ['A-1'],
      },
      botReply: { summary: 'Done implementing GroupAffairsStore', deliverables: ['group-affairs-store.ts'] },
    },
  } satisfies BlackboardEntryRecord & { fact: string; inferredIntent: string });

  return {
    conversationId: 'conv-proj',
    leaseEpoch: 2,
    boardRevision: 4,
    updatedAt: '2026-12-07T18:05:00.000Z',
    digests: {
      global: [
        {
          id: 'd-g1',
          scopeType: 'global',
          conversationId: null,
          keyId: 'G-1',
          content: 'Node >= 22.18 ESM',
          status: 'active',
          supersededBy: null,
          updatedAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      workspace: [],
      group: [
        {
          id: 'd-s1',
          scopeType: 'group',
          conversationId: 'conv-proj',
          keyId: 'S-1',
          content: 'Pillar 1 active',
          status: 'active',
          supersededBy: null,
          updatedAt: '2026-12-07T18:00:00.000Z',
        },
      ],
    },
    entries: [richEntry],
    cursors: [],
    affairs: {
      done: [],
      awaitingVerify: [
        {
          id: 'a-3',
          conversationId: 'conv-proj',
          affairKey: 'A-3',
          status: 'awaiting_verify',
          title: 'Verify Pillar 1',
          outcome: null,
          owner: 'user',
          assignee: 'partner:qa',
          workflowRunId: 'run-1',
          stage: 'verify',
          dependsOn: [],
          fromEntries: ['E-1'],
          files: ['group-affairs-store.ts'],
          revision: 2,
          verdict: 'pending',
          deliverables: [],
          evidence: [],
          updatedAt: '2026-12-07T18:06:00.000Z',
          createdAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      inProgress: [
        {
          id: 'a-1',
          conversationId: 'conv-proj',
          affairKey: 'A-1',
          status: 'in_progress',
          title: 'Build Pillar 1',
          outcome: null,
          owner: 'user',
          assignee: 'partner:lead',
          workflowRunId: 'run-1',
          stage: 'implement',
          dependsOn: [],
          fromEntries: ['E-1'],
          files: ['group-affairs-store.ts'],
          revision: 1,
          verdict: 'pending',
          deliverables: [],
          evidence: [],
          updatedAt: '2026-12-07T18:05:00.000Z',
          createdAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      todo: [
        {
          id: 'a-2',
          conversationId: 'conv-proj',
          affairKey: 'A-2',
          status: 'todo',
          title: 'Build Pillar 2',
          outcome: null,
          owner: null,
          assignee: null,
          workflowRunId: null,
          stage: null,
          dependsOn: ['A-1'],
          fromEntries: [],
          files: [],
          revision: 1,
          verdict: 'pending',
          deliverables: [],
          evidence: [],
          updatedAt: '2026-12-07T18:00:00.000Z',
          createdAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      dropped: [],
    },
    workflow: {
      definition: null,
      activeRun: {
        runId: 'run-1',
        conversationId: 'conv-proj',
        workflowId: 'wf-1',
        workflowName: 'Standard Dev',
        status: 'running',
        currentStageId: 'implement',
        affairId: 'A-1',
        stages: [{ id: 'implement', label: 'Implement' }],
        stageStates: { implement: { status: 'running' } },
        activatedBy: 'user',
        startedAt: '2026-12-07T18:00:00.000Z',
        updatedAt: '2026-12-07T18:05:00.000Z',
      },
      recentRuns: [],
    },
  };
}

describe('T34 Pillar 1: blackboard-projection presets, dot-paths & security', () => {
  it('supports all 6 presets: full, compact, affairs_only, distiller, worker_brief, and verifier_audit', () => {
    const sample = makeSampleProjection() as unknown as Record<string, unknown>;

    const full = projectBlackboardPayload(sample, { preset: 'full' });
    assert.ok('cursors' in full);
    assert.ok('digests' in full);
    assert.ok('entries' in full);
    assert.ok('affairs' in full);

    const affairsOnly = projectBlackboardPayload(sample, { preset: 'affairs_only' });
    assert.deepEqual(Object.keys(affairsOnly).sort(), ['affairs', 'boardRevision', 'conversationId', 'leaseEpoch', 'updatedAt', 'workflow']);
    assert.equal((affairsOnly.workflow as Record<string, unknown>).activeRun !== undefined, true);
    assert.equal('recentRuns' in (affairsOnly.workflow as Record<string, unknown>), false);

    const compact = projectBlackboardPayload(sample, { preset: 'compact' });
    assert.ok('digests' in compact);
    assert.equal('done' in (compact.affairs as Record<string, unknown>), false);
    assert.ok('inProgress' in (compact.affairs as Record<string, unknown>));
    assert.ok('awaitingVerify' in (compact.affairs as Record<string, unknown>));
    assert.ok('todo' in (compact.affairs as Record<string, unknown>));
    const compactEntry = (compact.entries as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(Object.keys(compactEntry).sort(), ['actorId', 'affairId', 'createdAt', 'entrySeq', 'summary', 'topic']);

    const distiller = projectBlackboardPayload(sample, { preset: 'distiller' });
    const distillerEntry = (distiller.entries as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(Object.keys(distillerEntry).sort(), ['actorId', 'affairId', 'entrySeq', 'fact', 'inferredIntent', 'summary', 'topic']);

    const workerBrief = projectBlackboardPayload(sample, { preset: 'worker_brief' });
    assert.deepEqual(Object.keys(workerBrief).sort(), ['affairs', 'conversationId', 'digests', 'entries']);
    assert.deepEqual(Object.keys(workerBrief.affairs as Record<string, unknown>), ['inProgress']);
    assert.deepEqual(
      Object.keys((workerBrief.entries as Array<Record<string, unknown>>)[0]!).sort(),
      ['affairId', 'companionUnderstanding', 'entrySeq', 'topic', 'touchedFiles'],
    );

    const verifierAudit = projectBlackboardPayload(sample, { preset: 'verifier_audit' });
    assert.deepEqual(Object.keys(verifierAudit).sort(), ['affairs', 'conversationId', 'digests', 'entries']);
    assert.deepEqual(
      Object.keys(verifierAudit.affairs as Record<string, unknown>).sort(),
      ['awaitingVerify', 'inProgress'],
    );
    assert.deepEqual(
      Object.keys((verifierAudit.entries as Array<Record<string, unknown>>)[0]!).sort(),
      ['affairId', 'entrySeq', 'topic', 'touchedFiles', 'userRequest'],
    );
  });

  it('filters nested dot-paths across objects and arrays for both include and exclude', () => {
    const sample = makeSampleProjection() as unknown as Record<string, unknown>;
    const projected = projectBlackboardPayload(sample, {
      fields: ['conversationId', 'entries.userRequest', 'entries.botReply', 'affairs.inProgress', 'digests'],
      excludeFields: ['entries.botReply', 'digests.global'],
    });

    assert.equal(projected.conversationId, 'conv-proj');
    const entry0 = (projected.entries as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(entry0.userRequest, { raw: 'Add affairs table', messageId: 'msg-1' });
    assert.equal('botReply' in entry0, false);
    assert.equal('summary' in entry0, false);

    const affairs = projected.affairs as Record<string, unknown>;
    assert.equal('inProgress' in affairs, true);
    assert.equal('todo' in affairs, false);

    const digests = projected.digests as Record<string, unknown>;
    assert.equal('global' in digests, false);
    assert.ok(Array.isArray(digests.group));
  });

  it('guards against prototype-pollution dot-paths and parses fields query params', () => {
    const sample = makeSampleProjection() as unknown as Record<string, unknown>;
    const malicious = projectBlackboardPayload(sample, {
      fields: ['__proto__.polluted', 'constructor.prototype.hacked', 'entries.__proto__', 'conversationId'],
      excludeFields: ['__proto__', 'entries.constructor'],
    });

    assert.deepEqual(Object.keys(malicious), ['conversationId']);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).hacked, undefined);

    assert.deepEqual(parseFieldsQueryParam(' entries.topic , affairs.todo , '), ['entries.topic', 'affairs.todo']);
    assert.equal(parseFieldsQueryParam('   '), undefined);
    assert.equal(parseFieldsQueryParam(null), undefined);
  });
});
