/**
 * Purpose: Unit & React SSR tests for Track T183 Lane C (hide raw @partnerId when partner display name exists in Routines UI).
 * Context: Verifies RoutineDestinationAndModelFields, RoutineTable, RoutineCard, and RoutinesView delete confirmation display names & blank-name fallbacks, plus AST/line budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t183-routines-partner-display-name.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript, node:test, node:assert/strict.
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
import type { RegisteredPartnerRecord, RoutineRecord } from '../src/types/index.ts';
import type { RoutineFormState } from '../src/features/routines/routineFormatters.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');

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
      if (url.startsWith('file://') && (url.endsWith('.tsx') || url.endsWith('.ts'))) {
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

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: 'partner',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-1',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
}

function makeRoutine(overrides: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    id: 'rt-1',
    name: '每日代码巡检',
    partnerId: 'lead-code',
    harness: 'agy',
    conversationId: 'conv-1',
    threadId: null,
    prompt: '检查代码质量',
    scheduleKind: 'cron',
    cronExpr: '0 9 * * *',
    enabled: true,
    persistentSession: false,
    silentWhenIdle: true,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

function makeFormState(partnerId: string): RoutineFormState {
  return {
    name: '测试任务',
    partnerId,
    harness: 'agy',
    modelOverride: null,
    effortLevel: null,
    runMode: 'bound',
    conversationId: 'conv-1',
    threadId: '',
    cwd: '/workspace/repo',
    prompt: '执行检查',
    scheduleKind: 'cron',
    cronExpr: '0 9 * * *',
    intervalValue: '60',
    intervalUnit: 'minutes',
    persistentSession: false,
    silentWhenIdle: true,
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

describe('T183 Routines partner display name cleanup', () => {
  it('RoutineDestinationAndModelFields renders display name without @partnerId and falls back when name is blank', async () => {
    ensureTsxHooks();
    const { RoutinePartnerAndModelRow } = await import('../src/features/routines/RoutineDestinationAndModelFields.tsx');

    const partners = [
      makePartner('lead-code', '代码专家'),
      makePartner('fallback-bot', '   '),
    ];
    const html = renderToStaticMarkup(
      createElement(RoutinePartnerAndModelRow, {
        form: makeFormState('lead-code'),
        partners,
        modelTouched: false,
        onPatch: () => undefined,
        onTouchModel: () => undefined,
      }),
    );

    const visibleText = stripHtmlTags(html);
    assert.match(html, /<option value="lead-code"[^>]*>代码专家<\/option>/);
    assert.equal(visibleText.includes('代码专家'), true);
    assert.equal(visibleText.includes('@lead-code'), false);
    assert.equal(html.includes('@lead-code'), false);

    assert.match(html, /<option value="fallback-bot">fallback-bot<\/option>/);
    assert.equal(visibleText.includes('fallback-bot'), true);
    assert.equal(html.includes('@fallback-bot'), false);
  });

  it('RoutineTable renders partner display name without @partnerId, keeps title tooltip, and falls back when blank', async () => {
    ensureTsxHooks();
    const { RoutineTable } = await import('../src/features/routines/RoutineTable.tsx');

    const namedRoutine = makeRoutine({ id: 'rt-named', partnerId: 'lead-code' });
    const blankRoutine = makeRoutine({ id: 'rt-blank', name: '空白名称兜底', partnerId: 'fallback-bot' });
    const partnerNameMap = new Map<string, string>([
      ['lead-code', '代码专家'],
      ['fallback-bot', '   '],
    ]);

    const html = renderToStaticMarkup(
      createElement(RoutineTable, {
        routines: [namedRoutine, blankRoutine],
        partnerNameMap,
        conversationTitleMap: new Map([['conv-1', '研发群']]),
        resolveThreadTitle: () => null,
        togglingId: null,
        runningId: null,
        feedbackById: {},
        onToggleEnabled: () => undefined,
        onRunNow: () => undefined,
        onOpenConversation: () => undefined,
        onEdit: () => undefined,
        onDelete: () => undefined,
      }),
    );

    const visibleText = stripHtmlTags(html);
    assert.match(html, /<span class="mbot-routine-table__partner-name" title="lead-code">代码专家<\/span>/);
    assert.equal(visibleText.includes('代码专家'), true);
    assert.equal(visibleText.includes('@lead-code'), false);
    assert.equal(html.includes('@lead-code'), false);

    assert.match(html, /<span class="mbot-routine-table__partner-name" title="fallback-bot">fallback-bot<\/span>/);
    assert.equal(visibleText.includes('fallback-bot'), true);
    assert.equal(html.includes('@fallback-bot'), false);
  });

  it('RoutineCard renders 伙伴: {partnerName} without (@partnerId) and falls back when name is blank', async () => {
    ensureTsxHooks();
    const { RoutineCard } = await import('../src/features/routines/RoutineCard.tsx');

    const namedHtml = renderToStaticMarkup(
      createElement(RoutineCard, {
        routine: makeRoutine({ partnerId: 'lead-code' }),
        partnerName: '代码专家',
        conversationTitle: '研发群',
        threadTitle: null,
        toggling: false,
        running: false,
        feedback: null,
        onToggleEnabled: () => undefined,
        onRunNow: () => undefined,
        onEdit: () => undefined,
        onDelete: () => undefined,
        onOpenConversation: () => undefined,
      }),
    );

    const namedVisible = stripHtmlTags(namedHtml);
    assert.equal(namedVisible.includes('伙伴: 代码专家'), true);
    assert.equal(namedVisible.includes('@lead-code'), false);
    assert.equal(namedHtml.includes('@lead-code'), false);
    assert.match(namedHtml, /title="lead-code"/);

    const blankHtml = renderToStaticMarkup(
      createElement(RoutineCard, {
        routine: makeRoutine({ partnerId: 'fallback-bot' }),
        partnerName: '   ',
        conversationTitle: '研发群',
        threadTitle: null,
        toggling: false,
        running: false,
        feedback: null,
        onToggleEnabled: () => undefined,
        onRunNow: () => undefined,
        onEdit: () => undefined,
        onDelete: () => undefined,
        onOpenConversation: () => undefined,
      }),
    );

    const blankVisible = stripHtmlTags(blankHtml);
    assert.equal(blankVisible.includes('伙伴: fallback-bot'), true);
    assert.equal(blankVisible.includes('@fallback-bot'), false);
    assert.equal(blankHtml.includes('@fallback-bot'), false);
  });

  it('RoutinesView delete confirmation displays resolved display name and falls back when name is blank', async () => {
    ensureTsxHooks();
    const { DeleteRoutineDialog, buildRoutinePartnerNameMap } = await import('../src/features/routines/RoutinesView.tsx');

    const partnerNameMap = buildRoutinePartnerNameMap([
      makePartner('lead-code', ' 代码专家 '),
      makePartner('fallback-bot', '   '),
    ]);
    assert.equal(partnerNameMap.get('lead-code'), '代码专家');
    assert.equal(partnerNameMap.get('fallback-bot'), 'fallback-bot');

    const namedHtml = renderToStaticMarkup(
      createElement(DeleteRoutineDialog, {
        deletingRoutine: makeRoutine({ partnerId: 'lead-code' }),
        deletingBusy: false,
        partnerName: partnerNameMap.get('lead-code'),
        destinationLabel: '绑定: 研发群',
        onClose: () => undefined,
        onConfirm: () => undefined,
      }),
    );

    const namedVisible = stripHtmlTags(namedHtml);
    assert.equal(namedVisible.includes('目标伙伴：代码专家'), true);
    assert.equal(namedVisible.includes('@lead-code'), false);
    assert.equal(namedVisible.includes('目标伙伴：lead-code'), false);

    const blankHtml = renderToStaticMarkup(
      createElement(DeleteRoutineDialog, {
        deletingRoutine: makeRoutine({ partnerId: 'fallback-bot' }),
        deletingBusy: false,
        partnerName: partnerNameMap.get('fallback-bot'),
        destinationLabel: '绑定: 研发群',
        onClose: () => undefined,
        onConfirm: () => undefined,
      }),
    );

    const blankVisible = stripHtmlTags(blankHtml);
    assert.equal(blankVisible.includes('目标伙伴：fallback-bot'), true);
    assert.equal(blankVisible.includes('@fallback-bot'), false);

    const viewSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/routines/RoutinesView.tsx'), 'utf8');
    assert.match(viewSrc, /buildRoutinePartnerNameMap/);
    assert.match(viewSrc, /partnerName=\{deletePartnerName\}/);
  });

  it('enforces <=500L file budget, <=50L functions, CC<=10, erasableSyntaxOnly, and zero D7 paths on all 4 touched files', () => {
    const touchedFiles = [
      'src/features/routines/RoutineDestinationAndModelFields.tsx',
      'src/features/routines/RoutineTable.tsx',
      'src/features/routines/RoutineCard.tsx',
      'src/features/routines/RoutinesView.tsx',
    ];

    for (const rel of touchedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lineCount = content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lineCount <= 500, `${rel} (${lineCount}L) exceeds 500L budget`);
      assert.equal(/\/Users\/[A-Za-z0-9_.-]+\//.test(content), false, `${rel} contains D7 absolute home path`);

      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `${rel} must not use TypeScript enum`);
        assert.equal(ts.isParameterPropertyDeclaration(node, node.parent), false, `${rel} must not use parameter properties`);
        if (isFunctionLikeNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          const cc = computeCyclomaticComplexity(node);
          assert.ok(fnLines <= 50, `${rel}:${start + 1} function has ${fnLines}L (> 50L)`);
          assert.ok(cc <= 10, `${rel}:${start + 1} function has CC=${cc} (> 10)`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
