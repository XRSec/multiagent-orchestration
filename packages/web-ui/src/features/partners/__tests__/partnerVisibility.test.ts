/**
 * Purpose: Unit tests for `guideOnly` partner visibility filtering, blueprint cloning, and hero/dispatch selectors.
 * Context: Verifies Track T38 Pillar 1 frontend invariants under Node >= 22.18 type stripping.
 * Exports/Usage: Executed via `node --test packages/web-ui/src/features/partners/__tests__/partnerVisibility.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../partnerVisibility.ts, ../partnerEditorModel.ts, ../../home/homeModel.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSelectableHeroPartners,
  reconcileSelectedPartnerIds,
  resolveDefaultPartnerIds,
} from '../../home/homeModel.ts';
import { buildRoutineFormInitial } from '../../routines/routineFormatters.ts';
import { buildCommandPaletteEntries } from '../../sidebar/sidebarShortcutsModel.ts';
import { synthesizeFallbackPartnerDetail } from '../../../store/daemonStorePhase5.ts';
import type { PartnerDetailRecord, RegisteredPartnerRecord } from '../../../types/index.ts';
import {
  clonePartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
} from '../partnerEditorModel.ts';
import {
  filterSelectablePartners,
  isGuideOnlyPartner,
  isSelectablePartner,
} from '../partnerVisibility.ts';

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

function makeGuideDetail(): PartnerDetailRecord {
  return {
    id: 'xhs-subscriber',
    builtIn: true,
    readOnly: true,
    sourceOrigin: 'builtin',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'epoch-guide',
    manifest: {
      id: 'xhs-subscriber',
      name: '小红书订阅官',
      description: '参考模板伙伴',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: ['xhs-digest'],
      mcpServers: [],
      mainAgent: false,
      subagent: false,
      guideOnly: true,
    },
    soulMarkdown: '# 模板指南',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };
}

test('isSelectablePartner and filterSelectablePartners hide guideOnly partners while keeping normal partners', () => {
  const normal = makePartner('coder', { name: '代码助手' });
  const explicitFalse = makePartner('reviewer', { guideOnly: false });
  const guide = makePartner('xhs-subscriber', { name: '小红书订阅官', guideOnly: true, readOnly: true });

  assert.equal(isGuideOnlyPartner(guide), true);
  assert.equal(isGuideOnlyPartner(normal), false);
  assert.equal(isGuideOnlyPartner(null), false);

  assert.equal(isSelectablePartner(normal), true);
  assert.equal(isSelectablePartner(explicitFalse), true);
  assert.equal(isSelectablePartner(guide), false);
  assert.equal(isSelectablePartner(null), false);
  assert.equal(isSelectablePartner(undefined), false);

  const filtered = filterSelectablePartners([normal, guide, explicitFalse]);
  assert.deepEqual(
    filtered.map((p) => p.partnerId),
    ['coder', 'reviewer'],
  );
});

test('clonePartnerDraft clears guideOnly to false and restores mainAgent and subagent to true', () => {
  const detail = makeGuideDetail();
  const originalDraft = detailToPartnerDraft(detail);
  assert.equal(originalDraft.guideOnly, true);
  assert.equal(originalDraft.mainAgent, false);
  assert.equal(originalDraft.subagent, false);

  const cloned = clonePartnerDraft(detail);
  assert.equal(cloned.id, 'xhs-subscriber-custom');
  assert.equal(cloned.guideOnly, false);
  assert.equal(cloned.mainAgent, true);
  assert.equal(cloned.subagent, true);

  const payload = draftToUpsertPartnerInput(cloned, 'create');
  assert.equal(payload.guideOnly, false);
  assert.equal(payload.mainAgent, true);
  assert.equal(payload.subagent, true);
});

test('buildSelectableHeroPartners and hero selection helpers exclude guideOnly partners', () => {
  const defaultBot = makePartner('default', { name: 'MBot', useDefaultAgent: true, builtIn: true });
  const guide = makePartner('blueprint-guide', { name: '参考模板', guideOnly: true, mainAgent: true });
  const custom = makePartner('coder', { name: 'Coder', mainAgent: true });

  const heroPartners = buildSelectableHeroPartners([defaultBot, guide, custom]);
  assert.deepEqual(
    heroPartners.map((p) => p.partnerId),
    ['default', 'coder'],
  );

  assert.deepEqual(resolveDefaultPartnerIds([guide, custom]), ['coder']);
  assert.deepEqual(reconcileSelectedPartnerIds(['blueprint-guide'], [guide, custom]), ['coder']);
});

test('sidebar palette, routine defaults, and fallback detail synthesis respect guideOnly', () => {
  const guide = makePartner('blueprint-guide', { name: '参考模板', guideOnly: true });
  const custom = makePartner('coder', { name: 'Coder' });

  const palette = buildCommandPaletteEntries({
    conversations: [],
    partners: [guide, custom],
    activeConversationId: null,
  });
  const partnerEntries = palette.filter((e) => e.section === 'partners');
  assert.deepEqual(
    partnerEntries.map((e) => e.partnerId),
    ['coder'],
  );

  const routineInit = buildRoutineFormInitial(null, [guide, custom], []);
  assert.equal(routineInit.partnerId, 'coder');

  const fallbackDetail = synthesizeFallbackPartnerDetail(guide);
  assert.equal(fallbackDetail.manifest.guideOnly, true);
});
