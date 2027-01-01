/**
 * Purpose: Regression tests for Claude Code PATH augmentation and <harness_execution_guidance> compilation parity.
 * Context: Verifies POSIX PATH recovery for GUI/launchd spawns, parallel-read/anti-poll/AskUserQuestion prompts, and cache stability.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a180-cc-parity-and-guidance.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertValidReplaceTemplate,
  augmentClaudeSpawnPath,
  buildHarnessExecutionGuidanceBlock,
  compilePartitionedSystemPrompt,
  PROMPT_CACHE_BOUNDARY,
  PromptBuildGenerationCache,
} from '../src/index.ts';

describe('A-180 Block 3: Claude Code PATH augmentation and execution guidance', () => {
  it('appends existing standard POSIX tool directories without clobbering prepended shims or duplicating entries', () => {
    const homeDir = '/home/demo';
    const existing = new Set(['/opt/homebrew/bin', `${homeDir}/.local/bin`, '/usr/local/bin', '/usr/bin', '/bin']);
    const out = augmentClaudeSpawnPath(
      { PATH: '/tmp/mbot/cli-shims:/usr/bin:/bin', HOME: homeDir, KEEP: '1' },
      {
        platform: 'darwin',
        homeDir,
        existsSync: (dir) => existing.has(dir),
      },
    );
    const parts = (out.PATH ?? '').split(':');
    assert.equal(parts[0], '/tmp/mbot/cli-shims');
    assert.equal(parts[1], '/usr/bin');
    assert.equal(parts[2], '/bin');
    assert.ok(parts.includes('/opt/homebrew/bin'));
    assert.ok(parts.includes(`${homeDir}/.local/bin`));
    assert.ok(parts.includes('/usr/local/bin'));
    assert.equal(parts.includes('/opt/homebrew/sbin'), false);
    assert.equal(new Set(parts).size, parts.length);
    assert.equal(out.KEEP, '1');
  });

  it('leaves Windows env untouched in augmentClaudeSpawnPath', () => {
    const win = augmentClaudeSpawnPath(
      { Path: 'C:\\Tools;C:\\Windows\\System32' },
      { platform: 'win32', homeDir: 'C:\\Users\\demo', existsSync: () => true },
    );
    assert.equal(win.Path, 'C:\\Tools;C:\\Windows\\System32');
    assert.equal('PATH' in win, false);
  });

  it('emits <harness_execution_guidance> tailored to claude-code and agy tool grants with stable builtGen cache', async () => {
    const ccBasic = buildHarnessExecutionGuidanceBlock('claude-code', ['Read', 'Grep', 'Glob', 'Bash']);
    assert.ok(ccBasic);
    assert.match(ccBasic, /<harness_execution_guidance harness="claude-code">/);
    assert.match(ccBasic, /Batch independent read-only tool calls/);
    assert.match(ccBasic, /Avoid tight `Bash` `sleep`\/polling loops/);
    assert.doesNotMatch(ccBasic, /AskUserQuestion/);

    const ccAsk = buildHarnessExecutionGuidanceBlock('claude-code', ['Read', 'AskUserQuestion']);
    assert.ok(ccAsk);
    assert.match(ccAsk, /AskUserQuestion/);
    assert.match(ccAsk, /Reserve `AskUserQuestion` strictly for owner red lines/);
    assert.doesNotMatch(ccAsk, /post-diagnosis go\/no-go/);
    assert.match(ccAsk, /ToolSearch\("select:AskUserQuestion"\)/);

    assert.equal(buildHarnessExecutionGuidanceBlock('agy', ['read_file']), undefined);
    const agyAsk = buildHarnessExecutionGuidanceBlock('agy', ['read_file', 'ask_question']);
    assert.ok(agyAsk);
    assert.match(agyAsk, /<harness_execution_guidance harness="agy">/);
    assert.match(agyAsk, /ask_question/);
    assert.match(agyAsk, /Reserve `ask_question` strictly for owner red lines/);
    assert.doesNotMatch(agyAsk, /post-diagnosis go\/no-go/);

    const cache = new PromptBuildGenerationCache();
    const first = await compilePartitionedSystemPrompt({
      soulMarkdown: '# Steward\nOperate safely.',
      resolvedSkills: [],
      harness: 'claude-code',
      allowedNativeTools: ['Read', 'AskUserQuestion'],
      generationCache: cache,
    });
    const second = await compilePartitionedSystemPrompt({
      soulMarkdown: '# Steward\nOperate safely.',
      resolvedSkills: [],
      harness: 'claude-code',
      allowedNativeTools: ['Read', 'AskUserQuestion'],
      volatileSections: ['Volatile tail'],
      generationCache: cache,
    });
    assert.equal(first.cacheHit, false);
    assert.equal(second.cacheHit, true);
    assert.equal(second.staticPrefixSha256, first.staticPrefixSha256);
    assert.ok(first.staticPrefix.includes('<harness_execution_guidance harness="claude-code">'));

    assert.throws(
      () =>
        assertValidReplaceTemplate(
          `<harness_execution_guidance harness="claude-code">a</harness_execution_guidance>\n<harness_execution_guidance harness="claude-code">b</harness_execution_guidance>\n${PROMPT_CACHE_BOUNDARY}`,
          'dup-guidance',
        ),
      /duplicate contract or binding markers/i,
    );
  });
});
