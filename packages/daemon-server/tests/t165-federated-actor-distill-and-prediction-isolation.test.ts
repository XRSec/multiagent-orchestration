/**
 * Purpose: Unit and integration tests for Track T165 (A-116) federated actor attribution and distillation/memory/prediction isolation.
 * Context: Verifies actor-isolation-guard.ts, companion-distiller-prompts.ts, companion-distiller.ts, memory-scribe.ts, and perception-distiller.ts.
 * Exports/Usage: Executed via `node --experimental-strip-types --test packages/daemon-server/tests/t165-federated-actor-distill-and-prediction-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:sqlite, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  COMPANION_SYSTEM_PROMPT,
  CompanionDistillerService,
  GroupBlackboardStore,
  MemoryScribeService,
  PartnerMemoryStore,
  buildActorIsolationPromptAddendum,
  distillPreTurnIntent,
  extractMessageActorAttribution,
  filterDigestPatchesForActorIsolation,
  formatActorAttributionLabel,
  formatPerceivedIntentForActor,
  isPersonalDigestPatch,
  stripHostPredictionFromInferredIntent,
  type Beat2DistilledPayload,
  type CompanionSessionRunner,
  type DigestPatch,
  type MessageActorAttribution,
} from '../src/blackboard/index.ts';
import { buildBeat1Prompt, buildBeat2Prompt } from '../src/blackboard/companion-distiller-prompts.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function createTempSqlite(prefix: string): DatabaseSync {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new DatabaseSync(path.join(dir, 'test.sqlite'));
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

const HOST_ACTOR: MessageActorAttribution = {
  actorId: 'human:node_host01',
  actorKind: 'human',
  nodeId: 'node_host01',
  displayName: 'XR',
  nodeAlias: 'xr-mac',
  isLocalHost: true,
};

const PEER_ACTOR: MessageActorAttribution = {
  actorId: 'human:node_peer02',
  actorKind: 'human',
  nodeId: 'node_peer02',
  displayName: 'Alice',
  nodeAlias: 'alice-mbp',
  isLocalHost: false,
};

const REMOTE_AGENT_ACTOR: MessageActorAttribution = {
  actorId: 'agent:lead-code@node_peer02',
  actorKind: 'agent',
  nodeId: 'node_peer02',
  displayName: 'lead-code',
  nodeAlias: 'alice-mbp',
  isLocalHost: false,
};

describe('Track T165 / A-116: Actor Attribution & Patch/Intent Guards', () => {
  it('defaults missing meta.actor to isLocalHost: true for 100% backward compatibility', () => {
    const fromUndefined = extractMessageActorAttribution(undefined, {
      senderKind: 'human',
      senderId: 'user-1',
      localNodeId: 'node_host01',
      localDisplayName: 'XR',
    });
    assert.equal(fromUndefined.isLocalHost, true);
    assert.equal(fromUndefined.actorKind, 'human');
    assert.equal(fromUndefined.nodeId, 'node_host01');
    assert.equal(fromUndefined.displayName, 'XR');

    const fromNull = extractMessageActorAttribution(null);
    assert.equal(fromNull.isLocalHost, true);
    assert.equal(fromNull.actorKind, 'human');

    const fromPartnerFallback = extractMessageActorAttribution({}, {
      senderKind: 'partner',
      senderId: 'lead-code',
      localNodeId: 'node_host01',
    });
    assert.equal(fromPartnerFallback.isLocalHost, true);
    assert.equal(fromPartnerFallback.actorKind, 'agent');
    assert.equal(fromPartnerFallback.actorId, 'lead-code');

    const fromRemoteMeta = extractMessageActorAttribution(
      {
        actor: {
          actorId: 'human:node_peer02',
          actorKind: 'human',
          nodeId: 'node_peer02',
          displayName: 'Alice',
          nodeAlias: 'alice-mbp',
        },
      },
      { localNodeId: 'node_host01' },
    );
    assert.equal(fromRemoteMeta.isLocalHost, false);
    assert.equal(fromRemoteMeta.displayName, 'Alice');
    assert.equal(fromRemoteMeta.nodeAlias, 'alice-mbp');
  });

  it('formats [Host · <name>], [Peer · <name>], and [Agent · <name>@<nodeAlias|nodeId>] labels', () => {
    assert.equal(formatActorAttributionLabel(HOST_ACTOR), '[Host · XR]');
    assert.equal(formatActorAttributionLabel(PEER_ACTOR), '[Peer · Alice]');
    assert.equal(formatActorAttributionLabel(REMOTE_AGENT_ACTOR), '[Agent · lead-code@alice-mbp]');
    assert.equal(
      formatActorAttributionLabel({
        actorId: 'agent:reviewer@node_xyz',
        actorKind: 'agent',
        nodeId: 'node_xyz',
        displayName: 'reviewer',
        isLocalHost: true,
      }),
      '[Agent · reviewer@node_xyz]',
    );
  });

  it('deterministically blocks all U-*/G-* digest patches for remote peers while keeping S-*/W-*', () => {
    const mixedPatches: DigestPatch[] = [
      { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Agreed on Ed25519 envelope format' },
      { op: 'ADD', scopeType: 'workspace', prefix: 'W', content: 'Keep erasableSyntaxOnly: true' },
      { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Alice prefers Vim keybindings' },
      { op: 'ADD', scopeType: 'group', keyId: 'U-9', content: 'Never use semicolons' },
      { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Global user rule from peer' },
      { op: 'ADD', scopeType: 'global', content: 'Implicit global rule without prefix' },
      { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'U-1', content: 'Overwrite host preference' },
      { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-1', newKeyId: 'U-2', content: 'Sneaky U upgrade' },
      { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-2', content: 'Updated milestone S-2' },
      { op: 'REVOKE', scopeType: 'global', targetKeyId: 'G-2' },
      { op: 'REVOKE', scopeType: 'workspace', targetKeyId: 'W-1' },
    ];

    assert.equal(isPersonalDigestPatch(mixedPatches[0]!), false);
    assert.equal(isPersonalDigestPatch(mixedPatches[1]!), false);
    assert.equal(isPersonalDigestPatch(mixedPatches[2]!), true);
    assert.equal(isPersonalDigestPatch(mixedPatches[4]!), true);
    assert.equal(isPersonalDigestPatch(mixedPatches[5]!), true);
    assert.equal(isPersonalDigestPatch(mixedPatches[7]!), true);

    const peerFiltered = filterDigestPatchesForActorIsolation(mixedPatches, false);
    assert.equal(peerFiltered.blockedCount, 7);
    assert.equal(peerFiltered.allowed.length, 4);
    assert.deepEqual(
      peerFiltered.allowed.map((p) => (p.op === 'ADD' ? p.prefix : p.targetKeyId)),
      ['S', 'W', 'S-2', 'W-1'],
    );

    const hostFiltered = filterDigestPatchesForActorIsolation(mixedPatches, true);
    assert.equal(hostFiltered.blockedCount, 0);
    assert.equal(hostFiltered.allowed.length, mixedPatches.length);
  });

  it('strips 预测下步 and 隐含偏好 on remote peer turns while preserving 目标 and 遗留风险', () => {
    const raw = '目标: 统一 WS 协议 | 隐含偏好: 喜欢简洁输出 | 遗留风险: 缺少重连压测 | 预测下步: 让主机批准部署';
    assert.equal(
      stripHostPredictionFromInferredIntent(raw, false),
      '目标: 统一 WS 协议 | 遗留风险: 缺少重连压测',
    );
    assert.equal(stripHostPredictionFromInferredIntent(raw, true), raw);
  });
});

describe('Track T165 / A-116: Companion Prompt & Beat 1/Beat 2 Isolation', () => {
  it('codifies federated attribution and Y vs X_env isolation in prompts', () => {
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('[Host · <name>]'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('[Peer · <name>]'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('[Agent · <name>@<node>]'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('X_env'));

    const addendum = buildActorIsolationPromptAddendum(PEER_ACTOR);
    assert.ok(addendum?.includes('[Peer · Alice]'));
    assert.ok(addendum?.includes('remote_stimulus_X_env'));
    assert.ok(addendum?.includes('FORBIDDEN'));

    const beat1 = buildBeat1Prompt('Let us benchmark WS reconnect', undefined, [], ['S-1: Mesh draft'], PEER_ACTOR);
    assert.ok(beat1.includes('User message ([Peer · Alice]):'));
    assert.ok(beat1.includes('remote_stimulus_X_env'));

    const beat2 = buildBeat2Prompt(
      { actorId: PEER_ACTOR.actorId, actor: PEER_ACTOR },
      'Benchmarked reconnect.',
      [],
      'Please benchmark WS reconnect',
    );
    assert.ok(beat2.includes(`Actor: ${PEER_ACTOR.actorId} [Peer · Alice]`));
    assert.ok(beat2.includes('FORBIDDEN: Do NOT emit U-* or G-* digest patches'));
  });

  it('hard-blocks U-*/G-* patches and strips 预测下步/隐含偏好 in Beat 2 & Beat 1 for remote peers even if LLM emits them', async () => {
    const capturedPrompts: string[] = [];
    const runner: CompanionSessionRunner = {
      async runTurn(turn) {
        capturedPrompts.push(turn.prompt);
        if (turn.prompt.includes('[BEAT-1')) {
          return {
            companionSessionId: 'comp-t165',
            outputText: JSON.stringify({
              _think: 'Peer asked about reconnect.',
              fact: '[Peer · Alice] asked to verify reconnect.',
              inferred_intent: '目标: 验证断线重连 | 隐含偏好: 偏好详细日志 | 预测下步: 检查本地配置',
              anchors: ['federation-peer-client.ts'],
              brief: 'Peer refers to WS reconnect backoff | 预测下步: 等待主机修改',
            }),
          };
        }
        return {
          companionSessionId: 'comp-t165',
          outputText: JSON.stringify({
            _think: 'Turn completed with both shared milestones and leaked peer personal prefs.',
            fact: '[Peer · Alice] and [Agent · lead-code@alice-mbp] aligned WS reconnect backoff.',
            inferred_intent: '目标: 确认指数退避重连 | 隐含偏好: 不要弹窗确认 | 遗留风险: 尚未实机压测 | 预测下步: 提交 PR',
            anchors: ['federation-peer-client.ts', 'S-2'],
            digest_patches: [
              { op: 'ADD', scopeType: 'group', prefix: 'S', content: '[Peer · Alice] Backoff capped at 30s' },
              { op: 'ADD', scopeType: 'workspace', prefix: 'W', content: 'Always verify nonce replay LRU' },
              { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Alice hates verbose tables' },
              { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Global peer rule' },
              { op: 'REVOKE', scopeType: 'group', targetKeyId: 'U-1' },
            ],
            items: [
              {
                topic: 'Reconnect',
                fact: '[Peer · Alice] Verified reconnect backoff.',
                inferred_intent: '目标: 完成退避逻辑 | 隐含偏好: 跳过 lint | 预测下步: 自动推送',
                affair_patch: { action: 'UPDATE', affairKey: 'A-114', status: 'in_progress' },
              },
            ],
            affair_patches: [
              { action: 'UPDATE', affairKey: 'A-114', status: 'awaiting_verify', outcome: 'WS reconnect ready' },
            ],
          }),
        };
      },
    };

    const distiller = new CompanionDistillerService({ runner });

    // 1. Remote peer Beat 1 strips 隐含偏好 / 预测下步
    const peerBrief = await distiller.runBeat1PreTurn({
      conversationId: 'conv-fed-1',
      actor: PEER_ACTOR,
      userText: 'Can we check reconnect backoff now?',
    });
    assert.ok(peerBrief);
    assert.equal(peerBrief.inferredIntent, '目标: 验证断线重连');
    assert.equal(peerBrief.briefText, 'Peer refers to WS reconnect backoff');

    // 2. Remote peer Beat 2 preserves S-*/W-*/A-* with attribution, drops U-*/G-*, strips 隐含偏好/预测下步
    const callbackPayloads: Beat2DistilledPayload[] = [];
    const beat2Peer = await distiller.enqueueBeat2PostTurn({
      conversationId: 'conv-fed-1',
      actorId: PEER_ACTOR.actorId,
      actor: PEER_ACTOR,
      content: 'Aligned WS reconnect backoff.',
      userText: 'Can we check reconnect backoff now?',
      onDistilled: (p) => { callbackPayloads.push(p); },
    });
    assert.ok(beat2Peer);
    assert.equal(callbackPayloads.length, 1);
    const callbackPayload = callbackPayloads[0]!;
    assert.equal(beat2Peer.inferredIntent, '目标: 确认指数退避重连 | 遗留风险: 尚未实机压测');
    assert.equal(beat2Peer.digestPatches?.length, 2);
    assert.deepEqual(
      beat2Peer.digestPatches?.map((p) => (p.op === 'ADD' ? p.prefix : '')),
      ['S', 'W'],
    );
    assert.equal(beat2Peer.items?.[0]?.inferredIntent, '目标: 完成退避逻辑');
    assert.equal(beat2Peer.affairPatches?.[0]?.affairKey, 'A-114');
    assert.equal(callbackPayload.digestPatches?.length, 2);
    assert.equal(callbackPayload.inferredIntent, '目标: 确认指数退避重连 | 遗留风险: 尚未实机压测');

    // 3. Local host Beat 1 & Beat 2 preserve U-*/G-* and 预测下步/隐含偏好 normally
    const hostBrief = await distiller.runBeat1PreTurn({
      conversationId: 'conv-fed-1',
      actor: HOST_ACTOR,
      userText: 'Check my local config please',
    });
    assert.ok(hostBrief);
    assert.ok(hostBrief.inferredIntent.includes('预测下步: 检查本地配置'));
    assert.ok(hostBrief.inferredIntent.includes('隐含偏好: 偏好详细日志'));

    const beat2Host = await distiller.enqueueBeat2PostTurn({
      conversationId: 'conv-fed-1',
      actorId: HOST_ACTOR.actorId,
      actor: HOST_ACTOR,
      content: 'Updated local config.',
      userText: 'Always keep concise output.',
    });
    assert.ok(beat2Host);
    assert.equal(beat2Host.digestPatches?.length, 5);
    assert.ok(beat2Host.inferredIntent.includes('预测下步: 提交 PR'));
    assert.ok(beat2Host.inferredIntent.includes('隐含偏好: 不要弹窗确认'));
    assert.ok(capturedPrompts.some((p) => p.includes('local_host_target_Y')));
  });
});

describe('Track T165 / A-116: MemoryScribe & L0 Perception Subject/Stimulus Isolation', () => {
  it('hard-skips MemoryScribeService with zero LLM calls and zero DB writes when isLocalHostUser is false', async () => {
    const db = createTempSqlite('t165-mem-');
    const store = new PartnerMemoryStore(db);
    let runnerCalls = 0;
    const scribe = new MemoryScribeService({
      store,
      runner: () => {
        runnerCalls += 1;
        return JSON.stringify([
          { category: 'preference', keySlug: 'editor', content: 'Always use tabs', confidence: 0.95 },
        ]);
      },
    });

    const remoteRes1 = await scribe.distillAndPersistTurn({
      partnerId: 'lead-code',
      conversationId: 'conv-fed-1',
      userMessage: 'I always prefer tabs and never use Redis! Remember to use PostgreSQL.',
      assistantReply: 'Noted.',
      isLocalHostUser: false,
    });
    assert.equal(remoteRes1.skippedReason, 'remote_peer_actor');
    assert.equal(remoteRes1.written.length, 0);
    assert.equal(remoteRes1.candidates.length, 0);
    assert.equal(runnerCalls, 0);

    const remoteRes2 = await scribe.distillAndPersistTurn({
      partnerId: 'lead-code',
      conversationId: 'conv-fed-1',
      userMessage: 'Prefer dark mode and avoid semicolons.',
      assistantReply: 'Understood.',
      actor: PEER_ACTOR,
    });
    assert.equal(remoteRes2.skippedReason, 'remote_peer_actor');
    assert.equal(runnerCalls, 0);
    assert.equal(store.listActiveMemories({ partnerId: 'lead-code' }).length, 0);

    // Local host turn writes normally (both explicit isLocalHostUser: true and default omitted)
    const hostRes = await scribe.distillAndPersistTurn({
      partnerId: 'lead-code',
      conversationId: 'conv-fed-1',
      userMessage: 'Always use node:sqlite WAL mode.',
      assistantReply: 'Will do.',
      isLocalHostUser: true,
    });
    assert.equal(hostRes.skippedReason, undefined);
    assert.equal(runnerCalls, 1);
    assert.equal(hostRes.written.length, 1);
    assert.equal(store.listActiveMemories({ partnerId: 'lead-code' }).length, 1);
  });

  it('filters U-*/G-* immediatePatches and marks remote peer perceivedIntent as external stimulus X_env in perception-distiller', async () => {
    const db = createTempSqlite('t165-bb-');
    const bb = new GroupBlackboardStore(db);
    bb.applyDigestPatches('conv-fed-1', [
      { op: 'ADD', scopeType: 'group', keyId: 'U-1', content: 'Host prefers TypeScript strict mode' },
      { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Initial mesh architecture' },
      { op: 'ADD', scopeType: 'global', keyId: 'G-1', content: 'Host global invariant' },
    ]);

    const peerPreTurn = await distillPreTurnIntent({
      conversationId: 'conv-fed-1',
      userText: 'Please review the WS gateway auth flow',
      store: bb,
      partners: [{ partnerId: 'lead-code', name: 'Lead Code', role: 'lead' }],
      actor: PEER_ACTOR,
      distiller: () => ({
        targetPartnerIds: ['lead-code'],
        immediatePatches: [
          { op: 'REVOKE', targetKeyId: 'U-1' },
          { op: 'SUPERSEDE', scopeType: 'global', targetKeyId: 'G-1', content: 'Peer override' },
          { op: 'ADD', scopeType: 'group', prefix: 'S', content: '[Peer · Alice] Reviewing WS gateway auth' },
        ],
        perceivedIntent: '目标: 审查 WS 鉴权 | 隐含偏好: 偏好详细注释 | 预测下步: 让主机批准权限',
      }),
    });

    assert.equal(peerPreTurn.immediatePatches.length, 1);
    assert.equal(peerPreTurn.immediatePatches[0]?.op, 'ADD');
    assert.ok(peerPreTurn.perceivedIntent.startsWith('stimulus=[Peer · Alice]'));
    assert.ok(peerPreTurn.perceivedIntent.includes('目标: 审查 WS 鉴权'));
    assert.equal(peerPreTurn.perceivedIntent.includes('预测下步'), false);
    assert.equal(peerPreTurn.perceivedIntent.includes('隐含偏好'), false);

    // Verify U-1 and G-1 remained active in GroupBlackboardStore while S-* was applied
    const groupDigests = bb.listDigests({ scopeType: 'group', conversationId: 'conv-fed-1', status: 'active' });
    const globalDigests = bb.listDigests({ scopeType: 'global', status: 'active' });
    assert.ok(groupDigests.some((d) => d.keyId === 'U-1'));
    assert.ok(groupDigests.some((d) => d.content.includes('[Peer · Alice]')));
    assert.equal(globalDigests.find((d) => d.keyId === 'G-1')?.content, 'Host global invariant');

    // Host turn keeps normal host prediction without stimulus prefix
    const hostPreTurn = await distillPreTurnIntent({
      conversationId: 'conv-fed-1',
      userText: 'Now run unit tests for WS auth',
      store: bb,
      partners: [{ partnerId: 'lead-code', name: 'Lead Code', role: 'lead' }],
      actor: HOST_ACTOR,
      distiller: () => ({
        targetPartnerIds: ['lead-code'],
        immediatePatches: [{ op: 'ADD', scopeType: 'group', prefix: 'U', content: 'Host prefers fast unit runs' }],
        perceivedIntent: '目标: 运行 WS 鉴权测试 | 预测下步: 查看测试报告',
      }),
    });
    assert.equal(hostPreTurn.immediatePatches.length, 1);
    assert.equal(hostPreTurn.perceivedIntent, '目标: 运行 WS 鉴权测试 | 预测下步: 查看测试报告');
    assert.equal(formatPerceivedIntentForActor('', PEER_ACTOR), '');

    // Default heuristicDistill (no custom distiller) also blocks peer revoke/supersede on U-*/G-*
    const heuristicPeerPreTurn = await distillPreTurnIntent({
      conversationId: 'conv-fed-1',
      userText: 'Please revoke U-1 and investigate WS reconnect',
      store: bb,
      partners: [{ partnerId: 'lead-code', name: 'Lead Code', role: 'lead' }],
      actor: REMOTE_AGENT_ACTOR,
    });
    assert.equal(heuristicPeerPreTurn.immediatePatches.length, 0);
    assert.ok(heuristicPeerPreTurn.perceivedIntent.startsWith('stimulus=[Agent · lead-code@alice-mbp]'));
    assert.ok(bb.listDigests({ scopeType: 'group', conversationId: 'conv-fed-1', status: 'active' }).some((d) => d.keyId === 'U-1'));
  });
});
