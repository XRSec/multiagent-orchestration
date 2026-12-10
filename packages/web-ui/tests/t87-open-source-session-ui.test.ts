/**
 * Purpose: Verification suite for Track T87 Part B (native open-source-session client/store/UI, T86 parallel page removal, sidebar hiding, back breadcrumbs, and migrated T86 managed-harness continuation tests).
 * Context: Runs deterministically under Node >= 22.18 type stripping with TSX registerHooks, mock SSE/fetch, and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t87-open-source-session-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { openSourceSession } from '../src/api/sourceSessionClient.ts';
import { continueManagedHarnessRun } from '../src/api/managedHarnessesClient.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import { shouldExposeInspectProcess } from '../src/features/chat/scopeStreamModel.ts';
import {
  buildCommandPaletteEntries,
  isHiddenSourceSessionConversation,
  partitionConversationsByLifecycle,
} from '../src/features/sidebar/sidebarShortcutsModel.ts';
import {
  getBoundPartnerConversationIds,
  getPartnerRosterStatus,
  matchesDedicatedPartner,
} from '../src/features/sidebar/sidebarSelectors.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type RegisteredPartnerRecord,
  type SubagentPaneEntry,
  type TurnTrajectorySegment,
} from '../src/types/index.ts';
import { getPendingDeepLinkTarget, setPendingDeepLinkTarget } from '../src/utils/deepLinks.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

type StreamListener = (event: MessageEvent<string>) => void;

class MockSseSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly listeners = new Map<string, StreamListener[]>();

  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: StreamListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  close(): void { this.readyState = 2; }
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: `${name} desc`, defaultHarness: 'claude-code', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-10T01:00:00Z',
  };
}

function makeGroupConv(id = 'conv-group-1', title = 'T87 多人研发群'): ConversationRecord {
  return {
    id, kind: 'group', title, replyMode: 'mentioned', cwd: '/repo/mbot', keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'beta', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-10T01:00:00Z', updatedAt: '2026-12-10T01:00:00Z',
  };
}

function makeDmConv(id = 'conv-dm-1', dedicatedPartnerId?: string): ConversationRecord {
  return {
    id, kind: 'dm', title: 'Alpha 私聊', replyMode: 'lead', cwd: '/repo/mbot', keepAlive: true,
    ...(dedicatedPartnerId ? { dedicatedPartnerId } : {}),
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-10T01:00:00Z', updatedAt: '2026-12-10T01:00:00Z',
  };
}

function makeSourceSessionDm(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-src-1',
    kind: 'dm',
    title: 'Alpha',
    replyMode: 'all',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: 'conv-src-1', partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    meta: {
      extraDirs: ['/repo/mbot'],
      hiddenInSidebar: true,
      sourceGroupId: 'conv-group-1',
      sourceGroupTitle: 'T87 多人研发群',
      sourcePartnerId: 'alpha',
      sourceSessionExternalId: 'ext-real-1',
      sourceSessionHarness: 'claude-code',
    },
    createdAt: '2026-12-10T01:00:00Z',
    updatedAt: '2026-12-10T02:00:00Z',
    ...overrides,
  };
}

function makePartnerMsg(convId: string, id: string, content = 'Completed group check.'): ChatMessageRecord {
  const segments: TurnTrajectorySegment[] = [
    { kind: 'thinking', text: 'Inspecting files', startedAt: '2026-12-10T02:00:00Z', updatedAt: '2026-12-10T02:00:01Z' },
    { kind: 'tools', callIds: ['tc-1'], startedAt: '2026-12-10T02:00:02Z', updatedAt: '2026-12-10T02:00:03Z' },
    { kind: 'text', text: content, startedAt: '2026-12-10T02:00:04Z', updatedAt: '2026-12-10T02:00:05Z' },
  ];
  return {
    rowId: 2, id, streamSeq: 2, conversationId: convId, threadId: null,
    senderKind: 'partner', senderId: 'alpha', content, mentions: [], turnId: 'turn-1',
    createdAt: '2026-12-10T02:00:05Z',
    meta: {
      trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-real-1', turnId: 'turn-1' },
      trajectory: {
        thinking: 'Inspecting files',
        model: 'claude-sonnet-4-6',
        toolCalls: [{ toolCallId: 'tc-1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { path: 'src/app.ts' }, status: 'completed' }],
        segments,
        durationMs: 1200,
      },
    },
  };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'mh-run-1', parentConversationId: 'conv-group-1', parentThreadId: null, parentPartnerId: 'alpha',
    daemonSessionId: 'ds-mh-1', externalSessionId: 'ext-mh-1', harness: 'claude-code', role: 'reviewer',
    title: 'Code Review', cwd: '/repo/mbot', requestedModel: null, resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'partner-passive', effortLevel: 'medium', permissionMode: 'bypass', status: 'completed',
    brokerManaged: true, prompt: 'Review auth.ts', thinkingBuffer: 'Checking edge cases', textBuffer: 'All good',
    toolCalls: [], finalOutput: 'All good', errorMessage: null, contextTokens: 1200,
    startedAt: '2026-12-10T02:00:00Z', updatedAt: '2026-12-10T02:01:00Z', completedAt: '2026-12-10T02:01:00Z', durationMs: 60_000,
    ...overrides,
  };
}

async function mountMockStore(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
  cleanup: (fn: () => void) => void,
  extraHandler?: (url: URL, init?: RequestInit) => Response | null,
): Promise<MockSseSource> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  let capturedSse: MockSseSource | null = null;
  cleanup(() => {
    daemonStore.disconnectSse();
    setPendingDeepLinkTarget(null);
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });

  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  globalThis.fetch = async (input, init) => {
    const parsed = new URL(String(input));
    if (extraHandler) {
      const handled = extraHandler(parsed, init);
      if (handled) return handled;
    }
    const p = parsed.pathname;
    if (p === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length });
    if (p === '/api/partners') return jsonOk(partners);
    if (p === '/api/conversations') return jsonOk(convs);
    if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return jsonOk([]);
    if (p === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (p === '/api/models') return jsonOk({ models: [] });
    if (p === '/api/engines/status') return jsonOk({ engines: [] });
    if (p === '/api/settings') return jsonOk({});
    if (p.endsWith('/messages')) return jsonOk({ messages: [], hasMore: false });
    if (p.endsWith('/queue')) return jsonOk({ items: [] });
    if (p.endsWith('/group-wake')) return jsonOk({ wakes: [] });
    if (p.endsWith('/managed-harnesses')) return jsonOk({ runs: [] });
    if (p.endsWith('/workflow')) return jsonOk({ workflow: null });
    if (p.endsWith('/threads') || p.endsWith('/handoffs')) return jsonOk([]);
    return jsonOk({});
  };
  (globalThis as { EventSource?: unknown }).EventSource = class extends MockSseSource {
    constructor(url: string) { super(url); capturedSse = this; }
  };
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
  assert.ok(capturedSse);
  return capturedSse;
}

// ---------------------------------------------------------------------------
// Suite 1: Zero T86 Parallel Page Leftovers & Line/CSS/D7 Budgets
// ---------------------------------------------------------------------------

test('Suite 1: T86 parallel page/direct-session files are deleted and budgets/CSS/D7 are clean', () => {
  const deletedFiles = [
    'types/directSession.ts',
    'api/partnerSessionClient.ts',
    'store/directSessionState.ts',
    'features/chat/PartnerSessionComposer.tsx',
    'features/chat/partnerSessionHelpers.ts',
    'features/chat/ProcessSessionRouteView.tsx',
    'features/chat/processRoute.css',
  ];
  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.join(WEB_UI_SRC, rel)), false, `${rel} must be deleted`);
  }
  assert.equal(
    fs.existsSync(path.resolve(TEST_DIR, 't86-real-partner-session-ui.test.ts')),
    false,
    't86-real-partner-session-ui.test.ts must be deleted after migration',
  );

  for (const rel of [
    'types/index.ts',
    'store/daemonSse.ts',
    'store/daemonState.ts',
    'features/chat/index.ts',
    'features/chat/scopeStreamModel.ts',
    'features/chat/ScopeMessageStream.tsx',
    'features/subagent-columns/SubagentColumnPane.tsx',
  ]) {
    const src = readSrc(rel);
    assert.equal(src.includes('ProcessSessionRouteView'), false, `${rel} must not reference ProcessSessionRouteView`);
    assert.equal(src.includes('PartnerSessionComposer'), false, `${rel} must not reference PartnerSessionComposer`);
    assert.equal(src.includes('directSession'), false, `${rel} must not reference directSession`);
    assert.equal(src.includes('partner_direct_'), false, `${rel} must not reference partner_direct_`);
    assert.equal(src.includes('privateDirect'), false, `${rel} must not reference privateDirect`);
  }

  const touchedSrcFiles = [
    'api/sourceSessionClient.ts',
    'store/daemonStoreSourceSession.ts',
    'store/daemonStore.ts',
    'store/daemonStorePhase7.ts',
    'store/daemonState.ts',
    'store/daemonSse.ts',
    'types/index.ts',
    'types/phase7.ts',
    'features/chat/ScopeMessageStream.tsx',
    'features/chat/ConversationRouteBreadcrumbs.tsx',
    'features/chat/scopeStreamModel.ts',
    'features/subagent-columns/SubagentColumnPane.tsx',
    'features/sidebar/sidebarShortcutsModel.ts',
    'features/sidebar/sidebarSelectors.ts',
    'features/sidebar/SidebarPane.tsx',
    'features/partners/PartnersView.tsx',
  ];
  for (const rel of touchedSrcFiles) {
    const src = readSrc(rel);
    const lines = src.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
    assert.equal(src.includes('/Users/'), false, `${rel} must not embed machine-specific /Users/ path`);
  }

  const tokensCss = readSrc('styles/tokens.css');
  const headerCss = readSrc('features/chat/conversationHeader.css');
  const varMatches = headerCss.matchAll(/var\((--[a-zA-Z0-9_-]+)/g);
  for (const match of varMatches) {
    const token = match[1];
    if (token === '--content-header-h' || token === '--z-float' || token === '--mbot-sidebar-w') continue;
    assert.ok(tokensCss.includes(token), `Undefined CSS variable ${token} in conversationHeader.css`);
  }
});

// ---------------------------------------------------------------------------
// Suite 2: sourceSessionClient & ManagedHarness REST Client
// ---------------------------------------------------------------------------

test('Suite 2: sourceSessionClient and managedHarnessesClient call exact endpoints and surface server error messages', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const sourceDm = makeSourceSessionDm();
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/conversations/conv-group%2F1/open-source-session') {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          conversation: sourceDm,
          targetMessageId: 'msg-synced-2',
          syncedCount: 4,
          externalSessionId: 'ext-real-1',
          isHistorical: false,
        },
      }), { status: 200 });
    }
    if (pathname === '/api/conversations/conv-missing/open-source-session') {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'SOURCE_SESSION_NOT_FOUND', message: '该消息尚未关联底层 CLI 会话，无法打开原始会话。' },
      }), { status: 404 });
    }
    if (pathname === '/api/conversations/conv-raw-err/open-source-session') {
      return new Response(JSON.stringify({ message: '原始会话读取失败' }), { status: 500 });
    }
    return new Response(JSON.stringify({
      ok: true,
      data: { outcome: 'continued', runId: 'mh-run-2', run: makeManagedRun({ runId: 'mh-run-2', status: 'running' }) },
    }), { status: 200 });
  };

  const res = await openSourceSession('http://127.0.0.1:4310/', 'conv-group/1', {
    partnerId: 'alpha',
    externalSessionId: 'ext-real-1',
    harness: 'claude-code',
    messageId: 'msg-1',
    threadId: null,
  }, mockFetch);
  assert.equal(res.conversation.id, 'conv-src-1');
  assert.equal(res.targetMessageId, 'msg-synced-2');
  assert.equal(res.syncedCount, 4);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'http://127.0.0.1:4310/api/conversations/conv-group%2F1/open-source-session');
  assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {
    partnerId: 'alpha',
    externalSessionId: 'ext-real-1',
    harness: 'claude-code',
    messageId: 'msg-1',
    threadId: null,
  });

  await assert.rejects(
    () => openSourceSession('http://127.0.0.1:4310', 'conv-missing', { partnerId: 'alpha' }, mockFetch),
    /该消息尚未关联底层 CLI 会话，无法打开原始会话。/,
  );
  await assert.rejects(
    () => openSourceSession('http://127.0.0.1:4310', 'conv-raw-err', { partnerId: 'alpha' }, mockFetch),
    /原始会话读取失败/,
  );

  // Migrated from T86: continueManagedHarnessRun endpoint check
  const continued = await continueManagedHarnessRun('http://127.0.0.1:4310', 'mh-run-1', '继续检查边界', mockFetch);
  assert.equal(continued.outcome, 'continued');
  assert.equal(continued.runId, 'mh-run-2');
  assert.equal(calls[3].url, 'http://127.0.0.1:4310/api/managed-harnesses/mh-run-1/continue');
});

// ---------------------------------------------------------------------------
// Suite 3: daemonStore.openSourceSession & Migrated continueManagedHarness
// ---------------------------------------------------------------------------

test('Suite 3: daemonStore.openSourceSession upserts conversation, sets deep link, clears panes, and selects native conversation', async (t) => {
  const groupConv = makeGroupConv('conv-group-1');
  const existingDm = makeDmConv('conv-dm-1', 'alpha');
  const sourceDm = makeSourceSessionDm({ id: 'conv-src-1' });
  const syncedPartnerMsg = makePartnerMsg('conv-src-1', 'msg-synced-2', 'Synced real transcript reply');
  let fetchedMessagesConvId: string | null = null;

  await mountMockStore([groupConv, existingDm], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn), (url, init) => {
    if (url.pathname === '/api/conversations/conv-group-1/open-source-session' && init?.method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          conversation: sourceDm,
          targetMessageId: 'msg-synced-2',
          syncedCount: 2,
          externalSessionId: 'ext-real-1',
          isHistorical: true,
        },
      }), { status: 200 });
    }
    if (url.pathname === '/api/conversations/conv-src-1/messages') {
      fetchedMessagesConvId = 'conv-src-1';
      return new Response(JSON.stringify({
        ok: true,
        data: { messages: [syncedPartnerMsg], hasMore: false, oldestRowId: 2, newestRowId: 2 },
      }), { status: 200 });
    }
    return null;
  });

  await daemonStore.selectConversation('conv-group-1');
  daemonStore.openSubagentPane({
    paneId: 'managed:mh-run-1', conversationId: 'conv-group-1', threadId: null,
    rootToolCallId: 'mh-run-1', pathToolCallIds: ['mh-run-1'], depth: 1, roleLabel: 'reviewer', managedRunId: 'mh-run-1',
  });
  daemonStore.setActiveNav('settings');

  const res = await daemonStore.openSourceSession('conv-group-1', {
    partnerId: 'alpha',
    externalSessionId: 'ext-real-1',
    harness: 'claude-code',
    messageId: 'msg-group-1',
    threadId: null,
  });

  assert.equal(res.conversation.id, 'conv-src-1');
  const state = daemonStore.getState();
  assert.equal(state.activeConversationId, 'conv-src-1');
  assert.equal(state.activeThreadId, null);
  assert.equal(state.activeNav, 'chat');
  assert.equal(state.openSubagentPanes.length, 0);
  assert.equal(fetchedMessagesConvId, 'conv-src-1');
  const orderAfterInsert = state.conversations.map((c) => c.id);
  assert.equal(orderAfterInsert.filter((id) => id === 'conv-src-1').length, 1);
  assert.ok(orderAfterInsert.includes('conv-group-1') && orderAfterInsert.includes('conv-dm-1'));
  assert.equal(getPendingDeepLinkTarget()?.convId, 'conv-src-1');
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg-synced-2');

  // Re-opening updates existing entry in place without duplicating or reordering
  const updatedSourceDm = makeSourceSessionDm({ id: 'conv-src-1', title: 'Alpha (Updated)' });
  await mountMockStore([groupConv, sourceDm, existingDm], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn), (url, init) => {
    if (url.pathname === '/api/conversations/conv-group-1/open-source-session' && init?.method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          conversation: updatedSourceDm,
          targetMessageId: null,
          syncedCount: 0,
          externalSessionId: 'ext-real-1',
          isHistorical: false,
        },
      }), { status: 200 });
    }
    return null;
  });
  const beforeSecondOrder = daemonStore.getState().conversations.map((c) => c.id);
  await daemonStore.openSourceSession('conv-group-1', { partnerId: 'alpha' });
  const afterSecond = daemonStore.getState();
  assert.deepEqual(afterSecond.conversations.map((c) => c.id), beforeSecondOrder);
  const updatedEntry = afterSecond.conversations.find((c) => c.id === 'conv-src-1');
  assert.equal(updatedEntry?.title, 'Alpha (Updated)');
});

test('Suite 3b (migrated T86): daemonStore.continueManagedHarness switches open pane to resumed runId', async (t) => {
  const initialRun = makeManagedRun({ runId: 'mh-run-1', status: 'completed', externalSessionId: 'ext-mh-1' });
  const resumedRun = makeManagedRun({ runId: 'mh-run-2', status: 'running', externalSessionId: 'ext-mh-1', prompt: '继续分析' });
  await mountMockStore([makeGroupConv()], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn), (url, init) => {
    if (url.pathname === '/api/managed-harnesses/mh-run-1/continue' && init?.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, data: { outcome: 'continued', runId: 'mh-run-2', run: resumedRun } }), { status: 200 });
    }
    return null;
  });

  daemonStore.openManagedHarnessPane(initialRun);
  assert.equal(daemonStore.getState().openSubagentPanes[0]?.managedRunId, 'mh-run-1');

  const res = await daemonStore.continueManagedHarness('mh-run-1', '继续分析');
  assert.equal(res.runId, 'mh-run-2');
  assert.equal(daemonStore.getState().openSubagentPanes[0]?.managedRunId, 'mh-run-2');
  assert.equal(daemonStore.getState().openSubagentPanes[0]?.paneId, 'managed:mh-run-2');
});

// ---------------------------------------------------------------------------
// Suite 4: ScopeMessageStream & Native ChatTimelinePane + ComposerBar + UnifiedModelSelector
// ---------------------------------------------------------------------------

test('Suite 4: ScopeMessageStream hides 看过程 ↗ in 1:1 DM & source-session DM, shows in group, and native ComposerBar renders UnifiedModelSelector', async (t) => {
  ensureTsxHooks();
  const groupConv = makeGroupConv('conv-g1');
  const dmConv = makeDmConv('conv-d1', 'alpha');
  const sourceSessionDm = makeSourceSessionDm({ id: 'conv-src-1', meta: { hiddenInSidebar: true, sourceGroupId: 'conv-g1', sourceGroupTitle: 'T87 多人研发群', sourceSessionExternalId: 'ext-real-1' } });
  const partnerAlpha = makePartner('alpha', 'Alpha');
  const partnerBeta = makePartner('beta', 'Beta');
  const sse = await mountMockStore([groupConv, dmConv, sourceSessionDm], [partnerAlpha, partnerBeta], (fn) => t.after(fn));

  for (const [seq, convId, msgId] of [
    [2, 'conv-g1', 'msg-g1'],
    [3, 'conv-d1', 'msg-d1'],
    [4, 'conv-src-1', 'msg-src-1'],
  ] as const) {
    sse.emit('message_created', {
      seq, conversationId: convId, threadId: null, timestamp: '2026-12-10T02:00:05Z',
      payload: { type: 'message_created', message: makePartnerMsg(convId, msgId) },
    });
  }

  assert.equal(shouldExposeInspectProcess(groupConv), true);
  assert.equal(shouldExposeInspectProcess(dmConv), false);
  assert.equal(shouldExposeInspectProcess(sourceSessionDm), false);

  const [{ createElement }, { renderToStaticMarkup }, { ScopeMessageStream }, { ChatTimelinePane }, { ComposerBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ScopeMessageStream.tsx'),
    import('../src/features/chat/ChatTimelinePane.tsx'),
    import('../src/features/composer/ComposerBar.tsx'),
  ]);

  const groupHtml = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: 'conv-g1' }));
  assert.ok(groupHtml.includes('data-testid="msg-inspect-process-btn"'));

  const dmHtml = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: 'conv-d1' }));
  assert.ok(dmHtml.includes('data-testid="settled-execution-summary"'));
  assert.equal(dmHtml.includes('data-testid="msg-inspect-process-btn"'), false);

  const sourceDmHtml = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: 'conv-src-1' }));
  assert.ok(sourceDmHtml.includes('data-testid="settled-execution-summary"'));
  assert.equal(sourceDmHtml.includes('data-testid="msg-inspect-process-btn"'), false);

  // Native ChatTimelinePane + full ComposerBar (including UnifiedModelSelector) for opened source-session DM
  const timelineHtml = renderToStaticMarkup(createElement(ChatTimelinePane, { conversationId: 'conv-src-1' }));
  assert.ok(timelineHtml.includes('data-testid="source-group-back-btn"'));
  assert.ok(timelineHtml.includes('data-testid="source-group-crumb"'));
  assert.equal(timelineHtml.includes('data-testid="msg-inspect-process-btn"'), false);

  const composerHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-src-1', threadId: null }));
  assert.ok(composerHtml.includes('mbot-composer-box'));
  assert.ok(composerHtml.includes('data-testid="unified-model-selector"'));
  assert.ok(composerHtml.includes('mbot-composer-perm-pill'));

  const streamSrc = readSrc('features/chat/ScopeMessageStream.tsx');
  assert.match(streamSrc, /daemonStore\.openSourceSession\(conversationId,\s*\{[\s\S]*?partnerId:\s*message\.senderId/);
  assert.match(streamSrc, /showToast\(\{\s*kind:\s*'error'/);
});

// ---------------------------------------------------------------------------
// Suite 5: Sidebar, Command Palette & Partner Roster Hide meta.hiddenInSidebar === true
// ---------------------------------------------------------------------------

test('Suite 5: partitionConversationsByLifecycle, Command Palette, partner roster, and SidebarPane hide hiddenInSidebar conversations', async (t) => {
  ensureTsxHooks();
  const groupConv = makeGroupConv('conv-g1', '研发主群');
  const realDm = makeDmConv('conv-dm-alpha', 'alpha');
  const hiddenActive = makeSourceSessionDm({ id: 'conv-hidden-active', title: 'Alpha (Hidden Active)', dedicatedPartnerId: 'alpha' });
  const hiddenArchived = makeSourceSessionDm({ id: 'conv-hidden-arch', title: 'Alpha (Hidden Archived)', archivedAt: '2026-12-10T03:00:00Z' });
  const hiddenTrashed = makeSourceSessionDm({ id: 'conv-hidden-trash', title: 'Alpha (Hidden Trashed)', trashedAt: '2026-12-10T03:00:00Z' });
  const allConvs = [groupConv, realDm, hiddenActive, hiddenArchived, hiddenTrashed];
  const partners = [makePartner('alpha', 'Alpha'), makePartner('beta', 'Beta')];

  assert.equal(isHiddenSourceSessionConversation(hiddenActive), true);
  assert.equal(isHiddenSourceSessionConversation(realDm), false);
  assert.equal(isHiddenSourceSessionConversation(groupConv), false);

  const partitions = partitionConversationsByLifecycle(allConvs);
  assert.deepEqual(partitions.active.map((c) => c.id), ['conv-g1', 'conv-dm-alpha']);
  assert.deepEqual(partitions.archived.map((c) => c.id), []);
  assert.deepEqual(partitions.trashed.map((c) => c.id), []);

  const paletteEntries = buildCommandPaletteEntries({
    conversations: allConvs,
    partners,
    activeConversationId: 'conv-g1',
  });
  const convEntryIds = paletteEntries.filter((e) => e.section === 'conversations').map((e) => e.conversationId);
  assert.deepEqual(convEntryIds, ['conv-g1', 'conv-dm-alpha']);

  // Dedicated partner matching & roster status must ignore hidden source sessions
  assert.equal(matchesDedicatedPartner(hiddenActive, 'alpha'), false);
  assert.equal(matchesDedicatedPartner(realDm, 'alpha'), true);
  const rosterWithoutRealDm = getPartnerRosterStatus({
    partnerId: 'alpha',
    sortedConversations: [groupConv, hiddenActive],
    activeConversationId: null,
    activeTurnsByScope: {},
    permissionsByConv: {},
    messagesByScope: {},
    lastReadSeqByConv: {},
  });
  assert.equal(rosterWithoutRealDm.latestDmId, null);
  assert.equal(getBoundPartnerConversationIds(partners, [groupConv, hiddenActive]).size, 0);

  await mountMockStore(allConvs, partners, (fn) => t.after(fn));
  const [{ createElement }, { renderToStaticMarkup }, { SidebarPane }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/SidebarPane.tsx'),
  ]);
  const sidebarHtml = renderToStaticMarkup(createElement(SidebarPane, {}));
  assert.ok(sidebarHtml.includes('研发主群'));
  assert.equal(sidebarHtml.includes('Alpha (Hidden Active)'), false);
  assert.equal(sidebarHtml.includes('Alpha (Hidden Archived)'), false);
  assert.equal(sidebarHtml.includes('Alpha (Hidden Trashed)'), false);
});

// ---------------------------------------------------------------------------
// Suite 6: ConversationRouteBreadcrumbs Back Navigation
// ---------------------------------------------------------------------------

test('Suite 6: ConversationRouteBreadcrumbs renders clickable ← <sourceGroupTitle> back navigation and hides project crumb', async (t) => {
  ensureTsxHooks();
  const liveGroup = makeGroupConv('conv-group-live', '实时群标题');
  const sourceFromLive = makeSourceSessionDm({
    id: 'conv-src-live',
    title: 'Alpha',
    meta: {
      extraDirs: ['/repo/should-hide'],
      hiddenInSidebar: true,
      sourceGroupId: 'conv-group-live',
      sourceGroupTitle: '旧群标题',
      sourceSessionExternalId: 'ext-live-99',
    },
  });
  const sourceMetaFallback = makeSourceSessionDm({
    id: 'conv-src-meta',
    title: 'Beta',
    meta: {
      hiddenInSidebar: true,
      sourceGroupId: 'conv-group-unloaded',
      sourceGroupTitle: '元数据群标题',
    },
  });
  const sourceDefaultFallback = makeSourceSessionDm({
    id: 'conv-src-default',
    title: 'Gamma',
    meta: {
      hiddenInSidebar: true,
      sourceGroupId: 'conv-group-notitle',
    },
  });

  await mountMockStore([liveGroup, sourceFromLive, sourceMetaFallback, sourceDefaultFallback], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn));

  const [{ createElement }, { renderToStaticMarkup }, { ConversationRouteBreadcrumbs }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ConversationRouteBreadcrumbs.tsx'),
  ]);

  const liveHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: sourceFromLive }));
  assert.ok(liveHtml.includes('data-testid="source-group-back-btn"'));
  assert.ok(liveHtml.includes('aria-label="返回原群"'));
  assert.ok(liveHtml.includes('data-testid="source-group-crumb"'));
  assert.ok(liveHtml.includes('实时群标题'));
  assert.equal(liveHtml.includes('旧群标题'), false);
  assert.ok(liveHtml.includes('ext-live-99'));
  assert.ok(liveHtml.includes('Alpha'));
  assert.equal(liveHtml.includes('mbot-crumb--project'), false);
  assert.equal(liveHtml.includes('should-hide'), false);

  const metaHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: sourceMetaFallback }));
  assert.ok(metaHtml.includes('元数据群标题'));

  const defaultHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: sourceDefaultFallback }));
  assert.ok(defaultHtml.includes('原群聊'));

  const crumbSrc = readSrc('features/chat/ConversationRouteBreadcrumbs.tsx');
  assert.match(crumbSrc, /daemonStore\.selectConversation\(target\.groupId\)/);
});

// ---------------------------------------------------------------------------
// Suite 7 (Migrated T86): ManagedHarnessColumnView Post-Completion Continuation
// ---------------------------------------------------------------------------

test('Suite 7 (migrated T86): ManagedHarnessColumnView renders post-completion continuation input iff externalSessionId is present', async (t) => {
  ensureTsxHooks();
  const finishedWithSession = makeManagedRun({ runId: 'mh-done-1', status: 'completed', externalSessionId: 'ext-mh-1' });
  const finishedNoSession = makeManagedRun({ runId: 'mh-done-2', status: 'failed', externalSessionId: null });
  const runningRun = makeManagedRun({ runId: 'mh-run-live', status: 'running', externalSessionId: 'ext-mh-2' });

  const sse = await mountMockStore([makeGroupConv()], [makePartner('alpha', 'Alpha')], (fn) => t.after(fn));
  for (const run of [finishedWithSession, finishedNoSession, runningRun]) {
    sse.emit('managed_harness_updated', {
      seq: 10, conversationId: 'conv-group-1', timestamp: '2026-12-10T02:01:00Z',
      payload: { type: 'managed_harness_updated', run },
    });
  }

  const [{ createElement }, { renderToStaticMarkup }, { ManagedHarnessColumnView }] = await Promise.all([
    import('react'), import('react-dom/server'), import('../src/features/subagent-columns/ManagedHarnessColumnView.tsx'),
  ]);

  const baseEntry: SubagentPaneEntry = {
    paneId: 'managed:mh-done-1', conversationId: 'conv-group-1', threadId: null,
    rootToolCallId: 'mh-done-1', pathToolCallIds: ['mh-done-1'], depth: 1, roleLabel: 'reviewer', managedRunId: 'mh-done-1',
  };
  const doneWithSessionHtml = renderToStaticMarkup(createElement(ManagedHarnessColumnView, { entry: baseEntry, onClose: () => undefined }));
  assert.ok(doneWithSessionHtml.includes('继续在该子会话中追问…'));
  assert.ok(doneWithSessionHtml.includes('data-testid="managed-harness-continue-btn"'));
  assert.ok(doneWithSessionHtml.includes('继续对话'));
  assert.equal(doneWithSessionHtml.includes('data-testid="managed-harness-abort-btn"'), false);

  const doneNoSessionHtml = renderToStaticMarkup(createElement(ManagedHarnessColumnView, {
    entry: { ...baseEntry, paneId: 'managed:mh-done-2', managedRunId: 'mh-done-2', rootToolCallId: 'mh-done-2', pathToolCallIds: ['mh-done-2'] },
    onClose: () => undefined,
  }));
  assert.equal(doneNoSessionHtml.includes('data-testid="managed-harness-controls"'), false);

  const runningHtml = renderToStaticMarkup(createElement(ManagedHarnessColumnView, {
    entry: { ...baseEntry, paneId: 'managed:mh-run-live', managedRunId: 'mh-run-live', rootToolCallId: 'mh-run-live', pathToolCallIds: ['mh-run-live'] },
    onClose: () => undefined,
  }));
  assert.ok(runningHtml.includes('data-testid="managed-harness-steer-submit"'));
  assert.ok(runningHtml.includes('data-testid="managed-harness-abort-btn"'));
});
