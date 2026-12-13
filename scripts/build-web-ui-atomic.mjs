#!/usr/bin/env node
/**
 * Purpose: Zero-downtime atomic Web UI build preserving N-1 hashed assets and swapping index.html via renameSync.
 * Context: Builds Vite output into dist.staging, retains current + previous index.html assets, and removes staging artifacts.
 * Exports/Usage: Exports pure build/promotion helpers and runs CLI via `node scripts/build-web-ui-atomic.mjs`.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_WEB_UI_DIR = path.resolve(path.dirname(__filename), '..', 'packages', 'web-ui');
const ASSET_REF_RE = /(?:src|href)=["']\/?assets\/([^"'?#\s>]+)["']/gi;

export function extractReferencedAssets(html = '') {
  const refs = new Set();
  const text = String(html);
  ASSET_REF_RE.lastIndex = 0;
  let match = ASSET_REF_RE.exec(text);
  while (match !== null) {
    const clean = path.posix.basename(match[1]);
    if (clean) refs.add(clean);
    match = ASSET_REF_RE.exec(text);
  }
  return refs;
}

export function computeRetainedAssets({ currentRefs, previousRefs, stagingAssets = [] }) {
  const retained = new Set(stagingAssets);
  for (const name of currentRefs ?? []) retained.add(name);
  for (const name of previousRefs ?? []) retained.add(name);
  return retained;
}

export function atomicWriteFile(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function listFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

function syncAssetsAndStatic({ stagingDir, distDir }) {
  const stagingAssetsDir = path.join(stagingDir, 'assets');
  const distAssetsDir = path.join(distDir, 'assets');
  fs.mkdirSync(distAssetsDir, { recursive: true });
  const stagingAssets = listFiles(stagingAssetsDir);
  for (const fileName of stagingAssets) {
    const body = fs.readFileSync(path.join(stagingAssetsDir, fileName));
    atomicWriteFile(path.join(distAssetsDir, fileName), body);
  }
  for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
    if (entry.name === 'index.html' || entry.name === 'assets') continue;
    const src = path.join(stagingDir, entry.name);
    const dest = path.join(distDir, entry.name);
    if (entry.isDirectory()) {
      fs.cpSync(src, dest, { recursive: true, force: true });
    } else if (entry.isFile()) {
      atomicWriteFile(dest, fs.readFileSync(src));
    }
  }
  return stagingAssets;
}

export function pruneStaleAssets(distAssetsDir, retainedSet) {
  const pruned = [];
  for (const fileName of listFiles(distAssetsDir)) {
    if (retainedSet.has(fileName)) continue;
    fs.rmSync(path.join(distAssetsDir, fileName), { force: true });
    pruned.push(fileName);
  }
  return pruned;
}

export function promoteStagingBuild({ stagingDir, distDir }) {
  const stagingIndexPath = path.join(stagingDir, 'index.html');
  if (!fs.existsSync(stagingIndexPath)) {
    throw new Error(`Staging index.html not found: ${stagingIndexPath}`);
  }
  const distIndexPath = path.join(distDir, 'index.html');
  const previousHtml = fs.existsSync(distIndexPath) ? fs.readFileSync(distIndexPath, 'utf8') : '';
  const nextHtml = fs.readFileSync(stagingIndexPath, 'utf8');
  const stagingAssets = syncAssetsAndStatic({ stagingDir, distDir });
  atomicWriteFile(distIndexPath, nextHtml);
  const retained = computeRetainedAssets({
    currentRefs: extractReferencedAssets(nextHtml),
    previousRefs: extractReferencedAssets(previousHtml),
    stagingAssets,
  });
  const pruned = pruneStaleAssets(path.join(distDir, 'assets'), retained);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  return { retained: [...retained].sort(), pruned: pruned.sort() };
}

export function runAtomicWebUiBuild({
  webUiDir = DEFAULT_WEB_UI_DIR,
  viteBin = path.join(DEFAULT_WEB_UI_DIR, 'node_modules', 'vite', 'bin', 'vite.js'),
} = {}) {
  const stagingDir = path.join(webUiDir, 'dist.staging');
  const distDir = path.join(webUiDir, 'dist');
  try {
    execFileSync(process.execPath, [viteBin, 'build', '--outDir', 'dist.staging', '--emptyOutDir'], {
      cwd: webUiDir,
      stdio: 'inherit',
    });
    return promoteStagingBuild({ stagingDir, distDir });
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = runAtomicWebUiBuild();
  console.log(
    `[build-web-ui-atomic] promoted dist/index.html (retained=${result.retained.length}, pruned=${result.pruned.length})`,
  );
}
