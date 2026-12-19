/**
 * Purpose: Track T183 Lane B unit, storage LRU, SSR, and ephemeral-promote tests for /btw side-chat upgrade.
 * Context: Verifies attachments & read-only tools wire/store, mbot.btw.v3 LRU + base64 strip, TipTap BtwComposerBox, UnifiedModelSelector, 「转临时会话」, and budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t183-btw-rich-composer-and-ephemeral-promote.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:http, tsx loader hooks for .tsx SSR.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { askConversationSideQuestion, streamConversationSideQuestion } from '../src/api/btwClient.ts';
import {
  BTW_STORAGE_KEY,
  getBtwConversationState,
  getBtwStoreState,
  LEGACY_BTW_STORAGE_KEY,
  MAX_BTW_CONVS,
  MAX_BTW_ITEMS_PER_CONV,
  reloadBtwStoreFromStorage,
  resetBtwStoreState,
  setBtwModelOverride,
  setBtwReadOnlyTools,
  submitSideQuestion,
} from '../src/features/workspace-hub/btwStore.ts';
import type { ImageAttachment, SideQuestionResult, SideQuestionToolStep } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function withIsolatedWebStorage<T>(fn: (local: Storage, session: Storage) => Promise<T> | T): Promise<T> {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  return Promise.resolve(fn(local, session)).finally(() => {
    resetBtwStoreState(false);
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
}

function createSseResponse(frames: ReadonlyArray<{ event: string; data: unknown }>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) {
        controller.enqueue(encoder.encode(`event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function makeAttachment(id = 'att-1', name = 'screen.png'): ImageAttachment {
  return { id, name, mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk' };
}

function makeResult(overrides: Partial<SideQuestionResult> = {}): SideQuestionResult {
  return {
    id: 'btw-t183-1',
    conversationId: 'conv-t183',
    question: 'Check screenshot and files',
    answer: 'Found issue in config.',
    model: 'gemini-2.5-flash',
    durationMs: 420,
    createdAt: '2026-12-17T05:00:00.000Z',
    ...overrides,
  };
}

class IdleEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly readyState = 2;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

test('btwClient forwards attachments & enableReadOnlyTools and parses SSE event: tool frames', async () => {
  const att = makeAttachment();
  const capturedBodies: Array<Record<string, unknown>> = [];

  await askConversationSideQuestion(
    'conv-t183',
    { question: 'What is in this screenshot?', attachments: [att], enableReadOnlyTools: true },
    {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, data: makeResult() }), { status: 200 });
      },
    },
  );
  assert.deepEqual(capturedBodies[0]?.attachments, [att]);
  assert.equal(capturedBodies[0]?.enableReadOnlyTools, true);

  const seenTools: SideQuestionToolStep[] = [];
  let seenReadOnlyMeta: boolean | undefined;
  await streamConversationSideQuestion(
    'conv-t183',
    { question: 'Inspect repo', attachments: [att], enableReadOnlyTools: true },
    {
      baseUrl: 'http://127.0.0.1:4310',
      onMeta: (m) => { seenReadOnlyMeta = m.readOnlyToolsEnabled; },
      onToolStep: (step) => seenTools.push(step),
      fetch: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return createSseResponse([
          {
            event: 'meta',
            data: { model: 'gemini-2.5-flash', harness: 'agy', readOnlyToolsEnabled: true, contextSummary: { digestCount: 1, messageCount: 2, affairCount: 0 } },
          },
          { event: 'tool', data: { toolName: 'grep_search', summary: 'searching BTW', status: 'running' } },
          { event: 'tool', data: { toolName: 'grep_search', summary: 'searching BTW', status: 'completed' } },
          { event: 'delta', data: { delta: 'Done.' } },
          { event: 'done', data: makeResult({ answer: 'Done.' }) },
        ]);
      },
    },
  );
  assert.equal(capturedBodies[1]?.enableReadOnlyTools, true);
  assert.deepEqual(capturedBodies[1]?.attachments, [att]);
  assert.equal(seenReadOnlyMeta, true);
  assert.equal(seenTools.length, 2);
  assert.deepEqual(seenTools[1], { toolName: 'grep_search', summary: 'searching BTW', status: 'completed' });
});

test('btwStore persists mbot.btw.v3 in localStorage with LRU 24 convs / 20 items, strips base64, migrates v1, and tracks toolSteps', async () => {
  await withIsolatedWebStorage(async (local, session) => {
    // 1. Legacy sessionStorage fallback migration
    session.setItem(
      LEGACY_BTW_STORAGE_KEY,
      JSON.stringify({ 'conv-legacy': [makeResult({ id: 'leg-1', conversationId: 'conv-legacy', question: 'legacy q', answer: 'legacy a' })] }),
    );
    reloadBtwStoreFromStorage();
    assert.equal(getBtwConversationState('conv-legacy').items.length, 1);
    assert.ok(local.getItem(BTW_STORAGE_KEY), 'should migrate legacy sessionStorage into mbot.btw.v3 localStorage');
    assert.equal(session.getItem(LEGACY_BTW_STORAGE_KEY), null, 'one-time migration should clear legacy key');

    resetBtwStoreState(true);

    // 2. readOnlyToolsEnabled + toolSteps + base64 stripping
    setBtwReadOnlyTools('conv-ro', true);
    setBtwModelOverride('conv-ro', 'gemini-2.5-flash');
    const att = makeAttachment('att-raw', 'capture.png');
    let observedLiveToolSteps: readonly SideQuestionToolStep[] = [];
    await submitSideQuestion('conv-ro', 'Look at data:image/png;base64,AAAAAAAAAAAAAAAAAAAA', {
      baseUrl: 'http://127.0.0.1:4310',
      attachments: [att],
      fetch: async () => {
        const res = createSseResponse([
          { event: 'tool', data: { toolName: 'read_file', summary: 'README.md', status: 'running' } },
          { event: 'tool', data: { toolName: 'read_file', summary: 'README.md', status: 'completed' } },
          { event: 'done', data: makeResult({ id: 'ro-1', conversationId: 'conv-ro', question: 'Look at data:image/png;base64,AAAAAAAAAAAAAAAAAAAA', answer: 'Checked!' }) },
        ]);
        return res;
      },
    });
    const st = getBtwConversationState('conv-ro');
    assert.equal(st.readOnlyToolsEnabled, true);
    assert.equal(st.items[0]?.toolSteps?.length, 1);
    assert.equal(st.items[0]?.toolSteps?.[0]?.status, 'completed');
    assert.equal(st.items[0]?.attachments?.[0]?.dataBase64, att.dataBase64);
    observedLiveToolSteps = st.items[0]?.toolSteps ?? [];
    assert.equal(observedLiveToolSteps.length, 1);

    const rawPersisted = local.getItem(BTW_STORAGE_KEY) ?? '';
    assert.equal(rawPersisted.includes(att.dataBase64), false, 'raw dataBase64 must be stripped from localStorage');
    assert.equal(rawPersisted.includes('data:image/png;base64,'), false, 'raw data URL must be stripped from localStorage');
    assert.equal(rawPersisted.includes('capture.png'), true, 'attachment metadata name must be retained');

    reloadBtwStoreFromStorage();
    const reloaded = getBtwConversationState('conv-ro');
    assert.equal(reloaded.readOnlyToolsEnabled, true);
    assert.equal(reloaded.selectedModel, 'gemini-2.5-flash');
    assert.deepEqual(reloaded.items[0]?.attachments, [{ id: 'att-raw', name: 'capture.png', mimeType: 'image/png' }]);

    // 3. Enforce bounded LRU: max 24 conversations & max 20 items/conv
    for (let i = 1; i <= MAX_BTW_CONVS + 4; i += 1) {
      setBtwModelOverride(`conv-lru-${i}`, `model-${i}`);
    }
    const allConvs = Object.keys(getBtwStoreState().byConv);
    assert.equal(allConvs.length, MAX_BTW_CONVS);
    assert.equal('conv-ro' in getBtwStoreState().byConv, false, 'oldest conv should be evicted by LRU');
    assert.equal(`conv-lru-${MAX_BTW_CONVS + 4}` in getBtwStoreState().byConv, true);

    for (let j = 1; j <= MAX_BTW_ITEMS_PER_CONV + 5; j += 1) {
      await submitSideQuestion('conv-item-cap', `Q${j}`, {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () => new Response(JSON.stringify({ ok: true, data: makeResult({ id: `ic-${j}`, conversationId: 'conv-item-cap', question: `Q${j}`, answer: `A${j}` }) }), { status: 200 }),
      });
    }
    assert.equal(getBtwConversationState('conv-item-cap').items.length, MAX_BTW_ITEMS_PER_CONV);
  });
});

test('RightSidebarBtwTab, BtwComposerBox, and BtwCards SSR render UnifiedModelSelector, read-only toggle, tool chips, and both card actions', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarBtwTab }, { BtwPendingCard, BtwQuestionCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarBtwTab.tsx'),
    import('../src/features/workspace-hub/BtwCards.tsx'),
  ]);

  resetBtwStoreState(false);
  const tabHtml = renderToStaticMarkup(createElement(RightSidebarBtwTab, { active: true, conversationId: 'conv-ssr-t183', baseUrl: 'http://127.0.0.1:4310' }));
  assert.match(tabHtml, /data-testid="unified-model-selector"/);
  const toolbar = tabHtml.slice(tabHtml.indexOf('data-testid="btw-toolbar"'), tabHtml.indexOf('data-testid="btw-feed"'));
  assert.doesNotMatch(toolbar, /btw-model-select|unified-model-selector/);
  const tools = tabHtml.slice(tabHtml.indexOf('mbot-chat-shell__tools-right'));
  assert.match(tools, /btw-model-select.*unified-model-selector.*btw-send-btn/);
  assert.equal(tabHtml.match(/data-testid="btw-model-select"/g)?.length, 1);
  const tabSource = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarBtwTab.tsx'), 'utf8');
  assert.match(tabSource, /<UnifiedModelSelector[^>]*placement="top"[^>]*align="right"[^>]*disabled=\{c.convState.loading\}/);
  assert.match(tabHtml, /data-testid="composer-rich-editor-ssr"/);
  assert.match(tabHtml, /mbot-composer-add-btn/);
  assert.match(tabHtml, /data-testid="btw-readonly-tools-toggle"/);
  assert.match(tabHtml, /允许只读查文件\/搜代码\/联网，零写入/);

  const pendingHtml = renderToStaticMarkup(
    createElement(BtwPendingCard, {
      question: 'Inspect files',
      attachments: [makeAttachment('p-att', 'shot.png')],
      toolSteps: [{ toolName: 'grep_search', summary: 'query', status: 'running' }],
      readOnlyToolsEnabled: true,
      streamingAnswer: 'Checking...',
      streamingModel: 'gemini-2.5-flash',
      startedAtMs: Date.now(),
    }),
  );
  assert.match(pendingHtml, /data-testid="btw-card-attachments"/);
  assert.match(pendingHtml, /data-testid="btw-tool-steps"/);
  assert.match(pendingHtml, /grep_search/);
  assert.match(pendingHtml, /只读工具/);

  const cardHtml = renderToStaticMarkup(
    createElement(BtwQuestionCard, {
      item: makeResult({
        id: 'card-1',
        attachments: [{ id: 'a1', name: 'persisted.png', mimeType: 'image/png' }],
        readOnlyToolsEnabled: true,
        toolSteps: [{ toolName: 'read_file', summary: 'package.json', status: 'completed' }],
      }),
      conversationId: 'conv-ssr-t183',
      busy: false,
      onRegenerate: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(cardHtml, /data-testid="btw-att-chip"/);
  assert.match(cardHtml, /persisted\.png/);
  assert.match(cardHtml, /data-testid="btw-fill-card-1"/);
  assert.match(cardHtml, /填入主输入框/);
  assert.match(cardHtml, /data-testid="btw-promote-ephemeral-btn"/);
  assert.match(cardHtml, /转临时会话/);
});

test('promoteBtwToEphemeralChat creates ephemeral DM with meta.ephemeral=true and initial /btw Q&A context', async (t) => {
  const prevEventSource = globalThis.EventSource;
  (globalThis as unknown as { EventSource: typeof IdleEventSource }).EventSource = IdleEventSource;
  const capturedCreateBodies: Array<Record<string, unknown>> = [];
  const capturedMsgBodies: Array<Record<string, unknown>> = [];
  const createdConv = {
    id: 'conv-ephemeral-promoted',
    kind: 'dm',
    title: 'Explain lockfile',
    replyMode: 'all',
    cwd: '/repo/demo',
    keepAlive: false,
    members: [{ conversationId: 'conv-ephemeral-promoted', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-17T05:00:00.000Z',
    updatedAt: '2026-12-17T05:00:00.000Z',
    meta: { ephemeral: true, distillMode: 'auto' },
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && pathname === '/api/conversations') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedCreateBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.end(JSON.stringify({ ok: true, data: createdConv }));
      });
      return;
    }
    if (req.method === 'POST' && pathname === `/api/conversations/${createdConv.id}/messages`) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedMsgBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.end(JSON.stringify({
          ok: true,
          data: {
            userMessage: { rowId: 1, id: 'm1', streamSeq: 1, conversationId: createdConv.id, threadId: null, senderKind: 'user', senderId: 'human', content: 'seed', mentions: [], createdAt: '2026-12-17T05:00:00.000Z' },
            dispatches: [],
          },
        }));
      });
      return;
    }
    if (req.method === 'GET' && pathname === `/api/conversations/${createdConv.id}`) {
      res.end(JSON.stringify({ ok: true, data: { ...createdConv, pendingPermissions: [], activeTurns: [] } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/conversations') {
      res.end(JSON.stringify({ ok: true, data: capturedCreateBodies.length > 0 ? [createdConv] : [] }));
      return;
    }
    if (req.method === 'GET' && pathname.endsWith('/messages')) {
      res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: [] }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const { daemonStore } = await import('../src/store/daemonStore.ts');
  const { promoteBtwToEphemeralChat } = await import('../src/features/workspace-hub/BtwCards.tsx');

  t.after(async () => {
    daemonStore.disconnectSse();
    (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = prevEventSource;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  await daemonStore.setDaemonBaseUrl(`http://127.0.0.1:${port}`);
  const ok = await promoteBtwToEphemeralChat('conv-source', makeResult({ question: 'Explain lockfile', answer: 'Deterministic installs.' }));
  assert.equal(ok, true);
  assert.equal(capturedCreateBodies.length, 1);
  assert.equal(capturedCreateBodies[0]?.kind, 'dm');
  assert.deepEqual(capturedCreateBodies[0]?.meta, { ephemeral: true });
  assert.equal('distillMode' in (capturedCreateBodies[0]?.meta as Record<string, unknown>), false);
  assert.equal(capturedMsgBodies.length, 1);
  assert.match(String(capturedMsgBodies[0]?.content ?? ''), /Explain lockfile/);
  assert.match(String(capturedMsgBodies[0]?.content ?? ''), /Deterministic installs\./);
  assert.equal(daemonStore.getState().activeConversationId, createdConv.id);
});

test('buildBtwPromoteToEphemeralPayload inherits extraDirs and projectDir from source group conversation', async () => {
  const { buildBtwPromoteToEphemeralPayload } = await import('../src/features/workspace-hub/BtwCards.tsx');
  const state = {
    conversations: [{
      id: 'conv-grp-src', kind: 'group', title: 'Repo Group', replyMode: 'lead', cwd: '/ws/groups/conv-grp-src', keepAlive: true,
      members: [{ conversationId: 'conv-grp-src', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z',
      meta: { extraDirs: ['/repo/app', '/repo/shared'], projectDir: '/repo/app' },
    }],
    partners: [],
    settings: { defaultCwd: '/fallback', defaultHarness: 'agy' },
  } as unknown as Parameters<typeof buildBtwPromoteToEphemeralPayload>[2];
  const payload = buildBtwPromoteToEphemeralPayload('conv-grp-src', makeResult({ question: 'Check API', answer: 'OK' }), state);
  assert.deepEqual(payload.meta, { ephemeral: true, extraDirs: ['/repo/app', '/repo/shared'], projectDir: '/repo/app' });
  assert.equal(payload.cwd, '/ws/groups/conv-grp-src');
  assert.equal(payload.members[0]?.partnerId, 'lead-orchestrator');
});

test('T183 Lane B strict line budgets, CSS rules, and D7 cleanliness hold', () => {
  const budgets: Array<[string, number]> = [
    ['src/types/btw.ts', 500],
    ['src/api/btwClient.ts', 500],
    ['src/features/workspace-hub/btwPersistence.ts', 450],
    ['src/features/workspace-hub/btwStore.ts', 450],
    ['src/features/workspace-hub/BtwComposerBox.tsx', 260],
    ['src/features/workspace-hub/RightSidebarBtwTab.tsx', 450],
    ['src/features/workspace-hub/BtwCards.tsx', 450],
    ['src/features/workspace-hub/rightSidebarBtw.css', 480],
  ];
  const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
  const tsMod = req('typescript') as typeof import('typescript');

  for (const [rel, maxLines] of budgets) {
    const text = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lineCount = text.split('\n').length;
    assert.ok(lineCount <= maxLines, `${rel} has ${lineCount} lines (> ${maxLines})`);
    assert.equal(/\/Users\/[a-zA-Z0-9_-]+/.test(text), false, `${rel} must not contain machine-specific home paths`);
    if (rel.endsWith('.css')) {
      assert.equal(/backdrop-filter\s*:/.test(text), false, `${rel} must not use backdrop-filter`);
      assert.match(text, /@media\s*\(max-width:\s*640px\)/);
      continue;
    }
    const sf = tsMod.createSourceFile(rel, text, tsMod.ScriptTarget.Latest, true);
    const visit = (node: import('typescript').Node): void => {
      if (tsMod.isFunctionDeclaration(node) || tsMod.isFunctionExpression(node) || tsMod.isArrowFunction(node) || tsMod.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        assert.ok(end - start + 1 <= 50, `${rel} function at L${start} has ${end - start + 1} lines (> 50)`);
      }
      tsMod.forEachChild(node, visit);
    };
    visit(sf);
  }
});
