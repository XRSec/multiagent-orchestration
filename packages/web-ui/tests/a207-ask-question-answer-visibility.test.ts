/**
 * Purpose: Unit & SSR regression tests for A-207 ask_question submitted answer persistence, extraction, and visibility.
 * Context: Verifies resolvedAskRegistry merging, daemonState SSE sync, extractSettledAskAnswersFromMessage priority/fallbacks, and live/settled SSR cards.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a207-ask-question-answer-visibility.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, react, react-dom/server, typescript, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiLocale } from '../src/i18n/index.ts';
import { extractSettledAskAnswersFromMessage } from '../src/features/chat/askQuestionTimeline.ts';
import {
  clearResolvedAskRegistry,
  collectResolvedAskFromEnvelope,
  getResolvedAskTicketEntry,
  recordAskTicketResponse,
  recordResolvedAskTicket,
  type ResolvedAskTicketInput,
} from '../src/features/chat/resolvedAskRegistry.ts';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import type { ActivePartnerTurn, ChatMessageRecord, DaemonStreamEnvelope, PermissionTicketRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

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

function makeTicket(overrides: Partial<PermissionTicketRecord> = {}): PermissionTicketRecord {
  return {
    requestId: 'req-a207-1',
    daemonSessionId: 'ds-1',
    conversationId: 'conv-1',
    threadId: null,
    partnerId: 'alpha',
    toolName: 'ask_question',
    summary: 'Choose DB?',
    options: [{ optionId: 'allow', name: 'Submit' }],
    questions: [
      { question: 'Choose DB?', header: 'DB', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
      { question: 'Use cache?', header: 'Cache', options: [{ label: 'Redis' }, { label: 'None' }] },
    ],
    status: 'pending',
    createdAt: '2026-12-31T10:00:00.000Z',
    ...overrides,
  };
}

function makePartnerMsg(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 10,
    id: 'msg-a207-1',
    streamSeq: 10,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'All set, using PostgreSQL.',
    mentions: [],
    createdAt: '2026-12-31T10:01:00.000Z',
    ...overrides,
  };
}

describe('A-207 Web UI: Registry, Extraction, Live Turn & Settled Message Q&A Visibility', () => {
  beforeEach(() => {
    clearResolvedAskRegistry();
  });

  it('captures submitted/skipped answers in resolvedAskRegistry without losing them on later SSE permission_resolved and syncs daemonState', () => {
    const ticket = makeTicket();
    recordAskTicketResponse(ticket, {
      optionId: 'allow',
      answers: { 'Choose DB?': 'PostgreSQL', 'Use cache?': 'Redis' },
      customText: 'Primary cluster',
    });
    const out: ResolvedAskTicketInput[] = [];
    const envResolve: DaemonStreamEnvelope = {
      seq: 20,
      conversationId: 'conv-1',
      threadId: null,
      timestamp: '2026-12-31T10:00:10.000Z',
      payload: {
        type: 'turn_event',
        daemonSessionId: 'ds-1',
        event: { kind: 'permission_resolved', seq: 20, sessionId: 'ds-1', turnId: 't1', partnerId: 'alpha', timestamp: '2026-12-31T10:00:10.000Z', requestId: ticket.requestId, outcome: 'cancelled' },
      },
    };
    collectResolvedAskFromEnvelope(envResolve, { 'conv-1': [ticket] }, out);
    assert.equal(out.length, 1);
    recordResolvedAskTicket(out[0]!);

    const stored = getResolvedAskTicketEntry(ticket.requestId);
    assert.ok(stored);
    assert.equal(stored.status, 'selected');
    assert.deepEqual(stored.answers, { 'Choose DB?': 'PostgreSQL', 'Use cache?': 'Redis' });
    assert.equal(stored.customText, 'Primary cluster');

    // Multi-client sync via daemonState.applyStreamEnvelope(permission_ticket)
    clearResolvedAskRegistry();
    let state = createInitialDaemonState();
    state = applyStreamEnvelope(state, {
      seq: 21,
      conversationId: 'conv-1',
      threadId: null,
      timestamp: '2026-12-31T10:00:11.000Z',
      payload: {
        type: 'permission_ticket',
        ticket: makeTicket({
          requestId: 'req-multi-tab',
          status: 'selected',
          answers: { 'Choose DB?': 'SQLite' },
          customText: 'Local mode',
          resolvedAt: '2026-12-31T10:00:11.000Z',
        }),
      },
    });
    assert.equal((state.permissionsByConv['conv-1'] ?? []).length, 0);
    const synced = getResolvedAskTicketEntry('req-multi-tab');
    assert.equal(synced?.status, 'selected');
    assert.deepEqual(synced?.answers, { 'Choose DB?': 'SQLite' });
    assert.equal(synced?.customText, 'Local mode');
  });

  it('extractSettledAskAnswersFromMessage prioritizes meta.resolvedAskAnswers, falls back to registry, then trajectory toolCalls', () => {
    // 1. Authoritative daemon-persisted meta.resolvedAskAnswers
    const msgAuthoritative = makePartnerMsg({
      meta: {
        resolvedAskRequestIds: ['req-1'],
        askQuestionResolved: true,
        resolvedAskAnswers: [
          {
            requestId: 'req-1',
            toolName: 'ask_question',
            questions: [{ question: 'Choose DB?', header: 'DB' }, { question: 'Use cache?', header: 'Cache' }],
            answers: { 'Choose DB?': 'PostgreSQL', 'Use cache?': 'Redis' },
            status: 'selected',
            resolvedAt: '2026-12-31T10:00:10.000Z',
          },
        ],
      },
    });
    const res1 = extractSettledAskAnswersFromMessage(msgAuthoritative);
    assert.equal(res1.length, 1);
    assert.equal(res1[0]?.status, 'selected');
    assert.deepEqual(res1[0]?.pairs, [
      { question: 'Choose DB?', header: 'DB', answer: 'PostgreSQL' },
      { question: 'Use cache?', header: 'Cache', answer: 'Redis' },
    ]);

    // 2. Fallback to resolvedAskRegistry via resolvedAskRequestIds
    recordAskTicketResponse(makeTicket({ requestId: 'req-reg-only' }), { cancelled: true });
    const msgRegistry = makePartnerMsg({
      meta: { resolvedAskRequestIds: ['req-reg-only'], askQuestionResolved: true },
    });
    const res2 = extractSettledAskAnswersFromMessage(msgRegistry);
    assert.equal(res2.length, 1);
    assert.equal(res2[0]?.status, 'cancelled');
    assert.equal(res2[0]?.pairs[0]?.question, 'Choose DB?');

    // 3. Fallback to historical trajectory toolCalls (Claude Code AskUserQuestion) & skip placeholder outputs
    const msgTrajectory = makePartnerMsg({
      meta: {
        trajectory: {
          toolCalls: [
            {
              toolCallId: 'tc-waiting',
              toolName: 'ask_question',
              status: 'completed',
              arguments: { question: 'Pending?', options: [{ label: 'A' }] },
              output: 'Waiting for user response',
            },
            {
              toolCallId: 'tc-cc',
              toolName: 'AskUserQuestion',
              status: 'completed',
              arguments: { questions: [{ question: 'Framework?', header: 'Stack', options: [{ label: 'React' }, { label: 'Vue' }] }] },
              output: { answers: { 'Framework?': 'React' } },
            },
          ],
        },
      },
    });
    const res3 = extractSettledAskAnswersFromMessage(msgTrajectory);
    assert.equal(res3.length, 1);
    assert.equal(res3[0]?.requestId, 'tc-cc');
    assert.deepEqual(res3[0]?.pairs, [{ question: 'Framework?', header: 'Stack', answer: 'React' }]);
  });

  it('renders SettledAskAnswersCard in ActiveTurnTrajectory (live) and MessageBubble (settled/collapsed) across locales', async (t) => {
    ensureTsxHooks();
    const [{ PartnerTurnTrajectory }, { MessageBubble }] = await Promise.all([
      import('../src/features/chat/ActiveTurnTrajectory.tsx'),
      import('../src/features/chat/MessageBubble.tsx'),
    ]);
    t.after(async () => { await setUiLocale('zh-CN'); });

    const nowMs = Date.now();
    recordAskTicketResponse(makeTicket({ requestId: 'req-live-render' }), {
      optionId: 'allow',
      answers: { 'Choose DB?': 'PostgreSQL', 'Use cache?': 'Redis' },
      customText: 'With read replica',
    });

    const liveTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-live-1',
      partnerId: 'alpha',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      textBuffer: 'Proceeding with setup…',
      thinkingBuffer: '',
      toolCalls: {
        'tc-1': {
          toolCallId: 'tc-1',
          canonicalName: 'ask_question',
          kind: 'mcp',
          toolName: 'ask_question',
          arguments: { questions: [{ question: 'Choose DB?', options: [{ label: 'PostgreSQL' }] }] },
          status: 'completed',
          output: { answers: { 'Choose DB?': 'PostgreSQL' } },
        },
      },
      toolCallOrder: ['tc-1'],
      segments: [
        { kind: 'tools', callIds: ['tc-1'], startedAt: new Date(nowMs - 4_000).toISOString(), updatedAt: new Date(nowMs - 1_000).toISOString() },
        { kind: 'text', text: 'Proceeding with setup…', startedAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() },
      ],
      startedAt: new Date(nowMs - 5_000).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    await setUiLocale('en-US');
    const liveHtml = renderToStaticMarkup(createElement(PartnerTurnTrajectory, {
      turn: liveTurn,
      partnerName: 'Alpha',
      tickets: [],
      conversationId: 'conv-1',
      threadId: null,
      collapsibleProcess: true,
      processExpanded: true,
    }));
    assert.match(liveHtml, /data-testid="settled-ask-answers-card"/);
    assert.match(liveHtml, /Your Selection/);
    assert.match(liveHtml, /Choose DB\?/);
    assert.match(liveHtml, /PostgreSQL/);
    assert.match(liveHtml, /With read replica/);
    assert.equal(liveHtml.includes('data-testid="ask-question-inline-list"'), false, 'must dedupe AskQuestionInlineSummary when SettledAskAnswersCard is visible');

    // Settled MessageBubble with collapsed SettledExecutionSummary still displays Q&A outside Process fold
    const settledMsg = makePartnerMsg({
      meta: {
        resolvedAskRequestIds: ['req-settled-1'],
        askQuestionResolved: true,
        resolvedAskAnswers: [
          {
            requestId: 'req-settled-1',
            toolName: 'AskUserQuestion',
            questions: [{ question: 'Deploy target?', header: 'Env' }],
            answers: { 'Deploy target?': 'Production' },
            customText: 'Zero downtime',
            status: 'selected',
            resolvedAt: '2026-12-31T10:00:20.000Z',
          },
        ],
        trajectory: {
          toolCalls: [{ toolCallId: 'tc-s1', toolName: 'AskUserQuestion', status: 'completed', arguments: { question: 'Deploy target?' }, output: 'Production' }],
        },
      },
    });
    const settledEnHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: settledMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'Alpha',
    }));
    assert.match(settledEnHtml, /data-testid="settled-execution-summary"/);
    assert.equal(settledEnHtml.includes('data-testid="settled-summary-expanded-body"'), false, 'Process remains collapsed by default');
    assert.match(settledEnHtml, /data-testid="settled-ask-answers-card"/);
    assert.match(settledEnHtml, /Deploy target\?/);
    assert.match(settledEnHtml, /Production/);
    assert.match(settledEnHtml, /Zero downtime/);

    // Skipped ticket renders Skipped badge cleanly in zh-CN
    await setUiLocale('zh-CN');
    const skippedMsg = makePartnerMsg({
      id: 'msg-skipped',
      meta: {
        resolvedAskRequestIds: ['req-skip-1'],
        askQuestionResolved: true,
        resolvedAskAnswers: [
          {
            requestId: 'req-skip-1',
            toolName: 'ask_question',
            questions: [{ question: '需要补充说明吗？' }],
            status: 'cancelled',
            resolvedAt: '2026-12-31T10:00:30.000Z',
          },
        ],
      },
    });
    const skippedZhHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: skippedMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'Alpha',
    }));
    assert.match(skippedZhHtml, /你的选择/);
    assert.match(skippedZhHtml, /已跳过/);
    assert.match(skippedZhHtml, /需要补充说明吗？/);
  });

  it('enforces line budgets, CSS zero-blur hygiene, and D7 clean paths', () => {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/settledAskAnswers.css'), 'utf8');
    assert.equal(/backdrop-filter/i.test(css), false, 'settledAskAnswers.css must not use backdrop-filter');
    assert.equal(/-webkit-overflow-scrolling/i.test(css), false, 'settledAskAnswers.css must not use -webkit-overflow-scrolling');

    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['packages/daemon-server/src/orchestrator/ask-answer-meta.ts', 180],
      ['packages/daemon-server/src/orchestrator/conversation-runtime-helpers.ts', 500],
      ['packages/daemon-server/src/orchestrator/scope-turn-handler.ts', 500],
      ['packages/web-ui/src/features/chat/SettledAskAnswersCard.tsx', 160],
      ['packages/web-ui/src/features/chat/settledAskAnswers.ts', 260],
      ['packages/web-ui/src/features/chat/askQuestionTimeline.ts', 160],
      ['packages/web-ui/src/features/composer/ComposerAskQuestionDock.tsx', 240],
      ['packages/web-ui/src/features/chat/MessageBubble.tsx', 490],
      ['packages/web-ui/src/features/chat/ActiveTurnTrajectory.tsx', 500],
      ['packages/web-ui/src/store/daemonState.ts', 500],
    ];
    for (const [rel, maxLines] of budgets) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const count = src.split(/\r?\n/).length;
      assert.ok(count <= maxLines, `${rel} (${count}L) exceeds ${maxLines}L`);
      assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${rel} must be D7 clean`);
    }
  });
});
