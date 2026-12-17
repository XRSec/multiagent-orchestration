/**
 * Purpose: Unit and CLI integration tests for scripts/audit-i18n.mjs, scripts/i18n-ratchet.json, docs/i18n-glossary.md, and root scripts.
 * Context: Track T184 i18n tooling guard ensuring bilingual parity, placeholder/brand invariants, and hardcoded-CJK ratchet behavior.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t184-audit-i18n.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../../../scripts/audit-i18n.mjs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- untyped ESM CLI script without .d.ts
import { extractPlaceholders, flattenTranslationKeys, formatI18nAuditReport, parseI18nAuditArgs, runI18nAudit, stripCommentsForCjkScan } from '../../../scripts/audit-i18n.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const AUDIT_SCRIPT = path.join(REPO_ROOT, 'scripts/audit-i18n.mjs');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function seedCleanFixture(root: string): void {
  writeFiles(root, {
    'scripts/i18n-ratchet.json': JSON.stringify({
      localesDir: 'packages/web-ui/src/i18n/locales',
      baseLocale: 'zh-CN',
      targetLocales: ['en-US'],
      lockedPaths: ['packages/web-ui/src/i18n', 'packages/web-ui/src/main.tsx', 'packages/desktop/src-tauri/src/lib.rs'],
      excludePaths: ['packages/web-ui/src/i18n/locales/zh-CN', 'packages/web-ui/src/i18n/locales/en-US'],
      brandTerms: ['MBot', 'Antigravity', 'Claude Code', 'Pro Trial', 'MCP'],
      strictScanRoots: ['packages/web-ui/src', 'packages/daemon-server/src', 'packages/desktop/src-tauri/src'],
    }, null, 2),
    'packages/web-ui/src/i18n/locales/zh-CN/common.json': JSON.stringify({
      app: {
        title: 'MBot 工作台 · Antigravity & Claude Code',
        quota: '当前为 Pro Trial 方案，共 {{count}} 个 MCP 服务',
      },
    }, null, 2),
    'packages/web-ui/src/i18n/locales/en-US/common.json': JSON.stringify({
      app: {
        title: 'MBot Workbench · Antigravity & Claude Code',
        quota: 'Pro Trial plan with {{count, number}} MCP servers',
      },
    }, null, 2),
    'packages/web-ui/src/i18n/index.ts': [
      '// 初始化 i18n 配置',
      '/* 多行注释里的中文',
      '   不应该触发报警 */',
      'export const docsUrl = "https://example.com/docs"; // 文档链接',
      'export const fallbackLabel = "中文保留"; // i18n-ignore',
    ].join('\n'),
    'packages/web-ui/src/main.tsx': 'export const appName = "MBot";\n',
    'packages/desktop/src-tauri/src/lib.rs': "pub fn greet<'a>(name: &'a str) -> &'a str { // 问候函数\n  name\n}\n",
  });
}

describe('scripts/audit-i18n.mjs pure helpers', () => {
  it('parses CLI flags and rejects invalid arguments', () => {
    const parsed = parseI18nAuditArgs(['--', '--root', 'tmp-dir', '--strict', '--json']);
    assert.equal(parsed.root, path.resolve('tmp-dir'));
    assert.equal(parsed.strict, true);
    assert.equal(parsed.json, true);
    assert.equal(parsed.help, false);
    assert.equal(parseI18nAuditArgs(['-h']).help, true);
    assert.throws(() => parseI18nAuditArgs(['--root']), /Missing directory/);
    assert.throws(() => parseI18nAuditArgs(['--bogus']), /Unknown audit flag/);
    assert.throws(() => parseI18nAuditArgs(['positional']), /Unexpected positional/);
  });

  it('flattens nested translation objects and extracts formatted placeholders', () => {
    const flat = flattenTranslationKeys({ nav: { home: 'Home', nested: { count: '{{n}}' } }, arr: ['a'] });
    assert.deepEqual(flat, { 'nav.home': 'Home', 'nav.nested.count': '{{n}}', arr: ['a'] });
    assert.deepEqual(extractPlaceholders('Hello {{user}}, {{count, number}} items and {{user}}'), ['count', 'user']);
    assert.deepEqual(extractPlaceholders(null), []);
  });

  it('strips comments while preserving http(s):// strings, template expressions, and line numbers', () => {
    const src = [
      'const u1 = "https://example.com/a"; // 行尾中文',
      "const u2 = 'http://localhost:3000'; /* 块级中文 */",
      'const t = `https://a.b/${x /* 内嵌注释 */} // 模板内非注释`; // 外层注释',
      "fn<'a>(s: &'a str) { /* 多行\n注释 */ let k = \"ok\"; } // 尾部注释",
    ].join('\n');
    const stripped = stripCommentsForCjkScan(src);
    const lines = stripped.split('\n');
    assert.equal(lines.length, 5);
    assert.ok(lines[0].includes('https://example.com/a'));
    assert.equal(/[\u4e00-\u9fff]/.test(lines[0]), false);
    assert.ok(lines[1].includes('http://localhost:3000'));
    assert.equal(/[\u4e00-\u9fff]/.test(lines[1]), false);
    assert.ok(lines[2].includes('// 模板内非注释'));
    assert.equal(lines[2].includes('内嵌注释'), false);
    assert.equal(lines[2].includes('外层注释'), false);
    assert.equal(lines[3].includes('多行'), false);
    assert.equal(lines[4].includes('注释'), false);
    assert.equal(lines[4].includes('尾部注释'), false);
  });
});

describe('scripts/audit-i18n.mjs runI18nAudit checks', () => {
  it('passes cleanly on a valid bilingual fixture tree', () => {
    const root = mkTempDir('mbot-i18n-clean-');
    seedCleanFixture(root);
    const result = runI18nAudit({ root });
    assert.equal(result.ok, true);
    assert.equal(result.violations.length, 0);
    assert.equal(result.checkedLocalePairs, 1);
    assert.match(formatI18nAuditReport(result), /PASS/);
  });

  it('fails when en-US is missing a key, has extra key, or misses a namespace', () => {
    const root = mkTempDir('mbot-i18n-keys-');
    seedCleanFixture(root);
    writeFiles(root, {
      'packages/web-ui/src/i18n/locales/en-US/common.json': JSON.stringify({
        app: { title: 'MBot Workbench · Antigravity & Claude Code', extra: 'Extra' },
      }),
      'packages/web-ui/src/i18n/locales/zh-CN/extra.json': JSON.stringify({ k: '值' }),
    });
    const result = runI18nAudit({ root });
    assert.equal(result.ok, false);
    const rules = new Set(result.violations.map((v: { rule: string }) => v.rule));
    assert.ok(rules.has('I18N_MISSING_KEY'));
    assert.ok(rules.has('I18N_EXTRA_KEY'));
    assert.ok(rules.has('I18N_MISSING_NAMESPACE'));
  });

  it('fails when {{var}} placeholders mismatch between locales', () => {
    const root = mkTempDir('mbot-i18n-vars-');
    seedCleanFixture(root);
    writeFiles(root, {
      'packages/web-ui/src/i18n/locales/en-US/common.json': JSON.stringify({
        app: {
          title: 'MBot Workbench · Antigravity & Claude Code',
          quota: 'Pro Trial plan with {{total}} MCP servers',
        },
      }),
    });
    const result = runI18nAudit({ root });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v: { rule: string }) => v.rule === 'I18N_PLACEHOLDER_MISMATCH'));
  });

  it('fails on empty or whitespace-only translation strings', () => {
    const root = mkTempDir('mbot-i18n-empty-');
    seedCleanFixture(root);
    writeFiles(root, {
      'packages/web-ui/src/i18n/locales/en-US/common.json': JSON.stringify({
        app: { title: '   ', quota: 'Pro Trial {{count}} MCP' },
      }),
    });
    const result = runI18nAudit({ root });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v: { rule: string }) => v.rule === 'I18N_EMPTY_VALUE'));
  });

  it('fails when a canonical brand term is corrupted or translated in en-US', () => {
    const root = mkTempDir('mbot-i18n-brand-');
    seedCleanFixture(root);
    writeFiles(root, {
      'packages/web-ui/src/i18n/locales/en-US/common.json': JSON.stringify({
        app: {
          title: 'mbot Workbench · Antigravity & Claude Code',
          quota: 'Professional Trial plan with {{count}} MCP servers',
        },
      }),
    });
    const result = runI18nAudit({ root });
    assert.equal(result.ok, false);
    const brandViolations = result.violations.filter((v: { rule: string }) => v.rule === 'I18N_BRAND_TERM');
    assert.equal(brandViolations.length, 2);
  });

  it('fails on hardcoded CJK in locked .ts/.tsx/.rs files and honors comments, i18n-ignore, and strict mode', () => {
    const root = mkTempDir('mbot-i18n-cjk-');
    seedCleanFixture(root);
    writeFiles(root, {
      'packages/web-ui/src/main.tsx': 'export const heading = "工作台标题";\n',
      'packages/web-ui/src/i18n/bad.ts': 'export const label = "按钮";\n',
      'packages/web-ui/src/i18n/ignored.test.ts': 'export const testLabel = "测试中文";\n',
      'packages/desktop/src-tauri/src/lib.rs': 'pub fn title() -> &\'static str { "桌面标题" }\n',
      'packages/daemon-server/src/unmigrated.ts': 'export const err = "服务端中文";\n',
    });

    const lockedResult = runI18nAudit({ root, strict: false });
    assert.equal(lockedResult.ok, false);
    const lockedFiles = lockedResult.violations.map((v: { file: string }) => v.file).sort();
    assert.deepEqual(lockedFiles, [
      'packages/desktop/src-tauri/src/lib.rs',
      'packages/web-ui/src/i18n/bad.ts',
      'packages/web-ui/src/main.tsx',
    ]);

    const strictResult = runI18nAudit({ root, strict: true });
    assert.ok(strictResult.violations.some((v: { file: string }) => v.file === 'packages/daemon-server/src/unmigrated.ts'));
  });
});

describe('T184 CLI & repo artifacts', () => {
  it('returns exit 0 on clean fixture and exit 1 with --json on violations', () => {
    const root = mkTempDir('mbot-i18n-cli-');
    seedCleanFixture(root);
    const okRun = spawnSync(process.execPath, [AUDIT_SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(okRun.status, 0);
    assert.match(okRun.stdout, /PASS/);

    writeFiles(root, { 'packages/web-ui/src/main.tsx': 'const x = "硬编码中文";\n' });
    const failRun = spawnSync(process.execPath, [AUDIT_SCRIPT, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(failRun.status, 1);
    const parsed = JSON.parse(failRun.stderr);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.violations[0].file, 'packages/web-ui/src/main.tsx');
    assert.equal(parsed.violations[0].line, 1);
  });

  it('ships canonical glossary, ratchet config, and root package scripts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['audit:i18n'], 'node scripts/audit-i18n.mjs');
    assert.equal(pkg.scripts['i18n:extract'], 'npm --prefix packages/web-ui exec -- i18next-cli extract');

    const glossary = fs.readFileSync(path.join(REPO_ROOT, 'docs/i18n-glossary.md'), 'utf8');
    assert.ok(glossary.split(/\r?\n/).length <= 200);
    for (const term of ['MBot', 'Antigravity', 'AGY', 'Claude Code', 'Pro Trial', 'Blackboard', 'Smart Route', '/btw', 'Steer', 'Permission Modes']) {
      assert.ok(glossary.includes(term), `Missing glossary term: ${term}`);
    }

    const ratchet = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/i18n-ratchet.json'), 'utf8'));
    assert.equal(ratchet.baseLocale, 'zh-CN');
    assert.deepEqual(ratchet.targetLocales, ['en-US']);
    assert.deepEqual(ratchet.localesDirs, [
      'packages/web-ui/src/i18n/locales',
      'packages/daemon-server/src/i18n/locales',
      'packages/desktop/src-tauri/src/i18n/locales',
    ]);
    assert.deepEqual(ratchet.lockedPaths, ratchet.strictScanRoots);
  });

  it('audits all configured localesDirs across web-ui, daemon-server, and desktop', () => {
    const root = mkTempDir('mbot-i18n-multidir-');
    seedCleanFixture(root);
    writeFiles(root, {
      'scripts/i18n-ratchet.json': JSON.stringify({
        localesDir: 'packages/web-ui/src/i18n/locales',
        localesDirs: [
          'packages/web-ui/src/i18n/locales',
          'packages/daemon-server/src/i18n/locales',
          'packages/desktop/src-tauri/src/i18n/locales',
        ],
        baseLocale: 'zh-CN',
        targetLocales: ['en-US'],
        lockedPaths: ['packages/web-ui/src/i18n', 'packages/web-ui/src/main.tsx'],
        excludePaths: [],
        brandTerms: ['MBot'],
        strictScanRoots: ['packages/web-ui/src', 'packages/daemon-server/src', 'packages/desktop/src-tauri/src'],
      }, null, 2),
      'packages/daemon-server/src/i18n/locales/zh-CN/daemon.json': JSON.stringify({ ok: 'MBot 就绪 {{count}}' }),
      'packages/daemon-server/src/i18n/locales/en-US/daemon.json': JSON.stringify({ ok: 'MBot ready {{count}}' }),
      'packages/desktop/src-tauri/src/i18n/locales/zh-CN/desktop.json': JSON.stringify({ tray: { open: '打开 MBot' } }),
      'packages/desktop/src-tauri/src/i18n/locales/en-US/desktop.json': JSON.stringify({ tray: { open: 'Open MBot' } }),
    });
    const ok = runI18nAudit({ root });
    assert.equal(ok.ok, true);
    assert.equal(ok.checkedLocalePairs, 3);

    writeFiles(root, {
      'packages/daemon-server/src/i18n/locales/en-US/daemon.json': JSON.stringify({}),
    });
    const bad = runI18nAudit({ root });
    assert.equal(bad.ok, false);
    assert.ok(bad.violations.some((v: { rule: string; file: string }) => v.rule === 'I18N_MISSING_KEY' && v.file.includes('daemon.json')));
  });
});
