/**
 * Purpose: Regression & unit tests for Track T142 (B1 fake session chip guard + 1.1 collapsed runtime rotation & 3s shimmer).
 * Context: Verifies tool-step whitelist/blacklist, missing-conversation toast guard, zh-CN live descriptors, mergeLiveLoneStep rotation/preemption/freeze, CSS shimmer/reduced-motion/tokens, and AST budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t142-collapsed-live-rotation-and-chip-guard.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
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
import {
  resolveLiveActionTitle,
  resolveLiveActionTitlesZh,
  resolvePrimaryLiveActionZh,
} from '../src/features/chat/liveActionTitle.ts';
import {
  LIVE_ROTATION_INTERVAL_MS,
  createLiveTurnTicker,
  resolveLiveTurnRotationPlan,
} from '../src/features/chat/liveTurnProcessStore.ts';
import { extractSessionDeepLinks } from '../src/features/chat/sessionDeepLinkChips.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  HistoricalToolCall,
  NormalizedToolCall,
  RegisteredPartnerRecord,
  TurnTrajectorySegment,
} from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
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

function makeCall(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  status: NormalizedToolCall['status'] = 'running',
  extra: Partial<HistoricalToolCall> = {},
): HistoricalToolCall {
  return {
    toolCallId: id,
    canonicalName: extra.canonicalName ?? toolName,
    kind: extra.kind ?? 'native',
    toolName,
    arguments: args,
    status,
    ...extra,
  };
}

function makeTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds-t142',
    turnId: 'turn-t142-1',
    partnerId: 'lead-orchestrator',
    conversationId: 'conv_main_1',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-13T04:00:00.000Z',
    updatedAt: '2026-12-13T04:00:01.000Z',
    ...overrides,
  };
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))) return;
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) {
        cc += 1;
      }
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

describe('T142 B1-1: Session deep-link tool whitelist & fixture suppression', () => {
  it('blocks file, search, and shell tool-step objects mentioning conv_abc across name/toolName/tool shapes', () => {
    const blockedNames = [
      'read_file', 'view_file', 'edit_file', 'write_file', 'replace', 'replace_match',
      'insert', 'grep_search', 'ffgrep', 'find_by_name', 'fffind', 'list_dir',
      'run_command', 'bash', 'terminal',
    ];
    for (const tool of blockedNames) {
      assert.deepEqual(
        extractSessionDeepLinks({ toolName: tool, output: 'See conv_abc and /chat/conv_xyz' }),
        [],
        `Expected ${tool} (toolName) to be blocked`,
      );
      assert.deepEqual(
        extractSessionDeepLinks({ name: tool, arguments: { targetConversationId: 'conv_abc' }, output: 'conversationId: "conv_def"' }),
        [],
        `Expected ${tool} (name) to be blocked`,
      );
      assert.deepEqual(
        extractSessionDeepLinks({ tool: `mcp__fs__${tool}`, result: { conversationId: 'conv_abc' } }),
        [],
        `Expected mcp__fs__${tool} (tool) to be blocked`,
      );
    }
    assert.deepEqual(extractSessionDeepLinks({ toolName: 'unknown_tool', output: 'conv_abc' }), []);
  });

  it('allows cross-session dispatch/peer/session tools and preserves plain-string/non-tool-record compatibility', () => {
    const allowedTools = [
      'mbot_dispatch_conversation', 'dispatch_cross_conversation', 'send_to_peer',
      'send_to_session', 'dispatch_job', 'mbot_spawn_harness', 'spawn_harness', 'open_session',
    ];
    for (const tool of allowedTools) {
      const chips = extractSessionDeepLinks({
        toolName: tool,
        output: { conversationId: 'conv_real_42', title: `Via ${tool}` },
      });
      assert.deepEqual(chips.map((c) => c.conversationId), ['conv_real_42'], `Expected ${tool} to extract conv_real_42`);
    }

    const mcpAllowed = extractSessionDeepLinks({
      name: 'mcp__mbot-runtime__dispatch_cross_conversation',
      output: { targetConversationId: 'conv_mcp_9' },
    });
    assert.deepEqual(mcpAllowed.map((c) => c.conversationId), ['conv_mcp_9']);

    const fromPlainString = extractSessionDeepLinks('Opened /chat/conv_alpha and conv_beta', { excludeConversationId: 'conv_beta' });
    assert.deepEqual(fromPlainString.map((c) => c.conversationId), ['conv_alpha']);

    const fromPlainRecord = extractSessionDeepLinks({ conversationId: 'conv_plain_1', title: 'Direct' });
    assert.deepEqual(fromPlainRecord.map((c) => c.conversationId), ['conv_plain_1']);
  });
});

describe('T142 B1-2: Known-conversation filtering & missing-conversation toast guard', () => {
  it('filters chips by known conversations in InterleavedTurnSegments SSR and guards 404/missing clicks with toast', async (t) => {
    ensureTsxHooks();
    const [{ clearAllToasts, getToastSnapshot }, {
      InterleavedTurnSegments,
      filterChipsByKnownConversations,
      openSessionDeepLinkChip,
    }] = await Promise.all([
      import('../src/components/ui/Toast.tsx'),
      import('../src/features/chat/InterleavedTurnSegments.tsx'),
    ]);

    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(async () => {
      clearAllToasts();
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });

    const convMain: ConversationRecord = {
      id: 'conv_origin_142', kind: 'dm', title: 'Origin', replyMode: 'all', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: 'conv_origin_142', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-13T04:00:00Z', updatedAt: '2026-12-13T04:00:00Z',
    };
    const convKnown: ConversationRecord = { ...convMain, id: 'conv_known_142', title: 'Known Session' };
    const partner: RegisteredPartnerRecord = {
      partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-13T04:00:00Z',
    };

    let knownServerGone = false;
    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok([partner]);
      if (p === '/api/conversations') return ok([convMain, convKnown]);
      if (p === '/api/conversations/conv_origin_142') return ok({ ...convMain, pendingPermissions: [], activeTurns: [] });
      if (p === '/api/conversations/conv_known_142') {
        if (knownServerGone) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }), { status: 404 });
        }
        return ok({ ...convKnown, pendingPermissions: [], activeTurns: [] });
      }
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class { addEventListener(): void {} close(): void {} };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4312');
    await daemonStore.selectConversation('conv_origin_142');
    assert.equal(daemonStore.getState().activeConversationId, 'conv_origin_142');

    // Pure helper keeps chips when conversations list is empty, filters when populated
    const sampleChips = [
      { conversationId: 'conv_known_142', label: 'Known', href: '/chat/conv_known_142' },
      { conversationId: 'conv_missing_142', label: 'Missing', href: '/chat/conv_missing_142' },
    ];
    assert.equal(filterChipsByKnownConversations(sampleChips, []).length, 2);
    assert.deepEqual(filterChipsByKnownConversations(sampleChips, [convKnown]).map((c) => c.conversationId), ['conv_known_142']);

    const callsById: Record<string, NormalizedToolCall> = {
      'tc-known': makeCall('tc-known', 'mbot_dispatch_conversation', { conversationId: 'conv_known_142' }, 'completed', { output: { conversationId: 'conv_known_142', title: 'Known Target' } }),
      'tc-missing': makeCall('tc-missing', 'send_to_session', { conversationId: 'conv_missing_142' }, 'completed', { output: { conversationId: 'conv_missing_142', title: 'Ghost Session' } }),
      'tc-read': makeCall('tc-read', 'read_file', { path: 't122.test.ts' }, 'completed', { output: 'conv_abc /chat/conv_fake_999' }),
    };
    const segments: TurnTrajectorySegment[] = [
      { kind: 'tools', callIds: ['tc-known', 'tc-missing', 'tc-read'], startedAt: '2026-12-13T04:00:00Z', updatedAt: '2026-12-13T04:00:02Z' },
    ];
    const html = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments,
      toolCallsById: callsById,
      conversationId: 'conv_origin_142',
    }));
    assert.match(html, /data-conversation-id="conv_known_142"/);
    assert.equal(html.includes('conv_missing_142'), false);
    assert.equal(html.includes('conv_abc'), false);
    assert.equal(html.includes('conv_fake_999'), false);

    // Clicking missing conversation shows toast without switching activeConversationId
    clearAllToasts();
    const missingOk = await openSessionDeepLinkChip('conv_missing_142');
    assert.equal(missingOk, false);
    assert.equal(daemonStore.getState().activeConversationId, 'conv_origin_142');
    assert.ok(getToastSnapshot().some((item) => item.title === '会话不存在或尚未同步'));

    // Clicking conversation that disappeared on server (404) shows toast without switching
    clearAllToasts();
    knownServerGone = true;
    const staleOk = await openSessionDeepLinkChip('conv_known_142');
    assert.equal(staleOk, false);
    assert.equal(daemonStore.getState().activeConversationId, 'conv_origin_142');
    assert.ok(getToastSnapshot().some((item) => item.title === '会话不存在或尚未同步'));

    // Clicking valid conversation succeeds and switches
    clearAllToasts();
    knownServerGone = false;
    const validOk = await openSessionDeepLinkChip('conv_known_142');
    assert.equal(validOk, true);
    assert.equal(daemonStore.getState().activeConversationId, 'conv_known_142');
  });
});

describe('T142 1.1-1: zh-CN live action descriptors', () => {
  it('formats zh-CN descriptors for commands, reads, edits, searches, MCP, subagents, and multi-tool arrays', () => {
    assert.equal(resolvePrimaryLiveActionZh([]), null);
    assert.equal(resolvePrimaryLiveActionZh([makeCall('1', 'run_command', { CommandLine: 'npm test' })]), '正在运行 npm test…');
    assert.equal(resolvePrimaryLiveActionZh([makeCall('2', 'read_file', { path: 'src/App.tsx' })]), '正在读取 App.tsx…');
    assert.equal(resolvePrimaryLiveActionZh([makeCall('3', 'replace', { filePath: 'src/features/chat/Bar.tsx' })]), '正在修改 Bar.tsx…');
    assert.equal(resolvePrimaryLiveActionZh([makeCall('4', 'ffgrep', { Query: 'mergeLiveLoneStep' })]), '正在搜索 mergeLiveLoneStep…');
    assert.equal(resolvePrimaryLiveActionZh([makeCall('5', 'update_steps', {})]), '正在更新步骤…');
    assert.equal(
      resolvePrimaryLiveActionZh([makeCall('6', 'codemode', {}, 'running', { kind: 'mcp', serverName: 'mbot-runtime', canonicalName: 'mcp__mbot-runtime__codemode' })]),
      '正在调用 mbot-runtime · codemode…',
    );

    const nestedSubagent = makeCall('sub-1', 'invoke_subagent', { Role: 'lead-code' }, 'running', {
      subagent: {
        subagentType: 'lead-code',
        status: 'running',
        toolCalls: [
          { toolCallId: 'c1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { path: 'a.ts' }, status: 'completed' },
          { toolCallId: 'c2', canonicalName: 'edit_file', kind: 'native', toolName: 'edit_file', arguments: { file_path: 'src/liveActionTitle.ts' }, status: 'running' },
        ],
      },
    });
    assert.equal(resolvePrimaryLiveActionZh([nestedSubagent]), 'lead-code · 正在修改 liveActionTitle.ts…');
    assert.equal(resolveLiveActionTitle([nestedSubagent]), 'lead-code · Editing liveActionTitle.ts…');

    const concurrent = resolveLiveActionTitlesZh([
      makeCall('a', 'read_file', { path: 'a.ts' }),
      makeCall('b', 'run_command', { command: 'npm run typecheck' }),
      makeCall('c', 'read_file', { path: 'done.ts' }, 'completed'),
    ]);
    assert.deepEqual(concurrent, ['正在运行 npm run typecheck…', '正在读取 a.ts…']);
  });
});

describe('T142 1.1-2: mergeLiveLoneStep rotation, preemption, thinking gap & freeze', () => {
  it('rotates ~3.1s, preempts immediately on new tool, rotates during thinking gaps, and freezes without timer leaks', () => {
    assert.ok(LIVE_ROTATION_INTERVAL_MS >= 3000 && LIVE_ROTATION_INTERVAL_MS <= 3200);

    let nextTimerId = 1;
    const activeTimers = new Map<number, () => void>();
    let tickRenderCount = 0;
    const ticker = createLiveTurnTicker({
      intervalMs: LIVE_ROTATION_INTERVAL_MS,
      scheduleInterval: (fn) => {
        const id = nextTimerId++;
        activeTimers.set(id, fn);
        return id;
      },
      clearIntervalFn: (id) => {
        activeTimers.delete(id as number);
      },
      onTick: () => { tickRenderCount += 1; },
    });

    // 1. Collapsed running turn with 1 active read_file tool
    const turnRead = makeTurn({
      toolCallOrder: ['tc-1'],
      toolCalls: { 'tc-1': makeCall('tc-1', 'read_file', { path: 'src/index.ts' }, 'running') },
    });
    const plan1 = resolveLiveTurnRotationPlan(turnRead, false, '前端架构师');
    assert.equal(plan1.phase, 'tool');
    assert.deepEqual(plan1.frames, ['正在读取 index.ts…', '执行中 · 读了 1 个文件']);
    assert.equal(ticker.prepareRender(plan1), '正在读取 index.ts…');
    ticker.syncTimer(plan1);
    assert.equal(activeTimers.size, 1);

    // Fire interval tick -> rotates to cumulative summary
    const [firstTimerFn] = activeTimers.values();
    firstTimerFn();
    assert.equal(tickRenderCount, 1);
    assert.equal(ticker.prepareRender(plan1), '执行中 · 读了 1 个文件');

    // 2. Immediate preemption when a new tool starts while showing summary (index === 1)
    const turnCmd = makeTurn({
      toolCallOrder: ['tc-1', 'tc-2'],
      toolCalls: {
        'tc-1': makeCall('tc-1', 'read_file', { path: 'src/index.ts' }, 'completed'),
        'tc-2': makeCall('tc-2', 'run_command', { command: 'npm test' }, 'running'),
      },
    });
    const plan2 = resolveLiveTurnRotationPlan(turnCmd, false, '前端架构师');
    assert.deepEqual(plan2.frames, ['正在运行 npm test…', '执行中 · 读了 1 个文件 · 运行 1 条命令']);
    assert.equal(ticker.prepareRender(plan2), '正在运行 npm test…');
    assert.equal(ticker.getIndex(), 0);
    ticker.syncTimer(plan2);
    assert.equal(activeTimers.size, 1);

    // 3. Inter-tool thinking gap rotates '正在思考下一步…' with cumulative summary
    const turnThinkingGap = makeTurn({
      toolCallOrder: ['tc-1', 'tc-2'],
      toolCalls: {
        'tc-1': makeCall('tc-1', 'read_file', { path: 'src/index.ts' }, 'completed'),
        'tc-2': makeCall('tc-2', 'run_command', { command: 'npm test' }, 'completed'),
      },
    });
    const gapPlan = resolveLiveTurnRotationPlan(turnThinkingGap, false, '前端架构师');
    assert.equal(gapPlan.phase, 'thinking');
    assert.deepEqual(gapPlan.frames, ['正在思考下一步…', '执行中 · 读了 1 个文件 · 运行 1 条命令']);
    assert.equal(ticker.prepareRender(gapPlan), '正在思考下一步…');
    ticker.syncTimer(gapPlan);
    const [gapTimerFn] = activeTimers.values();
    gapTimerFn();
    assert.equal(ticker.prepareRender(gapPlan), '执行中 · 读了 1 个文件 · 运行 1 条命令');

    // 4. Expanding freezes immediately on static summary and clears active timers
    const expandedPlan = resolveLiveTurnRotationPlan(turnCmd, true, '前端架构师');
    assert.equal(expandedPlan.isLive, false);
    assert.deepEqual(expandedPlan.frames, ['执行中 · 读了 1 个文件 · 运行 1 条命令']);
    assert.equal(ticker.prepareRender(expandedPlan), '执行中 · 读了 1 个文件 · 运行 1 条命令');
    ticker.syncTimer(expandedPlan);
    assert.equal(activeTimers.size, 0);

    // 5. Settling turn freezes immediately on static summary and clears active timers
    ticker.syncTimer(plan2);
    assert.equal(activeTimers.size, 1);
    const settledPlan = resolveLiveTurnRotationPlan({ ...turnCmd, status: 'completed' }, false, '前端架构师');
    assert.equal(settledPlan.isLive, false);
    assert.equal(ticker.prepareRender(settledPlan), '执行过程 · 读了 1 个文件 · 运行 1 条命令');
    ticker.syncTimer(settledPlan);
    assert.equal(activeTimers.size, 0);

    ticker.dispose();
    assert.equal(activeTimers.size, 0);
  });

  it('renders LiveTurnProcessBar SSR with shimmer when collapsed+running and static without shimmer when expanded/settled', async () => {
    ensureTsxHooks();
    const { LiveTurnProcessBar } = await import('../src/features/chat/LiveTurnProcessBar.tsx');

    const activeTurn = makeTurn({
      partnerId: 'frontend-arch',
      toolCallOrder: ['tc-1'],
      toolCalls: { 'tc-1': makeCall('tc-1', 'read_file', { path: 'src/index.ts' }, 'running') },
    });

    const collapsedHtml = renderToStaticMarkup(createElement(LiveTurnProcessBar, {
      turn: activeTurn,
      expanded: false,
      partnerName: '前端架构师',
    }));
    assert.match(collapsedHtml, /正在读取 index\.ts…/);
    assert.match(collapsedHtml, /title="执行中 · 读了 1 个文件"/);
    assert.match(collapsedHtml, /mbot-shimmer-text-shine/);
    assert.match(collapsedHtml, /mbot-live-process__ticker/);

    const expandedHtml = renderToStaticMarkup(createElement(LiveTurnProcessBar, {
      turn: activeTurn,
      expanded: true,
      partnerName: '前端架构师',
    }));
    assert.match(expandedHtml, /执行中 · 读了 1 个文件/);
    assert.equal(expandedHtml.includes('mbot-shimmer-text-shine'), false);

    const settledHtml = renderToStaticMarkup(createElement(LiveTurnProcessBar, {
      turn: { ...activeTurn, status: 'completed' },
      expanded: false,
      partnerName: '前端架构师',
    }));
    assert.match(settledHtml, /执行过程 · 读了 1 个文件/);
    assert.equal(settledHtml.includes('mbot-shimmer-text-shine'), false);
  });
});

describe('T142 1.1-3: CSS shimmer, reduced-motion, zero backdrop-filter, token parity & AST budgets', () => {
  it('verifies processDrawer.css ticker transition, 3s shimmer, reduced-motion, mobile ellipsis, and 100% defined tokens', () => {
    const css = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/processDrawer.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');

    assert.doesNotMatch(css, /backdrop-filter/i);
    assert.doesNotMatch(css, /-webkit-overflow-scrolling/i);
    assert.match(css, /120ms\s+cubic-bezier\(0\.32,\s*0\.72,\s*0,\s*1\)/);
    assert.match(css, /@keyframes\s+mbot-shimmer-text-shine/);
    assert.match(css, /\.mbot-shimmer-text-shine\s*\{[\s\S]*?animation:\s*mbot-shimmer-text-shine\s+3s\s+linear\s+infinite/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.mbot-shimmer-text-shine\s*\{[\s\S]*?animation:\s*none/);
    assert.match(css, /\.mbot-live-process__ticker\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;[\s\S]*?text-overflow:\s*ellipsis;/);

    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const match of css.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
      assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in processDrawer.css`);
    }
  });

  it('enforces line caps, <= 50L functions, CC <= 10, erasableSyntaxOnly, and D7 clean paths on all owned files', () => {
    const caps: ReadonlyArray<readonly [string, number]> = [
      ['features/chat/sessionDeepLinkChips.ts', 120],
      ['features/chat/InterleavedTurnSegments.tsx', 480],
      ['features/chat/liveActionTitle.ts', 500],
      ['features/chat/liveTurnProcessStore.ts', 500],
      ['features/chat/LiveTurnProcessBar.tsx', 500],
      ['features/chat/processDrawer.css', 500],
    ];
    for (const [rel, cap] of caps) {
      const text = fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8');
      const lines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= cap, `${rel} (${lines}L) exceeds ${cap}L`);
      assert.equal(/\/Users\//.test(text), false, `D7 leak in ${rel}`);
      if (rel.endsWith('.css')) continue;

      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (n: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(n), false, `Disallowed enum in ${rel}`);
        assert.equal(ts.isParameterPropertyDeclaration(n, n.parent), false, `Disallowed constructor param property in ${rel}`);
        if (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `Function > 50L in ${rel}:${start + 1} (${end - start + 1}L)`);
          const cc = calcCyclomaticComplexity(n);
          assert.ok(cc <= 10, `CC ${cc} > 10 in ${rel}:${start + 1}`);
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
