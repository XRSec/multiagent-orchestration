/**
 * Purpose: Phase 6A/6B unit and integration tests for token autocomplete, UnifiedModelSelector logic, 2-source Session Import, Partner runtime fields, and daemonClient Phase 6 routes.
 * Context: Runs directly under Node >= 22.18 native type stripping with zero DOM dependencies and zero hardcoded host paths.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import {
  normalizeImportScanResult,
  resolveImportVariantLabel,
} from '../src/api/importNormalizers.ts';
import {
  computeImportSourcePills,
  filterModalCandidates,
  formatSourceMicroTag,
} from '../src/features/import/importModalModel.ts';
import {
  buildSmartRouteCatalogEntries,
  filterModelsByRail,
  normalizeEffortStops,
  resolveEffectiveEffort,
  resolveModelRowTrailingTuple,
  resolveRailModelList,
  resolveSelectorTriggerSummary,
  resolveUltracodeControlState,
  sortCatalogModels,
} from '../src/features/model-selector/modelSelectorModel.ts';
import {
  resolveActivePartnerName,
  resolveModelSelectorPartnerChips,
} from '../src/features/model-selector/modelSelectorPartner.ts';
import {
  detailToPartnerDraft,
  draftToUpsertPartnerInput,
} from '../src/features/partners/partnerEditorModel.ts';
import {
  parseAntigravityImportToken,
  parseClaudeEnvSnippet,
} from '../src/features/settings/tokenAutocomplete.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type { CatalogModelEntry, PartnerDetailRecord, SmartRouteRecord } from '../src/types/index.ts';

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

test('parseAntigravityImportToken strips quotes, auto-completes bare refresh_token, preserves full OAuth JSON, and rejects invalid inputs', () => {
  const bareQuoted = parseAntigravityImportToken('  "1//0gAbCdEfGhIjKlMnOpQrStUvWxYz9876"  ');
  assert.equal(bareQuoted.valid, true);
  if (bareQuoted.valid) {
    assert.equal(bareQuoted.wasAutoCompleted, true);
    assert.equal(bareQuoted.statusLabel, '已自动补全 OAuth 存储结构');
    assert.deepEqual(bareQuoted.normalizedObject, {
      auth_method: 'consumer',
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: '1//0gAbCdEfGhIjKlMnOpQrStUvWxYz9876',
        expiry: '1970-01-01T00:00:00Z',
      },
    });
    assert.equal(bareQuoted.maskedRefreshToken.includes('...'), true);
    assert.equal(bareQuoted.maskedRefreshToken.includes('KlMnOp'), false);
  }

  const fullJson = parseAntigravityImportToken(
    JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'ya29.tok',
        token_type: 'Bearer',
        refresh_token: '1//0gFullTokenValue998877',
        expiry: '2026-12-03T00:00:00Z',
      },
    }),
  );
  assert.equal(fullJson.valid, true);
  if (fullJson.valid) {
    assert.equal(fullJson.wasAutoCompleted, false);
    assert.equal(fullJson.normalizedObject.token.access_token, 'ya29.tok');
  }

  assert.equal(parseAntigravityImportToken('   ').valid, false);
  assert.equal(parseAntigravityImportToken('not a valid token with spaces').valid, false);
  assert.equal(parseAntigravityImportToken('{"foo":"bar"}').valid, false);
});

test('parseClaudeEnvSnippet parses shell exports & JSON, auto-adds https:// protocol, and masks API keys/headers', () => {
  const shellSnippet = [
    'export ANTHROPIC_AUTH_TOKEN="sk-ant-api03-secret9876543210"',
    'export ANTHROPIC_BASE_URL=api.minimaxi.com/anthropic/',
    'export ANTHROPIC_MODEL=claude-sonnet-4-5',
    'export ANTHROPIC_CUSTOM_HEADERS="X-Tenant-Key: tenant_secret_value_1234"',
  ].join('\n');

  const parsedShell = parseClaudeEnvSnippet(shellSnippet);
  assert.equal(parsedShell.valid, true);
  if (parsedShell.valid) {
    assert.equal(parsedShell.baseUrl, 'https://api.minimaxi.com/anthropic');
    assert.equal(parsedShell.urlProtocolAutoAdded, true);
    assert.equal(parsedShell.maskedApiKey, 'sk-ant...3210');
    assert.equal(parsedShell.model, 'claude-sonnet-4-5');
    assert.equal(parsedShell.customHeaders.length, 1);
    assert.equal(parsedShell.customHeaders[0]?.key, 'X-Tenant-Key');
    assert.equal(parsedShell.customHeaders[0]?.maskedValue.includes('secret'), false);
  }

  const jsonSnippet = JSON.stringify({
    env: {
      ANTHROPIC_API_KEY: 'sk-ant-json999900001111',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    },
  });
  const parsedJson = parseClaudeEnvSnippet(jsonSnippet);
  assert.equal(parsedJson.valid, true);
  if (parsedJson.valid) {
    assert.equal(parsedJson.baseUrl, 'https://api.anthropic.com');
    assert.equal(parsedJson.urlProtocolAutoAdded, false);
    assert.equal(parsedJson.maskedApiKey, 'sk-ant...1111');
  }
});

test('UnifiedModelSelector helpers sort direct models before Orchestrator, snap dynamic EffortSlider stops, and gate Ultracode to Claude', () => {
  const unsorted: CatalogModelEntry[] = [
    {
      id: 'gemini-4-carbon',
      name: 'Gemini 4 Carbon',
      engine: 'agy',
      isOrchestrator: true,
      effortLevels: ['medium', 'high', 'max'],
      defaultEffort: 'high',
      supportsUltracode: false,
      available: true,
    },
    {
      id: 'claude-opus-4-6',
      name: 'Claude Opus 4.6',
      engine: 'claude-code',
      isOrchestrator: false,
      effortLevels: ['medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'xhigh',
      supportsUltracode: true,
      available: true,
    },
    {
      id: 'gemini-2.5-flash',
      name: 'Gemini 2.5 Flash',
      engine: 'agy',
      isOrchestrator: false,
      effortLevels: ['minimal', 'low', 'medium'],
      defaultEffort: 'medium',
      supportsUltracode: false,
      available: true,
    },
  ];

  const sorted = sortCatalogModels(unsorted, 'all');
  assert.deepEqual(sorted.map((m) => m.id), ['claude-opus-4-6', 'gemini-2.5-flash', 'gemini-4-carbon']);

  assert.deepEqual(normalizeEffortStops(['max', 'medium', 'xhigh']), ['medium', 'xhigh', 'max']);
  assert.equal(resolveEffectiveEffort('max', sorted[1]), 'medium');
  assert.equal(resolveEffectiveEffort('xhigh', sorted[0]), 'xhigh');

  const claudeTuple = resolveModelRowTrailingTuple(sorted[0], 'xhigh', true);
  assert.deepEqual(claudeTuple, {
    engineBadge: 'Claude',
    effortBadge: 'Extra',
    statusLabel: '可用',
    available: true,
  });

  assert.deepEqual(resolveUltracodeControlState('claude-code', true), {
    showToggle: true,
    activeBadge: true,
    tooltip: '多智能体动态工作流编排（会话级）',
  });
  assert.equal(resolveUltracodeControlState('agy', true).showToggle, false);
  assert.equal(resolveUltracodeControlState('agy', true).activeBadge, false);
});

test('2-source Session Import consolidates pills to (全部 | Antigravity | Claude) and formats client variant badges', () => {
  assert.equal(resolveImportVariantLabel('antigravity-cli', '~/.gemini/cli'), undefined);
  assert.equal(resolveImportVariantLabel('antigravity', '~/.gemini/antigravity-insiders'), '预览版');
  assert.equal(resolveImportVariantLabel('antigravity', '~/.gemini-app/sessions'), 'Gemini App');
  assert.equal(resolveImportVariantLabel('antigravity', '~/.gemini/antigravity'), 'IDE');

  const scan = normalizeImportScanResult([
    {
      source: 'antigravity-cli',
      externalId: 'agy-cli-01',
      title: 'CLI Debug',
      cwd: '/workspace/mbot',
      updatedAt: '2026-12-02T14:00:00Z',
    },
    {
      source: 'antigravity',
      externalId: 'b72a43f6',
      title: 'IDE Orchestration',
      cwd: '/workspace/mbot',
      variantLabel: '预览版',
      updatedAt: '2026-12-02T15:00:00Z',
    },
    {
      source: 'claude-code',
      externalId: 'cc-88',
      title: 'Claude Refactor',
      cwd: '/workspace/mbot',
      updatedAt: '2026-12-02T16:00:00Z',
    },
  ]);

  const pills = computeImportSourcePills(scan.candidates);
  assert.deepEqual(pills, [
    { id: 'all', label: '全部', count: 3 },
    { id: 'antigravity', label: 'Antigravity', count: 2 },
    { id: 'claude', label: 'Claude', count: 1 },
  ]);

  assert.equal(filterModalCandidates(scan.candidates, 'antigravity', '').length, 2);
  assert.equal(filterModalCandidates(scan.candidates, 'claude', '').length, 1);
  assert.equal(filterModalCandidates(scan.candidates, 'all', '预览版')[0]?.externalId, 'b72a43f6');

  const cliCand = scan.candidates.find((c) => c.externalId === 'agy-cli-01')!;
  assert.deepEqual(formatSourceMicroTag(cliCand.sourceCategory, cliCand.variantLabel), {
    label: 'Antigravity',
    tone: 'accent',
  });
});

test('daemonClient & daemonStore Phase 6A/6B endpoints handle engines/status, import-token, models/catalog, runtime-config, and Partner runtime fields', async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      res.setHeader('Content-Type', 'application/json');

      const agyStatus = {
        engine: 'agy', binaryPath: '/opt/bin/agy', customPath: null, isCustomPath: false,
        installed: true, version: '1.5.22', loggedIn: true, authSource: 'imported-token',
        email: 'dev@example.com', subscriptionTier: 'Google AI Ultra',
        quotaGroups: [{ groupName: 'Gemini Pro', buckets: [{ id: '5h', label: '5小时窗口', window: '5h', remainingPercent: 82, resetTime: '2026-12-02T20:00:00Z' }] }],
        checkedAt: '2026-12-02T16:00:00Z',
      };
      const claudeStatus = {
        engine: 'claude-code', binaryPath: '/opt/bin/claude', customPath: null, isCustomPath: false,
        installed: true, version: '2.1.0', loggedIn: true, authSource: 'env-override',
        email: null, subscriptionTier: 'Claude Max', endpointUrl: 'https://api.anthropic.com', maskedApiKey: 'sk-ant...9999',
        quotaGroups: [], checkedAt: '2026-12-02T16:00:00Z',
      };

      if (url.pathname === '/api/engines/status' && (req.method === 'GET' || req.method === 'PUT')) {
        res.end(JSON.stringify({ ok: true, data: { agy: agyStatus, claude: claudeStatus } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/import-token') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            status: agyStatus,
            wasAutoCompleted: true,
            previewToken: { auth_method: 'consumer', token_type: 'Bearer', maskedRefreshToken: '1//0gA...9876' },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models/catalog') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', engine: 'claude-code', isOrchestrator: false, effortLevels: ['medium', 'high', 'max'], supportsUltracode: true, available: true }],
            agyModes: ['agent'],
            fetchedAt: '2026-12-02T16:00:00Z',
            fromCache: false,
          },
        }));
        return;
      }
      if (
        req.method === 'PATCH' &&
        (url.pathname === '/api/conversations/c-1/runtime' || url.pathname === '/api/conversations/c-1/runtime-config')
      ) {
        const patch = JSON.parse(body) as Record<string, unknown>;
        res.end(JSON.stringify({
          ok: true,
          data: {
            id: 'c-1', kind: 'dm', title: 'Main Session', replyMode: 'all', cwd: '/workspace/mbot',
            keepAlive: true, members: [], createdAt: '2026-12-02T15:00:00Z', updatedAt: '2026-12-02T16:05:00Z',
            modelOverride: patch.modelOverride, effortLevel: patch.effortLevel, ultracode: patch.ultracode,
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = createDaemonClient(baseUrl);

    const status = await client.getEnginesStatus(true);
    assert.equal(status.agy.subscriptionTier, 'Google AI Ultra');
    assert.equal(status.agy.quotaGroups[0]?.buckets[0]?.remainingPercent, 82);

    const tokRes = await client.importAntigravityToken('1//0gRawRefreshTokenValue12345');
    assert.equal(tokRes.wasAutoCompleted, true);

    const catalog = await client.getModelsCatalog(true);
    assert.equal(catalog.models[0]?.id, 'claude-opus-4-6');

    const store = createDaemonStore({ initialBaseUrl: baseUrl, createClient: () => client, createEventSource: (u) => new NoopEventSource(u) });
    const patched = await store.patchConversationRuntime('c-1', { modelOverride: 'claude-opus-4-6', effortLevel: 'max', ultracode: true });
    assert.equal(patched?.ultracode, true);
    assert.equal(patched?.effortLevel, 'max');

    const partnerDetail: PartnerDetailRecord = {
      id: 'ultra-reviewer', builtIn: false, readOnly: false, sourceOrigin: 'workspace', defaultHarness: 'claude-code',
      runtimeEpochSha256: 'sha1', soulMarkdown: '# Soul', mcpConfig: { servers: {} }, mountedSkills: [],
      manifest: {
        id: 'ultra-reviewer', name: 'Ultra Reviewer', description: 'Reviewer', modelTier: 'pro',
        nativeTools: ['read_file'], skills: [], mcpServers: [],
        mainAgent: true, subagent: false, defaultModel: 'claude-opus-4-6', defaultEffort: 'xhigh',
        ultracode: true, fallbackModels: ['claude-sonnet-4-5'], defaultPermissionMode: 'accept-edits',
      },
    };
    const draft = detailToPartnerDraft(partnerDetail);
    const payload = draftToUpsertPartnerInput(draft, 'edit');
    assert.equal(payload.ultracode, true);
    assert.equal(payload.defaultEffort, 'xhigh');
    assert.equal(payload.defaultPermissionMode, 'accept-edits');
    assert.deepEqual(payload.fallbackModels, ['claude-sonnet-4-5']);
    assert.equal(payload.subagent, false);

    assert.deepEqual(requests, [
      'GET /api/engines/status?refresh=true',
      'POST /api/engines/antigravity/import-token',
      'GET /api/models/catalog?refresh=true',
      'PATCH /api/conversations/c-1/runtime',
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('UnifiedModelSelector Cindy UX: slider-only compact EffortSlider, partner page via rail/footer trigger, and keep popover open on model select', () => {
  assert.deepEqual(resolveModelSelectorPartnerChips(undefined), []);
  assert.deepEqual(
    resolveModelSelectorPartnerChips({ partners: [], selectedId: 'default', onSelectPartner: () => {} }),
    [],
  );

  const selected: string[] = [];
  const toggled: string[] = [];
  const picker = {
    partners: [{ id: 'default', name: 'MBot', isDefault: true }, { id: 'arch', name: '架构师' }, { id: 'qa', name: '测试专家' }],
    selectedId: 'arch',
    onSelectPartner: (id: string) => selected.push(id),
  };
  const chips = resolveModelSelectorPartnerChips(picker);
  assert.deepEqual(chips, [{ id: 'default', name: 'MBot', isDefault: true, active: false }, { id: 'arch', name: '架构师', active: true }, { id: 'qa', name: '测试专家', active: false }]);
  assert.deepEqual(resolveModelSelectorPartnerChips(picker, '测试').map((p) => p.id), ['qa']);
  assert.equal(resolveActivePartnerName(picker), '架构师');
  assert.equal(resolveActivePartnerName(undefined), '伙伴');

  const groupPicker = {
    ...picker, mode: 'group' as const, selectedIds: ['default', 'qa'],
    onTogglePartner: (id: string) => toggled.push(id), onModeChange: () => {}, replyMode: 'mentioned' as const, onReplyModeChange: () => {},
  };
  assert.deepEqual(resolveModelSelectorPartnerChips(groupPicker).map((p) => [p.id, p.active]), [['default', true], ['arch', false], ['qa', true]]);
  assert.deepEqual(resolveModelSelectorPartnerChips(groupPicker, 'mbot').map((p) => [p.id, p.active]), [['default', true]]);
  assert.equal(resolveActivePartnerName(groupPicker), '群聊(2)');
  assert.equal(resolveActivePartnerName({ ...groupPicker, selectedIds: ['arch'] }), '架构师 · 群');
  assert.equal(resolveActivePartnerName({ ...groupPicker, selectedIds: ['unknown'] }), '伙伴 · 群');
  assert.equal(resolveActivePartnerName({ ...groupPicker, selectedIds: [] }), '群聊');

  picker.onSelectPartner('qa');
  assert.deepEqual(selected, ['qa']);
  groupPicker.onTogglePartner('arch');
  assert.deepEqual(toggled, ['arch']);

  const webUiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const selectorDir = path.join(webUiRoot, 'src/features/model-selector');
  const effortSrc = fs.readFileSync(path.join(selectorDir, 'EffortSlider.tsx'), 'utf8');
  const railSrc = fs.readFileSync(path.join(selectorDir, 'ModelSelectorRail.tsx'), 'utf8');
  const footerSrc = fs.readFileSync(path.join(selectorDir, 'ModelSelectorFooter.tsx'), 'utf8');
  const partnerPageSrc = fs.readFileSync(path.join(selectorDir, 'ModelSelectorPartnerPage.tsx'), 'utf8');
  const itemsSrc = fs.readFileSync(path.join(selectorDir, 'ModelSelectorItems.tsx'), 'utf8');
  const selectorSrc = fs.readFileSync(path.join(selectorDir, 'UnifiedModelSelector.tsx'), 'utf8');
  const selectorCssSrc = fs.readFileSync(path.join(selectorDir, 'modelSelector.css'), 'utf8');
  const heroSrc = fs.readFileSync(path.join(webUiRoot, 'src/features/home/HeroComposer.tsx'), 'utf8');

  // 1. Compact EffortSlider omits text labels (slider-only) while keeping accessibility attributes
  assert.match(effortSrc, /\{!compact \? <span className="mbot-effort-stop__label">\{EFFORT_META\[lvl\]\.short\}<\/span> : null\}/);
  assert.match(effortSrc, /aria-label=\{label\}/);
  assert.match(effortSrc, /title=\{label\}/);
  assert.match(footerSrc, /<EffortSlider\s+compact\b/);

  // 2. Partner page entered via left rail 'partners' item OR footer button right of '+ 配置模型', supporting solo + group mode
  assert.equal(selectorSrc.includes('ModelSelectorPartnerBar'), false);
  assert.match(railSrc, /<RailItemButton rail="partners" active=\{activeRail === 'partners'\} onSelect=\{onSelectRail\}>/);
  assert.match(footerSrc, /<span>\{t\('modelSelector\.configureModels'\)\}<\/span>[\s\S]*data-model-selector-partners-trigger/);
  assert.equal(i18n.t('composer:modelSelector.configureModels'), '配置模型');
  assert.match(footerSrc, /onClick=\{onTogglePartnersPane\}/);
  assert.match(selectorSrc, /s\.isPartnersPane && props\.partnerPicker \? \(\s*<ModelSelectorPartnerPage/);
  assert.match(partnerPageSrc, /data-model-partner-page/);
  assert.match(partnerPageSrc, /partnerPicker\.onTogglePartner\?\.\(id\) : partnerPicker\.onSelectPartner\(id\)/);
  assert.match(partnerPageSrc, /data-partner-mode="solo"/);
  assert.match(partnerPageSrc, /data-partner-mode="group"/);
  assert.match(partnerPageSrc, /data-partner-reply-bar/);

  // 3. Right-aligned popover & compact partner+model trigger pill
  assert.match(selectorSrc, /align\?:\s*'left'\s*\|\s*'right'/);
  assert.match(selectorSrc, /mbot-msel-popover--right/);
  assert.match(selectorCssSrc, /\.mbot-msel-popover--right\s*\{[^}]*left:\s*auto;\s*right:\s*0;/);
  assert.match(itemsSrc, /mbot-msel-trigger__partner/);

  // 4. Selecting a model keeps popover open so user can adjust EffortSlider & Ultracode
  const listSectionStart = selectorSrc.indexOf('function ModelSelectorListSection');
  const listSectionEnd = selectorSrc.indexOf('function ModelSelectorPopover');
  const listSectionSrc = selectorSrc.slice(listSectionStart, listSectionEnd);
  assert.equal(listSectionSrc.includes('closePopover'), false);

  assert.match(heroSrc, /selectedId:\s*selection\.selectedIds\[0\]\s*\?\?\s*'default'/);
  assert.match(heroSrc, /onSelectPartner:\s*selection\.selectSolo/);
  assert.match(heroSrc, /partnerPicker=\{partnerPicker\}/);
});

test('SmartRoute selector entries: buildSmartRouteCatalogEntries, effort stops inheritance, routes/all rail filtering, and route:<id> trigger summary', () => {
  const routes: SmartRouteRecord[] = [{
    id: 'partner-model', name: '伙伴模型', strategy: 'ordered', updatedAt: '2026-12-03T00:00:00Z',
    sources: [
      { engine: 'claude-code', modelId: 'claude-sonnet-4-5', label: '主力 Sonnet', effortLevel: 'high' },
      { engine: 'agy', modelId: 'gemini-2.5-pro', label: '备用 Gemini' },
    ],
  }];
  const models: CatalogModelEntry[] = [
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', engine: 'claude-code', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: true, available: true },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: false, available: true },
  ];
  const fallbackEntries = buildSmartRouteCatalogEntries(routes);
  assert.deepEqual(fallbackEntries[0]?.effortLevels, ['low', 'medium', 'high', 'max']);
  assert.equal(fallbackEntries[0]?.defaultEffort, 'high');

  const entries = buildSmartRouteCatalogEntries(routes, models);
  assert.equal(entries[0]?.id, 'route:partner-model');
  assert.equal(entries[0]?.name, '伙伴模型');
  assert.equal(entries[0]?.engine, 'claude-code');
  assert.equal(entries[0]?.description, '2 个来源 · 按顺序用 · 主力 Sonnet');
  assert.deepEqual(entries[0]?.effortLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(entries[0]?.defaultEffort, 'high');

  assert.deepEqual(filterModelsByRail(models, 'routes', [], [], routes).map((m) => m.id), ['route:partner-model']);
  assert.deepEqual(filterModelsByRail(models, 'all', [], [], routes).map((m) => m.id), ['route:partner-model', 'claude-sonnet-4-5', 'gemini-2.5-pro']);
  assert.equal(resolveRailModelList({ models, rail: 'all', query: '备用 Gemini', favoriteIds: [], recentIds: [], smartRoutes: routes }).items[0]?.id, 'route:partner-model');
  const summary = resolveSelectorTriggerSummary('agy', 'route:partner-model', models, '自动默认', routes);
  assert.equal(summary.displayName, '伙伴模型');
  assert.equal(summary.effectiveEngine, 'claude-code');
  assert.deepEqual(summary.activeModel?.effortLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(resolveSelectorTriggerSummary('agy', 'route:partner-model', models, '自动默认', []).displayName, 'partner-model');

  const selectorSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/features/model-selector/UnifiedModelSelector.tsx'), 'utf8');
  assert.match(selectorSrc, /routeEffort \?\? s\.rawEffortLevel/);
  assert.match(selectorSrc, /onEffortChange=\{\(lvl\) => onChange\(\{ engine: s\.summary\.effectiveEngine, modelId: s\.currentSelectedId, effortLevel: lvl, ultracode: s\.ultra\.activeBadge \}\)\}/);
});
