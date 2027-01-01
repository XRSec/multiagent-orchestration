/**
 * Purpose: Wave 2 unit regressions for AgyToolEventNormalizer title/empty-args preservation and fallback summary propagation.
 * Context: Verifies partial ACP update frames do not overwrite canonical tool names, non-empty arguments, or fallback frame titles.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/wave2-normalizer-regressions.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AgyToolEventNormalizer } from '../src/index.ts';

describe('AgyToolEventNormalizer Wave 2 regressions', () => {
  it('preserves known toolName, canonicalName, and non-empty arguments across partial title/{} updates while backfilling title summary', () => {
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: [] });

    const initial = normalizer.normalize({
      toolCallId: 'tc-read-1',
      name: 'default_api:read_file',
      status: 'running',
      arguments: { Path: '/repo/spec.py', StartLine: 1, EndLine: 50 },
    });
    assert.equal(initial.toolName, 'read_file');
    assert.equal(initial.canonicalName, 'read_file');
    assert.deepEqual(initial.arguments, { Path: '/repo/spec.py', StartLine: 1, EndLine: 50 });

    const partialUpdate = normalizer.normalize({
      toolCallId: 'tc-read-1',
      title: 'Reading spec.py lines 1-50',
      status: 'completed',
      arguments: {},
      output: 'print("ok")',
    });
    assert.equal(partialUpdate.toolName, 'read_file');
    assert.equal(partialUpdate.canonicalName, 'read_file');
    assert.deepEqual(partialUpdate.arguments, { Path: '/repo/spec.py', StartLine: 1, EndLine: 50 });
    assert.equal(partialUpdate.summary, 'Reading spec.py lines 1-50');
    assert.equal(partialUpdate.status, 'completed');
  });

  it('strips Run prefix and extracts frame title summary cleanly', () => {
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: [] });

    const started = normalizer.normalize({
      toolCallId: 'tc-cmd-1',
      name: 'Run run_command',
      title: 'Run pytest smoke checks',
      status: 'running',
      arguments: { CommandLine: 'pytest -q' },
    });
    assert.equal(started.kind, 'native');
    assert.equal(started.toolName, 'run_command');
    assert.equal(started.canonicalName, 'run_command');
    assert.equal(started.summary, 'Run pytest smoke checks');
  });
});
