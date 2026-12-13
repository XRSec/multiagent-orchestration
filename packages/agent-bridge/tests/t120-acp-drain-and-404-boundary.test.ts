/**
 * Purpose: Unit & integration regression tests for Track T120 AGY ACP 250ms drain keepalive & 404 retry boundary.
 * Context: Verifies Cindy #15093 trailing notification drain before silent-stop and fail-fast 404/session-not-found boundary.
 * Exports/Usage: Executed via `node --import tsx --test packages/agent-bridge/tests/t120-acp-drain-and-404-boundary.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_SILENT_EMPTY_STOP_CODE,
  AcpRpcError,
  AgyAuthError,
  SessionEventReplayLog,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import {
  AGY_SESSION_NOT_FOUND_CODE,
  AgySessionHandle,
  DEFAULT_ACP_NOTIFICATION_DRAIN_MS,
  isTerminalAgyNotFoundError,
  isTransientAgyPromptRetryError,
  normalizeAgyPromptError,
} from '../src/harness/agy-session-handle.ts';
import { defaultNormalizeToolFrame } from '../src/harness/agy-session-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop();
    if (task) await task();
  }
});

function createHandle(
  requestFn: (
    method: string,
    params: unknown,
    emitNotification: (method: string, params: unknown) => void,
  ) => Promise<unknown> | unknown,
  opts?: { notificationDrainMs?: number; promptRetryDelaysMs?: readonly number[] },
): { handle: AgySessionHandle; emitNotification: (method: string, params: unknown) => void; events: NormalizedTurnEvent[] } {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const emitNotification = (method: string, params: unknown) => {
    for (const fn of [...listeners]) fn(method, params);
  };
  const transport: AcpTransport = {
    request: async <T>(method: string, params?: unknown): Promise<T> =>
      (await requestFn(method, params, emitNotification)) as T,
    notify: async () => {},
    onNotification: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onServerRequest: () => {},
    close: async () => {},
  };
  const artifact = createDefaultBuiltInArtifact({ partnerId: 't120-acp', harness: 'agy' });
  const handle = new AgySessionHandle({
    sessionId: 'sess-t120-1',
    externalSessionId: 'ext-t120-1',
    cwd: process.cwd(),
    snapshot: artifact.snapshot,
    transport,
    preparedMcp: { activeBindings: [], dispose: async () => {} } as never,
    replayLog: new SessionEventReplayLog(),
    allowedServerNames: [],
    mcpServers: [],
    normalizeToolFrame: defaultNormalizeToolFrame,
    permissionPolicy: 'ask',
    forkCapabilities: { supportsNativeFork: false, supportsTurnLevelFork: false },
    notificationDrainMs: opts?.notificationDrainMs,
    promptRetryDelaysMs: opts?.promptRetryDelaysMs,
  });
  cleanups.push(() => handle.close());
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));
  return { handle, emitNotification, events };
}

describe('Track T120 (Cindy #15093): ACP 250ms drain keepalive & 404 retry boundary', () => {
  it('defaults drain window to 250ms and prevents false silent-stop when trailing text or tool notification arrives within drain window', async () => {
    assert.equal(DEFAULT_ACP_NOTIFICATION_DRAIN_MS, 250);

    let promptCalls = 0;
    const { handle, emitNotification, events } = createHandle(
      (method) => {
        if (method === 'session/prompt') {
          promptCalls += 1;
          setTimeout(() => {
            emitNotification('session/update', {
              sessionId: 'ext-t120-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Trailing answer arrived in drain window.' } },
            });
          }, 35);
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      { notificationDrainMs: 250 },
    );

    const start = Date.now();
    await handle.sendPrompt({ turnId: 'turn-drain-text', text: 'Hello' });
    const elapsedMs = Date.now() - start;

    assert.equal(promptCalls, 1, 'Must NOT trigger silent-stop continuation retry when trailing text arrives within 250ms drain');
    assert.ok(elapsedMs < 220, `Should wake early once trailing text arrives (elapsed=${elapsedMs}ms)`);
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);
    assert.equal(events.some((e) => e.kind === 'turn_error'), false);
    const delta = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'text_delta' }> => e.kind === 'text_delta');
    assert.equal(delta?.delta, 'Trailing answer arrived in drain window.');
  });

  it('triggers bounded silent-stop retry and AGY_SILENT_EMPTY_STOP when no trailing notification arrives before drain expires', async () => {
    let promptCalls = 0;
    const { handle, events } = createHandle(
      (method) => {
        if (method === 'session/prompt') {
          promptCalls += 1;
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      { notificationDrainMs: 30 },
    );

    await assert.rejects(
      () => handle.sendPrompt({ turnId: 'turn-drain-empty', text: 'Empty' }),
      (err: Error & { code?: string }) => err.code === AGY_SILENT_EMPTY_STOP_CODE,
    );
    assert.equal(promptCalls, 2);
    const turnErr = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(turnErr?.code, AGY_SILENT_EMPTY_STOP_CODE);
  });

  it('classifies HTTP/RPC 404, session-not-found, and stale-external-session as terminal non-retryable errors', () => {
    const http404 = Object.assign(new Error('Request failed with status 404 Not Found'), { status: 404 });
    const rpc404With32000 = new AcpRpcError(-32000, 'HTTP 404: session not found');
    const rpc32004 = new AcpRpcError(-32004, 'Unknown session ext-gone');
    const staleSession = new Error('Stale external session: session expired on server');

    for (const err of [http404, rpc404With32000, rpc32004, staleSession]) {
      assert.equal(isTerminalAgyNotFoundError(err), true);
      assert.equal(isTransientAgyPromptRetryError(err), false);
      const norm = normalizeAgyPromptError(err) as Error & { code?: string; retryable?: boolean; status?: number };
      assert.equal(norm instanceof AgyAuthError, false, '404 must NEVER be misclassified as AgyAuthError');
      assert.equal(norm.code, AGY_SESSION_NOT_FOUND_CODE);
      assert.equal(norm.retryable, false);
      assert.equal(norm.status, 404);
    }

    assert.equal(isTransientAgyPromptRetryError(new AcpRpcError(-32000, 'Authentication required')), true);
    assert.equal(isTransientAgyPromptRetryError(Object.assign(new Error('503 Service Unavailable'), { status: 503 })), true);
  });

  it('fails fast on 404/session-not-found without retry while respecting bounded transient retry limit', async () => {
    let notFoundAttempts = 0;
    const notFoundRig = createHandle(
      (method) => {
        if (method === 'session/prompt') {
          notFoundAttempts += 1;
          throw new AcpRpcError(-32000, 'HTTP 404: session not found');
        }
        return {};
      },
      { notificationDrainMs: 10, promptRetryDelaysMs: [10, 20, 30] },
    );

    await assert.rejects(
      () => notFoundRig.handle.sendPrompt({ turnId: 'turn-404', text: 'Fail fast' }),
      (err: Error & { code?: string; retryable?: boolean }) =>
        err.code === AGY_SESSION_NOT_FOUND_CODE && err.retryable === false,
    );
    assert.equal(notFoundAttempts, 1, '404/session-not-found must fail fast on attempt 1 with 0 retries');

    let transientAttempts = 0;
    const transientRecoverRig = createHandle(
      (method, _params, emit) => {
        if (method === 'session/prompt') {
          transientAttempts += 1;
          if (transientAttempts <= 2) {
            throw new AcpRpcError(-32000, 'Authentication required');
          }
          emit('session/update', {
            sessionId: 'ext-t120-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Recovered after transient race.' } },
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      { notificationDrainMs: 10, promptRetryDelaysMs: [5, 5] },
    );

    await transientRecoverRig.handle.sendPrompt({ turnId: 'turn-transient-ok', text: 'Retry transient' });
    assert.equal(transientAttempts, 3);
    assert.equal(transientRecoverRig.events.filter((e) => e.kind === 'turn_completed').length, 1);

    let exhaustedAttempts = 0;
    const exhaustedRig = createHandle(
      (method) => {
        if (method === 'session/prompt') {
          exhaustedAttempts += 1;
          throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        }
        return {};
      },
      { notificationDrainMs: 10, promptRetryDelaysMs: [5, 5] },
    );

    await assert.rejects(
      () => exhaustedRig.handle.sendPrompt({ turnId: 'turn-transient-max', text: 'Exhaust boundary' }),
      /503 Service Unavailable/,
    );
    assert.equal(exhaustedAttempts, 3, 'Must stop at promptRetryDelaysMs boundary (1 initial + 2 retries = 3)');
  });
});
