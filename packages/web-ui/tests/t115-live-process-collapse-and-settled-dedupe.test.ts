/**
 * Purpose: Regression tests for default-collapsed live turn process bar, flat expanded tool lists, and settled summary deduplication.
 * Context: Ensures live turns hide thinking/tools by default while showing prose + 1-line summary pill, and settled summaries drop redundant nested folds.
 * Exports/Usage: Executed via `node --test tests/t115-live-process-collapse-and-settled-dedupe.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildChatVirtualRows } from '../src/features/chat/chatVirtualRows.ts';
import {
  clearLiveTurnProcessExpanded,
  formatLiveTurnProcessSummary,
  getExpandedLiveTurnIdsSnapshot,
  isLiveTurnProcessExpanded,
  toggleLiveTurnProcessExpanded,
} from '../src/features/chat/liveTurnProcessStore.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  NormalizedToolCall,
  PermissionTicketRecord,
  TurnTrajectorySegment,
} from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHAT_DIR = path.resolve(HERE, '../src/features/chat');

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

function makeCall(id: string, toolName: string, args: Record<string, unknown>, status: NormalizedToolCall['status'] = 'completed'): NormalizedToolCall {
  return { toolCallId: id, canonicalName: toolName, kind: 'native', toolName, arguments: args, status };
}

function makeRunningTurn(): ActivePartnerTurn {
  const c1 = makeCall('tc-read-1', 'read_file', { path: 'src/app.ts' }, 'completed');
  const c2 = makeCall('tc-cmd-1', 'run_command', { command: 'npm test' }, 'running');
  const segments: TurnTrajectorySegment[] = [
    { kind: 'thinking', text: 'Inspecting files', startedAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:01Z' },
    { kind: 'tools', callIds: ['tc-read-1'], startedAt: '2026-12-12T10:00:02Z', updatedAt: '2026-12-12T10:00:03Z' },
    { kind: 'text', text: '正在检查配置文件并准备测试。', startedAt: '2026-12-12T10:00:04Z', updatedAt: '2026-12-12T10:00:05Z' },
    { kind: 'tools', callIds: ['tc-cmd-1'], startedAt: '2026-12-12T10:00:06Z', updatedAt: '2026-12-12T10:00:07Z' },
  ];
  return {
    daemonSessionId: 'ds-1',
    turnId: 'turn-live-1',
    partnerId: 'lead-orchestrator',
    conversationId: 'conv-1',
    threadId: null,
    status: 'running',
    startedAt: '2026-12-12T10:00:00Z',
    updatedAt: '2026-12-12T10:00:07Z',
    thinkingBuffer: 'Inspecting files',
    textBuffer: '正在检查配置文件并准备测试。',
    toolCalls: { 'tc-read-1': c1, 'tc-cmd-1': c2 },
    toolCallOrder: ['tc-read-1', 'tc-cmd-1'],
    segments,
  };
}

describe('Live turn default-collapsed process & expanded flat rows', () => {
  it('hides thinking/tools by default while preserving prose + 1-line summary bar, and reveals flat rows when expanded', () => {
    clearLiveTurnProcessExpanded();
    const turn = makeRunningTurn();
    const label = formatLiveTurnProcessSummary(turn);
    assert.equal(label, '执行中 · 读了 1 个文件 · 运行 1 条命令');

    const build = (expandedSet: ReadonlySet<string>) => buildChatVirtualRows({
      conversationId: 'conv-1',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [{
        kind: 'active_turn_slice',
        key: 'turn-live-1-slice-0',
        timestamp: turn.startedAt,
        turn,
        segments: turn.segments!,
        sliceIndex: 0,
        isFirstSlice: true,
        isLastSlice: true,
        fallbackUnsegmented: false,
      }],
      threadByRootId: new Map(),
      threadReplyCounts: {},
      unreadDividerMsgId: null,
      hasHandoffs: false,
      fallbackPermissions: [],
      hasExtraFooter: false,
      expandedLiveTurnIds: expandedSet,
    });

    // Collapsed by default: only process bar + visible text narration + footer (0 thinking/tools rows)
    const collapsedRows = build(getExpandedLiveTurnIdsSnapshot());
    assert.deepEqual(collapsedRows.map((r) => r.kind), ['active_turn_process_bar', 'active_turn_segment', 'active_turn_footer']);
    const textRow = collapsedRows[1];
    assert.equal(textRow.kind === 'active_turn_segment' && textRow.segment.kind, 'text');

    // Toggle expand -> process bar + all 4 segments in chronological order with flatTools=true + footer
    toggleLiveTurnProcessExpanded(turn.turnId);
    assert.equal(isLiveTurnProcessExpanded(turn.turnId), true);
    const expandedRows = build(getExpandedLiveTurnIdsSnapshot());
    assert.deepEqual(
      expandedRows.map((r) => r.kind),
      ['active_turn_process_bar', 'active_turn_segment', 'active_turn_segment', 'active_turn_segment', 'active_turn_segment', 'active_turn_footer'],
    );
    const toolSegRow = expandedRows[2];
    assert.equal(toolSegRow.kind === 'active_turn_segment' && toolSegRow.flatTools, true);

    // Toggle collapse again -> back to collapsed
    toggleLiveTurnProcessExpanded(turn.turnId);
    assert.equal(isLiveTurnProcessExpanded(turn.turnId), false);
    clearLiveTurnProcessExpanded();
  });

  it('keeps pending permission bar visible when collapsed and renders flat StepCallRow without ExecutionChainFold when expanded', async () => {
    ensureTsxHooks();
    const { ChatVirtualRowView } = await import('../src/features/chat/ChatVirtualRowView.tsx');
    const turn = makeRunningTurn();
    const ticket: PermissionTicketRecord = {
      requestId: 'req-live-1',
      daemonSessionId: 'ds-1',
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'lead-orchestrator',
      toolName: 'run_command',
      summary: 'npm test',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      status: 'pending',
      createdAt: '2026-12-12T10:00:07Z',
    };

    // Collapsed footer still surfaces pending permission ticket
    const footerHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: { kind: 'active_turn_footer', key: 'f-1', turn, processExpanded: false, estimateHeight: 1 },
      conversationId: 'conv-1',
      normalizedThreadId: null,
      compact: false,
      emptyText: '',
      isDedicatedPartner: false,
      highlightedMsgId: null,
      partnerNames: { 'lead-orchestrator': 'lead-orchestrator' },
      scopePermissions: [ticket],
      scopeHandoffs: [],
    }));
    assert.match(footerHtml, /npm test/);

    // Expanded tool segment renders flat tool row without redundant ExecutionChainFold trigger
    const expandedToolHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
      row: {
        kind: 'active_turn_segment',
        key: 'seg-1',
        turn,
        segment: turn.segments![1],
        segmentIndex: 1,
        isFirstInTurn: false,
        isContinuationSlice: false,
        isLastInTurn: false,
        hasLaterToolsInTurn: true,
        flatTools: true,
        estimateHeight: 52,
      },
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
    assert.match(expandedToolHtml, /read_file/);
    assert.match(expandedToolHtml, /app\.ts/);
    assert.equal(expandedToolHtml.includes('mbot-fold-trigger'), false, 'Expanded live tools must list flat without nested ExecutionChainFold');
  });
});

describe('SettledExecutionSummary deduplicates nested ExecutionChainFold summary line', () => {
  it('renders Thought + flat tool rows directly when expanded without repeating English Ran X commands fold', async () => {
    ensureTsxHooks();
    const { SettledExecutionSummary } = await import('../src/features/chat/SettledExecutionSummary.tsx');
    const c1 = makeCall('tc-1', 'read_file', { path: 'src/a.ts' }, 'completed');
    const c2 = makeCall('tc-2', 'run_command', { command: 'npm test' }, 'failed');
    const msg: ChatMessageRecord = {
      rowId: 1,
      id: 'msg-settled-1',
      streamSeq: 1,
      conversationId: 'conv-1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead-orchestrator',
      content: 'All done.',
      mentions: [],
      createdAt: '2026-12-12T10:05:00Z',
      meta: {
        processSummary: { filesRead: 21, commandsRun: 7, failedTools: 1, toolCount: 28, durationMs: 336000 },
      },
    };

    // Case 1: Expanded via HistoricalTrajectoryBlock (embedded mode)
    const htmlHistorical = renderToStaticMarkup(createElement(SettledExecutionSummary, {
      message: msg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'lead-orchestrator',
      trajectory: { thinking: 'Checked root causes', toolCalls: [c1, c2], durationMs: 336000, model: 'gemini-4-neon-high' },
      trajectoryRef: { harness: 'agy', externalSessionId: 'ext-1' },
      processSegments: [],
      toolCallsById: { 'tc-1': c1, 'tc-2': c2 },
      defaultExpanded: true,
    }));
    assert.match(htmlHistorical, /执行过程 · 读了 21 个文件 · 运行 7 条命令 · 1 条失败 · 5m 36s/);
    assert.match(htmlHistorical, /read_file/);
    assert.match(htmlHistorical, /run_command/);
    assert.equal(htmlHistorical.includes('data-testid="historical-execution-chain"'), false, 'Must not nest duplicate historical ExecutionChainFold');
    assert.equal(htmlHistorical.includes('Ran 1 command, read 1 file'), false, 'Must not repeat English summary line below Chinese pill');

    // Case 2: Expanded via processSegments (flatTools mode)
    const segs: TurnTrajectorySegment[] = [
      { kind: 'thinking', text: 'Plan fix', startedAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:01Z' },
      { kind: 'tools', callIds: ['tc-1', 'tc-2'], startedAt: '2026-12-12T10:00:02Z', updatedAt: '2026-12-12T10:00:03Z' },
    ];
    const htmlSegments = renderToStaticMarkup(createElement(SettledExecutionSummary, {
      message: msg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'lead-orchestrator',
      trajectory: { thinking: 'Plan fix', toolCalls: [c1, c2], durationMs: 336000 },
      trajectoryRef: null,
      processSegments: segs,
      toolCallsById: { 'tc-1': c1, 'tc-2': c2 },
      defaultExpanded: true,
    }));
    assert.match(htmlSegments, /read_file/);
    assert.equal(htmlSegments.includes('Ran 1 command, read 1 file'), false, 'Segmented settled summary must render flat tools without duplicate fold');
  });

  it('satisfies line budget <=500L, D7 clean, and zero backdrop-filter blur across all touched chat files', () => {
    const files = [
      'liveTurnProcessStore.ts',
      'LiveTurnProcessBar.tsx',
      'InterleavedTurnSegments.tsx',
      'MessageTrajectory.tsx',
      'SettledExecutionSummary.tsx',
      'ActiveTurnTrajectory.tsx',
      'chatVirtualRows.ts',
      'ChatVirtualRowView.tsx',
      'ScopeMessageStream.tsx',
      'processDrawer.css',
    ];
    for (const f of files) {
      const src = fs.readFileSync(path.join(CHAT_DIR, f), 'utf8');
      assert.ok(src.split('\n').length <= 500, `${f} exceeds 500 lines`);
      assert.equal(src.includes('/Users/'), false, `${f} must be D7 clean`);
      if (f.endsWith('.css')) assert.equal(/backdrop-filter\s*:/i.test(src), false, `${f} must not use backdrop-filter`);
    }
  });
});
