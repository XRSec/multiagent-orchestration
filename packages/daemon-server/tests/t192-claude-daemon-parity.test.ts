/** Purpose: Verify Claude routing, turn identity, failure and text parity.
 * Context: Isolated dispatch storage and broker terminal replay.
 * Usage: node --test tests/t192-claude-daemon-parity.test.ts */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { buildScopeKey } from '../src/db/sqlite-store.ts';
import { launchOptions, matchPartnerTurn, partnerTurn } from '../src/orchestrator/dispatch-turn.ts';
import type { WorkbenchSettings, SmartRouteRecord } from '../src/contracts.ts';
import type { EngineService } from '../src/engines/engine-service.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-routing.ts';
import { SpawnManagedHarnessBodySchema } from '../src/contracts-managed-harness.ts';
import { cleanReply, completedReply } from '../src/orchestrator/completed-reply.ts';
import { buildProcessSummary } from '../src/imports/trajectory-cache-reader.ts';
import { backfillMissedTerminalTurn } from '../src/orchestrator/broker-reconciler-backfill.ts';

test('canonical permission modes accept wire aliases and reject invalid values', () => {
  for (const [permissionMode, expected] of [['acceptEdits', 'accept-edits'], ['accept-edits', 'accept-edits'], ['bypassPermissions', 'bypass']]) {
    assert.equal(SpawnManagedHarnessBodySchema.parse({ prompt: 'test', permissionMode }).permissionMode, expected);
  }
  assert.throws(() => SpawnManagedHarnessBodySchema.parse({ prompt: 'test', permissionMode: 'unknown' }));
});

test('unpinned workers follow the parent unless explicitly overridden', () => {
  const input = { smartRoutes: [], parentHarness: 'claude-code' as const };
  assert.equal(resolveManagedHarnessModelAndEnv(input).resolvedModel, 'inherit');
  assert.equal(resolveManagedHarnessModelAndEnv({ ...input, harness: 'agy' }).harness, 'agy');
});

function workbenchRouteInput(agyReady = true) {
  const provider = { id: 'claude:relay' };
  const engineService = {
    configStore: {
      getConfig: () => ({ activeClaudeProviderId: provider.id, claudeProviders: [provider] }),
      getActiveClaudeProvider: () => provider,
    },
    hasReadyAgyCredential: () => agyReady,
    isClaudeHarnessAvailable: () => true,
    getBinaryPathOverride: () => undefined,
    getExtraEnv: () => undefined,
  } as unknown as EngineService;
  const aux: SmartRouteRecord = {
    id: 'aux-route', name: 'Aux', strategy: 'ordered', updatedAt: 't', sources: [
      { engine: 'claude-code', modelId: 'claude-sonnet-4-6' },
      { engine: 'agy', modelId: 'gemini-4-hydrogen' },
    ],
  };
  const startup: SmartRouteRecord = { ...aux, id: 'startup-route', name: 'Startup',
    sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }] };
  const settings = { defaultAuxModel: 'route:aux-route', defaultStartupModel: 'route:startup-route',
    defaultPassiveModels: { agy: 'flash', 'claude-code': 'fable' } } as WorkbenchSettings;
  return { settings, smartRoutes: [aux, startup], engineService, resolveAgyIsolation: false };
}

test('direct Claude parent uses the auxiliary route before stale passive aliases', () => {
  const hit = resolveManagedHarnessModelAndEnv({ ...workbenchRouteInput(), parentHarness: 'claude-code',
    parentConfig: { modelOverride: 'codex/gpt-6.3-astra' } });
  assert.equal(hit.harness, 'claude-code');
  assert.equal(hit.resolvedModel, 'claude-sonnet-4-6');
  assert.equal(hit.routeId, 'aux-route');
  assert.equal(hit.modelResolutionKind, 'routed');
  assert.equal(hit.modelSource, 'workbench-default');
});

test('AGY parent prefers the second source and fails over within the auxiliary route', () => {
  for (const ready of [true, false]) {
    const hit = resolveManagedHarnessModelAndEnv({ ...workbenchRouteInput(ready), parentHarness: 'agy' });
    assert.equal(hit.harness, ready ? 'agy' : 'claude-code');
    assert.equal(hit.resolvedModel, ready ? 'gemini-4-hydrogen' : 'claude-sonnet-4-6');
    assert.equal(hit.routeId, 'aux-route');
  }
});

test('startup route precedes passive aliases and explicit harness locks prevent failover', () => {
  const input = workbenchRouteInput();
  const startup = resolveManagedHarnessModelAndEnv({ ...input, parentHarness: 'agy',
    settings: { ...input.settings, defaultAuxModel: 'route:missing' } });
  assert.equal(startup.routeId, 'startup-route');
  assert.equal(startup.resolvedModel, 'gemini-2.5-pro');
  const locked = resolveManagedHarnessModelAndEnv({ ...workbenchRouteInput(false), harness: 'agy', parentHarness: 'claude-code' });
  assert.equal(locked.harness, 'agy');
  assert.equal(locked.resolvedModel, 'flash');
  assert.equal(locked.routeId, undefined);
});

test('durable launch options and exact scope plus turn fence survive reopening', () => {
  const db = new DatabaseSync(':memory:');
  const store = new DispatchJobStore(db);
  const scope = { conversationId: 'c', threadId: null, partnerId: 'worker' };
  const launch = launchOptions({ harness: 'claude-code', model: 'custom', target: 'worker', title: 't', brief: 'b' });
  const job = store.createJob({ ...scope, launch, cwd: '.', parentPartnerId: 'lead', targetPartnerId: 'worker',
    targetKind: 'partner', title: 't', brief: 'b', status: 'running', delivery: 'new', mode: 'read_only' });
  const event = { ...scope, scopeKey: buildScopeKey('c', null, 'worker'), summary: 'done', outcome: 'completed' as const,
    turnId: partnerTurn(store, job).dispatchTurnId };
  const reopened = new DispatchJobStore(db);
  assert.equal(matchPartnerTurn(reopened, event)?.launch?.harness, 'claude-code');
  assert.equal(matchPartnerTurn(reopened, { ...event, scopeKey: 'wrong' }), undefined);
  partnerTurn(store, job);
  assert.equal(matchPartnerTurn(reopened, event), undefined);
  db.close();
});

test('failed runs and failed Agent calls cannot be labeled Completed', () => {
  const failed = buildProcessSummary({ status: 'failed', toolCalls: [] });
  assert.notEqual(failed.label, buildProcessSummary({ toolCalls: [] }).label);
  const call = { toolCallId: 'tool', kind: 'native' as const, canonicalName: 'Agent', toolName: 'Agent',
    arguments: {}, status: 'completed' as const, output: 'Agent type lo-worker not found' };
  assert.equal(buildProcessSummary({ toolCalls: [call, { ...call, toolCallId: 'two', subagent: { status: 'failed' } }] }).failedTools, 2);
});

test('strip protocol prefixes and keep the final answer separate', () => {
  assert.equal(cleanReply(' NO_REPLY\nNO_REPLY完成'), '完成');
  assert.equal(cleanReply('NO_REPLY_CONFIG'), 'NO_REPLY_CONFIG');
  assert.equal(completedReply({ finalText: 'Done' }, 'CheckingDone', 'claude-code'), 'Done');
});

test('broker backfill notifies dispatch even for previously persisted terminal turns', async () => {
  const seen: string[] = [];
  const turnId = 'dispatch:job:attempt';
  backfillMissedTerminalTurn({ descriptor: { harness: 'claude-code' }, conversationId: 'c', threadId: null, partnerId: 'worker',
    currentTurnEvents: [{ kind: 'turn_completed', seq: 3, turnId, finalText: 'Done' }], lastPersistedSeq: 3,
    importStore: { hasPartnerMessageForTurn: () => true }, onDispatchTurnSettled: (s: {summary: string}) => seen.push(s.summary),
  } as unknown as Parameters<typeof backfillMissedTerminalTurn>[0]);
  await Promise.resolve();
  assert.deepEqual(seen, ['Done']);
});
