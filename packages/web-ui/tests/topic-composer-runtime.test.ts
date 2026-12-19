/** Purpose: Exercise topic model selection in the real compact sidebar and store.
 * Context: Render React markup under Node and record PATCH requests without a browser.
 * Usage: node --test tests/topic-composer-runtime.test.ts */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { createDaemonStore, daemonStore } from '../src/store/daemonStore.ts';
import type { ConversationRecord, TopicThreadRecord } from '../src/types/index.ts';
import { useComposerRuntimeSlot } from '../src/features/composer/useComposerRuntimeSlot.ts';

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

const conversation: ConversationRecord = { id: 'conv', title: 'Group', kind: 'group', replyMode: 'lead', cwd: '.', keepAlive: true,
  createdAt: 'now', updatedAt: 'now', members: [{ conversationId: 'conv', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  runtimeConfig: { harness: 'agy', modelOverride: 'main-model', effortLevel: 'high' } };
const topic: TopicThreadRecord = { id: 'topic', conversationId: 'conv', title: 'Test', threadRootId: 'root', createdAt: 'now', updatedAt: 'now' };
const sibling = { ...topic, id: 'other' };

test('compact RightSidebarThreadTab renders the inherited and independent trigger before Send', async t => {
  ensureTsxHooks();
  const { RightSidebarThreadTab } = await import('../src/features/workspace-hub/RightSidebarThreadTab.tsx');
  const state = daemonStore.getState();
  const saved = { ...state };
  t.after(() => { Object.assign(state, saved); });
  Object.assign(state, { activeConversationId: 'conv', activeThreadId: 'topic', conversations: [conversation], threadsByConv: { conv: [topic, sibling] } });
  const markup = () => renderToStaticMarkup(createElement(RightSidebarThreadTab, { conversationId: 'conv' }));
  const inherited = markup();
  assert.match(inherited, /mbot-composer-box--compact[\s\S]+mbot-composer-actions[\s\S]+unified-model-selector[\s\S]+跟随主群 · main-model[\s\S]+mbot-composer-send/);
  state.threadsByConv.conv = [{ ...topic, runtimeConfig: { modelOverride: 'topic-model', harness: 'claude-code' } }, sibling];
  const selected = markup();
  assert.match(selected, /mbot-msel-trigger__name[^>]*>topic-model</);
  assert.doesNotMatch(selected, /跟随主群 · main-model/);
});

test('quick changes preserve inheritance, and selector changes and reset only call patchThreadRuntime', t => {
  const calls: unknown[][] = [];
  t.mock.method(daemonStore, 'patchThreadRuntime', async (...args: unknown[]) => { calls.push(args); return topic; });
  const main = t.mock.method(daemonStore, 'patchConversationRuntime', async () => null);
  let captured!: ReturnType<typeof useComposerRuntimeSlot>['selector'];
  function Probe() { captured = useComposerRuntimeSlot(conversation, 'topic').selector; return null; }
  renderToStaticMarkup(createElement(Probe));
  assert.equal(captured.inheritedModelId, 'main-model');
  assert.equal(captured.effortLevel, 'high');
  assert.equal(captured.portalAboveTrigger, true);
  captured.onQuickChange!({ effortLevel: 'low' });
  captured.onQuickChange!({ ultracode: true });
  const next = { modelId: 'topic-model', engine: 'claude-code', effortLevel: 'medium', ultracode: true } as const;
  captured.onChange(next);
  captured.onChange({ ...next, modelId: null });
  assert.deepEqual(calls, [['conv', 'topic', { effortLevel: 'low' }], ['conv', 'topic', { ultracode: true }],
    ['conv', 'topic', { modelOverride: 'topic-model', harness: 'claude-code', effortLevel: 'medium', ultracode: true }],
    ['conv', 'topic', { modelOverride: null }]]);
  assert.equal(main.mock.callCount(), 0);
});

test('topic PATCH encodes both IDs and updates only that thread in the store', async () => {
  const calls: string[] = [];
  const client = createDaemonClient('http://localhost', { fetch: async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    const patch = JSON.parse(String(init?.body));
    return Response.json({ ok: true, data: { ...topic, runtimeConfig: patch.modelOverride ? patch : undefined } });
  } });
  await client.updateThreadRuntimeConfig('a/b', 'c d', {});
  assert.equal(calls[0], 'PATCH /api/conversations/a%2Fb/threads/c%20d/runtime-config');
  const store = createDaemonStore({ createClient: () => client });
  const state = store.getState();
  state.threadsByConv.conv = [topic, sibling];
  state.conversations = [conversation];
  await store.patchThreadRuntime('conv', 'topic', { modelOverride: 'new' });
  assert.equal(store.getState().threadsByConv.conv[0].runtimeConfig?.modelOverride, 'new');
  await store.patchThreadRuntime('conv', 'topic', { modelOverride: null });
  assert.equal(store.getState().threadsByConv.conv[0].runtimeConfig, undefined);
  assert.equal(store.getState().threadsByConv.conv[1], sibling);
  assert.equal(store.getState().conversations[0], conversation);
  assert.ok(calls.slice(1).every(call => call === 'PATCH /api/conversations/conv/threads/topic/runtime-config'));
});


test('the model list uses the model callback and an immediate send awaits topic PATCH only', async () => {
  const selector = fs.readFileSync(new URL('../src/features/model-selector/UnifiedModelSelector.tsx', import.meta.url), 'utf8');
  assert.match(selector, /<ModelSelectorListSection [^>]*onChange=\{props.onChange\}/);
  const events: string[] = [];
  let release!: (row: TopicThreadRecord) => void;
  const held = new Promise<TopicThreadRecord>((resolve) => { release = resolve; });
  const client = createDaemonClient('http://localhost');
  client.updateThreadRuntimeConfig = async () => held;
  client.postMessage = async (input) => {
    events.push(input.threadId ?? 'main');
    return { userMessage: { id: 'm', content: 'hello', rowId: 1, streamSeq: 1, conversationId: 'conv', threadId: input.threadId ?? null,
      senderId: 'user', senderKind: 'user', mentions: [], createdAt: 'now' }, dispatches: [] };
  };
  const store = createDaemonStore({ createClient: () => client });
  const patch = store.patchThreadRuntime('conv', 'topic', { modelOverride: 'next' });
  const send = (threadId: string | null) => store.sendMessage({ conversationId: 'conv', threadId, content: 'hello' });
  const sent = send('topic');
  await send(null);
  assert.deepEqual(events, ['main']);
  release(topic);
  await Promise.all([patch, sent]);
  assert.deepEqual(events, ['main', 'topic']);
});
