/**
 * Purpose: Unit tests for T34 Pillar 2 codemode board_read and board_affairs_patch tools.
 * Context: Verifies cross-conversation reads by conversationId/prefix/cwd, field/preset projections, fallback reader support, and [MBOT_CONTROL_FORBIDDEN] guardrails.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/board-tools-t34.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge codemode board tools.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createCodemodeBoardTools,
  InMemoryBlackboardReader,
  type BlackboardReader,
} from '../src/codemode/board-tools.ts';

describe('T34 Pillar 2 codemode board_read & board_affairs_patch', () => {
  it('supports same-conv and cross-conv board_read via conversationId, short prefix, and cwd with fields/excludeFields/preset', async () => {
    const reader = new InMemoryBlackboardReader();
    const cwdA = path.resolve('/tmp/mbot-t34-ws-a');
    const cwdB = path.resolve('/tmp/mbot-t34-ws-b');
    reader.setConversationWorkspace('conv-alpha-111', cwdA);
    reader.setConversationWorkspace('conv-beta-222', cwdB);

    reader.append('conv-alpha-111', {
      seq: 1,
      authorId: 'mtcode',
      kind: 'turn',
      summary: 'Alpha task 1',
      topic: 'arch',
      affairId: 'aff-1',
      subIndex: 0,
      payload: { topic: 'arch' },
      createdAt: '2026-12-07T00:00:00.000Z',
    });
    reader.append('conv-beta-222', {
      seq: 1,
      authorId: 'default',
      kind: 'turn',
      summary: 'Beta secret task',
      topic: 'deploy',
      affairId: 'aff-b1',
      subIndex: 1,
      payload: { topic: 'deploy', workflow: { runId: 'run-1', stage: 'build', status: 'running' } },
      createdAt: '2026-12-07T00:01:00.000Z',
    });
    reader.append('conv-beta-222', {
      seq: 2,
      authorId: 'mtcode',
      kind: 'turn',
      summary: 'Beta task 2',
      topic: 'verify',
      affairId: 'aff-b2',
      createdAt: '2026-12-07T00:02:00.000Z',
    });

    await reader.applyDigestPatches({
      conversationId: 'conv-beta-222',
      patches: [{ op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Beta digest state' }],
    });
    await reader.patchAffairs('conv-beta-222', [
      { action: 'ADD', affairKey: 'beta-build', status: 'in_progress', title: 'Build service', owner: 'mtcode' },
      { action: 'ADD', affairKey: 'beta-test', status: 'todo', title: 'Run tests' },
    ]);

    const toolsA = createCodemodeBoardTools('conv-alpha-111', reader);

    // 1. Default same-conversation read preserves rich entry fields
    const selfRead = await toolsA.board_read();
    assert.equal(selfRead.conversationId, 'conv-alpha-111');
    const selfEntries = selfRead.entries as Array<Record<string, unknown>>;
    assert.equal(selfEntries.length, 1);
    assert.equal(selfEntries[0]?.topic, 'arch');
    assert.equal(selfEntries[0]?.affairId, 'aff-1');
    assert.equal(selfEntries[0]?.subIndex, 0);

    // board_page and board_search also preserve rich entry fields
    const pageRes = await toolsA.board_page();
    assert.equal(pageRes.entries[0]?.topic, 'arch');
    assert.equal(pageRes.entries[0]?.affairId, 'aff-1');
    const searchRes = await toolsA.board_search({ query: 'aff-1' });
    assert.equal(searchRes.entries.length, 1);
    assert.equal(searchRes.entries[0]?.subIndex, 0);

    // board_search includes archived entries by default and supports opt-out; board_raw supports rawMessageId lookup
    reader.append('conv-alpha-111', {
      seq: 2,
      authorId: 'default',
      kind: 'turn',
      summary: 'Archived historical report',
      content: 'Full archived body text',
      rawMessageId: 'msg_archived_2',
      archived: true,
      createdAt: '2026-12-07T00:00:30.000Z',
    });
    assert.equal((await toolsA.board_search({ query: 'Archived historical' })).entries.length, 1);
    assert.equal((await toolsA.board_search({ query: 'Archived historical', includeArchived: false })).entries.length, 0);
    assert.equal((await toolsA.board_raw({ rawMessageId: 'msg_archived_2' }))?.content, 'Full archived body text');

    // 2. Cross-conversation read by full conversationId + fields/excludeFields
    const crossById = await toolsA.board_read({
      conversationId: 'conv-beta-222',
      fields: ['conversationId', 'affairs.inProgress', 'entries.summary', 'entries.topic'],
      excludeFields: ['entries.topic'],
      entryLimit: 1,
    });
    assert.equal(crossById.conversationId, 'conv-beta-222');
    assert.equal(crossById.digests, undefined);
    const crossEntries = crossById.entries as Array<Record<string, unknown>>;
    assert.equal(crossEntries.length, 1);
    assert.equal(crossEntries[0]?.summary, 'Beta task 2');
    assert.equal(crossEntries[0]?.topic, undefined);
    const crossAffairs = crossById.affairs as { inProgress: Array<{ affairKey: string }>; todo?: unknown };
    assert.equal(crossAffairs.inProgress.length, 1);
    assert.equal(crossAffairs.inProgress[0]?.affairKey, 'beta-build');
    assert.equal(crossAffairs.todo, undefined);

    // 3. Cross-conversation read by short prefix + affairs_only preset
    const crossByPrefix = await toolsA.board_read({
      conversationId: 'conv-beta',
      preset: 'affairs_only',
    });
    assert.equal(crossByPrefix.conversationId, 'conv-beta-222');
    assert.equal(crossByPrefix.entries, undefined);
    assert.ok(crossByPrefix.affairs);

    // 4. Cross-conversation read by cwd + compact preset
    const crossByCwd = await toolsA.board_read({
      cwd: cwdB,
      preset: 'compact',
    });
    assert.equal(crossByCwd.conversationId, 'conv-beta-222');
    assert.ok(crossByCwd.digests);
    assert.ok(Array.isArray(crossByCwd.entries));
  });

  it('enforces [MBOT_CONTROL_FORBIDDEN] for cross-conv board_affairs_patch unless isCrossConvAuthorized is true', async () => {
    const reader = new InMemoryBlackboardReader();
    const unauthorizedTools = createCodemodeBoardTools('conv-dm', reader);
    const authorizedTools = createCodemodeBoardTools('conv-dm', reader, { isCrossConvAuthorized: true });

    // Same conversation patch works without cross-conv authorization
    const ownPatch = await unauthorizedTools.board_affairs_patch({
      patches: [{ action: 'ADD', affairKey: 'dm-1', title: 'Own task', status: 'in_progress' }],
    });
    assert.equal(ownPatch.applied, 1);
    assert.equal((ownPatch.affairs.inProgress as Array<{ affairKey: string }>)[0]?.affairKey, 'dm-1');

    // Cross-conversation patch throws [MBOT_CONTROL_FORBIDDEN] when unauthorized
    await assert.rejects(
      () =>
        unauthorizedTools.board_affairs_patch({
          conversationId: 'conv-peer',
          patches: [{ action: 'ADD', affairKey: 'peer-1', title: 'Forbidden patch' }],
        }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );

    // Cross-conversation patch succeeds when authorized, including UPDATE/DONE/DROP
    const added = await authorizedTools.board_affairs_patch({
      conversationId: 'conv-peer',
      patches: [
        { action: 'ADD', affairKey: 'peer-1', title: 'Peer task', status: 'todo' },
        { action: 'ADD', affairKey: 'peer-2', title: 'Drop me', status: 'todo' },
      ],
    });
    assert.equal(added.applied, 2);

    const updated = await authorizedTools.board_affairs_patch({
      conversationId: 'conv-peer',
      patches: [
        { action: 'DONE', affairKey: 'peer-1', outcome: 'Completed' },
        { action: 'DROP', affairKey: 'peer-2', outcome: 'Obsolete' },
      ],
    });
    assert.equal(updated.applied, 2);
    const doneList = updated.affairs.done as Array<{ affairKey: string; outcome: string | null }>;
    const droppedList = updated.affairs.dropped as Array<{ affairKey: string }>;
    assert.equal(doneList[0]?.affairKey, 'peer-1');
    assert.equal(doneList[0]?.outcome, 'Completed');
    assert.equal(droppedList[0]?.affairKey, 'peer-2');

    // Validation: empty patches or > 12 patches rejected
    await assert.rejects(() => unauthorizedTools.board_affairs_patch({ patches: [] }), /non-empty "patches"/);
    await assert.rejects(
      () =>
        unauthorizedTools.board_affairs_patch({
          patches: Array.from({ length: 13 }, (_, i) => ({ action: 'ADD' as const, affairKey: `k-${i}` })),
        }),
      /<= 12/,
    );
  });

  it('supports fallback board_read projection on minimal BlackboardReader without readFiltered', async () => {
    const minimalReader: BlackboardReader = {
      async page({ conversationId }) {
        return {
          entries: [
            {
              seq: 1,
              authorId: 'alice',
              kind: 'turn',
              summary: `Summary for ${conversationId}`,
              createdAt: '2026-12-07T00:00:00.000Z',
            },
          ],
        };
      },
      async search() {
        return { entries: [] };
      },
      async raw() {
        return null;
      },
    };
    const tools = createCodemodeBoardTools('conv-min', minimalReader);
    const projected = await tools.board_read({
      conversationId: 'conv-other',
      fields: ['conversationId', 'entries.summary'],
    });
    assert.equal(projected.conversationId, 'conv-other');
    assert.deepEqual(projected.entries, [{ summary: 'Summary for conv-other' }]);
  });
});
