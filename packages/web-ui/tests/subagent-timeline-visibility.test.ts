/**
 * Purpose: Regression tests ensuring both native (AGY/Claude Code) and MCP/Broker-managed subagents render anchored inside their spawning partner's execution process.
 * Context: Verifies assignManagedRunsToOwners attribution, zero orphan top-level managed_run timeline rows, compact ManagedSubagentAnchorCard, and native SubagentAnchorStrip parity.
 * Exports/Usage: Executed via `node --test tests/subagent-timeline-visibility.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildChatVirtualRows } from '../src/features/chat/chatVirtualRows.ts';
import { assignManagedRunsToOwners } from '../src/features/chat/managedSubagentOwnership.ts';
import { buildMergedTimeline } from '../src/features/chat/timelineMerge.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ManagedHarnessRunRecord,
  NormalizedToolCall,
} from '../src/types/index.ts';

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

function makeMessage(
  id: string,
  createdAt: string,
  senderKind: ChatMessageRecord['senderKind'],
  senderId: string,
  content: string,
  meta?: Record<string, unknown>,
): ChatMessageRecord {
  return { rowId: 1, id, streamSeq: 1, conversationId: 'conv-1', threadId: null, senderKind, senderId, content, mentions: [], createdAt, ...(meta ? { meta } : {}) };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord>): ManagedHarnessRunRecord {
  return {
    runId: 'run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'lead-orchestrator',
    daemonSessionId: 'ds-run-1',
    externalSessionId: 'ext-1',
    harness: 'agy',
    role: 'lead-code',
    title: 'A-36 Wire V98_S3_CONSERVATIVE into Gate Testnet Runner',
    cwd: '/tmp/gate',
    requestedModel: null,
    resolvedModel: 'gemini-4-hydrogen',
    modelSource: 'workbench-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'running',
    brokerManaged: true,
    prompt: 'Wire runner',
    thinkingBuffer: '',
    textBuffer: 'Uploading runner script',
    toolCalls: [{ toolCallId: 'tc-1', canonicalName: 'run_command', kind: 'native', toolName: 'run_command', summary: 'Run testnet verification', arguments: { CommandLine: 'pytest' }, status: 'running' }],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-22T12:08:37.645Z',
    updatedAt: '2026-12-22T12:20:00.000Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

describe('Subagent execution-process ownership (native AGY/CC + MCP Broker managed)', () => {
  it('attributes MCP managed runs to the spawning partner message/turn without creating orphan top-level rows', () => {
    const leadDispatch = makeMessage(
      'm-dispatch',
      '2026-12-22T12:09:04.580Z',
      'partner',
      'lead-orchestrator',
      'Dispatched A-36 to lead-code',
      { processSummary: { filesRead: 4, commandsRun: 0, failedTools: 0, toolCount: 12, durationMs: 177576 } },
    );
    const otherPartner = makeMessage(
      'm-other',
      '2026-12-22T12:13:12.822Z',
      'partner',
      'eth-pyramid-trader',
      'Checked testnet logs',
    );
    const runningAgy = makeManagedRun({ runId: 'run-a36', startedAt: '2026-12-22T12:08:37.645Z' });
    const activeTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-turn',
      turnId: 'turn-live-2',
      partnerId: 'lead-orchestrator',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T12:22:00.000Z',
      updatedAt: '2026-12-22T12:22:10.000Z',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: {
        'tc-disp': {
          toolCallId: 'tc-disp',
          canonicalName: 'mcp__mbot-runtime__dispatch_job',
          kind: 'mcp',
          serverName: 'mbot-runtime',
          toolName: 'dispatch_job',
          arguments: {},
          status: 'completed',
          output: { runId: 'run-live-turn' },
        },
      },
      toolCallOrder: ['tc-disp'],
    };
    const liveTurnRun = makeManagedRun({ runId: 'run-live-turn', startedAt: '2026-12-22T12:22:05.000Z' });

    const ownership = assignManagedRunsToOwners([runningAgy, liveTurnRun], [leadDispatch, otherPartner], [activeTurn]);
    assert.deepEqual(ownership.byMessageId['m-dispatch']?.map((r) => r.runId), ['run-a36']);
    assert.equal(ownership.byMessageId['m-other'], undefined);
    assert.deepEqual(ownership.byTurnId['turn-live-2']?.map((r) => r.runId), ['run-live-turn']);

    const timeline = buildMergedTimeline([leadDispatch, otherPartner], [activeTurn]);
    const rows = buildChatVirtualRows({
      conversationId: 'conv-1',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: timeline,
      threadByRootId: new Map(),
      threadReplyCounts: {},
      unreadDividerMsgId: null,
      hasHandoffs: false,
      fallbackPermissions: [],
      hasExtraFooter: false,
      managedRunsByMessageId: ownership.byMessageId,
      managedRunsByTurnId: ownership.byTurnId,
    });
    const dispatchRow = rows.find((r) => r.kind === 'message' && r.messageId === 'm-dispatch');
    assert.ok(dispatchRow && dispatchRow.kind === 'message');
    assert.deepEqual(dispatchRow.managedRuns?.map((r) => r.runId), ['run-a36']);
    const turnRow = rows.find((r) => r.kind === 'active_turn_slice');
    assert.ok(turnRow && turnRow.kind === 'active_turn_slice');
    assert.deepEqual(turnRow.managedRuns?.map((r) => r.runId), ['run-live-turn']);
  });

  it('renders compact ManagedSubagentAnchorCard inside SettledExecutionSummary and ActiveTurnProcessBarRow without orphan avatar', async () => {
    ensureTsxHooks();
    const [{ ChatVirtualRowView }, { SettledExecutionSummary }] = await Promise.all([
      import('../src/features/chat/ChatVirtualRowView.tsx'),
      import('../src/features/chat/SettledExecutionSummary.tsx'),
    ]);
    const runningAgy = makeManagedRun({});
    const settledRunningCollapsedHtml = renderToStaticMarkup(
      createElement(SettledExecutionSummary, {
        message: makeMessage('m-dispatch', '2026-12-22T12:09:04Z', 'partner', 'lead-orchestrator', 'Dispatched'),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: 'lead-orchestrator',
        trajectory: { thinking: '', toolCalls: [] },
        trajectoryRef: { harness: 'agy', externalSessionId: 'ext-lead' },
        processSegments: [],
        toolCallsById: {},
        managedRuns: [runningAgy],
      }),
    );
    // Settled Level 1 stays strictly collapsed (shows pulse dot on toggle, zero leaked subagent cards outside)
    assert.match(settledRunningCollapsedHtml, /data-testid="settled-execution-summary"/);
    assert.match(settledRunningCollapsedHtml, /mbot-pulse-dot/);
    assert.equal(settledRunningCollapsedHtml.includes('data-testid="managed-subagent-anchor-card"'), false);
    assert.equal(settledRunningCollapsedHtml.includes('mbot-managed-timeline-row'), false);

    // Expanding settled Level 1 reveals the managed subagent card inside SettledSummaryExpandedBody
    const settledRunningExpandedHtml = renderToStaticMarkup(
      createElement(SettledExecutionSummary, {
        message: makeMessage('m-dispatch', '2026-12-22T12:09:04Z', 'partner', 'lead-orchestrator', 'Dispatched'),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: 'lead-orchestrator',
        trajectory: { thinking: '', toolCalls: [] },
        trajectoryRef: { harness: 'agy', externalSessionId: 'ext-lead' },
        processSegments: [],
        toolCallsById: {},
        managedRuns: [runningAgy],
        defaultExpanded: true,
      }),
    );
    assert.match(settledRunningExpandedHtml, /data-testid="settled-summary-expanded-body"/);
    assert.match(settledRunningExpandedHtml, /data-testid="subagent-anchor-strip"/);
    assert.match(settledRunningExpandedHtml, /data-testid="managed-subagent-anchor-card"/);
    assert.match(settledRunningExpandedHtml, /lead-code/);
    assert.match(settledRunningExpandedHtml, /Run testnet verification/);
    assert.match(settledRunningExpandedHtml, /data-testid="managed-subagent-stop-btn"/);

    // Completed subagents fold inside SettledExecutionSummary when collapsed and appear on expand
    const completedAgy = makeManagedRun({ runId: 'run-done', status: 'completed', completedAt: '2026-12-22T12:15:00Z' });
    const collapsedDoneHtml = renderToStaticMarkup(
      createElement(SettledExecutionSummary, {
        message: makeMessage('m-dispatch-done', '2026-12-22T12:09:04Z', 'partner', 'lead-orchestrator', 'Done'),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: 'lead-orchestrator',
        trajectory: { thinking: '', toolCalls: [] },
        trajectoryRef: { harness: 'agy', externalSessionId: 'ext-lead' },
        processSegments: [],
        toolCallsById: {},
        managedRuns: [completedAgy],
        defaultExpanded: false,
      }),
    );
    assert.equal(collapsedDoneHtml.includes('data-testid="managed-subagent-anchor-card"'), false);

    const expandedDoneHtml = renderToStaticMarkup(
      createElement(SettledExecutionSummary, {
        message: makeMessage('m-dispatch-done', '2026-12-22T12:09:04Z', 'partner', 'lead-orchestrator', 'Done'),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: 'lead-orchestrator',
        trajectory: { thinking: '', toolCalls: [] },
        trajectoryRef: { harness: 'agy', externalSessionId: 'ext-lead' },
        processSegments: [],
        toolCallsById: {},
        managedRuns: [completedAgy],
        defaultExpanded: true,
      }),
    );
    assert.match(expandedDoneHtml, /data-testid="settled-summary-expanded-body"/);
    assert.match(expandedDoneHtml, /data-testid="managed-subagent-anchor-card"/);

    const agySub: NormalizedToolCall = {
      toolCallId: 'tc-agy-sub',
      canonicalName: 'invoke_subagent',
      kind: 'native',
      toolName: 'invoke_subagent',
      arguments: { Role: 'Codebase Scout', TypeName: 'research', Model: 'flash', Prompt: 'Inspect timeline' },
      status: 'running',
    };
    const ccSub: NormalizedToolCall = {
      toolCallId: 'tc-cc-sub',
      canonicalName: 'Agent',
      kind: 'native',
      toolName: 'Agent',
      arguments: { subagent_type: 'lo-worker', model: 'haiku', prompt: 'Run targeted tests' },
      status: 'completed',
    };
    const turn: ActivePartnerTurn = {
      daemonSessionId: 'ds-live',
      turnId: 'turn-sub-1',
      partnerId: 'lead-orchestrator',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-22T11:00:00Z',
      updatedAt: '2026-12-22T11:01:00Z',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: { 'tc-agy-sub': agySub, 'tc-cc-sub': ccSub },
      toolCallOrder: ['tc-agy-sub', 'tc-cc-sub'],
      segments: [{ kind: 'tools', callIds: ['tc-agy-sub', 'tc-cc-sub'], startedAt: '2026-12-22T11:00:01Z', updatedAt: '2026-12-22T11:01:00Z' }],
    };

    const collapsedLiveHtml = renderToStaticMarkup(
      createElement(ChatVirtualRowView, {
        row: {
          kind: 'active_turn_process_bar',
          key: 'bar',
          turn,
          isFirstInTurn: true,
          isContinuationSlice: false,
          expanded: false,
          managedRuns: [runningAgy],
          estimateHeight: 62,
        },
        conversationId: 'conv-1',
        normalizedThreadId: null,
        compact: false,
        emptyText: '',
        isDedicatedPartner: false,
        highlightedMsgId: null,
        partnerNames: { 'lead-orchestrator': 'Lead' },
        scopePermissions: [],
        scopeHandoffs: [],
      }),
    );
    assert.match(collapsedLiveHtml, /data-testid="subagent-anchor-strip"/);
    assert.match(collapsedLiveHtml, /Codebase Scout/);
    assert.match(collapsedLiveHtml, /lo-worker/);
    assert.match(collapsedLiveHtml, /data-testid="managed-subagent-anchor-card"/);
  });

  it('re-opens managed subagent pane cleanly after route park and pins right-edge CTA without overflow', async () => {
    const [{ daemonStore }, { subagentRouteStore }, { isSubagentRouteVisible }] = await Promise.all([
      import('../src/store/daemonStore.ts'),
      import('../src/store/subagentRouteStore.ts'),
      import('../src/store/subagentRouteModel.ts'),
    ]);
    subagentRouteStore.reset();
    daemonStore.clearSubagentPanes();

    const run = makeManagedRun({ runId: 'run-reopen', parentConversationId: 'conv-reopen' });
    daemonStore.openManagedHarnessPane(run);
    assert.equal(isSubagentRouteVisible(daemonStore.getState().openSubagentPanes, subagentRouteStore.getState(), 'conv-reopen'), true);

    // Park route (simulates returning from subagent view to main chat)
    daemonStore.closeSubagentPaneFromDepth(1);
    assert.equal(subagentRouteStore.getState().visibleByConv['conv-reopen'], false);
    assert.equal(isSubagentRouteVisible(daemonStore.getState().openSubagentPanes, subagentRouteStore.getState(), 'conv-reopen'), false);

    // Re-clicking "进入查看" on a managed subagent card must restore visibility
    daemonStore.openManagedHarnessPane(run);
    assert.equal(subagentRouteStore.getState().visibleByConv['conv-reopen'], true);
    assert.equal(isSubagentRouteVisible(daemonStore.getState().openSubagentPanes, subagentRouteStore.getState(), 'conv-reopen'), true);

    daemonStore.clearSubagentPanes();
    subagentRouteStore.reset();

    const anchorCss = fs.readFileSync(
      new URL('../src/features/chat/subagentAnchor.css', import.meta.url),
      'utf8',
    );
    assert.match(anchorCss, /\.mbot-subagent-anchor__right\s*\{[^}]*margin-left:\s*auto/s);
    assert.match(anchorCss, /\.mbot-subagent-anchor\s*\{[^}]*max-width:\s*100%/s);
  });
});
