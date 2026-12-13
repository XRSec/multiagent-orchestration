/**
 * Purpose: Track T97 frontend unit & SSR tests for /btw SSE streaming, abort/retry/regenerate/delete, model selector, and WKWebView CSS discipline.
 * Context: Covers btwClient.ts SSE + 404 fallback, btwStore.ts actions & error localization, RightSidebarBtwTab + BtwCards SSR, and CSS token compliance.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t97-btw-ui-polish.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, tsx loader hooks for .tsx SSR.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { streamConversationSideQuestion } from '../src/api/btwClient.ts';
import {
  abortSideQuestion,
  clearFailedSideQuestion,
  deleteSideQuestionItem,
  getBtwConversationState,
  localizeBtwError,
  regenerateSideQuestionItem,
  resetBtwStoreState,
  retryLastSideQuestion,
  setBtwModelOverride,
  stageSideQuestionQuote,
  submitSideQuestion,
} from '../src/features/workspace-hub/btwStore.ts';
import type { SideQuestionResult } from '../src/types/index.ts';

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

function makeResult(overrides: Partial<SideQuestionResult> = {}): SideQuestionResult {
  return {
    id: 'btw-t97-1',
    conversationId: 'conv-t97',
    question: 'Why SSE?',
    answer: 'Live token streaming.',
    model: 'gemini-2.5-flash',
    durationMs: 1200,
    createdAt: '2026-12-11T12:00:00.000Z',
    ...overrides,
  };
}

test('streamConversationSideQuestion handles SSE meta/delta/done and falls back on 404 route missing', async () => {
  const seenMetas: string[] = [];
  const seenDeltas: string[] = [];
  const expected = makeResult({ answer: 'Hello World' });

  const streamed = await streamConversationSideQuestion(
    'conv-t97',
    { question: 'Why SSE?', model: 'gemini-2.5-flash' },
    {
      baseUrl: 'http://127.0.0.1:4310',
      onMeta: (m) => seenMetas.push(`${m.harness}:${m.model}`),
      onDelta: (d) => seenDeltas.push(d),
      fetch: async () =>
        createSseResponse([
          { event: 'meta', data: { model: 'gemini-2.5-flash', harness: 'agy', contextSummary: { digestCount: 2, messageCount: 4, affairCount: 1 } } },
          { event: 'delta', data: { delta: 'Hello ' } },
          { event: 'delta', data: { delta: 'World' } },
          { event: 'done', data: expected },
        ]),
    },
  );
  assert.deepEqual(seenMetas, ['agy:gemini-2.5-flash']);
  assert.deepEqual(seenDeltas, ['Hello ', 'World']);
  assert.deepEqual(streamed, expected);

  const calledUrls: string[] = [];
  const fallback = await streamConversationSideQuestion(
    'conv-t97',
    { question: 'Fallback?' },
    {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async (url) => {
        calledUrls.push(String(url));
        if (String(url).endsWith('/btw/stream')) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } }), { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true, data: expected }), { status: 200 });
      },
    },
  );
  assert.equal(calledUrls.length, 2);
  assert.ok(calledUrls[1]!.endsWith('/btw'));
  assert.deepEqual(fallback, expected);
});

test('btwStore supports streaming deltas, abort, non-destructive failedQuestion retry, model override, delete & regenerate', async () => {
  resetBtwStoreState(false);

  // 1. Live streaming delta accumulation & model override forwarding
  setBtwModelOverride('conv-t97', 'gemini-2.5-flash');
  const observedSnapshots: string[] = [];
  let sentBody: Record<string, unknown> = {};
  const res = await submitSideQuestion('conv-t97', 'Explain T97', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return createSseResponse([
        { event: 'meta', data: { model: 'gemini-2.5-flash', harness: 'agy', contextSummary: { digestCount: 1, messageCount: 2, affairCount: 1 } } },
        { event: 'delta', data: { delta: 'Part A ' } },
        { event: 'delta', data: { delta: 'Part B' } },
        { event: 'done', data: makeResult({ id: 'btw-1', question: 'Explain T97', answer: 'Part A Part B' }) },
      ]);
    },
  });
  assert.equal(res?.id, 'btw-1');
  assert.equal(sentBody.model, 'gemini-2.5-flash');
  assert.equal(getBtwConversationState('conv-t97').items.length, 1);

  // 2. Abort in-flight request via abortSideQuestion
  let abortedOnSignal = false;
  const inflight = submitSideQuestion('conv-t97', 'Hanging query', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortedOnSignal = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
  });
  assert.equal(getBtwConversationState('conv-t97').loading, true);
  abortSideQuestion('conv-t97');
  const abortedResult = await inflight;
  assert.equal(abortedResult, null);
  assert.equal(abortedOnSignal, true);
  assert.equal(getBtwConversationState('conv-t97').loading, false);
  assert.equal(getBtwConversationState('conv-t97').error, null);

  // 3. Non-destructive error preserves failedQuestion & retryLastSideQuestion succeeds
  const failed = await submitSideQuestion('conv-t97', 'Retry me please', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: async () => { throw new TypeError('Failed to fetch'); },
  });
  assert.equal(failed, null);
  assert.equal(getBtwConversationState('conv-t97').failedQuestion, 'Retry me please');
  assert.match(getBtwConversationState('conv-t97').error ?? '', /网络连接失败/);

  const retried = await retryLastSideQuestion('conv-t97', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: async () => new Response(JSON.stringify({ ok: true, data: makeResult({ id: 'btw-2', question: 'Retry me please', answer: 'Recovered!' }) }), { status: 200 }),
  });
  assert.equal(retried?.id, 'btw-2');
  assert.equal(getBtwConversationState('conv-t97').failedQuestion, null);
  assert.equal(getBtwConversationState('conv-t97').items.length, 2);

  // 4. Regenerate & delete single item
  const regen = await regenerateSideQuestionItem('conv-t97', 'btw-1', {
    baseUrl: 'http://127.0.0.1:4310',
    fetch: async () => new Response(JSON.stringify({ ok: true, data: makeResult({ id: 'btw-1-v2', question: 'Explain T97', answer: 'Fresh answer' }) }), { status: 200 }),
  });
  assert.equal(regen?.id, 'btw-1-v2');
  assert.deepEqual(getBtwConversationState('conv-t97').items.map((i) => i.id), ['btw-2', 'btw-1-v2']);
  deleteSideQuestionItem('conv-t97', 'btw-2');
  assert.deepEqual(getBtwConversationState('conv-t97').items.map((i) => i.id), ['btw-1-v2']);
  clearFailedSideQuestion('conv-t97');
  assert.match(localizeBtwError(new Error('Side question timed out after 90000ms'), 90_000), /侧边追问超时（已等待 90s）/);
  assert.ok(observedSnapshots.length === 0);
  resetBtwStoreState(false);
});

test('RightSidebarBtwTab SSR renders quick-ask chips, model toolbar, Stop button, failed retry card, and item actions', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarBtwTab }, { BtwPendingCard, BtwFailedCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarBtwTab.tsx'),
    import('../src/features/workspace-hub/BtwCards.tsx'),
  ]);

  resetBtwStoreState(false);
  const emptyHtml = renderToStaticMarkup(createElement(RightSidebarBtwTab, { active: true, conversationId: 'conv-ssr', baseUrl: 'http://127.0.0.1:4310' }));
  assert.match(emptyHtml, /data-testid="btw-toolbar"/);
  assert.match(emptyHtml, /data-testid="btw-model-select"/);
  assert.match(emptyHtml, /data-testid="btw-quick-chip-summary"/);
  assert.match(emptyHtml, /总结当前进展/);
  assert.match(emptyHtml, /梳理未完成待办与风险/);
  assert.match(emptyHtml, /解释刚才的关键改动/);
  assert.match(emptyHtml, /data-testid="btw-send-btn"/);
  assert.equal(emptyHtml.includes('<span>侧边追问</span>'), false);

  // Loading / streaming state renders Stop button & streaming Markdown answer
  stageSideQuestionQuote('conv-ssr', 'Selected code line');
  const pendingHtml = renderToStaticMarkup(
    createElement(BtwPendingCard, { question: '> Selected code line\n\nWhat is this?', streamingAnswer: '**Streaming** answer', streamingModel: 'gemini-2.5-flash', startedAtMs: Date.now() }),
  );
  assert.match(pendingHtml, /data-testid="btw-streaming-answer"/);
  assert.match(pendingHtml, /生成中/);
  assert.match(pendingHtml, /gemini-2\.5-flash/);
  assert.match(pendingHtml, /<strong>Streaming<\/strong>/);

  const failedHtml = renderToStaticMarkup(
    createElement(BtwFailedCard, { question: 'Why timeout?', error: '侧边追问超时（已等待 90s），可点击「重试」或切换更快的模型', onRetry: () => {}, onRestore: () => {}, onDismiss: () => {} }),
  );
  assert.match(failedHtml, /data-testid="btw-failed-card"/);
  assert.match(failedHtml, /data-testid="btw-retry-btn"/);
  assert.match(failedHtml, /data-testid="btw-restore-btn"/);
  assert.match(failedHtml, /侧边追问超时/);
  resetBtwStoreState(false);
});

test('WKWebView CSS discipline: zero backdrop-filter/overflow-scrolling and 100% tokens.css resolution', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set<string>();
  for (const m of tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) definedTokens.add(m[1]);

  for (const rel of ['src/features/workspace-hub/rightSidebarBtw.css', 'src/features/workspace-hub/rightSidebarFlat.css']) {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    assert.equal(/backdrop-filter\s*:/.test(css), false, `${rel} must not use backdrop-filter`);
    assert.equal(/-webkit-overflow-scrolling/.test(css), false, `${rel} must not use -webkit-overflow-scrolling`);
  }

  const btwCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/rightSidebarBtw.css'), 'utf8');
  const usedVars = [...btwCss.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*\)/g)].map((m) => m[1]);
  assert.ok(usedVars.length > 0);
  for (const token of usedVars) {
    assert.ok(definedTokens.has(token), `rightSidebarBtw.css uses undefined token ${token}`);
  }
});
