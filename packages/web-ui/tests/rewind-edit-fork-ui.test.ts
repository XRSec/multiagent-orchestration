/**
 * Purpose: Deterministic unit tests for Track T12 Lane 3 rewind dialog, inline user message edit-and-resend, and fork UI logic.
 * Context: Uses Node >= 22.18 registerHooks + TypeScript transpiler to load and verify real .tsx helper exports without DOM globals.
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
import { DaemonApiError } from '../src/api/daemonClient.ts';
import type { ConversationRecord, RewindCommitInput, RewindCommitResult, RewindPreviewResult } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'lucide-react') {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier.endsWith('.css')) {
      return { url: 'stub:css', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:css') {
      return { format: 'module', source: 'export default {};', shortCircuit: true };
    }
    if (url === 'stub:react') {
      return {
        format: 'module',
        source: [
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
          'export default { useState, useEffect, useLayoutEffect, useId, useRef, useCallback, useMemo, useContext, createContext, useSyncExternalStore };',
        ].join('\n'),
        shortCircuit: true,
      };
    }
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
      const icons = [
        'AlertTriangle', 'Send', 'X', 'FileText', 'RotateCcw', 'Undo2',
        'CircleCheck', 'CircleX', 'Info', 'TriangleAlert', 'GitBranch', 'Pencil',
      ];
      const source = icons.map((name) => `export const ${name} = () => null;`).join('\n');
      return { format: 'module', source, shortCircuit: true };
    }
    if (url.endsWith('.tsx')) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, 'utf8');
      const { outputText } = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          jsx: ts.JsxEmit.ReactJSX,
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          verbatimModuleSyntax: false,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const editorMod = await import('../src/features/chat/InlineUserMessageEditor.tsx');
const rewindMod = await import('../src/features/chat/RewindConfirmDialog.tsx');

function makePreview(overrides: Partial<RewindPreviewResult> = {}): RewindPreviewResult {
  return {
    conversationId: 'c1',
    targetMessageId: 'm2',
    includeTarget: false,
    messagesToRemove: 2,
    affectedFiles: [{ path: 'src/app.ts', status: 'modified' }, { path: 'src/new.ts', status: 'added' }],
    canRestoreFiles: true,
    draftText: 'Original prompt',
    ...overrides,
  };
}

function makeCommitResult(overrides: Partial<RewindCommitResult> = {}): RewindCommitResult {
  return {
    conversationId: 'c1',
    threadId: null,
    targetMessageId: 'm2',
    includeTarget: false,
    removedMessageIds: ['m3', 'm4'],
    removedCount: 2,
    restoredFiles: [],
    draftText: 'Original prompt',
    ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'c-fork-1',
    kind: 'dm',
    title: '分支 · 主对话',
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [],
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    ...overrides,
  };
}

test('resolveRewindRestoreAvailability and getAffectedFileStatusMeta resolve dual-option states and labels', () => {
  const enabled = rewindMod.resolveRewindRestoreAvailability(makePreview());
  assert.deepEqual(enabled, {
    canRestore: true,
    fileCount: 2,
    restoreButtonLabel: '回退对话并还原这 2 个文件',
    disabledHint: null,
  });

  const noFiles = rewindMod.resolveRewindRestoreAvailability(makePreview({ affectedFiles: [] }));
  assert.deepEqual(noFiles, {
    canRestore: false,
    fileCount: 0,
    restoreButtonLabel: '回退对话并还原文件',
    disabledHint: '本轮未检测到工作区文件变更',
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

function collectNodeText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return collectNodeText(props?.children);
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

test('RewindConfirmDialog disables chat-only rewind when messagesToRemove === 0 while preserving file restore option', () => {
  const zeroMsgWithFiles = makePreview({ messagesToRemove: 0 });
  const chatOnlyWithFiles = rewindMod.resolveRewindChatOnlyAvailability(zeroMsgWithFiles);
  assert.equal(chatOnlyWithFiles.canRewindChatOnly, false);
  assert.ok(chatOnlyWithFiles.disabledHint && chatOnlyWithFiles.disabledHint.length > 0);

  const footerWithFiles = rewindMod.RewindDialogFooter({
    preview: zeroMsgWithFiles,
    loading: false,
    committing: false,
    onClose: () => undefined,
    onCommit: () => undefined,
  });
  const buttonsWithFiles = collectButtonProps(footerWithFiles);
  const chatOnlyBtn = buttonsWithFiles.find((b) => b.text.includes('仅回退对话'));
  const restoreBtn = buttonsWithFiles.find((b) => b.text.includes('回退对话并还原这 2 个文件'));
  assert.equal(chatOnlyBtn?.disabled, true);
  assert.ok(chatOnlyBtn?.title && chatOnlyBtn.title.length > 0);
  assert.equal(restoreBtn?.disabled, false);

  const zeroMsgNoFiles = makePreview({ messagesToRemove: 0, affectedFiles: [], canRestoreFiles: false });
  const footerNoFiles = rewindMod.RewindDialogFooter({
    preview: zeroMsgNoFiles,
    loading: false,
    committing: false,
    onClose: () => undefined,
    onCommit: () => undefined,
  });
  const buttonsNoFiles = collectButtonProps(footerNoFiles);
  assert.equal(buttonsNoFiles.find((b) => b.text.includes('仅回退对话'))?.disabled, true);
  assert.equal(buttonsNoFiles.find((b) => b.text.includes('回退对话并还原文件'))?.disabled, true);

  const normalPreview = makePreview({ messagesToRemove: 2 });
  assert.equal(rewindMod.resolveRewindChatOnlyAvailability(normalPreview).canRewindChatOnly, true);
  const normalFooter = rewindMod.RewindDialogFooter({
    preview: normalPreview,
    loading: false,
    committing: false,
    onClose: () => undefined,
    onCommit: () => undefined,
  });
  const normalButtons = collectButtonProps(normalFooter);
  assert.equal(normalButtons.find((b) => b.text.includes('仅回退对话'))?.disabled, false);
});

test('isSessionRunningError distinguishes 409 SESSION_RUNNING from generic errors', () => {
  assert.equal(editorMod.isSessionRunningError(new DaemonApiError(409, 'SESSION_RUNNING', 'busy')), true);
  assert.equal(editorMod.isSessionRunningError({ status: 409, code: 'OTHER' }), true);
  assert.equal(editorMod.isSessionRunningError({ status: 500, code: 'SESSION_RUNNING' }), true);
  assert.equal(editorMod.isSessionRunningError(new DaemonApiError(400, 'BAD_REQUEST', 'bad')), false);
  assert.equal(editorMod.isSessionRunningError(new Error('network down')), false);
});

test('executeRewindCommitAction handles chat-only, chat+restore, 409 conflict + abortActive retry, and draft refill', async () => {
  const drafts: Array<{ conversationId: string; threadId: string | null; content: string }> = [];
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const commitInputs: RewindCommitInput[] = [];
  let shouldConflict = false;

  const deps = {
    commitRewind: async (_cid: string, input: RewindCommitInput) => {
      commitInputs.push(input);
      if (shouldConflict && !input.abortActive) {
        throw new DaemonApiError(409, 'SESSION_RUNNING', 'Turn is still running');
      }
      return makeCommitResult({
        restoredFiles: input.restoreFiles ? ['src/app.ts'] : [],
        draftText: input.restoreFiles ? '' : 'Refilled prompt',
      });
    },
    setDraft: (conversationId: string, threadId: string | null, content: string) => {
      drafts.push({ conversationId, threadId, content });
    },
    notifyToast: (toast: { kind: string; title: string; detail?: string }) => {
      toasts.push(toast);
    },
  };

  // 1) Chat-only commit refills non-empty draftText and emits success toast
  const chatOnly = await rewindMod.executeRewindCommitAction(deps, {
    conversationId: 'c1', threadId: null, targetMessageId: 'm2', restoreFiles: false,
  });
  assert.equal(chatOnly.status, 'committed');
  assert.equal(commitInputs[0]?.includeTarget, false);
  assert.equal(commitInputs[0]?.restoreFiles, false);
  assert.deepEqual(drafts, [{ conversationId: 'c1', threadId: null, content: 'Refilled prompt' }]);
  assert.equal(toasts[0]?.title, '已回退对话');

  // 2) 409 SESSION_RUNNING returns conflict outcome preserving restoreFiles: true, then abortActive retries cleanly
  shouldConflict = true;
  const conflict = await rewindMod.executeRewindCommitAction(deps, {
    conversationId: 'c1', threadId: 'th-1', targetMessageId: 'm2', restoreFiles: true,
  });
  assert.equal(conflict.status, 'session_running');
  if (conflict.status === 'session_running') {
    assert.equal(conflict.restoreFiles, true);
  }
  assert.equal(drafts.length, 1);

  const retried = await rewindMod.executeRewindCommitAction(deps, {
    conversationId: 'c1', threadId: 'th-1', targetMessageId: 'm2', restoreFiles: true, abortActive: true,
  });
  assert.equal(retried.status, 'committed');
  assert.equal(commitInputs[2]?.abortActive, true);
  assert.equal(commitInputs[2]?.restoreFiles, true);
  assert.equal(toasts[1]?.title, '已回退对话并还原文件');
  assert.equal(drafts.length, 1); // empty draftText does not overwrite composer draft
});

test('submitInlineUserMessageEdit rewinds inclusive of target, handles 409 conflict, and resends trimmed content', async () => {
  const calls: Array<{ type: 'rewind' | 'send'; payload: unknown }> = [];
  let conflictNext = false;

  const deps = {
    commitRewind: async (_cid: string, input: RewindCommitInput) => {
      calls.push({ type: 'rewind', payload: input });
      if (conflictNext && !input.abortActive) {
        throw new DaemonApiError(409, 'SESSION_RUNNING', 'Active turn running');
      }
      return makeCommitResult({ includeTarget: true, removedMessageIds: ['m1', 'm2'], removedCount: 2, draftText: '' });
    },
    sendMessage: async (input: { conversationId: string; threadId?: string | null; content: string }) => {
      calls.push({ type: 'send', payload: input });
      return [];
    },
  };

  // Blank draft rejected locally
  const blank = await editorMod.submitInlineUserMessageEdit(deps, {
    conversationId: 'c1', threadId: null, targetMessageId: 'm1', draft: '   \n ',
  });
  assert.equal(blank.status, 'error');
  assert.equal(calls.length, 0);

  // 409 conflict stops before sendMessage
  conflictNext = true;
  const conflict = await editorMod.submitInlineUserMessageEdit(deps, {
    conversationId: 'c1', threadId: 'th-2', targetMessageId: 'm1', draft: '  Updated question  ',
  });
  assert.equal(conflict.status, 'session_running');
  assert.equal(calls.length, 1);

  // Retry with abortActive rewinds with includeTarget: true, restoreFiles: false, and sends trimmed text
  const sent = await editorMod.submitInlineUserMessageEdit(deps, {
    conversationId: 'c1', threadId: 'th-2', targetMessageId: 'm1', draft: '  Updated question  ', abortActive: true,
  });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(calls[1], {
    type: 'rewind',
    payload: { targetMessageId: 'm1', includeTarget: true, restoreFiles: false, abortActive: true, threadId: 'th-2' },
  });
  assert.deepEqual(calls[2], {
    type: 'send',
    payload: { conversationId: 'c1', threadId: 'th-2', content: 'Updated question' },
  });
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
      notifyToast: (t) => toasts.push(t),
    },
    { conversationId: 'c1', targetMessageId: 'm2', threadId: null },
  );
  assert.equal(okOutcome.ok, true);
  assert.deepEqual(toasts[0], { kind: 'success', title: '已从此处分叉新对话', detail: '分支 · 架构讨论' });

  const errOutcome = await rewindMod.executeForkConversationAction(
    {
      forkConversation: async () => {
        throw new DaemonApiError(404, 'MESSAGE_NOT_FOUND', '目标消息不存在');
      },
      notifyToast: (t) => toasts.push(t),
    },
    { conversationId: 'c1', targetMessageId: 'm-missing', threadId: null },
  );
  assert.equal(errOutcome.ok, false);
  assert.deepEqual(toasts[1], { kind: 'error', title: '分叉对话失败', detail: '目标消息不存在' });
});

test('Lane 3 source files respect <= 500 line limits and MessageBubble wires 编辑 / 回退 / 分叉', () => {
  const sourceFiles = [
    'src/features/chat/RewindConfirmDialog.tsx',
    'src/features/chat/InlineUserMessageEditor.tsx',
    'src/features/chat/MessageBubble.tsx',
    'src/features/chat/rewindDialog.css',
    'src/features/chat/chat.css',
  ];
  for (const rel of sourceFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
  const bubbleSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/MessageBubble.tsx'), 'utf8');
  assert.match(bubbleSrc, /InlineUserMessageEditor/);
  assert.match(bubbleSrc, /RewindConfirmDialog/);
  assert.match(bubbleSrc, /executeForkConversationAction/);
  assert.match(bubbleSrc, />编辑</);
  assert.match(bubbleSrc, />回退</);
  assert.match(bubbleSrc, /'分叉'/);
});
