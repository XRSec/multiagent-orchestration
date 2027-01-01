/** Purpose: Regress adaptive epoch capacities, scope isolation and idle economics.
 * Context: In-memory coordinator with real cursors, isolated settings and synthetic model usage.
 * Usage: node --test tests/epoch-rollover-policy.test.ts */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { formatEpochHandoffPrompt } from '../src/blackboard/handoff-packet.ts';
import { buildCoordinatorHandoffPacket } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { buildConversationHandoffPacket } from '../src/orchestrator/conversation-history-handoff.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { evaluatePartnerSessionLease } from '../src/orchestrator/session-lease-helper.ts';
import { resolveEpochRolloverPolicy as resolve, type EpochRolloverInput } from '../src/orchestrator/epoch-rollover-policy.ts';
import { EpochRolloverRuntime } from '../src/orchestrator/epoch-rollover-runtime.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';
import type { EngineService } from '../src/engines/engine-service.ts';

const cc = { harness: 'claude-code', modelId: 'gpt-6.3-astra' } as const;
const scope = { ...cc, conversationId: 'c', partnerId: 'agent' };
function limits(input: EpochRolloverInput) {
  const { softPrewarmTokens, hardRolloverTokens } = resolve(input);
  return [softPrewarmTokens, hardRolloverTokens];
}

test('AGY prewarms before native compaction and ignores Claude Code profiles', () => {
  for (const modelId of ['gemini-2.5-pro', 'gemini-3-pro', 'gemini-4-neon', 'gemini-helium', 'gemini-pro-orchestrator-high']) {
    const resolved = resolve({ harness: 'agy', modelId, rolloverProfile: 'extended' });
    assert.equal(resolved.modelWindow, 1000000, modelId);
    assert.deepEqual([resolved.softPrewarmTokens, resolved.hardRolloverTokens], [300000, 400000], modelId);
  }
  for (const modelId of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
    assert.deepEqual(limits({ harness: 'agy', modelId }), [260000, 350000]);
    assert.deepEqual(limits({ harness: 'agy', modelId, providerMaxContextTokens: '200K' }), [117000, 156000]);
  }
});

test('CC profile targets and native 1M families', () => {
  assert.deepEqual(limits(cc), [300000, 400000]);
  assert.deepEqual(limits({ ...cc, rolloverProfile: 'extended' }), [380000, 500000]);
  assert.deepEqual(limits({ ...cc, rolloverProfile: 'compact' }), [150000, 200000]);
  for (const modelId of ['claude-opus-4-7', 'opus-4-10', 'opus-5', 'claude-sonnet-4-6[1m]', 'sonnet-5', 'fable', 'claude-fable-5', 'haiku-5-5', 'custom[1m]']) {
    assert.equal(resolve({ ...cc, modelId }).modelWindow, 1000000, modelId);
  }
});

test('window precedence and safe fallback across OpenAI and unknown models', () => {
  for (const modelId of ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra']) {
    assert.deepEqual(limits({ ...cc, modelId }), [292500, 390000]);
  }
  for (const modelId of ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna']) {
    assert.deepEqual(limits({ ...cc, modelId }), [159120, 212160]);
  }
  for (const modelId of ['claude-sonnet-4-6', 'custom', 'opus-4-6']) {
    assert.deepEqual(limits({ ...cc, modelId, reportedContextWindow: -2, providerMaxContextTokens: 'bad' }), [117000, 156000]);
  }
  assert.deepEqual(limits({ ...cc, providerMaxContextTokens: '272000' }), [159120, 212160]);
  assert.deepEqual(limits({ ...cc, providerMaxContextTokens: '272000', reportedContextWindow: 1000000 }), [300000, 400000]);
});

function fixture(t: TestContext) {
  const store = new DaemonSqliteStore(':memory:');
  t.after(() => store.close());
  const now = new Date().toISOString();
  store.createConversation({ id: 'c', kind: 'group', title: 'Epoch', replyMode: 'mentioned', cwd: '.', keepAlive: true,
    members: [{ conversationId: 'c', partnerId: 'agent', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }], createdAt: now, updatedAt: now });
  const board = new GroupBlackboardStore(store.db);
  let streamSeq = 0;
  const rollover = new EpochRolloverRuntime({ store });
  const coord = new BlackboardCoordinator({ store, blackboardStore: board, orchestration: new PartnerOrchestrationHub(), rollover,
    appendChatMessage: input => store.appendMessage({ ...input, streamSeq: ++streamSeq }) });
  const lease = (nowMs: number, idleRolloverMinTokens?: number) => evaluatePartnerSessionLease({ ...scope, rollover,
    blackboardStore: board, currentRuntimeEpochSha256: 'same', effectiveCwd: process.cwd(), allowIdleRollover: true, nowMs,
    leasePolicy: { idleRolloverMinTokens }, modelOverride: cc.modelId,
    cached: { state: 'idle', harness: cc.harness, modelOverride: cc.modelId, cwd: process.cwd(), runtimeEpochSha256: 'same' } });
  const finish = (totalContextTokens: number, contextWindow?: number) => coord.recordTurnCompletion({ ...scope,
    settled: null, replyText: 'ok', suppressedNoReply: false, usage: { totalContextTokens, contextWindow } });
  return { store, board, rollover, coord, lease, finish };
}

test('runtime window applies before scheduling, persists across frames and stays scoped', async t => {
  const { coord, finish, rollover, lease } = fixture(t);
  finish(180000, 272000);
  await coord.awaitPendingRollovers('c');
  assert.ok(coord.epochStore.getActiveEpoch('c', 'agent')?.handoffPacketJson);
  assert.equal(rollover.resolve(scope).hardRolloverTokens, 212160);
  assert.equal(rollover.resolve({ ...scope, threadId: 'other' }).hardRolloverTokens, 400000);
  assert.equal(rollover.resolve({ ...scope, modelId: 'opus-5' }).hardRolloverTokens, 400000);
  finish(212160);
  assert.equal(lease(Date.now()).action, 'rotate_lease');
  await coord.awaitPendingRollovers('c');
  assert.equal(coord.epochStore.getActiveEpoch('c', 'agent')?.epochNo, 1);
  finish(220000, 1000000);
  await coord.awaitPendingRollovers('c');
  assert.equal(lease(Date.now()).action, 'reuse_hot_lease');
  assert.equal(coord.assembleOutboundPromptWithMeta({ ...scope, userText: 'ok' }).forceFresh, false);
});

test('provider configuration, catalog capacity and live profile changes reach both lease and prompt', t => {
  const { store, coord, finish, rollover, lease } = fixture(t);
  const engine = { configStore: { getConfig: () => ({ activeClaudeProviderId: 'a', claudeProviders: [{ id: 'a', modelSlots: { maxContextTokens: '272000' } }] }) },
    getCachedModelsCatalog: () => ({ models: [{ engine: 'agy', id: 'custom', contextWindow: 500000 }] }) } as unknown as EngineService;
  const runtime = new EpochRolloverRuntime({ store, getEngine: () => engine });
  assert.equal(runtime.resolve(scope).hardRolloverTokens, 212160);
  assert.equal(runtime.resolve({ ...scope, harness: 'agy', modelId: 'custom' }).hardRolloverTokens, 390000);
  finish(201000);
  assert.equal(lease(Date.now()).action, 'reuse_hot_lease');
  rollover.getProfile = () => 'compact';
  assert.equal(lease(Date.now()).action, 'rotate_lease');
  assert.ok(coord.assembleOutboundPromptWithMeta({ ...scope, userText: 'next' }).handoffInjected);
});

test('model-specific declaration and catalog override provider slot fallback', t => {
  const { store } = fixture(t);
  const engine = {
    configStore: {
      getConfig: () => ({
        activeClaudeProviderId: 'proxy',
        claudeProviders: [{
          id: 'proxy',
          modelSlots: { maxContextTokens: '1m' },
          models: [{ id: 'custom-272k', contextWindow: 272000 }],
        }],
      }),
    },
    getCachedModelsCatalog: () => ({
      models: [{ engine: 'claude-code', id: 'catalog-272k', providerId: 'proxy', contextWindow: 272000 }],
    }),
  } as unknown as EngineService;
  const runtime = new EpochRolloverRuntime({ store, getEngine: () => engine });
  const declared = runtime.resolve({ ...scope, modelId: 'custom-272k' });
  assert.equal(declared.modelWindow, 272000);
  assert.deepEqual([declared.softPrewarmTokens, declared.hardRolloverTokens], [159120, 212160]);
  const fromCatalog = runtime.resolve({ ...scope, modelId: 'catalog-272k' });
  assert.equal(fromCatalog.modelWindow, 272000);
  assert.deepEqual([fromCatalog.softPrewarmTokens, fromCatalog.hardRolloverTokens], [159120, 212160]);
  const fallback = runtime.resolve({ ...scope, modelId: 'unlisted-model' });
  assert.equal(fallback.modelWindow, 1000000);
  assert.deepEqual([fallback.softPrewarmTokens, fallback.hardRolloverTokens], [300000, 400000]);
});

for (const tokens of [39999, 40000]) {
  test(`one-hour idle guard at ${tokens} tokens agrees between lease and prompt`, t => {
    const { board, coord, lease, finish } = fixture(t);
    finish(tokens);
    const nowMs = board.getCursor('c', 'agent')!.lastTurnAtMs + 3600000;
    assert.equal(lease(nowMs - 1).action, 'reuse_hot_lease');
    assert.equal(lease(nowMs, 40001).action, 'reuse_hot_lease');
    const decision = lease(nowMs);
    assert.equal(decision.action, tokens < 40000 ? 'reuse_hot_lease' : 'rotate_lease');
    if (decision.action === 'rotate_lease') assert.equal(decision.reason, 'idle_expired');
    const assembled = coord.assembleOutboundPromptWithMeta({ ...scope, nowMs, userText: 'next', hasActiveEngineSession: true });
    assert.equal(assembled.forceFresh, tokens >= 40000);
    assert.equal(assembled.handoffInjected, tokens >= 40000);
  });
}

test('handoff file lists stay local, unique, newest first and bounded in both builders', t => {
  const { board } = fixture(t);
  const build = (threadId?: string) => buildCoordinatorHandoffPacket({ blackboard: board, conversationId: 'c', epochNo: 1, threadId });
  const append = (threadId: string | undefined, ...touchedFiles: string[]) => board.appendEntry({ conversationId: 'c', actorId: 'agent', threadId, summary: 'edit', touchedFiles });
  assert.doesNotMatch(formatEpochHandoffPrompt(build()), /Recent Touched Files/);
  append(undefined, 'main.ts');
  append('sibling', 'hidden.ts');
  append('topic', 'older.ts', 'duplicate.ts', '1', '2', '3', '4', '5', '6', '7');
  append('topic', 'new.ts', 'duplicate.ts');
  const expected = ['new.ts', 'duplicate.ts', 'older.ts', '1', '2', '3', '4', '5'];
  for (const packet of [build('topic'), buildConversationHandoffPacket(board, 'c', 1, 'topic')]) {
    assert.deepEqual(packet.recentTouchedFiles, expected);
    assert.ok(formatEpochHandoffPrompt(packet).includes('## Recent Touched Files\n- ' + expected.join('\n- ')));
  }
  assert.deepEqual(build().recentTouchedFiles, ['main.ts']);
});

test('legacy settings default to balanced and profile patches survive reload', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epoch-settings-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const settings = new WorkbenchSettingsStore({ stateDir, workspaceRoot: stateDir });
  fs.writeFileSync(settings.filePath, '{}');
  assert.equal(settings.getSettings().contextRollover?.claudeProfile, 'balanced');
  settings.updateSettings({ contextRollover: { claudeProfile: 'extended' } });
  settings.updateSettings({ defaultHarness: 'claude-code' });
  assert.equal(settings.getSettings().contextRollover?.claudeProfile, 'extended');
  assert.throws(() => settings.updateSettings({ contextRollover: { claudeProfile: 'other' as never } }));
});
