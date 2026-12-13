/**
 * Purpose: Cross-wave Round 3 frontend soak regression suite covering T142, T145, T150, and repo-wide WKWebView CSS invariants.
 * Context: Wave 11 (A-99 / T148) end-to-end convergence gate before final verify and build:ui.
 * Exports/Usage: Executed via node --test packages/web-ui/tests/t148-round3-claude-desktop-ui-soak.test.ts.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSessionDeepLinks } from '../src/features/chat/sessionDeepLinkChips.ts';
import { resolvePrimaryLiveActionZh } from '../src/features/chat/liveActionTitle.ts';
import { resolveLiveTurnRotationPlan } from '../src/features/chat/liveTurnProcessStore.ts';
import { shouldArmBackgroundTasksShortcut } from '../src/features/chat/liveRunningTasksModel.ts';
import {
  foldWorktreePath,
  resolveProjectRootForConversation,
} from '../src/features/projects/worktreePathFolding.ts';
import {
  formatSymbolIcon,
  parseProjectIcon,
} from '../src/features/projects/projectIconModel.ts';
import type { ActivePartnerTurn, NormalizedToolCall } from '../src/types/index.ts';

const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

function collectCssFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCssFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

describe('T148 Round 3 Cross-Wave Frontend Convergence Soak', () => {
  it('T142 (B1 + 1.1): suppresses read_file conv_abc chips, keeps dispatch chips, and rotates collapsed live actions', () => {
    const readFileChips = extractSessionDeepLinks({
      name: 'read_file',
      arguments: { path: 'tests/t122.test.ts' },
      output: 'const id = "conv_abc"; // /chat/conv_fake_fixture',
    });
    assert.deepEqual(readFileChips, []);

    const dispatchChips = extractSessionDeepLinks({
      name: 'mbot_dispatch_conversation',
      output: JSON.stringify({ conversationId: 'conv_real_target_42', title: 'QA Group' }),
    });
    assert.equal(dispatchChips.length, 1);
    assert.equal(dispatchChips[0]?.conversationId, 'conv_real_target_42');

    const call: NormalizedToolCall = {
      toolCallId: 'tc-1',
      kind: 'native',
      toolName: 'run_command',
      canonicalName: 'run_command',
      status: 'running',
      arguments: { CommandLine: 'npm run verify' },
    };
    const activeAction = resolvePrimaryLiveActionZh([call]);
    assert.match(activeAction ?? '', /正在运行/);

    const turn: ActivePartnerTurn = {
      turnId: 'turn-1',
      daemonSessionId: 'ds-1',
      conversationId: 'conv_soak_1',
      threadId: null,
      partnerId: 'lead-orchestrator',
      status: 'running',
      textBuffer: '',
      thinkingBuffer: '',
      toolCalls: { 'tc-1': call },
      toolCallOrder: ['tc-1'],
      startedAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:01.000Z',
    };

    const collapsedPlan = resolveLiveTurnRotationPlan(turn, false, 'Lead');
    assert.equal(collapsedPlan.isLive, true);
    assert.equal(collapsedPlan.frames.length >= 2, true);

    const expandedPlan = resolveLiveTurnRotationPlan(turn, true, 'Lead');
    assert.equal(expandedPlan.isLive, false);
    assert.equal(expandedPlan.frames.length, 1);
  });

  it('T145 (1.2 + 1.3): guards Alt+B/Cmd+Shift+B shortcut arming and wires dual-rounded /btw cards', () => {
    assert.equal(
      shouldArmBackgroundTasksShortcut({ taskCount: 0, activeTarget: { tagName: 'DIV' } }),
      false,
    );
    assert.equal(
      shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'TEXTAREA' } }),
      false,
    );
    assert.equal(
      shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'DIV' } }),
      true,
    );

    const appSrc = fs.readFileSync(path.join(SRC_ROOT, 'App.tsx'), 'utf8');
    const hubCss = fs.readFileSync(path.join(SRC_ROOT, 'features/workspace-hub/workspaceHub.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(SRC_ROOT, 'styles/tokens.css'), 'utf8');
    assert.match(appSrc, /data-split-cards/);
    assert.match(hubCss, /data-split-cards=['"]active['"]/);
    assert.match(tokensCss, /--motion-snap:\s*120ms/);
    assert.match(tokensCss, /--motion-sheet:\s*300ms/);
  });

  it('T150: folds worktree conversations under base project root and parses 4-in-1 project icons deterministically', () => {
    const folded = foldWorktreePath('/workspace/.mbot-worktrees/mbot-core/feat-projects');
    assert.equal(folded?.baseRepoPath, '/workspace/mbot-core');
    assert.equal(
      resolveProjectRootForConversation({
        cwd: '/workspace/other-path',
        meta: { projectDir: '/workspace/mbot-core' },
      }).projectRootPath,
      '/workspace/mbot-core',
    );

    const symbolSpec = formatSymbolIcon('Code2', 'indigo');
    const parsedSymbol = parseProjectIcon(symbolSpec, 'MBot');
    assert.equal(parsedSymbol.kind, 'symbol');

    const fallback = parseProjectIcon(null, 'MBot Core');
    assert.equal(fallback.kind, 'text');
    assert.equal(fallback.text.length >= 1, true);
  });

  it('T90-Perf WKWebView Guard: enforces ZERO backdrop-filter and ZERO -webkit-overflow-scrolling across all web-ui CSS', () => {
    const cssFiles = collectCssFiles(SRC_ROOT);
    assert.equal(cssFiles.length > 10, true);
    for (const file of cssFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC_ROOT, file);
      assert.doesNotMatch(content, /backdrop-filter\s*:/i, `Found forbidden backdrop-filter in ${rel}`);
      assert.doesNotMatch(content, /-webkit-overflow-scrolling\s*:/i, `Found forbidden -webkit-overflow-scrolling in ${rel}`);
    }
  });
});
