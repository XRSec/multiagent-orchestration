/**
 * Purpose: Regression test for A-203 Web UI transient state cleanup when conversations transition to trashedAt != null.
 * Context: Ensures conversation_upserted with trashedAt clears managedHarnessesByConv, openSubagentPanes, and active/queued/wake maps.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/a203-trashed-transient-state-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`), ../src/store/daemonState.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import type { ConversationRecord, DaemonStreamEnvelope, ManagedHarnessRunRecord, SubagentPaneEntry } from '../src/types/index.ts';

function makeConv(id: string, trashedAt: string | null = null): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: id,
    cwd: '/repo',
    replyMode: 'lead',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    archivedAt: null,
    trashedAt,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
  };
}

function makeRun(runId: string, parentConversationId: string, status: ManagedHarnessRunRecord['status'] = 'running'): ManagedHarnessRunRecord {
  return {
    runId,
    parentConversationId,
    parentThreadId: null,
    parentPartnerId: 'lead',
    daemonSessionId: `ds_${runId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lead-code',
    title: 'Worker',
    cwd: '/repo',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'workbench-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status,
    brokerManaged: true,
    prompt: 'work',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    completedAt: null,
    durationMs: null,
  };
}

function makePane(conversationId: string, paneId: string): SubagentPaneEntry {
  return {
    paneId,
    conversationId,
    threadId: null,
    rootToolCallId: paneId,
    pathToolCallIds: [paneId],
    depth: 1,
    roleLabel: 'lead-code',
    harness: 'claude-code',
    kind: 'subagent',
  };
}

describe('A-203: Web UI trashed conversation transient state cleanup', () => {
  it('clears managedHarnessesByConv, openSubagentPanes, and transient scope maps on conversation_upserted with trashedAt != null', () => {
    const convA = makeConv('conv-a', null);
    const convB = makeConv('conv-b', null);
    const initial = {
      ...createInitialDaemonState(),
      conversations: [convA, convB],
      managedHarnessesByConv: {
        'conv-a': [makeRun('run-a1', 'conv-a', 'running')],
        'conv-b': [makeRun('run-b1', 'conv-b', 'running')],
      },
      openSubagentPanes: [makePane('conv-a', 'pane-a'), makePane('conv-b', 'pane-b')],
      permissionsByConv: {
        'conv-a': [{ requestId: 'req-a', daemonSessionId: 'ds-a', conversationId: 'conv-a', threadId: null, partnerId: 'lead', toolName: 'Bash', summary: 'Run', options: [], status: 'pending' as const, createdAt: '2026-12-27T00:00:00.000Z' }],
        'conv-b': [{ requestId: 'req-b', daemonSessionId: 'ds-b', conversationId: 'conv-b', threadId: null, partnerId: 'lead', toolName: 'Bash', summary: 'Run', options: [], status: 'pending' as const, createdAt: '2026-12-27T00:00:00.000Z' }],
      },
      activeTurnsByScope: {
        'conv-a::root': { lead: { conversationId: 'conv-a', threadId: null, partnerId: 'lead', daemonSessionId: 'ds-a', turnId: 't1', status: 'running' as const, thinkingBuffer: '', textBuffer: '', toolCalls: {}, toolCallOrder: [], segments: [], startedAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z' } },
        'conv-b::root': { lead: { conversationId: 'conv-b', threadId: null, partnerId: 'lead', daemonSessionId: 'ds-b', turnId: 't2', status: 'running' as const, thinkingBuffer: '', textBuffer: '', toolCalls: {}, toolCallOrder: [], segments: [], startedAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z' } },
      },
      queuedItemsByScope: {
        'conv-a::root': [{ messageId: 'q-a', conversationId: 'conv-a', threadId: null, recipientId: 'conv-a::main::lead', senderId: 'user', text: 'hi', deliveryMode: 'queue' as const, visibility: 'user' as const, position: 0, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z' }],
        'conv-b::root': [{ messageId: 'q-b', conversationId: 'conv-b', threadId: null, recipientId: 'conv-b::main::lead', senderId: 'user', text: 'hi', deliveryMode: 'queue' as const, visibility: 'user' as const, position: 0, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z' }],
      },
    };

    const trashEnv: DaemonStreamEnvelope = {
      seq: 10,
      conversationId: 'conv-a',
      timestamp: '2026-12-27T01:00:00.000Z',
      payload: { type: 'conversation_upserted', conversation: makeConv('conv-a', '2026-12-27T01:00:00.000Z') },
    };

    const next = applyStreamEnvelope(initial, trashEnv);

    assert.equal(next.managedHarnessesByConv['conv-a'], undefined);
    assert.equal(next.managedHarnessesByConv['conv-b']?.length, 1);
    assert.deepEqual(next.openSubagentPanes.map((p) => p.conversationId), ['conv-b']);
    assert.equal(next.permissionsByConv['conv-a'], undefined);
    assert.equal(next.permissionsByConv['conv-b']?.length, 1);
    assert.equal(next.activeTurnsByScope['conv-a::root'], undefined);
    assert.ok(next.activeTurnsByScope['conv-b::root']);
    assert.equal(next.queuedItemsByScope['conv-a::root'], undefined);
    assert.equal(next.queuedItemsByScope['conv-b::root']?.length, 1);
    assert.ok(next.conversations.find((c) => c.id === 'conv-a')?.trashedAt);

    // Late managed_harness_updated for already-trashed conv-a must not repopulate managedHarnessesByConv
    const lateHarnessEnv: DaemonStreamEnvelope = {
      seq: 11,
      conversationId: 'conv-a',
      timestamp: '2026-12-27T01:00:01.000Z',
      payload: { type: 'managed_harness_updated', run: makeRun('run-a1', 'conv-a', 'aborted') },
    };
    const afterLate = applyStreamEnvelope(next, lateHarnessEnv);
    assert.equal(afterLate.managedHarnessesByConv['conv-a'], undefined);
  });
});
