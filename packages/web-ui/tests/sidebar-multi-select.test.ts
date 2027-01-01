/**
 * Purpose: Unit, SSR, concurrency, and architecture-budget test suite for sidebar Shift multi-select & batch actions (A-183).
 * Context: Tests sidebarMultiSelectModel.ts pure state/concurrency logic, UI component SSR contracts, i18n parity, and AST size/CC limits.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/sidebar-multi-select.test.ts`.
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
import { initUiI18n, i18n } from '../src/i18n/index.ts';
import {
  collectVisibleConversationIds,
  computeShiftRangeSelection,
  findRunningConversationsInBatch,
  pruneSelectedConversationIds,
  resolveBatchArchiveAction,
  resolveContextMenuIntent,
  runBatchWithConcurrency,
  selectAllTemporaryConversationIds,
  toggleConversationSelection,
} from '../src/features/sidebar/sidebarMultiSelectModel.ts';
import type { ConversationRecord } from '../src/types/index.ts';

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

function makeConv(id: string, overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Chat ${id}`,
    replyMode: 'lead',
    cwd: '/repo/alpha',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('A-183 sidebarMultiSelectModel pure selectors & state transitions', () => {
  it('collects visible conversation IDs in exact top-to-bottom order while excluding collapsed & trashed rows and deduplicating', () => {
    const g1 = makeConv('g1', { kind: 'group' });
    const g2 = makeConv('g2', { kind: 'group' });
    const p1 = makeConv('p1');
    const p2 = makeConv('p2');
    const projA1 = makeConv('proj-a1');
    const projA2 = makeConv('proj-a2');
    const projCollapsed = makeConv('proj-hidden');
    const wtCollapsed = makeConv('wt-hidden');
    const auto1 = makeConv('auto-1', { meta: { origin: 'routine' } });
    const arch1 = makeConv('arch-1', { archivedAt: '2026-12-21T00:00:00.000Z' });
    const trashed = makeConv('trash-1', { trashedAt: '2026-12-21T01:00:00.000Z' });

    const allExpanded = collectVisibleConversationIds({
      groupChats: [g1, g2, trashed],
      groupChatsExpanded: true,
      pinnedConversations: [p1, p2, g1],
      projectGroups: [
        { groupKey: 'proj-a', kind: 'project', expanded: true, conversations: [projA1, projA2, p1] },
        { groupKey: 'proj-b', kind: 'project', expanded: false, conversations: [projCollapsed] },
        {
          groupKey: 'proj-c',
          kind: 'project',
          expanded: true,
          conversations: [wtCollapsed],
          worktreeBuckets: [
            { expanded: false, conversations: [wtCollapsed] },
            { expanded: true, conversations: [trashed] },
          ],
        },
      ],
      automationConversations: [auto1],
      automationVisible: true,
      automationExpanded: true,
      archivedConversations: [arch1, trashed],
      showArchived: true,
      archivedExpanded: true,
    });
    assert.deepEqual(allExpanded, ['g1', 'g2', 'p1', 'p2', 'proj-a1', 'proj-a2', 'auto-1', 'arch-1']);

    const collapsedSections = collectVisibleConversationIds({
      groupChats: [g1],
      groupChatsExpanded: false,
      pinnedConversations: [p1],
      projectGroups: [{ groupKey: 'proj-a', kind: 'project', expanded: true, conversations: [projA1] }],
      automationConversations: [auto1],
      automationVisible: true,
      automationExpanded: false,
      archivedConversations: [arch1],
      showArchived: true,
      archivedExpanded: false,
    });
    assert.deepEqual(collapsedSections, ['p1', 'proj-a1']);
  });

  it('supports Shift+Click forward, reverse, cross-section range selection and anchor retention', () => {
    const visibleIds = ['g1', 'p1', 'proj-1', 'proj-2', 'auto-1', 'arch-1'];

    // Starts from activeConversationId when no selection exists yet
    const s1 = computeShiftRangeSelection({
      visibleIds,
      selectedIds: new Set(),
      anchorId: null,
      activeConversationId: 'p1',
      targetId: 'proj-2',
    });
    assert.deepEqual([...s1.selectedIds], ['p1', 'proj-1', 'proj-2']);
    assert.equal(s1.anchorId, 'p1');

    // Subsequent reverse Shift+Click from retained anchor p1 up to g1
    const s2 = computeShiftRangeSelection({
      visibleIds,
      selectedIds: s1.selectedIds,
      anchorId: s1.anchorId,
      activeConversationId: 'p1',
      targetId: 'g1',
    });
    assert.deepEqual([...s2.selectedIds], ['g1', 'p1']);
    assert.equal(s2.anchorId, 'p1');

    // Cross-section Shift+Click from retained anchor p1 down to arch-1
    const s3 = computeShiftRangeSelection({
      visibleIds,
      selectedIds: s2.selectedIds,
      anchorId: s2.anchorId,
      activeConversationId: 'p1',
      targetId: 'arch-1',
    });
    assert.deepEqual([...s3.selectedIds], ['p1', 'proj-1', 'proj-2', 'auto-1', 'arch-1']);
    assert.equal(s3.anchorId, 'p1');

    // When neither anchorId nor activeConversationId is usable, targetId becomes anchor
    const s4 = computeShiftRangeSelection({
      visibleIds,
      selectedIds: new Set(),
      anchorId: null,
      activeConversationId: 'not-visible',
      targetId: 'proj-1',
    });
    assert.deepEqual([...s4.selectedIds], ['proj-1']);
    assert.equal(s4.anchorId, 'proj-1');
  });

  it('toggles single row selection in multi-select mode and prunes stale/invisible IDs', () => {
    const t1 = toggleConversationSelection(new Set(['a', 'b']), 'c');
    assert.deepEqual([...t1.selectedIds], ['a', 'b', 'c']);
    assert.equal(t1.anchorId, 'c');

    const t2 = toggleConversationSelection(t1.selectedIds, 'b');
    assert.deepEqual([...t2.selectedIds], ['a', 'c']);
    assert.equal(t2.anchorId, 'b');

    const t3 = toggleConversationSelection(new Set(['a']), 'a');
    assert.equal(t3.selectedIds.size, 0);
    assert.equal(t3.anchorId, null);

    // Prune drops invisible IDs and clears anchor if anchor vanished
    const p1 = pruneSelectedConversationIds(new Set(['a', 'gone', 'c']), 'gone', ['a', 'c', 'd']);
    assert.deepEqual([...p1.selectedIds], ['a', 'c']);
    assert.equal(p1.anchorId, null);

    const p2 = pruneSelectedConversationIds(new Set(['gone']), 'gone', ['a', 'c']);
    assert.equal(p2.selectedIds.size, 0);
    assert.equal(p2.anchorId, null);
  });

  it('selects all visible temporary & automated conversations using exact sidebarAutomationModel predicates', () => {
    const normal = makeConv('c-normal');
    const eph = makeConv('c-eph', { meta: { ephemeral: true } });
    const routine = makeConv('c-routine', { meta: { origin: 'routine' } });
    const system = makeConv('c-sys', { meta: { origin: 'system' } });
    const prefix = makeConv('c-prefix', { title: '[定时] 巡检任务' });
    const hiddenEph = makeConv('c-hidden-eph', { meta: { ephemeral: true } });

    const byId = new Map([normal, eph, routine, system, prefix, hiddenEph].map((c) => [c.id, c]));
    const selected = selectAllTemporaryConversationIds(['c-normal', 'c-eph', 'c-routine', 'c-sys', 'c-prefix'], byId);
    assert.deepEqual([...selected], ['c-eph', 'c-routine', 'c-sys', 'c-prefix']);
  });

  it('resolves batch archive/unarchive mode and right-click context menu intent', () => {
    const activeA = makeConv('a');
    const activeB = makeConv('b');
    const archC = makeConv('c', { archivedAt: '2026-12-21T00:00:00.000Z' });
    const archD = makeConv('d', { archivedAt: '2026-12-21T01:00:00.000Z' });

    // Mixed -> archive only non-archived subset
    const mixed = resolveBatchArchiveAction([activeA, archC, activeB]);
    assert.equal(mixed.mode, 'archive');
    assert.deepEqual(mixed.targets.map((c) => c.id), ['a', 'b']);

    // All archived -> unarchive all
    const allArchived = resolveBatchArchiveAction([archC, archD]);
    assert.equal(allArchived.mode, 'unarchive');
    assert.deepEqual(allArchived.targets.map((c) => c.id), ['c', 'd']);

    assert.equal(resolveContextMenuIntent(new Set(['a', 'b']), 'a'), 'batch');
    assert.equal(resolveContextMenuIntent(new Set(['a', 'b']), 'c'), 'single');
    assert.equal(resolveContextMenuIntent(new Set(), 'a'), 'single');
  });

  it('detects running conversations for unified trash/delete confirmation guard', () => {
    const c1 = makeConv('c1');
    const c2 = makeConv('c2');
    const c3 = makeConv('c3');
    const running = findRunningConversationsInBatch([c1, c2, c3], {
      activeTurnsByScope: {
        'c1::root': { alpha: { conversationId: 'c1', status: 'running' } },
        'c2::root': { alpha: { conversationId: 'c2', status: 'completed' } },
      },
      managedHarnessesByConv: {
        c3: [{ status: 'running' }, { status: 'running' }],
      },
    });
    assert.deepEqual(
      running.map((r) => ({ id: r.conversation.id, count: r.runningCount })),
      [{ id: 'c1', count: 1 }, { id: 'c3', count: 2 }],
    );
  });

  it('executes batch worker with bounded concurrency <= 4 and aggregates partial failures', async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 10 }, (_, idx) => idx);
    const res = await runBatchWithConcurrency(items, 4, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      if (item === 3 || item === 7) throw new Error(`fail-${item}`);
    });
    assert.ok(maxActive <= 4 && maxActive >= 2, `Expected concurrency between 2 and 4, got ${maxActive}`);
    assert.equal(res.succeeded, 8);
    assert.equal(res.failed, 2);
    assert.deepEqual(res.errors.map((e) => e.item), [3, 7]);
  });
});

describe('A-183 UI components SSR & i18n/architecture guardrails', () => {
  it('renders ConversationRow multi-selected state, ConversationRowMenu selection items, ConversationBatchMenu, SidebarBatchSelectionBar, and BatchConversationActionDialog', async () => {
    ensureTsxHooks();
    initUiI18n();
    const [
      { ConversationRow },
      { ConversationRowMenuContent },
      { ConversationBatchMenuContent },
      { SidebarBatchSelectionBar },
      { BatchConversationActionDialog },
    ] = await Promise.all([
      import('../src/features/sidebar/ConversationRow.tsx'),
      import('../src/features/sidebar/ConversationRowMenu.tsx'),
      import('../src/features/sidebar/ConversationBatchMenu.tsx'),
      import('../src/features/sidebar/SidebarBatchSelectionBar.tsx'),
      import('../src/features/sidebar/BatchConversationActionDialog.tsx'),
    ]);

    const c1 = makeConv('c1', { title: 'Row Alpha' });
    const c2 = makeConv('c2', { title: 'Row Beta' });

    const rowHtml = renderToStaticMarkup(createElement(ConversationRow, {
      conversation: c1,
      partners: [],
      preview: { text: 'hi', timestamp: '2026-12-20T00:00:00.000Z' },
      runningSummary: null,
      attention: { unreadCount: 0, pendingPermissionCount: 0, isThinking: false },
      selected: false,
      pinned: false,
      onSelect: () => undefined,
      onTogglePin: () => undefined,
      onMarkRead: () => undefined,
      multiSelect: {
        active: true,
        selectedIds: new Set(['c1']),
        hasTemporaryVisible: true,
        handleRowClick: () => false,
        handleRowContextMenu: () => false,
        enterMultiSelect: () => undefined,
        selectAllTemporary: () => undefined,
      },
    }));
    assert.match(rowHtml, /mbot-conv-row--multi-selected/);
    assert.match(rowHtml, /data-multi-selected="true"/);
    assert.match(rowHtml, /data-testid="conv-row-multi-check"/);

    // Single-row menu includes Multi-select and conditional Select all temporary
    const singleMenuWithTemp = renderToStaticMarkup(createElement(ConversationRowMenuContent, {
      props: {
        open: true,
        target: null,
        conversation: c1,
        pinned: false,
        knownProjects: [],
        onClose: () => undefined,
        onTogglePin: () => undefined,
        onToggleMuted: () => undefined,
        onSetLabelColor: () => undefined,
        onMoveToProject: () => undefined,
        onExport: () => undefined,
        hasTemporaryVisible: true,
        onEnterMultiSelect: () => undefined,
        onSelectAllTemporary: () => undefined,
      },
    }));
    assert.match(singleMenuWithTemp, /data-testid="conv-menu-multi-select-btn"/);
    assert.match(singleMenuWithTemp, /data-testid="conv-menu-select-temporary-btn"/);

    const singleMenuNoTemp = renderToStaticMarkup(createElement(ConversationRowMenuContent, {
      props: {
        open: true,
        target: null,
        conversation: c1,
        pinned: false,
        knownProjects: [],
        onClose: () => undefined,
        onTogglePin: () => undefined,
        onToggleMuted: () => undefined,
        onSetLabelColor: () => undefined,
        onMoveToProject: () => undefined,
        onExport: () => undefined,
        hasTemporaryVisible: false,
        onEnterMultiSelect: () => undefined,
        onSelectAllTemporary: () => undefined,
      },
    }));
    assert.match(singleMenuNoTemp, /data-testid="conv-menu-multi-select-btn"/);
    assert.doesNotMatch(singleMenuNoTemp, /data-testid="conv-menu-select-temporary-btn"/);

    // Batch menu order & items
    const batchMenuHtml = renderToStaticMarkup(createElement(ConversationBatchMenuContent, {
      props: {
        open: true,
        target: null,
        selectedCount: 3,
        archiveMode: 'archive',
        archiveTargetCount: 2,
        hasTemporaryVisible: true,
        onClose: () => undefined,
        onBatchArchive: () => undefined,
        onBatchTrash: () => undefined,
        onBatchPermanentDelete: () => undefined,
        onSelectAllTemporary: () => undefined,
        onCancelMultiSelect: () => undefined,
      },
    }));
    assert.match(batchMenuHtml, /data-testid="conv-batch-menu"/);
    const idxArch = batchMenuHtml.indexOf('data-testid="batch-menu-archive"');
    const idxTrash = batchMenuHtml.indexOf('data-testid="batch-menu-trash"');
    const idxDel = batchMenuHtml.indexOf('data-testid="batch-menu-permanent-delete"');
    const idxTemp = batchMenuHtml.indexOf('data-testid="batch-menu-select-temporary"');
    const idxCancel = batchMenuHtml.indexOf('data-testid="batch-menu-cancel"');
    assert.ok(idxArch > 0 && idxTrash > idxArch && idxDel > idxTrash && idxTemp > idxDel && idxCancel > idxTemp);
    assert.match(batchMenuHtml, /mbot-conv-menu-portal__item--danger/);

    // Compact bar renders nothing when inactive (0 selected), renders 1-line bar when > 0
    const emptyBar = renderToStaticMarkup(createElement(SidebarBatchSelectionBar, {
      selectedCount: 0, archiveMode: 'archive', archiveTargetCount: 0,
      onArchive: () => undefined, onTrash: () => undefined, onCancel: () => undefined,
    }));
    assert.equal(emptyBar, '');

    const activeBar = renderToStaticMarkup(createElement(SidebarBatchSelectionBar, {
      selectedCount: 3, archiveMode: 'unarchive', archiveTargetCount: 3,
      onArchive: () => undefined, onTrash: () => undefined, onCancel: () => undefined,
    }));
    assert.match(activeBar, /data-testid="sidebar-batch-selection-bar"/);
    assert.match(activeBar, /已选 3 项/);
    assert.match(activeBar, /data-testid="batch-bar-archive-btn"/);
    assert.match(activeBar, /data-testid="batch-bar-trash-btn"/);
    assert.match(activeBar, /data-testid="batch-bar-cancel-btn"/);

    // Unified confirmation dialogs
    const closedDialog = renderToStaticMarkup(createElement(BatchConversationActionDialog, {
      pending: null, onClose: () => undefined, onConfirm: () => undefined,
    }));
    assert.equal(closedDialog, '');

    const trashRunningHtml = renderToStaticMarkup(createElement(BatchConversationActionDialog, {
      pending: { kind: 'trash', targets: [c1, c2], runningConvs: [{ conversation: c1, runningCount: 2 }] },
      onClose: () => undefined,
      onConfirm: () => undefined,
    }));
    assert.match(trashRunningHtml, /data-testid="batch-action-dialog"/);
    assert.ok(trashRunningHtml.includes(i18n.t('sidebar:multiSelect.trashRunningDesc', { total: 2, running: 1 })));

    const permDeleteHtml = renderToStaticMarkup(createElement(BatchConversationActionDialog, {
      pending: { kind: 'permanent-delete', targets: [c1, c2], runningConvs: [{ conversation: c1, runningCount: 1 }] },
      onClose: () => undefined,
      onConfirm: () => undefined,
    }));
    assert.match(permDeleteHtml, /data-testid="batch-action-dialog"/);
    assert.ok(permDeleteHtml.includes(i18n.t('sidebar:multiSelect.permanentDeleteRunningWarn', { running: 1 })));
  });

  it('enforces zh-CN/en-US i18n parity, zero blur, and strict AST line/function/CC budgets', () => {
    const zh = JSON.parse(fs.readFileSync(path.join(WEB_UI_SRC, 'i18n/locales/zh-CN/sidebar.json'), 'utf8')) as {
      rowMenu: Record<string, string>;
      multiSelect: Record<string, string>;
    };
    const en = JSON.parse(fs.readFileSync(path.join(WEB_UI_SRC, 'i18n/locales/en-US/sidebar.json'), 'utf8')) as {
      rowMenu: Record<string, string>;
      multiSelect: Record<string, string>;
    };
    assert.deepEqual(Object.keys(zh.rowMenu).sort(), Object.keys(en.rowMenu).sort());
    assert.deepEqual(Object.keys(zh.multiSelect).sort(), Object.keys(en.multiSelect).sort());

    const multiCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarMultiSelect.css'), 'utf8');
    assert.doesNotMatch(multiCss, /backdrop-filter/i);
    assert.doesNotMatch(multiCss, /-webkit-overflow-scrolling/i);

    const rowSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/ConversationRow.tsx'), 'utf8');
    const idxMeta = rowSrc.indexOf('event.metaKey || event.ctrlKey');
    const idxMulti = rowSrc.indexOf('props.multiSelect?.handleRowClick');
    assert.ok(idxMeta > 0 && idxMulti > idxMeta, 'Meta/Ctrl+Click must precede multiSelect interception');

    const caps: ReadonlyArray<readonly [string, number]> = [
      ['features/sidebar/SidebarPane.tsx', 495],
      ['features/sidebar/ConversationRow.tsx', 490],
      ['features/sidebar/ProjectGroupSection.tsx', 485],
      ['features/sidebar/ConversationRowMenu.tsx', 500],
      ['features/sidebar/sidebarMultiSelectModel.ts', 500],
      ['features/sidebar/useSidebarMultiSelect.ts', 500],
      ['features/sidebar/ConversationBatchMenu.tsx', 300],
      ['features/sidebar/SidebarBatchSelectionBar.tsx', 300],
      ['features/sidebar/BatchConversationActionDialog.tsx', 300],
      ['features/sidebar/SidebarPaneChrome.tsx', 300],
      ['features/sidebar/ConversationRowStatus.tsx', 300],
    ];
    const calcCc = (fnNode: ts.Node): number => {
      let cc = 1;
      const walk = (n: ts.Node): void => {
        if (
          ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
          ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
          ts.isCatchClause(n) || ts.isCaseClause(n)
        ) {
          cc += 1;
        } else if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        ) {
          cc += 1;
        }
        ts.forEachChild(n, walk);
      };
      ts.forEachChild(fnNode, walk);
      return cc;
    };

    const newFiles = new Set([
      'features/sidebar/sidebarMultiSelectModel.ts',
      'features/sidebar/useSidebarMultiSelect.ts',
      'features/sidebar/ConversationBatchMenu.tsx',
      'features/sidebar/SidebarBatchSelectionBar.tsx',
      'features/sidebar/BatchConversationActionDialog.tsx',
      'features/sidebar/SidebarPaneChrome.tsx',
      'features/sidebar/ConversationRowStatus.tsx',
    ]);

    for (const [rel, maxLines] of caps) {
      const abs = path.join(WEB_UI_SRC, rel);
      const src = fs.readFileSync(abs, 'utf8');
      const lines = src.split('\n').length;
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines})`);
      const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeded 50L (${end - start + 1})`);
          if (newFiles.has(rel)) {
            const cc = calcCc(node);
            assert.ok(cc <= 10, `${rel}:${start + 1} function exceeded CC 10 (${cc})`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  });
});
