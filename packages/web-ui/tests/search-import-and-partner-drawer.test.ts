/**
 * Purpose: Unit tests for Track T11 Pillars B & C (Cmd+K unified search/import discovery & single-partner slide-over drawer).
 * Context: Executes directly under Node >= 22.18 native type stripping without JSX or DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/search-import-and-partner-drawer.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, sidebarShortcutsModel.ts, partnerNavTarget.ts, daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
  type CommandPaletteImportCandidate,
} from '../src/features/sidebar/sidebarShortcutsModel.ts';
import {
  closePartnerSettingsDrawer,
  consumePartnerNavSelection,
  getPartnerDrawerId,
  openPartnerInHub,
  openPartnerSettingsDrawer,
  requestPartnerSettingsNavigation,
  subscribePartnerDrawer,
  subscribePartnerNavTarget,
} from '../src/features/partners/partnerNavTarget.ts';
import { daemonStore } from '../src/store/daemonStore.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function makeImportCandidate(
  overrides: Partial<CommandPaletteImportCandidate> = {},
): CommandPaletteImportCandidate {
  return {
    source: 'antigravity',
    externalId: 'ext-default',
    title: '重构 Orchestrator 调度管线',
    cwd: '/workspace/multiagent-orchestration',
    detectedAgent: 'lead-orchestrator',
    model: 'gemini-3-pro',
    variantLabel: 'IDE',
    stepCount: 14,
    updatedAt: '2026-12-05T10:00:00.000Z',
    alreadyImported: false,
    ...overrides,
  };
}

test('buildCommandPaletteEntries includes unimported external sessions, excludes alreadyImported, and matches all metadata fields', () => {
  const candidates: CommandPaletteImportCandidate[] = [
    makeImportCandidate({
      source: 'antigravity',
      externalId: 'ext-1',
      title: '排查 SSE 断线重连',
      cwd: '/workspace/project-alpha',
      detectedAgent: 'mtcode',
      model: 'gemini-2.5-flash',
      variantLabel: '预览版',
      harness: 'agy',
      sourceLabel: 'Antigravity',
      updatedAt: '2026-12-05T09:00:00.000Z',
      alreadyImported: false,
    }),
    makeImportCandidate({
      source: 'claude',
      externalId: 'ext-2',
      title: '修复 Provider 密钥清空',
      cwd: '/workspace/project-beta',
      detectedAgent: 'security-auditor',
      model: 'claude-sonnet-4-5',
      variantLabel: undefined,
      harness: 'claude-code',
      sourceLabel: 'Claude Code',
      updatedAt: '2026-12-05T11:00:00.000Z',
      alreadyImported: false,
    }),
    makeImportCandidate({
      source: 'antigravity',
      externalId: 'ext-imported',
      title: '已导入过的历史会话',
      alreadyImported: true,
      importedConversationId: 'conv-existing',
    }),
  ];

  const entries = buildCommandPaletteEntries({
    conversations: [],
    partners: [],
    activeConversationId: null,
    importCandidates: candidates,
  });

  const importEntries = entries.filter((e) => e.section === 'imports');
  assert.equal(importEntries.length, 2);
  assert.equal(importEntries[0]?.importCandidate?.externalId, 'ext-2');
  assert.equal(importEntries[1]?.importCandidate?.externalId, 'ext-1');
  assert.equal(importEntries[0]?.badge, '可导入');
  assert.equal(importEntries[0]?.sourceBadge, 'Claude Code');
  assert.equal(importEntries[1]?.sourceBadge, 'Antigravity · 预览版');

  assert.equal(filterCommandPaletteEntries(entries, 'SSE').some((e) => e.importCandidate?.externalId === 'ext-1'), true);
  assert.equal(filterCommandPaletteEntries(entries, 'project-alpha').some((e) => e.importCandidate?.externalId === 'ext-1'), true);
  assert.equal(filterCommandPaletteEntries(entries, 'security-auditor').some((e) => e.importCandidate?.externalId === 'ext-2'), true);
  assert.equal(filterCommandPaletteEntries(entries, 'claude-sonnet-4-5').some((e) => e.importCandidate?.externalId === 'ext-2'), true);
  assert.equal(filterCommandPaletteEntries(entries, '预览版').some((e) => e.importCandidate?.externalId === 'ext-1'), true);
  assert.equal(filterCommandPaletteEntries(entries, 'claude-code').some((e) => e.importCandidate?.externalId === 'ext-2'), true);
  assert.equal(filterCommandPaletteEntries(entries, 'Antigravity').some((e) => e.importCandidate?.externalId === 'ext-1'), true);
  assert.equal(filterCommandPaletteEntries(entries, '已导入过的历史会话').length, 0);
});

test('filterCommandPaletteEntries caps default unqueried import results at 5', () => {
  const candidates = Array.from({ length: 8 }, (_, idx) =>
    makeImportCandidate({
      externalId: `ext-${idx}`,
      title: `外部会话-${idx}`,
      updatedAt: `2026-12-0${(idx % 8) + 1}T00:00:00.000Z`,
    }),
  );
  const entries = buildCommandPaletteEntries({
    conversations: [],
    partners: [],
    activeConversationId: null,
    importCandidates: candidates,
  });

  const defaults = filterCommandPaletteEntries(entries, '');
  assert.equal(defaults.filter((e) => e.section === 'imports').length, 5);
  assert.equal(filterCommandPaletteEntries(entries, '外部会话').filter((e) => e.section === 'imports').length, 8);
});

test('partnerNavTarget routes specific partnerId to slide-over drawer while keeping chat mounted and empty call to fullscreen hub', () => {
  closePartnerSettingsDrawer();
  consumePartnerNavSelection();
  daemonStore.setActiveNav('chat');

  const drawerEvents: Array<string | null> = [];
  const navEvents: number[] = [];
  const unsubDrawer = subscribePartnerDrawer(() => drawerEvents.push(getPartnerDrawerId()));
  const unsubNav = subscribePartnerNavTarget(() => navEvents.push(1));

  try {
    requestPartnerSettingsNavigation('mtcode');
    assert.equal(getPartnerDrawerId(), 'mtcode');
    assert.equal(daemonStore.getState().activeNav, 'chat');
    assert.deepEqual(drawerEvents, ['mtcode']);
    assert.equal(navEvents.length, 0);

    closePartnerSettingsDrawer();
    assert.equal(getPartnerDrawerId(), null);
    assert.deepEqual(drawerEvents, ['mtcode', null]);

    openPartnerSettingsDrawer('architect');
    assert.equal(getPartnerDrawerId(), 'architect');

    openPartnerInHub('architect');
    assert.equal(getPartnerDrawerId(), null);
    assert.equal(daemonStore.getState().activeNav, 'settings');
    assert.equal(daemonStore.getState().activeSettingsTab, 'partners');
    assert.equal(consumePartnerNavSelection(), 'architect');
    assert.equal(navEvents.length, 1);

    daemonStore.setActiveNav('chat');
    requestPartnerSettingsNavigation();
    assert.equal(getPartnerDrawerId(), null);
    assert.equal(daemonStore.getState().activeNav, 'settings');
    assert.equal(daemonStore.getState().activeSettingsTab, 'partners');
    assert.equal(consumePartnerNavSelection(), null);
    assert.equal(navEvents.length, 2);
  } finally {
    unsubDrawer();
    unsubNav();
    closePartnerSettingsDrawer();
    consumePartnerNavSelection();
    daemonStore.setActiveNav('chat');
  }
});

test('Track T11 Pillar B & C wiring invariants and <= 500 line budget hold', () => {
  const topNavSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarTopNav.tsx'), 'utf8');
  assert.equal(topNavSrc.includes('SidebarInlineSearch'), false);

  const drawerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/PartnerSettingsDrawer.tsx'), 'utf8');
  assert.match(drawerSrc, /<PartnerSettingsPanel\b/);

  const appSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<RightInspectorPaneHost\s*\/>/);
  assert.doesNotMatch(appSrc, /<PartnerSettingsDrawer/);

  const ownedFiles = [
    'src/features/sidebar/SidebarTopNav.tsx',
    'src/features/sidebar/sidebarShortcutsModel.ts',
    'src/features/sidebar/CommandPaletteDialog.tsx',
    'src/features/sidebar/commandPaletteHelpers.tsx',
    'src/features/partners/partnerNavTarget.ts',
    'src/features/partners/PartnerSettingsDrawer.tsx',
    'src/features/partners/partnerDrawer.css',
    'src/features/partners/PartnersView.tsx',
    'src/features/partners/index.ts',
    'src/App.tsx',
  ];
  for (const rel of ownedFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
});

test('PartnerSettingsPanel mobile/desktop UI layout invariants prevent ragged chevron alignment and orphan bullet', () => {
  const panelSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/PartnerSettingsPanel.tsx'), 'utf8');
  const partnersCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/partners.css'), 'utf8');
  const drawerCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/partners/partnerDrawer.css'), 'utf8');

  assert.doesNotMatch(partnersCss, /\.mbot-cindy-menu-row__summary\s*\{\s*max-width:\s*110px/);
  assert.match(partnersCss, /\.mbot-cindy-menu-row__label\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/);
  assert.match(partnersCss, /\.mbot-cindy-menu-row__summary\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*margin-left:\s*auto;[^}]*text-align:\s*right;/);
  assert.match(partnersCss, /\.mbot-cindy-detail\s*\{[^}]*background-color:\s*var\(--bg-surface\);/);
  assert.match(partnersCss, /\.mbot-cindy-menu-card\s*\{[^}]*background-color:\s*var\(--bg-elevated\);/);
  assert.match(drawerCss, /\.mbot-partner-drawer__hub-link\s*\{[^}]*border-radius:\s*var\(--radius-full\);/);

  assert.doesNotMatch(panelSrc, /<span>·\s*\{partner\.description\}<\/span>/);
  assert.match(panelSrc, /className="mbot-cindy-home__desc"/);
  assert.match(panelSrc, /variant="cta"[^>]*onClick=\{onOpenChat\}/);
  assert.match(panelSrc, /className="mbot-cindy-menu-groups"/);

  for (const rel of [
    'src/features/partners/PartnerSettingsPanel.tsx',
    'src/features/partners/partners.css',
    'src/features/partners/partnerDrawer.css',
  ]) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
});
