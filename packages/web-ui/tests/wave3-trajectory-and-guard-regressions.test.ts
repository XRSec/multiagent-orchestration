/**
 * Purpose: Wave 3 UI regressions covering ActionGroupFold metrics, localization, file URI pills, coalescing, scroll stickiness, and Group/Partner guards.
 * Context: Tests UI behavior added across Step 4 without relaxing any existing i18n, AST, or trajectory invariants.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/wave3-trajectory-and-guard-regressions.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript, and ../src/*.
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
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import { extractToolCallFileTarget } from '../src/features/file-viewer/fileViewerModel.ts';
import { buildChatVirtualRows } from '../src/features/chat/chatVirtualRows.ts';
import { describeStepCall } from '../src/features/chat/trajectoryModel.ts';
import { hasActiveTrailingThinkingSegment } from '../src/features/chat/turnSegmentCoalescer.ts';
import { DEFAULT_PARTNER_SORT_BY } from '../src/features/sidebar/sidebarSectionSort.ts';
import {
  formatProcessSummaryLine,
  isNonDedicatedGroupChat,
  isProtectedGroupOrPartnerChat,
} from '../src/features/sidebar/sidebarSelectors.ts';
import type { ActivePartnerTurn, ChatMessageRecord, ConversationRecord, NormalizedToolCall, TurnTrajectorySegment } from '../src/types/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TESTS_DIR, '../src');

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

function makeConv(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-w3',
    kind: 'group',
    title: 'Wave 3 Group',
    replyMode: 'lead',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: 'conv-w3', partnerId: 'lead-a', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 3 trajectory parity, file URI pills, and i18n fixes', () => {
  it('renders semantic AGY exploration/command group summaries and phase focus titles without raw file counts or partial failure alarm', async () => {
    ensureTsxHooks();
    initUiI18n();
    await i18n.changeLanguage('zh-CN');
    const { ActionGroupFold } = await import('../src/features/chat/ActionGroupFold.tsx');
    const focusDetails = [
      makeCall('u1', 'update_focus', { focus: 'Build causal tape precompute pipeline' }),
      makeCall('r1', 'read_file', { Path: '/repo/a.py' }),
      makeCall('c1', 'run_command', { CommandLine: 'pytest' }),
      makeCall('e1', 'edit_file', { Path: '/repo/b.py' }),
    ].map(describeStepCall);

    const focusHtml = renderToStaticMarkup(createElement(ActionGroupFold, {
      details: focusDetails,
      phaseTitle: 'Build causal tape precompute pipeline',
      children: createElement('div', null, 'rows'),
    }));
    assert.match(focusHtml, /Build causal tape precompute pipeline/);
    assert.equal(focusHtml.includes('查看 1 个文件'), false);

    // Reproduce Image 2 scenario: exploration reads (with partial ENOENT misses) + commands without update_focus
    const exploredDetails = [
      makeCall('r-ok', 'read_file', { Path: '/repo/SKILL.md' }, 'completed'),
      makeCall('r-miss', 'read_file', { Path: '/repo/missing.py' }, 'failed'),
      makeCall('cmd-1', 'run_command', { CommandLine: 'bash morning_hotsync.sh' }, 'completed'),
      makeCall('cmd-2', 'run_command', { CommandLine: 'pytest -q' }, 'completed'),
    ].map(describeStepCall);

    const zhHtml = renderToStaticMarkup(createElement(ActionGroupFold, {
      details: exploredDetails,
      children: createElement('div', null, 'rows'),
    }));
    assert.match(zhHtml, /已探索文件、运行了命令/);
    assert.equal(zhHtml.includes('查看'), false);
    assert.equal(zhHtml.includes('morning_hotsync.sh'), false);
    assert.equal(zhHtml.includes('mbot-action-group-fold__trigger--failed'), false, 'Partial read probe misses must not turn whole group red');

    await i18n.changeLanguage('en-US');
    const enHtml = renderToStaticMarkup(createElement(ActionGroupFold, {
      details: exploredDetails,
      children: createElement('div', null, 'rows'),
    }));
    assert.match(enHtml, /Explored files, ran commands/);

    // All-failed group still marks failed state honestly
    const allFailedDetails = [
      makeCall('cmd-fail-1', 'run_command', { CommandLine: 'false' }, 'failed'),
      makeCall('cmd-fail-2', 'run_command', { CommandLine: 'exit 1' }, 'failed'),
    ].map(describeStepCall);
    const failedHtml = renderToStaticMarkup(createElement(ActionGroupFold, {
      details: allFailedDetails,
      children: createElement('div', null, 'rows'),
    }));
    assert.match(failedHtml, /mbot-action-group-fold__trigger--failed/);
    await i18n.changeLanguage('zh-CN');
  });

  it('localizes fallback summary lines, HistoricalTrajectoryBlock, and HandoffSubagentCluster without English leaks in zh-CN', async () => {
    ensureTsxHooks();
    initUiI18n();
    await i18n.changeLanguage('zh-CN');
    const [{ HistoricalTrajectoryBlock }, { HandoffSubagentCluster }] = await Promise.all([
      import('../src/features/chat/MessageTrajectory.tsx'),
      import('../src/features/chat/TrajectoryTree.tsx'),
    ]);

    const countOnlyMsg: ChatMessageRecord = {
      rowId: 1,
      id: 'm-dur',
      streamSeq: 1,
      conversationId: 'conv-w3',
      threadId: null,
      senderKind: 'partner',
      senderId: 'alpha',
      content: 'Done.',
      mentions: [],
      createdAt: '2026-12-23T00:00:10.000Z',
      meta: { processSummary: { durationMs: 5200 } },
    };
    const localizedSummary = formatProcessSummaryLine(countOnlyMsg);
    assert.equal(localizedSummary, '执行完成 · 5.2s');
    assert.equal(localizedSummary?.includes('Worked'), false);

    const fallbackTrajHtml = renderToStaticMarkup(createElement(HistoricalTrajectoryBlock, {
      trajectory: {
        thinking: '',
        durationMs: 4000,
        toolCalls: [{ toolCallId: 'x1', canonicalName: 'custom_op', kind: 'native', toolName: 'custom_op', arguments: {}, status: 'completed' }],
      },
    }));
    assert.match(fallbackTrajHtml, /执行 1 步工具 · 4\.0s/);
    assert.equal(fallbackTrajHtml.includes('1 tool call'), false);
    assert.equal(fallbackTrajHtml.includes('Worked for'), false);

    const noToolsFallbackHtml = renderToStaticMarkup(createElement(HistoricalTrajectoryBlock, {
      trajectory: { thinking: '', durationMs: 4000, toolCalls: [] },
      trajectoryRef: { harness: 'agy', externalSessionId: 'ext-1' },
    }));
    assert.match(noToolsFallbackHtml, /执行过程 · 4\.0s/);

    const handoffHtml = renderToStaticMarkup(createElement(HandoffSubagentCluster, {
      handoffs: [{
        handoffId: 'h1',
        conversationId: 'conv-w3',
        threadId: null,
        fromPartnerId: 'lead',
        toPartnerId: 'coder',
        objective: 'Check diff',
        deliveryMode: 'queue',
        status: 'running',
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:02.000Z',
      }],
      partnerNames: { lead: 'Lead', coder: 'Coder' },
    }));
    assert.match(handoffHtml, /正在启动 1 个子代理/);
    assert.equal(handoffHtml.includes('Starting 1'), false);
    assert.equal(i18n.t('chat:processDrawer.turnLabel', { index: 2 }), '第 2 轮');
  });

  it('extracts file pills from uri args and view_file_outline/view_code_item calls, and coalesces settled segments cleanly', () => {
    const uriRead = makeCall('r-uri', 'read_file', { uri: 'file:///workspace/src/spec.py', StartLine: 10, EndLine: 25 });
    const uriTarget = extractToolCallFileTarget(uriRead);
    assert.equal(uriTarget?.filePath, '/workspace/src/spec.py');
    assert.equal(uriTarget?.line, 10);
    assert.equal(describeStepCall(uriRead).category, 'read');
    assert.equal(describeStepCall(uriRead).targetSnippet, 'spec.py');

    const outlineCall = makeCall('r-out', 'view_file_outline', { AbsolutePath: '/repo/app.ts' });
    assert.equal(describeStepCall(outlineCall).category, 'read');
    assert.equal(describeStepCall(outlineCall).targetSnippet, 'app.ts');

    const calls = {
      c1: makeCall('c1', 'read_file', { Path: '/repo/a.ts' }),
      c2: makeCall('c2', 'run_command', { CommandLine: 'npm test' }),
    };
    const segsWithTrailingWs: TurnTrajectorySegment[] = [
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-23T00:00:01Z', updatedAt: '2026-12-23T00:00:02Z' },
      { kind: 'thinking', text: 'Still analyzing', startedAt: '2026-12-23T00:00:03Z', updatedAt: '2026-12-23T00:00:05Z' },
      { kind: 'text', text: '   \n ', startedAt: '2026-12-23T00:00:06Z', updatedAt: '2026-12-23T00:00:06Z' },
    ];
    assert.equal(hasActiveTrailingThinkingSegment(segsWithTrailingWs, calls), true);

    const settledTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-settled',
      turnId: 'turn-settled',
      partnerId: 'lead',
      conversationId: 'conv-w3',
      threadId: null,
      status: 'completed',
      thinkingBuffer: '',
      textBuffer: 'Done.',
      toolCalls: calls,
      toolCallOrder: ['c1', 'c2'],
      segments: [
        { kind: 'thinking', text: '  ', startedAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z' },
        { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-23T00:00:01Z', updatedAt: '2026-12-23T00:00:02Z' },
        { kind: 'thinking', text: '', startedAt: '2026-12-23T00:00:02Z', updatedAt: '2026-12-23T00:00:02Z' },
        { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-23T00:00:03Z', updatedAt: '2026-12-23T00:00:04Z' },
      ],
      startedAt: '2026-12-23T00:00:00Z',
      updatedAt: '2026-12-23T00:00:05Z',
    };
    const rows = buildChatVirtualRows({
      conversationId: 'conv-w3',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [{
        kind: 'active_turn_slice',
        key: 'slice-settled',
        timestamp: settledTurn.startedAt,
        turn: settledTurn,
        segments: settledTurn.segments!,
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
    });
    const segRows = rows.filter((r) => r.kind === 'active_turn_segment');
    assert.equal(segRows.length, 1, 'Settled segmented turn must coalesce empty thoughts and adjacent tool segments');
  });
});

describe('Wave 3 Group/Partner protections, Partner default sort, and scroll sticky guard', () => {
  it('protects both solo and multi-member groups and hides solo-group Fork button', async () => {
    ensureTsxHooks();
    const soloGroup = makeConv({ id: 'g-solo', kind: 'group', dedicatedPartnerId: null });
    const partnerDm = makeConv({ id: 'dm-1', kind: 'dm', dedicatedPartnerId: 'alpha' });
    const regularDm = makeConv({ id: 'dm-reg', kind: 'dm', dedicatedPartnerId: null });

    assert.equal(isNonDedicatedGroupChat(soloGroup), true);
    assert.equal(isProtectedGroupOrPartnerChat(soloGroup), true);
    assert.equal(isProtectedGroupOrPartnerChat(partnerDm), true);
    assert.equal(isProtectedGroupOrPartnerChat(regularDm), false);
    assert.equal(DEFAULT_PARTNER_SORT_BY, 'default');

    const { MessageActionBar } = await import('../src/features/chat/MessageActionBar.tsx');
    const msg: ChatMessageRecord = {
      rowId: 2,
      id: 'm-solo',
      streamSeq: 2,
      conversationId: 'g-solo',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead-a',
      content: 'Group status ok',
      mentions: [],
      createdAt: '2026-12-23T00:01:00.000Z',
    };
    const html = renderToStaticMarkup(createElement(MessageActionBar, {
      message: msg,
      copySource: msg.content,
      conversationId: 'g-solo',
      threadId: null,
      hasThread: false,
      isGroup: true,
      initialMoreOpen: true,
      onStartEdit: () => {},
      onOpenRewind: () => {},
      onForkFromMessage: () => {},
    }));
    assert.equal(html.includes('data-testid="msg-action-fork"'), false);

    const virtualizerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/useChatVirtualizer.ts'), 'utf8');
    assert.match(virtualizerSrc, /if \(!stick && Math\.abs\(upperDeltaSum\) >= 0\.5\) compensateScrollTop\(upperDeltaSum\);/);
  });
});
