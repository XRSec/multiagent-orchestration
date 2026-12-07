/**
 * Purpose: Unit tests for PartnerOrchestrationHub mutation observer, FIFO queue hydration, and T20 harness contracts.
 * Context: Validates write-through observer snapshots across queue mutations, silent boot hydration, and wait/notifyOnComplete contracts.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --workspace @multiagent/agent-bridge test`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  DEFAULT_WAIT_HARNESS_CHUNK_MS,
  PartnerOrchestrationHub,
  createCodemodeHarnessTools,
  type CallerProvenance,
  type ImageAttachment,
  type ManagedHarnessAbortResult,
  type ManagedHarnessListItem,
  type ManagedHarnessReadResult,
  type ManagedHarnessSpawnResult,
  type ManagedHarnessSteerResult,
  type ManagedHarnessToolBridge,
  type ManagedHarnessWaitSummary,
  type PartnerDeliveryTarget,
  type QueuedPartnerMessage,
  type SpawnHarnessInput,
  type SteerFallbackReason,
} from '../src/index.ts';

const LEAD_PROVENANCE: CallerProvenance = {
  callerId: 'lead-orchestrator',
  callerKind: 'lead',
  attested: true,
};

function createFakeTarget(initialBusy = true): {
  target: PartnerDeliveryTarget;
  setSteerResult(res: { outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }): void;
} {
  let steerResult: { outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason } = {
    outcome: 'injected',
  };
  return {
    setSteerResult(res) {
      steerResult = res;
    },
    target: {
      isBusy: () => initialBusy,
      async resumeWithPrompt(): Promise<void> {},
      async steerActiveTurn() {
        return steerResult;
      },
      async requestSafeStop() {
        return initialBusy ? 'requested' : 'no-active-turn';
      },
    },
  };
}

describe('PartnerOrchestrationHub queue observation & hydration', () => {
  it('emits ordered snapshots on enqueue, update, move, merge, cancel, promoteQueuedToSteer, drain, interrupt, and clearQueue', async () => {
    const events: Array<{ recipientId: string; texts: string[]; modes: string[] }> = [];
    const hub = new PartnerOrchestrationHub({
      onQueueMutated(recipientId, items) {
        events.push({
          recipientId,
          texts: items.map((item) => item.text),
          modes: items.map((item) => item.deliveryMode),
        });
      },
    });
    const fake = createFakeTarget(true);

    const r1 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'scope-1',
      text: 'One',
      target: fake.target,
    });
    const r2 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'scope-1',
      text: 'Two',
      target: fake.target,
    });
    const r3 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'scope-1',
      text: 'Three',
      target: fake.target,
    });

    hub.updateQueuedMessage('scope-1', r2.queuedMessageId!, 'Two-Updated');
    hub.moveQueuedMessage('scope-1', r3.queuedMessageId!, 0);
    hub.mergeQueuedMessages('scope-1', r1.queuedMessageId!, r2.queuedMessageId!, ' + ');
    assert.equal(hub.cancelQueuedMessage('scope-1', 'non-existent'), false);

    fake.setSteerResult({ outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    await hub.promoteQueuedToSteer('scope-1', r1.queuedMessageId!, fake.target);

    fake.setSteerResult({ outcome: 'injected' });
    await hub.promoteQueuedToSteer('scope-1', r1.queuedMessageId!, fake.target);

    const drained = hub.drainNextForRecipient('scope-1');
    assert.equal(drained?.message.text, 'Three');

    await hub.interruptPartner({
      provenance: LEAD_PROVENANCE,
      recipientId: 'scope-1',
      replacementText: 'Replacement',
      target: fake.target,
    });
    assert.equal(hub.clearQueue('scope-1'), 1);
    assert.equal(hub.clearQueue('scope-1'), 0);

    assert.deepEqual(events, [
      { recipientId: 'scope-1', texts: ['One'], modes: ['queue'] },
      { recipientId: 'scope-1', texts: ['One', 'Two'], modes: ['queue', 'queue'] },
      { recipientId: 'scope-1', texts: ['One', 'Two', 'Three'], modes: ['queue', 'queue', 'queue'] },
      { recipientId: 'scope-1', texts: ['One', 'Two-Updated', 'Three'], modes: ['queue', 'queue', 'queue'] },
      { recipientId: 'scope-1', texts: ['Three', 'One', 'Two-Updated'], modes: ['queue', 'queue', 'queue'] },
      { recipientId: 'scope-1', texts: ['Three', 'One + Two-Updated'], modes: ['queue', 'queue'] },
      { recipientId: 'scope-1', texts: ['Three', 'One + Two-Updated'], modes: ['queue', 'steer'] },
      { recipientId: 'scope-1', texts: ['Three'], modes: ['queue'] },
      { recipientId: 'scope-1', texts: [], modes: [] },
      { recipientId: 'scope-1', texts: ['Replacement'], modes: ['queue'] },
      { recipientId: 'scope-1', texts: [], modes: [] },
    ]);

    const r4 = await hub.sendMessage({
      provenance: LEAD_PROVENANCE,
      recipientId: 'scope-1',
      text: 'Four',
    });
    assert.equal(hub.cancelQueuedMessage('scope-1', r4.queuedMessageId!), true);
    assert.deepEqual(events.at(-1), { recipientId: 'scope-1', texts: [], modes: [] });
  });

  it('supports binding and unbinding setMutationObserver and isolates emitted snapshots', async () => {
    const snapshots: Array<readonly QueuedPartnerMessage[]> = [];
    const hub = new PartnerOrchestrationHub();
    await hub.sendMessage({ provenance: LEAD_PROVENANCE, recipientId: 'scope-2', text: 'Before observer' });

    hub.setMutationObserver((_id, items) => {
      snapshots.push(items);
      if (items[0]) {
        (items[0] as QueuedPartnerMessage).text = 'MUTATED_EXTERNALLY';
      }
    });
    await hub.sendMessage({ provenance: LEAD_PROVENANCE, recipientId: 'scope-2', text: 'With observer' });
    assert.equal(snapshots.length, 1);
    assert.deepEqual(
      hub.getQueueStatus('scope-2').items.map((i) => i.text),
      ['Before observer', 'With observer'],
    );

    hub.setMutationObserver(undefined);
    await hub.sendMessage({ provenance: LEAD_PROVENANCE, recipientId: 'scope-2', text: 'After unbind' });
    assert.equal(snapshots.length, 1);
    assert.equal(hub.getQueueStatus('scope-2').items.length, 3);
  });

  it('hydrates FIFO queue without triggering onQueueMutated, clones inputs, and resumes normal observation', async () => {
    const observed: Array<{ recipientId: string; ids: string[] }> = [];
    const hub = new PartnerOrchestrationHub({
      onQueueMutated(recipientId, items) {
        observed.push({ recipientId, ids: items.map((i) => i.messageId) });
      },
    });

    const img: ImageAttachment = {
      id: 'att-1',
      name: 'note.png',
      mimeType: 'image/png',
      dataBase64: 'AAAA',
    };
    const inputItems: QueuedPartnerMessage[] = [
      {
        messageId: 'm-1',
        senderId: 'user',
        recipientId: 'scope-hydrate',
        text: 'First hydrated',
        attachments: [img],
        deliveryMode: 'queue',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      {
        messageId: 'm-2',
        senderId: 'mtcode',
        recipientId: 'scope-hydrate',
        text: 'Second hydrated',
        deliveryMode: 'steer',
        createdAt: '2026-12-06T00:00:01.000Z',
        updatedAt: '2026-12-06T00:00:01.000Z',
      },
    ];

    hub.hydrateQueue('scope-hydrate', inputItems);
    inputItems[0]!.text = 'CORRUPTED';
    (inputItems[0]!.attachments as ImageAttachment[]).push({ ...img, id: 'att-2' });

    assert.equal(observed.length, 0);
    const hydrated = hub.getQueueStatus('scope-hydrate').items;
    assert.deepEqual(
      hydrated.map((i) => i.messageId),
      ['m-1', 'm-2'],
    );
    assert.equal(hydrated[0]?.text, 'First hydrated');
    assert.equal(hydrated[0]?.attachments?.length, 1);

    const drained = hub.drainNextForRecipient('scope-hydrate');
    assert.equal(drained?.message.messageId, 'm-1');
    assert.deepEqual(observed, [{ recipientId: 'scope-hydrate', ids: ['m-2'] }]);

    hub.hydrateQueue('scope-hydrate', []);
    assert.equal(observed.length, 1);
    assert.equal(hub.getQueueStatus('scope-hydrate').items.length, 0);
  });
});

describe('T20 harness-tools notifyOnComplete & chunked wait_harness contracts', () => {
  it('passes through spawn_harness notifyOnComplete and defaults wait_harness timeoutMs to 45_000ms', async () => {
    const recordedSpawns: SpawnHarnessInput[] = [];
    const recordedWaits: Array<{ runIds: string[]; timeoutMs?: number }> = [];
    const bridge: ManagedHarnessToolBridge = {
      async spawnHarness(input): Promise<ManagedHarnessSpawnResult> {
        recordedSpawns.push(input);
        return {
          runId: 'run-t20',
          daemonSessionId: 'ds-t20',
          harness: 'claude-code',
          role: 'lo-worker',
          title: 'T20 worker',
          resolvedModel: 'auto/gemini-4-hydrogen[1m]',
          modelSource: 'provider-slot',
          status: 'running',
          brokerManaged: true,
        };
      },
      async waitHarnesses(input): Promise<ManagedHarnessWaitSummary[]> {
        recordedWaits.push(input);
        return input.runIds.map((runId) => ({
          runId,
          harness: 'claude-code',
          role: 'lo-worker',
          title: 'T20 worker',
          status: 'running',
          resolvedModel: 'auto/gemini-4-hydrogen[1m]',
          durationMs: null,
          contextTokens: 0,
          finalOutput: null,
          errorMessage: null,
        }));
      },
      async listHarnesses(): Promise<ManagedHarnessListItem[]> {
        return [];
      },
      async readHarness(): Promise<ManagedHarnessReadResult> {
        throw new Error('unused');
      },
      async steerHarness(): Promise<ManagedHarnessSteerResult> {
        throw new Error('unused');
      },
      async abortHarness(): Promise<ManagedHarnessAbortResult> {
        throw new Error('unused');
      },
    };

    const tools = createCodemodeHarnessTools(bridge);
    await tools.spawn_harness({ prompt: 'Run async wake', notifyOnComplete: true });
    await tools.spawn_harness({ prompt: 'Run quiet', notifyOnComplete: false });
    await tools.spawn_harness({ prompt: 'Run default' });

    assert.equal(recordedSpawns[0]?.notifyOnComplete, true);
    assert.equal(recordedSpawns[1]?.notifyOnComplete, false);
    assert.equal('notifyOnComplete' in (recordedSpawns[2] ?? {}), false);

    await assert.rejects(
      () =>
        tools.spawn_harness({
          prompt: 'Bad notify flag',
          notifyOnComplete: 'yes' as unknown as boolean,
        }),
      /"notifyOnComplete"/,
    );

    assert.equal(DEFAULT_WAIT_HARNESS_CHUNK_MS, 45_000);
    await tools.wait_harness({ runIds: ['run-t20'] });
    await tools.wait_harness({ runIds: ['run-t20'], timeoutMs: 90_000 });

    assert.deepEqual(recordedWaits, [
      { runIds: ['run-t20'], timeoutMs: 45_000 },
      { runIds: ['run-t20'], timeoutMs: 90_000 },
    ]);

    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /45_000ms/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /notifyOnComplete/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /re-entrant/);
  });
});
