/**
 * Purpose: Unit tests for Phase 8 pre-trimmer, 1:1 companion distiller FIFO queue, Three-Gate guards, and 3-layer handoff packet.
 * Context: Verifies trimMessageForDistiller, shouldDistillConversation, Beat 1/2 lifecycle, 80K rollover, and buildEpochHandoffPacket.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/phase8-companion-distiller.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DISTILL_TRIM_HEAD_CHARS,
  DISTILL_TRIM_MID_CHARS,
  DISTILL_TRIM_PASS_THROUGH_CHARS,
  DISTILL_TRIM_TAIL_CHARS,
  trimMessageForDistiller,
} from '../src/blackboard/message-trimmer.ts';
import {
  COMPANION_TOKEN_WATERMARK,
  CompanionDistillerService,
  CompanionSessionQueue,
  DISTILL_PRE_TURN_TIMEOUT_MS,
  EPOCH_HARD_ROLLOVER_TOKENS,
  EPOCH_SOFT_PREWARM_TOKENS,
  EPOCH_TAIL_VERBATIM_TURNS,
  appendCompanionBriefToUserPrompt,
  shouldDistillConversation,
  type Beat2DistilledPayload,
  type CompanionSessionRunner,
  type CompanionSessionTurnInput,
} from '../src/blackboard/companion-distiller.ts';
import {
  buildEpochHandoffPacket,
  formatEpochHandoffPrompt,
} from '../src/blackboard/handoff-packet.ts';
import type { BlackboardDigestRecord, BlackboardEntryRecord } from '../src/blackboard/types.ts';

function makeDigest(
  keyId: string,
  content: string,
  status: BlackboardDigestRecord['status'] = 'active',
): BlackboardDigestRecord {
  return {
    id: `dig-${keyId}`,
    scopeType: keyId.startsWith('G-') ? 'global' : 'group',
    conversationId: keyId.startsWith('G-') ? null : 'conv-1',
    keyId,
    content,
    status,
    supersededBy: null,
    updatedAt: '2026-12-04T00:00:00.000Z',
  };
}

function makeEntry(seq: number, summary: string, rawBytes = 128): BlackboardEntryRecord {
  return {
    id: `entry-${seq}`,
    conversationId: 'conv-1',
    entrySeq: seq,
    actorId: seq % 2 === 1 ? 'user' : 'partner:architect',
    summary,
    rawMessageId: `msg-${seq}`,
    rawBytes,
    touchedFiles: ['packages/daemon-server/src/blackboard/companion-distiller.ts'],
    archived: false,
    createdAt: '2026-12-04T00:00:00.000Z',
  };
}

describe('Phase 8 Message Pre-Trimmer', () => {
  it('passes messages <= 800 chars verbatim without truncation', () => {
    const exact = 'a'.repeat(DISTILL_TRIM_PASS_THROUGH_CHARS);
    const res = trimMessageForDistiller(exact, 'msg-800');
    assert.equal(res.text, exact);
    assert.equal(res.truncated, false);
    assert.equal(res.originalChars, 800);
    assert.equal(res.collapsedBlocks, 0);
  });

  it('collapses fenced code blocks and >=8 line log runs before checking cap', () => {
    const codeLines = Array.from({ length: 20 }, (_, i) => `const x${i} = ${i} * 2;`).join('\n');
    const logLines = Array.from({ length: 10 }, (_, i) => `2026-12-04T00:00:0${i}Z INFO step ${i} ok`).join('\n');
    const input = `Please inspect this build issue:\n\`\`\`ts\n${codeLines}\n\`\`\`\nLogs:\n${logLines}\nKeep the API backwards-compatible.`;

    const res = trimMessageForDistiller(input, 'msg-blocks');
    assert.equal(res.collapsedBlocks, 2);
    assert.equal(res.truncated, true);
    assert.match(res.text, /\[code\/log omitted: 22 lines, \d+ chars\]/);
    assert.match(res.text, /\[code\/log omitted: 10 lines, \d+ chars\]/);
    assert.ok(res.text.includes('Please inspect this build issue:'));
    assert.ok(res.text.includes('Keep the API backwards-compatible.'));
  });

  it('samples Head(250) + Middle(150) + Tail(250) with raw_message_id notice when still > 800 chars', () => {
    const headMarker = `HEAD_START_${'H'.repeat(DISTILL_TRIM_HEAD_CHARS)}`;
    const midMarker = `${'M'.repeat(400)}MID_ANCHOR_${'N'.repeat(400)}`;
    const tailMarker = `${'T'.repeat(DISTILL_TRIM_TAIL_CHARS)}_TAIL_END`;
    const prose = `${headMarker}${midMarker}${tailMarker}`;

    const res = trimMessageForDistiller(prose, 'raw-msg-99');
    assert.equal(res.truncated, true);
    assert.equal(res.originalChars, prose.length);
    assert.ok(res.text.startsWith(headMarker.slice(0, DISTILL_TRIM_HEAD_CHARS)));
    assert.ok(res.text.endsWith(tailMarker.slice(tailMarker.length - DISTILL_TRIM_TAIL_CHARS)));
    assert.ok(res.text.includes('MID_ANCHOR_'));
    assert.ok(res.text.includes(`原长 ${prose.length} 字符, raw_message_id: raw-msg-99`));
    assert.equal(DISTILL_TRIM_MID_CHARS, 150);
  });
});

describe('Phase 8 Three-Gate Isolation', () => {
  it('allows only primary + auto and rejects all non-primary roles or distill_mode=off', () => {
    assert.equal(shouldDistillConversation(undefined, undefined), true);
    assert.equal(shouldDistillConversation('primary', 'auto'), true);
    assert.equal(shouldDistillConversation('primary', 'off'), false);
    assert.equal(shouldDistillConversation('companion_distiller', 'auto'), false);
    assert.equal(shouldDistillConversation('subagent', 'auto'), false);
    assert.equal(shouldDistillConversation('routine', 'auto'), false);
    assert.equal(shouldDistillConversation('ephemeral', 'auto'), false);
  });
});

function makeFifoMockRunner(): { runner: CompanionSessionRunner; calls: CompanionSessionTurnInput[]; getMaxConcurrent: () => number } {
  let activeCount = 0;
  let maxConcurrent = 0;
  let callSeq = 0;
  const calls: CompanionSessionTurnInput[] = [];
  const runner: CompanionSessionRunner = {
    async runTurn(input) {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      calls.push(input);
      await new Promise((resolve) => setTimeout(resolve, 10));
      callSeq += 1;
      activeCount -= 1;
      return {
        companionSessionId: input.resetSession ? `comp-rotated-${callSeq}` : 'comp-seq-1',
        outputText: callSeq === 2
          ? 'not-valid-json summary fallback'
          : JSON.stringify({ fact: `fact-${callSeq}`, inferred_intent: `intent-${callSeq}`, anchors: ['a.ts'] }),
        estimatedTokens: callSeq === 1 ? 82_000 : 500,
      };
    },
  };
  return { runner, calls, getMaxConcurrent: () => maxConcurrent };
}

describe('Phase 8 CompanionDistillerService Lifecycle', () => {
  it('exports expected lifecycle token and timeout constants', () => {
    assert.equal(DISTILL_PRE_TURN_TIMEOUT_MS, 2_800);
    assert.equal(COMPANION_TOKEN_WATERMARK, 80_000);
    assert.equal(EPOCH_SOFT_PREWARM_TOKENS, 180_000);
    assert.equal(EPOCH_HARD_ROLLOVER_TOKENS, 250_000);
    assert.equal(EPOCH_TAIL_VERBATIM_TURNS, 5);
  });

  it('appends <companion_brief> in Beat 1 without mutating verbatim user text and respects gates', async () => {
    const runner: CompanionSessionRunner = {
      async runTurn() {
        return {
          companionSessionId: 'comp-1',
          outputText: JSON.stringify({
            fact: 'User requests Beat 1 brief.',
            inferred_intent: 'Implement Phase 8 companion pre-turn gate.',
            anchors: ['companion-distiller.ts'],
          }),
          estimatedTokens: 320,
        };
      },
    };
    const service = new CompanionDistillerService({ runner });
    const rawPrompt = 'Please design the Beat 1 companion brief for our blackboard pipeline.';

    const brief = await service.runBeat1PreTurn({
      conversationId: 'conv-1',
      userText: rawPrompt,
      rawMessageId: 'msg-1',
      sessionRole: 'primary',
      distillMode: 'auto',
    });
    assert.ok(brief);
    assert.equal(brief.source, 'companion');
    assert.equal(brief.timedOut, false);
    assert.deepEqual(brief.anchors, ['companion-distiller.ts']);

    const outbound = appendCompanionBriefToUserPrompt(rawPrompt, brief);
    assert.ok(outbound.startsWith(rawPrompt));
    assert.ok(outbound.includes('<companion_brief>'));
    assert.ok(outbound.includes('Implement Phase 8 companion pre-turn gate.'));

    assert.equal(await service.runBeat1PreTurn({ conversationId: 'conv-1', userText: rawPrompt, sessionRole: 'subagent' }), null);
    assert.equal(await service.runBeat1PreTurn({ conversationId: 'conv-1', userText: '/compact', sessionRole: 'primary' }), null);
  });

  it('fails open to null when Beat 1 exceeds timeout', async () => {
    const slowRunner: CompanionSessionRunner = {
      async runTurn() {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { companionSessionId: 'comp-slow', outputText: '{"fact":"late"}' };
      },
    };
    const service = new CompanionDistillerService({ runner: slowRunner, preTurnTimeoutMs: 20 });
    const brief = await service.runBeat1PreTurn({
      conversationId: 'conv-timeout',
      userText: 'Analyze why the build cache invalidated across multiple workspaces.',
    });
    assert.equal(brief, null);
    assert.equal(appendCompanionBriefToUserPrompt('Analyze why', brief), 'Analyze why');
    await service.drainConversation('conv-timeout');
  });
});

describe('Phase 8 Serial FIFO Queue & 80K Rollover', () => {
  it('executes Beat 2 strictly serially in FIFO order and triggers 80K self-rollover', async () => {
    const { runner, calls, getMaxConcurrent } = makeFifoMockRunner();
    const service = new CompanionDistillerService({ runner });
    const distilledOrder: string[] = [];
    const onDistilled = (payload: Beat2DistilledPayload): void => {
      distilledOrder.push(`${payload.rawMessageId}:${payload.fact}:${payload.rotatedCompanionSession}:${payload.source}`);
    };

    const p1 = service.enqueueBeat2PostTurn({ conversationId: 'conv-fifo', actorId: 'user', content: 'Turn 1', rawMessageId: 'm1', onDistilled });
    const p2 = service.enqueueBeat2PostTurn({ conversationId: 'conv-fifo', actorId: 'partner:lead', content: 'Turn 2', rawMessageId: 'm2', onDistilled });
    const p3 = service.enqueueBeat2PostTurn({ conversationId: 'conv-fifo', actorId: 'user', content: 'Turn 3', rawMessageId: 'm3', onDistilled });

    await Promise.all([p1, p2, p3]);
    await service.drainConversation('conv-fifo');

    assert.equal(getMaxConcurrent(), 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.resetSession, false);
    assert.equal(calls[1]?.resetSession, true);
    assert.equal(calls[1]?.companionSessionId, null);
    assert.ok(calls[1]?.prompt.includes('Rollover seeds:'));
    assert.equal(calls[2]?.resetSession, false);
    assert.equal(calls[2]?.companionSessionId, 'comp-rotated-2');
    assert.deepEqual(distilledOrder, [
      'm1:fact-1:false:companion',
      'm2:not-valid-json summary fallback:true:fallback',
      'm3:fact-3:false:companion',
    ]);
  });

  it('coalesces queued Beat 2 tail items sharing a coalesceKey', async () => {
    const seen: string[] = [];
    const queue = new CompanionSessionQueue();
    const first = queue.enqueue('conv-c', async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      seen.push('first');
      return 'r1';
    });
    const second = queue.enqueue('conv-c', async () => {
      seen.push('second');
      return 'r2';
    }, { coalesceKey: 'burst' });
    const third = queue.enqueue('conv-c', async () => {
      seen.push('third');
      return 'r3';
    }, { coalesceKey: 'burst' });

    const results = await Promise.all([first, second, third]);
    assert.deepEqual(seen, ['first', 'third']);
    assert.deepEqual(results, ['r1', 'r3', 'r3']);
  });
});

function buildSampleTurns(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'assistant',
    actor: idx % 2 === 0 ? 'user' : 'partner:architect',
    content: `Verbatim turn ${idx + 1}`,
    rawMessageId: `raw-${idx + 1}`,
  }));
}

describe('Phase 8 3-Layer Sandwich Handoff Packet', () => {
  it('builds L1 active pins, L2 sorted E-<seq> milestones, and L3 last 5 verbatim turns', () => {
    const digests = [
      makeDigest('G-1', 'Node >= 22.18 ESM erasableSyntaxOnly'),
      makeDigest('S-1', 'Old state', 'superseded'),
      makeDigest('S-2', 'Phase 8 companion engine active'),
      makeDigest('U-1', 'User prefers concise zh-CN responses'),
    ];
    const entries = [
      makeEntry(12, 'Fixed schema migration [raw:412b]', 412),
      makeEntry(10, 'Initialized blackboard store', 256),
    ];
    const packet = buildEpochHandoffPacket({
      epochNo: 2,
      generatedAt: '2026-12-04T01:00:00.000Z',
      digests,
      entries,
      recentTurns: buildSampleTurns(7),
    });

    assert.equal(packet.version, 1);
    assert.equal(packet.epochNo, 2);
    assert.deepEqual(packet.l1VerbatimPins, [
      'G-1: Node >= 22.18 ESM erasableSyntaxOnly',
      'S-2: Phase 8 companion engine active',
      'U-1: User prefers concise zh-CN responses',
    ]);
    assert.deepEqual(packet.l2Milestones, [
      'E-10 [partner:architect] Initialized blackboard store [raw:256b] [raw_id:msg-10]',
      'E-12 [partner:architect] Fixed schema migration [raw:412b] [raw_id:msg-12]',
    ]);
    assert.equal(packet.l3TailVerbatimTurns.length, EPOCH_TAIL_VERBATIM_TURNS);
    assert.equal(packet.l3TailVerbatimTurns[0]?.rawMessageId, 'raw-3');
    assert.equal(packet.l3TailVerbatimTurns[4]?.rawMessageId, 'raw-7');

    const prompt = formatEpochHandoffPrompt(packet);
    assert.ok(prompt.includes('<epoch_handoff version="1" epoch_no="2" generated_at="2026-12-04T01:00:00.000Z">'));
    assert.ok(prompt.includes('## L1 Verbatim Pin (G/S/U Contracts & Constraints)'));
    assert.ok(prompt.includes('## L2 Distilled Milestones (E-<seq>)'));
    assert.ok(prompt.includes('## L3 Tail Verbatim Window'));
    assert.ok(prompt.includes('Verbatim turn 7'));
    assert.ok(!prompt.includes('Verbatim turn 2'));
    assert.ok(prompt.endsWith('</epoch_handoff>'));
  });
});
