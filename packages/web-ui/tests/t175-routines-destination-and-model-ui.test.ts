/**
 * Purpose: Unit tests & AST budget checks for Track T175 Lane B (3-mode routine destination, UnifiedModelSelector, list badges).
 * Context: Verifies routineFormatters, contracts, hidden/trashed filtering, bound switch clearing, and <=500L/<=420L/<=50L/CC<=10/no-blur budgets.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t175-routines-destination-and-model-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript devDependency, ../src/features/routines/routineFormatters.ts, ../src/types/routines.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import {
  buildBoundConversationChangePatch,
  buildRoutineFormInitial,
  filterSelectableRoutineConversations,
  formatRoutineConversationOptionLabel,
  formatRoutineDestinationBadge,
  formatRoutineModelBadge,
  isSelectableRoutineConversation,
  resolveRoutineRunMode,
  resolveRoutineTargetConversationId,
  validateRoutineForm,
} from '../src/features/routines/routineFormatters.ts';
import {
  ROUTINE_RUN_MODES,
  type CatalogModelEntry,
  type ConversationRecord,
  type RegisteredPartnerRecord,
  type RoutineRecord,
  type SmartRouteRecord,
} from '../src/types/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');

function makeConversation(id: string, overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `会话-${id}`,
    replyMode: 'lead',
    cwd: `/repo/${id}`,
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'coder', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function makePartner(partnerId: string, overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId,
    description: 'partner',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-1',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    id: 'rt-1',
    name: '每日巡检',
    partnerId: 'coder',
    harness: 'agy',
    conversationId: 'conv-1',
    threadId: null,
    prompt: '检查状态',
    scheduleKind: 'cron',
    cronExpr: '0 9 * * *',
    enabled: true,
    persistentSession: false,
    silentWhenIdle: true,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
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

describe('T175 Routine 3-mode destination, model badge & UI budgets', () => {
  it('exports frozen ROUTINE_RUN_MODES and resolves legacy/explicit runMode accurately', () => {
    assert.deepEqual([...ROUTINE_RUN_MODES], ['bound', 'persistent', 'fresh']);
    assert.equal(resolveRoutineRunMode(makeRoutine({ runMode: 'fresh' })), 'fresh');
    assert.equal(resolveRoutineRunMode(makeRoutine({ runMode: 'persistent' })), 'persistent');
    assert.equal(resolveRoutineRunMode(makeRoutine({ conversationId: '', persistentSession: true })), 'persistent');
    assert.equal(resolveRoutineRunMode(makeRoutine({ conversationId: 'c1', persistentSession: false })), 'bound');
  });

  it('formats destination badges for bound, persistent, and fresh modes', () => {
    const titleMap = new Map([['conv-1', '研发主群']]);
    assert.deepEqual(
      formatRoutineDestinationBadge(makeRoutine({ runMode: 'bound', conversationId: 'conv-1' }), titleMap, '发布分支'),
      { mode: 'bound', label: '绑定: 研发主群 / #发布分支', tone: 'neutral' },
    );
    assert.deepEqual(
      formatRoutineDestinationBadge(makeRoutine({ runMode: 'persistent', cwd: '/workspace/my-repo' }), titleMap),
      { mode: 'persistent', label: '持续专属会话 · my-repo', tone: 'thinking' },
    );
    assert.deepEqual(
      formatRoutineDestinationBadge(makeRoutine({ runMode: 'fresh', cwd: null }), titleMap),
      { mode: 'fresh', label: '每次新建会话 · 默认目录', tone: 'info' },
    );
  });

  it('formats model/smart-route + effort badges cleanly', () => {
    const smartRoutes: SmartRouteRecord[] = [
      { id: 'r-flagship', name: '旗舰路由', strategy: 'auto', sources: [], updatedAt: '2026-12-15T00:00:00.000Z' },
    ];
    const modelsCatalog: CatalogModelEntry[] = [
      {
        id: 'claude-sonnet-4',
        name: 'Claude Sonnet 4',
        engine: 'claude-code',
        isOrchestrator: false,
        effortLevels: ['low', 'medium', 'high'],
        supportsUltracode: false,
        available: true,
      },
    ];

    const inheritAgy = formatRoutineModelBadge(makeRoutine({ harness: 'agy', modelOverride: null }), { smartRoutes, modelsCatalog });
    assert.equal(inheritAgy.isInherit, true);
    assert.equal(inheritAgy.label, '跟随默认 · Antigravity');

    const inheritClaude = formatRoutineModelBadge(makeRoutine({ harness: 'claude-code', modelOverride: '' }), { smartRoutes, modelsCatalog });
    assert.equal(inheritClaude.label, '跟随默认 · Claude Code');

    const routeBadge = formatRoutineModelBadge(
      makeRoutine({ harness: 'agy', modelOverride: 'route:r-flagship', effortLevel: 'high' }),
      { smartRoutes, modelsCatalog },
    );
    assert.equal(routeBadge.isSmartRoute, true);
    assert.equal(routeBadge.label, '✨ 旗舰路由 · High');

    const concreteBadge = formatRoutineModelBadge(
      makeRoutine({ harness: 'claude-code', modelOverride: 'claude-sonnet-4', effortLevel: 'medium' }),
      { smartRoutes, modelsCatalog },
    );
    assert.equal(concreteBadge.isSmartRoute, false);
    assert.equal(concreteBadge.label, 'Claude Sonnet 4 · Med');
  });

  it('resolves target conversation id prioritizing autoConversationId', () => {
    assert.equal(resolveRoutineTargetConversationId({ autoConversationId: 'auto-1', conversationId: 'bound-1' }), 'auto-1');
    assert.equal(resolveRoutineTargetConversationId({ autoConversationId: null, conversationId: 'bound-1' }), 'bound-1');
    assert.equal(resolveRoutineTargetConversationId({ autoConversationId: null, conversationId: '' }), null);
  });

  it('filters trashed/hidden conversations, distinguishes group vs dm, and validates per runMode', () => {
    const trashed = makeConversation('c-trash', { title: '已删除群', trashedAt: '2026-12-15T01:00:00.000Z' });
    const hidden = makeConversation('c-hidden', { title: '隐藏源会话', meta: { hiddenInSidebar: true } });
    const dm = makeConversation('c-dm', { title: '架构私聊', kind: 'dm', cwd: '/work/alpha' });
    const group = makeConversation('c-grp', {
      title: '前端研发群',
      kind: 'group',
      cwd: '/work/beta',
      members: [
        { conversationId: 'c-grp', partnerId: 'a', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'c-grp', partnerId: 'b', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
    });

    assert.equal(isSelectableRoutineConversation(trashed), false);
    assert.equal(isSelectableRoutineConversation(hidden), false);
    assert.equal(isSelectableRoutineConversation(dm), true);

    const allSelectable = filterSelectableRoutineConversations([trashed, hidden, dm, group]);
    assert.deepEqual(allSelectable.map((c) => c.id), ['c-dm', 'c-grp']);
    assert.equal(formatRoutineConversationOptionLabel(dm), '架构私聊 (私聊)');
    assert.equal(formatRoutineConversationOptionLabel(group), '前端研发群 (群聊 · 2人)');

    assert.deepEqual(filterSelectableRoutineConversations([trashed, hidden, dm, group], '群聊').map((c) => c.id), ['c-grp']);
    assert.deepEqual(filterSelectableRoutineConversations([trashed, hidden, dm, group], 'alpha').map((c) => c.id), ['c-dm']);

    const init = buildRoutineFormInitial(null, [makePartner('coder')], [trashed, hidden, dm, group], '/work/default');
    assert.equal(init.conversationId, 'c-dm');
    assert.equal(init.cwd, '/work/default');
    assert.equal(init.runMode, 'bound');

    assert.equal(validateRoutineForm({ ...init, name: 'Test', prompt: 'Go', runMode: 'bound', conversationId: '' }), '请选择目标会话。');
    assert.equal(validateRoutineForm({ ...init, name: 'Test', prompt: 'Go', runMode: 'fresh', conversationId: '' }), null);
    assert.equal(validateRoutineForm({ ...init, name: 'Test', prompt: 'Go', runMode: 'persistent', conversationId: '' }), null);
  });

  it('clears stale explicit modelOverride and effortLevel when switching bound conversation', () => {
    const changed = buildBoundConversationChangePatch(
      { conversationId: 'conv-a', modelOverride: 'claude-sonnet-4', effortLevel: 'high' },
      'conv-b',
    );
    assert.deepEqual(changed, {
      conversationId: 'conv-b',
      threadId: '',
      modelOverride: null,
      effortLevel: null,
    });

    const unchanged = buildBoundConversationChangePatch(
      { conversationId: 'conv-a', modelOverride: 'claude-sonnet-4', effortLevel: 'high' },
      'conv-a',
    );
    assert.deepEqual(unchanged, { conversationId: 'conv-a' });
  });

  it('verifies UnifiedModelSelector integration, unlocked edit controls, and AST/CSS budgets on all touched files', () => {
    const ownedFiles: Array<{ rel: string; maxLines: number }> = [
      { rel: 'src/types/routines.ts', maxLines: 500 },
      { rel: 'src/features/routines/routineFormatters.ts', maxLines: 500 },
      { rel: 'src/features/routines/RoutineDestinationAndModelFields.tsx', maxLines: 500 },
      { rel: 'src/features/routines/RoutineFormDialog.tsx', maxLines: 420 },
      { rel: 'src/features/routines/RoutineTable.tsx', maxLines: 500 },
      { rel: 'src/features/routines/RoutineCard.tsx', maxLines: 500 },
      { rel: 'src/features/routines/RoutinesView.tsx', maxLines: 500 },
      { rel: 'src/features/routines/routineFormExtras.css', maxLines: 500 },
    ];

    for (const item of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, item.rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lineCount = content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lineCount <= item.maxLines, `${item.rel} (${lineCount}L) exceeds ${item.maxLines}L`);
      assert.equal(/\/Users\/[A-Za-z0-9_.-]+\//.test(content), false, `${item.rel} contains D7 absolute home path`);

      if (item.rel.endsWith('.css')) {
        assert.equal(/backdrop-filter/i.test(content), false, `${item.rel} must not contain backdrop-filter`);
        continue;
      }

      const sf = ts.createSourceFile(
        abs,
        content,
        ts.ScriptTarget.Latest,
        true,
        item.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `${item.rel} must not use TypeScript enum`);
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

    const fieldsSrc = fs.readFileSync(
      path.join(WEB_UI_ROOT, 'src/features/routines/RoutineDestinationAndModelFields.tsx'),
      'utf8',
    );
    assert.match(fieldsSrc, /UnifiedModelSelector/);
    assert.match(fieldsSrc, /inheritTriggerLabel=\{t\('routines\.form\.inheritModelTrigger'\)\}/);
    assert.equal(i18n.t('routines:routines.form.inheritModelTrigger'), '跟随默认（会话/伙伴）');
    assert.match(fieldsSrc, /inheritOptionLabel=\{t\('routines\.form\.inheritModelOption'\)\}/);
    assert.equal(i18n.t('routines:routines.form.inheritModelOption'), '跟随目标会话或伙伴默认模型');
    assert.equal(/disabled=\{props\.isEditing\}/.test(fieldsSrc), false);
  });
});
