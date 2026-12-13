/**
 * Purpose: Verification tests for T116 hygiene splits (SettingsEnvSwitcher, RemoteServersPanel, trajectory) and scripts/audit-arch.mjs.
 * Context: Ensures zero regression in trajectory re-exports, <=50L/CC<=10/D7 budgets, and deterministic audit-arch CLI pass/fail behavior.
 * Exports/Usage: Executed via `node --test tests/t116-hygiene-and-audit.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript devDependency (for AST budget checks in test), and ../../../scripts/audit-arch.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as typesIndex from '../src/types/index.ts';
import * as trajectoryBarrel from '../src/types/trajectory.ts';
import * as trajectoryNormalizers from '../src/types/trajectoryNormalizers.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');
const AUDIT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'audit-arch.mjs');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't116-audit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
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

function writeCleanFixtureRepo(root: string): void {
  fs.mkdirSync(path.join(root, 'packages/agent-bridge/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/daemon-server/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/web-ui/src/styles'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bundled-partners/auditor'), { recursive: true });
  fs.mkdirSync(path.join(root, '.mbot/partners/helper'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'packages/web-ui/src/App.tsx'),
    "import { x } from './features/home/model.ts';\nexport const App = () => x;\n",
    'utf8',
  );
  fs.writeFileSync(path.join(root, 'packages/web-ui/src/styles/app.css'), '.app { color: var(--fg); }\n', 'utf8');
  fs.writeFileSync(path.join(root, 'bundled-partners/auditor/SOUL.md'), '# Auditor\nStrict en-US rules.\n', 'utf8');
  fs.writeFileSync(path.join(root, '.mbot/partners/helper/SOUL.md'), '# Helper\nPure English instructions.\n', 'utf8');
  fs.writeFileSync(path.join(root, 'scripts/ok.mjs'), 'export const ok = true;\n', 'utf8');
}

describe('T116 trajectory split, settings budgets, and scripts/audit-arch.mjs', () => {
  it('preserves identical re-exports and runtime behavior across trajectory.ts, trajectoryNormalizers.ts, and types/index.ts', () => {
    for (const fnName of [
      'extractHistoricalTrajectory',
      'normalizeHistoricalToolCall',
      'resolveBrokerHealth',
      'resolveConversationLaunchInfo',
    ] as const) {
      assert.equal(trajectoryBarrel[fnName], trajectoryNormalizers[fnName], `trajectory.ts must re-export ${fnName}`);
      assert.equal(typesIndex[fnName], trajectoryNormalizers[fnName], `types/index.ts must re-export ${fnName}`);
    }

    const hist = trajectoryBarrel.extractHistoricalTrajectory({
      rowId: 1,
      id: 'm1',
      streamSeq: 1,
      conversationId: 'c1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead',
      content: 'done',
      mentions: [],
      createdAt: '2026-12-12T00:00:00.000Z',
      meta: {
        trajectory: {
          thinking: 'checking',
          durationMs: 250,
          toolCalls: [{ id: 'tc1', name: 'read_file', arguments: '{"Path":"a.ts"}', status: 'pending' }],
        },
      },
    });
    assert.ok(hist);
    assert.equal(hist.durationMs, 250);
    assert.equal(hist.toolCalls[0]?.status, 'completed');
    assert.deepEqual(hist.toolCalls[0]?.arguments, { Path: 'a.ts' });

    const health = trajectoryBarrel.resolveBrokerHealth(null);
    assert.equal(health.status, 'offline');
    assert.equal(health.healthy, false);
  });

  it('enforces file budgets, <=50L functions, CC<=10, erasableSyntaxOnly, and D7 on all T116 owned files', () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.equal(pkgJson.scripts?.['audit:arch'], 'node scripts/audit-arch.mjs');

    const auditSrc = fs.readFileSync(AUDIT_SCRIPT, 'utf8');
    assert.equal(/from\s+['"](?!node:)/.test(auditSrc), false, 'audit-arch.mjs must be zero-dependency (node:* only)');

    const d7Mac = ['', 'Users', ''].join('/');
    const targets = [
      { rel: 'packages/web-ui/src/features/settings/SettingsEnvSwitcher.tsx', maxLines: 450 },
      { rel: 'packages/web-ui/src/features/settings/remote/RemoteServersPanel.tsx', maxLines: 450 },
      { rel: 'packages/web-ui/src/features/settings/remote/RemoteServersRows.tsx', maxLines: 450 },
      { rel: 'packages/web-ui/src/types/trajectory.ts', maxLines: 350 },
      { rel: 'packages/web-ui/src/types/trajectoryNormalizers.ts', maxLines: 350 },
      { rel: 'scripts/audit-arch.mjs', maxLines: 350 },
    ];

    for (const { rel, maxLines } of targets) {
      const abs = path.join(REPO_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.equal(content.includes(d7Mac), false, `D7 violation in ${rel}`);
      const lines = countLines(content);
      assert.ok(lines <= maxLines, `${rel} exceeds ${maxLines}L (${lines})`);

      const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : rel.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, kind);
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden parameter property in ${rel}`);
        }
        if (isFunctionLikeNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeds 50L (${end - start + 1})`);
          const cc = computeCyclomaticComplexity(node);
          assert.ok(cc <= 10, `${rel}:${start + 1} function exceeds CC 10 (${cc})`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });

  it('passes audit-arch CLI on clean temp fixture and detects >500L, D7, D11, and banned CSS violations', () => {
    const fixtureRoot = createTempDir();
    writeCleanFixtureRepo(fixtureRoot);

    const passOut = execFileSync(process.execPath, [AUDIT_SCRIPT, '--root', fixtureRoot, '--json'], {
      encoding: 'utf8',
    });
    const passJson = JSON.parse(passOut) as { ok: boolean; scannedFiles: number; violations: unknown[] };
    assert.equal(passJson.ok, true);
    assert.equal(passJson.violations.length, 0);
    assert.equal(passJson.scannedFiles, 5);

    // Inject >500L, D7 (Mac/Linux/Win), D11 CJK in SOUL.md, and banned CSS rules
    const tooLong = Array.from({ length: 502 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(fixtureRoot, 'packages/agent-bridge/src/tooLong.ts'), tooLong, 'utf8');

    const macSample = ['', 'Users', 'alice', 'repo'].join('/');
    const linuxSample = ['', 'home', 'bob', 'repo'].join('/');
    const winSample = ['C:', 'Users', 'carol'].join('\\');
    fs.writeFileSync(
      path.join(fixtureRoot, 'scripts/d7.mjs'),
      `const a = "${macSample}";\nconst b = "${linuxSample}";\nconst c = "${winSample}";\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(fixtureRoot, 'bundled-partners/auditor/SOUL.md'),
      '# Auditor\n禁止中文出现在内置 SOUL\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(fixtureRoot, 'packages/web-ui/src/styles/app.css'),
      '.glass { backdrop-filter: blur(8px); -webkit-overflow-scrolling: touch; }\n',
      'utf8',
    );

    let failedStatus = 0;
    let failedStderr = '';
    try {
      execFileSync(process.execPath, [AUDIT_SCRIPT, '--root', fixtureRoot], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      failedStatus = e.status ?? 0;
      failedStderr = String(e.stderr ?? '');
    }
    assert.equal(failedStatus, 1);
    assert.match(failedStderr, /packages\/agent-bridge\/src\/tooLong\.ts:501 \[MAX_LINES\]/);
    assert.match(failedStderr, /scripts\/d7\.mjs:1 \[D7\]/);
    assert.match(failedStderr, /scripts\/d7\.mjs:2 \[D7\]/);
    assert.match(failedStderr, /scripts\/d7\.mjs:3 \[D7\]/);
    assert.match(failedStderr, /bundled-partners\/auditor\/SOUL\.md:2 \[D11\]/);
    assert.match(failedStderr, /packages\/web-ui\/src\/styles\/app\.css:1 \[CSS_NO_BLUR\]/);
    assert.match(failedStderr, /packages\/web-ui\/src\/styles\/app\.css:1 \[CSS_NO_OVERFLOW_SCROLLING\]/);
  });
});
