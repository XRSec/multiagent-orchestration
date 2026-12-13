#!/usr/bin/env node
/**
 * Purpose: Zero-dependency architecture & hygiene guard for MBot source, CSS, and internal partner SOUL files.
 * Context: Enforces <=500L non-test files, D7 zero absolute home paths, D11 pure en-US SOUL.md, and banned CSS rules.
 * Exports/Usage: Exports parseAuditArgs, runArchAudit, formatAuditReport; CLI via `npm run audit:arch [-- --files ...]`.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const MAX_NON_TEST_LINES = 500;
const CODE_EXTS = new Set(['.ts', '.tsx', '.mjs']);
const CODE_SCAN_ROOTS = [
  'packages/agent-bridge/src',
  'packages/daemon-server/src',
  'packages/web-ui/src',
  'scripts',
];
const PARTNER_SOUL_ROOTS = ['bundled-partners', 'packages/daemon-server/bundled-partners', '.mbot/partners'];
const MAC_HOME_PREFIX = ['', 'Users', ''].join('/');
const LINUX_HOME_RE = new RegExp(`(?:^|[\\s"'\`=(])${['', 'home', ''].join('/')}[A-Za-z0-9._-]+`);
const WIN_HOME_RE = new RegExp(`${['C:', 'Users', ''].join('\\\\')}[A-Za-z0-9._-]+`, 'i');
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const BLUR_CSS_RE = /backdrop-filter\s*:\s*blur\(/i;
const OVERFLOW_SCROLLING_CSS_RE = /-webkit-overflow-scrolling/i;
const PARTNER_SOUL_REL_RE = /(?:^|\/)(?:bundled-partners|\.mbot\/partners)\/[^/]+\/SOUL\.md$/;
const TEST_FILE_RE = /(?:^|\/)(?:tests|__tests__)\/|\.(?:test|spec)\.(?:ts|tsx|mjs)$/;

const USAGE_TEXT = [
  'Usage: node scripts/audit-arch.mjs [--files <path...>] [--root <dir>] [--json] [-h|--help]',
  '  --files <path...>  Audit only the specified files or directories',
  '  --root <dir>       Override repository root for default scan and relative paths',
  '  --json             Print machine-readable JSON report',
].join('\n');

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function relPath(root, absPath) {
  return toPosix(path.relative(root, absPath)) || toPosix(path.basename(absPath));
}

function countLines(content) {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

function readRootFlag(argv, index) {
  const next = argv[index + 1];
  if (!next || next.startsWith('--')) throw new Error('Missing directory after --root');
  return path.resolve(next);
}

export function parseAuditArgs(argv = []) {
  const opts = { files: [], root: DEFAULT_REPO_ROOT, json: false, help: false };
  let readingFiles = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--json') { opts.json = true; readingFiles = false; }
    else if (arg === '--help' || arg === '-h') { opts.help = true; readingFiles = false; }
    else if (arg === '--root') { opts.root = readRootFlag(argv, i); i += 1; readingFiles = false; }
    else if (arg === '--files') { readingFiles = true; }
    else if (arg.startsWith('--')) throw new Error(`Unknown audit flag: ${arg}`);
    else if (readingFiles) opts.files.push(arg);
    else throw new Error(`Unexpected positional argument: ${arg}`);
  }
  return opts;
}

function walkDir(dirPath, predicate, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkDir(abs, predicate, out);
    else if (entry.isFile() && predicate(abs)) out.push(abs);
  }
  return out;
}

function collectDefaultTargets(root) {
  const codeFiles = [];
  for (const rel of CODE_SCAN_ROOTS) {
    walkDir(path.join(root, rel), (abs) => CODE_EXTS.has(path.extname(abs)), codeFiles);
  }
  const cssFiles = walkDir(path.join(root, 'packages/web-ui/src'), (abs) => abs.endsWith('.css'));
  const soulFiles = [];
  for (const rel of PARTNER_SOUL_ROOTS) {
    const base = path.join(root, rel);
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const soul = path.join(base, entry.name, 'SOUL.md');
      if (fs.existsSync(soul)) soulFiles.push(soul);
    }
  }
  return {
    codeFiles: [...new Set(codeFiles)].sort(),
    cssFiles: [...new Set(cssFiles)].sort(),
    soulFiles: [...new Set(soulFiles)].sort(),
  };
}

function classifyFileTarget(abs, root, buckets) {
  const rel = relPath(root, abs);
  if (CODE_EXTS.has(path.extname(abs))) buckets.codeFiles.add(abs);
  else if (abs.endsWith('.css')) buckets.cssFiles.add(abs);
  if (PARTNER_SOUL_REL_RE.test(rel)) buckets.soulFiles.add(abs);
}

function collectExplicitTargets(root, inputs) {
  const buckets = { codeFiles: new Set(), cssFiles: new Set(), soulFiles: new Set() };
  for (const rawInput of inputs) {
    const abs = path.resolve(root, rawInput);
    if (!fs.existsSync(abs)) {
      throw new Error(`Target path not found: ${rawInput}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      classifyFileTarget(abs, root, buckets);
      continue;
    }
    if (stat.isDirectory()) {
      for (const walked of walkDir(abs, () => true)) classifyFileTarget(walked, root, buckets);
    }
  }
  return {
    codeFiles: [...buckets.codeFiles].sort(),
    cssFiles: [...buckets.cssFiles].sort(),
    soulFiles: [...buckets.soulFiles].sort(),
  };
}

function checkD7Lines(lines, rel, violations) {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.includes(MAC_HOME_PREFIX) || LINUX_HOME_RE.test(line) || WIN_HOME_RE.test(line)) {
      violations.push({ rule: 'D7', file: rel, line: idx + 1, message: 'Hardcoded absolute home path' });
    }
  }
}

function auditCodeFile(abs, root, violations) {
  const rel = relPath(root, abs);
  const content = fs.readFileSync(abs, 'utf8');
  const lines = content.split(/\r?\n/);
  checkD7Lines(lines, rel, violations);
  if (TEST_FILE_RE.test(rel)) return;
  const lineCount = countLines(content);
  if (lineCount > MAX_NON_TEST_LINES) {
    violations.push({
      rule: 'MAX_LINES',
      file: rel,
      line: MAX_NON_TEST_LINES + 1,
      message: `Non-test file exceeds ${MAX_NON_TEST_LINES} lines (${lineCount})`,
    });
  }
}

function auditCssFile(abs, root, violations) {
  const rel = relPath(root, abs);
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  checkD7Lines(lines, rel, violations);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (BLUR_CSS_RE.test(line)) {
      violations.push({ rule: 'CSS_NO_BLUR', file: rel, line: idx + 1, message: 'Forbidden backdrop-filter: blur()' });
    }
    if (OVERFLOW_SCROLLING_CSS_RE.test(line)) {
      violations.push({
        rule: 'CSS_NO_OVERFLOW_SCROLLING',
        file: rel,
        line: idx + 1,
        message: 'Forbidden -webkit-overflow-scrolling',
      });
    }
  }
}

function auditSoulFile(abs, root, violations) {
  const rel = relPath(root, abs);
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (CJK_RE.test(lines[idx])) {
      violations.push({ rule: 'D11', file: rel, line: idx + 1, message: 'CJK character in internal SOUL.md' });
    }
  }
}

export function runArchAudit({ root = DEFAULT_REPO_ROOT, files = [] } = {}) {
  const absRoot = path.resolve(root);
  const targets = files.length > 0 ? collectExplicitTargets(absRoot, files) : collectDefaultTargets(absRoot);
  const violations = [];
  for (const file of targets.codeFiles) auditCodeFile(file, absRoot, violations);
  for (const file of targets.cssFiles) auditCssFile(file, absRoot, violations);
  for (const file of targets.soulFiles) auditSoulFile(file, absRoot, violations);
  const scannedFiles = new Set([...targets.codeFiles, ...targets.cssFiles, ...targets.soulFiles]).size;
  return { ok: violations.length === 0, root: toPosix(absRoot), scannedFiles, violations };
}

export function formatAuditReport(result, asJson = false) {
  if (asJson) return JSON.stringify(result, null, 2);
  if (result.ok) return `audit:arch PASS (${result.scannedFiles} files scanned, 0 violations)`;
  const lines = result.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`);
  lines.push(`audit:arch FAIL (${result.violations.length} violation(s) across ${result.scannedFiles} files)`);
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const opts = parseAuditArgs(argv);
  if (opts.help) { io.log(USAGE_TEXT); return 0; }
  const result = runArchAudit({ root: opts.root, files: opts.files });
  const output = formatAuditReport(result, opts.json);
  if (result.ok) io.log(output);
  else io.error(output);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
