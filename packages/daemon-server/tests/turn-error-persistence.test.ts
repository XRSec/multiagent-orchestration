/**
 * Purpose: Verifies turn_error events, sendPrompt rejections, and closed-session queued turns emit turn_error SSE and persist durable ChatMessageRecord.
 * Context: Covers ScopeTurnHandler and PartnerSessionPool error persistence without double-emission.
 * Exports/Usage: Executed via `node --test tests/turn-error-persistence.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type DaemonStreamEnvelope } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type SendPromptBehavior = 'emit_turn_error' | 'emit_then_reject' | 'reject_only' | 'hold_then_close';

function createErrorTestAdapter(
  harness: HarnessId,
  behaviorRef: { mode: SendPromptBehavior },
  controls?: { triggerErrorOrClose?: () => void },
): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          if (behaviorRef.mode === 'reject_only') {
            state = 'idle';
            throw new Error('502 Bad Gateway');
          }
          if (behaviorRef.mode === 'emit_then_reject') {
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            state = 'idle';
            emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: 'GATEWAY_502', message: 'Upstream gateway timeout' });
            throw new Error('Upstream gateway timeout');
          }
          if (behaviorRef.mode === 'emit_turn_error') {
            queueMicrotask(() => {
              const ts = new Date().toISOString();
              emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
              state = 'idle';
              emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: 'RATE_LIMIT', message: 'Quota exceeded' });
            });
            return { turnId: tid };
          }
          if (behaviorRef.mode === 'hold_then_close' && controls) {
            controls.triggerErrorOrClose = () => {
              const ts = new Date().toISOString();
              emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
              state = 'closed';
              emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
            };
          }
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

describe('Turn error SSE emission and durable ChatMessageRecord persistence', () => {
  it('persists turn_error event as ChatMessageRecord and prevents double-emit on sendPrompt rejection', async () => {
    const workspaceRoot = makeTempDir('mbot-err-ws-');
    const partnersRootDir = makeTempDir('mbot-err-partners-');
    const stateDir = makeTempDir('mbot-err-state-');
    const behaviorRef: { mode: SendPromptBehavior } = { mode: 'emit_turn_error' };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: { agy: createErrorTestAdapter('agy', behaviorRef) },
    });
    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.coordinator.subscribeStream((ev) => events.push(ev));
    try {
      const conv = await daemon.service.coordinator.createConversation({ kind: 'dm', title: 'Error Test', agentMode: 'main-agent', harness: 'agy', cwd: workspaceRoot });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'hello' });
      await new Promise((r) => setTimeout(r, 80));

      const turnErrors1 = events.filter((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error');
      assert.equal(turnErrors1.length, 1);
      const msgs1 = daemon.service.store.listMessages({ conversationId: conv.id });
      const errMsg1 = msgs1.find((m) => m.meta?.kind === 'turn_error');
      assert.ok(errMsg1, 'turn_error event must persist a ChatMessageRecord');
      assert.equal(errMsg1.senderKind, 'partner');
      assert.equal(errMsg1.content, 'Quota exceeded');
      assert.equal(errMsg1.meta?.errorCode, 'RATE_LIMIT');
      assert.equal(errMsg1.meta?.turnId, errMsg1.turnId);

      // Now test emit_then_reject: adapter emits turn_error AND rejects sendPrompt -> must only emit/persist once
      events.length = 0;
      behaviorRef.mode = 'emit_then_reject';
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'hello 2' });
      await new Promise((r) => setTimeout(r, 80));

      const turnErrors2 = events.filter((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error');
      assert.equal(turnErrors2.length, 1, 'must not double-emit turn_error SSE');
      const errMsgs2 = daemon.service.store.listMessages({ conversationId: conv.id }).filter((m) => m.meta?.kind === 'turn_error');
      assert.equal(errMsgs2.length, 2, 'must not double-persist turn_error message');
      assert.equal(errMsgs2[1].content, 'Upstream gateway timeout');
      assert.equal(errMsgs2[1].meta?.errorCode, 'GATEWAY_502');
    } finally {
      unsub();
      await daemon.stop({ killSessions: true });
    }
  });

  it('emits turn_error SSE and persists ChatMessageRecord when sendPrompt rejects without emitting turn_error', async () => {
    const workspaceRoot = makeTempDir('mbot-err-ws2-');
    const partnersRootDir = makeTempDir('mbot-err-partners2-');
    const stateDir = makeTempDir('mbot-err-state2-');
    const behaviorRef: { mode: SendPromptBehavior } = { mode: 'reject_only' };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: { agy: createErrorTestAdapter('agy', behaviorRef) },
    });
    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.coordinator.subscribeStream((ev) => events.push(ev));
    try {
      const conv = await daemon.service.coordinator.createConversation({ kind: 'dm', title: 'Reject Test', agentMode: 'main-agent', harness: 'agy', cwd: workspaceRoot });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'trigger gateway 502' });
      await new Promise((r) => setTimeout(r, 80));

      const turnErrors = events.filter((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error');
      assert.equal(turnErrors.length, 1);
      if (turnErrors[0].payload.type === 'turn_event' && turnErrors[0].payload.event.kind === 'turn_error') {
        assert.equal(turnErrors[0].payload.event.code, 'PROMPT_DISPATCH_FAILED');
        assert.equal(turnErrors[0].payload.event.message, '502 Bad Gateway');
      }

      const msgs = daemon.service.store.listMessages({ conversationId: conv.id });
      const errMsg = msgs.find((m) => m.meta?.kind === 'turn_error');
      assert.ok(errMsg, 'sendPrompt rejection must persist a ChatMessageRecord');
      assert.equal(errMsg.senderKind, 'partner');
      assert.equal(errMsg.content, '502 Bad Gateway');
      assert.equal(errMsg.meta?.errorCode, 'PROMPT_DISPATCH_FAILED');
      assert.ok(typeof errMsg.meta?.turnId === 'string' && errMsg.meta.turnId.length > 0);
    } finally {
      unsub();
      await daemon.stop({ killSessions: true });
    }
  });

  it('emits turn_error SSE and persists ChatMessageRecord when queued turn session closes before running', async () => {
    const workspaceRoot = makeTempDir('mbot-err-ws3-');
    const partnersRootDir = makeTempDir('mbot-err-partners3-');
    const stateDir = makeTempDir('mbot-err-state3-');
    const behaviorRef: { mode: SendPromptBehavior } = { mode: 'hold_then_close' };
    const controls: { triggerErrorOrClose?: () => void } = {};
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: { agy: createErrorTestAdapter('agy', behaviorRef, controls) },
    });
    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.coordinator.subscribeStream((ev) => events.push(ev));
    try {
      const conv = await daemon.service.coordinator.createConversation({ kind: 'dm', title: 'Queued Closed Test', agentMode: 'main-agent', harness: 'agy', cwd: workspaceRoot });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'first turn' });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'queued turn', deliveryMode: 'queue' });
      assert.ok(controls.triggerErrorOrClose, 'first turn should be held');
      controls.triggerErrorOrClose();
      await new Promise((r) => setTimeout(r, 80));

      const turnErrors = events.filter((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error');
      assert.equal(turnErrors.length, 1);
      if (turnErrors[0].payload.type === 'turn_event' && turnErrors[0].payload.event.kind === 'turn_error') {
        assert.equal(turnErrors[0].payload.event.code, 'SESSION_CLOSED');
      }
      const errMsg = daemon.service.store.listMessages({ conversationId: conv.id }).find((m) => m.meta?.kind === 'turn_error');
      assert.ok(errMsg, 'aborted queued turn must persist a ChatMessageRecord');
      assert.equal(errMsg.meta?.errorCode, 'SESSION_CLOSED');
    } finally {
      unsub();
      await daemon.stop({ killSessions: true });
    }
  });

  it('ignores late tool_call_update arriving after turn_error cleared activeTurn so no ghost turn resurrects', async () => {
    const { createScopeTurnEventHandler } = await import('../src/orchestrator/scope-turn-handler.ts');
    const emitted: unknown[] = [];
    const target = {
      scopeKey: 'conv-ghost::root::eth-pyramid-trader',
      conversationId: 'conv-ghost',
      threadId: null,
      partnerId: 'eth-pyramid-trader',
      harness: 'agy' as const,
      handle: { sessionId: 'ds-ghost', getState: () => ({ state: 'idle' }) },
      activeTurn: undefined,
    };
    const handler = createScopeTurnEventHandler({
      store: {} as never,
      blackboard: {} as never,
      emitStreamEvent: (ev: unknown) => { emitted.push(ev); },
      appendChatMessage: () => ({} as never),
      persistPermission: () => ({} as never),
      resolvePermission: () => undefined,
      onTurnSettled: () => {},
      handledErrorTurnIds: new Set<string>(),
    } as never);

    handler(target as never, {
      turnId: 'session',
      kind: 'tool_call_update',
      timestamp: '2026-12-22T10:00:25.000Z',
      call: {
        toolCallId: 'call_late_killed',
        canonicalName: 'run_command',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'watch_v98_s3.sh' },
        status: 'failed',
        output: 'Command was terminated by signal or canceled.',
      },
    } as never);

    assert.equal(target.activeTurn, undefined, 'late tool_call_update must not resurrect target.activeTurn');
    assert.equal(emitted.length, 0, 'late tool_call_update must not emit ghost stream events');
  });
});
