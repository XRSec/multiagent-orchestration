/**
 * Purpose: Unit and source-invariant tests for Cindy Master-Detail Partner Settings and abstracted Capabilities Hub.
 * Context: Executes directly under Node >= 22.18 type stripping against pure model helpers and source files.
 * Exports/Usage: Executed via `node --test tests/cindy-partners-and-capabilities.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, partnerSettingsModel.ts, capabilitiesModel.ts, partnerEditorModel.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
} from '../src/features/partners/partnerEditorModel.ts';
import {
  PARTNER_CAPABILITY_FOLD_LIMIT,
  PARTNER_SETTINGS_MENU_ITEMS,
  buildPartnerDefaultModelResetPatch,
  filterPartnerRoutines,
  groupPartnerProjects,
  hasPartnerCustomModelConfig,
  reconcileSelectedPartnerId,
  formatCatalogOrRouteLabel,
  resolvePartnerMenuSummaries,
  searchPartnerHistory,
  sortAndFoldCapabilities,
  type CapabilityToggleItem,
} from '../src/features/partners/partnerSettingsModel.ts';
import {
  BUILTIN_RUNTIME_CAPABILITIES,
  buildAbstractCapabilities,
  countCapabilitiesByKind,
  filterAbstractCapabilities,
} from '../src/features/settings/capabilitiesModel.ts';
import {
  toScopeKey,
  type CapabilitiesSnapshot,
  type ChatMessageRecord,
  type ConversationRecord,
  type PartnerDetailRecord,
  type RegisteredPartnerRecord,
  type RoutineRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

function makePartner(overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId: 'coder',
    name: '代码助手',
    description: '擅长 TypeScript 重构与测试',
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: ['read_file', 'list_dir', 'invoke_subagent'],
    skills: ['code-audit'],
    mcpServers: ['context7'],
    runtimeEpochSha256: 'abc123def456',
    updatedAt: '2026-12-01T10:00:00.000Z',
    delegatesTo: ['reviewer'],
    ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-1',
    kind: 'group',
    title: '架构重构讨论',
    replyMode: 'mentioned',
    cwd: '/workspace/mbot-app',
    keepAlive: true,
    members: [
      { conversationId: 'conv-1', partnerId: 'coder', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    ...overrides,
  };
}

test('PARTNER_SETTINGS_MENU_ITEMS exposes exactly 9 Cindy sections without Voice or Channels', () => {
  assert.equal(PARTNER_SETTINGS_MENU_ITEMS.length, 9);
  assert.deepEqual(
    PARTNER_SETTINGS_MENU_ITEMS.map((m) => m.id),
    ['profile', 'personality', 'memory', 'projects', 'automations', 'model', 'capabilities', 'history', 'advanced'],
  );
  const combinedText = PARTNER_SETTINGS_MENU_ITEMS.map((m) => `${m.id} ${m.label} ${m.description}`).join(' ');
  assert.equal(/语音|消息平台|voice|channel/i.test(combinedText), false);
});

test('sortAndFoldCapabilities sorts enabled first and folds only when count > FOLD + 1 and not searching', () => {
  assert.equal(PARTNER_CAPABILITY_FOLD_LIMIT, 4);
  const items: CapabilityToggleItem[] = [
    { id: 'a', name: 'Alpha', description: 'desc', enabled: false },
    { id: 'b', name: 'Beta', description: 'desc', enabled: true },
    { id: 'c', name: 'Gamma', description: 'desc', enabled: false },
    { id: 'd', name: 'Delta', description: 'desc', enabled: true },
    { id: 'e', name: 'Epsilon', description: 'desc', enabled: false },
    { id: 'f', name: 'Zeta', description: 'desc', enabled: false },
  ];

  const collapsed = sortAndFoldCapabilities(items, '', false);
  assert.equal(collapsed.enabledCount, 2);
  assert.equal(collapsed.visible.length, 4);
  assert.equal(collapsed.hiddenCount, 2);
  assert.equal(collapsed.canToggleFold, true);
  assert.deepEqual(collapsed.visible.slice(0, 2).map((x) => x.id), ['b', 'd']);

  const expanded = sortAndFoldCapabilities(items, '', true);
  assert.equal(expanded.visible.length, 6);
  assert.equal(expanded.hiddenCount, 0);

  const searched = sortAndFoldCapabilities(items, 'zeta', false);
  assert.equal(searched.visible.length, 1);
  assert.equal(searched.canToggleFold, false);

  const exactFive = sortAndFoldCapabilities(items.slice(0, 5), '', false);
  assert.equal(exactFive.visible.length, 5);
  assert.equal(exactFive.canToggleFold, false);
});

test('reconcileSelectedPartnerId, groupPartnerProjects, filterPartnerRoutines, searchPartnerHistory, and summaries work', () => {
  const partners = [makePartner({ partnerId: 'coder' }), makePartner({ partnerId: 'default', name: '默认伙伴' })];
  assert.equal(reconcileSelectedPartnerId('missing', partners), 'default');
  assert.equal(reconcileSelectedPartnerId('coder', partners), 'coder');
  assert.equal(reconcileSelectedPartnerId(null, []), null);

  const conv1 = makeConversation({ id: 'c1', cwd: '/repo/alpha', updatedAt: '2026-12-01T10:00:00.000Z' });
  const conv2 = makeConversation({ id: 'c2', cwd: '/repo/beta', dedicatedPartnerId: 'coder', members: [], updatedAt: '2026-12-02T10:00:00.000Z' });
  const conv3 = makeConversation({ id: 'c3', cwd: '/repo/gamma', trashedAt: '2026-12-03T00:00:00.000Z' });

  const groups = groupPartnerProjects([conv1, conv2, conv3], 'coder');
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.label, 'beta');
  assert.equal(groups[1]!.label, 'alpha');

  const messagesByScope: Record<string, ChatMessageRecord[]> = {
    [toScopeKey('c1', null)]: [
      { rowId: 1, id: 'm1', streamSeq: 1, conversationId: 'c1', threadId: null, senderKind: 'partner', senderId: 'coder', content: '完成了 blackboard 索引优化', mentions: [], createdAt: '2026-12-01T10:01:00.000Z' },
    ],
  };
  const history = searchPartnerHistory([conv1, conv2, conv3], messagesByScope, 'coder', 'blackboard');
  assert.equal(history.length, 1);
  assert.equal(history[0]!.conversation.id, 'c1');

  const routines: RoutineRecord[] = [
    { id: 'r1', name: '每日代码巡检', partnerId: 'coder', harness: 'agy', conversationId: 'c1', threadId: null, prompt: 'check', scheduleKind: 'interval', intervalMs: 60_000, enabled: true, persistentSession: false, silentWhenIdle: true, createdAt: '', updatedAt: '' },
    { id: 'r2', name: '其他任务', partnerId: 'other', harness: 'agy', conversationId: 'c2', threadId: null, prompt: 'check', scheduleKind: 'interval', intervalMs: 60_000, enabled: false, persistentSession: false, silentWhenIdle: true, createdAt: '', updatedAt: '' },
  ];
  assert.equal(filterPartnerRoutines(routines, 'coder').length, 1);

  const detail: PartnerDetailRecord = {
    id: 'coder',
    defaultHarness: 'agy',
    sourceOrigin: 'workspace',
    sourceDir: '.mbot/partners/coder',
    builtIn: false,
    readOnly: false,
    manifest: {
      id: 'coder',
      name: '代码助手',
      description: 'desc',
      defaultHarness: 'agy',
      modelTier: 'pro',
      nativeTools: ['read_file'],
      skills: ['code-audit'],
      mcpServers: ['context7'],
      defaultModel: 'claude-sonnet-4-5',
      passiveModels: { agy: 'flash', 'claude-code': 'haiku' },
      delegatesTo: ['reviewer'],
    },
    soulMarkdown: '# 角色\n严谨简洁',
    mcpConfig: { servers: {} },
    mountedSkills: [],
    runtimeEpochSha256: 'sha256-test',
  };
  const draft = detailToPartnerDraft(detail);
  const summaries = resolvePartnerMenuSummaries({
    partner: partners[0]!,
    draft,
    projectGroupsCount: 2,
    conversationCount: 2,
    routines: filterPartnerRoutines(routines, 'coder'),
    memoryDigestCount: 3,
  });
  assert.equal(summaries.profile, '@coder');
  assert.equal(summaries.personality, '2 行 SOUL.md');
  assert.equal(summaries.memory, '3 条黑板摘要');
  assert.equal(summaries.projects, '2 个项目 · 2 个对话');
  assert.equal(summaries.automations, '1/1 已启用');
  assert.equal(summaries.model, 'claude-sonnet-4-5');
  assert.equal(hasPartnerCustomModelConfig(draft), true);

  // Resolves catalog friendly name + real provider (no misleading '自定义 · raw-slug') and smart route names
  const sampleCatalog = [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy' as const, source: 'builtin' as const, isOrchestrator: false, effortLevels: ['low', 'medium', 'high'] as const, supportsUltracode: false, available: true },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', engine: 'claude-code' as const, providerName: 'CPA', source: 'custom' as const, isOrchestrator: false, effortLevels: ['low', 'medium', 'high'] as const, supportsUltracode: true, available: true },
  ];
  const sampleRoutes = [
    { id: 'route-main', name: '伙伴模型', strategy: 'ordered' as const, sources: [{ engine: 'agy' as const, modelId: 'gemini-4-neon' }], updatedAt: '2026-12-07T00:00:00.000Z' },
  ];
  assert.equal(formatCatalogOrRouteLabel('gemini-4-neon', { modelsCatalog: sampleCatalog, includeProvider: true }), 'Antigravity · Gemini 4 Neon');
  assert.equal(formatCatalogOrRouteLabel('route:route-main', { smartRoutes: sampleRoutes, includeProvider: true }), '✨ 伙伴模型');
  const catalogResolved = resolvePartnerMenuSummaries({
    partner: partners[0]!,
    draft: { ...draft, defaultModel: 'gemini-4-neon' },
    projectGroupsCount: 2,
    conversationCount: 2,
    routines: filterPartnerRoutines(routines, 'coder'),
    memoryDigestCount: 3,
    modelsCatalog: sampleCatalog,
    smartRoutes: sampleRoutes,
  });
  assert.equal(catalogResolved.model, 'Antigravity · Gemini 4 Neon');
  const routeResolved = resolvePartnerMenuSummaries({
    partner: partners[0]!,
    draft: { ...draft, defaultModel: 'route:route-main' },
    projectGroupsCount: 2,
    conversationCount: 2,
    routines: filterPartnerRoutines(routines, 'coder'),
    memoryDigestCount: 3,
    modelsCatalog: sampleCatalog,
    smartRoutes: sampleRoutes,
  });
  assert.equal(routeResolved.model, '✨ 伙伴模型');

  const resetDraft = { ...draft, ...buildPartnerDefaultModelResetPatch() };
  assert.equal(hasPartnerCustomModelConfig(resetDraft), false);
  const defaultSummaries = resolvePartnerMenuSummaries({
    partner: partners[0]!,
    draft: resetDraft,
    projectGroupsCount: 2,
    conversationCount: 2,
    routines: filterPartnerRoutines(routines, 'coder'),
    memoryDigestCount: 3,
  });
  assert.equal(defaultSummaries.model, '使用默认配置');
  const inheritedSummaries = resolvePartnerMenuSummaries({
    partner: partners[0]!,
    draft: resetDraft,
    projectGroupsCount: 2,
    conversationCount: 2,
    routines: filterPartnerRoutines(routines, 'coder'),
    memoryDigestCount: 3,
    smartRoutes: sampleRoutes,
    modelsCatalog: sampleCatalog,
    defaultStartupModel: 'route:route-main',
  });
  assert.equal(inheritedSummaries.model, '跟随默认 · ✨ 伙伴模型');
});

test('partnerEditorModel preserves passiveModels through detailToPartnerDraft and draftToUpsertPartnerInput', () => {
  const detail: PartnerDetailRecord = {
    id: 'analyst',
    defaultHarness: 'claude-code',
    sourceOrigin: 'workspace',
    sourceDir: '.mbot/partners/analyst',
    builtIn: false,
    readOnly: false,
    manifest: {
      id: 'analyst',
      name: '分析官',
      description: '数据分析',
      defaultHarness: 'claude-code',
      modelTier: 'inherit',
      nativeTools: [],
      skills: [],
      mcpServers: [],
      passiveModels: { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' },
    },
    soulMarkdown: '# Analyst',
    mcpConfig: { servers: {} },
    mountedSkills: [],
    runtimeEpochSha256: 'hash',
  };
  const draft = detailToPartnerDraft(detail);
  assert.deepEqual(draft.passiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
  const payload = draftToUpsertPartnerInput(draft, 'edit');
  assert.deepEqual(payload.passiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
});

test('capabilitiesModel unifies Skills, MCP, and 4 built-in Runtime capabilities with partner usage tracking', () => {
  assert.equal(BUILTIN_RUNTIME_CAPABILITIES.length, 4);
  const snapshot: CapabilitiesSnapshot = {
    skills: [{ id: 'code-audit', name: '代码审计', description: '静态审计', contentSha256: '12345678', resourceFiles: [] }],
    mcpServers: [{ name: 'context7', transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'] }],
  };
  const partners = [makePartner()];
  const items = buildAbstractCapabilities(snapshot, partners);
  const counts = countCapabilitiesByKind(items);
  assert.deepEqual(counts, { all: 6, skill: 1, mcp: 1, runtime: 4 });

  const controlItem = items.find((i) => i.kind === 'runtime' && i.id === 'mbot-control');
  assert.equal(controlItem?.source, 'builtin');
  assert.equal(controlItem?.readOnly, true);
  assert.deepEqual(controlItem?.usedByPartnerIds, []);

  const skillItem = items.find((i) => i.kind === 'skill' && i.id === 'code-audit');
  assert.deepEqual(skillItem?.usedByPartnerIds, ['coder']);
  const runtimeFiltered = filterAbstractCapabilities(items, { kind: 'runtime', query: 'blackboard' });
  assert.equal(runtimeFiltered.length, 1);
  assert.equal(runtimeFiltered[0]!.id, 'group-blackboard');
});

test('source invariants: no isSoloGroupConversation, no Voice/IM labels, and PartnerMemorySubpage wires openFileViewer', () => {
  const partnersViewSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/PartnersView.tsx'), 'utf8');
  assert.equal(partnersViewSrc.includes('isSoloGroupConversation'), false);

  const partnerFiles = fs
    .readdirSync(path.join(WEB_UI_SRC, 'features/partners'))
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
  for (const file of partnerFiles) {
    const content = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners', file), 'utf8');
    assert.equal(content.includes('语音'), false, `${file} must not contain 语音`);
    assert.equal(content.includes('消息平台'), false, `${file} must not contain 消息平台`);
  }

  const workspaceSubpages = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/PartnerWorkspaceSubpages.tsx'), 'utf8');
  assert.equal(workspaceSubpages.includes('openFileViewer'), true);

  const modelSubpage = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/PartnerModelSubpage.tsx'), 'utf8');
  assert.equal(modelSubpage.includes('PartnerPassiveModelsBar'), true);
  assert.equal(modelSubpage.includes('requestSmartRoutesNavigation'), true);
  assert.equal(modelSubpage.includes('使用默认配置'), true);
  assert.equal(modelSubpage.includes('跟随会话模型'), false);
});
