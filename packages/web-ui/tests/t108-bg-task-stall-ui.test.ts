/**
 * Purpose: Unit & SSR rendering tests for Track T108 Pillar 2 background-task stall/prompt warning UI and CSS token hygiene.
 * Context: Tests BgTaskStallBadge, BackgroundTasksSection stall surface, CSS zero backdrop-filter blur, and file line/D7 budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t108-bg-task-stall-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ActiveBgTaskDiagnostic } from '../src/api/agySubagentClient.ts';
import type { BackgroundTasksSummary } from '../src/features/workspace-hub/backgroundTasksModel.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

describe('T108 Pillar 2: BgTaskStallBadge & BackgroundTasksSection stall UI', () => {
  it('renders stall warning pill, interactive prompt pill, collapsible log tail, and force-stop button', async () => {
    ensureTsxHooks();
    const { BgTaskStallBadge } = await import('../src/features/workspace-hub/BgTaskStallBadge.tsx');

    const stalledTask: ActiveBgTaskDiagnostic = {
      taskId: 'task-stall-1',
      kind: 'task',
      silentMs: 240_000,
      likelyStalled: true,
      likelyInteractivePrompt: false,
      tailLines: ['running suite...', 'waiting for lock'],
    };
    const stalledHtml = renderToStaticMarkup(
      React.createElement(BgTaskStallBadge, { tasks: [stalledTask], defaultExpanded: true, onForceStop: () => undefined }),
    );
    assert.match(stalledHtml, /疑似静默卡住 · 4m/);
    assert.match(stalledHtml, /强制停止/);
    assert.match(stalledHtml, /running suite\.\.\./);
    assert.match(stalledHtml, /waiting for lock/);

    const promptTask: ActiveBgTaskDiagnostic = {
      taskId: 'task-prompt-1',
      kind: 'task',
      silentMs: 20_000,
      likelyStalled: false,
      likelyInteractivePrompt: true,
      tailLines: ['Overwrite existing config? (y/n)'],
    };
    const promptHtml = renderToStaticMarkup(
      React.createElement(BgTaskStallBadge, { tasks: [promptTask], defaultExpanded: true, onForceStop: () => undefined }),
    );
    assert.match(promptHtml, /等待交互输入/);
    assert.match(promptHtml, /强制停止/);
    assert.match(promptHtml, /Overwrite existing config\? \(y\/n\)/);

    const healthyHtml = renderToStaticMarkup(
      React.createElement(BgTaskStallBadge, {
        tasks: [{ taskId: 'ok-1', kind: 'service', likelyStalled: false, likelyInteractivePrompt: false, tailLines: [] }],
      }),
    );
    assert.equal(healthyHtml, '');
  });

  it('renders stall warning and force-stop escape hatch inside BackgroundTasksSection', async () => {
    ensureTsxHooks();
    const { BackgroundTasksSection } = await import('../src/features/workspace-hub/BackgroundTasksSection.tsx');
    const summary: BackgroundTasksSummary = {
      totalCount: 1,
      runningCount: 1,
      running: [
        {
          id: 'tc-stalled-sub',
          kind: 'subagent',
          title: 'Run integration suite',
          status: 'running',
          depth: 1,
          source: 'live',
          activeBgTasks: [
            {
              taskId: 'bg-99',
              kind: 'task',
              silentMs: 180_000,
              likelyStalled: true,
              likelyInteractivePrompt: true,
              tailLines: ['Continue? [y/N]'],
            },
          ],
        },
      ],
      finished: [],
    };
    const html = renderToStaticMarkup(
      React.createElement(BackgroundTasksSection, {
        summary,
        searchQuery: '',
        openSubagentPanes: [],
        conversationId: 'conv-1',
      }),
    );
    assert.match(html, /等待交互输入/);
    assert.match(html, /疑似静默卡住 · 3m/);
    assert.match(html, /强制停止/);
  });

  it('enforces 0 backdrop-filter blur, tokens.css variable usage, line budgets, and D7 cleanliness', () => {
    const tasksCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/workspace-hub/workspaceHubTasks.css'), 'utf8');
    const colsCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/subagent-columns/subagentColumns.css'), 'utf8');
    assert.equal(/backdrop-filter\s*:\s*blur/i.test(tasksCss), false);
    assert.equal(/backdrop-filter\s*:\s*blur/i.test(colsCss), false);
    assert.match(tasksCss, /var\(--status-warn-soft\)/);
    assert.match(tasksCss, /var\(--status-danger\)/);

    const budgetChecks = [
      ['features/workspace-hub/BgTaskStallBadge.tsx', 120],
      ['features/workspace-hub/BackgroundTasksSection.tsx', 500],
      ['features/workspace-hub/backgroundTasksModel.ts', 500],
      ['features/subagent-columns/SubagentColumnPane.tsx', 500],
      ['features/subagent-columns/ManagedHarnessColumnView.tsx', 500],
    ] as const;
    for (const [rel, maxLines] of budgetChecks) {
      const content = fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8');
      const lines = content.split('\n').length;
      assert.ok(lines <= maxLines, `${rel} (${lines}L) exceeds ${maxLines}L budget`);
      assert.equal(/\/Users\//.test(content), false, `${rel} must remain D7 clean`);
    }
  });
});
