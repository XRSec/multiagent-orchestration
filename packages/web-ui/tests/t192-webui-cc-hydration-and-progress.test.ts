/** Purpose: Verify model bootstrap, historical progress and post-send controls.
 * Context: Exercise store and SSR without a live daemon.
 * Usage: node --test tests/t192-webui-cc-hydration-and-progress.test.ts */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTsxHooks } from './registerTsxHooks.ts';
import { hydrateModelSources } from '../src/store/hydrateModelSources.ts';
import type { StoreRuntime } from '../src/store/daemonSse.ts';

function runtime() {
  let state: Record<string, unknown> = {};
  const client = {
    listClaudeProviders: async () => ({ providers: [{ id: 'custom' }], activeProviderId: 'custom' }),
    listAgyApiProviders: async () => ({ providers: [{ id: 'agy-api' }] }),
    getModelsCatalog: async () => ({ models: [{ id: 'codex/gpt-6.3-astra', effortLevels: ['low', 'high', 'xhigh'] }] }),
  };
  const rt = { getClient: () => client, setState: (fn: (s: typeof state) => typeof state) => { state = fn(state); } };
  return { rt: rt as unknown as StoreRuntime, client, state: () => state };
}

test('cold hydration includes both provider registries and catalog efforts', async () => {
  const fx = runtime();
  await hydrateModelSources(fx.rt, () => false);
  assert.deepEqual(fx.state(), { ...await fx.client.listClaudeProviders().then((s) => ({ claudeProviders: s.providers,
    activeClaudeProviderId: s.activeProviderId })), agyApiProviders: [{ id: 'agy-api' }], modelsCatalog: await fx.client.getModelsCatalog() });
});

test('a failed endpoint cannot block siblings or overwrite a newer bootstrap', async () => {
  const fx = runtime();
  fx.client.listClaudeProviders = async () => { throw new Error('offline'); };
  await hydrateModelSources(fx.rt, () => true);
  assert.deepEqual(fx.state(), {});
  await hydrateModelSources(fx.rt, () => false);
  assert.deepEqual(fx.state().agyApiProviders, [{ id: 'agy-api' }]);
  assert.ok(fx.state().modelsCatalog);
});

test('historical progress stays inside the execution fold even without a trailing segment', async () => {
  ensureTsxHooks();
  const { partitionSettledSegments } = await import('../src/features/chat/SettledExecutionSummary.tsx');
  const times = { startedAt: 't', updatedAt: 't' };
  const parts = partitionSettledSegments([{ ...times, kind: 'text', text: 'checking' },
    { ...times, kind: 'tools', callIds: ['tool'] }], 'checkingNO_REPLY Done');
  assert.equal(parts.finalProse, 'Done');
  assert.equal(parts.processSegments.length, 2);
});

test('empty composer after send exposes only the primary control', async () => {
  ensureTsxHooks();
  const { ComposerSendButton } = await import('../src/features/composer/ComposerSendButton.tsx');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  for (const sending of [true, false]) {
    const html = renderToStaticMarkup(createElement(ComposerSendButton, { sending, canSend: false, isRunning: true,
      onSelectDeliveryMode() {}, onSend() {}, onStop() {} }));
    assert.equal(html.match(/<button/g)?.length, 1);
    assert.doesNotMatch(html, /mbot-send-mode-trigger|send-mode-popover/);
  }
});
