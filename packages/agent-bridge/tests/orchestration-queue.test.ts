/**
 * Purpose: Unit tests for Orca-style PartnerOrchestrationHub FIFO queue, steer promotion, interrupt, and provenance.
 * Context: Validates delegation receipts, queue mutations, safe-stop pausing, and nested caller guards.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PartnerOrchestrationHub,
  type CallerProvenance,
  type ImageAttachment,
  type PartnerDeliveryTarget,
  type SteerFallbackReason,
} from '../src/index.ts';

interface FakeTargetControls {
  target: PartnerDeliveryTarget;
  resumedPrompts: string[];
  steeredPrompts: string[];
  steeredCalls: Array<{ text: string; attachments?: readonly ImageAttachment[] }>;
  stopCalls: number;
  setBusy(next: boolean): void;
  setSteerResult(res: { outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }): void;
}

function createFakeTarget(initialBusy = false): FakeTargetControls {
  let busy = initialBusy;
  let steerResult: { outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason } = {
    outcome: 'injected',
  };
  const resumedPrompts: string[] = [];
  const steeredPrompts: string[] = [];
  const steeredCalls: Array<{ text: string; attachments?: readonly ImageAttachment[] }> = [];
  const controls: FakeTargetControls = {
    resumedPrompts,
    steeredPrompts,
    steeredCalls,
    stopCalls: 0,
    setBusy: (next) => {
      busy = next;
    },
    setSteerResult: (res) => {
      steerResult = res;
    },
    target: {
      isBusy: () => busy,
      async resumeWithPrompt(text: string): Promise<void> {
        resumedPrompts.push(text);
      },
      async steerActiveTurn(text: string, attachments?: readonly ImageAttachment[]) {
        steeredPrompts.push(text);
        steeredCalls.push({ text, attachments });
        return steerResult;
      },
      async requestSafeStop() {
        controls.stopCalls += 1;
        return busy ? 'requested' : 'no-active-turn';
      },
    },
  };
  return controls;
}

const LEAD_PROVENANCE: CallerProvenance = {
  callerId: 'lead-orchestrator',
  callerKind: 'lead',
  attested: true,
};

describe('PartnerOrchestrationHub', () => {
  it('wakes idle partners directly and enqueues FIFO messages when busy with previews', async () => {
    const hub = new PartnerOrchestrationHub();
    const fake = createFakeTarget(false);

    const idleReceipt = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'research-auditor',
      text: 'Verify contracts schema.',
      target: fake.target,
    });
    assert.equal(idleReceipt.wakeKind, 'resumed');
    assert.equal(idleReceipt.queueDepth, 0);
    assert.deepEqual(fake.resumedPrompts, ['Verify contracts schema.']);

    fake.setBusy(true);
    const q1 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'research-auditor',
      text: 'First queued task',
      target: fake.target,
    });
    const q2 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'research-auditor',
      text: 'Second queued task',
      target: fake.target,
    });

    assert.equal(q1.wakeKind, 'queued');
    assert.equal(q1.queueDepth, 1);
    assert.deepEqual(q1.otherQueuedPreviews, []);

    assert.equal(q2.wakeKind, 'queued');
    assert.equal(q2.queueDepth, 2);
    assert.deepEqual(q2.otherQueuedPreviews, ['First queued task']);
  });

  it('supports update, cancel, move, and adjacent-only merge on queued messages', async () => {
    const hub = new PartnerOrchestrationHub();
    const fake = createFakeTarget(true);

    const r1 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-a',
      text: 'Alpha',
      target: fake.target,
    });
    const r2 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-a',
      text: 'Beta',
      target: fake.target,
    });
    const r3 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-a',
      text: 'Gamma',
      target: fake.target,
    });

    assert.ok(r1.queuedMessageId && r2.queuedMessageId && r3.queuedMessageId);
    const updated = hub.updateQueuedMessage('bot-a', r2.queuedMessageId, 'Beta-Edited');
    assert.equal(updated.text, 'Beta-Edited');

    assert.throws(
      () => hub.mergeQueuedMessages('bot-a', r1.queuedMessageId!, r3.queuedMessageId!),
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );

    const merged = hub.mergeQueuedMessages('bot-a', r1.queuedMessageId, r2.queuedMessageId, ' + ');
    assert.equal(merged.text, 'Alpha + Beta-Edited');

    const moved = hub.moveQueuedMessage('bot-a', r3.queuedMessageId, 0);
    assert.deepEqual(
      moved.map((item) => item.text),
      ['Gamma', 'Alpha + Beta-Edited'],
    );

    assert.equal(hub.cancelQueuedMessage('bot-a', r3.queuedMessageId), true);
    assert.equal(hub.cancelQueuedMessage('bot-a', r3.queuedMessageId), false);
    assert.equal(hub.getQueueStatus('bot-a').items.length, 1);
  });

  it('promotes queued messages to steer and falls back cleanly on STEER_UNSUPPORTED', async () => {
    const hub = new PartnerOrchestrationHub();
    const fake = createFakeTarget(true);

    const queued = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-b',
      text: 'Switch focus to gateway tests',
      target: fake.target,
    });
    assert.ok(queued.queuedMessageId);

    fake.setSteerResult({ outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    const fallbackRes = await hub.promoteQueuedToSteer('bot-b', queued.queuedMessageId, fake.target);
    assert.equal(fallbackRes.outcome, 'fallback_queued');
    assert.equal(fallbackRes.reason, 'STEER_UNSUPPORTED');
    assert.equal(hub.getQueueStatus('bot-b').items.length, 1);
    assert.equal(hub.getQueueStatus('bot-b').items[0]?.deliveryMode, 'steer');

    const steerFallbackSend = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-b',
      text: 'Direct steer fallback',
      deliveryMode: 'steer',
      target: fake.target,
    });
    assert.equal(steerFallbackSend.wakeKind, 'queued');
    assert.equal(steerFallbackSend.steerFallbackReason, 'STEER_UNSUPPORTED');

    fake.setSteerResult({ outcome: 'injected' });
    const injectedRes = await hub.promoteQueuedToSteer('bot-b', queued.queuedMessageId, fake.target);
    assert.equal(injectedRes.outcome, 'injected');
    assert.equal(hub.getQueueStatus('bot-b').items.length, 1);
  });

  it('pauses queue on interruptPartner with replacement text and formats Queue note on drain', async () => {
    const hub = new PartnerOrchestrationHub();
    const fake = createFakeTarget(true);

    await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-c',
      text: 'Task one',
      target: fake.target,
    });

    const interrupt = await hub.interruptPartner({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-c',
      replacementText: 'Replacement task two',
      target: fake.target,
    });
    assert.equal(interrupt.stopOutcome, 'requested');
    assert.equal(interrupt.queuePaused, true);
    assert.ok(interrupt.replacementMessageId);
    assert.equal(hub.drainNextForRecipient('bot-c'), undefined);

    hub.setQueuePaused('bot-c', false);
    const first = hub.drainNextForRecipient('bot-c');
    assert.ok(first);
    assert.match(first.formattedText, /^Task one\n\n\(Queue note: 1 more message\(s\) waiting in FIFO queue\.\)$/);

    const second = hub.drainNextForRecipient('bot-c');
    assert.ok(second);
    assert.equal(second.formattedText, 'Replacement task two');
  });

  it('rejects unattested callers and nested subagent delegation to lead', async () => {
    const hub = new PartnerOrchestrationHub();

    await assert.rejects(
      () =>
        hub.sendMessage({
          provenance: { callerId: 'rogue', callerKind: 'root_worker', attested: false },
          recipientId: 'bot-a',
          text: 'Unverified',
        }),
      (err: Error & { code?: string }) => err.code === 'ORCA_UNATTESTED_CALLER',
    );

    await assert.rejects(
      () =>
        hub.sendMessage({
          provenance: { callerId: 'nested-1', callerKind: 'nested_subagent', attested: true },
          recipientId: 'lead-orchestrator',
          text: 'Direct escalation',
          targetIsLead: true,
        }),
      (err: Error & { code?: string }) => err.code === 'ORCA_NESTED_CALLER_FORBIDDEN',
    );
  });

  it('propagates ImageAttachment[] through steerActiveTurn, fallback_queued, and promoteQueuedToSteer', async () => {
    const hub = new PartnerOrchestrationHub();
    const fake = createFakeTarget(true);
    const img: ImageAttachment = {
      id: 'att-1',
      name: 'ui.png',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    };

    const injected = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-img',
      text: 'Inspect this steer screenshot',
      attachments: [img],
      deliveryMode: 'steer',
      target: fake.target,
    });
    assert.equal(injected.wakeKind, 'steered');
    assert.deepEqual(fake.steeredCalls.at(-1), {
      text: 'Inspect this steer screenshot',
      attachments: [img],
    });

    fake.setSteerResult({ outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    const fallback = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'bot-img',
      text: 'Fallback with image',
      attachments: [img],
      deliveryMode: 'steer',
      target: fake.target,
    });
    assert.equal(fallback.wakeKind, 'queued');
    assert.ok(fallback.queuedMessageId);
    const queuedItems = hub.getQueueStatus('bot-img').items;
    assert.equal(queuedItems.length, 1);
    assert.deepEqual(queuedItems[0]?.attachments, [img]);

    fake.setSteerResult({ outcome: 'injected' });
    const promoted = await hub.promoteQueuedToSteer('bot-img', fallback.queuedMessageId, fake.target);
    assert.equal(promoted.outcome, 'injected');
    assert.deepEqual(fake.steeredCalls.at(-1), {
      text: 'Fallback with image',
      attachments: [img],
    });
    assert.equal(hub.getQueueStatus('bot-img').items.length, 0);
  });
});
