/**
 * Purpose: Unit & regression tests for Lane 1B ask_question custom input, composer capture, typing guard, IME Enter, and SettledAskDock dedupe.
 * Context: Verifies resolvedAskRegistry, daemonSse resolution tracking, askQuestionTimeline dedupe, multi-question custom payloads, and SSR UI.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/ask-question-host-bypass-and-custom-input.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, react, react-dom/server, typescript.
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
import { i18n, setUiLocale } from '../src/i18n/index.ts';
import { extractInteractiveQuestionFromSettledMessage } from '../src/features/chat/askQuestionTimeline.ts';
import {
  clearAskStepSnapshot,
  clearResolvedAskRegistry,
  collectResolvedAskFromEnvelope,
  getResolvedAskRegistrySize,
  hasResolvedAskTicketForTurn,
  isAskTicketResolved,
  MAX_RESOLVED_ASK_ENTRIES,
  preserveUnsentAskCustomText,
  recordResolvedAskTicket,
  syncAskStepSnapshot,
  type ResolvedAskTicketInput,
} from '../src/features/chat/resolvedAskRegistry.ts';
import { buildAnswersPayload } from '../src/features/chat/useAskQuestionStepper.ts';
import {
  buildComposerAskPermissionPayload,
  declinePermissionWithFeedback,
  isAskQuestionPermissionTicket,
  resolveScopePendingAskTicket,
  resolveScopePendingStandardPermissions,
} from '../src/features/composer/permissionFeedbackModel.ts';
import {
  resolveTypingGuardHoldOnTicketChange,
  shouldCaptureComposerSendForAsk,
  submitComposerAskAnswer,
} from '../src/features/composer/useComposerTypingGuard.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ChatMessageRecord, ConversationRecord, DaemonStreamEnvelope, PermissionTicketRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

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
    requestId: 'req-ask-1',
    daemonSessionId: 'ds-1',
    conversationId: 'conv-1',
    threadId: null,
    partnerId: 'alpha',
    toolName: 'ask_question',
    summary: 'Pick target DB?',
    options: [{ optionId: 'allow', name: 'Allow' }, { optionId: 'deny', name: 'Deny' }],
    questions: [{ question: 'Pick target DB?', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] }],
    status: 'pending',
    createdAt: '2026-12-26T10:00:00.000Z',
    ...overrides,
  };
}

function makePartnerMsg(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 2,
    id: 'msg-p-1',
    streamSeq: 2,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'Which DB?\n- [1] PostgreSQL\n- [2] SQLite',
    mentions: [],
    createdAt: '2026-12-26T10:01:00.000Z',
    ...overrides,
  };
}

describe('Ask Question Host Bypass, Registry, Timeline Dedupe & Composer Capture', () => {
  beforeEach(() => {
    clearResolvedAskRegistry();
  });

  it('bounds resolvedAskRegistry to 64 LRU entries and records SSE ask-question resolutions', () => {
    assert.equal(MAX_RESOLVED_ASK_ENTRIES, 64);
    for (let i = 0; i < 70; i += 1) {
      recordResolvedAskTicket({
        requestId: `req-${i}`,
        conversationId: 'conv-lru',
        threadId: null,
        resolvedAtMs: 1_000 + i,
        userHandled: i % 2 === 0,
      });
    }
    assert.equal(getResolvedAskRegistrySize(), 64);
    assert.equal(isAskTicketResolved('req-0'), false);
    assert.equal(isAskTicketResolved('req-5'), false);
    assert.equal(isAskTicketResolved('req-6'), true);
    assert.equal(isAskTicketResolved('req-69'), true);

    // SSE collection: permission_ticket (resolved/cancelled) + turn_event(permission_resolved), ignoring Bash
    const collected: ResolvedAskTicketInput[] = [];
    const pendingAsk = makeTicket({ requestId: 'req-sse-ask', toolName: 'AskUserQuestion' });
    const pendingBash = makeTicket({ requestId: 'req-sse-bash', toolName: 'Bash', questions: undefined });
    const perms = { 'conv-1': [pendingAsk, pendingBash] };

    const envResolved: DaemonStreamEnvelope = {
      seq: 10,
      conversationId: 'conv-1',
      threadId: null,
      timestamp: '2026-12-26T10:00:30.000Z',
      payload: { type: 'turn_event', daemonSessionId: 'ds-1', event: { kind: 'permission_resolved', seq: 10, sessionId: 'ds-1', turnId: 't1', partnerId: 'alpha', timestamp: '2026-12-26T10:00:30.000Z', requestId: 'req-sse-ask', outcome: 'selected', optionId: 'allow' } },
    };
    const envBashResolved: DaemonStreamEnvelope = {
      seq: 11,
      conversationId: 'conv-1',
      threadId: null,
      timestamp: '2026-12-26T10:00:31.000Z',
      payload: { type: 'turn_event', daemonSessionId: 'ds-1', event: { kind: 'permission_resolved', seq: 11, sessionId: 'ds-1', turnId: 't1', partnerId: 'alpha', timestamp: '2026-12-26T10:00:31.000Z', requestId: 'req-sse-bash', outcome: 'selected', optionId: 'allow' } },
    };
    const envCancelledTicket: DaemonStreamEnvelope = {
      seq: 12,
      conversationId: 'conv-1',
      threadId: null,
      timestamp: '2026-12-26T10:00:32.000Z',
      payload: { type: 'permission_ticket', ticket: makeTicket({ requestId: 'req-sse-cancel', status: 'cancelled', resolvedAt: '2026-12-26T10:00:32.000Z' }) },
    };

    collectResolvedAskFromEnvelope(envResolved, perms, collected);
    collectResolvedAskFromEnvelope(envBashResolved, perms, collected);
    collectResolvedAskFromEnvelope(envCancelledTicket, perms, collected);
    assert.equal(collected.length, 2);
    assert.equal(collected[0]?.requestId, 'req-sse-ask');
    assert.equal(collected[0]?.userHandled, true);
    assert.equal(collected[1]?.requestId, 'req-sse-cancel');
    assert.equal(collected[1]?.userHandled, false);
  });

  it('guards hasResolvedAskTicketForLatestTurn via meta flags, resolvedAskRegistry, and turn windowing', async () => {
    ensureTsxHooks();
    const { hasResolvedAskTicketForLatestTurn, formatSettledAskFillDraft } = await import('../src/features/composer/ComposerAskQuestionDock.tsx');
    assert.equal(formatSettledAskFillDraft('PostgreSQL', true, 'alpha'), '@alpha PostgreSQL');
    assert.equal(formatSettledAskFillDraft('@alpha PostgreSQL', true, 'alpha'), '@alpha PostgreSQL');
    assert.equal(formatSettledAskFillDraft('PostgreSQL', false, 'alpha'), 'PostgreSQL');
    const userMsg: ChatMessageRecord = {
      rowId: 1, id: 'u-1', streamSeq: 1, conversationId: 'conv-1', threadId: null,
      senderKind: 'user', senderId: 'user', content: 'Please configure DB', mentions: [],
      createdAt: '2026-12-26T10:00:00.000Z',
    };
    const partnerLatest = makePartnerMsg({ createdAt: '2026-12-26T10:01:00.000Z' });

    assert.equal(hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest], partnerLatest, null, 'conv-1'), false);
    assert.equal(
      hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest], makePartnerMsg({ meta: { askQuestionResolved: true } }), null, 'conv-1'),
      true,
    );
    assert.equal(
      hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest], makePartnerMsg({ meta: { resolvedAskRequestIds: ['req-123'] } }), null, 'conv-1'),
      true,
    );

    // Registry match in turn [userMsg, partnerLatest]
    recordResolvedAskTicket({
      requestId: 'req-live-1',
      conversationId: 'conv-1',
      threadId: null,
      resolvedAtMs: Date.parse('2026-12-26T10:00:25.000Z'),
      userHandled: true,
    });
    assert.equal(hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest], partnerLatest, null, 'conv-1'), true);
    // Different threadId must not collide
    assert.equal(hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest], partnerLatest, 'th-2', 'conv-1'), false);
    // Subsequent turn after a newer user message must NOT be falsely suppressed
    const nextUserMsg: ChatMessageRecord = { ...userMsg, rowId: 3, id: 'u-2', streamSeq: 3, createdAt: '2026-12-26T10:02:00.000Z' };
    const nextPartnerMsg = makePartnerMsg({ rowId: 4, id: 'msg-p-2', streamSeq: 4, createdAt: '2026-12-26T10:03:00.000Z' });
    assert.equal(
      hasResolvedAskTicketForLatestTurn(undefined, [userMsg, partnerLatest, nextUserMsg, nextPartnerMsg], nextPartnerMsg, null, 'conv-1'),
      false,
    );
    // Window helper check
    assert.equal(hasResolvedAskTicketForTurn({ conversationId: 'conv-1', threadId: null, minCreatedMs: Date.parse(nextUserMsg.createdAt) }), false);
  });

  it('dedupes resolved/cancelled ask_question tool calls in askQuestionTimeline without breaking unanswered AGY', () => {
    const contentWithOptions = 'Select one:\n- [1] A\n- [2] B';
    assert.equal(
      extractInteractiveQuestionFromSettledMessage({ senderKind: 'partner', content: contentWithOptions, meta: { askQuestionResolved: true } }),
      null,
    );
    assert.equal(
      extractInteractiveQuestionFromSettledMessage({ senderKind: 'partner', content: contentWithOptions, meta: { resolvedAskRequestIds: ['req-1'] } }),
      null,
    );
    for (const status of ['cancelled', 'rejected', 'resolved', 'selected', 'failed', 'aborted']) {
      assert.equal(
        extractInteractiveQuestionFromSettledMessage({
          senderKind: 'partner',
          content: 'Done.',
          meta: {
            trajectory: {
              toolCalls: [{ toolCallId: 'tc-1', toolName: 'ask_question', status, arguments: { question: 'Q?', options: [{ label: 'A' }] }, output: 'Waiting' }],
            },
          },
        }),
        null,
        `status=${status} should suppress SettledAskDock`,
      );
    }
    recordResolvedAskTicket({ requestId: 'req-tool-9', conversationId: 'conv-1', threadId: null, userHandled: true });
    assert.equal(
      extractInteractiveQuestionFromSettledMessage({
        senderKind: 'partner',
        content: 'Done.',
        meta: {
          trajectory: {
            toolCalls: [{ toolCallId: 'tc-9', requestId: 'req-tool-9', toolName: 'AskUserQuestion', status: 'completed', arguments: { question: 'Q?', options: [{ label: 'A' }] }, output: 'Waiting for user response' }],
          },
        },
      }),
      null,
    );
  });

  it('builds multi-question custom answers payload, preserves unsent custom text on external abort, and guards IME Enter', async () => {
    const questions = [
      { question: 'Q1 DB?', options: [{ label: 'PG' }, { label: 'SQLite' }] },
      { question: 'Q2 Cache?', options: [{ label: 'Redis' }, { label: 'Memory' }] },
      { question: 'Q3 Note?', options: [] },
    ];
    const payload = buildAnswersPayload(questions, { 1: ['Redis'] }, { 0: 'CockroachDB', 2: 'Single region' });
    assert.deepEqual(payload, {
      answers: { 'Q1 DB?': 'CockroachDB', 'Q2 Cache?': 'Redis', 'Q3 Note?': 'Single region' },
      customText: 'CockroachDB | Single region',
    });

    // External cancel/abort restores unsent custom text to draft; user-handled skip/submit does not
    let savedDraft = '';
    assert.equal(
      preserveUnsentAskCustomText({
        requestId: 'req-abort-1', conversationId: 'conv-1', threadId: null,
        customTexts: { 0: 'Use custom port 5433' }, currentDraft: '', stillPending: false,
        setDraft: (_c, _t, text) => { savedDraft = text; },
      }),
      true,
    );
    assert.equal(savedDraft, 'Use custom port 5433');

    recordResolvedAskTicket({ requestId: 'req-done-1', conversationId: 'conv-1', threadId: null, userHandled: true });
    let overwritten = false;
    assert.equal(
      preserveUnsentAskCustomText({
        requestId: 'req-done-1', conversationId: 'conv-1', threadId: null,
        customTexts: { 0: 'Should not restore' }, currentDraft: '', stillPending: false,
        setDraft: () => { overwritten = true; },
      }),
      false,
    );
    assert.equal(overwritten, false);

    // IME Enter guard + empty-options hotkey fix check
    ensureTsxHooks();
    const { isImeComposingKeyEvent, InteractiveAskQuestionCard } = await import('../src/features/chat/InteractiveAskQuestionCard.tsx');
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: true }, keyCode: 13 }, false), true);
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 229 }, false), true);
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 13 }, true), true);
    assert.equal(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 13 }, false), false);

    const stepperSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/useAskQuestionStepper.ts'), 'utf8');
    assert.match(stepperSrc, /customIsOpen = Boolean\(st\.customOpen\[st\.stepIdx\] \|\| currentOptions\.length === 0\)/);

    // Settled card renders bilingual reply-message subtitle
    setUiLocale('en-US');
    const enSettled = renderToStaticMarkup(createElement(InteractiveAskQuestionCard, {
      mode: 'settled', partnerName: 'Alpha', questions: [questions[0]], onSubmit: () => undefined, onSkip: () => undefined,
    }));
    assert.match(enSettled, /data-testid="ask-settled-subtitle"/);
    assert.match(enSettled, /Sends a reply message|Selecting or submitting sends a reply message/);

    setUiLocale('zh-CN');
    const zhSettled = renderToStaticMarkup(createElement(InteractiveAskQuestionCard, {
      mode: 'settled', partnerName: 'Alpha', questions: [questions[0]], onSubmit: () => undefined, onSkip: () => undefined,
    }));
    assert.match(zhSettled, /将作为新消息回复发送/);
    const permHtml = renderToStaticMarkup(createElement(InteractiveAskQuestionCard, {
      mode: 'permission', partnerName: 'Alpha', questions: [questions[0]], onSubmit: () => undefined, onSkip: () => undefined,
    }));
    assert.equal(permHtml.includes('ask-settled-subtitle'), false);
  });

  it('routes clean composer send to respondPermission for ask_question while preserving typing guard and non-question decline', async (t) => {
    const askTicket = makeTicket({
      requestId: 'req-cap-1',
      questions: [
        { question: 'Q1 DB?', options: [{ label: 'PG' }] },
        { question: 'Q2 Env?', options: [{ label: 'Prod' }, { label: 'Staging' }] },
      ],
    });
    const bashTicket = makeTicket({ requestId: 'req-bash-1', toolName: 'Bash', summary: 'ls', questions: undefined });
    const permsByConv = { 'conv-1': [askTicket, bashTicket] };
    assert.equal(isAskQuestionPermissionTicket(askTicket), true);
    assert.equal(isAskQuestionPermissionTicket(bashTicket), false);
    assert.equal(resolveScopePendingAskTicket(permsByConv, 'conv-1', null)?.requestId, 'req-cap-1');
    assert.deepEqual(resolveScopePendingStandardPermissions(permsByConv, 'conv-1', null).map((p) => p.requestId), ['req-bash-1']);

    // Typing guard: mid-sentence draft holds normal chat send; empty draft on arrival captures ask answer
    const heldOnArrival = resolveTypingGuardHoldOnTicketChange({
      prevRequestId: null, nextRequestId: 'req-cap-1', prevHeldForRequestId: null, draftText: 'I was typing ',
    });
    assert.equal(heldOnArrival, 'req-cap-1');
    assert.equal(shouldCaptureComposerSendForAsk({
      askTicket, isNormalDraftHeld: true, draftText: 'I was typing more', hasNonTextPayload: false, isEditMode: false,
    }), false);

    const releasedOnEmpty = resolveTypingGuardHoldOnTicketChange({
      prevRequestId: 'req-cap-1', nextRequestId: 'req-cap-1', prevHeldForRequestId: 'req-cap-1', draftText: '',
    });
    assert.equal(releasedOnEmpty, null);
    assert.equal(shouldCaptureComposerSendForAsk({
      askTicket, isNormalDraftHeld: false, draftText: 'Use Staging EU', hasNonTextPayload: false, isEditMode: false,
    }), true);

    // Multi-question composer capture merges card step snapshot + composer text into respondPermission
    syncAskStepSnapshot('req-cap-1', { stepIdx: 1, selections: { 0: ['PG'] }, customTexts: {} });
    const calls: Array<{ requestId: string; input: unknown }> = [];
    let cursorPos = 10;
    let err: string | null = 'old';
    const ok = await submitComposerAskAnswer({
      ticket: askTicket,
      conversationId: 'conv-1',
      threadId: null,
      answerText: 'Staging EU',
      setCursorPos: (p) => { cursorPos = p; },
      setSendError: (e) => { err = e; },
      respondPermission: async (requestId, input) => { calls.push({ requestId, input }); },
    });
    clearAskStepSnapshot('req-cap-1');
    assert.equal(ok, true);
    assert.equal(cursorPos, 0);
    assert.equal(err, null);
    assert.equal(isAskTicketResolved('req-cap-1'), true);
    assert.deepEqual(calls, [{
      requestId: 'req-cap-1',
      input: {
        optionId: 'allow',
        answers: { 'Q1 DB?': 'PG', 'Q2 Env?': 'Staging EU' },
        customText: 'Staging EU',
      },
    }]);

    // Single-question payload helper
    const singlePayload = buildComposerAskPermissionPayload(makeTicket({ requestId: 'req-single' }), 'Custom answer');
    assert.deepEqual(singlePayload, {
      optionId: 'allow',
      answers: { 'Pick target DB?': 'Custom answer' },
      customText: 'Custom answer',
    });

    // Non-question permission decline-with-feedback still works identically
    const declineLog: string[] = [];
    await declinePermissionWithFeedback({
      ticket: bashTicket,
      draftText: 'Use read-only command',
      isGroupChat: false,
      declineOnSend: true,
      respondPermission: async (id, input) => { declineLog.push(`perm:${id}:${String(input.cancelled)}`); },
      sendFeedback: async (text) => { declineLog.push(`msg:${text}`); },
    });
    assert.deepEqual(declineLog, ['perm:req-bash-1:true', 'msg:Use read-only command']);

    // SSR ComposerBar hides PermissionFeedbackBanner for ask_question and shows capture banner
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
      id: 'conv-cap-ui', kind: 'dm', title: 'Cap UI', replyMode: 'all', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: 'conv-cap-ui', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:00Z',
    };
    const partner: RegisteredPartnerRecord = {
      partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-26T10:00:00Z',
    };
    const liveAsk = makeTicket({ requestId: 'req-ui-1', conversationId: 'conv-cap-ui' });
    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const okJson = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return okJson([partner]);
      if (p === '/api/conversations') return okJson([conv]);
      if (p === '/api/conversations/conv-cap-ui') return okJson({ ...conv, pendingPermissions: [liveAsk], activeTurns: [] });
      if (p === '/api/conversations/conv-cap-ui/messages') return okJson({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null });
      if (p === '/api/permissions/pending') return okJson([liveAsk]);
      if (p === '/api/health') return okJson({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 });
      if (p === '/api/models') return okJson({ models: [] });
      if (p === '/api/engines/status') return okJson({ engines: [] });
      if (p === '/api/routines' || p === '/api/smart-routes') return okJson([]);
      return okJson({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class { addEventListener() {} close() {} };
    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4312');
    await daemonStore.selectConversation('conv-cap-ui');
    const html = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-cap-ui', threadId: null }));
    assert.match(html, /data-testid="ask-capture-banner"/);
    assert.equal(html.includes('data-testid="permission-feedback-banner"'), false);

    // Quality gates: zero CJK in TS/TSX source files, zero D7 paths, <= 500 lines
    const ownedSourceFiles = [
      'packages/web-ui/src/features/chat/resolvedAskRegistry.ts',
      'packages/web-ui/src/features/chat/askQuestionTimeline.ts',
      'packages/web-ui/src/features/chat/InteractiveAskQuestionCard.tsx',
      'packages/web-ui/src/features/chat/useAskQuestionStepper.ts',
      'packages/web-ui/src/features/chat/InlinePermissionBar.tsx',
      'packages/web-ui/src/features/composer/ComposerAskQuestionDock.tsx',
      'packages/web-ui/src/features/composer/useComposerTypingGuard.ts',
      'packages/web-ui/src/features/composer/permissionFeedbackModel.ts',
      'packages/web-ui/src/features/composer/useComposerState.ts',
      'packages/web-ui/src/features/composer/ComposerBar.tsx',
      'packages/web-ui/src/store/daemonSse.ts',
    ];
    for (const rel of ownedSourceFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= 500, `${rel} (${lines}L) exceeds 500L`);
      assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${rel} must be D7 clean`);
      for (const line of src.split(/\r?\n/)) {
        if (line.includes('i18n-ignore')) continue;
        assert.equal(/[\u4e00-\u9fff]/.test(line), false, `${rel} contains hardcoded CJK: ${line}`);
      }
    }
    assert.equal(typeof i18n.t, 'function');
  });
});
