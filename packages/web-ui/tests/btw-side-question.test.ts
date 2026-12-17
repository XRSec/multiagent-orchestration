/**
 * Purpose: Unit & contract tests for Track T16 Right-Sidebar Side Question (`侧边追问`) and Composer `/btw`.
 * Context: Verifies parseBtwSlashSubmission, btwClient HTTP envelope handling, btwStore sessionStorage/abort/history, workspaceHubStore 'btw' tab, and <= 500L file limits.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/btw-side-question.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import { askConversationSideQuestion } from '../src/api/btwClient.ts';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import {
  COMPOSER_SLASH_COMMANDS,
  filterSlashCommands,
  parseBtwSlashSubmission,
} from '../src/features/composer/composerModel.ts';
import {
  BTW_STORAGE_KEY,
  clearSideQuestions,
  dismissBtwError,
  getBtwConversationState,
  MAX_BTW_HISTORY_ITEMS,
  MAX_BTW_ITEMS_PER_CONV,
  reloadBtwStoreFromStorage,
  resetBtwStoreState,
  submitSideQuestion,
} from '../src/features/workspace-hub/btwStore.ts';
import {
  closeRightSidebarTab,
  getWorkspaceHubState,
  openRightSidebarTab,
  resetWorkspaceHubState,
  setActiveRightSidebarTab,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import type { SideQuestionResult } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function withIsolatedBtwStorage<T>(fn: (storage: Storage) => Promise<T> | T): Promise<T> {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  return Promise.resolve(fn(local)).finally(() => {
    resetBtwStoreState(false);
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
}

function makeSideQuestionResult(
  overrides: Partial<SideQuestionResult> = {},
): SideQuestionResult {
  return {
    id: 'btw-1',
    conversationId: 'conv-1',
    question: '为什么这里用 lockfile?',
    answer: '为了保证可重复安装。',
    model: 'claude-haiku-4-5',
    durationMs: 320,
    createdAt: '2026-12-05T12:00:00.000Z',
    ...overrides,
  };
}

test('parseBtwSlashSubmission matches /btw commands and rejects non-matching text', () => {
  assert.deepEqual(parseBtwSlashSubmission('/btw'), { matched: true, question: '' });
  assert.deepEqual(parseBtwSlashSubmission('   /btw   '), { matched: true, question: '' });
  assert.deepEqual(parseBtwSlashSubmission('/btw 为什么这里用 lockfile?'), {
    matched: true,
    question: '为什么这里用 lockfile?',
  });
  assert.deepEqual(parseBtwSlashSubmission('/BTW multi\nline question'), {
    matched: true,
    question: 'multi\nline question',
  });
  assert.deepEqual(parseBtwSlashSubmission('/btw\n  line1\nline2  '), {
    matched: true,
    question: 'line1\nline2',
  });

  assert.deepEqual(parseBtwSlashSubmission('/btwfoo'), { matched: false });
  assert.deepEqual(parseBtwSlashSubmission('/btw-test'), { matched: false });
  assert.deepEqual(parseBtwSlashSubmission('hello /btw'), { matched: false });
  assert.deepEqual(parseBtwSlashSubmission('normal message'), { matched: false });
  assert.deepEqual(parseBtwSlashSubmission(''), { matched: false });

  const btwCmd = COMPOSER_SLASH_COMMANDS.find((item) => item.id === 'btw');
  assert.deepEqual(btwCmd, {
    id: 'btw',
    command: '/btw',
    label: '/btw',
    description: '侧边追问（不污染主对话）',
    badge: '追问',
  });
  assert.equal(filterSlashCommands(COMPOSER_SLASH_COMMANDS, 'btw')[0]?.id, 'btw');
});

test('askConversationSideQuestion posts to /api/conversations/:id/btw and unwraps envelopes/errors', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedBody: unknown = null;
  const expected = makeSideQuestionResult({ conversationId: 'conv/special' });

  const result = await askConversationSideQuestion(
    'conv/special',
    {
      question: '解释下这个报错',
      history: [{ question: '之前问过啥', answer: '之前问过构建脚本' }],
    },
    {
      baseUrl: 'http://127.0.0.1:4310/',
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ ok: true, data: expected }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );

  assert.equal(capturedUrl, 'http://127.0.0.1:4310/api/conversations/conv%2Fspecial/btw');
  assert.equal(capturedMethod, 'POST');
  assert.deepEqual(capturedBody, {
    question: '解释下这个报错',
    history: [{ question: '之前问过啥', answer: '之前问过构建脚本' }],
  });
  assert.deepEqual(result, expected);

  await assert.rejects(
    () =>
      askConversationSideQuestion(
        'conv-1',
        { question: 'ping' },
        {
          baseUrl: 'http://127.0.0.1:4310',
          fetch: async () =>
            new Response(
              JSON.stringify({ ok: false, error: { code: 'NO_MODEL', message: 'aux model unavailable' } }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            ),
        },
      ),
    (err: unknown) =>
      err instanceof DaemonApiError &&
      err.status === 503 &&
      err.code === 'NO_MODEL' &&
      err.message === 'aux model unavailable',
  );
});

test('btwStore isolates conversations, passes up to 12 prior history items, handles errors/clear, and persists in localStorage', async () => {
  await withIsolatedBtwStorage(async (storage) => {
    resetBtwStoreState(true);

    // Empty / whitespace question is ignored cleanly
    const ignored = await submitSideQuestion('conv-a', '   ');
    assert.equal(ignored, null);
    assert.equal(getBtwConversationState('conv-a').items.length, 0);

    // Submit 14 questions on conv-a to verify history slice <= 12
    const seenHistoryLengths: number[] = [];
    for (let i = 1; i <= 14; i += 1) {
      const res = await submitSideQuestion('conv-a', `Q${i}`, {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { history?: unknown[] };
          seenHistoryLengths.push(body.history?.length ?? 0);
          return new Response(
            JSON.stringify({
              ok: true,
              data: makeSideQuestionResult({
                id: `btw-a-${i}`,
                conversationId: 'conv-a',
                question: `Q${i}`,
                answer: `A${i}`,
              }),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });
      assert.equal(res?.id, `btw-a-${i}`);
    }
    assert.equal(seenHistoryLengths[0], 0);
    assert.equal(seenHistoryLengths[12], MAX_BTW_HISTORY_ITEMS);
    assert.equal(seenHistoryLengths[13], MAX_BTW_HISTORY_ITEMS);
    assert.equal(getBtwConversationState('conv-a').items.length, 14);
    assert.equal(getBtwConversationState('conv-b').items.length, 0);

    // Verify localStorage persistence & reload
    const rawStored = storage.getItem(BTW_STORAGE_KEY);
    assert.ok(rawStored);
    resetBtwStoreState(false);
    assert.equal(getBtwConversationState('conv-a').items.length, 0);
    reloadBtwStoreFromStorage();
    assert.equal(getBtwConversationState('conv-a').items.length, 14);

    // Error handling preserves existing items and supports dismissBtwError
    const failed = await submitSideQuestion('conv-a', 'will fail', {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'TIMEOUT', message: 'side timeout' } }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(failed, null);
    assert.equal(getBtwConversationState('conv-a').items.length, 14);
    assert.match(getBtwConversationState('conv-a').error ?? '', /侧边追问超时/);
    assert.equal(getBtwConversationState('conv-a').failedQuestion, 'will fail');
    dismissBtwError('conv-a');
    assert.equal(getBtwConversationState('conv-a').error, null);
    assert.equal(getBtwConversationState('conv-a').failedQuestion, null);

    // Submit on conv-b, then verify clearSideQuestions only clears conv-a
    await submitSideQuestion('conv-b', 'QB1', {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: makeSideQuestionResult({ id: 'btw-b-1', conversationId: 'conv-b', question: 'QB1', answer: 'AB1' }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    clearSideQuestions('conv-a');
    assert.equal(getBtwConversationState('conv-a').items.length, 0);
    assert.equal(getBtwConversationState('conv-b').items.length, 1);

    // Verify cap at MAX_BTW_ITEMS_PER_CONV (20)
    for (let i = 1; i <= MAX_BTW_ITEMS_PER_CONV + 3; i += 1) {
      await submitSideQuestion('conv-cap', `CQ${i}`, {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: makeSideQuestionResult({
                id: `btw-cap-${i}`,
                conversationId: 'conv-cap',
                question: `CQ${i}`,
                answer: `CA${i}`,
              }),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      });
    }
    const capped = getBtwConversationState('conv-cap').items;
    assert.equal(capped.length, MAX_BTW_ITEMS_PER_CONV);
    assert.equal(capped[0]?.id, 'btw-cap-4');
    assert.equal(capped[capped.length - 1]?.id, `btw-cap-${MAX_BTW_ITEMS_PER_CONV + 3}`);
  });
});

test('workspaceHubStore supports opening, switching, and closing btw tab', () => {
  resetWorkspaceHubState();
  openRightSidebarTab('files');
  openRightSidebarTab('btw');
  assert.equal(getWorkspaceHubState().open, true);
  assert.deepEqual(getWorkspaceHubState().openTabs, ['files', 'btw']);
  assert.equal(getWorkspaceHubState().activeTab, 'btw');

  setActiveRightSidebarTab('files');
  assert.equal(getWorkspaceHubState().activeTab, 'files');

  setActiveRightSidebarTab('btw');
  assert.equal(getWorkspaceHubState().activeTab, 'btw');

  closeRightSidebarTab('btw');
  assert.deepEqual(getWorkspaceHubState().openTabs, ['files']);
  assert.equal(getWorkspaceHubState().activeTab, 'files');
  resetWorkspaceHubState();
});

test('RightSidebar btw wiring, composer /btw interception, and <= 500L file limits hold', () => {
  const tabBarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarTabBar.tsx'), 'utf8');
  const emptyStateSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarEmptyState.tsx'), 'utf8');
  const hubPaneSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/WorkspaceHubPane.tsx'), 'utf8');
  const btwTabSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarBtwTab.tsx'), 'utf8');
  const btwComposerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/BtwComposerBox.tsx'), 'utf8');
  const composerModelSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/composerModel.ts'), 'utf8');
  const useComposerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/useComposerState.ts'), 'utf8');

  assert.match(tabBarSrc, /id:\s*'btw',\s*labelKey:\s*'hub\.tabBtwMenu',\s*menuLabelKey:\s*'hub\.tabBtwMenu',\s*Icon:\s*MessageCircleQuestion/);
  assert.equal(i18n.t('workspace:hub.tabBtwMenu'), '侧边追问');
  assert.match(emptyStateSrc, /id:\s*'btw',\s*labelKey:\s*'hub\.tabBtwMenu',\s*Icon:\s*MessageCircleQuestion/);
  assert.match(hubPaneSrc, /<RightSidebarBtwTab/);
  assert.match(btwTabSrc, /btw\.readOnlyPill/);
  assert.equal(i18n.t('workspace:btw.readOnlyPill'), '只读上下文 · 不入主历史');
  assert.match(btwTabSrc, /data-testid="btw-model-select"/);
  assert.match(btwTabSrc, /<UnifiedModelSelector/);
  assert.match(btwTabSrc, /BtwQuestionCard/);
  assert.match(btwComposerSrc, /btw\.placeholderDefault/);
  assert.equal(i18n.t('workspace:btw.placeholderDefault'), '顺便问一句（不进入主对话历史）…');
  assert.match(composerModelSrc, /export function parseBtwSlashSubmission/);
  assert.match(useComposerSrc, /tryDispatchBtwSlash/);
  assert.match(useComposerSrc, /openRightSidebarTab\('btw'\)/);
  assert.match(useComposerSrc, /submitSideQuestion\(/);

  // Verify /btw interception runs before daemonStore.sendMessage inside executeSend
  const execIdx = useComposerSrc.indexOf('const executeSend = useCallback');
  const btwIdx = useComposerSrc.indexOf('tryDispatchBtwSlash(', execIdx);
  const sendIdx = useComposerSrc.indexOf('daemonStore.sendMessage(', execIdx);
  assert.ok(execIdx > -1 && btwIdx > execIdx && sendIdx > btwIdx);

  const ownedSourceFiles = [
    'src/types/btw.ts',
    'src/types/index.ts',
    'src/api/btwClient.ts',
    'src/features/workspace-hub/btwPersistence.ts',
    'src/features/workspace-hub/btwStore.ts',
    'src/features/workspace-hub/BtwComposerBox.tsx',
    'src/features/workspace-hub/BtwCards.tsx',
    'src/features/workspace-hub/RightSidebarBtwTab.tsx',
    'src/features/workspace-hub/rightSidebarBtw.css',
    'src/features/workspace-hub/rightSidebarFlat.css',
    'src/features/workspace-hub/workspaceHubStore.ts',
    'src/features/workspace-hub/RightSidebarTabBar.tsx',
    'src/features/workspace-hub/RightSidebarEmptyState.tsx',
    'src/features/workspace-hub/WorkspaceHubPane.tsx',
    'src/features/composer/composerModel.ts',
    'src/features/composer/useComposerState.ts',
  ];
  const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
  const ts = req('typescript') as typeof import('typescript');

  for (const rel of ownedSourceFiles) {
    const text = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lineCount = text.split('\n').length;
    assert.ok(lineCount <= 500, `${rel} has ${lineCount} lines (> 500)`);
    if (rel.endsWith('.css')) continue;
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const visit = (node: import('typescript').Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        assert.ok(end - start + 1 <= 50, `${rel} function at L${start} has ${end - start + 1} lines (> 50)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
