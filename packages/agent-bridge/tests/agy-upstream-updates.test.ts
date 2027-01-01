/**
 * Purpose: Regression tests for upstream AGY updates in @multiagent/agent-bridge (Modules 1 & 2).
 * Context: Covers Helium compiler/model-resolver rules, unconditional set_config_option + set_model fallback, oauth-business fallback, and ACP error/frame classification.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/agy-upstream-updates.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/harness/*, ../src/compiler/*.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyAuthError,
  AgyHarnessAdapter,
  createDefaultBuiltInArtifact,
  extractAgyAuthDiagnostics,
  inferAgyModelTierFromModelId,
  isModelValidForHarness,
  isTransientAgyAuthRaceError,
  type AcpTransport,
  type AcpTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import {
  AGY_AIPLATFORM_PERMISSION_DENIED_CODE,
  AGY_SESSION_NOT_FOUND_CODE,
  AGY_SESSION_POISONED_CODE,
  AGY_TRANSIENT_INVALID_ARGUMENT_CODE,
  AGY_UNKNOWN_MODEL_KEY_CODE,
  extractAgyWarningFrames,
  isAgyAiplatformPermissionDeniedError,
  isAgyPoisonedSessionError,
  isAgyUnknownModelKeyError,
  isTerminalAgyNotFoundError,
  isTransientAgyInvalidArgumentError,
  unwrapAgyWarningFrame,
} from '../src/harness/agy-acp-errors.ts';
import {
  isTransientAgyPromptRetryError,
  normalizeAgyPromptError,
  resolveAgyAuthMethodId,
} from '../src/harness/agy-auth-errors.ts';
import { extractChunkText } from '../src/harness/agy-session-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop();
    if (task) await task();
  }
});

function createScriptedFactory(
  handler: (
    method: string,
    params: unknown,
    emit: (method: string, params: unknown) => void,
  ) => Promise<unknown> | unknown,
): {
  factory: AcpTransportFactory;
  requests: Array<{ method: string; params: unknown }>;
  emit: (method: string, params: unknown) => void;
} {
  const requests: Array<{ method: string; params: unknown }> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  const emit = (method: string, params: unknown) => {
    for (const fn of [...listeners]) fn(method, params);
  };
  const factory: AcpTransportFactory = async () =>
    ({
      request: async <T>(method: string, params?: unknown): Promise<T> => {
        requests.push({ method, params });
        return (await handler(method, params, emit)) as T;
      },
      notify: async () => {},
      onNotification: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onServerRequest: () => {},
      close: async () => {},
    }) satisfies AcpTransport;
  return { factory, requests, emit };
}

describe('Module 1: Helium model-resolver and agy-compiler tier', () => {
  it('blocks AGY gemini-helium and gemini-3.* on claude-code while allowing gateway prefixes', () => {
    assert.equal(isModelValidForHarness('gemini-helium', 'claude-code'), false);
    assert.equal(isModelValidForHarness('gemini-helium-high', 'claude-code'), false);
    assert.equal(isModelValidForHarness('gemini-3.1-pro', 'claude-code'), false);
    assert.equal(isModelValidForHarness('gemini-4-neon', 'claude-code'), false);
    assert.equal(isModelValidForHarness('gemini-pro-orchestrator', 'claude-code'), false);
    assert.equal(isModelValidForHarness('auto/gemini-helium', 'claude-code'), true);
    assert.equal(isModelValidForHarness('agy/gemini-4-carbon', 'claude-code'), true);
    assert.equal(isModelValidForHarness('gemini-helium', 'agy'), true);
  });

  it('maps gemini-helium to flash compiler tier', () => {
    assert.equal(inferAgyModelTierFromModelId('gemini-helium'), 'flash');
    assert.equal(inferAgyModelTierFromModelId('gemini-helium-xhigh'), 'flash');
  });
});

describe('Module 2: ACP post-attach config binding & authMethods fallback', () => {
  it('unconditionally calls session/set_config_option even when currentValue matches or model is unlisted', async () => {
    const mock = createScriptedFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return {
          sessionId: 'ext-unlisted',
          configOptions: [
            {
              id: 'cfg-model',
              category: 'model',
              currentValue: 'gemini-helium',
              options: [{ value: 'gemini-4-neon' }],
            },
          ],
        };
      }
      if (method === 'session/set_config_option') {
        return {
          configOptions: [{ id: 'cfg-model', category: 'model', currentValue: 'gemini-helium' }],
        };
      }
      return {};
    });

    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy', harnessModel: 'gemini-helium' }),
      cwd: process.cwd(),
      modelOverride: 'gemini-helium',
    });
    cleanups.push(() => handle.close());

    const setCfgReq = mock.requests.find((r) => r.method === 'session/set_config_option');
    assert.deepEqual(setCfgReq?.params, {
      sessionId: 'ext-unlisted',
      configId: 'cfg-model',
      value: 'gemini-helium',
    });
    assert.equal(mock.requests.some((r) => r.method === 'session/set_model'), false);
    assert.equal(handle.modelFallbackNotice, undefined);
  });

  it('falls back from session/set_config_option to session/set_model and tracks fallback notice accurately', async () => {
    const mock = createScriptedFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-fallback-1' };
      if (method === 'session/set_config_option') {
        throw new AcpRpcError(-32601, 'Method not found');
      }
      if (method === 'session/set_model') {
        return { models: { currentModelId: 'gemini-4-hydrogen' } };
      }
      return {};
    });

    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy', harnessModel: 'gemini-helium' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());

    assert.equal(mock.requests.some((r) => r.method === 'session/set_config_option'), true);
    assert.deepEqual(mock.requests.find((r) => r.method === 'session/set_model')?.params, {
      sessionId: 'ext-fallback-1',
      modelId: 'gemini-helium',
    });
    assert.equal(handle.modelFallbackNotice?.requestedModelId, 'gemini-helium');
    assert.equal(handle.modelFallbackNotice?.resolvedModelId, 'gemini-4-hydrogen');
  });

  it('falls back from oauth-business to oauth-personal when server authMethods only advertises oauth-personal', async () => {
    assert.equal(
      resolveAgyAuthMethodId({ authMethods: [{ id: 'oauth-personal' }] }, 'oauth-business'),
      'oauth-personal',
    );
    assert.equal(
      resolveAgyAuthMethodId({ authMethods: [{ id: 'oauth-personal' }, { id: 'oauth-business' }] }, 'oauth-business'),
      'oauth-business',
    );

    const mock = createScriptedFactory((method) => {
      if (method === 'initialize') {
        return { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Personal Google Account' }] };
      }
      if (method === 'authenticate') return {};
      if (method === 'session/new') return { sessionId: 'ext-auth-fallback' };
      return {};
    });

    const handle = await new AgyHarnessAdapter({
      transportFactory: mock.factory,
      authMethodId: 'oauth-business',
    }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());

    const authReq = mock.requests.find((r) => r.method === 'authenticate');
    assert.deepEqual(authReq?.params, { methodId: 'oauth-personal' });
  });
});

describe('Module 2: ACP error & warning frame classification', () => {
  it('unwraps agy 1.5.28+ keyed step-<N> warning frames and extracts warning text', () => {
    const framed = { 'step-3': '\n⚠ Your usage limit has been reached.\n' };
    assert.equal(unwrapAgyWarningFrame(framed), 'Your usage limit has been reached.');
    assert.deepEqual(extractAgyWarningFrames({ 'step-1': { content: { text: '\n⚠ Unknown model key MODEL_PLACEHOLDER_M26\n' } } }), [
      'Unknown model key MODEL_PLACEHOLDER_M26',
    ]);
    assert.equal(
      extractChunkText({ sessionUpdate: 'agent_message_chunk', 'step-4': '\n⚠ Prepaid balance is insufficient\n' }),
      '\n⚠ Prepaid balance is insufficient\n',
    );
  });

  it('detects session-lost in error.message and error.data without misclassifying -32000 as auth error', () => {
    const byMessage = new AcpRpcError(-32000, 'Session not found: ext-gone-99');
    const byData = new AcpRpcError(-32000, 'Internal error', { nested: { detail: 'Session not found: ext-gone-100' } });

    for (const err of [byMessage, byData]) {
      assert.equal(isTerminalAgyNotFoundError(err), true);
      assert.equal(isTransientAgyPromptRetryError(err), false);
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
      const norm = normalizeAgyPromptError(err) as Error & { code?: string; retryable?: boolean };
      assert.equal(norm instanceof AgyAuthError, false);
      assert.equal(norm.code, AGY_SESSION_NOT_FOUND_CODE);
      assert.equal(norm.retryable, false);
    }
  });

  it('classifies unknown model key, poisoned mediaresolve session, aiplatform 403, transient 400, and 502 status', async () => {
    const unknownModel = new AcpRpcError(-32000, 'Agent executor error: unknown model key MODEL_PLACEHOLDER_M26');
    assert.equal(isAgyUnknownModelKeyError(unknownModel), true);
    assert.equal(isTerminalAgyNotFoundError(unknownModel), false);
    assert.equal(isTransientAgyPromptRetryError(unknownModel), false);
    assert.equal(extractAgyAuthDiagnostics(unknownModel), undefined);
    assert.equal((normalizeAgyPromptError(unknownModel) as Error & { code?: string }).code, AGY_UNKNOWN_MODEL_KEY_CODE);

    const poisoned = new AcpRpcError(-32000, 'mediaresolve: request inline media budget exceeded');
    assert.equal(isAgyPoisonedSessionError(poisoned), true);
    assert.equal(isTransientAgyPromptRetryError(poisoned), false);
    assert.equal(extractAgyAuthDiagnostics(poisoned), undefined);
    const normPoisoned = normalizeAgyPromptError(poisoned) as Error & { code?: string; requiresFreshSession?: boolean; retryable?: boolean };
    assert.equal(normPoisoned.code, AGY_SESSION_POISONED_CODE);
    assert.equal(normPoisoned.requiresFreshSession, true);
    assert.equal(normPoisoned.retryable, false);

    const aiplatform403 = new AcpRpcError(-32000, 'Google 403 PERMISSION_DENIED on aiplatform.endpoints.predict');
    assert.equal(isAgyAiplatformPermissionDeniedError(aiplatform403), true);
    assert.equal(isTransientAgyPromptRetryError(aiplatform403), false);
    assert.equal(extractAgyAuthDiagnostics(aiplatform403), undefined);
    assert.equal((normalizeAgyPromptError(aiplatform403) as Error & { code?: string }).code, AGY_AIPLATFORM_PERMISSION_DENIED_CODE);

    // Excludes VALIDATION_REQUIRED and API_KEY_* from aiplatform 403 classification
    assert.equal(
      isAgyAiplatformPermissionDeniedError(new Error('403 PERMISSION_DENIED aiplatform.endpoints.predict VALIDATION_REQUIRED')),
      false,
    );
    assert.equal(
      isAgyAiplatformPermissionDeniedError(new Error('403 PERMISSION_DENIED aiplatform.endpoints.predict API_KEY_INVALID')),
      false,
    );

    const transient400 = new AcpRpcError(-32000, '400 INVALID_ARGUMENT: transient signature mismatch');
    assert.equal(isTransientAgyInvalidArgumentError(transient400), true);
    assert.equal(isTransientAgyPromptRetryError(transient400), true);
    assert.equal(extractAgyAuthDiagnostics(transient400), undefined);
    assert.equal((normalizeAgyPromptError(transient400) as Error & { code?: string }).code, AGY_TRANSIENT_INVALID_ARGUMENT_CODE);

    // Excludes invalid_request, invalid_request_error, and context_length_exceeded
    for (const excl of [
      '400 INVALID_ARGUMENT: invalid_request',
      '400 INVALID_ARGUMENT: invalid_request_error',
      '400 INVALID_ARGUMENT: context_length_exceeded',
    ]) {
      assert.equal(isTransientAgyInvalidArgumentError(new Error(excl)), false);
      assert.equal(isTransientAgyPromptRetryError(new Error(excl)), false);
    }

    // Numeric HTTP 502 status errors are transient and non-auth
    const err502Obj = Object.assign(new Error('Upstream error'), { status: 502 });
    const err502Code = Object.assign(new Error('Upstream failure'), { code: 502 });
    const err502Rpc = new AcpRpcError(-32000, 'HTTP 502 Bad Gateway');
    for (const err of [err502Obj, err502Code, err502Rpc]) {
      assert.equal(isTransientAgyPromptRetryError(err), true);
      assert.equal(isTransientAgyAuthRaceError(err), false);
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
    }

    // End-to-end AgySessionHandle retries transient 400 INVALID_ARGUMENT and emits normalized turn_error on poisoned session
    let attempts = 0;
    const mock = createScriptedFactory((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-retry-400' };
      if (method === 'session/prompt') {
        attempts += 1;
        if (attempts === 1) throw new AcpRpcError(-32000, '400 INVALID_ARGUMENT: transient');
        if (attempts === 2) {
          emit('session/update', {
            sessionId: 'ext-retry-400',
            update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Recovered.' } },
          });
          return { stopReason: 'end_turn' };
        }
        throw new AcpRpcError(-32000, 'mediaresolve: request inline media budget exceeded');
      }
      return {};
    });

    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    await handle.sendPrompt({ turnId: 'turn-recover-400', text: 'First' });
    assert.equal(attempts, 2);

    await assert.rejects(
      () => handle.sendPrompt({ turnId: 'turn-poisoned', text: 'Second' }),
      (err: Error & { code?: string; requiresFreshSession?: boolean }) =>
        err.code === AGY_SESSION_POISONED_CODE && err.requiresFreshSession === true,
    );
    const poisonedEvt = events.find(
      (e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> =>
        e.kind === 'turn_error' && e.turnId === 'turn-poisoned',
    );
    assert.equal(poisonedEvt?.code, AGY_SESSION_POISONED_CODE);
    assert.equal(poisonedEvt?.reauthRequired, undefined);
  });
});
