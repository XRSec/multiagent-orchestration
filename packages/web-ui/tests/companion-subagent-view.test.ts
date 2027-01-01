/**
 * Purpose: Unit tests for Track T11 Pillar D companion subagent tree node, breadcrumb switcher option, client cache, and meter helpers.
 * Context: Verifies buildCompanionSubagentNode, collectConversationSubagentTree, collectConversationSubagentOptions, and companionClient pure helpers.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/companion-subagent-view.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearCompanionCache,
  computeCompanionTokenProgress,
  fetchConversationCompanion,
  formatCompanionActorLabel,
  formatCompanionTokensCompact,
  getCachedCompanionSnapshot,
  isCompanionAvailable,
  resolveCompanionDigestScopeTag,
} from '../src/api/companionClient.ts';
import { summarizeAutomationAttention } from '../src/features/sidebar/sidebarAutomationModel.ts';
import {
  buildCompanionSubagentNode,
  collectConversationSubagentTree,
  isSubagentNodeActive,
} from '../src/features/sidebar/sidebarSubagentTree.ts';
import {
  collectConversationSubagentOptions,
  isSubagentOptionSelected,
} from '../src/store/subagentRouteModel.ts';
import type {
  BlackboardDigestRecord,
  ConversationCompanionSnapshot,
  ConversationRecord,
  ManagedHarnessRunRecord,
} from '../src/types/index.ts';

function makeCompanionSnapshot(
  overrides: Partial<ConversationCompanionSnapshot> = {},
): ConversationCompanionSnapshot {
  return {
    conversationId: 'conv-1',
    active: true,
    session: {
      daemonSessionId: 'ds_comp_1',
      externalSessionId: 'ext_comp_1',
      harness: 'claude-code',
      model: 'claude-haiku-4-5',
      cumulativeTokens: 12_500,
      tokenWatermark: 80_000,
      updatedAt: '2026-12-05T10:30:00.000Z',
    },
    entries: [
      {
        entrySeq: 1,
        actorId: 'user',
        summary: 'Asked for companion view',
        fact: 'User asked to inspect 1:1 companion distiller',
        inferredIntent: 'Expose companion subagent route in MBot',
        touchedFiles: ['packages/web-ui/src/features/subagent-columns/CompanionSubagentView.tsx'],
        rawBytes: 180,
        createdAt: '2026-12-05T10:29:00.000Z',
      },
    ],
    activeDigests: [
      {
        keyId: 'S-1',
        scopeType: 'group',
        content: 'Companion view renders 80K token meter',
        status: 'active',
        updatedAt: '2026-12-05T10:29:30.000Z',
      },
    ],
    ...overrides,
  };
}

function makeInactiveSnapshot(conversationId = 'conv-1'): ConversationCompanionSnapshot {
  return {
    conversationId,
    active: false,
    session: {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark: 80_000,
      updatedAt: null,
    },
    entries: [],
    activeDigests: [],
  };
}

test('buildCompanionSubagentNode builds companion paneEntry with kind="companion"', () => {
  const snap = makeCompanionSnapshot();
  const node = buildCompanionSubagentNode('conv-1', snap);
  assert.equal(node.id, 'conv-1:companion');
  assert.equal(node.roleLabel, '伴生理解');
  assert.equal(node.title, 'companion');
  assert.equal(node.status, 'completed');
  assert.equal(node.modelLabel, 'claude-haiku-4-5');
  assert.equal(node.harness, 'claude-code');
  assert.equal(node.paneEntry.kind, 'companion');
  assert.equal(node.paneEntry.paneId, 'conv-1:companion');
  assert.equal(node.paneEntry.rootToolCallId, '__companion__');
  assert.equal(isSubagentNodeActive(node, [node.paneEntry]), true);
});

test('collectConversationSubagentTree appends companion node only when companion is active/present', () => {
  const emptyTree = collectConversationSubagentTree({
    conversationId: 'conv-1',
    companionSnapshot: makeInactiveSnapshot('conv-1'),
  });
  assert.equal(emptyTree.length, 0);

  const activeTree = collectConversationSubagentTree({
    conversationId: 'conv-1',
    companionSnapshot: makeCompanionSnapshot(),
  });
  assert.equal(activeTree.length, 1);
  assert.equal(activeTree[0]?.paneEntry.kind, 'companion');
  assert.equal(activeTree[0]?.roleLabel, '伴生理解');
});

test('collectConversationSubagentOptions includes companion option in Level-2 quick switcher and ranks running first', () => {
  const runningRun: ManagedHarnessRunRecord = {
    runId: 'run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'alpha',
    daemonSessionId: 'ds-run-1',
    externalSessionId: null,
    harness: 'claude-code',
    role: 'lo-worker',
    title: 'Implement backend',
    cwd: '/repo',
    resolvedModel: 'claude-sonnet-4-5',
    modelSource: 'explicit',
    effortLevel: 'medium',
    permissionMode: 'default',
    status: 'running',
    brokerManaged: true,
    prompt: 'Work',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:35:00.000Z',
    completedAt: null,
    durationMs: null,
  };

  const options = collectConversationSubagentOptions({
    conversationId: 'conv-1',
    managedRuns: [runningRun],
    companionSnapshot: makeCompanionSnapshot(),
  });

  assert.equal(options.length, 2);
  assert.equal(options[0]?.roleLabel, 'lo-worker');
  assert.equal(options[1]?.id, 'companion:conv-1');
  assert.equal(options[1]?.roleLabel, '伴生理解');
  assert.equal(options[1]?.title, 'companion');
  assert.equal(options[1]?.paneEntry.kind, 'companion');
  assert.equal(isSubagentOptionSelected(options[1]!, options[1]!.paneEntry), true);

  const inactiveOptions = collectConversationSubagentOptions({
    conversationId: 'conv-1',
    companionSnapshot: makeInactiveSnapshot('conv-1'),
  });
  assert.equal(inactiveOptions.length, 0);
});

test('companionClient token meter, actor/digest formatters, and fetch cache work deterministically', async () => {
  clearCompanionCache();
  assert.equal(formatCompanionTokensCompact(0), '0');
  assert.equal(formatCompanionTokensCompact(850), '850');
  assert.equal(formatCompanionTokensCompact(12_500), '13K');
  assert.equal(formatCompanionTokensCompact(4_200), '4.2K');
  assert.equal(formatCompanionTokensCompact(80_000), '80K');

  const normalMeter = computeCompanionTokenProgress(16_000, 80_000);
  assert.equal(normalMeter.percent, 20);
  assert.equal(normalMeter.label, '16K / 80K');
  assert.equal(normalMeter.isNearRollover, false);

  const highMeter = computeCompanionTokenProgress(72_000, 80_000);
  assert.equal(highMeter.percent, 90);
  assert.equal(highMeter.isNearRollover, true);

  assert.equal(formatCompanionActorLabel('user'), '用户');
  assert.equal(formatCompanionActorLabel('partner:lo-worker'), 'lo-worker');
  assert.equal(formatCompanionActorLabel('system:mbot'), 'mbot');

  const gDigest: BlackboardDigestRecord = { keyId: 'G-1', scopeType: 'global', content: 'rule', updatedAt: '' };
  const wDigest: BlackboardDigestRecord = { keyId: 'W-1', scopeType: 'workspace', content: 'repo rule', updatedAt: '' };
  const uDigest: BlackboardDigestRecord = { keyId: 'U-2', scopeType: 'group', content: 'pref', updatedAt: '' };
  const sDigest: BlackboardDigestRecord = { keyId: 'S-3', scopeType: 'group', content: 'state', updatedAt: '' };
  assert.equal(resolveCompanionDigestScopeTag(gDigest), 'G');
  assert.equal(resolveCompanionDigestScopeTag(wDigest), 'W');
  assert.equal(resolveCompanionDigestScopeTag(uDigest), 'U');
  assert.equal(resolveCompanionDigestScopeTag(sDigest), 'S');

  assert.equal(isCompanionAvailable(makeInactiveSnapshot('conv-x')), false);
  assert.equal(isCompanionAvailable(makeCompanionSnapshot()), true);

  const snap = makeCompanionSnapshot({ conversationId: 'conv-fetch-1' });
  const fetched = await fetchConversationCompanion('conv-fetch-1', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: async (url) => {
      assert.equal(url, 'http://127.0.0.1:4310/api/conversations/conv-fetch-1/companion');
      return new Response(JSON.stringify({ ok: true, data: snap }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(fetched.conversationId, 'conv-fetch-1');
  assert.equal(getCachedCompanionSnapshot('conv-fetch-1')?.session.daemonSessionId, 'ds_comp_1');
  clearCompanionCache();
});

test('isCompanionAvailable returns false when distillMode="off" without daemonSessionId even with E-1 entries/digests', () => {
  const legacyOffSnapshot = makeCompanionSnapshot({
    conversationId: 'conv-routine-1',
    active: true,
    distillMode: 'off',
    session: {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark: 80_000,
      updatedAt: null,
    },
  });
  assert.equal(isCompanionAvailable(null), false);
  assert.equal(isCompanionAvailable(undefined), false);
  assert.equal(isCompanionAvailable(legacyOffSnapshot), false);

  const offWithRealSession = makeCompanionSnapshot({
    conversationId: 'conv-off-real',
    active: true,
    distillMode: 'off',
  });
  assert.equal(isCompanionAvailable(offWithRealSession), true);

  const autoEntriesWithoutSession = makeCompanionSnapshot({
    conversationId: 'conv-auto-entries',
    active: true,
    distillMode: 'auto',
    session: {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark: 80_000,
      updatedAt: null,
    },
  });
  assert.equal(isCompanionAvailable(autoEntriesWithoutSession), true);
});

test('collectConversationSubagentTree, subagentRouteModel, and sidebarAutomationModel suppress fake companion nodes', () => {
  const legacyOffSnapshot = makeCompanionSnapshot({
    conversationId: 'conv-routine-legacy',
    active: true,
    distillMode: 'off',
    session: {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark: 80_000,
      updatedAt: null,
    },
  });
  const legacyNoModeSnapshot = makeCompanionSnapshot({
    conversationId: 'conv-routine-legacy',
    active: true,
    session: {
      daemonSessionId: null,
      externalSessionId: null,
      harness: null,
      model: null,
      cumulativeTokens: 0,
      tokenWatermark: 80_000,
      updatedAt: null,
    },
  });
  const routineConv: Pick<ConversationRecord, 'meta'> = { meta: { origin: 'routine' } };
  const ephemeralConv: Pick<ConversationRecord, 'meta'> = { meta: { origin: 'human', ephemeral: true } };

  assert.equal(
    collectConversationSubagentTree({ conversationId: 'conv-routine-legacy', companionSnapshot: legacyOffSnapshot }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentTree({
      conversationId: 'conv-routine-legacy',
      companionSnapshot: legacyOffSnapshot,
      hasCompanion: true,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentTree({
      conversationId: 'conv-1',
      companionSnapshot: makeCompanionSnapshot(),
      hasCompanion: false,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentTree({
      conversationId: 'conv-routine-legacy',
      companionSnapshot: legacyNoModeSnapshot,
      conversation: routineConv,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentTree({
      conversationId: 'conv-routine-legacy',
      companionSnapshot: legacyNoModeSnapshot,
      conversation: ephemeralConv,
      hasCompanion: true,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentTree({
      conversationId: 'conv-eph-real',
      companionSnapshot: makeCompanionSnapshot({ conversationId: 'conv-eph-real', distillMode: 'auto' }),
      conversation: ephemeralConv,
    }).length,
    1,
  );

  assert.equal(
    collectConversationSubagentOptions({
      conversationId: 'conv-routine-legacy',
      companionSnapshot: legacyOffSnapshot,
      conversation: routineConv,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentOptions({
      conversationId: 'conv-routine-legacy',
      companionSnapshot: legacyNoModeSnapshot,
      conversation: ephemeralConv,
    }).length,
    0,
  );
  assert.equal(
    collectConversationSubagentOptions({
      conversationId: 'conv-1',
      companionSnapshot: makeCompanionSnapshot(),
      hasCompanion: false,
    }).length,
    0,
  );

  const routineRecord: ConversationRecord = {
    id: 'conv-routine-legacy',
    kind: 'dm',
    title: '[Routine] Memory Curation',
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: false,
    members: [],
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    meta: { origin: 'routine', ephemeral: true },
  };
  assert.deepEqual(
    summarizeAutomationAttention([routineRecord], {
      activeConversationId: null,
      activeTurnsByScope: {},
      permissionsByConv: {},
      messagesByScope: {},
      lastReadSeqByConv: {},
    }),
    { runningCount: 0, awaitingCount: 0, unreadCount: 0 },
  );
});
