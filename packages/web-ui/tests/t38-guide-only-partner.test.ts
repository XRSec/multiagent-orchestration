/**
 * Purpose: Track T38 Pillar 1 & Addendum unit and contract tests for `guideOnly` partner blueprints (`mtcode-demo` / `MTcode-demo`).
 * Context: Verifies `partnerVisibility.ts`, `homeModel.ts`, `sidebarShortcutsModel.ts`, `partnerEditorModel.ts`, and UI read-only/filter contracts under Node >= 22.18.
 * Exports/Usage: Executed via `node --test tests/t38-guide-only-partner.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import {
  buildSelectableHeroPartners,
  reconcileSelectedPartnerIds,
  resolveDefaultPartnerIds,
} from '../src/features/home/homeModel.ts';
import {
  clonePartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
  isCustomDeletablePartner,
} from '../src/features/partners/partnerEditorModel.ts';
import {
  filterSelectablePartners,
  isGuideOnlyPartner,
  isSelectablePartner,
} from '../src/features/partners/partnerVisibility.ts';
import { buildCommandPaletteEntries } from '../src/features/sidebar/sidebarShortcutsModel.ts';
import type { PartnerDetailRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

function makePartner(
  partnerId: string,
  overrides: Partial<RegisteredPartnerRecord> = {},
): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId,
    description: `${partnerId} description`,
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `epoch-${partnerId}`,
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function makeMtcodeDemoPartner(): RegisteredPartnerRecord {
  return makePartner('mtcode-demo', {
    name: 'MTcode-demo',
    description: '工程架构参考模板伙伴',
    builtIn: true,
    readOnly: true,
    guideOnly: true,
    mainAgent: false,
    subagent: false,
  });
}

function makeMtcodeDemoDetail(): PartnerDetailRecord {
  return {
    id: 'mtcode-demo',
    builtIn: true,
    readOnly: true,
    sourceOrigin: 'builtin',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'epoch-mtcode-demo',
    manifest: {
      id: 'mtcode-demo',
      name: 'MTcode-demo',
      description: '工程架构参考模板伙伴',
      modelTier: 'pro',
      nativeTools: ['read_file', 'grep_search'],
      skills: ['code-audit'],
      mcpServers: [],
      mainAgent: false,
      subagent: false,
      guideOnly: true,
    },
    soulMarkdown: '# MTcode-demo Reference Blueprint',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };
}

test('partnerVisibility predicates identify and filter out guideOnly partners (MTcode-demo)', () => {
  const mtcodeDemo = makeMtcodeDemoPartner();
  const defaultBot = makePartner('default', { name: 'MBot', useDefaultAgent: true, builtIn: true });
  const custom = makePartner('coder', { name: 'Coder', guideOnly: false });

  assert.equal(isGuideOnlyPartner(mtcodeDemo), true);
  assert.equal(isGuideOnlyPartner(defaultBot), false);
  assert.equal(isGuideOnlyPartner(custom), false);
  assert.equal(isGuideOnlyPartner(null), false);
  assert.equal(isGuideOnlyPartner(undefined), false);

  assert.equal(isSelectablePartner(mtcodeDemo), false);
  assert.equal(isSelectablePartner(defaultBot), true);
  assert.equal(isSelectablePartner(custom), true);
  assert.equal(isSelectablePartner(null), false);
  assert.equal(isSelectablePartner(undefined), false);

  const filtered = filterSelectablePartners([mtcodeDemo, defaultBot, custom]);
  assert.deepEqual(
    filtered.map((p) => p.partnerId),
    ['default', 'coder'],
  );
});

test('homeModel filters mtcode-demo (MTcode-demo) from New Chat picker and default selection helpers', () => {
  const mtcodeDemo = makeMtcodeDemoPartner();
  const mtcodeDemoWithMainTrue = makePartner('mtcode-demo', {
    name: 'MTcode-demo',
    guideOnly: true,
    mainAgent: true,
  });
  const defaultBot = makePartner('default', { name: 'MBot', useDefaultAgent: true, builtIn: true });
  const coder = makePartner('coder', { name: 'Coder', mainAgent: true });

  const hero = buildSelectableHeroPartners([mtcodeDemoWithMainTrue, defaultBot, coder]);
  assert.deepEqual(
    hero.map((p) => p.partnerId),
    ['default', 'coder'],
  );

  assert.deepEqual(resolveDefaultPartnerIds([mtcodeDemo, coder]), ['coder']);
  assert.deepEqual(resolveDefaultPartnerIds([mtcodeDemo]), []);
  assert.deepEqual(reconcileSelectedPartnerIds(['mtcode-demo'], [mtcodeDemo, coder]), ['coder']);
  assert.deepEqual(reconcileSelectedPartnerIds(['mtcode-demo', 'coder'], [mtcodeDemo, coder]), ['coder']);
});

test('sidebarShortcutsModel buildPartnerEntries filters out guideOnly partners in Command Palette', () => {
  const mtcodeDemo = makeMtcodeDemoPartner();
  const coder = makePartner('coder', { name: 'Coder' });

  const entries = buildCommandPaletteEntries({
    conversations: [],
    partners: [mtcodeDemo, coder],
    activeConversationId: null,
  });
  const partnerEntries = entries.filter((entry) => entry.section === 'partners');
  assert.deepEqual(
    partnerEntries.map((entry) => entry.partnerId),
    ['coder'],
  );
});

test('clonePartnerDraft and draftToUpsertPartnerInput clone mtcode-demo into editable custom partner', () => {
  const detail = makeMtcodeDemoDetail();
  const readOnlyDraft = detailToPartnerDraft(detail);
  assert.equal(readOnlyDraft.id, 'mtcode-demo');
  assert.equal(readOnlyDraft.guideOnly, true);
  assert.equal(readOnlyDraft.mainAgent, false);
  assert.equal(readOnlyDraft.subagent, false);
  assert.equal(isCustomDeletablePartner(detail), false);

  const cloned = clonePartnerDraft(detail);
  assert.equal(cloned.id, 'mtcode-demo-custom');
  assert.equal(cloned.name, 'MTcode-demo (自定义副本)');
  assert.equal(cloned.guideOnly, false);
  assert.equal(cloned.mainAgent, true);
  assert.equal(cloned.subagent, true);
  assert.deepEqual(cloned.nativeTools, ['read_file', 'grep_search']);

  const payload = draftToUpsertPartnerInput(cloned, 'create');
  assert.equal(payload.id, 'mtcode-demo-custom');
  assert.equal(payload.guideOnly, false);
  assert.equal(payload.mainAgent, true);
  assert.equal(payload.subagent, true);
});

test('PartnerSettingsPanel, PartnerEditorDrawer, PartnerGrantsSection, PartnerRosterRail, and PartnerCard enforce guideOnly UX', () => {
  const settingsPanel = readSrc('features/partners/PartnerSettingsPanel.tsx');
  assert.match(settingsPanel, /card\.guideOnlyBadge/);
  assert.equal(i18n.t('partners:card.guideOnlyBadge'), '参考模板 · 不可选用');
  assert.match(settingsPanel, /card\.cloneToUsable/);
  assert.equal(i18n.t('partners:card.cloneToUsable'), '克隆为可用伙伴');
  assert.match(settingsPanel, /partner\.readOnly \|\| partner\.guideOnly/);
  assert.match(settingsPanel, /readOnly=\{isReadOnly\}/);
  assert.match(settingsPanel, /!\s*isGuideOnly/);

  const editorDrawer = readSrc('features/partners/PartnerEditorDrawer.tsx');
  assert.match(editorDrawer, /ctl\.detail\?\.readOnly \|\| ctl\.detail\?\.manifest\.guideOnly/);
  assert.match(editorDrawer, /card\.guideOnlyBadge/);
  assert.match(editorDrawer, /switchToCloneCreate/);

  const grantsSection = readSrc('features/partners/PartnerGrantsSection.tsx');
  assert.match(grantsSection, /filterSelectablePartners/);
  assert.match(grantsSection, /filterSelectablePartners\(partners\)\.filter/);

  const rosterRail = readSrc('features/partners/PartnerRosterRail.tsx');
  assert.match(rosterRail, /partner\.guideOnly/);
  assert.match(rosterRail, /roster\.guideOnlyBadge/);
  assert.equal(i18n.t('partners:roster.guideOnlyBadge'), '参考模板');
  assert.match(rosterRail, /!\s*partner\.guideOnly/);

  const partnerCard = readSrc('features/partners/PartnerCard.tsx');
  assert.match(partnerCard, /card\.guideOnlyBadge/);
  assert.match(partnerCard, /onClone\?:\s*\(\)\s*=>\s*void/);
  assert.match(partnerCard, /card\.cloneToUsable/);
  assert.match(partnerCard, /!\s*partner\.guideOnly/);
});

test('GroupSettingsDrawer, useComposerState, SmartRoutesDefaultsSection, and SmartRoutesPassiveControls filter guideOnly partners', () => {
  const groupDrawer = readSrc('features/chat/GroupSettingsDrawer.tsx');
  assert.match(groupDrawer, /filterSelectablePartners/);
  assert.match(groupDrawer, /filterSelectablePartners\(partners\)\.filter/);

  const composerState = readSrc('features/composer/useComposerState.ts');
  assert.match(composerState, /isSelectablePartner/);
  assert.match(composerState, /isSelectablePartner\(reg\)/);

  const smartDefaults = readSrc('features/settings/SmartRoutesDefaultsSection.tsx');
  assert.match(smartDefaults, /filterSelectablePartners/);
  assert.match(smartDefaults, /filterSelectablePartners\(rawPartners\)/);

  const smartPassive = readSrc('features/settings/SmartRoutesPassiveControls.tsx');
  assert.match(smartPassive, /filterSelectablePartners/);
  assert.match(smartPassive, /filterSelectablePartners\(unoverriddenPartners\)/);
});

test('all owned non-test TSX files stay within <= 500 lines', () => {
  const ownedFiles = [
    'features/partners/PartnerSettingsPanel.tsx',
    'features/partners/PartnerEditorDrawer.tsx',
    'features/partners/PartnerGrantsSection.tsx',
    'features/partners/PartnerRosterRail.tsx',
    'features/partners/PartnerCard.tsx',
  ];
  for (const rel of ownedFiles) {
    const lines = readSrc(rel).split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
  }
});
