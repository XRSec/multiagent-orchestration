/**
 * Purpose: Regression and interleaving tests for PartnerOrchestrationHub queue promotion ownership and lifecycle revalidation.
 * Context: Reproduces saved-index-across-await races (drain, cancel, stop, concurrent promote, stale completion) and verifies Claude/AGY isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/partner-queue-promotion-race.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  PartnerOrchestrationHub,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type AcpTransportFactory,
  type CallerProvenance,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type PartnerDeliveryTarget,
  type QueuedPartnerMessage,
  type SteerFallbackReason,
} from '../src/index.ts';

const LEAD: CallerProvenance = {
  callerId: 'lead-orchestrator',
  callerKind: 'lead',
  attested: true,
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      try {
        await fn();
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStaticBusyTarget(): PartnerDeliveryTarget {
  return {
    isBusy: () => true,
    resumeWithPrompt: async () => {},
    steerActiveTurn: async () => ({ outcome: 'injected' }),
    requestSafeStop: async () => 'requested',
  };
}

function createControlledTarget(
  onSteer: (text: string) => Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>,
): PartnerDeliveryTarget {
  return {
    isBusy: () => true,
    resumeWithPrompt: async () => {},
    steerActiveTurn: (text) => onSteer(text),
    requestSafeStop: async () => 'requested',
  };
}

async function enqueueMessages(
  hub: PartnerOrchestrationHub,
  recipientId: string,
  texts: string[],
  target: PartnerDeliveryTarget = createStaticBusyTarget(),
): Promise<string[]> {
  const ids: string[] = [];
  for (const text of texts) {
    const receipt = await hub.sendMessage({
      provenance: LEAD,
      recipientId,
      text,
      deliveryMode: 'queue',
      target,
    });
    assert.ok(receipt.queuedMessageId);
    ids.push(receipt.queuedMessageId);
  }
  return ids;
}

describe('PartnerOrchestrationHub promotion ownership & lifecycle revalidation', () => {
  it('promotion vs shift/drain preserves subsequent items without wrong splice or duplicate dispatch', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA, idB, idC] = await enqueueMessages(hub, 'scope-drain', ['msg-A', 'msg-B', 'msg-C']);

    const gate = createDeferred<{ outcome: 'injected' }>();
    const promoteB = hub.promoteQueuedToSteer(
      'scope-drain',
      idB!,
      createControlledTarget(() => gate.promise),
    );

    // Turn finishes while B is being steered -> drainNextForRecipient shifts A, shifting B from idx 1 -> 0 and C from 2 -> 1.
    const drained = hub.drainNextForRecipient('scope-drain');
    assert.equal(drained?.message.messageId, idA);

    gate.resolve({ outcome: 'injected' });
    const result = await promoteB;
    assert.equal(result.outcome, 'injected');

    // B must be removed from idx 0 and C must NOT be wrongly spliced out.
    const remaining = hub.getQueueStatus('scope-drain').items.map((item) => item.messageId);
    assert.deepEqual(remaining, [idC]);
  });

  it('promotion vs drain of the promoted item itself treats late completion as stale without wrong splice or auto-replay', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA, idB] = await enqueueMessages(hub, 'scope-drain-self', ['msg-A', 'msg-B']);

    const gate = createDeferred<{ outcome: 'injected' }>();
    const promoteA = hub.promoteQueuedToSteer(
      'scope-drain-self',
      idA!,
      createControlledTarget(() => gate.promise),
    );

    const drained = hub.drainNextForRecipient('scope-drain-self');
    assert.equal(drained?.message.messageId, idA);

    gate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteA,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );

    // B must remain untouched; A must NOT be re-enqueued.
    assert.deepEqual(
      hub.getQueueStatus('scope-drain-self').items.map((item) => item.messageId),
      [idB],
    );
  });

  it('promotion vs cancelQueuedMessage and clearQueue rejects stale completion without splicing sibling or newly queued items', async () => {
    const mutations: Array<{ recipientId: string; ids: string[] }> = [];
    const hub = new PartnerOrchestrationHub({
      onQueueMutated(recipientId, items) {
        mutations.push({ recipientId, ids: items.map((i) => i.messageId) });
      },
    });
    const [idA, idB] = await enqueueMessages(hub, 'scope-cancel', ['msg-A', 'msg-B']);

    const cancelGate = createDeferred<{ outcome: 'injected' }>();
    const promoteA = hub.promoteQueuedToSteer(
      'scope-cancel',
      idA!,
      createControlledTarget(() => cancelGate.promise),
    );

    assert.equal(hub.cancelQueuedMessage('scope-cancel', idA!), true);
    const mutCountAfterCancel = mutations.length;

    cancelGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteA,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );

    // B stays intact and no phantom mutation event is emitted.
    assert.deepEqual(
      hub.getQueueStatus('scope-cancel').items.map((item) => item.messageId),
      [idB],
    );
    assert.equal(mutations.length, mutCountAfterCancel);

    // Also verify clearQueue + fresh enqueue during in-flight promote does not splice new message.
    const clearGate = createDeferred<{ outcome: 'injected' }>();
    const promoteB = hub.promoteQueuedToSteer(
      'scope-cancel',
      idB!,
      createControlledTarget(() => clearGate.promise),
    );
    assert.equal(hub.clearQueue('scope-cancel'), 1);
    const [idFresh] = await enqueueMessages(hub, 'scope-cancel', ['msg-Fresh']);

    clearGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteB,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.deepEqual(
      hub.getQueueStatus('scope-cancel').items.map((item) => item.messageId),
      [idFresh],
    );
  });

  it('promotion vs interruptPartner (stop) invalidates stale completion and preserves paused queue + replacement order', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA] = await enqueueMessages(hub, 'scope-stop', ['msg-A']);

    const stopGate = createDeferred<{ outcome: 'injected' }>();
    const promoteA = hub.promoteQueuedToSteer(
      'scope-stop',
      idA!,
      createControlledTarget(() => stopGate.promise),
    );

    const stopReceipt = await hub.interruptPartner({
      provenance: LEAD,
      recipientId: 'scope-stop',
      replacementText: 'replacement-R',
      target: createStaticBusyTarget(),
    });
    assert.equal(stopReceipt.queuePaused, true);
    assert.ok(stopReceipt.replacementMessageId);

    // Even if underlying target later claims 'injected' (e.g., unconfirmed stdin write), stop epoch changed -> must not drop A or splice R.
    stopGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteA,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );

    const status = hub.getQueueStatus('scope-stop');
    assert.equal(status.paused, true);
    assert.deepEqual(
      status.items.map((item) => item.messageId),
      [idA, stopReceipt.replacementMessageId],
    );
  });

  it('concurrent promote on same messageId prevents duplicate dispatch while concurrent promote on distinct items preserves order', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA, idB, idC] = await enqueueMessages(hub, 'scope-concurrent', ['msg-A', 'msg-B', 'msg-C']);

    let steerCallsForA = 0;
    const gateA = createDeferred<{ outcome: 'injected' }>();
    const targetA = createControlledTarget(() => {
      steerCallsForA += 1;
      return gateA.promise;
    });

    const firstPromoteA = hub.promoteQueuedToSteer('scope-concurrent', idA!, targetA);
    // Second concurrent promote for the SAME messageId must reject immediately without calling steerActiveTurn again.
    const duplicateAttempt = hub.promoteQueuedToSteer('scope-concurrent', idA!, targetA);
    let duplicateSettled = false;
    void duplicateAttempt.then(
      () => { duplicateSettled = true; },
      () => { duplicateSettled = true; },
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(duplicateSettled, true, 'Duplicate concurrent promote must reject immediately without awaiting target');
    await assert.rejects(
      () => duplicateAttempt,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.equal(steerCallsForA, 1);

    // Concurrent promote for a DIFFERENT messageId B in the same scope succeeds independently.
    const gateB = createDeferred<{ outcome: 'injected' }>();
    const promoteB = hub.promoteQueuedToSteer(
      'scope-concurrent',
      idB!,
      createControlledTarget(() => gateB.promise),
    );

    // Resolve A first (shifts B from 1 -> 0), then B.
    gateA.resolve({ outcome: 'injected' });
    assert.deepEqual(await firstPromoteA, { outcome: 'injected' });
    assert.deepEqual(
      hub.getQueueStatus('scope-concurrent').items.map((item) => item.messageId),
      [idB, idC],
    );

    gateB.resolve({ outcome: 'injected' });
    assert.deepEqual(await promoteB, { outcome: 'injected' });
    assert.deepEqual(
      hub.getQueueStatus('scope-concurrent').items.map((item) => item.messageId),
      [idC],
    );
  });

  it('failed promotion releases ownership without losing item or auto-replaying, allowing clean subsequent retry', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA, idB] = await enqueueMessages(hub, 'scope-fail', ['msg-A', 'msg-B']);

    let attempt = 0;
    const flakyTarget = createControlledTarget(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transport write failed');
      }
      return { outcome: 'injected' };
    });

    await assert.rejects(() => hub.promoteQueuedToSteer('scope-fail', idA!, flakyTarget), /transport write failed/);
    assert.deepEqual(
      hub.getQueueStatus('scope-fail').items.map((item) => item.messageId),
      [idA, idB],
    );

    // Retry after failed promotion succeeds cleanly.
    const retryRes = await hub.promoteQueuedToSteer('scope-fail', idA!, flakyTarget);
    assert.deepEqual(retryRes, { outcome: 'injected' });
    assert.deepEqual(
      hub.getQueueStatus('scope-fail').items.map((item) => item.messageId),
      [idB],
    );
  });

  it('revalidates hydrateQueue and updateQueuedMessage across await and avoids holding locks across callbacks', async () => {
    const snapshots: Array<readonly QueuedPartnerMessage[]> = [];
    const hub = new PartnerOrchestrationHub();
    const [idA, idB] = await enqueueMessages(hub, 'scope-reentrant', ['msg-A', 'msg-B']);

    // Re-entrant cancel inside steerActiveTurn must not deadlock and must trigger QUEUE_CHANGED on resume.
    const reentrantRes = hub.promoteQueuedToSteer(
      'scope-reentrant',
      idA!,
      createControlledTarget(async () => {
        assert.equal(hub.cancelQueuedMessage('scope-reentrant', idA!), true);
        return { outcome: 'injected' };
      }),
    );
    await assert.rejects(
      () => reentrantRes,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.deepEqual(
      hub.getQueueStatus('scope-reentrant').items.map((i) => i.messageId),
      [idB],
    );

    // Re-entrant promote inside onQueueMutated must not deadlock because ownership is released before notifying.
    let chainedPromoteDone = false;
    const [idC] = await enqueueMessages(hub, 'scope-reentrant', ['msg-C']);
    hub.setMutationObserver((_recipient, items) => {
      snapshots.push(items);
      if (!chainedPromoteDone && items.some((i) => i.messageId === idB)) {
        chainedPromoteDone = true;
        // Synchronous re-entry into getQueueStatus and moveQueuedMessage works without lock contention.
        hub.moveQueuedMessage('scope-reentrant', idB!, 0);
      }
    });
    const resC = await hub.promoteQueuedToSteer('scope-reentrant', idC!, createStaticBusyTarget());
    assert.equal(resC.outcome, 'injected');
    assert.equal(chainedPromoteDone, true);

    // updateQueuedMessage during promote must invalidate stale old-text promotion so edited text is preserved.
    const editGate = createDeferred<{ outcome: 'injected' }>();
    const promoteEdited = hub.promoteQueuedToSteer(
      'scope-reentrant',
      idB!,
      createControlledTarget(() => editGate.promise),
    );
    hub.updateQueuedMessage('scope-reentrant', idB!, 'msg-B-edited');
    editGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteEdited,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.equal(hub.getQueueStatus('scope-reentrant').items[0]?.text, 'msg-B-edited');

    // hydrateQueue with the same messageId during promote must invalidate the pre-hydration promotion.
    const hydrateGate = createDeferred<{ outcome: 'injected' }>();
    const promoteHydrate = hub.promoteQueuedToSteer(
      'scope-reentrant',
      idB!,
      createControlledTarget(() => hydrateGate.promise),
    );
    hub.hydrateQueue('scope-reentrant', [
      {
        messageId: idB!,
        senderId: 'user',
        recipientId: 'scope-reentrant',
        text: 'hydrated-B',
        deliveryMode: 'queue',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ]);
    hydrateGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteHydrate,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.equal(hub.getQueueStatus('scope-reentrant').items[0]?.text, 'hydrated-B');
  });

  it('handles moveQueuedMessage, mergeQueuedMessages, fallback_queued races, and detached-state hydration across await', async () => {
    const hub = new PartnerOrchestrationHub();
    const [idA, idB, idC] = await enqueueMessages(hub, 'scope-edge', ['A', 'B', 'C']);

    // moveQueuedMessage during promote(B) moves B from idx 1 -> idx 0; injected removes B and leaves [A, C].
    const moveGate = createDeferred<{ outcome: 'injected' }>();
    const promoteMoved = hub.promoteQueuedToSteer(
      'scope-edge',
      idB!,
      createControlledTarget(() => moveGate.promise),
    );
    hub.moveQueuedMessage('scope-edge', idB!, 0);
    moveGate.resolve({ outcome: 'injected' });
    assert.deepEqual(await promoteMoved, { outcome: 'injected' });
    assert.deepEqual(
      hub.getQueueStatus('scope-edge').items.map((i) => i.messageId),
      [idA, idC],
    );

    // mergeQueuedMessages during promote(A) invalidates promote(A) so merged text A+C is never lost.
    const mergeGate = createDeferred<{ outcome: 'injected' }>();
    const promoteMerged = hub.promoteQueuedToSteer(
      'scope-edge',
      idA!,
      createControlledTarget(() => mergeGate.promise),
    );
    hub.mergeQueuedMessages('scope-edge', idA!, idC!, ' + ');
    mergeGate.resolve({ outcome: 'injected' });
    await assert.rejects(
      () => promoteMerged,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.equal(hub.getQueueStatus('scope-edge').items[0]?.text, 'A + C');

    // fallback_queued after earlier drain preserves shifted item with deliveryMode: 'steer'.
    const [idD] = await enqueueMessages(hub, 'scope-edge', ['D']);
    const fallbackGate = createDeferred<{ outcome: 'fallback_queued'; reason: SteerFallbackReason }>();
    const promoteD = hub.promoteQueuedToSteer(
      'scope-edge',
      idD!,
      createControlledTarget(() => fallbackGate.promise),
    );
    hub.drainNextForRecipient('scope-edge'); // shifts A+C out, D moves 1 -> 0
    fallbackGate.resolve({ outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    assert.deepEqual(await promoteD, { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    assert.deepEqual(
      hub.getQueueStatus('scope-edge').items.map((i) => ({ id: i.messageId, mode: i.deliveryMode })),
      [{ id: idD!, mode: 'steer' }],
    );

    // fallback_queued after cancel must reject QUEUE_CHANGED without mutating detached item.
    const cancelFbGate = createDeferred<{ outcome: 'fallback_queued'; reason: SteerFallbackReason }>();
    const promoteCancelledFb = hub.promoteQueuedToSteer(
      'scope-edge',
      idD!,
      createControlledTarget(() => cancelFbGate.promise),
    );
    assert.equal(hub.cancelQueuedMessage('scope-edge', idD!), true);
    cancelFbGate.resolve({ outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    await assert.rejects(
      () => promoteCancelledFb,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.equal(hub.getQueueStatus('scope-edge').items.length, 0);

    // deliverToBusyTarget steer fallback across hydrateQueue(scope, []) must enqueue into live hub state, not detached state.
    const steerHydrateGate = createDeferred<{ outcome: 'fallback_queued'; reason: SteerFallbackReason }>();
    const sendPromise = hub.sendMessage({
      provenance: LEAD,
      recipientId: 'scope-detached',
      text: 'fallback-after-reset',
      deliveryMode: 'steer',
      target: createControlledTarget(() => steerHydrateGate.promise),
    });
    hub.hydrateQueue('scope-detached', []);
    steerHydrateGate.resolve({ outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    const sendReceipt = await sendPromise;
    assert.equal(sendReceipt.wakeKind, 'queued');
    assert.equal(hub.getQueueStatus('scope-detached').items.length, 1);
  });

  it('isolates A/B interleavings across Claude and AGY callers without stdin confirmation assumption or auto-replay', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-pq-race-'));
    cleanups.push(() => fs.rmSync(workspace, { recursive: true, force: true }));

    const bucket = new McpToolResultBucket();
    const mcp = new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });

    // 1. Claude caller with deferred stdin send for steer frame
    const claudeSendGate = createDeferred<void>();
    let claudeUserFrames = 0;
    const claudeFrameListeners = new Set<(frame: Record<string, unknown>) => void>();
    const claudeTransportFactory: ClaudeStreamTransportFactory = async () => {
      const transport: ClaudeStreamTransport = {
        pid: 61001,
        async send(frame) {
          if (frame.type === 'user') {
            claudeUserFrames += 1;
            if (claudeUserFrames === 2) {
              await claudeSendGate.promise;
            }
          }
        },
        onFrame(handler) {
          claudeFrameListeners.add(handler);
          return () => claudeFrameListeners.delete(handler);
        },
        onClose() {
          return () => {};
        },
        async close() {},
      };
      return transport;
    };

    const claudeAdapter = new ClaudeCodeHarnessAdapter({
      transportFactory: claudeTransportFactory,
      mcpLifecycleManager: mcp,
    });
    const claudeHandle = await claudeAdapter.openSession({
      sessionId: 'cc-iso-1',
      artifact: createDefaultBuiltInArtifact({ partnerId: 'claude-lead', harness: 'claude-code', useDefaultAgent: true }),
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanups.push(() => claudeHandle.close());

    // 2. AGY caller rejecting concurrent session/prompt (fallback_queued: STEER_UNSUPPORTED)
    const agyResolvers: Array<(res: { stopReason: string }) => void> = [];
    let agyPrompts = 0;
    const agyTransportFactory: AcpTransportFactory = async () => ({
      request<T>(method: string): Promise<T> {
        if (method === 'initialize') return Promise.resolve({ protocolVersion: 1 } as T);
        if (method === 'session/new') return Promise.resolve({ sessionId: 'agy-iso-ext' } as T);
        if (method === 'session/prompt') {
          agyPrompts += 1;
          if (agyPrompts > 1) {
            return Promise.reject(new Error('Concurrent session/prompt unsupported'));
          }
          return new Promise((resolve) => {
            agyResolvers.push(resolve as (res: { stopReason: string }) => void);
          }) as Promise<T>;
        }
        return Promise.resolve({} as T);
      },
      async notify() {},
      onNotification() {
        return () => {};
      },
      onServerRequest() {},
      async close() {},
    });
    const agyAdapter = new AgyHarnessAdapter({
      transportFactory: agyTransportFactory,
      mcpLifecycleManager: mcp,
    });
    const agyHandle = await agyAdapter.openSession({
      sessionId: 'agy-iso-1',
      artifact: createDefaultBuiltInArtifact({ partnerId: 'agy-lead', harness: 'agy', useDefaultAgent: true }),
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanups.push(() => agyHandle.close());

    const claudeTarget: PartnerDeliveryTarget = {
      isBusy: () => claudeHandle.getState().state === 'running',
      resumeWithPrompt: async (text, attachments) => {
        void claudeHandle.sendPrompt({ text, attachments });
      },
      steerActiveTurn: (text, attachments) => claudeHandle.steer({ text, attachments }),
      requestSafeStop: async () => {
        await claudeHandle.abort();
        return 'requested';
      },
    };
    const agyTarget: PartnerDeliveryTarget = {
      isBusy: () => agyHandle.getState().state === 'running',
      resumeWithPrompt: async (text, attachments) => {
        void agyHandle.sendPrompt({ text, attachments });
      },
      steerActiveTurn: (text, attachments) => agyHandle.steer({ text, attachments }),
      requestSafeStop: async () => {
        await agyHandle.abort();
        return 'requested';
      },
    };

    const hub = new PartnerOrchestrationHub();
    // Start active turns on both Claude and AGY scopes
    const ccTurn = claudeHandle.sendPrompt({ turnId: 'cc-t1', text: 'CC initial' });
    const agyTurn = agyHandle.sendPrompt({ turnId: 'agy-t1', text: 'AGY initial' });
    cleanups.push(async () => {
      claudeSendGate.resolve();
      for (const listener of [...claudeFrameListeners]) {
        listener({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
      }
      agyResolvers[0]?.({ stopReason: 'end_turn' });
      await claudeHandle.close();
      await agyHandle.close();
      await ccTurn.catch(() => {});
      await agyTurn.catch(() => {});
    });
    await Promise.resolve();

    const ccScope = 'conv-cc::main::claude-lead';
    const agyScope = 'conv-agy::main::agy-lead';
    const [cc1, cc2] = await enqueueMessages(hub, ccScope, ['cc-q1', 'cc-q2'], claudeTarget);
    const [agy1, agy2] = await enqueueMessages(hub, agyScope, ['agy-q1', 'agy-q2'], agyTarget);

    // Interleave A/B: promote cc2 while claude stdin write is suspended, AND drain agy1 while agy2 promotes.
    const promoteCc2 = hub.promoteQueuedToSteer(ccScope, cc2!, claudeTarget);

    // Stop/interrupt Claude scope before stdin write completes -> later stdin resolution must NOT drop cc2!
    const ccInterrupt = await hub.interruptPartner({
      provenance: LEAD,
      recipientId: ccScope,
      replacementText: 'cc-replacement',
      target: claudeTarget,
    });
    assert.equal(ccInterrupt.queuePaused, true);

    // AGY scope remains completely independent and unpaused; drain agy1 and promote agy2 -> fallback_queued at idx 0.
    const drainedAgy1 = hub.drainNextForRecipient(agyScope);
    assert.equal(drainedAgy1?.message.messageId, agy1);
    const promoteAgy2 = await hub.promoteQueuedToSteer(agyScope, agy2!, agyTarget);
    assert.deepEqual(promoteAgy2, { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    assert.deepEqual(
      hub.getQueueStatus(agyScope).items.map((i) => ({ id: i.messageId, mode: i.deliveryMode })),
      [{ id: agy2!, mode: 'steer' }],
    );

    // Now unblock Claude stdin write -> stale completion after stop must reject QUEUE_CHANGED, keeping cc1, cc2, replacement intact.
    claudeSendGate.resolve();
    await assert.rejects(
      () => promoteCc2,
      (err: Error & { code?: string }) => err.code === 'QUEUE_CHANGED',
    );
    assert.deepEqual(
      hub.getQueueStatus(ccScope).items.map((i) => i.messageId),
      [cc1, cc2, ccInterrupt.replacementMessageId],
    );

    // Settle mocked turns cleanly so cleanup does not leak open handles.
    for (const listener of [...claudeFrameListeners]) {
      listener({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    }
    agyResolvers[0]?.({ stopReason: 'end_turn' });
    await claudeHandle.close();
    await ccTurn.catch(() => {});
    await agyTurn.catch(() => {});
  });
});
