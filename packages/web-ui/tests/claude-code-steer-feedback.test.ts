/**
 * Purpose: Web UI offline reproduction of MBot embedded Claude Code steer timeline visibility & feedback vs AGY (E-374 & E-373).
 * Context: Traces ComposerBar steer gate, pendingOutboundStore, daemonStore, SSE applyStreamEnvelope, timelineMerge, and ComposerQueuePanel.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/claude-code-steer-feedback.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), react, react-dom/server, typescript, ../src/*.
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
  buildMergedTimeline,
  filterQueuedDmMessages,
  isMidTurnSteerMessage,
} from '../src/features/chat/timelineMerge.ts';
import {
  canOptimisticallySteer,
  doesHarnessSupportSteer,
  resolveFooterSendControls,
} from '../src/features/composer/steerCapabilityGate.ts';
import {
  applyStreamEnvelope,
  createDaemonStore,
  createInitialDaemonState,
  daemonStore,
} from '../src/store/daemonStore.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createPendingOutboundStore } from '../src/store/pendingOutboundStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type RegisteredPartnerRecord,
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

function makeConversation(id: string, partnerId: string, harness: 'claude-code' | 'agy'): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `${harness} chat`,
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: id, partnerId, harness, role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
  };
}

function makePartner(partnerId: string, defaultHarness: 'claude-code' | 'agy'): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId,
    description: partnerId,
    defaultHarness,
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha-test',
    updatedAt: '2026-12-19T10:00:00.000Z',
  };
}

function makeTurn(conversationId: string, partnerId: string, threadId: string | null = null): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${conversationId}`,
    turnId: `turn-${conversationId}`,
    partnerId,
    conversationId,
    threadId,
    status: 'running',
    textBuffer: 'Initial stream text',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    segments: [{ kind: 'text', text: 'Initial stream text', startedAt: '2026-12-19T10:00:01.000Z', updatedAt: '2026-12-19T10:00:02.000Z' }],
    startedAt: '2026-12-19T10:00:01.000Z',
    updatedAt: '2026-12-19T10:00:02.000Z',
  };
}

describe('Web UI Claude Code steer timeline visibility & feedback vs AGY (E-374 & E-373)', () => {
  it('reproduces ComposerBar gate: Claude Code main enabled, Claude Code thread downgraded to queue, AGY always downgraded to queue', async (t) => {
    ensureTsxHooks();
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');

    const ccConv = makeConversation('conv-cc-1', 'cc-lead', 'claude-code');
    const agyConv = makeConversation('conv-agy-1', 'agy-lead', 'agy');
    const ccTurnMain = makeTurn('conv-cc-1', 'cc-lead', null);
    const ccTurnThread = makeTurn('conv-cc-1', 'cc-lead', 'th-cc-1');
    const agyTurnMain = makeTurn('conv-agy-1', 'agy-lead', null);
    const partners = [makePartner('cc-lead', 'claude-code'), makePartner('agy-lead', 'agy')];

    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });

    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok(partners);
      if (p === '/api/conversations') return ok([ccConv, agyConv]);
      if (p === '/api/conversations/conv-cc-1') return ok({ ...ccConv, pendingPermissions: [], activeTurns: [ccTurnMain, ccTurnThread] });
      if (p === '/api/conversations/conv-agy-1') return ok({ ...agyConv, pendingPermissions: [], activeTurns: [agyTurnMain] });
      if (p === '/api/conversations/conv-cc-1/threads') return ok([{ id: 'th-cc-1', conversationId: 'conv-cc-1', threadRootId: 'm-root', title: 'Topic', createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T10:00:00.000Z' }]);
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 2, latestSeq: 1, partnerCount: 2 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class {
      addEventListener(): void {}
      close(): void {}
    };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4319');

    // 1) Claude Code main timeline: steerAllowed === true, no running-control-bar / steer-gate-badge strip
    await daemonStore.selectConversation('conv-cc-1');
    daemonStore.setDraft('conv-cc-1', null, 'Steer Claude now');
    const ccMainHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-cc-1', threadId: null }));
    assert.equal(ccMainHtml.includes('data-testid="running-control-bar"'), false);
    assert.equal(ccMainHtml.includes('data-testid="steer-gate-badge"'), false);
    assert.equal(ccMainHtml.match(/<button[^>]*class="mbot-composer-send-btn/g)?.length, 1);
    assert.match(ccMainHtml, /class="mbot-composer-send-btn"[^>]*aria-haspopup="menu"/);
    assert.doesNotMatch(ccMainHtml, /mbot-composer-send-btn--stop/);

    // 2) Topic thread: no running-control-bar / steer-gate-badge strip; one send button with a delivery menu
    daemonStore.setDraft('conv-cc-1', 'th-cc-1', 'Steer Claude in thread');
    const ccThreadHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-cc-1', threadId: 'th-cc-1' }));
    assert.equal(ccThreadHtml.includes('data-testid="running-control-bar"'), false);
    assert.equal(ccThreadHtml.includes('data-testid="steer-gate-badge"'), false);
    assert.equal(ccThreadHtml.match(/<button[^>]*class="mbot-composer-send-btn/g)?.length, 1);
    assert.match(ccThreadHtml, /class="mbot-composer-send-btn"[^>]*aria-haspopup="menu"/);
    assert.doesNotMatch(ccThreadHtml, /mbot-composer-send-btn--stop/);

    // 3) AGY main timeline: doesHarnessSupportSteer('agy') === false -> gateMode('steer') silently downgrades to 'queue'
    await daemonStore.selectConversation('conv-agy-1');
    daemonStore.setDraft('conv-agy-1', null, 'Steer AGY now');
    const agyMainHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-agy-1', threadId: null }));
    assert.equal(agyMainHtml.includes('data-testid="running-control-bar"'), false);
    assert.equal(agyMainHtml.includes('data-testid="steer-gate-badge"'), false);
    assert.equal(agyMainHtml.match(/<button[^>]*class="mbot-composer-send-btn/g)?.length, 1);
    assert.match(agyMainHtml, /class="mbot-composer-send-btn"[^>]*aria-haspopup="menu"/);
    assert.doesNotMatch(agyMainHtml, /mbot-composer-send-btn--stop/);

    assert.equal(doesHarnessSupportSteer('claude-code'), true);
    assert.equal(doesHarnessSupportSteer('agy'), false);
    assert.equal(canOptimisticallySteer({ draftText: 'hi', isRunning: true, supportsSteer: true, activeTurnId: 't-1' }), true);
    const agyControls = resolveFooterSendControls({
      draftText: 'hi', runningTurns: [agyTurnMain], supportsSteer: false, requestedMode: 'steer',
      canSend: true, isQueueEdit: false, isMessageEdit: false, messageEditSubmitting: false,
    });
    assert.equal(agyControls.effectiveMode, 'queue');
    assert.equal(agyControls.gateMode('steer'), 'queue');
  });

  it('reproduces E-374: clicking Steer does NOT immediately insert a timeline message while HTTP is in-flight or on post-broadcast error, and loses Steer badge on settle', async (t) => {
    ensureTsxHooks();
    const [{ MessageBubble }, { PendingOutboundTray }, { ComposerQueuePanel }] = await Promise.all([
      import('../src/features/chat/MessageBubble.tsx'),
      import('../src/features/composer/PendingOutboundTray.tsx'),
      import('../src/features/composer/ComposerQueuePanel.tsx'),
    ]);

    const convId = 'conv-e374';
    const scopeKey = toScopeKey(convId, null);
    const activeTurn = makeTurn(convId, 'cc-lead', null);
    const pendingStore = createPendingOutboundStore();

    let resolvePost!: (v: { userMessage: ChatMessageRecord; dispatches: Array<{ partnerId: string; action: 'steered' }> }) => void;
    let rejectPost!: (err: Error) => void;
    let postCall = 0;
    let onPostCalled: (() => void) | null = null;
    const waitForPostCall = () => new Promise<void>((resolve) => { onPostCalled = resolve; });

    const ccMsg1: ChatMessageRecord = {
      id: 'msg-cc-1',
      rowId: 10,
      streamSeq: 10,
      conversationId: convId,
      threadId: null,
      senderKind: 'user',
      senderId: 'user',
      content: 'Steer mid-turn',
      mentions: [],
      clientMsgId: 'cmsg-cc-steer',
      createdAt: '2026-12-19T10:00:05.000Z',
    };

    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4320',
      createEventSource: () => ({ readyState: 1, onopen: null, onerror: null, addEventListener() {}, close() {} }),
      createClient: () => ({
        baseUrl: 'http://127.0.0.1:4320',
        buildEventsUrl: () => 'http://127.0.0.1:4320/api/events',
        postMessage: () => {
          postCall += 1;
          const p = new Promise((res, rej) => {
            resolvePost = res;
            rejectPost = rej;
          });
          onPostCalled?.();
          onPostCalled = null;
          return p;
        },
      }) as unknown as DaemonApiClient,
    });

    // Step 1: Simulate dispatchComposedSend on Claude Code Steer click -> submitPendingOutbound
    const post1Ready = waitForPostCall();
    const submitPromise = pendingStore.submitPendingOutbound(
      {
        clientMsgId: 'cmsg-cc-steer',
        conversationId: convId,
        threadId: null,
        rawDraft: 'Steer mid-turn',
        payload: { conversationId: convId, threadId: null, clientMsgId: 'cmsg-cc-steer', content: 'Steer mid-turn', deliveryMode: 'steer' },
      },
      (p) => store.sendMessage(p),
    );
    await post1Ready;
    assert.equal(postCall, 1);

    // Immediately after click (before HTTP resolves): message is ONLY in PendingOutboundTray, NOT in messagesByScope
    const pendingItems = pendingStore.getPendingOutboundItems(scopeKey);
    assert.equal(pendingItems.length, 1);
    assert.equal(store.getState().messagesByScope[scopeKey], undefined);
    const trayHtml = renderToStaticMarkup(createElement(PendingOutboundTray, { conversationId: convId, itemsOverride: pendingItems }));
    assert.match(trayHtml, /data-status="dispatching"/);

    // Even if server commitBroadcast() emits SSE message_created before dispatchTargets completes,
    // filterQueuedDmMessages hides it because clientMsgId is still in pendingClientMsgIds (timelineMerge.ts:122)!
    const visibleBeforeHttpResolves = filterQueuedDmMessages(
      [ccMsg1],
      undefined,
      false,
      undefined,
      pendingStore.getPendingClientMsgIds(scopeKey),
    );
    assert.equal(visibleBeforeHttpResolves.length, 0, 'Persisted SSE user message is hidden from timeline until HTTP completes');

    // Step 2: Resolve HTTP (no meta.deliveryMode persisted) -> now visible in timeline
    resolvePost({ userMessage: ccMsg1, dispatches: [{ partnerId: 'cc-lead', action: 'steered' }] });
    assert.equal(await submitPromise, true);
    assert.equal(pendingStore.getPendingOutboundItems(scopeKey).length, 0);

    const visibleAfterResolve = filterQueuedDmMessages(
      store.getState().messagesByScope[scopeKey] ?? [],
      undefined,
      false,
      undefined,
      pendingStore.getPendingClientMsgIds(scopeKey),
    );
    assert.equal(visibleAfterResolve.length, 1);

    // During active turn with pre-steer segments, isMidTurnSteer is true; AFTER turn settles, badge vanishes because meta.deliveryMode is missing!
    const timelineDuringTurn = buildMergedTimeline(visibleAfterResolve, [activeTurn]);
    assert.equal(timelineDuringTurn.find((e) => e.kind === 'message')?.isMidTurnSteer, true);
    assert.equal(isMidTurnSteerMessage(ccMsg1, []), false, 'After turn completes, steer badge is lost because meta.deliveryMode is unset');
    const settledBubbleHtml = renderToStaticMarkup(createElement(MessageBubble, {
      message: ccMsg1,
      conversationId: convId,
      threadId: null,
      senderLabel: 'You',
      isMidTurnSteer: isMidTurnSteerMessage(ccMsg1, []),
    }));
    assert.equal(settledBubbleHtml.includes('data-testid="steer-badge"'), false);

    // Step 3: Post-broadcast failure case -> SSE message_created arrived, HTTP failed -> timeline STILL hides persisted message!
    const ccMsgFail: ChatMessageRecord = { ...ccMsg1, id: 'msg-fail', rowId: 11, streamSeq: 11, clientMsgId: 'cmsg-cc-fail', content: 'Failing steer' };
    const post2Ready = waitForPostCall();
    const failPromise = pendingStore.submitPendingOutbound(
      {
        clientMsgId: 'cmsg-cc-fail',
        conversationId: convId,
        threadId: null,
        rawDraft: 'Failing steer',
        payload: { conversationId: convId, threadId: null, clientMsgId: 'cmsg-cc-fail', content: 'Failing steer', deliveryMode: 'steer' },
      },
      (p) => store.sendMessage(p),
    );
    await post2Ready;
    assert.equal(postCall, 2);
    rejectPost(new Error('steer failed after commitBroadcast'));
    assert.equal(await failPromise, false);
    const visibleAfterFail = filterQueuedDmMessages(
      [ccMsg1, ccMsgFail],
      undefined,
      false,
      undefined,
      pendingStore.getPendingClientMsgIds(scopeKey),
    );
    assert.deepEqual(visibleAfterFail.map((m) => m.id), [ccMsg1.id], 'Failed pendingOutbound item hides even already-broadcast message');

    // Step 4: Compare AGY queue path -> ComposerQueuePanel visibly shows queued item
    const agyQueuedItem: ConversationQueueItem = {
      messageId: 'msg-agy-q1',
      conversationId: 'conv-agy-1',
      threadId: null,
      recipientId: 'agy-lead',
      senderId: 'user',
      text: 'AGY queued follow-up',
      deliveryMode: 'steer',
      position: 0,
      createdAt: '2026-12-19T10:00:05.000Z',
      updatedAt: '2026-12-19T10:00:06.000Z',
    };
    const agyQueuedMsg: ChatMessageRecord = {
      id: 'msg-agy-q1',
      rowId: 20,
      streamSeq: 20,
      conversationId: 'conv-agy-1',
      threadId: null,
      senderKind: 'user',
      senderId: 'user',
      content: 'AGY queued follow-up',
      mentions: [],
      meta: { queuedPending: true },
      createdAt: '2026-12-19T10:00:05.000Z',
    };
    assert.equal(filterQueuedDmMessages([agyQueuedMsg], [agyQueuedItem], false).length, 0);
    const queueState = applyStreamEnvelope(createInitialDaemonState({}), {
      seq: 21,
      conversationId: 'conv-agy-1',
      threadId: null,
      timestamp: '2026-12-19T10:00:06.000Z',
      payload: { type: 'queue_updated', conversationId: 'conv-agy-1', threadId: null, items: [agyQueuedItem] },
    });
    assert.equal(queueState.queuedItemsByScope[toScopeKey('conv-agy-1', null)]?.length, 1);

    // Check daemonState ignores steer_applied SSE completely
    const baseWithTurn = {
      ...createInitialDaemonState({}),
      activeTurnsByScope: { [scopeKey]: { 'cc-lead': activeTurn } },
    };
    const steerEnvelope: DaemonStreamEnvelope = {
      seq: 99,
      conversationId: convId,
      threadId: null,
      timestamp: '2026-12-19T10:00:05.500Z',
      payload: {
        type: 'turn_event',
        daemonSessionId: activeTurn.daemonSessionId,
        event: {
          seq: 5,
          sessionId: activeTurn.daemonSessionId,
          turnId: activeTurn.turnId,
          partnerId: 'cc-lead',
          timestamp: '2026-12-19T10:00:05.500Z',
          kind: 'steer_applied',
          text: 'Steer mid-turn',
          outcome: 'injected',
        },
      },
    };
    const afterSteerEvent = applyStreamEnvelope(baseWithTurn, steerEnvelope);
    const beforeTurn = baseWithTurn.activeTurnsByScope[scopeKey]!['cc-lead']!;
    const afterTurn = afterSteerEvent.activeTurnsByScope[scopeKey]!['cc-lead']!;
    assert.equal(afterTurn.status, beforeTurn.status);
    assert.equal(afterTurn.textBuffer, beforeTurn.textBuffer);
    assert.deepEqual(afterTurn.segments, beforeTurn.segments);
    assert.deepEqual(afterTurn.toolCalls, beforeTurn.toolCalls);

    // Check ComposerQueuePanel renders AGY fallback_queued item with Steer badge and promotes queued items
    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });
    const agyConv = makeConversation('conv-agy-q', 'agy-lead', 'agy');
    const agyConvQueuedItem: ConversationQueueItem = { ...agyQueuedItem, conversationId: 'conv-agy-q' };
    let promoteOutcome: 'injected' | 'fallback_queued' = 'fallback_queued';
    globalThis.fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/conversations/conv-agy-q/queue' && (!init?.method || init.method === 'GET')) {
        return ok({ items: [agyConvQueuedItem] });
      }
      if (p === '/api/conversations/conv-agy-q/queue/msg-agy-q1/promote') {
        return ok({
          outcome: promoteOutcome,
          items: promoteOutcome === 'injected' ? [] : [agyConvQueuedItem],
        });
      }
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 });
      if (p === '/api/partners' || p === '/api/conversations' || p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class {
      addEventListener(): void {}
      close(): void {}
    };
    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4320');
    await daemonStore.loadConversationQueue('conv-agy-q', null);
    const panelHtml = renderToStaticMarkup(createElement(ComposerQueuePanel, { conversationId: 'conv-agy-q', threadId: null }));
    assert.match(panelHtml, /data-testid="composer-queue-panel"/);
    assert.match(panelHtml, /Steer/);
    assert.match(panelHtml, /AGY queued follow-up/);

    // AGY promote fallback_queued keeps item at index 0 with Steer badge
    const agyPromoteRes = await daemonStore.promoteQueuedMessage('conv-agy-q', 'msg-agy-q1', { recipientId: 'agy-lead', threadId: null });
    assert.equal(agyPromoteRes.outcome, 'fallback_queued');
    assert.equal(daemonStore.getState().queuedItemsByScope[toScopeKey('conv-agy-q', null)]?.length, 1);

    // Claude Code promote injected removes item from queue panel immediately despite unacked CLI write
    promoteOutcome = 'injected';
    const ccPromoteRes = await daemonStore.promoteQueuedMessage('conv-agy-q', 'msg-agy-q1', { recipientId: agyConv.members[0]!.partnerId, threadId: null });
    assert.equal(ccPromoteRes.outcome, 'injected');
    assert.equal(daemonStore.getState().queuedItemsByScope[toScopeKey('conv-agy-q', null)]?.length, 0);
  });
});
