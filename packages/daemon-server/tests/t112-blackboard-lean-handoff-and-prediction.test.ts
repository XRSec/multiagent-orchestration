/**
 * Purpose: Regression suite for Track T112 (A-62) Pillars 1-4: lean affairs_only projection, bounded Epoch handoff, zero Turn-0 double-injection, capped payload_json snippets, and Companion prediction hygiene.
 * Context: Verifies T112 DoD items across blackboard-projection.ts, handoff-packet.ts, perception-distiller.ts, companion-multi-item.ts, companion-distiller-prompts.ts, and orchestrator handoff helpers.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t112-blackboard-lean-handoff-and-prediction.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:sqlite, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  COMPANION_SYSTEM_PROMPT,
  EPOCH_HANDOFF_MAX_L2_MILESTONES,
  EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS,
  EPOCH_HANDOFF_MAX_L3_TURN_CHARS,
  EPOCH_TAIL_VERBATIM_TURNS,
  GroupAffairsStore,
  GroupBlackboardStore,
  MAX_PAYLOAD_BOT_SUMMARY_CHARS,
  MAX_PAYLOAD_USER_RAW_CHARS,
  assembleBlackboardOutboundPrompt,
  buildEpochHandoffPacket,
  formatEpochHandoffPrompt,
  persistBeat2RichEntries,
  projectBlackboardPayload,
  type BlackboardAffairRecord,
  type BlackboardEntryRecord,
  type EpochHandoffTurn,
  type GroupAffairsSnapshot,
} from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { buildCoordinatorHandoffPacket } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { buildConversationHandoffPacket } from '../src/orchestrator/conversation-history-handoff.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function makeTempStore(prefix: string): { dir: string; store: DaemonSqliteStore; bb: GroupBlackboardStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
  const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(dir, '.mbot') });
  cleanups.push(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, bb };
}

function makeAffair(affairKey: string, status: BlackboardAffairRecord['status'], title: string): BlackboardAffairRecord {
  return {
    id: `aff-${affairKey}`,
    conversationId: 'conv-t112',
    affairKey,
    status,
    title,
    outcome: status === 'done' ? 'Verified done' : null,
    owner: 'lead',
    assignee: 'lead-code',
    workflowRunId: 'run-1',
    stage: 'implement',
    dependsOn: [],
    fromEntries: ['E-1'],
    files: ['src/index.ts'],
    revision: 1,
    verdict: status === 'done' ? 'passed' : 'pending',
    deliverables: [],
    evidence: [],
    updatedAt: '2026-12-12T08:00:00.000Z',
    createdAt: '2026-12-12T07:00:00.000Z',
  };
}

function makeEntryRecord(seq: number): BlackboardEntryRecord {
  return {
    id: `e-${seq}`,
    conversationId: 'conv-t112',
    entrySeq: seq,
    actorId: 'lead-orchestrator',
    summary: `Milestone ${seq} completed`,
    rawMessageId: `msg-${seq}`,
    rawBytes: 128,
    touchedFiles: [`src/file-${seq}.ts`],
    archived: false,
    createdAt: '2026-12-12T08:00:00.000Z',
  };
}

describe('T112 Pillar 1: Lean affairs_only Projection', () => {
  it('excludes bulky affairs.done in affairs_only while keeping active affairs, workflow.activeRun, and backward-compatible full/explicit reads', () => {
    const payload: Record<string, unknown> = {
      conversationId: 'conv-t112',
      leaseEpoch: 3,
      boardRevision: 18,
      updatedAt: '2026-12-12T09:00:00.000Z',
      digests: { global: [{ keyId: 'G-1', content: 'Strict ESM' }], workspace: [], group: [] },
      entries: [{ entrySeq: 1, summary: 'Bulk entry' }],
      cursors: [{ partnerId: 'lead', lastSeenEntrySeq: 1 }],
      affairs: {
        inProgress: [makeAffair('A-62', 'in_progress', 'Track T112')],
        awaitingVerify: [makeAffair('A-61', 'awaiting_verify', 'Track T111')],
        todo: [makeAffair('A-63', 'todo', 'Future track')],
        done: Array.from({ length: 50 }, (_, i) => makeAffair(`A-${i + 1}`, 'done', `Done affair ${i + 1}`)),
        dropped: [makeAffair('A-99', 'dropped', 'Dropped item')],
      } satisfies GroupAffairsSnapshot,
      workflow: {
        definition: null,
        activeRun: { runId: 'run-1', status: 'running', workflowName: 'Dev', currentStageId: 'implement', affairId: 'A-62' },
        recentRuns: [{ runId: 'run-0', status: 'completed' }],
      },
    };

    const affairsOnly = projectBlackboardPayload(payload, { preset: 'affairs_only' });
    assert.deepEqual(
      Object.keys(affairsOnly).sort(),
      ['affairs', 'boardRevision', 'conversationId', 'leaseEpoch', 'updatedAt', 'workflow'],
    );
    const projectedAffairs = affairsOnly.affairs as Record<string, unknown>;
    assert.deepEqual(Object.keys(projectedAffairs).sort(), ['awaitingVerify', 'inProgress', 'todo']);
    assert.equal('done' in projectedAffairs, false);
    assert.equal('dropped' in projectedAffairs, false);
    assert.equal((projectedAffairs.inProgress as unknown[]).length, 1);
    assert.equal((projectedAffairs.awaitingVerify as unknown[]).length, 1);
    assert.equal((projectedAffairs.todo as unknown[]).length, 1);
    const projectedWorkflow = affairsOnly.workflow as Record<string, unknown>;
    assert.ok(projectedWorkflow.activeRun);
    assert.equal('recentRuns' in projectedWorkflow, false);

    // Backward-compatibility: preset: 'full' and explicit fields: ['affairs.done'] must still return affairs.done
    const full = projectBlackboardPayload(payload, { preset: 'full' });
    assert.equal(((full.affairs as Record<string, unknown>).done as unknown[]).length, 50);

    const explicitDone = projectBlackboardPayload(payload, { fields: ['conversationId', 'affairs.done'] });
    assert.equal(((explicitDone.affairs as Record<string, unknown>).done as unknown[]).length, 50);
  });
});

describe('T112 Pillar 2: Bounded Epoch Handoff & Zero Turn-0 Double-Injection', () => {
  it('caps L2 to latest 20 milestones and caps L3 to <= 2400 chars/turn and <= 12000 total chars while keeping rawMessageIds & short turns intact', () => {
    assert.equal(EPOCH_HANDOFF_MAX_L2_MILESTONES, 20);
    assert.equal(EPOCH_HANDOFF_MAX_L3_TURN_CHARS, 2_400);
    assert.equal(EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS, 12_000);

    const entries = Array.from({ length: 30 }, (_, i) => makeEntryRecord(i + 1));
    const oversizedTurns: EpochHandoffTurn[] = [
      { role: 'user', actor: 'user', content: 'Short pin turn 1', rawMessageId: 'raw-1' },
      { role: 'assistant', actor: 'lead', content: 'HEAD_A ' + 'a'.repeat(4_000) + ' TAIL_A', rawMessageId: 'raw-2' },
      { role: 'user', actor: 'user', content: 'HEAD_B ' + 'b'.repeat(3_500) + ' TAIL_B', rawMessageId: 'raw-3' },
      { role: 'assistant', actor: 'lead', content: 'HEAD_C ' + 'c'.repeat(3_200) + ' TAIL_C', rawMessageId: 'raw-4' },
      { role: 'user', actor: 'user', content: 'HEAD_D ' + 'd'.repeat(3_000) + ' TAIL_D', rawMessageId: 'raw-5' },
      { role: 'assistant', actor: 'lead', content: 'HEAD_E ' + 'e'.repeat(2_800) + ' TAIL_E', rawMessageId: 'raw-6' },
    ];

    const packet = buildEpochHandoffPacket({
      epochNo: 2,
      entries,
      recentTurns: oversizedTurns,
    });

    assert.equal(packet.l2Milestones.length, 20);
    assert.ok(packet.l2Milestones[0]!.startsWith('E-11 '));
    assert.ok(packet.l2Milestones[19]!.startsWith('E-30 '));

    assert.equal(packet.l3TailVerbatimTurns.length, EPOCH_TAIL_VERBATIM_TURNS);
    assert.deepEqual(
      packet.l3TailVerbatimTurns.map((t) => t.rawMessageId),
      ['raw-2', 'raw-3', 'raw-4', 'raw-5', 'raw-6'],
    );
    let totalChars = 0;
    for (const turn of packet.l3TailVerbatimTurns) {
      assert.ok(turn.content.length <= EPOCH_HANDOFF_MAX_L3_TURN_CHARS);
      assert.ok(turn.content.includes('[...truncated; use tools.board_raw({ entrySeq }) or raw_message_id for full text...]'));
      totalChars += turn.content.length;
    }
    assert.equal(totalChars, EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS);
    assert.ok(packet.l3TailVerbatimTurns[0]!.content.startsWith('HEAD_A '));
    assert.ok(packet.l3TailVerbatimTurns[0]!.content.endsWith(' TAIL_A'));

    // Short turns stay 100% intact while long turns shrink to fit <= 12000 total
    const mixedTurns: EpochHandoffTurn[] = [
      { role: 'user', actor: 'user', content: 'short-msg-alpha', rawMessageId: 'm-1' },
      { role: 'assistant', actor: 'lead', content: 'L2-' + 'x'.repeat(2_000), rawMessageId: 'm-2' },
      { role: 'user', actor: 'user', content: 'L3-' + 'y'.repeat(2_000), rawMessageId: 'm-3' },
      { role: 'assistant', actor: 'lead', content: 'L4-' + 'z'.repeat(2_000), rawMessageId: 'm-4' },
      { role: 'user', actor: 'user', content: 'L5-' + 'w'.repeat(2_000), rawMessageId: 'm-5' },
      { role: 'assistant', actor: 'lead', content: 'L6-' + 'q'.repeat(2_000), rawMessageId: 'm-6' },
    ];
    const mixedPacket = buildEpochHandoffPacket({
      epochNo: 3,
      recentTurns: mixedTurns,
      tailTurnsLimit: 6,
    });
    assert.equal(mixedPacket.l3TailVerbatimTurns.length, 6);
    assert.equal(mixedPacket.l3TailVerbatimTurns[0]!.content, 'short-msg-alpha');
    const mixedTotal = mixedPacket.l3TailVerbatimTurns.reduce((sum, t) => sum + t.content.length, 0);
    assert.ok(mixedTotal <= EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS);
  });

  it('caps L2 to 20 and L3 bounds in buildCoordinatorHandoffPacket & buildConversationHandoffPacket', () => {
    const { store, bb } = makeTempStore('mbot-t112-handoff-');
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-h',
      kind: 'group',
      title: 'Handoff Bounds',
      replyMode: 'all',
      cwd: os.tmpdir(),
      keepAlive: true,
      createdAt: now,
      updatedAt: now,
      members: [{ conversationId: 'conv-h', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });

    for (let i = 1; i <= 26; i += 1) {
      bb.appendEntry({
        conversationId: 'conv-h',
        actorId: 'lead',
        summary: `Entry ${i}`,
        rawBytes: 100,
      });
    }
    for (let i = 1; i <= 6; i += 1) {
      store.appendMessage({
        streamSeq: i,
        conversationId: 'conv-h',
        senderKind: i % 2 === 1 ? 'user' : 'partner',
        senderId: i % 2 === 1 ? 'user' : 'lead',
        content: `TURN_${i}_HEAD ` + 'm'.repeat(3_000) + ` TURN_${i}_TAIL`,
      });
    }

    const coordPacket = buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: 'conv-h', epochNo: 1 });
    assert.equal(coordPacket.l2Milestones.length, 20);
    assert.ok(coordPacket.l2Milestones[0]!.startsWith('E-7 '));
    assert.equal(coordPacket.l3TailVerbatimTurns.length, EPOCH_TAIL_VERBATIM_TURNS);
    assert.ok(coordPacket.l3TailVerbatimTurns.reduce((s, t) => s + t.content.length, 0) <= EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS);
    for (const turn of coordPacket.l3TailVerbatimTurns) {
      assert.ok(turn.content.length <= EPOCH_HANDOFF_MAX_L3_TURN_CHARS);
    }

    const convPacket = buildConversationHandoffPacket(bb, 'conv-h', 1);
    assert.equal(convPacket.l2Milestones.length, 20);
    assert.equal(convPacket.l3TailVerbatimTurns.length, EPOCH_TAIL_VERBATIM_TURNS);
    assert.ok(convPacket.l3TailVerbatimTurns.reduce((s, t) => s + t.content.length, 0) <= EPOCH_HANDOFF_MAX_L3_TOTAL_CHARS);
  });

  it('emits <group_blackboard mode="handoff_carried"> without duplicate snapshot or <group_affairs> when handoffPrompt is present, and keeps snapshot when absent', () => {
    const { store, bb } = makeTempStore('mbot-t112-outbound-');
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-out',
      kind: 'group',
      title: 'Outbound Room',
      replyMode: 'all',
      cwd: os.tmpdir(),
      keepAlive: true,
      createdAt: now,
      updatedAt: now,
      members: [{ conversationId: 'conv-out', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });
    bb.applyDigestPatches('conv-out', [{ op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Digest S-1 active' }]);
    bb.appendEntry({ conversationId: 'conv-out', actorId: 'lead', summary: 'Prior milestone E-1', rawBytes: 64 });
    const affairs: GroupAffairsSnapshot = {
      inProgress: [makeAffair('A-62', 'in_progress', 'Track T112')],
      awaitingVerify: [],
      todo: [],
      done: [],
    };
    const packet = buildEpochHandoffPacket({
      epochNo: 1,
      l1VerbatimPins: ['S-1: Digest S-1 active'],
      affairs,
      l2Milestones: ['E-1 [lead] Prior milestone E-1 [raw:64b]'],
      recentTurns: [],
    });
    const handoffPrompt = formatEpochHandoffPrompt(packet);

    const carried = assembleBlackboardOutboundPrompt({
      userText: 'Start Epoch 1',
      conversationId: 'conv-out',
      partnerId: 'lead',
      store: bb,
      forceFresh: true,
      affairs,
      handoffPrompt,
      companionBrief: {
        fact: 'User starts epoch 1',
        inferredIntent: '目标: 启动 Epoch 1',
        anchors: ['S-1'],
        briefText: 'Carry S-1 forward.',
        timedOut: false,
        source: 'companion',
      },
      rosterBlock: '<group_roster>lead</group_roster>',
      perceivedIntent: 'route=[lead] goal="Start Epoch 1"',
    });

    assert.equal(carried.mode, 'snapshot');
    assert.equal(carried.includedEntryCount, 0);
    assert.ok(carried.prompt.includes('<group_blackboard mode="handoff_carried" lease_epoch="0" />'));
    assert.equal(carried.prompt.includes('<group_blackboard mode="snapshot"'), false);
    assert.equal(carried.prompt.includes('<group_affairs>'), false);
    assert.ok(carried.prompt.includes('<companion_brief>\nCarry S-1 forward.\n</companion_brief>'));
    assert.ok(carried.prompt.includes('<group_roster>lead</group_roster>'));
    assert.ok(carried.prompt.includes('<epoch_handoff version="1" epoch_no="1"'));
    assert.ok(carried.prompt.includes('<perceived_intent>'));

    // Cold session start without handoffPrompt keeps full <group_blackboard mode="snapshot"> and <group_affairs>
    const cold = assembleBlackboardOutboundPrompt({
      userText: 'Cold start',
      conversationId: 'conv-out',
      partnerId: 'lead',
      store: bb,
      forceFresh: true,
      affairs,
    });
    assert.equal(cold.mode, 'snapshot');
    assert.equal(cold.includedEntryCount, 1);
    assert.ok(cold.prompt.includes('<group_blackboard mode="snapshot" lease_epoch="0">'));
    assert.ok(cold.prompt.includes('- S-1: Digest S-1 active'));
    assert.ok(cold.prompt.includes('- E-1 [lead] Prior milestone E-1'));
    assert.ok(cold.prompt.includes('<group_affairs>'));
  });
});

describe('T112 Pillar 3: Capped payload_json Snippets', () => {
  it('stores distilled fact <= 400 chars in botReply.summary and caps userRequest.raw <= 400 chars while preserving rawMessageId & rawBytes', () => {
    assert.equal(MAX_PAYLOAD_BOT_SUMMARY_CHARS, 400);
    assert.equal(MAX_PAYLOAD_USER_RAW_CHARS, 400);

    const { bb } = makeTempStore('mbot-t112-payload-');
    const longReply = 'RAW_ASSISTANT_HEADER ' + 'very verbose log line '.repeat(400) + ' RAW_END';
    const longUser = 'User asks to implement ' + 'detailed requirement clause '.repeat(40);
    const longFact = 'Distilled outcome summary ' + 'with concrete verification anchor '.repeat(25);

    const single = persistBeat2RichEntries({
      store: bb,
      conversationId: 'conv-pay',
      actorId: 'lead-orchestrator',
      fact: longFact,
      inferredIntent: '目标: 防止 payload_json 膨胀',
      userText: longUser,
      assistantReply: longReply,
      rawMessageId: 'msg-raw-99',
    });

    assert.equal(single.entries.length, 1);
    const entry = single.entries[0]!;
    assert.equal(entry.rawMessageId, 'msg-raw-99');
    assert.equal(entry.rawBytes, Buffer.byteLength(longReply, 'utf8'));
    assert.ok(entry.payload?.botReply?.summary);
    assert.ok(entry.payload!.botReply!.summary.length <= MAX_PAYLOAD_BOT_SUMMARY_CHARS);
    assert.equal(entry.payload!.botReply!.summary.includes('RAW_ASSISTANT_HEADER'), false);
    assert.ok(entry.payload!.botReply!.summary.startsWith('Distilled outcome summary'));
    assert.equal(entry.payload!.botReply!.messageId, 'msg-raw-99');
    assert.ok(entry.payload?.userRequest?.raw);
    assert.ok(entry.payload!.userRequest!.raw.length <= MAX_PAYLOAD_USER_RAW_CHARS);
    assert.equal(entry.payload!.userRequest!.messageId, 'msg-raw-99');

    // Multi-item path also enforces <= 400 char cap on botReply.summary and userRequest.raw
    const multi = persistBeat2RichEntries({
      store: bb,
      conversationId: 'conv-pay',
      actorId: 'lead-orchestrator',
      fact: 'Multi summary',
      rawMessageId: 'msg-raw-100',
      items: [
        {
          topic: 'Item 1',
          fact: 'Short fact',
          userRequest: 'word '.repeat(200),
          botSummary: 'reply '.repeat(200),
        },
      ],
    });
    assert.ok(multi.entries[0]!.payload!.botReply!.summary.length <= MAX_PAYLOAD_BOT_SUMMARY_CHARS);
    assert.ok(multi.entries[0]!.payload!.userRequest!.raw.length <= MAX_PAYLOAD_USER_RAW_CHARS);
    assert.equal(multi.entries[0]!.payload!.botReply!.messageId, 'msg-raw-100');
  });
});

describe('T112 Pillar 4: Companion Prediction Hygiene & Smarter Abstention', () => {
  it('enforces human-user subject, anti-commit-boilerplate, abstention, and conversation cadence rules in COMPANION_SYSTEM_PROMPT', () => {
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Human-User Subject Rule'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('<dispatch_wave_settled>'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('接收波次回调'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('Anti-Boilerplate & Abstention Rule'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('实机验证 / git commit & push'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('OMIT `预测下步`'));
    assert.ok(COMPANION_SYSTEM_PROMPT.includes('U-*'));
  });
});
