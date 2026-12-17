/**
 * Purpose: Deterministic unit tests for Track T26 inclusive rewind, messageEditStore composer reuse, fork UI, and AST limits.
 * Context: Uses Node >= 22.18 registerHooks + TypeScript transpiler to load and verify real .tsx/.ts exports without DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/rewind-edit-fork-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:module, typescript, ../src/api/daemonClient.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { ConversationRecord, RewindCommitInput, RewindCommitResult, RewindPreviewResult } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function buildStubReactSource(): string {
  return [
    'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
    'export const useEffect = () => {};',
    'export const useLayoutEffect = () => {};',
    'export const useId = () => "stub-id";',
    'export const useRef = (v) => ({ current: v ?? null });',
    'export const useCallback = (fn) => fn;',
    'export const useMemo = (fn) => fn();',
    'export const useContext = (ctx) => ctx?._defaultValue;',
    'export const createContext = (v) => ({ _defaultValue: v });',
    'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
    'export const Fragment = Symbol("Fragment");',
    'export const isValidElement = (v) => Boolean(v && typeof v === "object" && "type" in v);',
    'export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) } });',
    'export const cloneElement = (el, props, ...children) => createElement(el?.type, { ...(el?.props ?? {}), ...(props ?? {}) }, ...children);',
    'export const Children = { toArray: (c) => (Array.isArray(c) ? c.flat() : c == null ? [] : [c]), map: (c, fn) => Children.toArray(c).map(fn), count: (c) => Children.toArray(c).length };',
    'export const forwardRef = (fn) => fn;',
    'export const memo = (fn) => fn;',
    'export default { useState, useEffect, useLayoutEffect, useId, useRef, useCallback, useMemo, useContext, createContext, useSyncExternalStore, Fragment, isValidElement, createElement, cloneElement, Children, forwardRef, memo };',
  ].join('\n');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'lucide-react') {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
    if (url === 'stub:react') return { format: 'module', source: buildStubReactSource(), shortCircuit: true };
    if (url === 'stub:react/jsx-runtime') {
      return {
        format: 'module',
        source: [
          'export const jsx = (type, props) => ({ type, props: props ?? {} });',
          'export const jsxs = (type, props) => ({ type, props: props ?? {} });',
          'export const Fragment = Symbol("Fragment");',
        ].join('\n'),
        shortCircuit: true,
      };
    }
    if (url === 'stub:lucide-react') {
      const icons = ['AlertTriangle', 'Send', 'X', 'FileText', 'RotateCcw', 'Undo2', 'CircleCheck', 'CircleX', 'Info', 'TriangleAlert', 'GitBranch', 'Pencil'];
      return { format: 'module', source: icons.map((n) => `export const ${n} = () => null;`).join('\n'), shortCircuit: true };
    }
    if (url.endsWith('.tsx')) {
      const filePath = fileURLToPath(url);
      const { outputText } = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
        fileName: filePath,
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { DaemonApiError } = await import('../src/api/daemonClient.ts');
const { extractHistoryActionErrorMessage, isSessionRunningError } = await import('../src/features/chat/historyActionErrors.ts');
const { toScopeKey } = await import('../src/types/index.ts');
const rewindMod = await import('../src/features/chat/RewindConfirmDialog.tsx');
const { i18n } = await import('../src/i18n/index.ts');
const messageEditMod = await import('../src/features/composer/messageEditStore.ts');
const queueEditMod = await import('../src/features/composer/queueEditStore.ts');
const focusBusMod = await import('../src/features/composer/composerFocusBus.ts');

function makePreview(overrides: Partial<RewindPreviewResult> = {}): RewindPreviewResult {
  return {
    conversationId: 'c1', targetMessageId: 'm2', includeTarget: true, messagesToRemove: 2,
    affectedFiles: [{ path: 'src/app.ts', status: 'modified' }, { path: 'src/new.ts', status: 'added' }],
    canRestoreFiles: true, draftText: 'Original prompt', ...overrides,
  };
}

function makeCommitResult(overrides: Partial<RewindCommitResult> = {}): RewindCommitResult {
  return {
    conversationId: 'c1', threadId: null, targetMessageId: 'm2', includeTarget: true,
    removedMessageIds: ['m2', 'm3', 'm4'], removedCount: 3, restoredFiles: [], draftText: 'Original prompt', ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'c-fork-1', kind: 'dm', title: '分支 · 主对话', replyMode: 'all', cwd: '/repo',
    keepAlive: true, members: [], createdAt: '2026-12-05T10:00:00.000Z', updatedAt: '2026-12-05T10:00:00.000Z', ...overrides,
  };
}

function createDraftBridge(initialDrafts: Record<string, string> = {}) {
  const draftsByScope: Record<string, string> = { ...initialDrafts };
  return {
    getState: () => ({ draftsByScope }),
    setDraft: (conversationId: string, threadId: string | null, content: string) => {
      draftsByScope[toScopeKey(conversationId, threadId)] = content;
    },
  };
}

function collectNodeText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return collectNodeText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

function collectButtonProps(node: unknown): Array<{ text: string; disabled?: boolean; title?: string }> {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(collectButtonProps);
  const el = node as { type?: unknown; props?: { children?: unknown; disabled?: boolean; title?: string } };
  const nested = collectButtonProps(el.props?.children);
  if (typeof el.type === 'function' && el.type.name === 'Button') {
    return [{ text: collectNodeText(el.props?.children), disabled: el.props?.disabled, title: el.props?.title }, ...nested];
  }
  return nested;
}

test('resolveRewindRestoreAvailability and getAffectedFileStatusMeta resolve dual-option states and labels', () => {
  const enabled = rewindMod.resolveRewindRestoreAvailability(makePreview());
  assert.deepEqual(enabled, {
    canRestore: true, fileCount: 2, restoreButtonLabel: '回退对话并还原这 2 个文件', disabledHint: null,
  });
  const noFiles = rewindMod.resolveRewindRestoreAvailability(makePreview({ affectedFiles: [] }));
  assert.deepEqual(noFiles, {
    canRestore: false, fileCount: 0, restoreButtonLabel: '回退对话并还原文件', disabledHint: '本轮未检测到工作区文件变更',
  });
  const nonGit = rewindMod.resolveRewindRestoreAvailability(
    makePreview({ canRestoreFiles: false, unavailableReason: '当前工作区未启用 Git 快照' }),
  );
  assert.equal(nonGit.canRestore, false);
  assert.equal(nonGit.disabledHint, '当前工作区未启用 Git 快照');
  assert.deepEqual(rewindMod.getAffectedFileStatusMeta('modified'), { label: '已修改', tone: 'warn' });
  assert.deepEqual(rewindMod.getAffectedFileStatusMeta('added'), { label: '新增', tone: 'ok' });
  assert.deepEqual(rewindMod.getAffectedFileStatusMeta('deleted'), { label: '已删除', tone: 'danger' });
  assert.deepEqual(rewindMod.getAffectedFileStatusMeta('unknown'), { label: '变更', tone: 'neutral' });
});

test('RewindConfirmDialog disables chat-only rewind when messagesToRemove === 0 while preserving file restore option', () => {
  const zeroMsgWithFiles = makePreview({ messagesToRemove: 0 });
  const chatOnlyWithFiles = rewindMod.resolveRewindChatOnlyAvailability(zeroMsgWithFiles);
  assert.equal(chatOnlyWithFiles.canRewindChatOnly, false);
  assert.ok(chatOnlyWithFiles.disabledHint && chatOnlyWithFiles.disabledHint.length > 0);

  const footerWithFiles = rewindMod.RewindDialogFooter({
    preview: zeroMsgWithFiles, loading: false, committing: false, onClose: () => undefined, onCommit: () => undefined,
  });
  const buttonsWithFiles = collectButtonProps(footerWithFiles);
  assert.equal(buttonsWithFiles.find((b) => b.text.includes('仅回退对话'))?.disabled, true);
  assert.equal(buttonsWithFiles.find((b) => b.text.includes('回退对话并还原这 2 个文件'))?.disabled, false);

  const zeroMsgNoFiles = makePreview({ messagesToRemove: 0, affectedFiles: [], canRestoreFiles: false });
  const buttonsNoFiles = collectButtonProps(rewindMod.RewindDialogFooter({
    preview: zeroMsgNoFiles, loading: false, committing: false, onClose: () => undefined, onCommit: () => undefined,
  }));
  assert.equal(buttonsNoFiles.find((b) => b.text.includes('仅回退对话'))?.disabled, true);
  assert.equal(buttonsNoFiles.find((b) => b.text.includes('回退对话并还原文件'))?.disabled, true);

  const normalButtons = collectButtonProps(rewindMod.RewindDialogFooter({
    preview: makePreview({ messagesToRemove: 2 }), loading: false, committing: false, onClose: () => undefined, onCommit: () => undefined,
  }));
  assert.equal(normalButtons.find((b) => b.text.includes('仅回退对话'))?.disabled, false);
});

test('historyActionErrors classifies 409 SESSION_RUNNING and extracts error messages', () => {
  assert.equal(isSessionRunningError(new DaemonApiError(409, 'SESSION_RUNNING', 'busy')), true);
  assert.equal(isSessionRunningError({ status: 409, code: 'OTHER' }), true);
  assert.equal(isSessionRunningError({ status: 500, code: 'SESSION_RUNNING' }), true);
  assert.equal(isSessionRunningError(new DaemonApiError(400, 'BAD_REQUEST', 'bad')), false);
  assert.equal(isSessionRunningError(new Error('network down')), false);
  assert.equal(extractHistoryActionErrorMessage(new Error('自定义错误'), 'fallback'), '自定义错误');
  assert.equal(extractHistoryActionErrorMessage(new Error('   '), 'fallback'), 'fallback');
  assert.equal(extractHistoryActionErrorMessage('raw string', 'fallback'), 'fallback');
});

function createRewindTestHarness() {
  const drafts: Array<{ conversationId: string; threadId: string | null; content: string }> = [];
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const commitInputs: RewindCommitInput[] = [];
  const state = { shouldConflict: false };
  const deps = {
    commitRewind: async (_cid: string, input: RewindCommitInput) => {
      commitInputs.push(input);
      if (state.shouldConflict && !input.abortActive) throw new DaemonApiError(409, 'SESSION_RUNNING', 'Turn is still running');
      return makeCommitResult({
        threadId: input.threadId ?? null,
        restoredFiles: input.restoreFiles ? ['src/app.ts'] : [],
        draftText: input.restoreFiles ? '' : 'Refilled prompt',
      });
    },
    setDraft: (conversationId: string, threadId: string | null, content: string) => drafts.push({ conversationId, threadId, content }),
    notifyToast: (toast: { kind: string; title: string; detail?: string }) => toasts.push(toast),
  };
  return { drafts, toasts, commitInputs, state, deps };
}

test('executeRewindCommitAction sends includeTarget:true, refills draft, focuses composer, clears edit target, and handles 409', async (t) => {
  messageEditMod.resetMessageEditStore();
  focusBusMod.resetComposerFocusBus();
  t.after(() => { messageEditMod.resetMessageEditStore(); focusBusMod.resetComposerFocusBus(); });

  const { drafts, toasts, commitInputs, state, deps } = createRewindTestHarness();
  const customFocusScopes: string[] = [];
  const busFocusScopes: string[] = [];
  const mainScope = toScopeKey('c1', null);
  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: null, messageId: 'm2', text: 'Target text' }, createDraftBridge());
  assert.equal(messageEditMod.getMessageEditTarget(mainScope)?.messageId, 'm2');
  t.after(focusBusMod.subscribeComposerFocus(mainScope, () => busFocusScopes.push(mainScope)));

  const chatOnly = await rewindMod.executeRewindCommitAction(deps, { conversationId: 'c1', threadId: null, targetMessageId: 'm2', restoreFiles: false });
  assert.equal(chatOnly.status, 'committed');
  assert.equal(commitInputs[0]?.includeTarget, true);
  assert.equal(commitInputs[0]?.restoreFiles, false);
  assert.deepEqual(drafts, [{ conversationId: 'c1', threadId: null, content: 'Refilled prompt' }]);
  assert.deepEqual(busFocusScopes, [mainScope]);
  assert.equal(messageEditMod.getMessageEditTarget(mainScope), null);
  assert.equal(toasts[0]?.title, '已回退对话');

  state.shouldConflict = true;
  const conflict = await rewindMod.executeRewindCommitAction(deps, { conversationId: 'c1', threadId: 'th-1', targetMessageId: 'm2', restoreFiles: true });
  assert.equal(conflict.status, 'session_running');
  if (conflict.status === 'session_running') assert.equal(conflict.restoreFiles, true);

  const retried = await rewindMod.executeRewindCommitAction(
    { ...deps, focusComposer: (scope) => customFocusScopes.push(scope) },
    { conversationId: 'c1', threadId: 'th-1', targetMessageId: 'm2', restoreFiles: true, abortActive: true },
  );
  assert.equal(retried.status, 'committed');
  assert.equal(commitInputs[2]?.includeTarget, true);
  assert.equal(commitInputs[2]?.abortActive, true);
  assert.deepEqual(customFocusScopes, [toScopeKey('c1', 'th-1')]);
  assert.equal(toasts[1]?.title, '已回退对话并还原文件');
  assert.equal(drafts.length, 1);
});

test('messageEditStore startMessageEdit stashes draft, focuses composer, cancels queue edit, and cancel/reconcile restore cleanly', (t) => {
  messageEditMod.resetMessageEditStore();
  queueEditMod.resetQueueEditStore();
  focusBusMod.resetComposerFocusBus();
  t.after(() => { messageEditMod.resetMessageEditStore(); queueEditMod.resetQueueEditStore(); focusBusMod.resetComposerFocusBus(); });

  const scopeKey = toScopeKey('c1', null);
  const bridge = createDraftBridge({ [scopeKey]: 'Unsent user draft' });
  let focusHits = 0;
  t.after(focusBusMod.subscribeComposerFocus(scopeKey, () => { focusHits += 1; }));

  queueEditMod.startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: 'q1', recipientId: 'alpha', text: 'Queued text' }, bridge);
  assert.equal(queueEditMod.getQueueEditTarget(scopeKey)?.messageId, 'q1');

  const target = messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: null, messageId: 'm1', text: 'Target user prompt' }, bridge);
  assert.equal(queueEditMod.getQueueEditTarget(scopeKey), null);
  assert.equal(target.stashedDraft, 'Unsent user draft');
  assert.equal(bridge.getState().draftsByScope[scopeKey], 'Target user prompt');
  assert.equal(focusHits, 2);

  assert.equal(messageEditMod.cancelMessageEdit(scopeKey, bridge), true);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey), null);
  assert.equal(bridge.getState().draftsByScope[scopeKey], 'Unsent user draft');

  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: null, messageId: 'm1', text: 'Target user prompt' }, bridge);
  messageEditMod.reconcileMessageEditWithMessages(scopeKey, [{ id: 'm1' }, { id: 'm2' }]);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey)?.messageId, 'm1');
  messageEditMod.reconcileMessageEditWithMessages(scopeKey, [{ id: 'm2' }]);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey), null);
});

test('messageEditStore submitMessageEdit rewinds inclusive with refillDraft:false, sends edited text, and guards cancelMessageEditIfIdle', async (t) => {
  messageEditMod.resetMessageEditStore();
  t.after(() => messageEditMod.resetMessageEditStore());

  const scopeKey = toScopeKey('c1', 'th-2');
  const bridge = createDraftBridge({ [scopeKey]: 'Stashed draft' });
  const rewindCalls: Array<{ input: RewindCommitInput; options: unknown }> = [];
  const sentMessages: string[] = [];
  let releaseRewind: (() => void) | null = null;

  const storeDeps = {
    ...bridge,
    commitRewind: async (_cid: string, input: RewindCommitInput, options?: { refillDraft?: boolean }) => {
      rewindCalls.push({ input, options });
      if (releaseRewind === null) await new Promise<void>((resolve) => { releaseRewind = resolve; });
      return makeCommitResult({ threadId: 'th-2', draftText: 'Should not refill' });
    },
    sendMessage: async (input: { content: string }) => { sentMessages.push(input.content); return []; },
  };

  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: 'th-2', messageId: 'm1', text: 'Original' }, bridge);
  assert.equal((await messageEditMod.submitMessageEdit(scopeKey, { draftText: '   \n ', store: storeDeps })).status, 'noop');
  assert.equal(messageEditMod.cancelMessageEditIfIdle(scopeKey, bridge), true);
  assert.equal(bridge.getState().draftsByScope[scopeKey], 'Stashed draft');

  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: 'th-2', messageId: 'm1', text: 'Original' }, bridge);
  const pendingSubmit = messageEditMod.submitMessageEdit(scopeKey, {
    draftText: '  Updated text  ',
    sendEditedMessage: async (content) => { sentMessages.push(`custom:${content}`); },
    store: storeDeps,
  });
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey)?.submitting, true);
  assert.equal(messageEditMod.cancelMessageEditIfIdle(scopeKey, bridge), false);
  (releaseRewind as (() => void) | null)?.();
  assert.equal((await pendingSubmit).status, 'sent');
  assert.deepEqual(rewindCalls[0], { input: { targetMessageId: 'm1', includeTarget: true, restoreFiles: false, threadId: 'th-2' }, options: { refillDraft: false } });
  assert.deepEqual(sentMessages, ['custom:Updated text']);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey), null);
  assert.equal(bridge.getState().draftsByScope[scopeKey], '');

  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: 'th-2', messageId: 'm2', text: 'Second' }, bridge);
  const fallback = await messageEditMod.submitMessageEdit(scopeKey, { draftText: 'Fallback send', store: storeDeps });
  assert.equal(fallback.status, 'sent');
  assert.deepEqual(sentMessages, ['custom:Updated text', 'Fallback send']);
});

test('messageEditStore submitMessageEdit handles 409 SESSION_RUNNING conflict and abortActive retry', async (t) => {
  messageEditMod.resetMessageEditStore();
  t.after(() => messageEditMod.resetMessageEditStore());

  const scopeKey = toScopeKey('c1', 'th-2');
  const bridge = createDraftBridge({ [scopeKey]: 'Unsent draft' });
  const rewindInputs: RewindCommitInput[] = [];
  const sentContents: string[] = [];

  const deps = {
    ...bridge,
    commitRewind: async (_cid: string, input: RewindCommitInput) => {
      rewindInputs.push(input);
      if (!input.abortActive) throw new DaemonApiError(409, 'SESSION_RUNNING', 'Active turn running');
      return makeCommitResult({ threadId: 'th-2', draftText: '' });
    },
    sendMessage: async (input: { content: string }) => { sentContents.push(input.content); return []; },
  };

  messageEditMod.startMessageEdit({ conversationId: 'c1', threadId: 'th-2', messageId: 'm1', text: 'Original' }, bridge);
  bridge.setDraft('c1', 'th-2', '  Updated question  ');

  const conflict = await messageEditMod.submitMessageEdit(scopeKey, { draftText: '  Updated question  ', store: deps });
  assert.equal(conflict.status, 'session_running');
  assert.equal(sentContents.length, 0);
  assert.equal(bridge.getState().draftsByScope[scopeKey], '  Updated question  ');
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey)?.sessionRunningConflict, true);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey)?.submitting, false);

  const retried = await messageEditMod.submitMessageEdit(scopeKey, { draftText: '  Updated question  ', abortActive: true, store: deps });
  assert.equal(retried.status, 'sent');
  assert.deepEqual(rewindInputs[1], { targetMessageId: 'm1', includeTarget: true, restoreFiles: false, abortActive: true, threadId: 'th-2' });
  assert.deepEqual(sentContents, ['Updated question']);
  assert.equal(messageEditMod.getMessageEditTarget(scopeKey), null);
  assert.equal(bridge.getState().draftsByScope[scopeKey], '');
});

test('executeForkConversationAction forks conversation and emits success or error toast', async () => {
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const okOutcome = await rewindMod.executeForkConversationAction(
    {
      forkConversation: async (cid, input) => {
        assert.equal(cid, 'c1');
        assert.deepEqual(input, { targetMessageId: 'm2', threadId: null });
        return makeConversation({ title: '分支 · 架构讨论' });
      },
      notifyToast: (toast) => toasts.push(toast),
    },
    { conversationId: 'c1', targetMessageId: 'm2', threadId: null },
  );
  assert.equal(okOutcome.ok, true);
  assert.deepEqual(toasts[0], { kind: 'success', title: '已从此处分叉新对话', detail: '分支 · 架构讨论' });

  const errOutcome = await rewindMod.executeForkConversationAction(
    {
      forkConversation: async () => { throw new DaemonApiError(404, 'MESSAGE_NOT_FOUND', '目标消息不存在'); },
      notifyToast: (toast) => toasts.push(toast),
    },
    { conversationId: 'c1', targetMessageId: 'm-missing', threadId: null },
  );
  assert.equal(errOutcome.ok, false);
  assert.deepEqual(toasts[1], { kind: 'error', title: '分叉对话失败', detail: '目标消息不存在' });
});

function assertFunctionLineBudget(abs: string, rel: string, content: string): void {
  const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
      const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
      assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeded 50 lines (${end - start + 1})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

test('T26 source contracts: retired InlineUserMessageEditor, inclusive rewind, ComposerBar reuse, and AST <=500L/<=50L budgets', () => {
  const retiredPath = path.join(WEB_UI_ROOT, 'src/features/chat/InlineUserMessageEditor.tsx');
  assert.equal(fs.existsSync(retiredPath), false, 'InlineUserMessageEditor.tsx must be deleted');

  const bubbleSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/MessageBubble.tsx'), 'utf8');
  const actionBarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/MessageActionBar.tsx'), 'utf8');
  assert.equal(bubbleSrc.includes('InlineUserMessageEditor'), false);
  assert.match(bubbleSrc, /startMessageEdit/);
  assert.match(bubbleSrc, /useIsMessageEditTarget/);
  assert.match(bubbleSrc, /RewindConfirmDialog/);
  assert.match(bubbleSrc, /MessageActionBar/);
  assert.match(actionBarSrc, /aria-label=\{t\('common:edit'\)\}|t\('common:edit'\)/);
  assert.match(actionBarSrc, /executeForkConversationAction/);
  assert.match(actionBarSrc, /t\('message\.rewind'\)/);
  assert.match(actionBarSrc, /t\('message\.fork'\)/);
  assert.equal(i18n.t('common:edit'), '编辑');
  assert.equal(i18n.t('chat:message.rewind'), '回退');
  assert.equal(i18n.t('chat:message.fork'), '分叉');

  const rewindSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/RewindConfirmDialog.tsx'), 'utf8');
  assert.equal((rewindSrc.match(/includeTarget:\s*true/g) ?? []).length >= 2, true);
  assert.match(rewindSrc, /t\('rewind\.summaryHeading'\)/);
  assert.match(rewindSrc, /t\('rewind\.summaryCount'/);
  assert.match(rewindSrc, /t\('chat:rewind\.chatOnlyBtn'\)/);
  assert.equal(i18n.t('chat:rewind.summaryHeading'), '即将从此消息节点回退');
  assert.match(i18n.t('chat:rewind.summaryCount', { count: 2 }), /移除本条及后续共/);
  assert.match(i18n.t('chat:rewind.summaryCount', { count: 2 }), /回填至底部输入框/);
  assert.match(i18n.t('chat:rewind.chatOnlyBtn'), /仅回退对话/);

  const composerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/ComposerBar.tsx'), 'utf8');
  assert.match(composerSrc, /ComposerMessageEditBanner/);
  const editActionsSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/useComposerEditActions.ts'), 'utf8');
  assert.match(editActionsSrc, /submitMessageEdit/);
  assert.match(editActionsSrc, /cancelMessageEditIfIdle/);

  const t26Files = [
    'src/features/chat/historyActionErrors.ts', 'src/features/composer/composerFocusBus.ts',
    'src/features/composer/messageEditStore.ts', 'src/features/composer/ComposerMessageEditBanner.tsx',
    'src/features/composer/useMentionPicker.ts', 'src/features/composer/useComposerEditActions.ts',
    'src/features/composer/useSlashCommandController.ts', 'src/features/chat/RewindConfirmDialog.tsx',
    'src/features/chat/MessageBubble.tsx', 'src/features/chat/MessageActionBar.tsx', 'src/features/composer/ComposerBar.tsx',
    'src/features/composer/useComposerState.ts', 'src/features/composer/queueEditStore.ts',
    'src/features/chat/rewindDialog.css', 'src/features/chat/messageActionBar.css', 'src/features/chat/chat.css',
  ];
  for (const rel of t26Files) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) assertFunctionLineBudget(abs, rel, content);
  }
});
