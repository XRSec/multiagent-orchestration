/**
 * Purpose: Unit tests for mbot-control built-in capability registration and per-partner mbotControlEnabled opt-in state.
 * Context: Executes directly under Node >= 22.18 type stripping against pure model and store helpers.
 * Exports/Usage: Executed via `node --test tests/mbot-control-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, capabilitiesModel.ts, partnerEditorModel.ts, partnerSettingsModel.ts, daemonStorePhase5.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import {
  BUILTIN_RUNTIME_CAPABILITIES,
  buildAbstractCapabilities,
} from '../src/features/settings/capabilitiesModel.ts';
import {
  clonePartnerDraft,
  createBlankPartnerDraft,
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
} from '../src/features/partners/partnerEditorModel.ts';
import { resolvePartnerMenuSummaries } from '../src/features/partners/partnerSettingsModel.ts';
import { synthesizeFallbackPartnerDetail } from '../src/store/daemonStorePhase5.ts';
import type {
  CapabilitiesSnapshot,
  PartnerDetailRecord,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

function makePartner(overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId: 'coder',
    name: '代码助手',
    description: 'TypeScript helper',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha256',
    updatedAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

function makeDetail(id: string, mbotControlEnabled?: boolean): PartnerDetailRecord {
  return {
    id,
    builtIn: id.startsWith('default'),
    readOnly: false,
    sourceOrigin: id.startsWith('default') ? 'builtin' : 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'sha256',
    manifest: {
      id,
      name: id,
      description: 'desc',
      modelTier: 'inherit',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      ...(mbotControlEnabled !== undefined ? { mbotControlEnabled } : {}),
    },
    soulMarkdown: '# Soul',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };
}

test('BUILTIN_RUNTIME_CAPABILITIES registers mbot-control as non-deletable built-in capability', () => {
  const spec = BUILTIN_RUNTIME_CAPABILITIES.find((item) => item.id === 'mbot-control');
  assert.ok(spec);
  assert.equal(spec.name, 'MBot 编排与配置控制面');
  assert.equal(spec.endpointOrPath, 'mbot-runtime://control');
  assert.equal(spec.metaTag, '受管引擎 Runtime · 高权限');
});

test('buildAbstractCapabilities tracks default-on for @default and explicit opt-in/opt-out for mbot-control', () => {
  const snapshot: CapabilitiesSnapshot = { skills: [], mcpServers: [] };
  const partners: RegisteredPartnerRecord[] = [
    makePartner({ partnerId: 'default', name: '全局助理' }),
    makePartner({ partnerId: 'default-agy', name: '默认 AGY', mbotControlEnabled: false }),
    makePartner({ partnerId: 'coder', name: '代码助手' }),
    makePartner({ partnerId: 'ops', name: '运维官', mbotControlEnabled: true }),
  ];
  const items = buildAbstractCapabilities(snapshot, partners);
  const control = items.find((item) => item.key === 'runtime:mbot-control');
  assert.ok(control);
  assert.equal(control.source, 'builtin');
  assert.equal(control.readOnly, true);
  assert.deepEqual(control.usedByPartnerIds, ['default', 'ops']);
});

test('partnerEditorModel defaults mbotControlEnabled ONLY for @default and persists explicit toggles', () => {
  assert.equal(createBlankPartnerDraft().mbotControlEnabled, false);

  const defaultUnspecified = detailToPartnerDraft(makeDetail('default'));
  assert.equal(defaultUnspecified.mbotControlEnabled, true);

  const defaultAgyUnspecified = detailToPartnerDraft(makeDetail('default-agy'));
  assert.equal(defaultAgyUnspecified.mbotControlEnabled, true);

  const defaultExplicitOff = detailToPartnerDraft(makeDetail('default', false));
  assert.equal(defaultExplicitOff.mbotControlEnabled, false);

  const customUnspecified = detailToPartnerDraft(makeDetail('analyst'));
  assert.equal(customUnspecified.mbotControlEnabled, false);

  const customExplicitOn = detailToPartnerDraft(makeDetail('analyst', true));
  assert.equal(customExplicitOn.mbotControlEnabled, true);

  const cloned = clonePartnerDraft(makeDetail('analyst', true));
  assert.equal(cloned.mbotControlEnabled, true);

  assert.equal(draftToUpsertPartnerInput(customExplicitOn, 'edit').mbotControlEnabled, true);
  assert.equal(draftToUpsertPartnerInput(defaultExplicitOff, 'edit').mbotControlEnabled, false);
});

test('synthesizeFallbackPartnerDetail and resolvePartnerMenuSummaries preserve mbotControlEnabled', () => {
  const partner = makePartner({ partnerId: 'ops', mbotControlEnabled: true });
  const detail = synthesizeFallbackPartnerDetail(partner);
  assert.equal(detail.manifest.mbotControlEnabled, true);

  const draft = detailToPartnerDraft(detail);
  const summaries = resolvePartnerMenuSummaries({
    partner,
    draft,
    projectGroupsCount: 0,
    conversationCount: 0,
    routines: [],
    memoryDigestCount: 0,
  });
  assert.equal(summaries.capabilities.includes('控制面'), true);

  const subpageSrc = fs.readFileSync(
    path.join(WEB_UI_SRC, 'features/partners/PartnerCapabilitiesSubpage.tsx'),
    'utf8',
  );
  assert.equal(subpageSrc.includes('MbotControlCapabilityGroup'), true);
  assert.equal(subpageSrc.includes("t('capabilities.mbotControlBadge')"), true);
  assert.equal(i18n.t('partners:capabilities.mbotControlBadge'), '高权限 · 仅默认对 @default 开启');
  assert.equal(subpageSrc.includes("t('capabilities.mbotControlAria')"), true);
  assert.equal(i18n.t('partners:capabilities.mbotControlAria'), '启用 MBot 管理控制面');
});
