#!/usr/bin/env node
/**
 * Purpose: Zero-dependency i18n bilingual parity and hardcoded-CJK ratchet guard for MBot.
 * Context: Enforces zh-CN/en-US JSON parity, {{var}} placeholders, brand terms, and locked-path CJK scanning.
 * Exports/Usage: Exports parseI18nAuditArgs, flattenTranslationKeys, extractPlaceholders, stripCommentsForCjkScan, runI18nAudit, formatI18nAuditReport.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies; optional scripts/i18n-ratchet.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const CODE_EXTS = new Set(['.ts', '.tsx', '.rs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target']);
const TEST_FILE_RE = /(?:^|\/)(?:tests|__tests__)\/|\.(?:test|spec)\.(?:ts|tsx|rs|mjs)$/;
const PLACEHOLDER_RE = /\{\{([^}]+)\}\}/g;
const I18N_IGNORE_RE = /\/\/\s*i18n-ignore\b/;
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

const DEFAULT_CONFIG = {
  localesDir: 'packages/web-ui/src/i18n/locales',
  baseLocale: 'zh-CN',
  targetLocales: ['en-US'],
  lockedPaths: ['packages/web-ui/src/i18n', 'packages/web-ui/src/main.tsx'],
  excludePaths: ['packages/web-ui/src/i18n/locales/zh-CN', 'packages/web-ui/src/i18n/locales/en-US'],
  brandTerms: ['MBot', 'Antigravity', 'Claude Code', 'Pro Trial', 'MCP'],
  strictScanRoots: ['packages/web-ui/src', 'packages/daemon-server/src', 'packages/desktop/src-tauri/src'],
};

const USAGE_TEXT = [
  'Usage: node scripts/audit-i18n.mjs [--root <dir>] [--strict] [--json] [-h|--help]',
  '  --root <dir>  Override repository root for config, locales, and code scan',
  '  --strict      Scan strictScanRoots across all packages instead of lockedPaths',
  '  --json        Print machine-readable JSON report',
].join('\n');

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function relPath(root, absPath) {
  return toPosix(path.relative(root, absPath)) || toPosix(path.basename(absPath));
}

function readRootFlag(argv, index) {
  const next = argv[index + 1];
  if (!next || next.startsWith('--')) throw new Error('Missing directory after --root');
  return path.resolve(next);
}

export function parseI18nAuditArgs(argv = []) {
  const opts = { root: DEFAULT_REPO_ROOT, strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--strict') opts.strict = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--root') { opts.root = readRootFlag(argv, i); i += 1; }
    else if (arg.startsWith('--')) throw new Error(`Unknown audit flag: ${arg}`);
    else throw new Error(`Unexpected positional argument: ${arg}`);
  }
  return opts;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function flattenTranslationKeys(obj, prefix = '') {
  const out = {};
  if (!isPlainObject(obj)) return out;
  for (const [key, val] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(val)) {
      Object.assign(out, flattenTranslationKeys(val, fullKey));
    } else {
      out[fullKey] = val;
    }
  }
  return out;
}

export function extractPlaceholders(str) {
  if (typeof str !== 'string') return [];
  const names = new Set();
  for (const match of str.matchAll(PLACEHOLDER_RE)) {
    const raw = match[1].split(',')[0].trim().replace(/^-/, '').trim();
    if (raw) names.add(raw);
  }
  return [...names].sort();
}

function hasClosingQuoteOnLine(src, startIdx, quote) {
  let i = startIdx + 1;
  while (i < src.length && src[i] !== '\n') {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return true;
    i += 1;
  }
  return false;
}

function copyQuotedOrChar(src, startIdx, quote, out, state) {
  if (quote === "'" && !hasClosingQuoteOnLine(src, startIdx, quote)) {
    out.push(quote);
    return startIdx + 1;
  }
  out.push(quote);
  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      if (src[i + 1] === '\n') state.lineNo += 1;
      out.push(ch, src[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '\n') state.lineNo += 1;
    out.push(ch);
    i += 1;
    if (ch === quote || ch === '\n') break;
  }
  return i;
}

function skipLineComment(src, startIdx, state) {
  let i = startIdx + 2;
  while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
  if (I18N_IGNORE_RE.test(src.slice(startIdx, i))) {
    state.ignoredLines.add(state.lineNo);
  }
  return i;
}

function skipBlockComment(src, startIdx, out, state) {
  out.push(' ');
  let i = startIdx + 2;
  while (i < src.length) {
    if (src[i] === '*' && src[i + 1] === '/') return i + 2;
    if (src[i] === '\n') { state.lineNo += 1; out.push('\n'); }
    i += 1;
  }
  return i;
}

function scanTemplateLiteral(src, startIdx, out, state) {
  out.push('`');
  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      if (src[i + 1] === '\n') state.lineNo += 1;
      out.push(ch, src[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '`') { out.push(ch); return i + 1; }
    if (ch === '$' && src[i + 1] === '{') {
      out.push('${');
      i = scanCodeSegment(src, i + 2, out, state, true);
      continue;
    }
    if (ch === '\n') state.lineNo += 1;
    out.push(ch);
    i += 1;
  }
  return i;
}

function tryConsumeCommentOrLiteral(src, idx, out, state) {
  const ch = src[idx];
  if (ch === "'" || ch === '"') return copyQuotedOrChar(src, idx, ch, out, state);
  if (ch === '`') return scanTemplateLiteral(src, idx, out, state);
  if (ch === '/' && src[idx + 1] === '/') return skipLineComment(src, idx, state);
  if (ch === '/' && src[idx + 1] === '*') return skipBlockComment(src, idx, out, state);
  return -1;
}

function scanCodeSegment(src, startIdx, out, state, stopAtBrace) {
  let braceDepth = 0;
  let i = startIdx;
  while (i < src.length) {
    const ch = src[i];
    if (stopAtBrace && ch === '{') { braceDepth += 1; out.push(ch); i += 1; continue; }
    if (stopAtBrace && ch === '}') {
      out.push(ch);
      i += 1;
      if (braceDepth === 0) return i;
      braceDepth -= 1;
      continue;
    }
    const nextIdx = tryConsumeCommentOrLiteral(src, i, out, state);
    if (nextIdx !== -1) { i = nextIdx; continue; }
    if (ch === '\n') state.lineNo += 1;
    out.push(ch);
    i += 1;
  }
  return i;
}

function scanCommentsAndIgnores(source) {
  const out = [];
  const state = { lineNo: 1, ignoredLines: new Set() };
  scanCodeSegment(source, 0, out, state, false);
  return { stripped: out.join(''), ignoredLines: state.ignoredLines };
}

export function stripCommentsForCjkScan(source) {
  return scanCommentsAndIgnores(String(source ?? '')).stripped;
}

function loadRatchetConfig(absRoot) {
  const cfgPath = path.join(absRoot, 'scripts/i18n-ratchet.json');
  if (!fs.existsSync(cfgPath)) return { ...DEFAULT_CONFIG };
  const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  return { ...DEFAULT_CONFIG, ...parsed };
}

function walkDir(dirPath, predicate, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkDir(abs, predicate, out);
    else if (entry.isFile() && predicate(abs)) out.push(abs);
  }
  return out;
}

function collectLocaleNamespaces(localeDir) {
  if (!fs.existsSync(localeDir)) return new Map();
  const files = walkDir(localeDir, (abs) => abs.endsWith('.json')).sort();
  const map = new Map();
  for (const abs of files) {
    map.set(toPosix(path.relative(localeDir, abs)), abs);
  }
  return map;
}

function findKeyLine(rawText, dotKey) {
  const leaf = dotKey.split('.').pop();
  if (!leaf) return 1;
  const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"${escaped}"\\s*:`);
  const lines = rawText.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (re.test(lines[idx])) return idx + 1;
  }
  return 1;
}

function readLocaleJson(absPath, relFile, violations) {
  const raw = fs.readFileSync(absPath, 'utf8');
  try {
    return { raw, flat: flattenTranslationKeys(JSON.parse(raw)) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    violations.push({ rule: 'I18N_INVALID_JSON', file: relFile, line: 1, message: `Invalid JSON: ${msg}` });
    return null;
  }
}

function sameStringArray(a, b) {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function checkSharedKey(key, baseVal, targetVal, ctx) {
  const { targetRel, targetRaw, brandTerms, violations } = ctx;
  const line = findKeyLine(targetRaw, key);
  if (typeof targetVal === 'string' && targetVal.trim().length === 0) {
    violations.push({ rule: 'I18N_EMPTY_VALUE', file: targetRel, line, message: `Empty translation for key "${key}"` });
    return;
  }
  if (typeof baseVal !== 'string' || typeof targetVal !== 'string') return;
  const baseVars = extractPlaceholders(baseVal);
  const targetVars = extractPlaceholders(targetVal);
  if (!sameStringArray(baseVars, targetVars)) {
    const msg = `Placeholder mismatch for "${key}": expected [${baseVars.join(', ')}], got [${targetVars.join(', ')}]`;
    violations.push({ rule: 'I18N_PLACEHOLDER_MISMATCH', file: targetRel, line, message: msg });
  }
  for (const term of brandTerms) {
    if (baseVal.includes(term) && !targetVal.includes(term)) {
      violations.push({ rule: 'I18N_BRAND_TERM', file: targetRel, line, message: `Missing canonical brand term "${term}" in translation for "${key}"` });
    }
  }
}

function checkBaseEmptyValues(baseFlat, baseRaw, baseRel, violations) {
  for (const [key, val] of Object.entries(baseFlat)) {
    if (typeof val === 'string' && val.trim().length === 0) {
      violations.push({ rule: 'I18N_EMPTY_VALUE', file: baseRel, line: findKeyLine(baseRaw, key), message: `Empty base translation for key "${key}"` });
    }
  }
}

function compareNamespacePair(ns, baseAbs, targetAbs, ctx) {
  const { absRoot, brandTerms, violations, checkedBaseFiles } = ctx;
  const baseRel = relPath(absRoot, baseAbs);
  const targetRel = relPath(absRoot, targetAbs);
  const baseData = readLocaleJson(baseAbs, baseRel, violations);
  const targetData = readLocaleJson(targetAbs, targetRel, violations);
  if (!baseData || !targetData) return;
  if (!checkedBaseFiles.has(baseAbs)) {
    checkedBaseFiles.add(baseAbs);
    checkBaseEmptyValues(baseData.flat, baseData.raw, baseRel, violations);
  }
  for (const key of Object.keys(baseData.flat)) {
    if (!(key in targetData.flat)) {
      violations.push({ rule: 'I18N_MISSING_KEY', file: targetRel, line: 1, message: `Missing key "${key}" (namespace ${ns})` });
    } else {
      checkSharedKey(key, baseData.flat[key], targetData.flat[key], { targetRel, targetRaw: targetData.raw, brandTerms, violations });
    }
  }
  for (const key of Object.keys(targetData.flat)) {
    if (!(key in baseData.flat)) {
      violations.push({ rule: 'I18N_EXTRA_KEY', file: targetRel, line: findKeyLine(targetData.raw, key), message: `Extra key "${key}" not in base locale` });
    }
  }
}

function resolveLocaleDirs(config) {
  if (Array.isArray(config.localesDirs) && config.localesDirs.length > 0) {
    return config.localesDirs;
  }
  return config.localesDir ? [config.localesDir] : [];
}

function auditLocaleDir(absRoot, relLocalesDir, config, violations) {
  const localesRoot = path.join(absRoot, relLocalesDir);
  if (!fs.existsSync(localesRoot)) return 0;
  const baseDir = path.join(localesRoot, config.baseLocale);
  const baseMap = collectLocaleNamespaces(baseDir);
  const checkedBaseFiles = new Set();
  let pairCount = 0;
  for (const targetLocale of config.targetLocales) {
    const targetDir = path.join(localesRoot, targetLocale);
    const targetMap = collectLocaleNamespaces(targetDir);
    for (const [ns, baseAbs] of baseMap.entries()) {
      const targetRel = toPosix(path.join(relLocalesDir, targetLocale, ns));
      if (!targetMap.has(ns)) {
        violations.push({ rule: 'I18N_MISSING_NAMESPACE', file: targetRel, line: 1, message: `Missing locale namespace "${ns}"` });
        continue;
      }
      pairCount += 1;
      compareNamespacePair(ns, baseAbs, targetMap.get(ns), { absRoot, brandTerms: config.brandTerms, violations, checkedBaseFiles });
    }
    for (const [ns, targetAbs] of targetMap.entries()) {
      if (!baseMap.has(ns)) {
        violations.push({ rule: 'I18N_EXTRA_NAMESPACE', file: relPath(absRoot, targetAbs), line: 1, message: `Extra locale namespace "${ns}"` });
      }
    }
  }
  return pairCount;
}

function auditLocales(absRoot, config, violations) {
  let pairCount = 0;
  for (const relLocalesDir of resolveLocaleDirs(config)) {
    pairCount += auditLocaleDir(absRoot, relLocalesDir, config, violations);
  }
  return pairCount;
}

function isExcludedPath(rel, config) {
  if (TEST_FILE_RE.test(rel)) return true;
  for (const dir of resolveLocaleDirs(config)) {
    const baseLocaleSubpath = `${toPosix(dir)}/${config.baseLocale}`;
    if (rel === baseLocaleSubpath || rel.startsWith(`${baseLocaleSubpath}/`)) return true;
  }
  if (/(?:^|\/)locales\/zh-CN(?:\/|$)/.test(rel)) return true;
  return config.excludePaths.some((raw) => {
    const norm = toPosix(raw).replace(/\/+$/, '');
    return rel === norm || rel.startsWith(`${norm}/`);
  });
}

function collectCjkScanFiles(absRoot, config, strict) {
  const roots = strict ? config.strictScanRoots : config.lockedPaths;
  const collected = new Set();
  for (const relRoot of roots) {
    const abs = path.resolve(absRoot, relRoot);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      if (CODE_EXTS.has(path.extname(abs))) collected.add(abs);
    } else if (stat.isDirectory()) {
      for (const f of walkDir(abs, (p) => CODE_EXTS.has(path.extname(p)))) collected.add(f);
    }
  }
  return [...collected].filter((abs) => !isExcludedPath(relPath(absRoot, abs), config)).sort();
}

function auditCjkInFile(absFile, absRoot, violations) {
  const rel = relPath(absRoot, absFile);
  const content = fs.readFileSync(absFile, 'utf8');
  const { stripped, ignoredLines } = scanCommentsAndIgnores(content);
  const lines = stripped.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    if (ignoredLines.has(lineNo)) continue;
    if (CJK_RE.test(lines[idx])) {
      violations.push({ rule: 'I18N_HARDCODED_CJK', file: rel, line: lineNo, message: 'Hardcoded CJK text outside i18n locale files' });
    }
  }
}

export function runI18nAudit({ root = DEFAULT_REPO_ROOT, strict = false } = {}) {
  const absRoot = path.resolve(root);
  const config = loadRatchetConfig(absRoot);
  const violations = [];
  const checkedLocalePairs = auditLocales(absRoot, config, violations);
  const codeFiles = collectCjkScanFiles(absRoot, config, strict);
  for (const file of codeFiles) auditCjkInFile(file, absRoot, violations);
  return { ok: violations.length === 0, root: toPosix(absRoot), strict: Boolean(strict), scannedFiles: codeFiles.length, checkedLocalePairs, violations };
}

export function formatI18nAuditReport(result, asJson = false) {
  if (asJson) return JSON.stringify(result, null, 2);
  if (result.ok) {
    return `audit:i18n PASS (${result.scannedFiles} code file(s), ${result.checkedLocalePairs} locale pair(s), 0 violations)`;
  }
  const lines = result.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`);
  lines.push(`audit:i18n FAIL (${result.violations.length} violation(s))`);
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const opts = parseI18nAuditArgs(argv);
  if (opts.help) { io.log(USAGE_TEXT); return 0; }
  const result = runI18nAudit({ root: opts.root, strict: opts.strict });
  const output = formatI18nAuditReport(result, opts.json);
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
