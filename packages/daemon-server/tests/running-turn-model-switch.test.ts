/**
 * Purpose: Verify cross-engine model/runtime switches never interrupt an actively running session.
 * Context: Regression coverage for mid-turn model switch killing live turns with [Task interrupted: Session closed].
 * Exports/Usage: node --test packages/daemon-server/tests/running-turn-model-switch.test.ts
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), in-memory SQLite and controlled stub HarnessAdapters.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  DaemonSessionStateSnapshot, HarnessAdapter, HarnessId, HarnessSessionHandle,
  NormalizedTurnEvent, OpenPartnerSessionRequest, SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import { SessionEventReplayLog } from '@multiagent/agent-bridge';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { PartnerSessionPool } from '../src/orchestrator/session-pool.ts';

interface ControlledTurn {
  readonly promptText: string;
  complete(reply: string, tokens?: number): void;
}

function createControlledAdapter(harness: HarnessId) {
  const closedSessionIds: string[] = [];
  const openedModels: Array<string | undefined> = [];
  const activeTurns: ControlledTurn[] = [];
  let seq = 0;

  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.sessionId ?? `${harness}-s-${++seq}`;
      const extId = request.resumeExternalSessionId ?? `${harness}-ext-${seq}`;
      openedModels.push(request.modelOverride);
      const replay = new SessionEventReplayLog(128);
      let state: DaemonSessionStateSnapshot['state'] = 'idle';
      let activeTurnId: string | undefined;
      let finishCurrent: (() => void) | undefined;

      const emit = (payload: Record<string, unknown>) => {
        replay.append({
          ...payload,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as never);
      };

      return {
        sessionId,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        externalSessionId: extId,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: replay.latestSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          state = 'running';
          activeTurnId = input.turnId ?? `turn-${++seq}`;
          const turnId = activeTurnId;
          emit({ turnId, kind: 'turn_started', promptText: input.text });
          await new Promise<void>((resolve) => {
            finishCurrent = resolve;
            activeTurns.push({
              promptText: input.text,
              complete(reply: string, tokens = 12_000) {
                if (state !== 'running') return;
                emit({ turnId, kind: 'text_delta', delta: reply });
                state = 'idle';
                activeTurnId = undefined;
                emit({
                  turnId,
                  kind: 'turn_completed',
                  stopReason: 'end_turn',
                  usage: { totalContextTokens: tokens, inputTokens: tokens, outputTokens: 200 },
                });
                finishCurrent = undefined;
                resolve();
              },
            });
          });
          return { turnId };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' }; },
        async respondPermission() {},
        async updateSessionConfig(_patch: SessionRuntimeConfigPatch) {},
        async abort() {},
        async close() {
          closedSessionIds.push(sessionId);
          state = 'closed';
          activeTurnId = undefined;
          finishCurrent?.();
          finishCurrent = undefined;
          replay.clearListeners();
        },
        subscribe: (listener, opts) => replay.subscribe(listener, opts),
      };
    },
  };

  return { adapter, closedSessionIds, openedModels, activeTurns };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Running turn cross-engine model switch guard', () => {
  it('defers session close and epoch rotation when switching engines mid-turn, then switches cleanly on the next turn', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-midturn-switch-'));
    const store = new DaemonSqliteStore(':memory:');
    const claude = createControlledAdapter('claude-code');
    const agy = createControlledAdapter('agy');

    const pool = new PartnerSessionPool({
      store,
      workspaceRoot: tmpDir,
      partnersRootDir: path.join(tmpDir, 'partners'),
      stateDir: path.join(tmpDir, 'state'),
      adapters: { 'claude-code': claude.adapter, agy: agy.adapter },
      permissionPolicy: 'auto-allow',
      emitStreamEvent: (ev) => store.appendStreamEvent(ev),
      appendChatMessage: (msg) => store.appendMessage({ ...msg, streamSeq: 0 }),
    });
    const coordinator = new ConversationCoordinator({
      store,
      sessionPool: pool,
      workspaceRoot: tmpDir,
      catalogModelsProvider: () => [
        { id: 'codex/gpt-6.3-astra', name: 'GPT 6.3 Astra', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true, enabled: true },
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: false, available: true, enabled: true },
      ],
    });
    t.after(async () => {
      await pool.closeAll();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const now = new Date().toISOString();
    const conv = store.createConversation({
      id: 'conv_midturn_1',
      kind: 'dm',
      title: 'Training Run',
      replyMode: 'all',
      cwd: tmpDir,
      keepAlive: true,
      members: [{
        conversationId: 'conv_midturn_1',
        partnerId: 'default',
        role: 'lead',
        harness: 'claude-code',
        position: 0,
        lastSeenSeq: 0,
      }],
      runtimeConfig: { harness: 'claude-code', modelOverride: 'codex/gpt-6.3-astra', updatedAt: now },
      createdAt: now,
      updatedAt: now,
    });

    // 1. Start a long-running Claude turn.
    await coordinator.postMessage({ conversationId: conv.id, content: 'Run A100 training' });
    await waitFor(() => claude.activeTurns.length === 1);
    const epochBeforeSwitch = coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'default');
    assert.equal(epochBeforeSwitch?.harness, 'claude-code');

    // 2. Switch model to AGY mid-turn while Claude is actively running.
    await coordinator.updateConversationRuntimeConfig(conv.id, {
      harness: 'agy',
      modelOverride: 'gemini-4-neon',
    });

    // Running Claude session MUST stay alive and epoch MUST NOT rotate mid-turn.
    assert.equal(claude.closedSessionIds.length, 0, 'Running Claude session must not be closed mid-turn');
    assert.equal(agy.openedModels.length, 0, 'AGY session must not open while Claude turn is still active');
    const epochDuringSwitch = coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'default');
    assert.equal(epochDuringSwitch?.id, epochBeforeSwitch?.id, 'Active epoch must not rotate while turn is running');
    assert.equal(epochDuringSwitch?.harness, 'claude-code');

    // No "[Task interrupted: Session closed]" message emitted.
    const midMsgs = store.listMessages({ conversationId: conv.id });
    assert.ok(!midMsgs.some((m) => m.content.includes('Task interrupted: Session closed')));

    // 3. Complete Turn 1 cleanly on Claude.
    claude.activeTurns[0]!.complete('Training finished cleanly.', 48_000);
    await waitFor(() => store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('Training finished cleanly.')));
    assert.equal(claude.closedSessionIds.length, 0);

    // 4. Send Turn 2: now the idle Claude session closes and AGY starts with the rotated epoch handoff.
    await coordinator.postMessage({ conversationId: conv.id, content: 'Inspect results on AGY' });
    await waitFor(() => agy.activeTurns.length === 1);
    assert.equal(claude.closedSessionIds.length, 1, 'Previously idle Claude session should close when Turn 2 switches to AGY');
    assert.equal(agy.openedModels[0], 'gemini-4-neon');
    assert.match(agy.activeTurns[0]!.promptText, /<epoch_handoff/);
    agy.activeTurns[0]!.complete('AGY inspection complete.', 15_000);
    await waitFor(() => store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY inspection complete.')));
    const epochAfterSwitch = coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'default');
    assert.equal(epochAfterSwitch?.harness, 'agy');
  });
});
