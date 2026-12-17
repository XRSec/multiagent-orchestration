/**
 * Purpose: Static AST guard preventing React Rules-of-Hooks violations (hooks after early return or inside conditionals) across web-ui/src.
 * Context: Prevents runtime 'Rendered fewer hooks than expected' crashes such as RunningControlBar calling useDaemonStore after early return.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/rules-of-hooks-guard.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type tsType from 'typescript';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
const ts = req('typescript') as typeof tsType;
const HOOK_RE = /^use[A-Z0-9_]/;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function getHookName(node: tsType.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (ts.isIdentifier(expr) && HOOK_RE.test(expr.text)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name) && HOOK_RE.test(expr.name.text)) return expr.getText();
  return null;
}

function stmtContainsReturn(stmt: tsType.Statement): boolean {
  let found = false;
  const walk = (n: tsType.Node): void => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) { found = true; return; }
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  return found;
}

function collectHooks(node: tsType.Node, out: Array<{ hook: string; pos: number; conditional: boolean }>, inCond: boolean): void {
  if (ts.isFunctionLike(node)) return;
  const hook = getHookName(node);
  if (hook) out.push({ hook, pos: node.getStart(), conditional: inCond });
  const nextCond = inCond || ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isSwitchStatement(node)
    || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isTryStatement(node)
    || (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken));
  ts.forEachChild(node, (child) => {
    const isUncondBranch = !inCond && ((ts.isIfStatement(node) && child === node.expression)
      || (ts.isConditionalExpression(node) && child === node.condition)
      || (ts.isBinaryExpression(node) && child === node.left));
    collectHooks(child, out, isUncondBranch ? false : nextCond);
  });
}

describe('React Rules-of-Hooks static AST guard', () => {
  it('forbids calling React hooks after early return or conditionally across all web-ui/src files', () => {
    const srcRoot = path.join(WEB_UI_ROOT, 'src');
    const violations: string[] = [];
    for (const abs of listSourceFiles(srcRoot)) {
      const sf = ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true, abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: tsType.Node): void => {
        if ((ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.body && ts.isBlock(node.body)) {
          let sawReturn = false;
          for (const stmt of node.body.statements) {
            const hooks: Array<{ hook: string; pos: number; conditional: boolean }> = [];
            collectHooks(stmt, hooks, false);
            for (const h of hooks) {
              if (sawReturn || h.conditional) {
                const line = sf.getLineAndCharacterOfPosition(h.pos).line + 1;
                violations.push(`${path.relative(WEB_UI_ROOT, abs)}:${line} ${h.hook} (${sawReturn ? 'after-return' : 'conditional'})`);
              }
            }
            if (!sawReturn && stmtContainsReturn(stmt)) sawReturn = true;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    assert.deepEqual(violations, []);
  });
});
