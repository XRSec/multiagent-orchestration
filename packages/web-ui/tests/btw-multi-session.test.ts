/** Purpose: Exercise the v3 side-question list, legacy migration and concurrent stream ownership.
 * Context: Node-only SSR with isolated storage and controlled network responses.
 * Usage: node --test tests/btw-multi-session.test.ts */
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ensureTsxHooks } from './registerTsxHooks.ts';
import {
  BTW_STORAGE_KEY, abortSideQuestion, clearSideQuestions, createBtwSession, deleteBtwSession, getBtwConversationState,
  reloadBtwStoreFromStorage, resetBtwStoreState, selectBtwSession, setBtwDraft, setBtwModelOverride, setBtwReadOnlyTools,
  showBtwSessions, stageSideQuestionQuote, submitSideQuestion,
} from '../src/features/workspace-hub/btwStore.ts';

ensureTsxHooks();
const { RightSidebarBtwTab } = await import('../src/features/workspace-hub/RightSidebarBtwTab.tsx');
const conv = 'parent';
const state = () => getBtwConversationState(conv);
const render = () => renderToStaticMarkup(createElement(RightSidebarBtwTab, { active: true, conversationId: conv, baseUrl: '' }));
const item = (question: string) => ({ id: question, conversationId: conv, question, answer: 'done', durationMs: 123,
  model: 'm', createdAt: '2026-12-16T10:00:00.000Z' });
afterEach(() => resetBtwStoreState(false));

test('migrates v2 into one session and round-trips all sessions with independent preferences and active ID', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const records = new Map([['mbot.btw.v2', JSON.stringify({ version: 2, order: [conv], byConv: {
    [conv]: { items: [item('First question? More'), item('Next')], selectedModel: 'route:aux', readOnlyToolsEnabled: true },
  } })]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => records.get(key), setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  reloadBtwStoreFromStorage();
  assert.equal(BTW_STORAGE_KEY, 'mbot.btw.v3');
  assert.equal(JSON.parse(records.get(BTW_STORAGE_KEY)!).version, 3);
  assert.equal(state().sessions.length, 1);
  const first = state().activeSessionId!;
  assert.equal(state().title, 'First question');
  assert.equal(state().readOnlyToolsEnabled, true);
  assert.deepEqual(state().items, [item('First question? More'), item('Next')]);
  const second = createBtwSession(conv)!;
  setBtwModelOverride(conv, 'another');
  setBtwDraft(conv, 'not persisted');
  selectBtwSession(conv, first);
  reloadBtwStoreFromStorage();
  assert.equal(state().activeSessionId, first);
  assert.equal(state().selectedModel, 'route:aux');
  assert.equal(state().sessions.length, 2);
  selectBtwSession(conv, second);
  assert.equal(state().selectedModel, 'another');
  assert.equal(state().readOnlyToolsEnabled, false);
  assert.equal(state().draft, '');
  assert.deepEqual(state().items, []);
});

function deferredQuestion(question: string) {
  let signal: AbortSignal | null | undefined;
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>(done => { resolve = done; });
  const pending = submitSideQuestion(conv, question, { fetch: async (_, init) => { signal = init?.signal; return response; } });
  const finish = () => resolve(new Response(JSON.stringify({ ok: true, data: item(question) }), { headers: { 'Content-Type': 'application/json' } }));
  return { pending, finish, aborted: () => signal?.aborted };
}

test('switching does not abort a background request, and stop, clear and late settlement affect just their owner', async () => {
  const a = createBtwSession(conv)!;
  setBtwReadOnlyTools(conv, true);
  const one = deferredQuestion('First? Next');
  const b = createBtwSession(conv)!;
  const two = deferredQuestion('Second');
  assert.equal(one.aborted(), false);
  assert.equal(state().sessions.filter(s => s.loading).length, 2);
  abortSideQuestion(conv);
  assert.equal(one.aborted(), false);
  assert.equal(two.aborted(), true);
  two.finish(); one.finish();
  await Promise.all([one.pending, two.pending]);
  assert.equal(state().activeSessionId, b);
  assert.equal(state().items.length, 0);
  selectBtwSession(conv, a);
  assert.equal(state().title, 'First');
  assert.deepEqual(state().items.map(i => i.question), ['First? Next']);
  assert.equal(state().readOnlyToolsEnabled, true);
  clearSideQuestions(conv);
  assert.equal(state().sessions.length, 2);
  assert.equal(state().items.length, 0);
});

test('deleting a running session cannot resurrect it or cancel its sibling, and the 12-session limit preserves existing history', async () => {
  const first = createBtwSession(conv)!;
  const one = deferredQuestion('Old');
  const second = createBtwSession(conv)!;
  const two = deferredQuestion('New');
  deleteBtwSession(conv, first);
  assert.equal(one.aborted(), true);
  assert.equal(two.aborted(), false);
  one.finish(); two.finish();
  await Promise.all([one.pending, two.pending]);
  assert.equal(state().sessions.length, 1);
  assert.equal(state().activeSessionId, second);
  for (let i = 0; i < 11; i++) assert.ok(createBtwSession(conv));
  assert.equal(createBtwSession(conv), null);
  assert.equal(state().sessions.length, 12);
  assert.equal(state().sessions.find(s => s.id === second)?.items[0].question, 'New');
});

test('SSR switches list and detail, shows live work, and routes a selected quote back to the current session', async () => {
  const first = createBtwSession(conv)!;
  const question = deferredQuestion('Review model selection');
  const second = createBtwSession(conv)!;
  showBtwSessions(conv, true);
  const list = render();
  assert.match(list, /data-testid="btw-session-list"/);
  assert.match(list, /Review model selection/);
  assert.match(list, /mbot-btw-session__dot/);
  assert.doesNotMatch(list, /data-testid="btw-model-select"/);
  stageSideQuestionQuote(conv, 'Selected snippet');
  const detail = render();
  assert.match(detail, /btw-all-sessions/);
  assert.match(detail, /btw-staged-quote.*Selected snippet/);
  assert.match(detail, /mbot-chat-shell__tools-right.*btw-model-select.*btw-send-btn/);
  assert.equal(state().activeSessionId, second);
  selectBtwSession(conv, first);
  assert.equal(state().pendingQuote, null);
  question.finish();
  await question.pending;
  deleteBtwSession(conv, first);
  assert.equal(state().activeSessionId, second);
});

test('interleaved SSE deltas, tools and errors remain with their original session', async () => {
  const controller = () => {
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { writer = value; } });
    const fetch = async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    const emit = (event: string, data: unknown) => writer.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    return { emit, fetch, close: () => writer.close() };
  };
  const a = createBtwSession(conv)!;
  const one = controller();
  const pending = submitSideQuestion(conv, 'First', { fetch: one.fetch });
  const b = createBtwSession(conv)!;
  const two = controller();
  const next = submitSideQuestion(conv, 'Second', { fetch: two.fetch });
  one.emit('delta', { delta: 'A-only' });
  two.emit('delta', { delta: 'B-only' });
  one.emit('tool', { toolName: 'Read', summary: 'A', status: 'running' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state().activeSessionId, b);
  assert.equal(state().streamingAnswer, 'B-only');
  assert.equal(state().streamingToolSteps.length, 0);
  selectBtwSession(conv, a);
  assert.equal(state().streamingAnswer, 'A-only');
  assert.equal(state().streamingToolSteps[0]?.toolName, 'Read');
  two.emit('error', { message: 'B failed', code: 'FAILED' });
  two.close();
  await next;
  assert.equal(state().error, null);
  assert.equal(state().loading, true);
  one.emit('done', item('First'));
  one.close();
  await pending;
  assert.equal(state().items[0]?.question, 'First');
  selectBtwSession(conv, b);
  assert.equal(state().failedQuestion, 'Second');
  assert.ok(state().error);
});
