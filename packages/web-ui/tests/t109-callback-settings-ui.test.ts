/**
 * Purpose: Automated unit, API client, SSR, tab-gating, CSS token, and AST budget tests for Track T109 Callback Settings UI.
 * Context: Verifies types/callbacks.ts, types/settings.ts, api/callbackClient.ts, SettingsView 'callbacks' tab, and callbacks/*.tsx.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t109-callback-settings-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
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
  listCallbackDeliveries,
  probeCastorCallback,
  retryCallbackDelivery,
  sendTestCallback,
} from '../src/api/callbackClient.ts';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import {
  buildChannelFromDraft,
  channelToDraft,
  createEmptyChannelDraft,
  formatChannelTargetSummary,
  validateCastorDraft,
} from '../src/features/settings/callbacks/callbackChannelFormModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  DEFAULT_CALLBACK_SETTINGS,
  createDefaultWorkbenchSettings,
  mergeCallbackSettings,
  mergeWorkbenchSettings,
  normalizeCallbackSettings,
  normalizeWorkbenchSettings,
  type CallbackChannelConfig,
  type CallbackDeliveryRecord,
  type SettingsTabId,
} from '../src/types/index.ts';
import {
  LOCAL_SERVER_ID,
  addServerProfile,
  serverProfilesStore,
  setActiveServerId,
} from '../src/store/serverProfilesStore.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

function countCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (
      child !== node &&
      (ts.isFunctionDeclaration(child) || ts.isMethodDeclaration(child) || ts.isFunctionExpression(child) || ts.isArrowFunction(child))
    ) {
      return;
    }
    if (
      ts.isIfStatement(child) ||
      ts.isForStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child) ||
      ts.isCatchClause(child) ||
      ts.isConditionalExpression(child) ||
      (ts.isCaseClause(child) && child.statements.length > 0)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(child)) {
      const op = child.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        cc += 1;
      }
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

class MockSseSource {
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

async function mountRemoteDaemon(url: string, cleanup: (fn: () => void) => void): Promise<void> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, listenPort: 4310 });
    if (pathname === '/api/settings') return jsonOk(createDefaultWorkbenchSettings());
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/claude/providers') return jsonOk({ providers: [], activeProviderId: null });
    return jsonOk([]);
  };
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl(url);
}

describe('Track T109: Task Callback Contracts, API Client, Settings UI & Hygiene', () => {
  it('exposes frozen defaults and normalizes/merges callback settings cleanly', () => {
    assert.deepEqual(DEFAULT_CALLBACK_SETTINGS, {
      enabled: false,
      defaultScope: 'api_mcp_only',
      castor: {
        enabled: false,
        mcpUrl: 'http://127.0.0.1:18961/mcp',
        defaultChatId: null,
        defaultAccountIndex: null,
        autoFallbackOnApiMcp: false,
      },
      channels: [],
    });

    const defaults = createDefaultWorkbenchSettings();
    assert.deepEqual(defaults.callbacks, DEFAULT_CALLBACK_SETTINGS);

    const webhook: CallbackChannelConfig = {
      id: 'cb-feishu',
      name: 'Feishu Hook',
      kind: 'webhook',
      enabled: true,
      url: 'https://hooks.example.com/123',
      headers: { 'X-Token': 'abc' },
    };
    const mcpStdio: CallbackChannelConfig = {
      id: 'cb-local-mcp',
      name: 'Local Notifier',
      kind: 'mcp',
      enabled: false,
      transport: 'stdio',
      command: 'node',
      args: ['notify.mjs'],
      toolName: 'send_done',
      argsTemplate: { msg: '{{summary}}' },
    };

    const merged = mergeWorkbenchSettings(defaults, {
      callbacks: {
        enabled: true,
        defaultScope: 'api_mcp_and_routines',
        castor: { enabled: true, defaultChatId: 'chat_99', defaultAccountIndex: 2, autoFallbackOnApiMcp: true },
        channels: [webhook, mcpStdio],
      },
    });
    const normalized = normalizeWorkbenchSettings(merged);
    assert.equal(normalized.callbacks.enabled, true);
    assert.equal(normalized.callbacks.defaultScope, 'api_mcp_and_routines');
    assert.equal(normalized.callbacks.castor.enabled, true);
    assert.equal(normalized.callbacks.castor.defaultChatId, 'chat_99');
    assert.equal(normalized.callbacks.castor.defaultAccountIndex, 2);
    assert.equal(normalized.callbacks.castor.autoFallbackOnApiMcp, true);
    assert.equal(normalized.callbacks.channels.length, 2);

    const legacy = normalizeCallbackSettings({ enabled: 1, castor: { mcpUrl: '' }, channels: [{ id: '', name: 'bad' }] });
    assert.equal(legacy.enabled, true);
    assert.equal(legacy.castor.mcpUrl, 'http://127.0.0.1:18961/mcp');
    assert.deepEqual(legacy.channels, []);

    const partialCastor = mergeCallbackSettings(normalized.callbacks, { castor: { defaultChatId: null } });
    assert.equal(partialCastor.castor.defaultChatId, null);
    assert.equal(partialCastor.castor.enabled, true);
  });

  it('calls /api/callbacks/* routes with { ok, data } unwrapping and error mapping', async () => {
    const calls: Array<{ url: string; method: string; body?: string; headers: Headers }> = [];
    const sampleDelivery: CallbackDeliveryRecord = {
      id: 'del_1',
      callbackId: 'cb_1',
      channelId: 'castor',
      channelKind: 'castor',
      targetSummary: 'http://127.0.0.1:18961/mcp (chat_1)',
      label: 'T109 Test',
      status: 'delivered',
      responsePreview: 'ok',
      errorMessage: null,
      attempts: 1,
      createdAt: '2026-12-11T20:00:00.000Z',
    };

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined, headers });
      if (url.includes('/api/callbacks/deliveries?') && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, data: { deliveries: [sampleDelivery] } }), { status: 200 });
      }
      if (url.endsWith('/api/callbacks/castor/probe')) {
        return new Response(JSON.stringify({ ok: true, data: { reachable: true, mcpUrl: 'http://127.0.0.1:18961/mcp', chatsCount: 4 } }), { status: 200 });
      }
      if (url.endsWith('/api/callbacks/test')) {
        return new Response(JSON.stringify({ ok: true, data: { delivery: sampleDelivery } }), { status: 200 });
      }
      if (url.endsWith('/api/callbacks/deliveries/del_1/retry')) {
        return new Response(JSON.stringify({ ok: true, data: { delivery: { ...sampleDelivery, attempts: 2 } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }), { status: 404 });
    };

    const deliveries = await listCallbackDeliveries(10, { baseUrl: 'http://127.0.0.1:4310', fetch: mockFetch });
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]!.id, 'del_1');

    const probe = await probeCastorCallback('http://127.0.0.1:18961/mcp', { baseUrl: 'http://127.0.0.1:4310', fetch: mockFetch });
    assert.equal(probe.reachable, true);
    assert.equal(probe.chatsCount, 4);

    const tested = await sendTestCallback({ channel: 'castor', chatId: 'chat_1' }, { baseUrl: 'http://127.0.0.1:4310', fetch: mockFetch });
    assert.equal(tested.status, 'delivered');

    const retried = await retryCallbackDelivery('del_1', { baseUrl: 'http://127.0.0.1:4310', fetch: mockFetch });
    assert.equal(retried.attempts, 2);

    assert.equal(calls[0]!.url, 'http://127.0.0.1:4310/api/callbacks/deliveries?limit=10');
    assert.equal(calls[1]!.headers.get('X-MBot-Caller-Kind'), 'human');

    await assert.rejects(
      () => sendTestCallback({ channel: 'missing' }, {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () => new Response(JSON.stringify({ ok: false, error: { code: 'UNKNOWN_CHANNEL', message: 'Channel not found' } }), { status: 404 }),
      }),
      (err) => err instanceof DaemonApiError && err.code === 'UNKNOWN_CHANNEL' && err.status === 404,
    );
  });

  it('validates Castor settings & extensible channel drafts cleanly', () => {
    assert.equal(validateCastorDraft('not-a-url', '').ok, false);
    assert.equal(validateCastorDraft('http://127.0.0.1:18961/mcp', '-1').ok, false);
    assert.deepEqual(validateCastorDraft('http://127.0.0.1:18961/mcp', '1'), {
      ok: true,
      mcpUrl: 'http://127.0.0.1:18961/mcp',
      defaultAccountIndex: 1,
    });

    const hookBuilt = buildChannelFromDraft(
      { ...createEmptyChannelDraft(), name: 'Build Hook', url: 'https://example.com/hook', headersJson: '{"X-Key":"val"}' },
      [],
    );
    assert.equal(hookBuilt.ok, true);
    if (hookBuilt.ok) {
      assert.equal(hookBuilt.channel.kind, 'webhook');
      assert.equal(formatChannelTargetSummary(hookBuilt.channel), 'https://example.com/hook');
      const roundTrip = channelToDraft(hookBuilt.channel);
      assert.equal(roundTrip.editingId, hookBuilt.channel.id);
      assert.match(roundTrip.headersJson, /X-Key/);
    }

    const mcpBuilt = buildChannelFromDraft(
      {
        ...createEmptyChannelDraft(),
        kind: 'mcp',
        name: 'Custom MCP',
        transport: 'stdio',
        command: 'node',
        argsText: 'server.mjs --fast',
        toolName: 'notify',
        argsTemplateJson: '{"text":"{{summary}}"}',
      },
      [],
    );
    assert.equal(mcpBuilt.ok, true);
    if (mcpBuilt.ok) {
      assert.equal(mcpBuilt.channel.kind, 'mcp');
      assert.equal(formatChannelTargetSummary(mcpBuilt.channel), 'node server.mjs --fast · notify');
    }
  });

  it('mounts 任务回调 tab in SettingsView with pure-client gating and renders all 3 cards + forms', async (t) => {
    ensureTsxHooks();
    serverProfilesStore.reset();
    const prevTab = daemonStore.getState().activeSettingsTab;
    t.after(() => {
      serverProfilesStore.reset();
      daemonStore.setActiveSettingsTab(prevTab);
    });

    const [
      { SettingsView },
      { CallbackSettingsSection },
      { ExtensibleCallbackChannelsCard },
      { CallbackChannelForm },
    ] = await Promise.all([
      import('../src/features/settings/SettingsView.tsx'),
      import('../src/features/settings/callbacks/CallbackSettingsSection.tsx'),
      import('../src/features/settings/callbacks/ExtensibleCallbackChannelsCard.tsx'),
      import('../src/features/settings/callbacks/CallbackChannelForm.tsx'),
    ]);

    const tabId: SettingsTabId = 'callbacks';
    daemonStore.setActiveSettingsTab(tabId);
    const localHtml = renderToStaticMarkup(createElement(SettingsView));
    assert.match(localHtml, /任务回调/);
    assert.match(localHtml, /data-testid="callback-settings-section"/);
    assert.match(localHtml, /data-testid="castor-callback-card"/);
    assert.match(localHtml, /data-testid="extensible-callback-channels-card"/);
    assert.match(localHtml, /data-testid="callback-deliveries-card"/);

    // Pure client without connected remote host hides 任务回调 and redirects to 服务器连接
    const unconnectedPureHtml = renderToStaticMarkup(createElement(SettingsView, { pureClient: true }));
    assert.doesNotMatch(unconnectedPureHtml, />任务回调</);
    assert.doesNotMatch(unconnectedPureHtml, /data-testid="callback-settings-section"/);
    assert.match(unconnectedPureHtml, /data-testid="remote-access-settings-section"/);

    // Connected remote host on pure client restores 任务回调
    const profile = addServerProfile({ name: 'Remote Host', url: 'http://100.64.0.10:4310', password: 'pw' });
    setActiveServerId(profile.id);
    assert.notEqual(LOCAL_SERVER_ID, profile.id);
    const prevBase = daemonStore.getState().daemonBaseUrl;
    await mountRemoteDaemon(profile.url, (fn) => t.after(fn));
    t.after(() => daemonStore.setDaemonBaseUrl(prevBase));
    daemonStore.setActiveSettingsTab('callbacks');
    const connectedPureHtml = renderToStaticMarkup(createElement(SettingsView, { pureClient: true }));
    assert.match(connectedPureHtml, />任务回调</);
    assert.match(connectedPureHtml, /data-testid="callback-settings-section"/);

    const sampleDeliveries: CallbackDeliveryRecord[] = [
      {
        id: 'del_ok',
        callbackId: 'cb_ok',
        channelId: 'castor',
        channelKind: 'castor',
        targetSummary: 'http://127.0.0.1:18961/mcp (chat_1)',
        label: 'Lead Task',
        status: 'delivered',
        attempts: 1,
        createdAt: '2026-12-11T20:01:00.000Z',
      },
      {
        id: 'del_err',
        callbackId: 'cb_err',
        channelId: 'cb-hook',
        channelKind: 'webhook',
        targetSummary: 'https://hooks.example.com/fail',
        label: 'Nightly Run',
        status: 'failed',
        errorMessage: 'HTTP 502 Bad Gateway',
        attempts: 3,
        createdAt: '2026-12-11T20:02:00.000Z',
      },
    ];

    const sectionHtml = renderToStaticMarkup(
      createElement(CallbackSettingsSection, { initialDeliveries: sampleDeliveries }),
    );
    assert.match(sectionHtml, /启用任务完成回调总开关/);
    assert.match(sectionHtml, /启用 Castor 完成回调/);
    assert.match(sectionHtml, /http:\/\/127\.0\.0\.1:18961\/mcp/);
    assert.match(sectionHtml, /仅 API \/ MCP 外部派单/);
    assert.match(sectionHtml, /含定时任务/);
    assert.match(sectionHtml, /API\/MCP 未传参数时自动回退默认 Castor/);
    assert.match(sectionHtml, /检测连接/);
    assert.match(sectionHtml, /发送测试回调/);
    assert.match(sectionHtml, /保存配置/);
    assert.match(sectionHtml, /仅用于任务最终完成回调，不会注入给任何伙伴/);
    assert.match(sectionHtml, /已送达/);
    assert.match(sectionHtml, /失败/);
    assert.match(sectionHtml, /HTTP 502 Bad Gateway/);
    assert.match(sectionHtml, /data-testid="retry-callback-delivery-btn-del_err"/);
    assert.doesNotMatch(sectionHtml, /data-testid="retry-callback-delivery-btn-del_ok"/);

    const channelsHtml = renderToStaticMarkup(
      createElement(ExtensibleCallbackChannelsCard, {
        channels: [
          { id: 'cb-hook', name: 'Webhook 通知', kind: 'webhook', enabled: true, url: 'https://hooks.example.com/a' },
          { id: 'cb-mcp', name: '独立 MCP', kind: 'mcp', enabled: false, transport: 'http', url: 'http://127.0.0.1:9000/mcp', toolName: 'ping' },
        ],
        daemonBaseUrl: '',
        onSaveChannels: async () => {},
        onTestCompleted: () => {},
      }),
    );
    assert.match(channelsHtml, /data-testid="callback-channel-row-cb-hook"/);
    assert.match(channelsHtml, /data-testid="callback-channel-row-cb-mcp"/);
    assert.match(channelsHtml, /Webhook/);
    assert.match(channelsHtml, /MCP \(HTTP\)/);

    const formHtml = renderToStaticMarkup(
      createElement(CallbackChannelForm, {
        draft: { ...createEmptyChannelDraft(), kind: 'mcp', transport: 'stdio' },
        saving: false,
        errorMsg: null,
        onChange: () => {},
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );
    assert.match(formHtml, /data-testid="channel-mcp-command-input"/);
    assert.match(formHtml, /data-testid="channel-mcp-tool-input"/);
    assert.match(formHtml, /data-testid="channel-mcp-template-input"/);
  });

  it('enforces 100% tokens.css variables, zero backdrop-filter/hardcoded colors, <= 500L/<= 260L, CC <= 10, and D7 hygiene', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const callbackCssPath = path.join(WEB_UI_SRC, 'features/settings/callbacks/callbackSettings.css');
    const callbackCss = fs.readFileSync(callbackCssPath, 'utf8');
    const callbackCssNoComments = callbackCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(callbackCssNoComments, /backdrop-filter\s*:/i);
    assert.doesNotMatch(callbackCssNoComments, /#[0-9a-f]{3,8}\b|rgba?\(/i, 'Hardcoded color found in callbackSettings.css');
    const usedVars = [...callbackCss.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)].map((m) => m[1]);
    assert.ok(usedVars.length > 0);
    const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
    assert.deepEqual(undefinedVars, [], `Undefined CSS variables: ${undefinedVars.join(', ')}`);

    const ownedFiles: Array<{ readonly rel: string; readonly maxLines: number; readonly checkCc: boolean }> = [
      { rel: 'src/types/callbacks.ts', maxLines: 260, checkCc: true },
      { rel: 'src/types/settings.ts', maxLines: 500, checkCc: false },
      { rel: 'src/api/callbackClient.ts', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/callbackChannelFormModel.ts', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CastorCallbackRows.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CallbackGlobalCard.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CastorCallbackCard.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CallbackChannelForm.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/ExtensibleCallbackChannelsCard.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CallbackDeliveriesCard.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/CallbackSettingsSection.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/index.ts', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/SettingsView.tsx', maxLines: 500, checkCc: true },
    ];

    for (const { rel, maxLines, checkCc } of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      const lines = content.split('\n').length;
      assert.ok(lines <= maxLines, `${rel} has ${lines}L (> ${maxLines}L)`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TypeScript enum in ${rel}`);
        if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
          assert.fail(`Forbidden constructor parameter property in ${rel}`);
        }
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = endLine - startLine + 1;
          assert.ok(fnLines <= 50, `Function in ${rel}:${startLine + 1} is ${fnLines}L (> 50L)`);
          if (checkCc) {
            const cc = countCyclomaticComplexity(node);
            assert.ok(cc <= 10, `Function in ${rel}:${startLine + 1} has CC=${cc} (> 10)`);
          }
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
