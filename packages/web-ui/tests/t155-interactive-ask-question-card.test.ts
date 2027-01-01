/**
 * Purpose: Regression & unit tests for Track T155 (A-107): interactive ask_question / AskUserQuestion choice card.
 * Context: Verifies bypass guards on AGY ACP & Claude Code, updatedInput.answers injection, settled parsers, and SSR UI docking.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t155-interactive-ask-question-card.test.ts`.
 * Prerequisites: Node >= 22.18.0, react, react-dom/server, typescript, ../../agent-bridge/src/*, ../src/*.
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
  AcpPermissionGate,
  type PermissionTurnEventPayload,
} from '../../agent-bridge/src/harness/acp-permission-gate.ts';
import {
  extractStructuredPermissionQuestions,
  isInteractiveUserQuestionToolName,
  mergePermissionAnswersIntoInput,
} from '../../agent-bridge/src/harness/claude-session-helpers.ts';
import { ClaudeSessionHandle } from '../../agent-bridge/src/harness/claude-session-handle.ts';
import type { ClaudeStreamTransport } from '../../agent-bridge/src/harness/claude-code-stdio-transport.ts';
import { SessionEventReplayLog } from '../../agent-bridge/src/daemon/session-supervisor.ts';
import type { NormalizedTurnEvent, PartnerRuntimeSnapshot } from '../../agent-bridge/src/contracts.ts';
import {
  extractInteractiveQuestionFromSettledMessage,
  extractStructuredAskQuestionsFromTool,
  formatUserChoiceReply,
} from '../src/features/chat/askQuestionTimeline.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ChatMessageRecord, ConversationRecord, PermissionTicketRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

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

function makeSnapshot(harness: 'agy' | 'claude-code' = 'claude-code'): PartnerRuntimeSnapshot {
  return {
    partnerId: 'alpha',
    harness,
    soulSha256: 'soul-sha',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'epoch-sha',
    createdAt: '2026-12-13T10:00:00Z',
  };
}

function createMockClaudeTransport() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void>();
  const transport: ClaudeStreamTransport = {
    async send(frame) { sentFrames.push(frame); },
    onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
    onClose(handler) { closeListeners.add(handler); return () => closeListeners.delete(handler); },
    async close() {},
  };
  return {
    transport,
    sentFrames,
    emitFrame: (frame: Record<string, unknown>) => { for (const h of [...frameListeners]) h(frame); },
  };
}

describe('T155-1: Bypass guard & answers forwarding in AcpPermissionGate & ClaudeSessionHandle', () => {
  it('parks ask_question / AskUserQuestion in AcpPermissionGate even under auto-allow and preserves questions', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'auto-allow', emitEvent: (e) => events.push(e) });

    // Non-question tool still auto-allows immediately
    const bashRes = await gate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'Bash', rawInput: { command: 'ls' } },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.deepEqual(bashRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal(events[0]?.kind === 'permission_requested' && events[0].autoResolved, true);
    assert.equal(gate.hasPending, false);

    // Interactive user question MUST park even under auto-allow
    const askPromise = gate.handleServerRequest('session/request_permission', {
      toolCall: {
        name: 'mcp__mbot_runtime__ask_question',
        title: 'ask_question',
        rawInput: {
          questions: [
            {
              question: 'Which DB should we target?',
              header: 'Database',
              multiSelect: false,
              options: [
                { label: 'PostgreSQL (Recommended)', description: 'Production primary' },
                { label: 'SQLite', description: 'Local embedded' },
              ],
            },
          ],
        },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    });

    assert.equal(gate.hasPending, true);
    const reqEv = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'ask_question');
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    assert.equal(reqEv.autoResolved, undefined);
    assert.equal(reqEv.questions?.length, 1);
    assert.equal(reqEv.questions?.[0]?.question, 'Which DB should we target?');
    assert.equal(reqEv.questions?.[0]?.options.length, 2);

    // A-197 T3Code-aligned contract: unmatched optionId ('allow') + unmatched answers on ask_question
    // session/request_permission cancels safely rather than silently selecting options[0]
    gate.respondPermission({
      requestId: reqEv.requestId,
      optionId: 'allow',
      answers: { 'Which DB should we target?': 'PostgreSQL' },
    });
    const resolved = await askPromise;
    assert.deepEqual(resolved, { outcome: { outcome: 'cancelled' } });
    assert.equal(gate.hasPending, false);
    const resolvedEv = events.filter((e) => e.kind === 'permission_resolved' && e.requestId === reqEv.requestId).at(-1);
    assert.ok(resolvedEv && resolvedEv.kind === 'permission_resolved');
    assert.equal(resolvedEv.outcome, 'cancelled');
  });

  it('recognizes all question tool aliases, parks AskUserQuestion in ClaudeSessionHandle auto-allow, and merges updatedInput.answers', async () => {
    assert.equal(isInteractiveUserQuestionToolName('ask_question'), true);
    assert.equal(isInteractiveUserQuestionToolName('AskUserQuestion'), true);
    assert.equal(isInteractiveUserQuestionToolName('ask_user_question'), true);
    assert.equal(isInteractiveUserQuestionToolName('request_user_input'), true);
    assert.equal(isInteractiveUserQuestionToolName('mcp__mbot_runtime__AskUserQuestion'), true);
    assert.equal(isInteractiveUserQuestionToolName('Bash'), false);

    const extracted = extractStructuredPermissionQuestions({
      questions: [{ question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }], multiSelect: true }],
    });
    assert.equal(extracted?.length, 1);
    assert.equal(extracted?.[0]?.multiSelect, true);

    const merged = mergePermissionAnswersIntoInput(
      { questions: [{ question: 'Deploy target?' }] },
      { 'Deploy target?': 'Staging' },
    );
    assert.deepEqual(merged.answers, { 'Deploy target?': 'Staging' });

    const mock = createMockClaudeTransport();
    const replayLog = new SessionEventReplayLog();
    const handle = new ClaudeSessionHandle({
      sessionId: 'cc-q-1',
      cwd: '/repo',
      snapshot: makeSnapshot('claude-code'),
      transport: mock.transport,
      preparedMcp: { partnerId: 'alpha', activeBindings: [], blockedServers: [], dispose: async () => {} },
      replayLog,
      allowedServerNames: [],
      permissionPolicy: 'auto-allow',
      ultracode: false,
    });
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    // Normal Edit auto-allows immediately
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-edit-1',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file: 'a.ts' }, tool_use_id: 'tu-e1' },
    });
    assert.equal(mock.sentFrames.length, 1);

    // AskUserQuestion under auto-allow MUST park and emit questions
    const askInput = {
      questions: [
        {
          question: 'Choose database?',
          header: 'DB',
          options: [{ label: 'PostgreSQL', description: 'Primary' }, { label: 'SQLite' }],
        },
      ],
    };
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: askInput, tool_use_id: 'tu-ask-1' },
    });
    assert.equal(mock.sentFrames.length, 1);
    const askReq = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'AskUserQuestion');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    assert.equal(askReq.autoResolved, undefined);
    assert.equal(askReq.questions?.[0]?.question, 'Choose database?');

    await handle.respondPermission({
      requestId: askReq.requestId,
      optionId: 'allow',
      answers: { 'Choose database?': 'PostgreSQL' },
    });
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-1',
        response: {
          behavior: 'allow',
          updatedInput: { ...askInput, answers: { 'Choose database?': 'PostgreSQL' } },
          toolUseID: 'tu-ask-1',
        },
      },
    });
    await handle.close();
  });
});

describe('T155-2: Structured tool, settled message & markdown option parsers', () => {
  it('extracts structured questions from tool steps and unanswered AGY settled trajectories', () => {
    const toolQs = extractStructuredAskQuestionsFromTool({
      toolName: 'ask_question',
      arguments: {
        questions: [
          {
            question: 'Which runner?',
            header: 'Runner',
            multiSelect: true,
            options: [{ label: 'Node test (Recommended)', description: 'Zero deps' }, { label: 'Vitest' }],
          },
        ],
      },
    });
    assert.equal(toolQs?.[0]?.header, 'Runner');
    assert.equal(toolQs?.[0]?.multiSelect, true);
    assert.equal(toolQs?.[0]?.options[0]?.label, 'Node test');
    assert.equal(toolQs?.[0]?.options[0]?.recommended, true);
    assert.equal(toolQs?.[0]?.options[0]?.description, 'Zero deps');

    const agyMsg: Pick<ChatMessageRecord, 'senderKind' | 'content' | 'meta'> = {
      senderKind: 'partner',
      content: '请确认下一步策略。',
      meta: {
        trajectory: {
          toolCalls: [
            {
              toolCallId: 'tc-1',
              canonicalName: 'ask_question',
              kind: 'native',
              toolName: 'ask_question',
              status: 'completed',
              arguments: { question: '是否立即应用补丁？', options: [{ label: '立即应用 (推荐)' }, { label: '仅预览 diff' }] },
              output: 'Waiting for user response',
            },
          ],
        },
      },
    };
    const fromAgy = extractInteractiveQuestionFromSettledMessage(agyMsg);
    assert.equal(fromAgy?.[0]?.question, '是否立即应用补丁？');
    assert.equal(fromAgy?.[0]?.options[0]?.recommended, true);

    // Already answered tool call must NOT re-trigger
    const answeredMsg: Pick<ChatMessageRecord, 'senderKind' | 'content' | 'meta'> = {
      senderKind: 'partner',
      content: '好的，已收到你的选择。',
      meta: {
        trajectory: {
          toolCalls: [
            {
              toolCallId: 'tc-2',
              canonicalName: 'AskUserQuestion',
              kind: 'native',
              toolName: 'AskUserQuestion',
              status: 'completed',
              arguments: { question: 'Target?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
              output: { answers: { 'Target?': 'Staging' } },
            },
          ],
        },
      },
    };
    assert.equal(extractInteractiveQuestionFromSettledMessage(answeredMsg), null);
  });

  it('extracts markdown - [1] (Recommended) blocks, ignores code fences & user messages, and formats replies', () => {
    const mdPartnerMsg: Pick<ChatMessageRecord, 'senderKind' | 'content'> = {
      senderKind: 'partner',
      content: [
        '我整理了两种数据库方案：',
        '',
        '接下来你想采用哪种数据库？',
        '- [1] (Recommended) PostgreSQL — 适合生产高并发',
        '- [2] SQLite — 零配置单文件',
      ].join('\n'),
    };
    const parsed = extractInteractiveQuestionFromSettledMessage(mdPartnerMsg);
    assert.equal(parsed?.length, 1);
    assert.equal(parsed?.[0]?.question, '接下来你想采用哪种数据库？');
    assert.deepEqual(parsed?.[0]?.options, [
      { label: 'PostgreSQL', description: '适合生产高并发', recommended: true },
      { label: 'SQLite', description: '零配置单文件' },
    ]);

    // Code fence containing numbered items MUST NOT trigger
    const codeSnippetMsg: Pick<ChatMessageRecord, 'senderKind' | 'content'> = {
      senderKind: 'partner',
      content: [
        'Which lines failed?',
        '```md',
        '- [1] (Recommended) Fake option inside code block',
        '- [2] Another fake option',
        '```',
      ].join('\n'),
    };
    assert.equal(extractInteractiveQuestionFromSettledMessage(codeSnippetMsg), null);

    // Non-question summary colon list MUST NOT trigger
    const summaryMsg: Pick<ChatMessageRecord, 'senderKind' | 'content'> = {
      senderKind: 'partner',
      content: 'Changes made:\n1. Updated helper\n2. Added unit tests',
    };
    assert.equal(extractInteractiveQuestionFromSettledMessage(summaryMsg), null);

    // User messages MUST NOT trigger
    assert.equal(
      extractInteractiveQuestionFromSettledMessage({ senderKind: 'user', content: mdPartnerMsg.content }),
      null,
    );

    assert.equal(
      formatUserChoiceReply(parsed!, { 0: ['PostgreSQL'] }, { 0: 'Port 5433' }),
      'PostgreSQL、Port 5433',
    );
    const multiReply = formatUserChoiceReply(
      [
        { question: 'DB?', header: 'DB', options: [{ label: 'PG' }] },
        { question: 'Env?', header: 'Env', options: [{ label: 'Prod' }] },
      ],
      { 0: ['PG'], 1: ['Prod'] },
    );
    assert.equal(multiReply, '1. DB: PG\n2. Env: Prod');
  });
});

describe('T155-3: SSR UI rendering, InlinePermissionBar & ComposerAskQuestionDock + hygiene', () => {
  it('renders InteractiveAskQuestionCard stepper/keycaps/recommended pill and InlinePermissionBar switch', async () => {
    ensureTsxHooks();
    const [{ InteractiveAskQuestionCard }, { InlinePermissionBar }] = await Promise.all([
      import('../src/features/chat/InteractiveAskQuestionCard.tsx'),
      import('../src/features/chat/InlinePermissionBar.tsx'),
    ]);

    const cardHtml = renderToStaticMarkup(createElement(InteractiveAskQuestionCard, {
      mode: 'settled',
      partnerName: 'Alpha',
      questions: [
        {
          question: 'Pick database?',
          header: 'DB',
          options: [
            { label: 'PostgreSQL', description: 'Primary store', recommended: true },
            { label: 'SQLite', description: 'Local file' },
          ],
        },
        { question: 'Enable cache?', options: [{ label: 'Yes' }, { label: 'No' }] },
      ],
      onSubmit: () => undefined,
      onSkip: () => undefined,
      onFillDraft: () => undefined,
    }));
    assert.match(cardHtml, /data-testid="interactive-ask-question-card"/);
    assert.match(cardHtml, /data-testid="ask-stepper"/);
    assert.match(cardHtml, /1 \/ 2/);
    assert.match(cardHtml, /PostgreSQL/);
    assert.match(cardHtml, /推荐/);
    assert.match(cardHtml, /其他 \/ 自定义输入…/);
    assert.match(cardHtml, /发送选择/);

    const askTicket: PermissionTicketRecord = {
      requestId: 'req-ask-1',
      daemonSessionId: 'ds-1',
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'alpha',
      toolName: 'AskUserQuestion',
      summary: 'Choose target',
      options: [{ optionId: 'allow', name: 'Allow' }, { optionId: 'deny', name: 'Deny' }],
      questions: [{ question: 'Choose target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
      status: 'pending',
      createdAt: '2026-12-13T10:00:00Z',
    };
    const inlineAskHtml = renderToStaticMarkup(createElement(InlinePermissionBar, { ticket: askTicket, partnerName: 'Alpha' }));
    assert.match(inlineAskHtml, /data-testid="interactive-ask-question-card"/);
    assert.match(inlineAskHtml, /提交选择/);

    const bashTicket: PermissionTicketRecord = {
      ...askTicket,
      requestId: 'req-bash-1',
      toolName: 'Bash',
      summary: 'rm -rf tmp',
      questions: undefined,
    };
    const inlineBashHtml = renderToStaticMarkup(createElement(InlinePermissionBar, { ticket: bashTicket, partnerName: 'Alpha' }));
    assert.match(inlineBashHtml, /mbot-inline-perm/);
    assert.equal(inlineBashHtml.includes('interactive-ask-question-card'), false);
  });

  it('mounts ComposerAskQuestionDock in ComposerBar for both Path A (permission) and Path B (settled reply)', async (t) => {
    ensureTsxHooks();
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');
    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });

    const conv: ConversationRecord = {
      id: 'conv-t155', kind: 'dm', title: 'T155 Check', replyMode: 'all', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: 'conv-t155', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-13T10:00:00Z', updatedAt: '2026-12-13T10:00:00Z',
    };
    const partner: RegisteredPartnerRecord = {
      partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-13T10:00:00Z',
    };
    const pendingAsk: PermissionTicketRecord = {
      requestId: 'req-dock-1', daemonSessionId: 'ds-1', conversationId: 'conv-t155', threadId: null,
      partnerId: 'alpha', toolName: 'ask_question', summary: 'Which mode?',
      options: [{ optionId: 'allow', name: 'Allow' }],
      questions: [{ question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Thorough' }] }],
      status: 'pending', createdAt: '2026-12-13T10:00:00Z',
    };
    const settledMsg: ChatMessageRecord = {
      rowId: 1, id: 'msg-t155-1', streamSeq: 1, conversationId: 'conv-t155', threadId: null,
      senderKind: 'partner', senderId: 'alpha',
      content: '请选择运行方式：\n- [1] (Recommended) 快速模式 — 秒级完成\n- [2] 完整模式 — 全量校验',
      mentions: [], createdAt: '2026-12-13T10:01:00Z',
    };

    let mockMode: 'permission' | 'settled' = 'permission';
    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok([partner]);
      if (p === '/api/conversations') return ok([conv]);
      if (p === '/api/conversations/conv-t155') return ok({ ...conv, pendingPermissions: mockMode === 'permission' ? [pendingAsk] : [], activeTurns: [] });
      if (p === '/api/conversations/conv-t155/messages') return ok({ messages: [settledMsg], hasMore: false, oldestRowId: 1, newestRowId: 1 });
      if (p === '/api/permissions/pending') return ok(mockMode === 'permission' ? [pendingAsk] : []);
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class {
      addEventListener(): void {}
      close(): void {}
    };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4311');
    await daemonStore.selectConversation('conv-t155');
    const pathAHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-t155', threadId: null }));
    assert.match(pathAHtml, /data-testid="interactive-ask-question-card"/);
    assert.match(pathAHtml, /data-ask-mode="permission"/);
    assert.match(pathAHtml, /Which mode\?/);

    mockMode = 'settled';
    await daemonStore.selectConversation('conv-t155');
    const pathBHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-t155', threadId: null }));
    assert.match(pathBHtml, /data-testid="interactive-ask-question-card"/);
    assert.match(pathBHtml, /data-ask-mode="settled"/);
    assert.match(pathBHtml, /快速模式/);
  });

  it('enforces line budgets, zero backdrop-filter CSS, and D7 clean paths', () => {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/interactiveAskQuestion.css'), 'utf8');
    assert.equal(/backdrop-filter/i.test(css), false, 'interactiveAskQuestion.css must not use backdrop-filter');
    assert.equal(/-webkit-overflow-scrolling/i.test(css), false, 'interactiveAskQuestion.css must not use -webkit-overflow-scrolling');

    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['packages/agent-bridge/src/harness/acp-permission-gate.ts', 500],
      ['packages/agent-bridge/src/harness/claude-session-helpers.ts', 500],
      ['packages/agent-bridge/src/harness/claude-session-handle.ts', 495],
      ['packages/web-ui/src/features/chat/askQuestionTimeline.ts', 160],
      ['packages/web-ui/src/features/chat/InteractiveAskQuestionCard.tsx', 300],
      ['packages/web-ui/src/features/chat/interactiveAskQuestion.css', 320],
      ['packages/web-ui/src/features/chat/InlinePermissionBar.tsx', 500],
      ['packages/web-ui/src/features/composer/ComposerAskQuestionDock.tsx', 240],
      ['packages/web-ui/src/features/composer/ComposerBar.tsx', 480],
    ];
    for (const [rel, maxLines] of budgets) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const count = src.split(/\r?\n/).length;
      assert.ok(count <= maxLines, `${rel} (${count}L) exceeds ${maxLines}L`);
      assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${rel} must be D7 clean`);
    }
  });
});
