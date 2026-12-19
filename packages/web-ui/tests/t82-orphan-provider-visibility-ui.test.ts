/**
 * Purpose: Comprehensive unit, SSR, CSS-token, and structural guardrail tests for Track T82 Part C (orphan/disconnected provider visibility & 1-click cleanup).
 * Context: Verifies deleted vs disconnected route summaries, inline route offline chips, orphan Claude passive notices, fallback 已失效 badges, and default-mode engine resolution.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t82-orphan-provider-visibility-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test, node:http.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  isFallbackModelAvailable,
  resolveEffectiveDefaultEngine,
  summarizeRouteAvailability,
  type ProviderAvailabilityContext,
} from '../src/features/settings/providerAvailability.ts';
import {
  createEmptyEngineStatus,
  mergePassiveModelsConfig,
  type AgyApiProviderProfile,
  type AntigravityAccountSummary,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type ConversationRecord,
  type SmartRouteRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const CPA_PROVIDER: ClaudeProviderProfile = {
  id: 'cpa-1',
  name: 'CPA Relay',
  providerKind: 'new-api',
  baseUrl: 'https://cpa.example.com',
};

const AGY_API_DISABLED: AgyApiProviderProfile = {
  id: 'agy-api-1',
  name: 'Custom AGY Relay',
  baseUrl: 'https://agy-relay.example.com',
  hasApiKey: true,
  enabled: false,
  models: [{ id: 'custom-gemini', enabled: true }],
  createdAt: '2026-12-08T00:00:00Z',
  updatedAt: '2026-12-08T00:00:00Z',
};

const AGY_ACCOUNT: AntigravityAccountSummary = {
  id: 'agy-acct-1',
  label: 'Primary AGY',
  email: 'dev@example.com',
  fingerprint: 'fp-1',
  subscriptionTier: 'pro',
  paused: false,
  weight: 1,
  concurrencyLimit: null,
  activeLeases: 0,
  status: 'ready',
  verificationRequired: false,
  verificationUrl: null,
  quotaGroups: [],
  quotaUpdatedAt: null,
  cooldownUntil: null,
  lastError: null,
  isDefault: true,
  createdAt: '2026-12-08T00:00:00Z',
  updatedAt: '2026-12-08T00:00:00Z',
};

const ACTIVE_HYDROGEN: CatalogModelEntry = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen',
  engine: 'agy',
  providerName: 'Antigravity',
  isOrchestrator: false,
  effortLevels: ['minimal', 'low', 'medium', 'high'],
  defaultEffort: 'medium',
  supportsUltracode: false,
  available: true,
};

const ACTIVE_CLAUDE_SONNET: CatalogModelEntry = {
  id: 'claude-sonnet-4-5',
  name: 'Claude Sonnet 4.5',
  engine: 'claude-code',
  providerId: 'cpa-1',
  providerName: 'CPA Relay',
  isOrchestrator: false,
  effortLevels: ['low', 'medium', 'high'],
  defaultEffort: 'high',
  supportsUltracode: true,
  available: true,
};

const MIXED_ROUTE: SmartRouteRecord = {
  id: 'partner-model',
  name: '伙伴模型',
  description: '主力路由',
  strategy: 'ordered',
  updatedAt: '2026-12-09T00:00:00Z',
  sources: [
    { engine: 'claude-code', providerId: 'deleted-claude', providerName: 'Ghost Provider', modelId: 'claude-opus-4-6' },
    { engine: 'agy', providerId: 'agy-api-1', providerName: 'Custom AGY Relay', modelId: 'custom-gemini' },
    { engine: 'agy', modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  ],
};

function createFetchStub(payload: {
  routes: readonly SmartRouteRecord[];
  catalog: readonly CatalogModelEntry[];
  claudeProviders: readonly ClaudeProviderProfile[];
  activeClaudeProviderId: string | null;
  agyApiProviders: readonly AgyApiProviderProfile[];
  agyAccounts: readonly AntigravityAccountSummary[];
  defaultStartupModel: string | null;
  defaultHarness?: 'agy' | 'claude-code';
  conversations?: readonly ConversationRecord[];
}) {
  const routesState = [...payload.routes];
  const json = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  return async (input: RequestInfo | URL): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl, 'http://127.0.0.1:8787').pathname;
    if (pathname === '/api/health') {
      return json({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 });
    }
    if (pathname === '/api/settings') {
      return json({ defaultHarness: payload.defaultHarness ?? 'claude-code', defaultStartupModel: payload.defaultStartupModel, updatedAt: '2026-12-09T00:00:00Z' });
    }
    if (pathname === '/api/models/routes') return json({ routes: routesState });
    if (pathname === '/api/models/catalog') {
      return json({ models: payload.catalog, agyModes: [], fetchedAt: '2026-12-09T00:00:00Z', fromCache: true });
    }
    if (pathname === '/api/engines/claude/providers') {
      return json({ providers: payload.claudeProviders, activeProviderId: payload.activeClaudeProviderId });
    }
    if (pathname === '/api/engines/antigravity/api-providers') return json({ providers: payload.agyApiProviders });
    if (pathname === '/api/engines/antigravity/accounts') {
      return json({
        strategy: 'least-busy',
        defaultAccountId: payload.agyAccounts[0]?.id ?? null,
        accounts: payload.agyAccounts,
        browserLogin: { running: false, startedAt: null, stage: null, lastError: null },
      });
    }
    if (pathname === '/api/engines/status') {
      return json({
        agy: { ...createEmptyEngineStatus('agy'), loggedIn: true, authSource: 'default' },
        claude: createEmptyEngineStatus('claude-code'),
      });
    }
    if (pathname === '/api/conversations') return json(payload.conversations ?? []);
    if (pathname === '/api/messages' || pathname.endsWith('/messages')) {
      return json({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null });
    }
    return json([]);
  };
}

describe('Track T82 Part C: Orphan & disconnected provider visibility', () => {
  it('DoD 1: summarizeRouteAvailability distinguishes 供应商已删除 vs 已断开 vs mixed 已删除 / 已断开', () => {
    const deletedOnlyCtx: ProviderAvailabilityContext = {
      claudeProviders: [],
      activeClaudeProviderId: null,
      agyAccounts: [AGY_ACCOUNT],
      agyApiProviders: [],
    };
    const deletedSummary = summarizeRouteAvailability(
      [MIXED_ROUTE.sources[0]!, MIXED_ROUTE.sources[2]!],
      deletedOnlyCtx,
    );
    assert.deepEqual(deletedSummary, {
      availableCount: 1,
      offlineCount: 1,
      deletedCount: 1,
      disconnectedCount: 0,
      totalCount: 2,
      summaryLabel: '1/2 可用 · 1 供应商已删除',
    });

    const disconnectedOnlyCtx: ProviderAvailabilityContext = {
      claudeProviders: [CPA_PROVIDER],
      activeClaudeProviderId: null,
      agyAccounts: [AGY_ACCOUNT],
    };
    const disconnectedSummary = summarizeRouteAvailability(
      [{ engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-sonnet-4-5' }, MIXED_ROUTE.sources[2]!],
      disconnectedOnlyCtx,
    );
    assert.deepEqual(disconnectedSummary, {
      availableCount: 1,
      offlineCount: 1,
      deletedCount: 0,
      disconnectedCount: 1,
      totalCount: 2,
      summaryLabel: '1/2 可用 · 1 已断开',
    });

    const mixedCtx: ProviderAvailabilityContext = {
      claudeProviders: [CPA_PROVIDER],
      activeClaudeProviderId: 'cpa-1',
      agyAccounts: [AGY_ACCOUNT],
      agyApiProviders: [AGY_API_DISABLED],
    };
    const mixedSummary = summarizeRouteAvailability(MIXED_ROUTE.sources, mixedCtx);
    assert.deepEqual(mixedSummary, {
      availableCount: 1,
      offlineCount: 2,
      deletedCount: 1,
      disconnectedCount: 1,
      totalCount: 3,
      summaryLabel: '1/3 可用 · 1 已删除 / 1 已断开',
    });
  });

  it('DoD 2: RouteRowItem visibly renders offline strip with 供应商已删除/已停用 + 移除 button, and SmartRouteEditor keeps orphan sources removable while excluding unavailable picker candidates', async () => {
    ensureTsxHooks();
    const [{ RouteRowItem }, { SmartRouteEditor }] = await Promise.all([
      import('../src/features/settings/SmartRoutesDetailPane.tsx'),
      import('../src/features/settings/SmartRouteEditor.tsx'),
    ]);

    const mixedCtx: ProviderAvailabilityContext = {
      claudeProviders: [CPA_PROVIDER],
      activeClaudeProviderId: null,
      agyAccounts: [AGY_ACCOUNT],
      agyApiProviders: [AGY_API_DISABLED],
    };

    const rowHtml = renderToStaticMarkup(
      createElement(RouteRowItem, {
        route: MIXED_ROUTE,
        availabilityCtx: mixedCtx,
        catalog: [ACTIVE_HYDROGEN],
        claudeProviders: [CPA_PROVIDER],
        agyApiProviders: [AGY_API_DISABLED],
        onEdit: () => undefined,
        onRemoveSource: () => undefined,
      }),
    );
    assert.equal(rowHtml.includes('data-testid="route-offline-sources"'), true);
    assert.equal(rowHtml.includes('供应商已删除'), true);
    assert.equal(rowHtml.includes('已停用'), true);
    assert.equal(rowHtml.includes('claude-opus-4-6'), true);
    assert.equal(rowHtml.includes('custom-gemini'), true);
    assert.equal(rowHtml.includes('data-testid="route-remove-offline-source-btn"'), true);
    assert.equal(rowHtml.includes('1/3 可用 · 1 已删除 / 1 已断开'), true);

    const healthyHtml = renderToStaticMarkup(
      createElement(RouteRowItem, {
        route: { ...MIXED_ROUTE, sources: [MIXED_ROUTE.sources[2]!] },
        availabilityCtx: mixedCtx,
        catalog: [ACTIVE_HYDROGEN],
        onEdit: () => undefined,
      }),
    );
    assert.equal(healthyHtml.includes('data-testid="route-offline-sources"'), false);

    const editorHtml = renderToStaticMarkup(
      createElement(SmartRouteEditor, {
        open: true,
        editingRoute: MIXED_ROUTE,
        catalog: [
          ACTIVE_HYDROGEN,
          ACTIVE_CLAUDE_SONNET,
          { ...ACTIVE_HYDROGEN, id: 'disabled-agy', name: 'Disabled AGY', enabled: false },
          { ...ACTIVE_HYDROGEN, id: 'unavailable-agy', name: 'Unavailable AGY', available: false },
          { ...ACTIVE_HYDROGEN, id: 'custom-gemini', name: 'Custom AGY Relay Model', providerId: 'agy-api-1' },
        ],
        providers: [CPA_PROVIDER],
        activeProviderId: null,
        agyAccounts: [AGY_ACCOUNT],
        agyApiProviders: [AGY_API_DISABLED],
        agyStatus: { ...createEmptyEngineStatus('agy'), loggedIn: true, authSource: 'default' },
        onClose: () => undefined,
        onSaved: () => undefined,
        onDeleted: () => undefined,
      }),
    );
    const [selectedSection = '', pickerSection = ''] = editorHtml.split('从可用模型中添加来源');
    // Existing unavailable sources stay visibly rendered and removable
    assert.equal(selectedSection.includes('Ghost Provider'), true);
    assert.equal(selectedSection.includes('供应商已删除'), true);
    assert.equal(selectedSection.includes('移除 claude-opus-4-6'), true);
    // CatalogSourcePicker excludes disabled, unavailable, disconnected claude, and disabled AGY API models
    assert.equal(pickerSection.includes('Gemini 4 Hydrogen'), true);
    assert.equal(pickerSection.includes('Claude Sonnet 4.5'), false);
    assert.equal(pickerSection.includes('Disabled AGY'), false);
    assert.equal(pickerSection.includes('Unavailable AGY'), false);
    assert.equal(pickerSection.includes('Custom AGY Relay Model'), false);
  });

  it('DoD 3: OrphanPassiveModelNotice & SmartRoutesPassiveControls show 1-click 清除 when !showClaude and lingering claude-code model exists, hiding when empty or inherit', async () => {
    ensureTsxHooks();
    const [{ DefaultPassiveModelsRow, PartnerPassiveModelsBar }, { hasOrphanClaudePassiveModel, OrphanPassiveModelNotice }] = await Promise.all([
      import('../src/features/settings/SmartRoutesPassiveControls.tsx'),
      import('../src/features/settings/OrphanPassiveModelNotice.tsx'),
    ]);

    assert.equal(hasOrphanClaudePassiveModel('fable'), true);
    assert.equal(hasOrphanClaudePassiveModel('inherit'), false);
    assert.equal(hasOrphanClaudePassiveModel('  '), false);
    assert.equal(hasOrphanClaudePassiveModel(null), false);

    let clearedDefault: string | null | undefined = 'fable';
    const defaultOrphanHtml = renderToStaticMarkup(
      createElement(DefaultPassiveModelsRow, {
        passiveModels: { agy: 'flash', 'claude-code': 'fable' },
        catalog: [ACTIVE_HYDROGEN],
        saving: false,
        showClaude: false,
        onChangeAgy: () => undefined,
        onChangeClaude: (next: string | null) => { clearedDefault = next; },
      }),
    );
    assert.equal(defaultOrphanHtml.includes('data-testid="orphan-claude-passive-row"'), true);
    assert.equal(defaultOrphanHtml.includes('Claude 被动模型 (fable) · 供应商已不可用（不会执行）'), true);
    assert.equal(defaultOrphanHtml.includes('>清除</button>'), true);

    const defaultInheritHtml = renderToStaticMarkup(
      createElement(DefaultPassiveModelsRow, {
        passiveModels: { agy: 'flash', 'claude-code': 'inherit' },
        catalog: [ACTIVE_HYDROGEN],
        saving: false,
        showClaude: false,
        onChangeAgy: () => undefined,
        onChangeClaude: () => undefined,
      }),
    );
    assert.equal(defaultInheritHtml.includes('data-testid="orphan-claude-passive-row"'), false);

    const partnerOrphanHtml = renderToStaticMarkup(
      createElement(PartnerPassiveModelsBar, {
        partnerName: 'Arch',
        passiveModels: { 'claude-code': 'haiku' },
        globalDefaultPassive: null,
        catalog: [ACTIVE_HYDROGEN],
        disabled: false,
        showClaude: false,
        onChangeAgy: () => undefined,
        onChangeClaude: () => undefined,
      }),
    );
    assert.equal(partnerOrphanHtml.includes('data-testid="orphan-claude-passive-row"'), true);
    assert.equal(partnerOrphanHtml.includes('Claude 被动模型 (haiku) · 供应商已不可用（不会执行）'), true);

    const partnerEmptyHtml = renderToStaticMarkup(
      createElement(PartnerPassiveModelsBar, {
        partnerName: 'Arch',
        passiveModels: null,
        globalDefaultPassive: null,
        catalog: [ACTIVE_HYDROGEN],
        disabled: false,
        showClaude: false,
        onChangeAgy: () => undefined,
        onChangeClaude: () => undefined,
      }),
    );
    assert.equal(partnerEmptyHtml.includes('data-testid="orphan-claude-passive-row"'), false);

    // Invoke clear handler directly & verify mergePassiveModelsConfig clears claude-code
    const noticeNode = OrphanPassiveModelNotice({
      value: 'fable',
      onClear: () => { clearedDefault = null; },
    });
    const clearBtn = (noticeNode.props as { children: Array<{ props?: { onClick?: () => void } }> }).children[1];
    clearBtn?.props?.onClick?.();
    assert.equal(clearedDefault, null);
    assert.deepEqual(mergePassiveModelsConfig({ agy: 'flash', 'claude-code': 'fable' }, { 'claude-code': null }), {
      agy: 'flash',
      'claude-code': null,
    });
  });

  it('DoD 4: PartnerModelSubpage FallbackSelectedList tags unavailable fallback models with 已失效 while keeping × remove button', async () => {
    ensureTsxHooks();
    const { FallbackChainCard, FallbackSelectedList } = await import('../src/features/partners/PartnerModelSubpage.tsx');

    const ctx: ProviderAvailabilityContext = {
      claudeProviders: [],
      activeClaudeProviderId: null,
      agyAccounts: [AGY_ACCOUNT],
    };
    const offlineRoute: SmartRouteRecord = {
      id: 'offline-route',
      name: '失效路由',
      strategy: 'ordered',
      updatedAt: '2026-12-09T00:00:00Z',
      sources: [{ engine: 'claude-code', providerId: 'missing', modelId: 'claude-opus-4-6' }],
    };

    assert.equal(isFallbackModelAvailable('gemini-4-hydrogen', [ACTIVE_HYDROGEN], [offlineRoute], ctx), true);
    assert.equal(isFallbackModelAvailable('deleted-claude-model', [ACTIVE_HYDROGEN], [offlineRoute], ctx), false);
    assert.equal(isFallbackModelAvailable('claude-sonnet-4-5', [ACTIVE_HYDROGEN, ACTIVE_CLAUDE_SONNET], [offlineRoute], ctx), false);
    assert.equal(isFallbackModelAvailable('route:offline-route', [ACTIVE_HYDROGEN], [offlineRoute], ctx), false);

    const listHtml = renderToStaticMarkup(
      createElement(FallbackSelectedList, {
        fallbackModels: ['gemini-4-hydrogen', 'deleted-claude-model', 'route:offline-route'],
        locked: false,
        catalog: [ACTIVE_HYDROGEN],
        smartRoutes: [offlineRoute],
        availabilityCtx: ctx,
        onRemove: () => undefined,
      }),
    );
    assert.equal((listHtml.match(/data-testid="fallback-invalid-badge"/g) ?? []).length, 2);
    assert.equal((listHtml.match(/已失效/g) ?? []).length, 2);
    assert.equal(listHtml.includes('移除备选模型 Gemini 4 Hydrogen'), true);
    assert.equal(listHtml.includes('移除备选模型 deleted-claude-model'), true);
    assert.equal(listHtml.includes('移除备选模型 ✨ 失效路由'), true);

    // FallbackSuggestChips excludes unavailable and disconnected claude models
    const chainHtml = renderToStaticMarkup(
      createElement(FallbackChainCard, {
        fallbackModels: ['deleted-claude-model'],
        primaryModel: '',
        locked: false,
        catalog: [
          ACTIVE_HYDROGEN,
          ACTIVE_CLAUDE_SONNET,
          { ...ACTIVE_HYDROGEN, id: 'offline-agy', name: 'Offline AGY', available: false },
        ],
        smartRoutes: [offlineRoute],
        availabilityCtx: ctx,
        onChange: () => undefined,
      }),
    );
    assert.equal(chainHtml.includes('Gemini 4 Hydrogen'), true);
    assert.equal(chainHtml.includes('Claude Sonnet 4.5'), false);
    assert.equal(chainHtml.includes('Offline AGY'), false);
  });

  it('DoD 5: ModelSelectorRail hides unavailable claude-code rail unless engineFilter=claude-code, and UnifiedModelSelector + ComposerBar resolve default-mode Smart Route engine to agy', async () => {
    ensureTsxHooks();
    const [
      { daemonStore },
      { ModelSelectorRail },
      { UnifiedModelSelector },
      { ComposerBar },
    ] = await Promise.all([
      import('../src/store/daemonStore.ts'),
      import('../src/features/model-selector/ModelSelectorRail.tsx'),
      import('../src/features/model-selector/UnifiedModelSelector.tsx'),
      import('../src/features/composer/ComposerBar.tsx'),
    ]);

    const agyFirstRoute: SmartRouteRecord = {
      id: 'partner-model',
      name: '伙伴模型',
      strategy: 'ordered',
      updatedAt: '2026-12-09T00:00:00Z',
      sources: [
        { engine: 'claude-code', providerId: 'deleted-cpa', modelId: 'claude-opus-4-6' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
      ],
    };

    const resolvedEngine = resolveEffectiveDefaultEngine({
      defaultStartupModel: 'route:partner-model',
      smartRoutes: [agyFirstRoute],
      availabilityCtx: { claudeProviders: [], activeClaudeProviderId: null, agyAccounts: [AGY_ACCOUNT] },
      fallbackHarness: 'claude-code',
    });
    assert.equal(resolvedEngine, 'agy');

    const fallbackEngineNoHijack = resolveEffectiveDefaultEngine({
      defaultStartupModel: null,
      smartRoutes: [],
      availabilityCtx: { claudeProviders: [], activeClaudeProviderId: null, agyAccounts: [AGY_ACCOUNT] },
      fallbackHarness: 'claude-code',
    });
    assert.equal(fallbackEngineNoHijack, 'claude-code');

    const explicitGlobalAgy = resolveEffectiveDefaultEngine({
      defaultStartupModel: null,
      defaultHarness: 'agy',
      smartRoutes: [],
      availabilityCtx: { claudeProviders: [], activeClaudeProviderId: null, agyAccounts: [AGY_ACCOUNT] },
      fallbackHarness: 'claude-code',
    });
    assert.equal(explicitGlobalAgy, 'agy');

    const conv: ConversationRecord = {
      id: 'conv-default-route',
      kind: 'dm',
      title: '默认模式对话',
      replyMode: 'lead',
      cwd: '/repo/demo',
      keepAlive: true,
      archivedAt: null,
      members: [{ conversationId: 'conv-default-route', partnerId: 'arch', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-09T00:00:00Z',
      updatedAt: '2026-12-09T00:00:00Z',
    };

    const prevFetch = globalThis.fetch;
    const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
    class IdleEventSource {
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
    Object.defineProperty(globalThis, 'EventSource', { value: IdleEventSource, configurable: true });
    globalThis.fetch = createFetchStub({
      routes: [agyFirstRoute],
      catalog: [ACTIVE_HYDROGEN],
      claudeProviders: [],
      activeClaudeProviderId: null,
      agyApiProviders: [],
      agyAccounts: [AGY_ACCOUNT],
      defaultStartupModel: 'route:partner-model',
      conversations: [conv],
    }) as typeof globalThis.fetch;

    try {
      await daemonStore.setDaemonBaseUrl('http://127.0.0.1:8787');
      await Promise.all([
        daemonStore.hydrateSettings(),
        daemonStore.refreshSmartRoutes(),
        daemonStore.refreshModelsCatalog(true),
        daemonStore.loadClaudeProviders(),
        daemonStore.loadAgyApiProviders(),
        daemonStore.loadAntigravityAccounts?.(),
        daemonStore.refreshEnginesStatus(),
      ]);

      // ModelSelectorRail: hides claude-code even when activeRail='claude-code' when !claudeAvailable
      const railHiddenHtml = renderToStaticMarkup(
        createElement(ModelSelectorRail, {
          activeRail: 'claude-code',
          engineFilter: 'all',
          onSelectRail: () => undefined,
        }),
      );
      assert.equal(railHiddenHtml.includes('data-rail-item="claude-code"'), false);
      assert.equal(railHiddenHtml.includes('data-rail-item="agy"'), true);

      // ModelSelectorRail: shows claude-code ONLY when engineFilter === 'claude-code'
      const railForcedHtml = renderToStaticMarkup(
        createElement(ModelSelectorRail, {
          activeRail: 'claude-code',
          engineFilter: 'claude-code',
          onSelectRail: () => undefined,
        }),
      );
      assert.equal(railForcedHtml.includes('data-rail-item="claude-code"'), true);

      // UnifiedModelSelector: default mode with stale engine='claude-code' resolves to Antigravity
      const selectorHtml = renderToStaticMarkup(
        createElement(UnifiedModelSelector, {
          engine: 'claude-code',
          modelId: null,
          inheritTriggerLabel: '默认 · ✨ 伙伴模型',
          onChange: () => undefined,
        }),
      );
      assert.match(selectorHtml, /mbot-msel-trigger__engine[^>]*>智能路由</);
      assert.ok(selectorHtml.includes('默认 · ✨ 伙伴模型'));
      assert.equal(selectorHtml.includes('Claude'), false);

      // ComposerBar: default-mode conversation shows Smart Route label & Antigravity instead of stale Claude Code
      const composerHtml = renderToStaticMarkup(
        createElement(ComposerBar, {
          conversationId: conv.id,
          threadId: null,
        }),
      );
      assert.equal(composerHtml.includes('默认 · ✨ 伙伴模型'), true);
      assert.equal(composerHtml.includes('Antigravity'), true);
    } finally {
      daemonStore.disconnectSse();
      globalThis.fetch = prevFetch;
      if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
      else Reflect.deleteProperty(globalThis, 'EventSource');
    }
  });

  it('T82b: ComposerBar & UnifiedModelSelector display「模型不可用」instead of Antigravity when defaultStartupModel is unavailable direct Claude custom model, 0-source route, or defaultHarness=claude-code', async () => {
    const { resolveDefaultModeAvailability } = await import('../src/features/settings/providerAvailability.ts');
    const { UnifiedModelSelector } = await import('../src/features/model-selector/UnifiedModelSelector.tsx');
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');
    const { daemonStore } = await import('../src/store/daemonStore.ts');

    const disabledRelay: ClaudeProviderProfile = {
      ...CPA_PROVIDER,
      models: [{ id: 'deepseek-v4.1-flash-free', enabled: true }],
      modelSlots: { defaultModel: 'mimo-v2.6-flash-free' },
    };
    const deadRoute: SmartRouteRecord = {
      id: 'dead-route',
      name: '全部失效路由',
      strategy: 'ordered',
      updatedAt: '2026-12-09T00:00:00Z',
      sources: [{ engine: 'claude-code', providerId: 'deleted-cc', modelId: 'claude-sonnet-4-6' }],
    };
    const ctx = {
      claudeProviders: [disabledRelay],
      activeClaudeProviderId: null,
      agyAccounts: [AGY_ACCOUNT],
      agyApiProviders: [],
    };

    // Pure contract assertions
    assert.deepEqual(
      resolveDefaultModeAvailability({ defaultStartupModel: 'deepseek-v4.1-flash-free', defaultHarness: 'agy', smartRoutes: [deadRoute], catalog: [ACTIVE_HYDROGEN], availabilityCtx: ctx }),
      { available: false, engine: 'claude-code', reasonLabel: '模型不可用' },
    );
    assert.deepEqual(
      resolveDefaultModeAvailability({ defaultStartupModel: 'route:dead-route', defaultHarness: 'agy', smartRoutes: [deadRoute], catalog: [ACTIVE_HYDROGEN], availabilityCtx: ctx }),
      { available: false, engine: 'claude-code', reasonLabel: '模型不可用' },
    );
    assert.deepEqual(
      resolveDefaultModeAvailability({ defaultStartupModel: null, defaultHarness: 'claude-code', smartRoutes: [], catalog: [ACTIVE_HYDROGEN], availabilityCtx: ctx }),
      { available: false, engine: 'claude-code', reasonLabel: '模型不可用' },
    );

    const conv: ConversationRecord = {
      id: 'conv-t82b-unavail',
      kind: 'dm',
      title: '不可用默认对话',
      replyMode: 'lead',
      cwd: '/repo/demo',
      keepAlive: true,
      archivedAt: null,
      members: [{ conversationId: 'conv-t82b-unavail', partnerId: 'arch', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-09T00:00:00Z',
      updatedAt: '2026-12-09T00:00:00Z',
    };

    const prevFetch = globalThis.fetch;
    const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
    class IdleEventSource {
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
    Object.defineProperty(globalThis, 'EventSource', { value: IdleEventSource, configurable: true });

    const hydrateWith = async (defaultStartupModel: string | null, defaultHarness: 'agy' | 'claude-code') => {
      globalThis.fetch = createFetchStub({
        routes: [deadRoute],
        catalog: [ACTIVE_HYDROGEN],
        claudeProviders: [disabledRelay],
        activeClaudeProviderId: null,
        agyApiProviders: [],
        agyAccounts: [AGY_ACCOUNT],
        defaultStartupModel,
        defaultHarness,
        conversations: [conv],
      }) as typeof globalThis.fetch;
      await daemonStore.setDaemonBaseUrl('http://127.0.0.1:8787');
      await Promise.all([
        daemonStore.hydrateSettings(),
        daemonStore.refreshSmartRoutes(),
        daemonStore.refreshModelsCatalog(true),
        daemonStore.loadClaudeProviders(),
        daemonStore.loadAgyApiProviders(),
        daemonStore.loadAntigravityAccounts?.(),
        daemonStore.refreshEnginesStatus(),
      ]);
    };

    try {
      // 1) Disabled Claude custom model (deepseek-v4.1-flash-free) under defaultHarness='agy'
      await hydrateWith('deepseek-v4.1-flash-free', 'agy');
      const selCustomHtml = renderToStaticMarkup(createElement(UnifiedModelSelector, { engine: 'claude-code', modelId: null, onChange: () => undefined }));
      assert.equal(selCustomHtml.includes('模型不可用'), true);
      assert.equal(selCustomHtml.includes('Antigravity'), false);
      const compCustomHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: conv.id, threadId: null }));
      assert.equal(compCustomHtml.includes('模型不可用'), true);
      assert.equal(compCustomHtml.includes('Antigravity'), false);

      // 2) Dead Smart Route (0 available sources) under defaultHarness='agy'
      await hydrateWith('route:dead-route', 'agy');
      const selDeadHtml = renderToStaticMarkup(createElement(UnifiedModelSelector, { engine: 'agy', modelId: null, onChange: () => undefined }));
      assert.equal(selDeadHtml.includes('模型不可用'), true);
      assert.equal(selDeadHtml.includes('Antigravity'), false);
      const compDeadHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: conv.id, threadId: null }));
      assert.equal(compDeadHtml.includes('模型不可用'), true);
      assert.equal(compDeadHtml.includes('Antigravity'), false);

      // 3) Empty defaultStartupModel with defaultHarness='claude-code'
      await hydrateWith(null, 'claude-code');
      const compCcHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: conv.id, threadId: null }));
      assert.equal(compCcHtml.includes('模型不可用'), true);
      assert.equal(compCcHtml.includes('Antigravity'), false);
    } finally {
      daemonStore.disconnectSse();
      globalThis.fetch = prevFetch;
      if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
      else Reflect.deleteProperty(globalThis, 'EventSource');
    }
  });

  it('Guardrails: CSS tokens exist in tokens.css and all owned non-test files stay <= 500 lines', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
    const definedTokens = new Set(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));

    for (const relCss of [
      'src/features/settings/smartRoutes.css',
      'src/features/partners/partnerModel.css',
    ]) {
      const cssContent = fs.readFileSync(path.join(WEB_UI_ROOT, relCss), 'utf8');
      for (const m of cssContent.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
        assert.ok(definedTokens.has(m[1]!), `${relCss} references undefined CSS token ${m[1]}`);
      }
    }

    for (const relFile of [
      'src/features/settings/providerAvailability.ts',
      'src/features/settings/SmartRoutesDetailPane.tsx',
      'src/features/settings/SmartRoutesPassiveControls.tsx',
      'src/features/settings/OrphanPassiveModelNotice.tsx',
      'src/features/settings/SmartRoutesDefaultsSection.tsx',
      'src/features/settings/SmartRouteEditor.tsx',
      'src/features/settings/smartRoutes.css',
      'src/features/partners/PartnerModelSubpage.tsx',
      'src/features/partners/partnerModel.css',
      'src/features/model-selector/UnifiedModelSelector.tsx',
      'src/features/model-selector/ModelSelectorRail.tsx',
      'src/features/composer/ComposerBar.tsx',
    ]) {
      const text = fs.readFileSync(path.join(WEB_UI_ROOT, relFile), 'utf8');
      const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= 500, `${relFile} exceeds 500 lines (${lines})`);
    }
  });
});
