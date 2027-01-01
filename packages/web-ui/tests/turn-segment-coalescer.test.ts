/**
 * Purpose: Unit & SSR tests for GroupElapsedClock, turnSegmentCoalescer, and live multi-round virtual row coalescing.
 * Context: Verifies multi-round tool-loop coalescing, single-round t115 preservation, line ranges, command fallbacks, target hints, and AST gates.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/turn-segment-coalescer.test.ts`.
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
import { buildChatVirtualRows } from '../src/features/chat/chatVirtualRows.ts';
import { describeStepCall } from '../src/features/chat/trajectoryModel.ts';
import {
  coalesceLiveTurnSegments,
  extractCallLineRangeLabel,
  formatConciseTargetHint,
  formatSemanticGroupHint,
  hasActiveTrailingThinkingSegment,
  summarizeFallbackCommand,
} from '../src/features/chat/turnSegmentCoalescer.ts';
import type { ActivePartnerTurn, NormalizedToolCall, TurnTrajectorySegment } from '../src/types/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

const FUNCTION_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.MethodDeclaration,
]);
const BRANCH_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfStatement, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement, ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.CatchClause, ts.SyntaxKind.CaseClause,
]);
const LOGICAL_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
]);

function calcCC(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && FUNCTION_KINDS.has(n.kind)) return;
    if (BRANCH_KINDS.has(n.kind)) cc += 1;
    else if (ts.isBinaryExpression(n) && LOGICAL_KINDS.has(n.operatorToken.kind)) cc += 1;
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

describe('coalesceLiveTurnSegments & chatVirtualRows integration', () => {
  it('coalesces multi-round thinking/tools runs between text boundaries while keeping active trailing thinking', () => {
    const calls = {
      c1: makeCall('c1', 'read_file', { path: 'src/a.ts' }),
      c2: makeCall('c2', 'run_command', { command: 'npm test' }),
      c3: makeCall('c3', 'edit_file', { path: 'src/b.ts' }),
      c4: makeCall('c4', 'run_command', { command: 'npm run verify' }, 'running'),
    };
    const segments: TurnTrajectorySegment[] = [
      { kind: 'thinking', text: 'Initial thought', startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:00Z' },
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T10:00:01Z', updatedAt: '2026-12-22T10:00:02Z' },
      { kind: 'thinking', text: ' ', startedAt: '2026-12-22T10:00:03Z', updatedAt: '2026-12-22T10:00:03Z' },
      { kind: 'tools', callIds: ['c2', 'c1'], startedAt: '2026-12-22T10:00:04Z', updatedAt: '2026-12-22T10:00:06Z' },
      { kind: 'thinking', text: 'Checking output...', startedAt: '2026-12-22T10:00:07Z', updatedAt: '2026-12-22T10:00:08Z' },
      { kind: 'text', text: 'Intermediate update.', startedAt: '2026-12-22T10:00:09Z', updatedAt: '2026-12-22T10:00:10Z' },
      { kind: 'tools', callIds: ['c3'], startedAt: '2026-12-22T10:00:11Z', updatedAt: '2026-12-22T10:00:12Z' },
      { kind: 'thinking', text: 'Zero-ms gap', startedAt: '2026-12-22T10:00:12Z', updatedAt: '2026-12-22T10:00:12Z' },
      { kind: 'tools', callIds: ['c4'], startedAt: '2026-12-22T10:00:13Z', updatedAt: '2026-12-22T10:00:14Z' },
    ];
    const coalesced = coalesceLiveTurnSegments(segments, calls);
    assert.deepEqual(coalesced.map((s) => s.kind), ['tools', 'thinking', 'text', 'tools']);
    assert.deepEqual((coalesced[0] as Extract<TurnTrajectorySegment, { kind: 'tools' }>).callIds, ['c1', 'c2']);
    assert.equal(coalesced[0].startedAt, '2026-12-22T10:00:01Z');
    assert.equal(coalesced[0].updatedAt, '2026-12-22T10:00:06Z');
    assert.equal((coalesced[1] as Extract<TurnTrajectorySegment, { kind: 'thinking' }>).text, 'Checking output...');
    assert.deepEqual((coalesced[3] as Extract<TurnTrajectorySegment, { kind: 'tools' }>).callIds, ['c3', 'c4']);
    assert.equal(coalesced[3].startedAt, '2026-12-22T10:00:11Z');
    assert.equal(coalesced[3].updatedAt, '2026-12-22T10:00:14Z');
  });

  it('preserves single-tool runs untouched for t115 compatibility and maps virtual rows on coalesced segments', () => {
    const calls = {
      c1: makeCall('c1', 'read_file', { path: 'src/a.ts' }),
      c2: makeCall('c2', 'run_command', { command: 'npm test' }),
    };
    const singleRunSegs: TurnTrajectorySegment[] = [
      { kind: 'thinking', text: 'Inspecting', startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:01Z' },
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T10:00:02Z', updatedAt: '2026-12-22T10:00:03Z' },
      { kind: 'text', text: 'Halfway done.', startedAt: '2026-12-22T10:00:04Z', updatedAt: '2026-12-22T10:00:05Z' },
      { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-22T10:00:06Z', updatedAt: '2026-12-22T10:00:07Z' },
    ];
    assert.deepEqual(coalesceLiveTurnSegments(singleRunSegs, calls), singleRunSegs);

    const multiRoundTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-multi-1',
      partnerId: 'lead',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      textBuffer: '',
      thinkingBuffer: '',
      toolCalls: calls,
      toolCallOrder: ['c1', 'c2'],
      segments: [
        { kind: 'thinking', text: 'Round 1', startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:00Z' },
        { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T10:00:01Z', updatedAt: '2026-12-22T10:00:02Z' },
        { kind: 'thinking', text: 'Round 2', startedAt: '2026-12-22T10:00:03Z', updatedAt: '2026-12-22T10:00:03Z' },
        { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-22T10:00:04Z', updatedAt: '2026-12-22T10:00:05Z' },
      ],
      startedAt: '2026-12-22T10:00:00Z',
      updatedAt: '2026-12-22T10:00:05Z',
    };
    const rows = buildChatVirtualRows({
      conversationId: 'conv-1',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [{
        kind: 'active_turn_slice',
        key: 'slice-0',
        timestamp: multiRoundTurn.startedAt,
        turn: multiRoundTurn,
        segments: multiRoundTurn.segments!,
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
    assert.deepEqual(rows.map((r) => r.kind), ['active_turn_segment', 'active_turn_footer']);
    const segRow = rows[0];
    assert.equal(segRow.kind === 'active_turn_segment' && segRow.isFirstInTurn && segRow.isLastInTurn, true);
    assert.deepEqual(
      segRow.kind === 'active_turn_segment' && segRow.segment.kind === 'tools' ? segRow.segment.callIds : [],
      ['c1', 'c2'],
    );
  });

  it('detects active trailing thinking segments only when no running tool competes for the footer', () => {
    const completedCalls = {
      c1: makeCall('c1', 'read_file', { path: 'src/a.ts' }, 'completed'),
      c2: makeCall('c2', 'run_command', { command: 'pytest -q' }, 'completed'),
    };
    const runningCalls = {
      ...completedCalls,
      c3: makeCall('c3', 'run_command', { command: 'npm test' }, 'running'),
    };
    const trailingThinkingSegs: TurnTrajectorySegment[] = [
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:01Z' },
      { kind: 'text', text: 'Checking next step.', startedAt: '2026-12-22T10:00:02Z', updatedAt: '2026-12-22T10:00:03Z' },
      { kind: 'thinking', text: 'Target node confirmed active.', startedAt: '2026-12-22T10:00:04Z', updatedAt: '2026-12-22T10:00:10Z' },
    ];
    assert.equal(hasActiveTrailingThinkingSegment(trailingThinkingSegs, completedCalls), true);
    assert.equal(hasActiveTrailingThinkingSegment(trailingThinkingSegs, runningCalls), false);

    const trailingNoReplySegs: TurnTrajectorySegment[] = [
      ...trailingThinkingSegs,
      { kind: 'text', text: 'NO_REPLY', startedAt: '2026-12-22T10:00:11Z', updatedAt: '2026-12-22T10:00:11Z' },
    ];
    assert.equal(hasActiveTrailingThinkingSegment(trailingNoReplySegs, completedCalls), true);

    const endedWithToolsSegs: TurnTrajectorySegment[] = [
      { kind: 'thinking', text: 'Done thinking', startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:01Z' },
      { kind: 'tools', callIds: ['c1', 'c2'], startedAt: '2026-12-22T10:00:02Z', updatedAt: '2026-12-22T10:00:05Z' },
    ];
    assert.equal(hasActiveTrailingThinkingSegment(endedWithToolsSegs, completedCalls), false);
    assert.equal(hasActiveTrailingThinkingSegment([{ kind: 'thinking', text: '   ', startedAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:00Z' }], {}), false);
    assert.equal(hasActiveTrailingThinkingSegment(undefined, completedCalls), false);
  });
});

describe('Line range, fallback command summary, target hints & GroupElapsedClock', () => {
  it('extracts #L line ranges, concise fallback commands, and target hints', () => {
    assert.equal(extractCallLineRangeLabel(makeCall('1', 'view_file', { StartLine: 1, EndLine: 454 })), '#L1-454');
    assert.equal(extractCallLineRangeLabel(makeCall('2', 'read_file', { start_line: 10, end_line: 10 })), '#L10');
    assert.equal(extractCallLineRangeLabel(makeCall('3', 'read_file', { startLine: '12', endLine: '30' })), '#L12-30');
    assert.equal(extractCallLineRangeLabel(makeCall('4', 'read_file', { path: 'a.ts' })), null);

    assert.equal(summarizeFallbackCommand(makeCall('5', 'run_command', { CommandLine: 'cd /repo/app && pytest -q tests/spec.py' })), 'pytest -q tests/spec.py');
    assert.equal(summarizeFallbackCommand(makeCall('6', 'bash', { cmd: 'cd "/dir with spaces" && npm run build\n  --watch' })), 'npm run build --watch');
    const longCmd = summarizeFallbackCommand(makeCall('7', 'bash', { command: 'python3 scripts/very_long_pipeline_runner.py --flag-alpha --flag-beta' }));
    assert.ok(longCmd.length <= 48 && longCmd.endsWith('…'));

    const d1 = describeStepCall(makeCall('8', 'read_file', { path: 'src/spec.py' }));
    const d2 = describeStepCall(makeCall('9', 'run_command', { command: 'cd /repo && pytest' }));
    const d3 = describeStepCall(makeCall('10', 'update_focus', { focus: 'Ignored plan call' }));
    assert.equal(formatConciseTargetHint([d3, d1, d2, d1]), 'spec.py, pytest');
    assert.equal(formatConciseTargetHint([d3]), null);

    const dCmdSummary = describeStepCall({ ...makeCall('11', 'run_command', { CommandLine: 'mkdir -p a/b' }), summary: 'Prepare output directories' });
    assert.equal(formatSemanticGroupHint([d3, d1, d2, dCmdSummary]), 'spec.py · Prepare output directories');
    assert.equal(formatSemanticGroupHint([d2]), null);
  });

  it('formats elapsed durations and renders GroupElapsedClock cleanly under SSR', async () => {
    ensureTsxHooks();
    const { GroupElapsedClock, formatElapsedClockDuration } = await import('../src/features/chat/GroupElapsedClock.tsx');

    assert.equal(formatElapsedClockDuration(4200), '4s');
    assert.equal(formatElapsedClockDuration(128_000), '2m 8s');
    assert.equal(formatElapsedClockDuration(3_725_000), '1h 2m 5s');

    const invalidHtml = renderToStaticMarkup(createElement(GroupElapsedClock, { startedAt: 'not-a-date' }));
    assert.equal(invalidHtml, '');

    const startedAt = new Date(Date.now() - 128_000).toISOString();
    const validHtml = renderToStaticMarkup(createElement(GroupElapsedClock, { startedAt, className: 'extra-clock' }));
    assert.match(validHtml, /data-testid="tool-group-elapsed"/);
    assert.match(validHtml, /font-variant-numeric:\s*tabular-nums/);
    assert.match(validHtml, /extra-clock/);
    assert.match(validHtml, />2m [789]s</);
  });

  it('satisfies <=500L, <=50L/fn, CC<=10, erasableSyntaxOnly, and D7 clean paths on owned files', () => {
    const ownedFiles = [
      { abs: path.join(WEB_UI_SRC, 'features/chat/GroupElapsedClock.tsx'), rel: 'features/chat/GroupElapsedClock.tsx', isTest: false },
      { abs: path.join(WEB_UI_SRC, 'features/chat/turnSegmentCoalescer.ts'), rel: 'features/chat/turnSegmentCoalescer.ts', isTest: false },
      { abs: path.join(WEB_UI_SRC, 'features/chat/chatVirtualRows.ts'), rel: 'features/chat/chatVirtualRows.ts', isTest: false },
      { abs: path.join(WEB_UI_ROOT, 'tests/turn-segment-coalescer.test.ts'), rel: 'tests/turn-segment-coalescer.test.ts', isTest: true },
    ];
    for (const file of ownedFiles) {
      const text = fs.readFileSync(file.abs, 'utf8');
      const lines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= 500, `${file.rel} (${lines}L) exceeds 500L`);
      assert.equal(/\/Users\//.test(text), false, `D7 leak in ${file.rel}`);
      const sf = ts.createSourceFile(file.rel, text, ts.ScriptTarget.Latest, true, file.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (n: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(n), false, `Enum disallowed in ${file.rel}`);
        assert.equal(ts.isParameterPropertyDeclaration(n, n.parent), false, `Param prop disallowed in ${file.rel}`);
        if (!file.isTest && FUNCTION_KINDS.has(n.kind)) {
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `Function > 50L in ${file.rel}:${start + 1} (${end - start + 1}L)`);
          const cc = calcCC(n);
          assert.ok(cc <= 10, `CC ${cc} > 10 in ${file.rel}:${start + 1}`);
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
