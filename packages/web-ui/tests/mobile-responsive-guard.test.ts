/**
 * Purpose: Static CSS responsive breakpoint and line-budget regression guard across MBot web-ui modules.
 * Context: Verifies Track T23 mobile (360px-640px) responsiveness, safe-area insets, and <= 500-line CSS invariant.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/mobile-responsive-guard.test.ts` or `npm --prefix packages/web-ui run test`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:path`, `node:url`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC_DIR = path.resolve(THIS_DIR, '../src');

const MOBILE_BREAKPOINT_RE = /@media\s*\(\s*max-width\s*:\s*(?:640|768)px\s*\)/;
const CSS_IMPORT_RE = /@import\s+['"](\.[^'"]+)['"]\s*;/g;

function readCssBundle(relPath: string, visited = new Set<string>()): string {
  const absPath = path.resolve(WEB_UI_SRC_DIR, relPath);
  if (visited.has(absPath)) return '';
  visited.add(absPath);

  const raw = fs.readFileSync(absPath, 'utf8');
  return raw.replace(CSS_IMPORT_RE, (_match, importTarget: string) => {
    const targetAbs = path.resolve(path.dirname(absPath), importTarget);
    const targetRel = path.relative(WEB_UI_SRC_DIR, targetAbs);
    return `\n/* @import ${importTarget} */\n${readCssBundle(targetRel, visited)}\n`;
  });
}

function collectAllCssFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAllCssFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.css')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split('\n');
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

const REQUIRED_MOBILE_CSS_ENTRIES: readonly string[] = [
  // Lane 1: Chat & Composer
  'features/chat/conversationHeader.css',
  'features/chat/chatMobile.css',
  'features/composer/composerQueue.css',
  'features/composer/composerSendButton.css',
  // Lane 2: Sidebar, Hub, FileViewer, SubagentColumns, LiveTasks, Toast
  'features/sidebar/sidebar.css',
  'features/workspace-hub/workspaceHub.css',
  'features/file-viewer/fileViewer.css',
  'features/subagent-columns/subagentColumns.css',
  'features/chat/liveRunningTasks.css',
  'components/ui/toast.css',
  // Lane 3: Routines, Settings, Partners, Dialogs
  'features/routines/routines.css',
  'features/settings/capabilities.css',
  'features/settings/smartRoutes.css',
  'features/settings/enginesSettings.css',
  'features/settings/agyAccounts.css',
  'features/settings/claudeProvider.css',
  'features/partners/partners.css',
  'features/partners/partnerEditor.css',
  'features/partners/partnerSoul.css',
  'features/import/importModal.css',
  'features/chat/rewindDialog.css',
];

for (const entry of REQUIRED_MOBILE_CSS_ENTRIES) {
  test(`mobile responsive guard: ${entry} defines @media (max-width: 640px | 768px)`, () => {
    const bundle = readCssBundle(entry);
    assert.match(
      bundle,
      MOBILE_BREAKPOINT_RE,
      `${entry} (including @import children) must contain @media (max-width: 640px) or @media (max-width: 768px)`,
    );
  });
}

test('chatMobile.css includes @media (hover: none) touch action visibility guard', () => {
  const bundle = readCssBundle('features/chat/chatMobile.css');
  assert.match(bundle, /@media\s*\(\s*hover\s*:\s*none\s*\)/);
});

test('sidebar.css bundle includes mobile bottom-sheet rules for .mbot-conv-menu-portal and .mbot-svo-popover', () => {
  const bundle = readCssBundle('features/sidebar/sidebar.css');
  assert.match(bundle, MOBILE_BREAKPOINT_RE);
  assert.match(bundle, /\.mbot-conv-menu-portal\b/);
  assert.match(bundle, /\.mbot-svo-popover\b/);
});

test('workspaceHub.css and fileViewer.css bundles use 100dvh for mobile full-viewport sizing', () => {
  const hubBundle = readCssBundle('features/workspace-hub/workspaceHub.css');
  const viewerBundle = readCssBundle('features/file-viewer/fileViewer.css');
  assert.match(hubBundle, /\b100dvh\b/);
  assert.match(viewerBundle, /\b100dvh\b/);
});

test('composerSendButton.css includes mobile .mbot-send-mode-popover and env(safe-area-inset-bottom)', () => {
  const bundle = readCssBundle('features/composer/composerSendButton.css');
  assert.match(bundle, /\.mbot-send-mode-popover\b/);
  assert.match(bundle, /env\(\s*safe-area-inset-bottom\b/);
});

test('routines.css bundle overrides desktop table and 2-col form under @media (max-width: 640px)', () => {
  const bundle = readCssBundle('features/routines/routines.css');
  const match = bundle.match(/@media\s*\(\s*max-width\s*:\s*640px\s*\)\s*\{([\s\S]*)$/);
  assert.ok(match, 'routines.css must define @media (max-width: 640px)');
  const mobileBlock = match[1];
  assert.match(mobileBlock, /\.mbot-routine-table\b/);
  assert.match(mobileBlock, /\.mbot-routine-field__row\b/);
});

test('importModal.css and rewindDialog.css include env(safe-area-inset-bottom) mobile guards', () => {
  const importBundle = readCssBundle('features/import/importModal.css');
  const rewindBundle = readCssBundle('features/chat/rewindDialog.css');
  assert.match(importBundle, /env\(\s*safe-area-inset-bottom\b/);
  assert.match(rewindBundle, /env\(\s*safe-area-inset-bottom\b/);
});

test('all CSS files under packages/web-ui/src strictly stay <= 500 lines', () => {
  const cssFiles = collectAllCssFiles(WEB_UI_SRC_DIR);
  assert.ok(cssFiles.length > 0, 'Expected CSS files under packages/web-ui/src');
  const violations: string[] = [];
  for (const filePath of cssFiles) {
    const lines = countLines(fs.readFileSync(filePath, 'utf8'));
    if (lines > 500) {
      violations.push(`${path.relative(WEB_UI_SRC_DIR, filePath)} (${lines} lines)`);
    }
  }
  assert.deepEqual(violations, [], `CSS files exceeding 500-line limit: ${violations.join(', ')}`);
});
