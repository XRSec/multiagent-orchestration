/**
 * Purpose: Unit tests for dedicated MBot gateway CLI launcher argument parser (`mbot-agy` / `mbot-claude`).
 * Context: Verifies Track T38 gateway flag extraction (`--route`, `--provider`, `--account`, `--affair`, `--role`, etc.), positional/stdin prompts, and help/version null gate.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/cli-takeover-parser.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePresetCliTakeoverArgs } from '../src/orchestrator/cli-takeover-parser.ts';

describe('parsePresetCliTakeoverArgs (gateway CLI launchers)', () => {
  it('parses claude-code gateway invocation with all routing, provider, affair, role, and -p flags', () => {
    const parsed = parsePresetCliTakeoverArgs('claude-code', [
      '-p',
      'Inspect the daemon route',
      '--route',
      'route-fast-claude',
      '--provider',
      'anthropic-custom',
      '--account',
      'acc-unused',
      '--model',
      'claude-opus-4-6',
      '--effort',
      'high',
      '--agent',
      'lo-scout',
      '--system-prompt-file',
      '/tmp/prompt.md',
      '--system-prompt',
      'Extra instructions',
      '--name',
      'scout-run-1',
      '--role',
      'lo-scout',
      '--affair',
      't38-auth-audit',
      '--permission-mode',
      'acceptEdits',
      '--output-format',
      'json',
    ]);
    assert.deepEqual(parsed, {
      harness: 'claude-code',
      routeId: 'route-fast-claude',
      providerId: 'anthropic-custom',
      accountId: 'acc-unused',
      model: 'claude-opus-4-6',
      effort: 'high',
      agentName: 'lo-scout',
      systemPromptFile: '/tmp/prompt.md',
      systemPrompt: 'Extra instructions',
      sessionName: 'scout-run-1',
      role: 'lo-scout',
      affairKey: 't38-auth-audit',
      permissionMode: 'accept-edits',
      outputFormat: 'json',
      promptArg: 'Inspect the daemon route',
    });
  });

  it('preserves providerId:modelId and route:id verbatim and parses positional prompts without -p', () => {
    const providerModel = parsePresetCliTakeoverArgs('agy', [
      '--provider=gemini-api-prod',
      '-m',
      'gemini-api-prod:gemini-4-hydrogen',
      '--account=acc-pixel-pro',
      '-n',
      'agy-task',
      '--role=lo-worker',
      '--affair-key=t38-lane-b',
      '--dangerously-skip-permissions',
      '--output-format=text',
      'Summarize',
      'the',
      'repo',
      'layout',
    ]);
    assert.deepEqual(providerModel, {
      harness: 'agy',
      providerId: 'gemini-api-prod',
      accountId: 'acc-pixel-pro',
      model: 'gemini-api-prod:gemini-4-hydrogen',
      sessionName: 'agy-task',
      role: 'lo-worker',
      affairKey: 't38-lane-b',
      permissionMode: 'bypass',
      outputFormat: 'text',
      promptArg: 'Summarize the repo layout',
    });

    const routeModel = parsePresetCliTakeoverArgs('claude-code', [
      '--model',
      'route:smart-default',
      'Analyze build logs',
    ]);
    assert.equal(routeModel?.model, 'route:smart-default');
    assert.equal(routeModel?.promptArg, 'Analyze build logs');
  });

  it('maps permission-mode aliases and accepts stdin-only invocation without -p', () => {
    assert.equal(
      parsePresetCliTakeoverArgs('claude-code', ['-p', '--permission-mode', 'bypassPermissions'])?.permissionMode,
      'bypass',
    );
    assert.equal(
      parsePresetCliTakeoverArgs('claude-code', ['--permission-mode=accept-edits'])?.permissionMode,
      'accept-edits',
    );
    assert.equal(
      parsePresetCliTakeoverArgs('claude-code', ['--permission-mode', 'auto'])?.permissionMode,
      'auto',
    );
    assert.equal(
      parsePresetCliTakeoverArgs('claude-code', ['--permission-mode', 'plan'])?.permissionMode,
      'default',
    );
    assert.deepEqual(parsePresetCliTakeoverArgs('agy', ['--route', 'r1']), {
      harness: 'agy',
      routeId: 'r1',
    });
    assert.deepEqual(parsePresetCliTakeoverArgs('claude-code', []), {
      harness: 'claude-code',
    });
  });

  it('returns null ONLY for help and version tokens (--help, -h, --version, -v)', () => {
    const nullCases: Array<['agy' | 'claude-code', string[]]> = [
      ['agy', ['--help']],
      ['agy', ['-h']],
      ['agy', ['--version']],
      ['agy', ['-v']],
      ['claude-code', ['--help']],
      ['claude-code', ['-h']],
      ['claude-code', ['--version']],
      ['claude-code', ['-v']],
      ['claude-code', ['-p', 'hi', '--help']],
      ['agy', ['--route', 'r1', '-v']],
    ];
    for (const [harness, argv] of nullCases) {
      assert.equal(parsePresetCliTakeoverArgs(harness, argv), null, `Expected null for ${harness} ${argv.join(' ')}`);
    }

    // Tokens after `--` are treated as positional prompt, not help/version flags
    const afterDash = parsePresetCliTakeoverArgs('agy', ['--', '--help']);
    assert.deepEqual(afterDash, { harness: 'agy', promptArg: '--help' });
  });
});
