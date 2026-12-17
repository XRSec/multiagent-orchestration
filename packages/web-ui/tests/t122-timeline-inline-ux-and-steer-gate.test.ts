/**
 * Purpose: Regression & unit tests for T122 Timeline Inline UX (AskUserQuestion, deep-link chips, optimistic turn-start, checklist auto-dismiss) and Steer Capability Gate.
 * Context: Verifies Orca #65359/#65468, T3Code #54198, Cindy #15169/#15026, and Paseo #13058 contracts via Node >= 22.18 test runner.
 * Exports/Usage: Executed via `node --import tsx --test tests/t122-timeline-inline-ux-and-steer-gate.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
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
import {
  extractAskQuestionAnswer,
  extractAskQuestionPreview,
  extractAskQuestionSummary,
  isAskQuestionTool,
} from '../src/features/chat/askQuestionTimeline.ts';
import {
  buildSessionDeepLinkHref,
  extractSessionDeepLinks,
} from '../src/features/chat/sessionDeepLinkChips.ts';
import {
  canOptimisticallySteer,
  doesHarnessSupportSteer,
  isSlashCommandDraft,
  resolveEffectiveDeliveryMode,
  resolveRunningTurnId,
} from '../src/features/composer/steerCapabilityGate.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  NormalizedToolCall,
  RegisteredPartnerRecord,
  TurnTrajectorySegment,
} from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');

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
  output?: unknown,
): NormalizedToolCall {
  return { toolCallId: id, canonicalName: toolName, kind: 'native', toolName, arguments: args, status, ...(output !== undefined ? { output } : {}) };
}

function makeTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds-t122',
    turnId: 'turn-t122-1',
    partnerId: 'lead-orchestrator',
    conversationId: 'conv-main',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:00:01.000Z',
    ...overrides,
  };
}

describe('T122-1: AskUserQuestion preview & inline answer extraction + SSR rendering', () => {
  it('extracts preview from both { questions: [...] } and { question } shapes', () => {
    const multi = makeCall('tc-q1', 'AskUserQuestion', {
      questions: [
        { question: 'Which database should we target?', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
        { question: 'Enable migrations?', options: ['Yes', 'No'] },
      ],
    });
    assert.equal(isAskQuestionTool(multi), true);
    assert.equal(extractAskQuestionPreview(multi), 'Which database should we target? (+1)');

    const single = makeCall('tc-q2', 'ask_question', { question: 'Deploy to staging now?' });
    assert.equal(extractAskQuestionPreview(single), 'Deploy to staging now?');
    assert.equal(extractAskQuestionPreview(makeCall('tc-r1', 'read_file', { path: 'a.ts' })), null);
  });

  it('extracts selected answers from JSON, A1 strings, and Claude quoted answer outputs', () => {
    const jsonOut = makeCall('tc-a1', 'AskUserQuestion', { question: 'Database?' }, 'completed', '{"answers":{"Database?":"PostgreSQL"}}');
    assert.equal(extractAskQuestionAnswer(jsonOut), 'PostgreSQL');

    const a1Out = makeCall('tc-a2', 'ask_question', { question: 'Scope?' }, 'completed', 'A1: Wave 3B\nA2: Enable strict mode');
    assert.equal(extractAskQuestionAnswer(a1Out), 'Wave 3B · Enable strict mode');

    const ccOut = makeCall('tc-a3', 'AskUserQuestion', { question: 'Target?' }, 'completed', 'User has answered your questions: "Target?"="Production"');
    assert.equal(extractAskQuestionAnswer(ccOut), 'Production');

    const pendingOut = makeCall('tc-a4', 'ask_question', { question: 'Pending?' }, 'running', 'A1: ignored');
    assert.equal(extractAskQuestionAnswer(pendingOut), null);

    const summary = extractAskQuestionSummary(jsonOut);
    assert.equal(summary?.questionPreview, 'Database?');
    assert.equal(summary?.answerText, 'PostgreSQL');
  });

  it('renders question preview in collapsed fold trigger and inline answer pill in InterleavedTurnSegments SSR', async () => {
    ensureTsxHooks();
    const { InterleavedTurnSegments } = await import('../src/features/chat/InterleavedTurnSegments.tsx');
    const askCall = makeCall(
      'tc-ask',
      'AskUserQuestion',
      { questions: [{ question: 'Use SQLite FTS5 or external engine?', options: [{ label: 'SQLite FTS5' }] }] },
      'completed',
      { answers: { 'Use SQLite FTS5 or external engine?': 'SQLite FTS5' } },
    );
    const segments: TurnTrajectorySegment[] = [{ kind: 'tools', callIds: ['tc-ask'], startedAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:05Z' }];

    const collapsedHtml = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments,
      toolCallsById: { 'tc-ask': askCall },
      conversationId: 'conv-main',
      flatTools: false,
    }));
    assert.match(collapsedHtml, /询问：Use SQLite FTS5 or external engine\?/);
    assert.match(collapsedHtml, /data-testid="ask-question-answer"/);
    assert.match(collapsedHtml, /SQLite FTS5/);

    const flatHtml = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments,
      toolCallsById: { 'tc-ask': askCall },
      conversationId: 'conv-main',
      flatTools: true,
    }));
    assert.match(flatHtml, /data-testid="ask-question-preview"/);
    assert.match(flatHtml, /data-testid="ask-question-answer"/);
  });
});

describe('T122-2: Session deep-link chips (/chat/:convId) + URL safety', () => {
  it('extracts safe /chat/:convId deep-link chips and excludes unsafe or current-session IDs', () => {
    assert.equal(buildSessionDeepLinkHref('conv_abc 123'), null);
    assert.equal(buildSessionDeepLinkHref('../secret'), null);
    assert.equal(buildSessionDeepLinkHref('javascript:alert(1)'), null);
    assert.equal(buildSessionDeepLinkHref('conv_sub:1'), '/chat/conv_sub%3A1');

    const dispatchCall = makeCall('tc-d1', 'mbot_dispatch_conversation', { partnerId: 'qa-bot', title: 'Audit Wave 3B' }, 'completed', {
      conversationId: 'conv_worker_42',
      dispatches: [{ partnerId: 'qa-bot', action: 'woken' }],
    });
    const chips = extractSessionDeepLinks(dispatchCall, { excludeConversationId: 'conv_main' });
    assert.equal(chips.length, 1);
    assert.equal(chips[0].conversationId, 'conv_worker_42');
    assert.equal(chips[0].href, '/chat/conv_worker_42');
    assert.match(chips[0].label, /Audit Wave 3B/);

    const fromText = extractSessionDeepLinks('Dispatched to /chat/conv_alpha and conv_self; see conv_alpha again.', {
      excludeConversationId: 'conv_self',
    });
    assert.deepEqual(fromText.map((c) => c.conversationId), ['conv_alpha']);
  });

  it('ignores source file paths under features/chat/*.ts(x), code extensions, and TS type declarations (A-84)', () => {
    assert.equal(buildSessionDeepLinkHref('MarkdownContent.tsx'), null);
    assert.equal(buildSessionDeepLinkHref('ScopeMessageStream.tsx'), null);
    assert.equal(buildSessionDeepLinkHref('string'), null);
    assert.equal(buildSessionDeepLinkHref('conv_helper.ts'), null);
    assert.equal(buildSessionDeepLinkHref('conv_demo.tsx'), null);
    assert.equal(buildSessionDeepLinkHref('conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f'), '/chat/conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f');

    const noisyCodeTool = makeCall(
      'tc-code-read',
      'read_file',
      { path: 'packages/web-ui/src/features/chat/MarkdownContent.tsx' },
      'completed',
      [
        'packages/web-ui/src/features/chat/ScopeMessageStream.tsx',
        'packages/web-ui/src/features/chat/chatUnreadDivider.ts',
        'packages/web-ui/src/features/chat/conv_fixture.tsx',
        'interface Props { conversationId: string; targetConversationId?: string; conversation_id: number; }',
        'const x = { conversationId: props.id, conversation_id: row.id };',
      ].join('\n'),
    );
    assert.deepEqual(extractSessionDeepLinks(noisyCodeTool), []);

    const mixedText = 'Edited src/features/chat/MessageActionBar.tsx (conversationId: string); opened https://mbot.local/chat/conv_real_88';
    const mixedChips = extractSessionDeepLinks(mixedText);
    assert.deepEqual(mixedChips.map((c) => c.conversationId), ['conv_real_88']);
    assert.equal(mixedChips[0].href, '/chat/conv_real_88');
  });

  it('renders clickable session deep-link chips inside InterleavedTurnSegments SSR', async () => {
    ensureTsxHooks();
    const { InterleavedTurnSegments } = await import('../src/features/chat/InterleavedTurnSegments.tsx');
    const dispatchCall = makeCall('tc-disp', 'send_to_session', { conversationId: 'conv_target_9' }, 'completed', {
      conversationId: 'conv_target_9',
      title: 'Worker Session',
    });
    const segments: TurnTrajectorySegment[] = [{ kind: 'tools', callIds: ['tc-disp'], startedAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:02Z' }];
    const html = renderToStaticMarkup(createElement(InterleavedTurnSegments, {
      segments,
      toolCallsById: { 'tc-disp': dispatchCall },
      conversationId: 'conv_origin_1',
    }));
    assert.match(html, /data-testid="session-deeplink-chip"/);
    assert.match(html, /href="\/chat\/conv_target_9"/);
    assert.match(html, /Worker Session/);
  });
});

describe('T122-3: Optimistic partner-nickname turn-start status in LiveTurnProcessBar', () => {
  it('shows partner nickname 正在思考… before first thought/tool step arrives and switches once active', async () => {
    ensureTsxHooks();
    const {
      LiveTurnProcessBar,
      formatLiveTurnBarLabel,
      isOptimisticTurnStart,
    } = await import('../src/features/chat/LiveTurnProcessBar.tsx');

    const freshTurn = makeTurn({ partnerId: 'frontend-arch' });
    assert.equal(isOptimisticTurnStart(freshTurn), true);
    assert.equal(formatLiveTurnBarLabel(freshTurn, '前端架构师'), '前端架构师 正在思考…');

    const freshHtml = renderToStaticMarkup(createElement(LiveTurnProcessBar, {
      turn: freshTurn,
      expanded: false,
      partnerName: '前端架构师',
    }));
    assert.match(freshHtml, /前端架构师 正在思考…/);
    assert.match(freshHtml, /data-turn-phase="starting"/);

    const activeTurn = makeTurn({
      partnerId: 'frontend-arch',
      toolCallOrder: ['tc-1'],
      toolCalls: { 'tc-1': makeCall('tc-1', 'read_file', { path: 'src/index.ts' }, 'running') },
    });
    assert.equal(isOptimisticTurnStart(activeTurn), false);
    assert.equal(formatLiveTurnBarLabel(activeTurn, '前端架构师'), '执行中 · 读了 1 个文件');

    const activeHtml = renderToStaticMarkup(createElement(LiveTurnProcessBar, {
      turn: activeTurn,
      expanded: false,
      partnerName: '前端架构师',
    }));
    assert.match(activeHtml, /title="执行中 · 读了 1 个文件"/);

    const processCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/processDrawer.css'), 'utf8');
    assert.match(processCss, /\.mbot-settled-summary__toggle\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/);
    assert.match(processCss, /\.mbot-settled-summary__label\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?text-overflow:\s*ellipsis;/);
    const mobileCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/chatMobile.css'), 'utf8');
    assert.match(mobileCss, /:root\s+\.mbot-settled-summary__toggle\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/);
  });
});

describe('T122-4: Auto-dismiss finished checklist when next turn starts (Orca #65468)', () => {
  it('dismisses completed/skipped prior-turn checklists on next turn start while keeping active checklists visible', async () => {
    ensureTsxHooks();
    const { LiveChecklistDock, shouldShowChecklistDock } = await import('../src/features/composer/LiveChecklistDock.tsx');

    assert.equal(
      shouldShowChecklistDock(
        { visible: true, turnId: 'turn-1', steps: [{ status: 'done' }, { status: 'skipped' }] },
        'turn-2',
        true,
      ),
      false,
    );
    assert.equal(
      shouldShowChecklistDock(
        {
          visible: true,
          completedSteps: 1,
          totalSteps: 1,
          queueDepth: 0,
          rows: [{ id: 'tool:turn-1:c1', partnerId: 'alpha', label: 'read_file', status: 'completed' }],
        },
        'turn-2',
        true,
      ),
      false,
    );
    assert.equal(
      shouldShowChecklistDock(
        { visible: true, turnId: 'turn-2', steps: [{ status: 'done' }, { status: 'running' }] },
        'turn-2',
        true,
      ),
      true,
    );
    assert.equal(
      shouldShowChecklistDock(
        { visible: true, turnId: 'turn-1', steps: [{ status: 'done' }] },
        'turn-1',
        false,
      ),
      true,
    );

    const hiddenDockHtml = renderToStaticMarkup(createElement(LiveChecklistDock, {
      state: {
        visible: true,
        completedSteps: 1,
        totalSteps: 1,
        queueDepth: 0,
        rows: [{ id: 'tool:turn-1:c1', partnerId: 'alpha', label: 'read_file', status: 'completed' }],
      },
      hasRunningTurn: true,
      activeTurnId: 'turn-2',
      expanded: true,
      onToggleExpand: () => undefined,
    }));
    assert.match(hiddenDockHtml, /mbot-checklist-dock--hidden/);
    assert.match(hiddenDockHtml, /aria-hidden="true"/);
  });
});

describe('T122-5: Steer capability & slash-command gate (Paseo #13058)', () => {
  it('gates optimistic steer on slash commands, harness steer support, and activeTurnId', () => {
    assert.equal(doesHarnessSupportSteer('claude-code'), true);
    assert.equal(doesHarnessSupportSteer('agy'), false);
    assert.equal(isSlashCommandDraft('/compact'), true);
    assert.equal(isSlashCommandDraft('  /btw check status'), true);
    assert.equal(isSlashCommandDraft('Please check /etc/hosts'), false);

    assert.equal(canOptimisticallySteer({ draftText: 'continue', isRunning: true, supportsSteer: true, activeTurnId: 'turn-1' }), true);
    assert.equal(canOptimisticallySteer({ draftText: '/compact', isRunning: true, supportsSteer: true, activeTurnId: 'turn-1' }), false);
    assert.equal(canOptimisticallySteer({ draftText: 'continue', isRunning: true, supportsSteer: false, activeTurnId: 'turn-1' }), false);
    assert.equal(canOptimisticallySteer({ draftText: 'continue', isRunning: true, supportsSteer: true, activeTurnId: '' }), false);
    assert.equal(canOptimisticallySteer({ draftText: 'continue', isRunning: false, supportsSteer: true, activeTurnId: 'turn-1' }), false);

    assert.equal(resolveEffectiveDeliveryMode({ draftText: '/btw hi', isRunning: true, supportsSteer: true, activeTurnId: 'turn-1', requestedMode: 'steer' }), 'queue');
    assert.equal(resolveEffectiveDeliveryMode({ draftText: 'focus tests', isRunning: true, supportsSteer: false, activeTurnId: 'turn-1', requestedMode: 'steer' }), 'queue');
    assert.equal(resolveEffectiveDeliveryMode({ draftText: 'focus tests', isRunning: true, supportsSteer: true, activeTurnId: 'turn-1', requestedMode: 'steer' }), 'steer');
    assert.equal(resolveRunningTurnId([makeTurn({ turnId: 'turn-live-9' })]), 'turn-live-9');
  });

  it('wires steer gate cleanly into RunningControlBar and ComposerBar SSR', async (t) => {
    ensureTsxHooks();
    const [{ RunningControlBar }, { ComposerBar }] = await Promise.all([
      import('../src/features/composer/RunningControlBar.tsx'),
      import('../src/features/composer/ComposerBar.tsx'),
    ]);

    const turn = makeTurn({ conversationId: 'conv-steer-1', turnId: 'turn-steer-1', partnerId: 'alpha' });
    const legacyHtml = renderToStaticMarkup(createElement(RunningControlBar, {
      runningTurns: [turn],
      abortingSessionIds: [],
      onAbortSession: () => undefined,
    }));
    assert.match(legacyHtml, />alpha<\/span>/);
    assert.equal(legacyHtml.includes('data-testid="steer-gate-badge"'), false);

    const slashGateHtml = renderToStaticMarkup(createElement(RunningControlBar, {
      runningTurns: [turn],
      abortingSessionIds: [],
      onAbortSession: () => undefined,
      draftText: '/compact',
      supportsSteer: true,
      deliveryMode: 'steer',
    }));
    assert.match(slashGateHtml, /data-testid="steer-gate-badge"/);
    assert.match(slashGateHtml, /data-steer-allowed="false"/);

    // Mount minimal mock daemonStore for ComposerBar SSR
    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });
    const conv: ConversationRecord = {
      id: 'conv-steer-1', kind: 'dm', title: 'Steer Check', replyMode: 'all', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: 'conv-steer-1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:00Z',
    };
    const partner: RegisteredPartnerRecord = {
      partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-12T10:00:00Z',
    };
    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok([partner]);
      if (p === '/api/conversations') return ok([conv]);
      if (p === '/api/conversations/conv-steer-1') return ok({ ...conv, pendingPermissions: [], activeTurns: [turn] });
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: 1, partnerCount: 1 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class {
      addEventListener(): void {}
      close(): void {}
    };
    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
    await daemonStore.selectConversation('conv-steer-1');
    daemonStore.setDraft('conv-steer-1', null, '/compact');

    const composerHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-steer-1', threadId: null }));
    assert.match(composerHtml, /data-testid="running-control-bar"/);
    assert.match(composerHtml, /data-steer-allowed="false"/);
  });
});

describe('T122-6: Line budgets & D7 hygiene across all owned source files', () => {
  it('enforces exact file line caps and D7 clean paths', () => {
    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['src/features/chat/InterleavedTurnSegments.tsx', 480],
      ['src/features/chat/LiveTurnProcessBar.tsx', 500],
      ['src/features/chat/askQuestionTimeline.ts', 160],
      ['src/features/chat/sessionDeepLinkChips.ts', 120],
      ['src/features/composer/LiveChecklistDock.tsx', 500],
      ['src/features/composer/steerCapabilityGate.ts', 110],
      ['src/features/composer/RunningControlBar.tsx', 500],
      ['src/features/composer/ComposerBar.tsx', 495],
    ];
    for (const [rel, maxLines] of budgets) {
      const src = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
      const count = src.split(/\r?\n/).length;
      assert.ok(count <= maxLines, `${rel} (${count}L) exceeds ${maxLines}L`);
      assert.equal(src.includes('/Users/'), false, `${rel} must be D7 clean`);
    }
  });
});
