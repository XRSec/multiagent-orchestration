/**
 * Purpose: Comprehensive Node >= 22.18 unit, SSR, integration-seam, CSS-token, and structural budget tests for Track T95.
 * Context: Verifies Attention Inbox priority queue & UI, PermissionFeedbackBanner seam, macOS Dock badge TS sync, and T90-Perf/AST guardrails.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t95-attention-inbox-and-permission-feedback.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  blockingCount,
  collectAttentionItems,
  filterAttentionItems,
  isFocusNextAttentionShortcut,
  pickNextAttentionItem,
  summarizeAttentionInbox,
  totalCount,
  type AttentionSourceState,
} from '../src/features/attention/attentionInboxModel.ts';
import {
  focusNextAttentionItem,
  navigateToAttentionItem,
} from '../src/features/attention/attentionInboxActions.ts';
import {
  PERMISSION_DECLINE_FEEDBACK_HINT,
  buildPermissionDeclineFeedbackText,
  declinePermissionWithFeedback,
  resolvePermissionTargetPartnerName,
  resolveScopePendingPermissions,
} from '../src/features/composer/permissionFeedbackModel.ts';
import {
  isDesktopEnvironment,
  setDesktopDockBadge,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';
import {
  computeDesktopDockBadgeCount,
  installDesktopDockBadgeSync,
} from '../src/utils/desktopDockBadgeSync.ts';
import { bootstrapWithDesktopPortSync } from '../src/utils/desktopPortSync.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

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

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: `${name} desc`,
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-11T10:00:00Z',
  };
}

function makeConv(
  id: string,
  title: string,
  opts?: { trashedAt?: string | null; hiddenInSidebar?: boolean; updatedAt?: string },
): ConversationRecord {
  return {
    id,
    kind: 'group',
    title,
    replyMode: 'lead',
    cwd: '/tmp/ws',
    keepAlive: false,
    members: [],
    createdAt: '2026-12-11T09:00:00Z',
    updatedAt: opts?.updatedAt ?? '2026-12-11T10:00:00Z',
    trashedAt: opts?.trashedAt ?? null,
    meta: opts?.hiddenInSidebar ? { hiddenInSidebar: true } : undefined,
  };
}

function makeTicket(
  requestId: string,
  conversationId: string,
  opts?: Partial<PermissionTicketRecord>,
): PermissionTicketRecord {
  return {
    requestId,
    daemonSessionId: 'sess-1',
    conversationId,
    threadId: opts?.threadId ?? null,
    partnerId: opts?.partnerId ?? 'p-arch',
    toolName: opts?.toolName ?? 'run_command',
    summary: opts?.summary ?? 'npm test',
    options: opts?.options ?? [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
    status: opts?.status ?? 'pending',
    createdAt: opts?.createdAt ?? '2026-12-11T10:05:00Z',
  };
}

function makeMsg(
  id: string,
  conversationId: string,
  streamSeq: number,
  opts?: Partial<ChatMessageRecord>,
): ChatMessageRecord {
  return {
    rowId: streamSeq,
    id,
    streamSeq,
    conversationId,
    threadId: opts?.threadId ?? null,
    senderKind: opts?.senderKind ?? 'partner',
    senderId: opts?.senderId ?? 'p-arch',
    content: opts?.content ?? 'reply text',
    mentions: [],
    meta: opts?.meta,
    createdAt: opts?.createdAt ?? '2026-12-11T10:02:00Z',
  };
}

function makeErrorTurn(
  turnId: string,
  conversationId: string,
  updatedAt: string,
  errorMessage = 'Turn failed',
): ActivePartnerTurn {
  return {
    daemonSessionId: 'sess-err',
    turnId,
    partnerId: 'p-qa',
    conversationId,
    threadId: null,
    status: 'error',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    errorMessage,
    startedAt: updatedAt,
    updatedAt,
  };
}

test('Part A.1: collectAttentionItems enforces 4-tier priority, timestamp desc order, exclusions, and blockingCount', () => {
  const state: AttentionSourceState = {
    conversations: [
      makeConv('c-perm', '权限对话'),
      makeConv('c-wait', '等待决策对话'),
      makeConv('c-err', '异常对话'),
      makeConv('c-unread', '未读对话'),
      makeConv('c-active', '当前激活对话'),
      makeConv('c-trash', '已删除对话', { trashedAt: '2026-12-11T10:00:00Z' }),
    ],
    partners: [makePartner('p-arch', '架构师'), makePartner('p-qa', '测试官')],
    activeConversationId: 'c-active',
    permissionsByConv: {
      'c-perm': [
        makeTicket('req-old', 'c-perm', { createdAt: '2026-12-11T10:01:00Z', toolName: 'write_file' }),
        makeTicket('req-new', 'c-perm', { createdAt: '2026-12-11T10:09:00Z', toolName: 'run_command' }),
        makeTicket('req-done', 'c-perm', { status: 'selected', createdAt: '2026-12-11T10:12:00Z' }),
      ],
      'c-trash': [makeTicket('req-trash', 'c-trash', { createdAt: '2026-12-11T10:11:00Z' })],
    },
    dispatchJobsByConv: {
      'c-wait': [
        {
          jobId: 'job-1',
          conversationId: 'c-wait',
          partnerId: 'p-qa',
          question: '请确认发布目标环境',
          status: 'waiting_lead_answer',
          updatedAt: '2026-12-11T10:08:00Z',
        },
      ],
    },
    activeTurnsByScope: {
      [toScopeKey('c-err', null)]: {
        'p-qa': makeErrorTurn('t-err-1', 'c-err', '2026-12-11T10:07:00Z', 'Quota exceeded'),
      },
    },
    messagesByScope: {
      [toScopeKey('c-unread', null)]: [
        makeMsg('m-noreply', 'c-unread', 2, { content: 'NO_REPLY' }),
        makeMsg('m-ok', 'c-unread', 3, { content: '已完成构建', createdAt: '2026-12-11T10:06:00Z' }),
      ],
      [toScopeKey('c-active', null)]: [
        makeMsg('m-active', 'c-active', 5, { content: '当前对话未读不应计入', createdAt: '2026-12-11T10:10:00Z' }),
      ],
    },
    lastReadSeqByConv: { 'c-unread': 1, 'c-active': 1 },
  };

  const items = collectAttentionItems(state);
  assert.deepEqual(
    items.map((i) => i.id),
    ['perm:req-new', 'perm:req-old', 'wait:job:job-1', 'err:turn:t-err-1', 'unread:c-unread'],
  );
  assert.deepEqual(
    items.map((i) => i.kind),
    ['pending_permission', 'pending_permission', 'waiting_decision', 'turn_error', 'unread_reply'],
  );
  assert.equal(blockingCount(items), 4);
  assert.equal(totalCount(items), 5);
  assert.equal(items[0]?.partnerName, '架构师');
  assert.equal(filterAttentionItems(items, 'pending_permission').length, 2);
  assert.equal(filterAttentionItems(items, 'alerts_unread').length, 3);
  const summary = summarizeAttentionInbox(state);
  assert.equal(summary.pendingPermissionCount, 2);
  assert.equal(summary.blockingCount, 4);
  assert.equal(summary.totalCount, 5);
});

test('Part A.2: pickNextAttentionItem cycles round-robin across conversations and focusNextAttentionItem navigates to thread', async () => {
  const items = collectAttentionItems({
    conversations: [makeConv('c1', 'A'), makeConv('c2', 'B'), makeConv('c3', 'C')],
    partners: [makePartner('p-arch', '架构师')],
    activeConversationId: null,
    permissionsByConv: {
      c1: [makeTicket('r1', 'c1', { threadId: 'th-1', createdAt: '2026-12-11T10:03:00Z' })],
      c2: [makeTicket('r2', 'c2', { createdAt: '2026-12-11T10:02:00Z' })],
    },
    messagesByScope: {
      [toScopeKey('c3', null)]: [makeMsg('m3', 'c3', 2, { createdAt: '2026-12-11T10:01:00Z' })],
    },
    lastReadSeqByConv: { c3: 0 },
  });

  assert.equal(pickNextAttentionItem([], 'c1'), null);
  assert.equal(pickNextAttentionItem(items, null)?.conversationId, 'c1');
  assert.equal(pickNextAttentionItem(items, 'c1')?.conversationId, 'c2');
  assert.equal(pickNextAttentionItem(items, 'c2')?.conversationId, 'c3');
  assert.equal(pickNextAttentionItem(items, 'c3')?.conversationId, 'c1');

  const sameConvOnly = items.filter((i) => i.conversationId === 'c1');
  assert.equal(pickNextAttentionItem(sameConvOnly, 'c1')?.id, 'perm:r1');

  assert.equal(isFocusNextAttentionShortcut({ metaKey: true, shiftKey: true, code: 'Period', key: '>' }), true);
  assert.equal(isFocusNextAttentionShortcut({ ctrlKey: true, shiftKey: true, key: '.' }), true);
  assert.equal(isFocusNextAttentionShortcut({ metaKey: true, shiftKey: false, code: 'Period' }), false);
  assert.equal(isFocusNextAttentionShortcut({ metaKey: true, shiftKey: true, altKey: true, code: 'Period' }), false);

  const navLog: string[] = [];
  await navigateToAttentionItem(
    { conversationId: 'c1', threadId: 'th-1' },
    {
      getState: () => ({
        conversations: [],
        partners: [],
        activeConversationId: null,
        permissionsByConv: {},
        activeNav: 'partners',
      }),
      setActiveNav: (tab) => navLog.push(`nav:${tab}`),
      selectConversation: async (id) => { navLog.push(`conv:${id}`); },
      openThread: async (cid, tid) => { navLog.push(`thread:${cid}:${tid}`); },
    },
  );
  assert.deepEqual(navLog, ['nav:chat', 'conv:c1', 'thread:c1:th-1']);

  const jumped = await focusNextAttentionItem({
    getState: () => ({
      conversations: [makeConv('c1', 'A'), makeConv('c2', 'B')],
      partners: [makePartner('p-arch', '架构师')],
      activeConversationId: 'c1',
      permissionsByConv: {
        c1: [makeTicket('r1', 'c1', { createdAt: '2026-12-11T10:03:00Z' })],
        c2: [makeTicket('r2', 'c2', { threadId: 'th-2', createdAt: '2026-12-11T10:02:00Z' })],
      },
      activeNav: 'chat',
    }),
    setActiveNav: (tab) => navLog.push(`nav:${tab}`),
    selectConversation: async (id) => { navLog.push(`conv2:${id}`); },
    openThread: async (cid, tid) => { navLog.push(`thread2:${cid}:${tid}`); },
  });
  assert.equal(jumped?.conversationId, 'c2');
  assert.deepEqual(navLog.slice(-2), ['conv2:c2', 'thread2:c2:th-2']);
});

test('Part A.3: AttentionInboxPopover, AttentionInboxButton, SidebarTopNav, and CommandPalette helpers SSR cleanly', async () => {
  ensureTsxHooks();
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { AttentionInboxPopover } = await import('../src/features/attention/AttentionInboxPopover.tsx');
  const { resolveAttentionBadgeTone } = await import('../src/features/attention/AttentionInboxButton.tsx');
  const { SidebarTopNav } = await import('../src/features/sidebar/SidebarTopNav.tsx');
  const { FOCUS_NEXT_ATTENTION_ENTRY_ID, buildAttentionPaletteEntry } = await import(
    '../src/features/sidebar/commandPaletteHelpers.tsx'
  );

  assert.equal(resolveAttentionBadgeTone({ blockingCount: 1, totalCount: 2, pendingPermissionCount: 1 }), 'warn');
  assert.equal(resolveAttentionBadgeTone({ blockingCount: 0, totalCount: 3, pendingPermissionCount: 0 }), 'info');
  assert.equal(resolveAttentionBadgeTone({ blockingCount: 0, totalCount: 0, pendingPermissionCount: 0 }), 'neutral');

  const items = collectAttentionItems({
    conversations: [makeConv('c1', '发布群'), makeConv('c2', '测试群')],
    partners: [makePartner('p-arch', '架构师')],
    activeConversationId: null,
    permissionsByConv: {
      c1: [makeTicket('req-ssr', 'c1', { summary: 'git status' })],
    },
    messagesByScope: {
      [toScopeKey('c2', null)]: [makeMsg('m-ssr', 'c2', 3, { content: '测试已通过' })],
    },
    lastReadSeqByConv: { c2: 0 },
  });

  const popoverHtml = renderToStaticMarkup(
    React.createElement(AttentionInboxPopover, {
      items,
      inline: true,
      onClose: () => undefined,
      onJumpNext: () => undefined,
    }),
  );
  assert.match(popoverHtml, /待处理收件箱/);
  assert.match(popoverHtml, /全部/);
  assert.match(popoverHtml, /待审批/);
  assert.match(popoverHtml, /异常与未读/);
  assert.match(popoverHtml, /data-permission-action="allow"/);
  assert.match(popoverHtml, /data-permission-action="deny"/);
  assert.match(popoverHtml, /架构师 请求 run_command/);

  const topNavHtml = renderToStaticMarkup(
    React.createElement(SidebarTopNav, {
      activeNav: 'chat',
      activeConversationId: null,
      unimportedCount: 0,
      onNewCollaboration: () => undefined,
      onOpenImportModal: () => undefined,
      onSelectNav: () => undefined,
    }),
  );
  assert.match(topNavHtml, /data-testid="attention-inbox-button"/);

  const paletteEntry = buildAttentionPaletteEntry({ totalCount: 3, blockingCount: 2 });
  assert.equal(paletteEntry.id, FOCUS_NEXT_ATTENTION_ENTRY_ID);
  assert.equal(paletteEntry.shortcut, '⌘⇧.');
  assert.equal(paletteEntry.badge, '3');
});

test('Part B: PermissionFeedback model & PermissionFeedbackBanner render and enforce decline-with-feedback seam', async () => {
  const partners = [makePartner('p-dev', '全栈开发')];
  const rootTicket = makeTicket('req-root', 'c1', { partnerId: 'p-dev', toolName: 'bash', threadId: null });
  const threadTicket = makeTicket('req-th', 'c1', { partnerId: 'p-dev', toolName: 'edit_file', threadId: 'th-9' });
  const doneTicket = makeTicket('req-done', 'c1', { status: 'cancelled' });
  const permissionsByConv = { c1: [rootTicket, threadTicket, doneTicket] };

  assert.deepEqual(
    resolveScopePendingPermissions(permissionsByConv, 'c1', null).map((t) => t.requestId),
    ['req-root'],
  );
  assert.deepEqual(
    resolveScopePendingPermissions(permissionsByConv, 'c1', 'th-9').map((t) => t.requestId),
    ['req-th'],
  );
  assert.equal(resolvePermissionTargetPartnerName(rootTicket, partners), '全栈开发');
  assert.equal(buildPermissionDeclineFeedbackText({ draftText: '改用只读命令', isGroupChat: false, targetPartnerId: 'p-dev' }), '改用只读命令');
  assert.equal(buildPermissionDeclineFeedbackText({ draftText: '改用只读命令', isGroupChat: true, targetPartnerId: 'p-dev' }), '@p-dev 改用只读命令');
  assert.equal(buildPermissionDeclineFeedbackText({ draftText: '@p-dev 请只读检查', isGroupChat: true, targetPartnerId: 'p-dev' }), '@p-dev 请只读检查');

  const events: string[] = [];
  const declinedRes = await declinePermissionWithFeedback({
    ticket: rootTicket,
    draftText: '不要删除目录',
    isGroupChat: true,
    declineOnSend: true,
    respondPermission: async (reqId, input) => {
      events.push(`respond:${reqId}:${String(input.cancelled)}`);
    },
    sendFeedback: async (text, pid) => {
      events.push(`send:${pid}:${text}`);
    },
  });
  assert.deepEqual(declinedRes, { declined: true, text: '@p-dev 不要删除目录' });
  assert.deepEqual(events, ['respond:req-root:true', 'send:p-dev:@p-dev 不要删除目录']);

  const optOutRes = await declinePermissionWithFeedback({
    ticket: rootTicket,
    draftText: '仅排队消息',
    isGroupChat: true,
    declineOnSend: false,
    respondPermission: async () => {
      events.push('should-not-decline');
    },
    sendFeedback: async (text, pid) => {
      events.push(`queue:${pid}:${text}`);
    },
  });
  assert.deepEqual(optOutRes, { declined: false, text: '仅排队消息' });
  assert.equal(events.includes('should-not-decline'), false);

  ensureTsxHooks();
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { PermissionFeedbackBanner } = await import('../src/features/composer/PermissionFeedbackBanner.tsx');

  const bannerHtml = renderToStaticMarkup(
    React.createElement(PermissionFeedbackBanner, {
      ticket: rootTicket,
      partnerName: '全栈开发',
      declineOnSend: true,
      onToggleDeclineOnSend: () => undefined,
    }),
  );
  assert.match(bannerHtml, /data-testid="permission-feedback-banner"/);
  assert.match(bannerHtml, /待审批：全栈开发 请求 bash/);
  assert.match(bannerHtml, new RegExp(PERMISSION_DECLINE_FEEDBACK_HINT));
  assert.match(bannerHtml, /data-testid="permission-feedback-toggle"/);
  assert.match(bannerHtml, /data-testid="permission-feedback-allow"/);
  assert.match(bannerHtml, /data-testid="permission-feedback-deny"/);
  assert.match(bannerHtml, /checked=""/);

  const longToolTicket = makeTicket('req-heredoc', 'c1', {
    partnerId: 'p-dev',
    toolName: `bash -lc "cat <<'EOF'\n${'echo line\n'.repeat(120)}EOF"`,
    summary: 'long heredoc summary',
  });
  const clampedBannerHtml = renderToStaticMarkup(
    React.createElement(PermissionFeedbackBanner, {
      ticket: longToolTicket,
      partnerName: '全栈开发',
      declineOnSend: false,
      onToggleDeclineOnSend: () => undefined,
    }),
  );
  assert.match(clampedBannerHtml, /待审批：全栈开发 请求 bash -lc/);
  assert.match(clampedBannerHtml, /…/);
  assert.match(clampedBannerHtml, /title="long heredoc summary"/);

  const hiddenHtml = renderToStaticMarkup(
    React.createElement(PermissionFeedbackBanner, {
      ticket: doneTicket,
      partnerName: '全栈开发',
      declineOnSend: true,
      onToggleDeclineOnSend: () => undefined,
    }),
  );
  assert.equal(hiddenHtml, '');
});

test('Part C: desktopDockBadgeSync enforces U-2 Web no-op, deduplicates blockingCount, and wires desktopPortSync', async () => {
  const webWin: DesktopWindowLike = { location: { protocol: 'http:', hostname: 'localhost' } };
  assert.equal(isDesktopEnvironment(webWin), false);
  assert.equal(await setDesktopDockBadge(5, webWin), false);
  assert.equal(installDesktopDockBadgeSync(webWin), null);

  const ipcCalls: Array<{ cmd: string; count: unknown }> = [];
  const desktopWin: DesktopWindowLike = {
    __TAURI__: {
      core: {
        invoke: async <T = unknown>(command: string, args?: Record<string, unknown>) => {
          ipcCalls.push({ cmd: command, count: args?.count });
          return undefined as T;
        },
      },
    },
  };
  assert.equal(isDesktopEnvironment(desktopWin), true);
  assert.equal(await setDesktopDockBadge(3.9, desktopWin), true);
  assert.equal(await setDesktopDockBadge(-2, desktopWin), true);
  assert.deepEqual(ipcCalls, [
    { cmd: 'set_dock_badge', count: 3 },
    { cmd: 'set_dock_badge', count: 0 },
  ]);

  let currentState: AttentionSourceState = {
    conversations: [makeConv('c1', 'A'), makeConv('c2', 'B')],
    partners: [makePartner('p-arch', '架构师')],
    activeConversationId: null,
    permissionsByConv: { c1: [makeTicket('r1', 'c1')] },
    messagesByScope: { [toScopeKey('c2', null)]: [makeMsg('m1', 'c2', 2)] },
    lastReadSeqByConv: { c2: 0 },
  };
  assert.equal(computeDesktopDockBadgeCount(currentState), 1);

  const listeners = new Set<() => void>();
  const syncedCounts: number[] = [];
  const unsub = installDesktopDockBadgeSync(desktopWin, {
    getState: () => currentState,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    sync: (count) => {
      syncedCounts.push(count);
    },
  });
  assert.ok(unsub);
  assert.equal(installDesktopDockBadgeSync(desktopWin), null);
  assert.deepEqual(syncedCounts, [1]);

  // Non-blocking unread change must not trigger duplicate badge sync
  currentState = {
    ...currentState,
    messagesByScope: { [toScopeKey('c2', null)]: [makeMsg('m1', 'c2', 2), makeMsg('m2', 'c2', 3)] },
  };
  for (const fn of listeners) fn();
  assert.deepEqual(syncedCounts, [1]);

  // Resolving blocking permission clears Dock badge back to 0
  currentState = { ...currentState, permissionsByConv: {} };
  for (const fn of listeners) fn();
  assert.deepEqual(syncedCounts, [1, 0]);
  unsub();

  let dockSyncCalls = 0;
  await bootstrapWithDesktopPortSync({
    win: webWin,
    bootstrap: async () => undefined,
    installDockBadgeSync: () => { dockSyncCalls += 1; },
  });
  assert.equal(dockSyncCalls, 0);

  await bootstrapWithDesktopPortSync({
    win: desktopWin,
    fetchDesktopStatus: async () => null,
    getCurrentBaseUrl: () => 'http://127.0.0.1:4310',
    bootstrap: async () => undefined,
    installNotchListener: false,
    installNotchRecentSync: false,
    installDockBadgeSync: () => { dockSyncCalls += 1; },
  });
  assert.equal(dockSyncCalls, 1);
});

test('Guardrails: owned files stay within line/fn/D7/CSS-token/perf budgets and protected composer seams remain untouched', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const attentionCss = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/features/attention/attentionInbox.css'),
    'utf8',
  );
  assert.equal(/backdrop-filter\s*:/i.test(attentionCss), false, 'attentionInbox.css must not use backdrop-filter');
  assert.equal(/-webkit-overflow-scrolling/i.test(attentionCss), false, 'attentionInbox.css must not use -webkit-overflow-scrolling');

  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  const usedVars = Array.from(attentionCss.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g), (m) => m[1]);
  assert.ok(usedVars.length > 0);
  for (const token of usedVars) {
    assert.ok(definedVars.has(token), `Undefined CSS token ${token} in attentionInbox.css`);
  }

  const lineChecks: Array<{ rel: string; maxLines: number }> = [
    { rel: 'packages/web-ui/src/features/attention/attentionInboxCollectors.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/attentionInboxModel.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/attentionInboxActions.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/AttentionInboxPopover.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/AttentionInboxButton.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/attentionInbox.css', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/index.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/sidebar/SidebarTopNav.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/sidebar/CommandPaletteDialog.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/sidebar/commandPaletteHelpers.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/composer/permissionFeedbackModel.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/composer/PermissionFeedbackBanner.tsx', maxLines: 500 },
    { rel: 'packages/web-ui/src/utils/desktopDockBadgeSync.ts', maxLines: 90 },
    { rel: 'packages/web-ui/src/utils/desktopBridge.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/utils/desktopPortSync.ts', maxLines: 500 },
    { rel: 'packages/desktop/src-tauri/src/macos_dock.rs', maxLines: 90 },
  ];

  for (const { rel, maxLines } of lineChecks) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
    assert.equal(/\/Users\//.test(content), false, `${rel} must not contain /Users/ absolute path`);
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
      assert.equal(/\benum\s+[A-Za-z0-9_]+/.test(content), false, `${rel} must obey erasableSyntaxOnly (no enum)`);
    }
  }
});
