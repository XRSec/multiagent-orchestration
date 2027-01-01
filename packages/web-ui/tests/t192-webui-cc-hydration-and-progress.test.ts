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

test('settled final prose strips consecutive leading NO_REPLY markers without mutating identifiers', async () => {
  ensureTsxHooks();
  const { partitionSettledSegments } = await import('../src/features/chat/SettledExecutionSummary.tsx');
  const times = { startedAt: 't', updatedAt: 't' };
  const multi = partitionSettledSegments(
    [{ ...times, kind: 'tools', callIds: ['tool'] }, { ...times, kind: 'text', text: ' NO_REPLY\nNO_REPLY Done' }],
    '',
  );
  assert.equal(multi.finalProse, 'Done');
  const multiFallback = partitionSettledSegments(
    [{ ...times, kind: 'text', text: 'step' }, { ...times, kind: 'tools', callIds: ['tool'] }],
    'step NO_REPLY\nNO_REPLY Done',
  );
  assert.equal(multiFallback.finalProse, 'Done');
  const preserved = partitionSettledSegments(
    [{ ...times, kind: 'tools', callIds: ['tool'] }, { ...times, kind: 'text', text: 'NO_REPLY_CONFIG' }],
    '',
  );
  assert.equal(preserved.finalProse, 'NO_REPLY_CONFIG');
});

test('stripProtocolNoReply and partitionSettledSegments strip trailing punctuation-glued NO_REPLY while preserving identifiers and code', async () => {
  ensureTsxHooks();
  const { stripProtocolNoReply, partitionSettledSegments } = await import('../src/features/chat/SettledExecutionSummary.tsx');
  const times = { startedAt: 't', updatedAt: 't' };

  assert.equal(stripProtocolNoReply(' NO_REPLY\nNO_REPLY Done'), 'Done');
  assert.equal(stripProtocolNoReply('All set.NO_REPLY'), 'All set.');
  assert.equal(stripProtocolNoReply('完成。NO_REPLY'), '完成。');
  assert.equal(stripProtocolNoReply('NO_REPLY_CONFIG'), 'NO_REPLY_CONFIG');
  assert.equal(stripProtocolNoReply('Use `NO_REPLY`'), 'Use `NO_REPLY`');
  assert.equal(stripProtocolNoReply('```text\nNO_REPLY\n```'), '```text\nNO_REPLY\n```');

  for (const punct of ['.', '!', '?', '。', '！', '？', ';', '；', ')', '）', ']', '】', '"', '”']) {
    assert.equal(stripProtocolNoReply(`ok${punct}NO_REPLY`), `ok${punct}`);
  }
  assert.equal(stripProtocolNoReply('All set. NO_REPLY\nNO_REPLY  '), 'All set.');
  assert.equal(stripProtocolNoReply('All set.NO_REPLY NO_REPLY'), 'All set.');
  assert.equal(stripProtocolNoReply('foo_NO_REPLY'), 'foo_NO_REPLY');
  assert.equal(stripProtocolNoReply('fooNO_REPLY'), 'fooNO_REPLY');
  assert.equal(stripProtocolNoReply('All set. NO_REPLY_CONFIG'), 'All set. NO_REPLY_CONFIG');
  assert.equal(stripProtocolNoReply('```text\nAll set.NO_REPLY'), '```text\nAll set.NO_REPLY');
  assert.equal(stripProtocolNoReply('Use `All set. NO_REPLY'), 'Use `All set. NO_REPLY');
  assert.equal(stripProtocolNoReply('Use `NO_REPLY` NO_REPLY'), 'Use `NO_REPLY`');
  assert.equal(stripProtocolNoReply('```ts\nconst x = "`";\n```\nAll set.NO_REPLY'), '```ts\nconst x = "`";\n```\nAll set.');

  const gluedSegment = partitionSettledSegments(
    [{ ...times, kind: 'tools', callIds: ['tool'] }, { ...times, kind: 'text', text: 'All set.NO_REPLY' }],
    '',
  );
  assert.equal(gluedSegment.finalProse, 'All set.');
  const gluedEmptySegments = partitionSettledSegments([], '完成。NO_REPLY');
  assert.equal(gluedEmptySegments.finalProse, '完成。');
  const codeBlockSegment = partitionSettledSegments(
    [{ ...times, kind: 'tools', callIds: ['tool'] }, { ...times, kind: 'text', text: '```text\nNO_REPLY\n```' }],
    '',
  );
  assert.equal(codeBlockSegment.finalProse, '```text\nNO_REPLY\n```');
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
