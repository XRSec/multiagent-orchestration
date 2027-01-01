/**
 * Purpose: Unit & SSR regression tests for Antigravity-style step checklist cards, semantic command tags, and live/settled Working status folding.
 * Context: Verifies AGY update_steps/update_focus/toolSummary + Claude Code TodoWrite/Bash.description across live turns and SettledExecutionSummary.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/antigravity-checklist-and-command-tags.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { resolveLiveActionTitle, resolvePrimaryLiveActionZh } from '../src/features/chat/liveActionTitle.ts';
import { resolveLiveTurnRotationPlan } from '../src/features/chat/liveTurnProcessStore.ts';
import {
  extractLatestFocusText,
  extractLatestStepChecklist,
  extractToolSemanticSummary,
  resolveLiveWorkingStatusText,
} from '../src/features/chat/stepChecklistModel.ts';
import { describeStepCall } from '../src/features/chat/trajectoryModel.ts';
import type { ActivePartnerTurn, ChatMessageRecord, NormalizedToolCall } from '../src/types/index.ts';

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

function makeCall(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  status: NormalizedToolCall['status'] = 'completed',
  extra: Partial<NormalizedToolCall> = {},
): NormalizedToolCall {
  return { toolCallId: id, canonicalName: toolName, kind: 'native', toolName, arguments: args, status, ...extra };
}

describe('stepChecklistModel & semantic summary extractors', () => {
  it('extracts latest checklist from AGY update_steps and Claude Code TodoWrite', () => {
    const agyCalls: NormalizedToolCall[] = [
      makeCall('u1', 'update_steps', {
        steps: [
          { title: 'Inspect contracts', status: 'in_progress' },
          { title: 'Build UI', status: 'pending' },
        ],
      }),
      makeCall('u2', 'update_steps', {
        steps: [
          { title: 'Inspect contracts', status: 'done' },
          { title: 'Build UI', status: 'in_progress' },
        ],
      }),
    ];
    assert.deepEqual(extractLatestStepChecklist(agyCalls), [
      { title: 'Inspect contracts', status: 'done' },
      { title: 'Build UI', status: 'in_progress' },
    ]);

    const ccCalls: NormalizedToolCall[] = [
      makeCall('t1', 'TodoWrite', {
        todos: [
          { content: 'Verify typecheck', status: 'completed' },
          { content: 'Ship checklist card', status: 'in_progress' },
          { content: 'Old task', status: 'cancelled' },
        ],
      }),
    ];
    assert.deepEqual(extractLatestStepChecklist(ccCalls), [
      { title: 'Verify typecheck', status: 'done' },
      { title: 'Ship checklist card', status: 'in_progress' },
      { title: 'Old task', status: 'skipped' },
    ]);
  });

  it('extracts latest update_focus and semantic command summaries for AGY and Claude Code', () => {
    const focusCall = makeCall('f1', 'update_focus', { focus: 'Verifying web-ui builds and audits' });
    assert.equal(extractLatestFocusText([focusCall]), 'Verifying web-ui builds and audits');

    const agyCmd = makeCall(
      'c1',
      'run_command',
      { CommandLine: 'npm run verify', toolSummary: 'Run workspace verification' },
      'running',
      { summary: 'Run workspace verification' },
    );
    const ccCmd = makeCall('c2', 'Bash', { command: 'pnpm test', description: 'Run unit test suite' }, 'completed');

    assert.equal(extractToolSemanticSummary(agyCmd), 'Run workspace verification');
    assert.equal(extractToolSemanticSummary(ccCmd), 'Run unit test suite');
    assert.equal(describeStepCall(agyCmd).semanticSummary, 'Run workspace verification');
    assert.equal(describeStepCall(ccCmd).semanticSummary, 'Run unit test suite');
    assert.equal(resolveLiveActionTitle([agyCmd]), 'Running Run workspace verification…');
    assert.equal(resolvePrimaryLiveActionZh([agyCmd]), '正在运行 Run workspace verification…');
  });

  it('surfaces update_focus in top LiveTurnProcessBar rotation plan during inter-tool gaps', () => {
    const f1 = makeCall('f1', 'update_focus', { focus: 'Inspecting trajectory layout' }, 'completed');
    const c1 = makeCall('c1', 'read_file', { Path: 'src/App.tsx' }, 'completed');
    const turn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-focus-1',
      partnerId: 'lead',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:05Z',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: { f1, c1 },
      toolCallOrder: ['f1', 'c1'],
    };
    const plan = resolveLiveTurnRotationPlan(turn, false, 'Lead');
    assert.equal(plan.frames[0], 'Inspecting trajectory layout');
    assert.equal(plan.frames[1], '执行中 · 读了 1 个文件');
  });
});

describe('Antigravity live command tags, checklist card, Working indicator, and settled folding', () => {
  it('renders live command tags, rounded checklist card, and Working shimmer in running footer, then folds into SettledExecutionSummary', async () => {
    ensureTsxHooks();
    const [{ ChatVirtualRowView }, { SettledExecutionSummary }] = await Promise.all([
      import('../src/features/chat/ChatVirtualRowView.tsx'),
      import('../src/features/chat/SettledExecutionSummary.tsx'),
    ]);

    const cFocus = makeCall('f1', 'update_focus', { focus: 'Verifying typecheck and UI build' }, 'completed');
    const cCmd = makeCall(
      'cmd1',
      'run_command',
      { CommandLine: 'npm run build:ui', toolSummary: 'Build web-ui production bundle' },
      'completed',
      { summary: 'Build web-ui production bundle', output: 'built in 1.2s' },
    );
    const cSteps = makeCall('s1', 'update_steps', {
      steps: [
        { title: 'Preserve toolSummary', status: 'done' },
        { title: 'Render checklist card', status: 'in_progress' },
      ],
    });

    const runningTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-ag-1',
      partnerId: 'lead-orchestrator',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:08Z',
      thinkingBuffer: '',
      textBuffer: '正在校验构建。',
      toolCalls: { f1: cFocus, cmd1: cCmd, s1: cSteps },
      toolCallOrder: ['f1', 'cmd1', 's1'],
    };

    const liveFooterHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-ag', turn: runningTurn, estimateHeight: 40 },
      conversationId: 'conv-1',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'lead-orchestrator': 'lead-orchestrator' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.equal(liveFooterHtml.includes('data-testid="live-command-tags-strip"'), false, 'Completed commands stay collapsed inside execution process');
    assert.equal(liveFooterHtml.includes('data-testid="semantic-command-tag"'), false, 'No settled Ran tags leak outside collapsed process');
    assert.match(liveFooterHtml, /data-testid="step-checklist-card"/, 'Step checklist stays visibly inline during active turns (Image 1 AGY parity)');
    assert.match(liveFooterHtml, /Preserve toolSummary/);
    assert.match(liveFooterHtml, /Render checklist card/);
    assert.match(liveFooterHtml, /data-testid="live-turn-working-indicator"/);
    assert.match(liveFooterHtml, /mbot-live-working--focus/);
    assert.match(liveFooterHtml, /Verifying typecheck and UI build/);

    // Pure-plan phase (focus + steps only) omits empty Level 2 fold when mixed with zero non-plan tools
    const { PhaseStepsFoldList } = await import('../src/features/chat/trajectoryFold.tsx');
    const livePhaseDetails = [cFocus, cCmd, cSteps].map(describeStepCall);
    const livePhaseHtml = renderToStaticMarkup(createElement(PhaseStepsFoldList, {
      details: livePhaseDetails,
    }));
    assert.equal(livePhaseHtml.includes('data-testid="step-checklist-card"'), false, 'ActionGroupFold does not duplicate turn-level inline checklist');
    assert.match(livePhaseHtml, /Verifying typecheck and UI build/);

    const settledMsg: ChatMessageRecord = {
      rowId: 10,
      id: 'msg-ag-settled',
      streamSeq: 10,
      conversationId: 'conv-1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead-orchestrator',
      content: '全部完成。',
      mentions: [],
      createdAt: '2026-12-22T12:01:00Z',
      meta: { processSummary: { filesRead: 2, commandsRun: 1, failedTools: 0, toolCount: 3, durationMs: 60000 } },
    };

    const collapsedSettledHtml = renderToStaticMarkup(createElement(SettledExecutionSummary, {
      message: settledMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'lead-orchestrator',
      trajectory: { thinking: '', toolCalls: [cFocus, cCmd, cSteps], durationMs: 60000 },
      trajectoryRef: null,
      processSegments: [],
      toolCallsById: { f1: cFocus, cmd1: cCmd, s1: cSteps },
      defaultExpanded: false,
    }));
    assert.match(collapsedSettledHtml, /执行过程/);
    assert.match(collapsedSettledHtml, /data-testid="settled-step-progress"/);
    assert.match(collapsedSettledHtml, /1\/2 步/);
    assert.equal(collapsedSettledHtml.includes('data-testid="step-checklist-card"'), false);
    assert.equal(collapsedSettledHtml.includes('data-testid="semantic-command-tag"'), false);
    assert.equal(collapsedSettledHtml.includes('data-testid="live-turn-working-indicator"'), false);

    const trajectoryCss = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/features/chat/trajectory.css'),
      'utf8',
    );
    const gutterRule = trajectoryCss.match(/\.mbot-gutter-tree\s*\{([^}]*)\}/m);
    assert.ok(gutterRule);
    assert.doesNotMatch(gutterRule[1], /max-height|overflow-y/i, 'Expanded gutter-tree must flow naturally without inner height cap');

    // Level 1 expanded (Level 2 default-collapsed): shows checklist + Level 2 action-group fold trigger, hides Level 3 rows
    const expandedLevel1Html = renderToStaticMarkup(createElement(SettledExecutionSummary, {
      message: settledMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'lead-orchestrator',
      trajectory: { thinking: '', toolCalls: [cFocus, cCmd, cSteps], durationMs: 60000 },
      trajectoryRef: null,
      processSegments: [],
      toolCallsById: { f1: cFocus, cmd1: cCmd, s1: cSteps },
      defaultExpanded: true,
    }));
    assert.match(expandedLevel1Html, /data-testid="step-checklist-card"/);
    assert.match(expandedLevel1Html, /Preserve toolSummary/);
    assert.match(expandedLevel1Html, /data-testid="action-group-fold-trigger"/);
    assert.match(expandedLevel1Html, /运行 1 条命令/);
    assert.equal(expandedLevel1Html.includes('data-testid="action-group-fold-body"'), false, 'Level 2 stays collapsed until clicked');
    assert.equal(expandedLevel1Html.includes('data-testid="semantic-command-tag"'), false, 'Level 3 command rows stay inside Level 2');
    assert.equal(expandedLevel1Html.includes('data-testid="live-turn-working-indicator"'), false);

    // Level 2 expanded: reveals Level 3 semantic command tag rows inside action-group-fold-body
    const expandedLevel2Html = renderToStaticMarkup(createElement(SettledExecutionSummary, {
      message: settledMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'lead-orchestrator',
      trajectory: { thinking: '', toolCalls: [cFocus, cCmd, cSteps], durationMs: 60000 },
      trajectoryRef: null,
      processSegments: [],
      toolCallsById: { f1: cFocus, cmd1: cCmd, s1: cSteps },
      defaultExpanded: true,
      defaultExpandActionGroups: true,
    }));
    assert.match(expandedLevel2Html, /data-testid="action-group-fold-body"/);
    assert.match(expandedLevel2Html, /data-testid="semantic-command-tag"/);
    assert.match(expandedLevel2Html, /已运行 Build web-ui production bundle/);
    assert.equal(expandedLevel2Html.includes('data-testid="live-turn-working-indicator"'), false);
  });

  it('renders running shell commands as inline Antigravity Background Tasks card inside the execution process', async () => {
    ensureTsxHooks();
    const [{ collectLiveRunningTasks }, { ChatVirtualRowView }] = await Promise.all([
      import('../src/features/chat/liveRunningTasksModel.ts'),
      import('../src/features/chat/ChatVirtualRowView.tsx'),
    ]);
    const runningCmd = makeCall(
      'cmd-bg-1',
      'run_command',
      { CommandLine: 'npm run verify', toolSummary: 'Verify web-ui typecheck, tests, audits, and build' },
      'running',
      { summary: 'Verify web-ui typecheck, tests, audits, and build' },
    );
    const activeTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-bg',
      turnId: 'turn-bg-1',
      partnerId: 'lead',
      conversationId: 'conv-bg',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T12:10:00Z',
      updatedAt: '2026-12-22T12:10:05Z',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: { 'cmd-bg-1': runningCmd },
      toolCallOrder: ['cmd-bg-1'],
    };
    const items = collectLiveRunningTasks({
      conversationId: 'conv-bg',
      threadId: null,
      activeTurns: { 'turn-bg-1': activeTurn },
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Verify web-ui typecheck, tests, audits, and build');

    const footerHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-bg', turn: activeTurn, estimateHeight: 40 },
      conversationId: 'conv-bg',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { lead: 'Lead' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.equal(footerHtml.includes('data-testid="live-bg-shell-card"'), false, 'Running background shell card stays folded until Level 2 expands');
    assert.equal(
      footerHtml.includes('data-testid="live-turn-working-indicator"'),
      false,
      'Must suppress duplicate bottom working indicator when active tool already shows in Level 2 header',
    );

    // Collapsed Level 2 shows dynamic live running label; expanded Level 2 reveals single flat command card without nested Background Tasks wrapper
    const { InterleavedTurnSegments } = await import('../src/features/chat/InterleavedTurnSegments.tsx');
    const bgSeg = { kind: 'tools' as const, callIds: ['cmd-bg-1'], startedAt: '2026-12-22T12:10:01Z', updatedAt: '2026-12-22T12:10:05Z' };
    const collapsedLiveSeg = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments: [bgSeg],
      toolCallsById: { 'cmd-bg-1': runningCmd },
      isRunning: true,
      flatTools: true,
    }));
    assert.match(collapsedLiveSeg, /data-testid="action-group-fold-trigger"/);
    assert.match(collapsedLiveSeg, /data-active-group="true"/);
    assert.match(collapsedLiveSeg, /正在运行 Verify web-ui/);
    assert.equal(collapsedLiveSeg.includes('data-testid="live-bg-shell-card"'), false);

    const expandedLiveSeg = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments: [bgSeg],
      toolCallsById: { 'cmd-bg-1': runningCmd },
      isRunning: true,
      flatTools: true,
      defaultExpandActionGroups: true,
    }));
    assert.equal(expandedLiveSeg.includes('data-testid="live-bg-shell-card"'), false, 'Running command expands directly without redundant Background Tasks wrapper');
    assert.equal(expandedLiveSeg.includes('data-testid="semantic-command-tag"'), false, 'Single bare command avoids duplicate nested trigger button');
    assert.match(expandedLiveSeg, /data-testid="flat-command-card"/);
    assert.match(expandedLiveSeg, /npm run verify/);

    // Settled single command uses semantic description instead of "运行 1 条命令 <raw cmd>"; multi-command omits raw shell noise
    const settledCmdWithSummary = { ...runningCmd, status: 'completed' as const };
    const settledSingleHtml = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments: [{ kind: 'tools', callIds: ['cmd-bg-1'], startedAt: '2026-12-22T12:10:01Z', updatedAt: '2026-12-22T12:10:05Z' }],
      toolCallsById: { 'cmd-bg-1': settledCmdWithSummary },
      isRunning: false,
      flatTools: true,
    }));
    assert.match(settledSingleHtml, /已运行 Verify web-ui typecheck, tests, audits, and build/);
    assert.equal(settledSingleHtml.includes('运行 1 条命令'), false);

    const rawCmdA = makeCall('cmd-raw-a', 'run_command', { CommandLine: 'mkdir -p data/v99_bear_bottom_sniper_gpu_readiness' }, 'completed');
    const rawCmdB = makeCall('cmd-raw-b', 'run_command', { CommandLine: 'ls -la data/v99_bear_bottom_sniper_gpu_readiness' }, 'completed');
    const settledRawMultiHtml = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments: [{ kind: 'tools', callIds: ['cmd-raw-a', 'cmd-raw-b'], startedAt: '2026-12-22T12:10:01Z', updatedAt: '2026-12-22T12:10:05Z' }],
      toolCallsById: { 'cmd-raw-a': rawCmdA, 'cmd-raw-b': rawCmdB },
      isRunning: false,
      flatTools: true,
    }));
    assert.match(settledRawMultiHtml, /运行命令/);
    assert.equal(settledRawMultiHtml.includes('mkdir -p data/v99'), false, 'Level 2 header must not leak raw CommandLine snippets');
  });

  it('tokenizes pasted/selected blockquote snippets into inline Antigravity quote chips with lossless round-trip', async () => {
    const { plainOffsetToPmPos, plainTextToTipTapDoc, pmPosToPlainOffset, tipTapDocToPlainText } = await import(
      '../src/features/composer/composerTokenCodec.ts'
    );
    const { appendQuotedSnippetToDraft } = await import('../src/features/chat/selectionQuoteModel.ts');
    const emptyCtx = { skills: [], mentionCandidates: [] };

    const draft1 = `${appendQuotedSnippetToDraft('', '要不要我现在按这 3 步直接给 MBot 做一次丝滑滚动优化？')}可以，顺便学习下`;
    const doc1 = plainTextToTipTapDoc(draft1, emptyCtx, { activeCursorOffset: draft1.length });
    assert.equal(doc1.content.length, 1, 'Quote chip and inline reply should share a single inline paragraph');
    const nodes = doc1.content[0]?.content ?? [];
    assert.equal(nodes[0]?.type, 'composerChip');
    assert.equal((nodes[0]?.attrs as { kind?: string; label?: string })?.kind, 'quote');
    assert.equal((nodes[0]?.attrs as { label?: string })?.label, '要不要我现在按这 3 步直接给 MBot 做一次丝滑滚动优化？');
    assert.equal(nodes[1]?.type, 'text');
    assert.equal(nodes[1]?.text, '可以，顺便学习下');
    assert.equal(tipTapDocToPlainText(doc1), draft1);
    assert.equal(pmPosToPlainOffset(doc1, plainOffsetToPmPos(doc1, draft1.length)), draft1.length);

    // Back-to-back quotes stay lossless
    const twoQuotes = '> Quote A\n\n> Quote B\n\nreply';
    const doc2 = plainTextToTipTapDoc(twoQuotes, emptyCtx);
    assert.equal(tipTapDocToPlainText(doc2), twoQuotes);
    const qChips = (doc2.content[0]?.content ?? []).filter((n) => n.type === 'composerChip');
    assert.equal(qChips.length, 2);
  });

  it('resolves live working status from active tool description/focus instead of bare Working and unifies subagent collapsible process', async () => {
    ensureTsxHooks();
    const { SubagentStepsCollapsible } = await import('../src/features/subagent-columns/SubagentConversationPrimitives.tsx');

    const runningCmd = makeCall(
      'sub-c1',
      'run_command',
      { CommandLine: 'pytest -q', toolSummary: 'Run backtest unit tests' },
      'running',
      { summary: 'Run backtest unit tests' },
    );
    const completedRead = makeCall('sub-r1', 'read_file', { Path: '/repo/base_data.py' }, 'completed');
    const focusCall = makeCall('sub-f1', 'update_focus', { focus: 'Auditing gate testnet parity' }, 'completed');

    assert.equal(resolveLiveWorkingStatusText([completedRead, runningCmd]), '正在运行 Run backtest unit tests…');
    assert.equal(resolveLiveWorkingStatusText([completedRead, focusCall]), 'Auditing gate testnet parity');
    assert.equal(resolveLiveWorkingStatusText([completedRead]), '思考中…');
    assert.equal(resolveLiveWorkingStatusText([], true), '思考中');
    assert.equal(resolveLiveWorkingStatusText([], false), null);

    const completedCmd = makeCall('sub-c0', 'run_command', { CommandLine: 'ls -la' }, 'completed');
    const subStepsCall = makeCall('sub-s1', 'update_steps', {
      steps: [
        { title: 'Read config', status: 'done' },
        { title: 'Run backtests', status: 'in_progress' },
      ],
    });
    const runningHtml = renderToStaticMarkup(createElement(SubagentStepsCollapsible, {
      calls: [completedRead, completedCmd, subStepsCall, runningCmd],
      isRunning: true,
      hasThinking: true,
      thinkingNode: createElement('div', { 'data-testid': 'nested-thought' }, 'Thought trace'),
      children: createElement('div', { 'data-testid': 'nested-tools' }, 'Tool rows'),
    }));
    // While running with an active tool: NO Level 1 toggle pill, NO dangling shell card, inline StepChecklistCard visible, and NO duplicate bottom working line
    assert.match(runningHtml, /data-testid="subagent-steps-live"/);
    assert.equal(runningHtml.includes('mbot-settled-summary__toggle'), false, 'Must not wrap running subagent in premature Level 1 pill');
    assert.equal(runningHtml.includes('data-testid="live-bg-shell-card"'), false, 'Background shell stays folded inside Level 2');
    assert.match(runningHtml, /data-testid="step-checklist-card"/, 'Live subagent keeps StepChecklistCard inline above bottom focus/status');
    assert.match(runningHtml, /Run backtests/);
    assert.match(runningHtml, /data-testid="nested-thought"/);
    assert.match(runningHtml, /data-testid="nested-tools"/);
    assert.equal(
      runningHtml.includes('data-testid="live-turn-working-indicator"'),
      false,
      'Must suppress bottom working line when subagent Level 2 already shows the active tool',
    );

    const waitingSubagentHtml = renderToStaticMarkup(createElement(SubagentStepsCollapsible, {
      calls: [completedRead, completedCmd],
      isRunning: true,
      hasThinking: true,
      children: createElement('div', { 'data-testid': 'nested-tools' }, 'Tool rows'),
    }));
    assert.match(waitingSubagentHtml, /data-testid="live-turn-working-indicator"/);
    assert.match(waitingSubagentHtml, /思考中…/);

    const settledCollapsedHtml = renderToStaticMarkup(createElement(SubagentStepsCollapsible, {
      calls: [completedRead, { ...runningCmd, status: 'completed' }],
      isRunning: false,
      hasThinking: true,
      durationMs: 229_000,
      thinkingNode: createElement('div', { 'data-testid': 'nested-thought' }, 'Thought trace'),
      children: createElement('div', { 'data-testid': 'nested-tools' }, 'Tool rows'),
    }));
    assert.match(settledCollapsedHtml, /执行过程/);
    assert.match(settledCollapsedHtml, /3m 49s/);
    assert.equal(settledCollapsedHtml.includes('data-testid="live-turn-working-indicator"'), false);
    assert.equal(settledCollapsedHtml.includes('data-testid="nested-thought"'), false);

    const { ActionGroupFold, formatActionGroupLabel, splitDetailPhases } = await import('../src/features/chat/ActionGroupFold.tsx');
    const details = [completedRead, { ...runningCmd, status: 'completed' as const }].map(describeStepCall);
    assert.equal(formatActionGroupLabel(details), '已探索文件、运行了命令');
    const phaseDetails = [completedRead, focusCall, { ...runningCmd, status: 'completed' as const }].map(describeStepCall);
    const phases = splitDetailPhases(phaseDetails);
    assert.equal(phases.length, 2);
    assert.equal(phases[1].title, 'Auditing gate testnet parity');
    assert.equal(formatActionGroupLabel(phases[1].details, phases[1].title), 'Auditing gate testnet parity');

    const nestedTools = createElement('div', { 'data-testid': 'nested-tools' }, 'Tool rows');
    const settledExpandedL1Html = renderToStaticMarkup(createElement(SubagentStepsCollapsible, {
      calls: [completedRead, { ...runningCmd, status: 'completed' }],
      isRunning: false,
      hasThinking: true,
      defaultExpanded: true,
      thinkingNode: createElement('div', { 'data-testid': 'nested-thought' }, 'Thought trace'),
      children: createElement(ActionGroupFold, { details, children: nestedTools }),
    }));
    assert.match(settledExpandedL1Html, /data-testid="settled-summary-expanded-body"/);
    assert.match(settledExpandedL1Html, /data-testid="nested-thought"/);
    assert.match(settledExpandedL1Html, /data-testid="action-group-fold-trigger"/);
    assert.match(settledExpandedL1Html, /已探索文件、运行了命令/);
    assert.equal(settledExpandedL1Html.includes('data-testid="nested-tools"'), false, 'Level 3 tools stay inside Level 2 ActionGroupFold');

    const settledExpandedL2Html = renderToStaticMarkup(createElement(SubagentStepsCollapsible, {
      calls: [completedRead, { ...runningCmd, status: 'completed' }],
      isRunning: false,
      hasThinking: true,
      defaultExpanded: true,
      thinkingNode: createElement('div', { 'data-testid': 'nested-thought' }, 'Thought trace'),
      children: createElement(ActionGroupFold, { details, defaultExpanded: true, children: nestedTools }),
    }));
    assert.match(settledExpandedL2Html, /data-testid="action-group-fold-body"/);
    assert.match(settledExpandedL2Html, /data-testid="nested-tools"/);
  });

  it('relays live Level 2 -> text -> Level 2 with dynamic active title and folds managed harness segments on completion', async () => {
    ensureTsxHooks();
    const [{ InterleavedTurnSegments }, { ManagedRunBody }] = await Promise.all([
      import('../src/features/chat/InterleavedTurnSegments.tsx'),
      import('../src/features/subagent-columns/ManagedHarnessColumnView.tsx'),
    ]);

    const cRead = makeCall('r1', 'read_file', { Path: '/repo/src/index.ts' }, 'completed');
    const cCmdRunning = makeCall(
      'c2',
      'run_command',
      { CommandLine: 'npm test', toolSummary: 'Run regression suite' },
      'running',
      { summary: 'Run regression suite' },
    );
    const liveSegs = [
      { kind: 'tools' as const, callIds: ['r1'], startedAt: '2026-12-22T12:00:01Z', updatedAt: '2026-12-22T12:00:02Z' },
      { kind: 'text' as const, text: '先查完了入口文件，接下来跑单测。', startedAt: '2026-12-22T12:00:03Z', updatedAt: '2026-12-22T12:00:04Z' },
      { kind: 'tools' as const, callIds: ['c2'], startedAt: '2026-12-22T12:00:05Z', updatedAt: '2026-12-22T12:00:06Z' },
    ];
    const relayHtml = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments: liveSegs,
      toolCallsById: { r1: cRead, c2: cCmdRunning },
      isRunning: true,
      flatTools: true,
    }));
    const idxFirstGroup = relayHtml.indexOf('已探索文件');
    const idxMidText = relayHtml.indexOf('先查完了入口文件，接下来跑单测。');
    const idxSecondGroup = relayHtml.indexOf('正在运行 Run regression suite…');
    assert.ok(idxFirstGroup >= 0 && idxMidText > idxFirstGroup && idxSecondGroup > idxMidText, 'Second Level 2 group must relay below intermediate narration text');

    // ManagedHarnessColumnView: live interleaved relay vs settled Level 1 folding
    const liveRun = {
      runId: 'run-seg-live',
      parentConversationId: 'conv-seg',
      parentThreadId: null,
      parentPartnerId: 'lead-orchestrator',
      daemonSessionId: 'ds-seg',
      externalSessionId: 'ext-seg',
      harness: 'agy' as const,
      role: 'lead-code',
      title: 'Interleaved relay run',
      cwd: '/tmp/repo',
      requestedModel: null,
      resolvedModel: 'gemini-4-hydrogen',
      modelSource: 'workbench-default' as const,
      effortLevel: 'high' as const,
      permissionMode: 'bypass' as const,
      status: 'running' as const,
      brokerManaged: true as const,
      prompt: 'Fix relay',
      thinkingBuffer: '',
      textBuffer: '先查完了入口文件，接下来跑单测。',
      toolCalls: [cRead, cCmdRunning],
      segments: liveSegs,
      finalOutput: null,
      errorMessage: null,
      contextTokens: 0,
      startedAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:06Z',
      completedAt: null,
      durationMs: null,
    };
    const settledRun = {
      ...liveRun,
      runId: 'run-seg-settled',
      status: 'completed' as const,
      toolCalls: [cRead, { ...cCmdRunning, status: 'completed' as const }],
      segments: [
        ...liveSegs,
        { kind: 'text' as const, text: '全部修复并验证通过。', startedAt: '2026-12-22T12:00:10Z', updatedAt: '2026-12-22T12:00:11Z' },
      ],
      finalOutput: '全部修复并验证通过。',
      completedAt: '2026-12-22T12:00:12Z',
      durationMs: 12_000,
    };
    const liveManagedHtml = renderToStaticMarkup(createElement(ManagedRunBody, {
      run: liveRun,
      conversationId: 'conv-seg',
      elapsedMs: 6_000,
    }));
    assert.match(liveManagedHtml, /data-testid="subagent-steps-live"/);
    assert.equal(liveManagedHtml.includes('data-testid="subagent-steps-collapsible"'), false);
    assert.match(liveManagedHtml, /先查完了入口文件，接下来跑单测。/);
    assert.match(liveManagedHtml, /正在运行 Run regression suite…/);
    assert.equal(
      liveManagedHtml.includes('data-testid="live-turn-working-indicator"'),
      false,
      'Live managed subagent must not repeat running command text at bottom footer',
    );

    const settledManagedHtml = renderToStaticMarkup(createElement(ManagedRunBody, {
      run: settledRun,
      conversationId: 'conv-seg',
      elapsedMs: 12_000,
    }));
    assert.match(settledManagedHtml, /data-testid="subagent-steps-collapsible"/);
    assert.match(settledManagedHtml, /执行过程/);
    assert.match(settledManagedHtml, /全部修复并验证通过。/);
    assert.equal(settledManagedHtml.includes('先查完了入口文件，接下来跑单测。'), false, 'Intermediate progress text folds inside Level 1 once settled');

    // Trailing streaming thinking suppresses duplicate bottom live-turn-working-indicator
    const thinkingLiveRun = {
      ...liveRun,
      runId: 'run-seg-thinking',
      toolCalls: [cRead],
      segments: [
        { kind: 'tools' as const, callIds: ['r1'], startedAt: '2026-12-22T12:00:01Z', updatedAt: '2026-12-22T12:00:02Z' },
        { kind: 'text' as const, text: '先查完了入口文件。', startedAt: '2026-12-22T12:00:03Z', updatedAt: '2026-12-22T12:00:04Z' },
        { kind: 'thinking' as const, text: 'Restoring cached datasets...', startedAt: '2026-12-22T12:00:05Z', updatedAt: '2026-12-22T12:00:15Z' },
      ],
    };
    const thinkingManagedHtml = renderToStaticMarkup(createElement(ManagedRunBody, {
      run: thinkingLiveRun,
      conversationId: 'conv-seg',
      elapsedMs: 15_000,
    }));
    assert.match(thinkingManagedHtml, /Thinking\.\.\./);
    assert.equal(
      thinkingManagedHtml.includes('data-testid="live-turn-working-indicator"'),
      false,
      'Must not render duplicate live-turn-working-indicator below active trailing ThinkingFold',
    );
  });

  it('suppresses duplicate PartnerTurnFooter working indicator when trailing ThinkingFold is streaming', async () => {
    ensureTsxHooks();
    const { ChatVirtualRowView } = await import('../src/features/chat/ChatVirtualRowView.tsx');
    const completedCmd = makeCall('c1', 'run_command', { CommandLine: 'ls -la' }, 'completed');

    const trailingThinkingTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-dup-1',
      turnId: 'turn-dup-1',
      partnerId: 'quant-analyst',
      conversationId: 'conv-dup',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:28Z',
      thinkingBuffer: 'Target node confirmed active.',
      textBuffer: '',
      toolCalls: { c1: completedCmd },
      toolCallOrder: ['c1'],
      segments: [
        { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T12:00:00Z', updatedAt: '2026-12-22T12:00:02Z' },
        { kind: 'text', text: '热备 A100 已被 Colab 自动回收。', startedAt: '2026-12-22T12:00:03Z', updatedAt: '2026-12-22T12:00:04Z' },
        { kind: 'thinking', text: 'Target node confirmed active.', startedAt: '2026-12-22T12:00:05Z', updatedAt: '2026-12-22T12:00:28Z' },
      ],
    };
    const suppressedFooterHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-suppressed', turn: trailingThinkingTurn, estimateHeight: 40 },
      conversationId: 'conv-dup',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'quant-analyst': '首席量化分析师' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.equal(
      suppressedFooterHtml.includes('data-testid="live-turn-working-indicator"'),
      false,
      'Must suppress bottom 正在思考下一步… when trailing ThinkingFold streams above it',
    );

    const postToolsWaitTurn: ActivePartnerTurn = {
      ...trailingThinkingTurn,
      thinkingBuffer: '',
      segments: [
        { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T12:00:00Z', updatedAt: '2026-12-22T12:00:02Z' },
      ],
    };
    const activeFooterHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-active', turn: postToolsWaitTurn, estimateHeight: 40 },
      conversationId: 'conv-dup',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'quant-analyst': '首席量化分析师' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.match(activeFooterHtml, /data-testid="live-turn-working-indicator"/);
    assert.match(activeFooterHtml, /思考中…/);
    assert.equal(activeFooterHtml.includes('正在思考下一步…'), false);

    // Settled ThinkingFold uses Antigravity-style "Thought" / "Thought for ..." rather than "已思考"
    const { ThinkingFold } = await import('../src/features/chat/ThinkingFold.tsx');
    const thoughtStaticHtml = renderToStaticMarkup(createElement(ThinkingFold, {
      thinkingBuffer: 'Checking root cause.',
      isStreamingThinking: false,
    }));
    assert.match(thoughtStaticHtml, />Thought</);
    assert.equal(thoughtStaticHtml.includes('已思考'), false);

    const thoughtDurationHtml = renderToStaticMarkup(createElement(ThinkingFold, {
      thinkingBuffer: 'Checking root cause.',
      isStreamingThinking: false,
      durationMs: 42_000,
    }));
    assert.match(thoughtDurationHtml, /Thought for 42\.0s/);
    assert.equal(thoughtDurationHtml.includes('思考了'), false);

    const unsegmentedThinkingTurn: ActivePartnerTurn = {
      ...trailingThinkingTurn,
      toolCalls: {},
      toolCallOrder: [],
      segments: undefined,
    };
    const unsegFooterHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-unseg-thinking', turn: unsegmentedThinkingTurn, estimateHeight: 40 },
      conversationId: 'conv-dup',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'quant-analyst': '首席量化分析师' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.equal(unsegFooterHtml.includes('data-testid="live-turn-working-indicator"'), false);

    const optimisticTurn: ActivePartnerTurn = {
      ...unsegmentedThinkingTurn,
      thinkingBuffer: '',
    };
    const optimisticFooterHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'footer-optimistic', turn: optimisticTurn, estimateHeight: 40 },
      conversationId: 'conv-dup',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'quant-analyst': '首席量化分析师' },
      scopePermissions: [],
      scopeHandoffs: [],
    }));
    assert.match(optimisticFooterHtml, /data-testid="live-turn-working-indicator"/);
    assert.match(optimisticFooterHtml, /首席量化分析师 正在思考…/);
  });

  it('syncs subagent summary propagation, SubagentNestedTrace ThinkingFold parity, and phased subagent steps', async () => {
    ensureTsxHooks();
    const [
      { childToolCallToNormalized },
      { SubagentNestedTrace },
      { PhaseStepsFoldList },
      { describeStepCall },
    ] = await Promise.all([
      import('../src/store/subagentPaneSelectors.ts'),
      import('../src/features/chat/SubagentNestedTrace.tsx'),
      import('../src/features/chat/trajectoryFold.tsx'),
      import('../src/features/chat/trajectoryModel.ts'),
    ]);

    const childCmd = {
      toolCallId: 'sub-cmd-1',
      canonicalName: 'run_command',
      kind: 'native' as const,
      toolName: 'run_command',
      summary: 'Run subagent checks',
      arguments: { CommandLine: 'npm test' },
      status: 'completed' as const,
      output: 'PASS',
    };
    const normChild = childToolCallToNormalized(childCmd);
    assert.equal(normChild.summary, 'Run subagent checks');

    const traceHtml = renderToStaticMarkup(createElement(SubagentNestedTrace, {
      conversationId: 'conv-sub-sync',
      subagent: {
        agentId: 'child-1',
        subagentType: 'lo-worker',
        harness: 'agy',
        status: 'completed',
        durationMs: 18_000,
        thinking: 'Auditing subagent steps',
        toolCalls: [childCmd],
        finalOutput: 'Subagent done',
      },
    }));
    assert.match(traceHtml, /Thought for 18\.0s/);
    assert.equal(traceHtml.includes('子 Agent 思考过程'), false);
    assert.match(traceHtml, /已运行 Run subagent checks/);

    const phasedDetails = [
      makeCall('uf-1', 'update_focus', { focus: 'Verify subagent phase' }, 'completed'),
      makeCall('r-1', 'read_file', { Path: '/repo/src/subagent.ts' }, 'completed'),
    ].map(describeStepCall);
    const phaseHtml = renderToStaticMarkup(createElement(PhaseStepsFoldList, {
      details: phasedDetails,
      conversationId: 'conv-sub-sync',
      listClassName: 'mbot-subagent-pane__tools',
    }));
    assert.match(phaseHtml, /Verify subagent phase/);
    assert.equal(phaseHtml.includes('查看 1 个文件'), false);
    assert.equal(phaseHtml.includes('mbot-action-group-fold__meta'), false);
  });
});
