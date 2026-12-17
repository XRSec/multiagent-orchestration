/**
 * Purpose: Unit tests, source wiring checks, and AST/CSS budget checks for Track T179 Lane C (Routines category filter, memory badge & batch toggle).
 * Context: Validates routineFormatters memory classifiers/filters/batch helpers and wiring across RoutinesView, RoutineTable, RoutineCard, and routineFormExtras.css.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t179-routines-memory-filter-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript devDependency, ../src/features/routines/routineFormatters.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import {
  MEMORY_ROUTINE_ID_PREFIXES,
  countRoutinesByCategory,
  filterRoutinesByCategory,
  getMemoryRoutineBadgeMeta,
  getMemoryRoutineKind,
  isMemoryCurationRoutine,
  resolveMemoryBatchToggleAction,
  type RoutineCategoryFilter,
} from '../src/features/routines/routineFormatters.ts';
import type { RoutineRecord } from '../src/types/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');

function makeRoutine(id: string, overrides: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    id,
    name: `任务-${id}`,
    partnerId: 'coder',
    harness: 'agy',
    conversationId: 'conv-1',
    threadId: null,
    prompt: '执行任务',
    scheduleKind: 'cron',
    cronExpr: '30 3 * * *',
    enabled: true,
    persistentSession: false,
    silentWhenIdle: true,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function isFunctionLikeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  );
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFunctionLikeNode(child)) return;
    if (
      ts.isIfStatement(child) ||
      ts.isConditionalExpression(child) ||
      ts.isForStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child) ||
      ts.isCaseClause(child) ||
      ts.isCatchClause(child)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(child) &&
      (child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T179 Routines memory curation filter, badge & batch toggle UI', () => {
  it('classifies memory curation routines by frozen id prefixes accurately', () => {
    assert.deepEqual([...MEMORY_ROUTINE_ID_PREFIXES], ['rtn_mem_group_', 'rtn_mem_partner_']);

    assert.equal(isMemoryCurationRoutine({ id: 'rtn_mem_group_conv-1' }), true);
    assert.equal(getMemoryRoutineKind({ id: 'rtn_mem_group_conv-1' }), 'group');

    assert.equal(isMemoryCurationRoutine({ id: 'rtn_mem_partner_coder' }), true);
    assert.equal(getMemoryRoutineKind({ id: 'rtn_mem_partner_coder' }), 'partner');

    for (const nonMemId of ['rt-1', 'rtn_custom_1', 'rtn_mem_other_1', 'group_rtn_mem_group_1', '']) {
      assert.equal(isMemoryCurationRoutine({ id: nonMemId }), false, `expected false for ${nonMemId}`);
      assert.equal(getMemoryRoutineKind({ id: nonMemId }), null, `expected null for ${nonMemId}`);
    }
  });

  it('filters and counts routines across all, business, and memory categories', () => {
    const bizA = makeRoutine('rt-daily-standup');
    const memGroup = makeRoutine('rtn_mem_group_conv-alpha');
    const bizB = makeRoutine('rt-ci-check', { enabled: false });
    const memPartnerA = makeRoutine('rtn_mem_partner_coder');
    const memPartnerB = makeRoutine('rtn_mem_partner_reviewer', { enabled: false });
    const list = [bizA, memGroup, bizB, memPartnerA, memPartnerB];

    const categories: RoutineCategoryFilter[] = ['all', 'business', 'memory'];
    assert.deepEqual(
      categories.map((cat) => filterRoutinesByCategory(list, cat).map((r) => r.id)),
      [
        ['rt-daily-standup', 'rtn_mem_group_conv-alpha', 'rt-ci-check', 'rtn_mem_partner_coder', 'rtn_mem_partner_reviewer'],
        ['rt-daily-standup', 'rt-ci-check'],
        ['rtn_mem_group_conv-alpha', 'rtn_mem_partner_coder', 'rtn_mem_partner_reviewer'],
      ],
    );
    assert.deepEqual(countRoutinesByCategory(list), { all: 5, business: 2, memory: 3 });
    assert.deepEqual(countRoutinesByCategory([]), { all: 0, business: 0, memory: 0 });
    assert.deepEqual(filterRoutinesByCategory([], 'memory'), []);

    const allCopy = filterRoutinesByCategory(list, 'all');
    assert.notEqual(allCopy, list);
  });

  it('returns subtle badge metadata with scopeLabel for memory routines only', () => {
    assert.deepEqual(getMemoryRoutineBadgeMeta({ id: 'rtn_mem_group_c1' }), {
      label: '记忆整理',
      scopeLabel: '群聊记忆',
    });
    assert.deepEqual(getMemoryRoutineBadgeMeta({ id: 'rtn_mem_partner_p1' }), {
      label: '记忆整理',
      scopeLabel: '伙伴记忆',
    });
    assert.equal(getMemoryRoutineBadgeMeta({ id: 'rt-1' }), null);
  });

  it('resolves batch toggle action for empty, partially enabled, and all-paused memory routines', () => {
    assert.equal(resolveMemoryBatchToggleAction([]), null);

    const g1 = makeRoutine('rtn_mem_group_c1', { enabled: true });
    const p1 = makeRoutine('rtn_mem_partner_p1', { enabled: false });
    const p2 = makeRoutine('rtn_mem_partner_p2', { enabled: true });

    assert.deepEqual(resolveMemoryBatchToggleAction([g1, p1, p2]), {
      nextEnabled: false,
      targetIds: ['rtn_mem_group_c1', 'rtn_mem_partner_p2'],
      label: '一键暂停全部记忆任务',
    });

    const gPaused = makeRoutine('rtn_mem_group_c1', { enabled: false });
    const pPaused = makeRoutine('rtn_mem_partner_p1', { enabled: false });
    assert.deepEqual(resolveMemoryBatchToggleAction([gPaused, pPaused]), {
      nextEnabled: true,
      targetIds: ['rtn_mem_group_c1', 'rtn_mem_partner_p1'],
      label: '一键启用全部记忆任务',
    });
  });

  it('verifies RoutinesView, RoutineTable, RoutineCard, routineFormExtras.css wiring and strict budgets', () => {
    const viewSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/routines/RoutinesView.tsx'), 'utf8');
    assert.match(viewSrc, /useState<RoutineCategoryFilter>\('all'\)/);
    assert.match(viewSrc, /filterRoutinesByCategory/);
    assert.match(viewSrc, /countRoutinesByCategory/);
    assert.match(viewSrc, /resolveMemoryBatchToggleAction/);
    assert.match(viewSrc, /routines\.categories\.all/);
    assert.equal(i18n.t('routines:routines.categories.all'), '全部');
    assert.match(viewSrc, /routines\.categories\.business/);
    assert.equal(i18n.t('routines:routines.categories.business'), '业务任务');
    assert.match(viewSrc, /routines\.categories\.memory/);
    assert.equal(i18n.t('routines:routines.categories.memory'), '记忆整理');
    assert.match(viewSrc, /categoryFilter === 'memory'/);
    assert.match(viewSrc, /batchToggling/);
    assert.match(viewSrc, /mbot-routines-batch-toggle/);

    for (const rel of ['src/features/routines/RoutineTable.tsx', 'src/features/routines/RoutineCard.tsx']) {
      const src = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
      assert.match(src, /isMemoryCurationRoutine/, `${rel} must use isMemoryCurationRoutine`);
      assert.match(src, /getMemoryRoutineBadgeMeta/, `${rel} must use getMemoryRoutineBadgeMeta`);
      assert.match(src, /rtn-memory-badge/, `${rel} must render .rtn-memory-badge`);
      assert.match(src, /title=\{memoryBadge\.scopeLabel\}/, `${rel} must expose scopeLabel tooltip`);
    }

    const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/routines/routineFormExtras.css'), 'utf8');
    assert.match(cssSrc, /\.rtn-memory-badge/);
    assert.match(cssSrc, /\.mbot-routines-cat-tab/);
    assert.match(cssSrc, /\.mbot-routines-batch-toggle/);
    assert.equal(/backdrop-filter/i.test(cssSrc), false);

    const ownedBudgets: Array<{ rel: string; maxLines: number }> = [
      { rel: 'src/features/routines/routineFormatters.ts', maxLines: 450 },
      { rel: 'src/features/routines/RoutinesView.tsx', maxLines: 400 },
      { rel: 'src/features/routines/RoutineTable.tsx', maxLines: 320 },
      { rel: 'src/features/routines/RoutineCard.tsx', maxLines: 220 },
      { rel: 'src/features/routines/routineFormExtras.css', maxLines: 200 },
    ];

    for (const item of ownedBudgets) {
      const abs = path.join(WEB_UI_ROOT, item.rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lineCount = content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lineCount <= item.maxLines, `${item.rel} (${lineCount}L) exceeds ${item.maxLines}L`);
      assert.equal(/\/Users\/[A-Za-z0-9_.-]+\//.test(content), false, `${item.rel} contains D7 path`);
      if (item.rel.endsWith('.css')) continue;

      const sf = ts.createSourceFile(
        abs,
        content,
        ts.ScriptTarget.Latest,
        true,
        item.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `${item.rel} must not use enum`);
        assert.equal(ts.isParameterPropertyDeclaration(node, node.parent), false, `${item.rel} must not use parameter properties`);
        if (isFunctionLikeNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          const cc = computeCyclomaticComplexity(node);
          assert.ok(fnLines <= 50, `${item.rel}:${start + 1} function has ${fnLines}L (> 50L)`);
          assert.ok(cc <= 10, `${item.rel}:${start + 1} function has CC=${cc} (> 10)`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
