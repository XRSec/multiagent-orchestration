/**
 * Purpose: Automated unit, SSR, optimistic rollback, CSS token, and AST budget tests for Track T110 Frontend.
 * Context: Verifies Feishu Webhook card, ConversationNotificationSection on Group & DM, sidebar mute sync, and CSS/line budgets.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t110-feishu-and-chat-notifications-ui.test.ts`.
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
import { getConversationMuted } from '../src/features/sidebar/conversationRowActions.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  CONVERSATION_NOTIFICATION_LEVELS,
  mergeCallbackSettings,
  normalizeCallbackChannel,
  normalizeCallbackSettings,
  resolveConversationNotificationConfig,
  type CallbackChannelConfig,
  type ConversationNotificationConfig,
  type ConversationRecord,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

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

function makeConv(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const id = overrides.id ?? 'conv-t110-1';
  const kind = overrides.kind ?? 'group';
  return {
    id,
    kind,
    title: kind === 'group' ? 'T110 研发群' : '与 Alpha 对话',
    replyMode: kind === 'group' ? 'lead' : 'all',
    cwd: '/repo/t110',
    keepAlive: true,
    members: kind === 'group'
      ? [
          { conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
          { conversationId: id, partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
        ]
      : [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-11T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
    ...overrides,
  };
}

function makePartners(): RegisteredPartnerRecord[] {
  return [
    {
      partnerId: 'alpha',
      name: 'Alpha',
      description: 'Lead',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha-a',
      updatedAt: '2026-12-11T00:00:00Z',
    },
    {
      partnerId: 'beta',
      name: 'Beta',
      description: 'Spec',
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha-b',
      updatedAt: '2026-12-11T00:00:00Z',
    },
  ];
}

describe('Track T110: Feishu Webhook Channel & Per-Chat Notification UI', () => {
  it('normalizes feishu_webhook channels and resolves 3-tier conversation notification configs + sidebar mute', () => {
    assert.deepEqual(CONVERSATION_NOTIFICATION_LEVELS, ['all', 'alerts_only', 'muted']);

    const feishu = normalizeCallbackChannel({
      id: ' feishu-dev ',
      name: ' 开发进度群 ',
      kind: 'feishu_webhook',
      enabled: true,
      webhookUrl: ' https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789 ',
      secret: '  sec-xyz  ',
    });
    assert.deepEqual(feishu, {
      id: 'feishu-dev',
      name: '开发进度群',
      kind: 'feishu_webhook',
      enabled: true,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789',
      secret: 'sec-xyz',
    });

    const feishuNoSecret = normalizeCallbackChannel({
      id: 'feishu-plain',
      name: 'Plain Bot',
      kind: 'feishu_webhook',
      enabled: false,
      webhookUrl: 'https://open.larksuite.com/open-apis/bot/v2/hook/xyz',
      secret: '   ',
    });
    assert.equal(feishuNoSecret?.kind, 'feishu_webhook');
    assert.equal('secret' in (feishuNoSecret ?? {}), false);
    assert.equal(normalizeCallbackChannel({ id: 'bad', name: 'Bad', kind: 'feishu_webhook', webhookUrl: '  ' }), null);

    const normalized = normalizeCallbackSettings({
      enabled: true,
      channels: [
        feishu,
        { id: 'cb-hook', name: 'Hook', kind: 'webhook', enabled: true, url: 'https://example.com/h' },
      ],
    });
    assert.equal(normalized.channels.length, 2);
    const merged = mergeCallbackSettings(normalized, { channels: normalized.channels });
    assert.equal(merged.channels[0]?.kind, 'feishu_webhook');

    assert.deepEqual(resolveConversationNotificationConfig(undefined), { level: 'all', outboundChannelIds: [] });
    assert.deepEqual(resolveConversationNotificationConfig({ muted: true }), { level: 'muted', outboundChannelIds: [] });
    assert.deepEqual(
      resolveConversationNotificationConfig({
        muted: true,
        notifications: { level: 'alerts_only', outboundChannelIds: [' feishu-dev ', 'castor', 'feishu-dev', ''] },
      }),
      { level: 'alerts_only', outboundChannelIds: ['feishu-dev', 'castor'] },
    );
    assert.deepEqual(resolveConversationNotificationConfig({ notifications: { level: 'invalid' }, muted: true }), {
      level: 'muted',
      outboundChannelIds: [],
    });

    assert.equal(getConversationMuted(makeConv({ meta: { notifications: { level: 'muted' } } })), true);
    assert.equal(getConversationMuted(makeConv({ meta: { notifications: { level: 'alerts_only' }, muted: true } })), false);
    assert.equal(getConversationMuted(makeConv({ meta: { notifications: { level: 'all' } } })), false);
    assert.equal(getConversationMuted(makeConv({ meta: { muted: true } })), true);
  });

  it('renders FeishuWebhookCard in CallbackSettingsSection without duplicating in ExtensibleCallbackChannelsCard', async () => {
    ensureTsxHooks();
    const [
      { CallbackSettingsSection },
      { FeishuWebhookCard, maskWebhookUrl, mergeFeishuChannel },
      { ExtensibleCallbackChannelsCard },
    ] = await Promise.all([
      import('../src/features/settings/callbacks/CallbackSettingsSection.tsx'),
      import('../src/features/settings/callbacks/FeishuWebhookCard.tsx'),
      import('../src/features/settings/callbacks/ExtensibleCallbackChannelsCard.tsx'),
    ]);

    assert.equal(
      maskWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef'),
      'https://open.feishu.cn/...90abcdef',
    );

    const channels: CallbackChannelConfig[] = [
      {
        id: 'feishu-dev',
        name: '开发进度群',
        kind: 'feishu_webhook',
        enabled: true,
        webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef',
        secret: 'sec-123',
      },
      {
        id: 'cb-hook',
        name: '自定义 Hook',
        kind: 'webhook',
        enabled: true,
        url: 'https://hooks.example.com/done',
      },
    ];

    const merged = mergeFeishuChannel(channels, {
      id: 'feishu-ops',
      name: '运维群',
      kind: 'feishu_webhook',
      enabled: false,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/ops987654321',
    });
    assert.deepEqual(merged.map((c) => c.id), ['cb-hook', 'feishu-dev', 'feishu-ops']);

    const feishuHtml = renderToStaticMarkup(
      createElement(FeishuWebhookCard, {
        channels,
        daemonBaseUrl: '',
        onSaveChannels: async () => {},
        onTestCompleted: () => {},
      }),
    );
    assert.match(feishuHtml, /data-testid="feishu-webhook-card"/);
    assert.match(feishuHtml, /仅单向发送完成\/异常卡片，不接入双向 IM，不注入伙伴工具/);
    assert.match(feishuHtml, /data-testid="feishu-channel-row-feishu-dev"/);
    assert.match(feishuHtml, /已加签/);
    assert.match(feishuHtml, /发送测试卡片/);
    assert.doesNotMatch(feishuHtml, /cb-hook/);

    const extOnlyFeishuHtml = renderToStaticMarkup(
      createElement(ExtensibleCallbackChannelsCard, {
        channels: [channels[0]!],
        daemonBaseUrl: '',
        onSaveChannels: async () => {},
        onTestCompleted: () => {},
      }),
    );
    assert.doesNotMatch(extOnlyFeishuHtml, /feishu-dev/);
    assert.match(extOnlyFeishuHtml, /暂未配置扩展回调通道/);

    const sectionHtml = renderToStaticMarkup(createElement(CallbackSettingsSection, { initialDeliveries: [] }));
    const castorIdx = sectionHtml.indexOf('data-testid="castor-callback-card"');
    const feishuIdx = sectionHtml.indexOf('data-testid="feishu-webhook-card"');
    const extIdx = sectionHtml.indexOf('data-testid="extensible-callback-channels-card"');
    assert.ok(castorIdx >= 0 && feishuIdx > castorIdx && extIdx > feishuIdx);
  });

  it('renders ConversationNotificationSection in GroupSettingsDrawer and DmNotificationButton on DM headers with optimistic rollback', async (t) => {
    ensureTsxHooks();
    const prevFetch = globalThis.fetch;
    const prevEs = (globalThis as { EventSource?: unknown }).EventSource;
    const prevBase = daemonStore.getState().daemonBaseUrl;
    const prevSettings = daemonStore.getState().settings;
    let currentSettings = prevSettings;
    class MockEs {
      readyState = 1;
      addEventListener(): void {}
      close(): void { this.readyState = 2; }
    }
    (globalThis as { EventSource?: unknown }).EventSource = MockEs;
    globalThis.fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/health') return new Response(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 } }), { status: 200 });
      if (pathname === '/api/settings' && init?.method === 'PUT') {
        const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        currentSettings = { ...currentSettings, callbacks: (body.callbacks as typeof currentSettings.callbacks) ?? currentSettings.callbacks };
        return new Response(JSON.stringify({ ok: true, data: currentSettings }), { status: 200 });
      }
      if (pathname === '/api/settings') return new Response(JSON.stringify({ ok: true, data: currentSettings }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200 });
    };
    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
    t.after(async () => {
      await daemonStore.saveSettings({ callbacks: prevSettings.callbacks }).catch(() => null);
      daemonStore.disconnectSse();
      await daemonStore.setDaemonBaseUrl(prevBase).catch(() => null);
      daemonStore.disconnectSse();
      globalThis.fetch = prevFetch;
      if (prevEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = prevEs;
    });

    const [
      { ConversationNotificationSection, commitConversationNotificationConfig },
      { DmNotificationButton },
      { GroupSettingsDrawer },
      { ConversationHeaderBar },
    ] = await Promise.all([
      import('../src/features/chat/ConversationNotificationSection.tsx'),
      import('../src/features/chat/DmNotificationButton.tsx'),
      import('../src/features/chat/GroupSettingsDrawer.tsx'),
      import('../src/features/chat/ConversationHeaderBar.tsx'),
    ]);

    await daemonStore.saveSettings({
      callbacks: {
        enabled: true,
        defaultScope: 'api_mcp_only',
        castor: { enabled: false, mcpUrl: 'http://127.0.0.1:18961/mcp', defaultChatId: null, defaultAccountIndex: null, autoFallbackOnApiMcp: false },
        channels: [],
      },
    });
    const dmConv = makeConv({ id: 'conv-dm-1', kind: 'dm' });
    const emptyChannelsHtml = renderToStaticMarkup(createElement(ConversationNotificationSection, { conversation: dmConv }));
    assert.match(emptyChannelsHtml, /data-testid="conversation-notification-section"/);
    assert.match(emptyChannelsHtml, /全部通知/);
    assert.match(emptyChannelsHtml, /仅异常与确认/);
    assert.match(emptyChannelsHtml, /免打扰/);
    assert.match(emptyChannelsHtml, /暂未启用任何外部推送通道/);
    assert.match(emptyChannelsHtml, /data-testid="conv-notif-goto-callbacks"/);

    await daemonStore.saveSettings({
      callbacks: {
        enabled: true,
        defaultScope: 'api_mcp_only',
        castor: { enabled: true, mcpUrl: 'http://127.0.0.1:18961/mcp', defaultChatId: null, defaultAccountIndex: null, autoFallbackOnApiMcp: false },
        channels: [
          { id: 'feishu-dev', name: '开发进度群', kind: 'feishu_webhook', enabled: true, webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc' },
          { id: 'cb-disabled', name: 'Disabled Hook', kind: 'webhook', enabled: false, url: 'https://example.com/off' },
        ],
      },
    });

    const groupConv = makeConv({
      id: 'conv-grp-1',
      kind: 'group',
      meta: { notifications: { level: 'alerts_only', outboundChannelIds: ['feishu-dev'] } },
    });
    const groupDrawerHtml = renderToStaticMarkup(
      createElement(GroupSettingsDrawer, { open: true, docked: true, conversation: groupConv, partners: makePartners(), onClose: () => {} }),
    );
    const notifIdx = groupDrawerHtml.indexOf('data-testid="conversation-notification-section"');
    const dangerIdx = groupDrawerHtml.indexOf('data-testid="group-settings-danger-zone"');
    assert.ok(notifIdx > 0 && dangerIdx > notifIdx);
    assert.match(groupDrawerHtml, /data-testid="conv-notif-channel-castor"/);
    assert.match(groupDrawerHtml, /data-testid="conv-notif-channel-feishu-dev"/);
    assert.doesNotMatch(groupDrawerHtml, /conv-notif-channel-cb-disabled/);

    const dmHeaderHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: dmConv }));
    assert.match(dmHeaderHtml, /data-testid="dm-notification-btn"/);
    assert.doesNotMatch(dmHeaderHtml, /data-testid="group-settings-trigger"/);

    const groupHeaderHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: groupConv }));
    assert.match(groupHeaderHtml, /data-testid="group-settings-trigger"/);
    assert.doesNotMatch(groupHeaderHtml, /data-testid="dm-notification-btn"/);

    const mutedDmHtml = renderToStaticMarkup(
      createElement(DmNotificationButton, { conversation: makeConv({ kind: 'dm', meta: { notifications: { level: 'muted' } } }) }),
    );
    assert.match(mutedDmHtml, /aria-label="消息通知：免打扰"/);

    const boundDmHtml = renderToStaticMarkup(
      createElement(DmNotificationButton, { conversation: makeConv({ kind: 'dm', meta: { notifications: { level: 'all', outboundChannelIds: ['feishu-dev'] } } }) }),
    );
    assert.match(boundDmHtml, /mbot-dm-notif-dot/);

    const applied: ConversationNotificationConfig[] = [];
    const errors: string[] = [];
    const prevCfg: ConversationNotificationConfig = { level: 'all', outboundChannelIds: [] };
    const nextCfg: ConversationNotificationConfig = { level: 'muted', outboundChannelIds: ['feishu-dev'] };
    const okFail = await commitConversationNotificationConfig({
      conversationId: 'conv-dm-1',
      prevConfig: prevCfg,
      nextConfig: nextCfg,
      applyLocal: (cfg) => { applied.push(cfg); },
      setSaving: () => {},
      updateMeta: async () => { throw new Error('network timeout'); },
      notifyError: (msg) => { errors.push(msg); },
    });
    assert.equal(okFail, false);
    assert.deepEqual(applied, [nextCfg, prevCfg]);
    assert.deepEqual(errors, ['network timeout']);
  });

  it('enforces tokens.css variables, zero backdrop-filter/hardcoded colors, line budgets, <= 50L functions, CC <= 10, and D7 hygiene', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const relCss of [
      'features/settings/callbacks/callbackSettings.css',
      'features/chat/conversationNotification.css',
    ]) {
      const cssText = fs.readFileSync(path.join(WEB_UI_SRC, relCss), 'utf8');
      const noComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(noComments, /backdrop-filter\s*:/i, `backdrop-filter forbidden in ${relCss}`);
      assert.doesNotMatch(noComments, /#[0-9a-f]{3,8}\b|rgba?\(/i, `Hardcoded color found in ${relCss}`);
      const usedVars = [...cssText.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)].map((m) => m[1]);
      assert.ok(usedVars.length > 0);
      const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
      assert.deepEqual(undefinedVars, [], `Undefined CSS variables in ${relCss}: ${undefinedVars.join(', ')}`);
    }

    const ownedFiles: Array<{ readonly rel: string; readonly maxLines: number; readonly checkCc: boolean }> = [
      { rel: 'src/types/callbacks.ts', maxLines: 260, checkCc: true },
      { rel: 'src/types/phase7.ts', maxLines: 500, checkCc: true },
      { rel: 'src/features/settings/callbacks/FeishuWebhookCard.tsx', maxLines: 180, checkCc: true },
      { rel: 'src/features/settings/callbacks/CallbackSettingsSection.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/ExtensibleCallbackChannelsCard.tsx', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/callbackChannelFormModel.ts', maxLines: 260, checkCc: true },
      { rel: 'src/features/settings/callbacks/index.ts', maxLines: 260, checkCc: true },
      { rel: 'src/features/chat/ConversationNotificationSection.tsx', maxLines: 160, checkCc: true },
      { rel: 'src/features/chat/DmNotificationButton.tsx', maxLines: 90, checkCc: true },
      { rel: 'src/features/chat/GroupSettingsDrawer.tsx', maxLines: 425, checkCc: true },
      { rel: 'src/features/chat/ConversationHeaderBar.tsx', maxLines: 495, checkCc: true },
      { rel: 'src/features/sidebar/conversationRowActions.ts', maxLines: 500, checkCc: true },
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
