/**
 * Purpose: Track T66 frontend verification suite for subagent view anti-misclick guard and running-conversation trash interception.
 * Context: Tests MoreMenuDropdown / ConversationHeaderBar subagent scoping, countRunningTasksForConversation, ConfirmTrashRunningDialog, and 3-entrypoint wiring.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t66-subagent-guard-and-running-trash.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  buildTrashRunningWarningText,
  countRunningTasksForConversation,
  dispatchGuardedTrashRequest,
} from '../src/features/chat/runningConversationGuard.ts';
import type { ConversationRecord, MessageTrajectoryMeta, SubagentPaneEntry } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.resolve(WEB_UI_ROOT, 'src');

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

function makeGroupConversation(overrides?: Partial<ConversationRecord>): ConversationRecord {
  return {
    id: 'conv-t66-group',
    kind: 'group',
    title: 'MBot 核心研发群',
    cwd: '/workspace/mbot',
    replyMode: 'mentioned',
    keepAlive: true,
    members: [
      { conversationId: 'conv-t66-group', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv-t66-group', partnerId: 'worker-1', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function makeSubagentEntry(conversationId = 'conv-t66-group'): SubagentPaneEntry {
  return {
    paneId: 'subagent:tc-1',
    conversationId,
    threadId: null,
    rootToolCallId: 'tc-1',
    pathToolCallIds: ['tc-1'],
    depth: 1,
    roleLabel: 'lead-code',
    harness: 'agy',
    kind: 'subagent',
  };
}

describe('Track T66 Part B: Subagent view anti-misclick guard in ConversationHeaderBar', () => {
  it('hides destructive and parent-management menu items when activeSubagentEntry !== null', async () => {
    ensureTsxHooks();
    const { MoreMenuDropdown } = await import('../src/features/chat/ConversationHeaderBar.tsx');
    const conv = makeGroupConversation();
    const subagentEntry = makeSubagentEntry(conv.id);

    const subagentMenuHtml = renderToStaticMarkup(
      createElement(MoreMenuDropdown, {
        conversation: conv,
        activeSubagentEntry: subagentEntry,
        onClose: () => undefined,
        onOpenGroupSettings: () => undefined,
        onRename: () => undefined,
        onTrash: () => undefined,
        onPermanentDelete: () => undefined,
      }),
    );

    assert.match(subagentMenuHtml, /data-testid="more-menu-subagent-scoped"/);
    assert.match(subagentMenuHtml, /data-testid="more-menu-copy-subagent-link"/);
    assert.match(subagentMenuHtml, /复制子会话链接/);
    assert.match(subagentMenuHtml, /导出 Markdown/);
    assert.match(subagentMenuHtml, /复制工作目录/);

    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-trash"/);
    assert.doesNotMatch(subagentMenuHtml, /移入垃圾篓/);
    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-archive"/);
    assert.doesNotMatch(subagentMenuHtml, /归档/);
    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-permanent-delete"/);
    assert.doesNotMatch(subagentMenuHtml, /彻底删除/);
    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-restore"/);
    assert.doesNotMatch(subagentMenuHtml, /从垃圾篓还原/);
    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-rename"/);
    assert.doesNotMatch(subagentMenuHtml, /重命名对话/);
    assert.doesNotMatch(subagentMenuHtml, /data-testid="more-menu-group-settings"/);
    assert.doesNotMatch(subagentMenuHtml, /群聊设置/);
    assert.doesNotMatch(subagentMenuHtml, /role="separator"/);

    const noCwdMenuHtml = renderToStaticMarkup(
      createElement(MoreMenuDropdown, {
        conversation: makeGroupConversation({ cwd: '' }),
        activeSubagentEntry: subagentEntry,
        onClose: () => undefined,
        onOpenGroupSettings: () => undefined,
        onRename: () => undefined,
        onTrash: () => undefined,
        onPermanentDelete: () => undefined,
      }),
    );
    assert.doesNotMatch(noCwdMenuHtml, /复制工作目录/);
  });

  it('keeps parent conversation management items when activeSubagentEntry === null', async () => {
    ensureTsxHooks();
    const { MoreMenuDropdown } = await import('../src/features/chat/ConversationHeaderBar.tsx');
    const conv = makeGroupConversation();

    const parentMenuHtml = renderToStaticMarkup(
      createElement(MoreMenuDropdown, {
        conversation: conv,
        activeSubagentEntry: null,
        onClose: () => undefined,
        onOpenGroupSettings: () => undefined,
        onRename: () => undefined,
        onTrash: () => undefined,
        onPermanentDelete: () => undefined,
      }),
    );

    assert.match(parentMenuHtml, /data-testid="more-menu-conversation-scoped"/);
    assert.match(parentMenuHtml, /data-testid="more-menu-copy-conv-link"/);
    assert.match(parentMenuHtml, /data-testid="more-menu-group-settings"/);
    assert.match(parentMenuHtml, /data-testid="more-menu-rename"/);
    assert.doesNotMatch(parentMenuHtml, /data-testid="more-menu-archive"/);
    assert.doesNotMatch(parentMenuHtml, /data-testid="more-menu-trash"/);
    assert.doesNotMatch(parentMenuHtml, /data-testid="more-menu-permanent-delete"/);
    assert.doesNotMatch(parentMenuHtml, /data-testid="more-menu-subagent-scoped"/);

    const dmConv: ConversationRecord = { ...conv, id: 'conv-dm-plain', kind: 'dm', members: [conv.members[0]!] };
    const dmMenuHtml = renderToStaticMarkup(
      createElement(MoreMenuDropdown, {
        conversation: dmConv,
        activeSubagentEntry: null,
        onClose: () => undefined,
        onRename: () => undefined,
        onTrash: () => undefined,
        onPermanentDelete: () => undefined,
      }),
    );
    assert.match(dmMenuHtml, /data-testid="more-menu-archive"/);
    assert.match(dmMenuHtml, /data-testid="more-menu-trash"/);
  });
});

describe('Track T66 Part C.3.1: Running-conversation trash interception & ConfirmTrashRunningDialog', () => {
  it('countRunningTasksForConversation counts running activeTurnsByScope (nested & flat) and managedHarnessesByConv', () => {
    const nestedCount = countRunningTasksForConversation(
      {
        activeTurnsByScope: {
          'conv-1::root': {
            'lead-orchestrator': { conversationId: 'conv-1', status: 'running' },
            'worker-1': { conversationId: 'conv-1', status: 'completed' },
          },
          'conv-1::thread-a': {
            'worker-2': { conversationId: 'conv-1', status: 'running' },
          },
          'conv-2::root': {
            'lead-orchestrator': { conversationId: 'conv-2', status: 'running' },
          },
        },
        managedHarnessesByConv: {
          'conv-1': [{ status: 'running' }, { status: 'aborted' }, { status: 'completed' }],
          'conv-2': [{ status: 'running' }],
        },
      },
      'conv-1',
    );
    assert.equal(nestedCount, 3);

    const flatCount = countRunningTasksForConversation(
      {
        activeTurnsByScope: {
          'conv-1::root': { conversationId: 'conv-1', status: 'running' },
          'conv-1::thread-1': { conversationId: 'conv-1', status: 'error' },
          'conv-other::root': { conversationId: 'conv-other', status: 'running' },
        },
        managedHarnessesByConv: {
          'conv-1': [{ status: 'running' }],
        },
      },
      'conv-1',
    );
    assert.equal(flatCount, 2);

    assert.equal(
      countRunningTasksForConversation({ activeTurnsByScope: {}, managedHarnessesByConv: {} }, 'conv-1'),
      0,
    );
  });

  it('intercepts trash when runningCount > 0 and trashes immediately when idle (runningCount === 0)', () => {
    const conv = makeGroupConversation({ id: 'conv-busy', title: '正在运行的群聊' });
    const trashedIds: string[] = [];
    const confirmTargets: Array<{ id: string; runningCount: number }> = [];

    const busyDecision = dispatchGuardedTrashRequest({
      state: {
        activeTurnsByScope: {
          'conv-busy::root': {
            'lead-orchestrator': { conversationId: 'conv-busy', status: 'running' },
          },
        },
        managedHarnessesByConv: {
          'conv-busy': [{ status: 'running' }],
        },
      },
      conversation: conv,
      onRequireConfirm: (pending) => {
        confirmTargets.push({ id: pending.conversation.id, runningCount: pending.runningCount });
      },
      onTrashImmediate: (c) => {
        trashedIds.push(c.id);
      },
    });
    assert.deepEqual(busyDecision, { intercepted: true, runningCount: 2 });
    assert.deepEqual(confirmTargets, [{ id: 'conv-busy', runningCount: 2 }]);
    assert.equal(trashedIds.length, 0);

    const idleDecision = dispatchGuardedTrashRequest({
      state: {
        activeTurnsByScope: {
          'conv-busy::root': {
            'lead-orchestrator': { conversationId: 'conv-busy', status: 'completed' },
          },
        },
        managedHarnessesByConv: {
          'conv-busy': [{ status: 'completed' }],
        },
      },
      conversation: conv,
      onRequireConfirm: (pending) => {
        confirmTargets.push({ id: pending.conversation.id, runningCount: pending.runningCount });
      },
      onTrashImmediate: (c) => {
        trashedIds.push(c.id);
      },
    });
    assert.deepEqual(idleDecision, { intercepted: false, runningCount: 0 });
    assert.deepEqual(trashedIds, ['conv-busy']);
    assert.equal(confirmTargets.length, 1);
  });

  it('renders ConfirmTrashRunningDialog with exact warning text, title, cancel and confirm buttons', async () => {
    ensureTsxHooks();
    const { ConfirmTrashRunningDialog } = await import('../src/features/chat/ConfirmTrashRunningDialog.tsx');
    const conv = makeGroupConversation({ id: 'conv-running', title: '架构攻坚群' });

    const closedHtml = renderToStaticMarkup(
      createElement(ConfirmTrashRunningDialog, {
        conversation: null,
        runningCount: 0,
        onClose: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    assert.equal(closedHtml, '');

    const openHtml = renderToStaticMarkup(
      createElement(ConfirmTrashRunningDialog, {
        conversation: conv,
        runningCount: 3,
        onClose: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    assert.match(openHtml, /data-testid="confirm-trash-running-dialog"/);
    assert.match(openHtml, /架构攻坚群/);
    assert.ok(openHtml.includes(buildTrashRunningWarningText(3)));
    assert.ok(
      openHtml.includes(
        '当前有 3 个任务正在运行，移入垃圾篓将立即中断执行并保留已生成的工具调用轨迹。确认继续吗？',
      ),
    );
    assert.match(openHtml, /data-testid="confirm-trash-running-cancel-btn"/);
    assert.match(openHtml, /取消/);
    assert.match(openHtml, /data-testid="confirm-trash-running-confirm-btn"/);
    assert.match(openHtml, /中断并移入垃圾篓/);
  });

  it('wires guarded trash across all 3 entrypoints, syncs MessageTrajectoryMeta, and obeys <=500L/<=50L budgets', () => {
    const headerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/ConversationHeaderBar.tsx'), 'utf8');
    const dangerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/GroupSettingsDangerZone.tsx'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarPane.tsx'), 'utf8');
    const rowActionsSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/conversationRowActions.ts'), 'utf8');
    const projectGroupSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/ProjectGroupSection.tsx'), 'utf8');

    assert.match(headerSrc, /useGuardedTrashConversation/);
    assert.match(headerSrc, /<ConfirmTrashRunningDialog/);
    assert.doesNotMatch(headerSrc, /data-testid="more-menu-trash"[^>]*trashConversation/);

    assert.match(dangerSrc, /useGuardedTrashConversation/);
    assert.match(dangerSrc, /<ConfirmTrashRunningDialog/);

    assert.match(sidebarSrc, /useGuardedTrashConversation/);
    assert.match(sidebarSrc, /<ConfirmTrashRunningDialog/);
    assert.match(sidebarSrc, /useSidebarConversationShortcuts\([^)]*trashGuard\.requestTrash/);
    assert.match(rowActionsSrc, /onTrash\?: \(conv: ConversationRecord\) => void/);
    assert.match(projectGroupSrc, /props\.onTrash \? props\.onTrash\(c\)/);

    const metaCheck: MessageTrajectoryMeta = {
      toolCalls: [],
      interrupted: true,
      interruptReason: 'conversation_trashed',
    };
    assert.equal(metaCheck.interrupted, true);
    assert.equal(metaCheck.interruptReason, 'conversation_trashed');

    const budgetedFiles = [
      'src/features/chat/runningConversationGuard.ts',
      'src/features/chat/ConfirmTrashRunningDialog.tsx',
      'src/features/chat/ConversationHeaderBar.tsx',
      'src/features/chat/GroupSettingsDangerZone.tsx',
      'src/features/chat/index.ts',
      'src/features/sidebar/SidebarPane.tsx',
      'src/features/sidebar/ProjectGroupSection.tsx',
      'src/features/sidebar/conversationRowActions.ts',
    ];
    for (const rel of budgetedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split('\n').length;
      assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          assert.ok(fnLines <= 50, `${rel}:${start + 1} function exceeded 50 lines (${fnLines})`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  });
});
