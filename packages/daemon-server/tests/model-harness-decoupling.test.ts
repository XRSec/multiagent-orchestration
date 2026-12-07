/**
 * Purpose: Unit tests for Track T3 cross-engine modelOverride sanitization and canonical Claude fable catalog entry.
 * Context: Ensures resolveScopeRuntimeModelAndEnv strips incompatible AGY/Claude slugs without breaking SmartRoutes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/model-harness-decoupling.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/engines/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildClaudeCatalogModels,
  resolveScopeRuntimeModelAndEnv,
} from '../src/engines/index.ts';
import type { ConversationRuntimeConfig, SmartRouteRecord } from '../src/contracts.ts';

describe('T3 cross-engine modelOverride sanitization and fable catalog', () => {
  it('sanitizes incompatible non-SmartRoute modelOverride when harness changes', () => {
    const baseConvConfig: ConversationRuntimeConfig = {
      harness: 'claude-code',
      modelOverride: 'gemini-pro-orchestrator',
      effortLevel: 'high',
    };

    const agyOnClaude = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'gemini-pro-orchestrator',
      harness: 'claude-code',
      smartRoutes: [],
      convConfig: baseConvConfig,
    });
    assert.equal(agyOnClaude.effectiveModel, undefined);
    assert.equal(agyOnClaude.effectiveConvConfig?.modelOverride, undefined);

    const bareGeminiOnClaude = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'gemini-4-carbon',
      harness: 'claude-code',
      smartRoutes: [],
    });
    assert.equal(bareGeminiOnClaude.effectiveModel, undefined);

    const claudeProxyOnAgy = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'auto/gemini-4-hydrogen[1m]',
      harness: 'agy',
      smartRoutes: [],
      convConfig: { harness: 'agy', modelOverride: 'auto/gemini-4-hydrogen[1m]' },
    });
    assert.equal(claudeProxyOnAgy.effectiveModel, undefined);
    assert.equal(claudeProxyOnAgy.effectiveConvConfig?.modelOverride, undefined);

    const compatible = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'auto/gemini-4-hydrogen[1m]',
      harness: 'claude-code',
      smartRoutes: [],
    });
    assert.equal(compatible.effectiveModel, 'auto/gemini-4-hydrogen[1m]');
  });

  it('preserves SmartRoute resolution on target engine', () => {
    const routes: SmartRouteRecord[] = [
      {
        id: 'partner-model',
        name: '伙伴模型',
        strategy: 'ordered',
        updatedAt: '2026-12-04T00:00:00Z',
        sources: [{ engine: 'agy', modelId: 'auto/gemini-4-carbon' }],
      },
    ];
    const routed = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'route:partner-model',
      harness: 'agy',
      smartRoutes: routes,
      convConfig: { harness: 'agy', modelOverride: 'route:partner-model' },
    });
    assert.equal(routed.effectiveModel, 'auto/gemini-4-carbon');
    assert.equal(routed.effectiveConvConfig?.modelOverride, 'auto/gemini-4-carbon');
  });

  it('includes fable alias in canonical Claude Code catalog models', () => {
    const models = buildClaudeCatalogModels(true);
    const fable = models.find((m) => m.id === 'fable');
    assert.ok(fable, 'Expected canonical fable entry');
    assert.equal(fable.engine, 'claude-code');
  });
});
