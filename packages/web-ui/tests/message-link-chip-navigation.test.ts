/**
 * Purpose: Unit, controller-integration, and AST-budget tests for A-152 message link chip click navigation.
 * Context: Covers exact mbot:// fixture (standalone & CJK-adjacent), canonical /chat/:convId routing, older-page pagination, and inaccessible target feedback.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/message-link-chip-navigation.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:path, node:url, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parseInlineSpans } from '../src/features/chat/markdownParser.ts';
import { plainTextToTipTapDoc, tipTapDocToPlainText } from '../src/features/composer/composerTokenCodec.ts';
import {
  clearPendingMessageTarget,
  getPendingDeepLinkTarget,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';
import { parseMbotProtocolUrl } from '../src/utils/mbotProtocol.ts';
import {
  buildCanonicalWorkbenchUrl,
  extractInternalWorkbenchLinks,
  navigateToWorkbenchLink,
  parseInternalWorkbenchLink,
  removeInternalWorkbenchLinkFromDraft,
} from '../src/utils/workbenchLinkChip.ts';
import { parseWorkbenchRoute } from '../src/utils/workbenchRouter.ts';
import { toScopeKey, type ChatMessageRecord, type ConversationRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

const FIXTURE_CONV_ID = 'conv_de6a82cb-d986-4d87-92d0-2401eae1789c';
const FIXTURE_MSG_ID = 'msg_4dbfe9b1-3842-4984-aefc-852c2ad1cd22';
const FIXTURE_URL = `mbot://chat/${FIXTURE_CONV_ID}?msg=${FIXTURE_MSG_ID}`;
const OTHER_CONV_ID = 'conv_00000000-0000-4000-8000-000000000001';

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

class IdleEventSource {
  onopen: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.(new Event('open')));
  }
  addEventListener(): void { /* no-op */ }
  removeEventListener(): void { /* no-op */ }
  close(): void { /* no-op */ }
}

function makeConversation(id: string, title: string): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title,
    replyMode: 'all',
    cwd: '/repo/synthetic',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeMessage(convId: string, id: string, rowId: number, content: string): ChatMessageRecord {
  return {
    id,
    rowId,
    streamSeq: rowId,
    conversationId: convId,
    threadId: null,
    senderKind: 'user',
    senderId: 'user',
    content,
    mentions: [],
    createdAt: '2026-12-19T00:00:00.000Z',
  };
}

function createWindowHarness(initialUrl: string) {
  let current = new URL(initialUrl, 'http://127.0.0.1:15173');
  const pushedUrls: string[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const win = {
    location: {
      get pathname() { return current.pathname; },
      get search() { return current.search; },
      get origin() { return current.origin; },
    },
    history: {
      state: null as unknown,
      pushState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) {
          pushedUrls.push(String(url));
          current = new URL(String(url), current.href);
        }
      },
      replaceState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) {
          current = new URL(String(url), current.href);
        }
      },
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      for (const fn of listeners.get(event.type) ?? []) fn();
      return true;
    },
  };
  return { win, pushedUrls, getPathAndSearch: () => `${current.pathname}${current.search}` };
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function closeHttpServerSafely(server: http.Server | null, sockets: Set<Socket>): Promise<void> {
  if (!server) return;
  for (const socket of sockets) {
    try { socket.destroy(); } catch { /* ignore */ }
  }
  sockets.clear();
  try { server.closeAllConnections?.(); } catch { /* ignore */ }
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function startSyntheticDaemonServer(
  conversations: readonly ConversationRecord[],
  messagesByConv: Readonly<Record<string, readonly ChatMessageRecord[]>>,
) {
  const sendOk = (res: http.ServerResponse, data: unknown): void => {
    if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data }));
  };
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    res.setHeader('connection', 'close');
    if (reqUrl.pathname === '/api/health') {
      sendOk(res, { ok: true, latestSeq: 0, uptimeMs: 1 });
      return;
    }
    if (
      reqUrl.pathname === '/api/partners' ||
      reqUrl.pathname === '/api/permissions' ||
      reqUrl.pathname === '/api/permissions/pending' ||
      reqUrl.pathname === '/api/routines'
    ) {
      sendOk(res, []);
      return;
    }
    if (reqUrl.pathname === '/api/settings') {
      sendOk(res, {});
      return;
    }
    if (reqUrl.pathname === '/api/conversations') {
      sendOk(res, conversations);
      return;
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const convId = decodeURIComponent(msgMatch[1]);
      const all = messagesByConv[convId] ?? [];
      const limit = Number(reqUrl.searchParams.get('limit') ?? 50);
      const beforeRowIdRaw = reqUrl.searchParams.get('beforeRowId');
      const filtered = beforeRowIdRaw ? all.filter((m) => m.rowId < Number(beforeRowIdRaw)) : all;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      sendOk(res, {
        messages: slice,
        hasMore: slice.length < filtered.length,
        oldestRowId: slice[0]?.rowId ?? null,
        newestRowId: slice[slice.length - 1]?.rowId ?? null,
      });
      return;
    }
    if (/^\/api\/conversations\/[^/]+\/(threads|permissions|handoffs|queued|managed-harnesses|active-turns)$/.test(reqUrl.pathname)) {
      sendOk(res, []);
      return;
    }
    sendOk(res, {});
  });
  return server;
}

test('parses exact mbot:// fixture standalone and adjacent to Chinese text without whitespace', () => {
  const route = parseMbotProtocolUrl(FIXTURE_URL);
  assert.deepEqual(route, {
    kind: 'chat',
    convId: FIXTURE_CONV_ID,
    msgId: FIXTURE_MSG_ID,
    threadId: null,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: false,
  });

  const cases = [
    FIXTURE_URL,
    `${FIXTURE_URL}请立即查看这段内容`,
    `参见${FIXTURE_URL}这段上下文`,
    `[引用消息](${FIXTURE_URL})紧跟中文`,
  ];
  for (const input of cases) {
    const extracted = extractInternalWorkbenchLinks(input);
    assert.equal(extracted.length, 1, `Expected 1 link in: ${input}`);
    assert.equal(extracted[0]?.href, FIXTURE_URL);
    assert.equal(extracted[0]?.convId, FIXTURE_CONV_ID);
    assert.equal(extracted[0]?.msgId, FIXTURE_MSG_ID);
    assert.equal(extracted[0]?.kindLabel, '消息');

    const mdSpans = parseInlineSpans(input);
    const mdLink = mdSpans.find((s) => s.type === 'link');
    assert.ok(mdLink && mdLink.type === 'link', `Expected markdown link in: ${input}`);
    assert.equal(mdLink.href, FIXTURE_URL);

    const doc = plainTextToTipTapDoc(input, {
      skills: [],
      mentionCandidates: [],
      conversations: [{ id: FIXTURE_CONV_ID, title: '目标会话' }],
    });
    assert.equal(tipTapDocToPlainText(doc), input);
    const chips = (doc.content[0]?.content ?? []).filter((n) => n.type === 'composerChip');
    assert.equal(chips.length, 1);
    const attrs = chips[0]?.attrs as { convId?: string; messageId?: string; href?: string };
    assert.equal(attrs.convId, FIXTURE_CONV_ID);
    assert.equal(attrs.messageId, FIXTURE_MSG_ID);
    assert.equal(attrs.href, FIXTURE_URL);
  }
});

test('removeInternalWorkbenchLinkFromDraft preserves draft, Chinese suffix, and longer prefix-sharing links', () => {
  const shortLink = `${FIXTURE_URL}`;
  const longerLink = `${FIXTURE_URL}0`;
  const draft = `前文 ${shortLink}紧跟中文，保留 ${longerLink}`;
  const removed = removeInternalWorkbenchLinkFromDraft(draft, shortLink);
  assert.equal(removed, `前文 紧跟中文，保留 ${longerLink}`);
  assert.equal(removeInternalWorkbenchLinkFromDraft(`${shortLink}紧跟中文`, shortLink), '紧跟中文');
});

test('navigateToWorkbenchLink pushes canonical /chat/:convId URL so popstate switches away from another chat or settings', async () => {
  ensureTsxHooks();
  const { createWorkbenchUrlSyncController } = await import('../src/hooks/useWorkbenchUrlSync.ts');
  const parsed = parseInternalWorkbenchLink(FIXTURE_URL);
  assert.ok(parsed);
  assert.equal(buildCanonicalWorkbenchUrl(parsed), `/chat/${FIXTURE_CONV_ID}?msg=${FIXTURE_MSG_ID}`);

  const legacyRoute = parseWorkbenchRoute(`/chat/${OTHER_CONV_ID}`, `?conv=${FIXTURE_CONV_ID}&msg=${FIXTURE_MSG_ID}`);
  assert.equal(legacyRoute.kind === 'chat' ? legacyRoute.convId : '', OTHER_CONV_ID);

  for (const startUrl of [`/chat/${OTHER_CONV_ID}`, '/settings/general', '/']) {
    const harness = createWindowHarness(startUrl);
    const selected: string[] = [];
    const navChanges: string[] = [];
    let activeNav: 'chat' | 'settings' = startUrl.startsWith('/settings') ? 'settings' : 'chat';
    let activeConv: string | null = startUrl.startsWith('/chat/') ? OTHER_CONV_ID : null;
    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

    try {
      setPendingDeepLinkTarget(null);
      const store = {
        getState: () => ({
          activeNav,
          activeSettingsTab: 'general' as const,
          activeConversationId: activeConv,
          activeThreadId: null,
          conversations: [makeConversation(OTHER_CONV_ID, 'Other'), makeConversation(FIXTURE_CONV_ID, 'Target')],
          connectionStatus: 'connected' as const,
          openSubagentPanes: [],
        }),
        setActiveNav(nav: 'chat' | 'settings' | 'partners' | 'routines') {
          navChanges.push(nav);
          activeNav = nav === 'settings' ? 'settings' : 'chat';
        },
        openSettings() { activeNav = 'settings'; },
        openNewCollaborationHome() { activeConv = null; activeNav = 'chat'; },
        async selectConversation(id: string | null) { selected.push(id ?? 'null'); activeConv = id; },
        async openThread() { /* no-op */ },
        closeThread() { /* no-op */ },
        clearSubagentPanes() { /* no-op */ },
      };
      const ctrl = createWorkbenchUrlSyncController({
        win: harness.win,
        store: store as never,
        getSubagentState: () => ({ activeRouteKey: null } as never),
        isHiddenSettingsTab: () => false,
      });
      harness.win.addEventListener('popstate', () => ctrl.handlePopState());

      navigateToWorkbenchLink(parsed);
      assert.equal(harness.getPathAndSearch(), `/chat/${FIXTURE_CONV_ID}?msg=${FIXTURE_MSG_ID}`);
      assert.deepEqual(selected, [FIXTURE_CONV_ID]);
      assert.equal(activeNav, 'chat');
      assert.equal(getPendingDeepLinkTarget()?.convId, FIXTURE_CONV_ID);
      assert.equal(getPendingDeepLinkTarget()?.msgId, FIXTURE_MSG_ID);
      if (startUrl.startsWith('/settings')) assert.deepEqual(navChanges, ['chat']);
    } finally {
      setPendingDeepLinkTarget(null);
      if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  }
});

test('openInternalWorkbenchLink paginates unmounted older target messages and reports inaccessible targets', async (t) => {
  ensureTsxHooks();
  const convA = makeConversation(OTHER_CONV_ID, 'Source');
  const convB = makeConversation(FIXTURE_CONV_ID, 'Target');
  const allMsgs: ChatMessageRecord[] = [];
  for (let i = 1; i <= 75; i += 1) {
    allMsgs.push(makeMessage(FIXTURE_CONV_ID, i === 5 ? FIXTURE_MSG_ID : `msg_other_${i}`, i, `Body ${i}`));
  }
  const server = startSyntheticDaemonServer([convA, convB], {
    [OTHER_CONV_ID]: [makeMessage(OTHER_CONV_ID, 'msg_src_1', 1, FIXTURE_URL)],
    [FIXTURE_CONV_ID]: allMsgs,
  });
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness(`/chat/${OTHER_CONV_ID}`);
  let storeMod: typeof import('../src/store/daemonStore.ts') | null = null;
  let toastMod: typeof import('../src/components/ui/Toast.tsx') | null = null;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      storeMod?.daemonStore.disconnectSse();
    } catch { /* ignore */ }
    try {
      setPendingDeepLinkTarget(null);
    } catch { /* ignore */ }
    try {
      if (toastMod) {
        for (const item of toastMod.getToastSnapshot()) toastMod.dismissToast(item.id);
      }
    } catch { /* ignore */ }
    try {
      await closeHttpServerSafely(server, sockets);
    } finally {
      if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
      else Reflect.deleteProperty(globalThis, 'EventSource');
      if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  };
  t.after(cleanup);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: IdleEventSource });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

    const [loadedStore, loadedToast, { openInternalWorkbenchLink }, { routeMbotProtocolUrl }] = await Promise.all([
      import('../src/store/daemonStore.ts'),
      import('../src/components/ui/Toast.tsx'),
      import('../src/features/chat/WorkbenchLinkChip.tsx'),
      import('../src/features/desktop-handoff/DesktopDeepLinkHost.tsx'),
    ]);
    storeMod = loadedStore;
    toastMod = loadedToast;
    const { daemonStore } = loadedStore;
    const { getToastSnapshot } = loadedToast;

    await daemonStore.setDaemonBaseUrl(baseUrl);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(daemonStore.getState().connectionStatus, 'connected', daemonStore.getState().lastError ?? undefined);
    await daemonStore.selectConversation(OTHER_CONV_ID);

    // 1. Inaccessible conversation: stays on current conversation and emits visible warning toast.
    const missingConvLink = parseInternalWorkbenchLink('mbot://chat/conv_missing_target?msg=msg_nope');
    assert.ok(missingConvLink);
    assert.equal(openInternalWorkbenchLink(missingConvLink), false);
    assert.equal(daemonStore.getState().activeConversationId, OTHER_CONV_ID);
    assert.equal(harness.getPathAndSearch(), `/chat/${OTHER_CONV_ID}`);
    assert.ok(getToastSnapshot().some((item) => item.kind === 'warning' && item.detail === 'conv_missing_target'));

    // 2. Older unmounted target message: switches conversation, loads older page, preserves pending target.
    const fixtureLink = parseInternalWorkbenchLink(FIXTURE_URL);
    assert.ok(fixtureLink);
    assert.equal(routeMbotProtocolUrl(FIXTURE_URL), 'chat');
    const deadline = Date.now() + 3000;
    const targetScope = toScopeKey(FIXTURE_CONV_ID, null);
    while (Date.now() < deadline && !daemonStore.getState().messagesByScope[targetScope]?.some((m) => m.id === FIXTURE_MSG_ID)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeConversationId, FIXTURE_CONV_ID);
    assert.equal(harness.getPathAndSearch(), `/chat/${FIXTURE_CONV_ID}?msg=${FIXTURE_MSG_ID}`);
    assert.ok(daemonStore.getState().messagesByScope[targetScope]?.some((m) => m.id === FIXTURE_MSG_ID));
    assert.equal(getPendingDeepLinkTarget()?.msgId, FIXTURE_MSG_ID);
    clearPendingMessageTarget(FIXTURE_MSG_ID);

    // 3. Existing conversation but missing message ID: clears stale pending target and emits warning toast.
    const missingMsgId = 'msg_deleted_or_inaccessible';
    const missingMsgLink = parseInternalWorkbenchLink(`mbot://chat/${FIXTURE_CONV_ID}?msg=${missingMsgId}`);
    assert.ok(missingMsgLink);
    assert.equal(openInternalWorkbenchLink(missingMsgLink), true);
    const missingDeadline = Date.now() + 3000;
    while (Date.now() < missingDeadline && !getToastSnapshot().some((item) => item.detail === missingMsgId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(getPendingDeepLinkTarget(), null);
    assert.ok(getToastSnapshot().some((item) => item.kind === 'warning' && item.detail === missingMsgId));
  } finally {
    await cleanup();
  }
});

test('openInternalWorkbenchLink handles topic pagination, inaccessible topic, process links, and superseding navigation', async (t) => {
  ensureTsxHooks();
  const convA = makeConversation(OTHER_CONV_ID, 'Source');
  const convB = makeConversation(FIXTURE_CONV_ID, 'Target');
  const threadId = 'th_topic_1';
  const missingThreadId = 'th_topic_missing';
  const threadMsgs: ChatMessageRecord[] = [];
  for (let i = 1; i <= 50; i += 1) {
    threadMsgs.push({
      ...makeMessage(FIXTURE_CONV_ID, i === 4 ? 'msg_topic_old' : `msg_th_${i}`, i, `Topic body ${i}`),
      threadId,
    });
  }
  let slowOlderGate: Deferred<void> | null = null;
  let olderCallsForOther = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    res.setHeader('connection', 'close');
    const sendOk = (data: unknown) => {
      if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data }));
    };
    if (reqUrl.pathname === '/api/health') return void sendOk({ ok: true, latestSeq: 0, uptimeMs: 1 });
    if (['/api/partners', '/api/permissions', '/api/permissions/pending', '/api/routines'].includes(reqUrl.pathname)) return void sendOk([]);
    if (reqUrl.pathname === '/api/settings') return void sendOk({});
    if (reqUrl.pathname === '/api/conversations') return void sendOk([convA, convB]);
    if (reqUrl.pathname === `/api/conversations/${FIXTURE_CONV_ID}/threads`) {
      return void sendOk([{ id: threadId, conversationId: FIXTURE_CONV_ID, threadRootId: 'msg_root_1', title: 'Topic One', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const convId = decodeURIComponent(msgMatch[1]);
      const tid = reqUrl.searchParams.get('threadId');
      const before = reqUrl.searchParams.get('beforeRowId');
      if (convId === OTHER_CONV_ID && before) {
        olderCallsForOther += 1;
        const gate = slowOlderGate;
        if (gate) {
          void gate.promise.then(() => {
            sendOk({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null });
          });
          return;
        }
        return void sendOk({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null });
      }
      const source = convId === OTHER_CONV_ID
        ? Array.from({ length: 40 }, (_, i) => makeMessage(OTHER_CONV_ID, `msg_a_${i + 1}`, i + 1, `A ${i + 1}`))
        : tid === threadId
          ? threadMsgs
          : tid
            ? []
            : [makeMessage(FIXTURE_CONV_ID, 'msg_root_1', 1, 'Root 1')];
      const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
      const filtered = before ? source.filter((m) => m.rowId < Number(before)) : source;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return void sendOk({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (/^\/api\/conversations\/[^/]+\/(threads|permissions|handoffs|queued|managed-harnesses|active-turns)$/.test(reqUrl.pathname)) return void sendOk([]);
    sendOk({});
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness(`/chat/${OTHER_CONV_ID}`);
  let storeMod: typeof import('../src/store/daemonStore.ts') | null = null;
  let toastMod: typeof import('../src/components/ui/Toast.tsx') | null = null;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      slowOlderGate?.resolve();
    } catch { /* ignore */ }
    try {
      storeMod?.daemonStore.disconnectSse();
    } catch { /* ignore */ }
    try {
      setPendingDeepLinkTarget(null);
    } catch { /* ignore */ }
    try {
      if (toastMod) {
        for (const item of toastMod.getToastSnapshot()) toastMod.dismissToast(item.id);
      }
    } catch { /* ignore */ }
    try {
      await closeHttpServerSafely(server, sockets);
    } finally {
      if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
      else Reflect.deleteProperty(globalThis, 'EventSource');
      if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  };
  t.after(cleanup);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: IdleEventSource });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

    const [loadedStore, loadedToast, { openInternalWorkbenchLink }] = await Promise.all([
      import('../src/store/daemonStore.ts'),
      import('../src/components/ui/Toast.tsx'),
      import('../src/features/chat/WorkbenchLinkChip.tsx'),
    ]);
    storeMod = loadedStore;
    toastMod = loadedToast;
    const { daemonStore } = loadedStore;
    const { getToastSnapshot, dismissToast } = loadedToast;

    await daemonStore.setDaemonBaseUrl(baseUrl);
    await new Promise((r) => setTimeout(r, 15));

    // 1. Topic target outside latest 30 opens thread and paginates topic scope.
    const topicLink = parseInternalWorkbenchLink(`mbot://chat/${FIXTURE_CONV_ID}?thread=${threadId}&msg=msg_topic_old`);
    assert.ok(topicLink);
    assert.equal(openInternalWorkbenchLink(topicLink), true);
    const topicScope = toScopeKey(FIXTURE_CONV_ID, threadId);
    const d1 = Date.now() + 3000;
    while (Date.now() < d1 && !daemonStore.getState().messagesByScope[topicScope]?.some((m) => m.id === 'msg_topic_old')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeThreadId, threadId);
    assert.ok(daemonStore.getState().messagesByScope[topicScope]?.some((m) => m.id === 'msg_topic_old'));
    clearPendingMessageTarget('msg_topic_old');

    // 2. Inaccessible topic closes thread, clears pending, and warns with thread ID.
    const badTopicLink = parseInternalWorkbenchLink(`mbot://chat/${FIXTURE_CONV_ID}?thread=${missingThreadId}&msg=msg_nope`);
    assert.ok(badTopicLink);
    assert.equal(openInternalWorkbenchLink(badTopicLink), true);
    const d2 = Date.now() + 3000;
    while (Date.now() < d2 && !getToastSnapshot().some((item) => item.detail === missingThreadId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeThreadId, null);
    assert.equal(getPendingDeepLinkTarget(), null);
    assert.ok(getToastSnapshot().some((item) => item.kind === 'warning' && item.detail === missingThreadId));
    for (const item of getToastSnapshot()) dismissToast(item.id);

    // 3. Superseding navigation mid-pagination cancels old pagination without false warning toast.
    slowOlderGate = createDeferred<void>();
    const slowLinkA = parseInternalWorkbenchLink(`mbot://chat/${OTHER_CONV_ID}?msg=msg_slow_missing`);
    const fastLinkB = parseInternalWorkbenchLink(`mbot://chat/${FIXTURE_CONV_ID}?msg=msg_root_1`);
    assert.ok(slowLinkA && fastLinkB);
    assert.equal(openInternalWorkbenchLink(slowLinkA), true);
    const d3 = Date.now() + 2000;
    while (Date.now() < d3 && olderCallsForOther === 0) await new Promise((r) => setTimeout(r, 15));
    assert.equal(openInternalWorkbenchLink(fastLinkB), true);
    slowOlderGate.resolve();
    const d4 = Date.now() + 2000;
    while (Date.now() < d4 && daemonStore.getState().activeConversationId !== FIXTURE_CONV_ID) await new Promise((r) => setTimeout(r, 15));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(daemonStore.getState().activeConversationId, FIXTURE_CONV_ID);
    assert.equal(getToastSnapshot().some((item) => item.detail === 'msg_slow_missing'), false);
  } finally {
    await cleanup();
  }
});

function isFunctionLikeNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFunctionLikeNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child) ||
      (ts.isBinaryExpression(child) && (
        child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ))
    ) { cc += 1; }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

test('modified owned files obey line, function, complexity, erasableSyntaxOnly, and D7 budgets', () => {
  const files = [
    'packages/web-ui/src/utils/workbenchLinkChip.ts',
    'packages/web-ui/src/features/chat/WorkbenchLinkChip.tsx',
    'packages/web-ui/src/features/desktop-handoff/DesktopDeepLinkHost.tsx',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\/Users\//.test(content), false, `${rel} contains D7 path`);
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    assert.ok(count <= 500, `${rel} exceeds 500 lines (${count})`);
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const check = (node: ts.Node): void => {
      assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
      if (isFunctionLikeNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        assert.ok(end - start + 1 <= 50, `${rel} function >50L at line ${start + 1}`);
        assert.ok(computeCyclomaticComplexity(node) <= 10, `${rel} function CC>10 at line ${start + 1}`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
