/**
 * Purpose: Unit, SSR, CSS-token, and AST structural budget tests for Track T168 (A-119) mbot:// protocol & desktop/web handoff.
 * Context: Verifies mbotProtocol, desktopBridge, workbenchLinkChip, OpenInDesktopBanner, DesktopDeepLinkHost, copy-links, Federation, and Settings Web launch.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t168-mbot-protocol-and-web-handoff.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import {
  buildMbotChatProtocolUrl,
  buildMbotInviteProtocolUrl,
  buildMbotOpenProtocolUrl,
  buildMbotSettingsProtocolUrl,
  convertWebLocationToMbotProtocolUrl,
  parseMbotProtocolUrl,
} from '../src/utils/mbotProtocol.ts';
import {
  consumePendingDesktopDeepLink,
  listenDesktopDeepLink,
  openExternalUrl,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';
import {
  extractInternalWorkbenchLinks,
  parseInternalWorkbenchLink,
  removeInternalWorkbenchLinkFromDraft,
} from '../src/utils/workbenchLinkChip.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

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

function createFakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(idx) { return Array.from(map.keys())[idx] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

function isFunctionLikeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  );
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFunctionLikeNode(child)) return;
    if (
      ts.isIfStatement(child) ||
      ts.isConditionalExpression(child) ||
      ts.isForStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child) ||
      ts.isCaseClause(child) ||
      ts.isCatchClause(child)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(child) &&
      (child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('T168 mbot:// protocol codec & namespace isolation', () => {
  it('builds and parses open, chat, settings, invite, and join URLs cleanly', () => {
    assert.equal(buildMbotOpenProtocolUrl(), 'mbot://open');
    assert.deepEqual(parseMbotProtocolUrl('mbot://open'), { kind: 'open' });

    const msgUrl = buildMbotChatProtocolUrl({
      conversationId: 'conv-1',
      messageId: 'msg-2',
      threadId: 'th-3',
    });
    assert.equal(msgUrl, 'mbot://chat/conv-1?msg=msg-2&thread=th-3');
    assert.deepEqual(parseMbotProtocolUrl(msgUrl), {
      kind: 'chat',
      convId: 'conv-1',
      msgId: 'msg-2',
      threadId: 'th-3',
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
    });

    const subUrl = buildMbotChatProtocolUrl({ conversationId: 'conv-1', subagentToolCallId: 'tc-9', threadId: 'th-1' });
    assert.equal(subUrl, 'mbot://chat/conv-1?thread=th-1&subagent=tc-9');
    assert.deepEqual(parseMbotProtocolUrl(subUrl), {
      kind: 'chat',
      convId: 'conv-1',
      msgId: null,
      threadId: 'th-1',
      subagentToolCallId: 'tc-9',
      managedRunId: null,
      isCompanion: false,
    });

    const runUrl = buildMbotChatProtocolUrl({ conversationId: 'conv-1', managedRunId: 'run-7' });
    assert.equal(runUrl, 'mbot://chat/conv-1?run=run-7');
    assert.equal(parseMbotProtocolUrl(runUrl)?.kind, 'chat');

    const procUrl = buildMbotChatProtocolUrl({ conversationId: 'conv-1', processMessageId: 'proc-4' });
    assert.equal(procUrl, 'mbot://chat/conv-1?process=proc-4');
    assert.deepEqual(parseMbotProtocolUrl(procUrl), {
      kind: 'chat',
      convId: 'conv-1',
      msgId: null,
      threadId: null,
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
      process: 'proc-4',
    });

    const compUrl = buildMbotChatProtocolUrl({ conversationId: 'conv-1', isCompanion: true });
    assert.equal(compUrl, 'mbot://chat/conv-1?subagent=companion');
    assert.equal((parseMbotProtocolUrl(compUrl) as { isCompanion?: boolean })?.isCompanion, true);

    assert.equal(buildMbotSettingsProtocolUrl('remote'), 'mbot://settings/remote');
    assert.deepEqual(parseMbotProtocolUrl('mbot://settings/remote'), { kind: 'settings', tab: 'remote' });
    assert.deepEqual(parseMbotProtocolUrl('mbot://settings'), { kind: 'settings', tab: 'general' });

    const inviteUrl = buildMbotInviteProtocolUrl('mbot-fed-v1:abc123');
    assert.equal(inviteUrl, 'mbot://invite/mbot-fed-v1%3Aabc123');
    assert.deepEqual(parseMbotProtocolUrl(inviteUrl), { kind: 'invite', token: 'mbot-fed-v1:abc123' });
    assert.deepEqual(parseMbotProtocolUrl('mbot://join?fedInvite=mbot-fed-v1%3Axyz'), {
      kind: 'invite',
      token: 'mbot-fed-v1:xyz',
    });
  });

  it('strictly rejects mbot://avatar/..., control chars, oversized URLs, and invalid routes', () => {
    assert.equal(parseMbotProtocolUrl('mbot://avatar/icon/bot-1'), null);
    assert.equal(parseMbotProtocolUrl('mbot://avatar'), null);
    assert.equal(parseMbotProtocolUrl('MBOT://AVATAR/anything'), null);
    assert.equal(parseMbotProtocolUrl('mbot://open\n'), null);
    assert.equal(parseMbotProtocolUrl('mbot://chat/conv-1\x00'), null);
    assert.equal(parseMbotProtocolUrl(`mbot://open/${'a'.repeat(2045)}`), null);
    assert.equal(parseMbotProtocolUrl('https://mbot.example.com/chat/conv-1'), null);
    assert.equal(parseMbotProtocolUrl('mbot://chat/'), null);
    assert.equal(parseMbotProtocolUrl('mbot://invite/'), null);
    assert.equal(parseMbotProtocolUrl('mbot://join'), null);
    assert.equal(parseMbotProtocolUrl('mbot://unknown/foo'), null);
  });

  it('converts web locations to canonical mbot:// URLs', () => {
    assert.equal(convertWebLocationToMbotProtocolUrl('/', ''), 'mbot://open');
    assert.equal(convertWebLocationToMbotProtocolUrl('/chat/conv-9', '?msg=m1&thread=t2'), 'mbot://chat/conv-9?msg=m1&thread=t2');
    assert.equal(convertWebLocationToMbotProtocolUrl('/', '?conv=conv-9&run=r1'), 'mbot://chat/conv-9?run=r1');
    assert.equal(convertWebLocationToMbotProtocolUrl('/settings/remote', ''), 'mbot://settings/remote');
    assert.equal(convertWebLocationToMbotProtocolUrl('/partners', ''), 'mbot://settings/partners');
    assert.equal(
      convertWebLocationToMbotProtocolUrl('/', '?fedInvite=mbot-fed-v1:token1'),
      'mbot://invite/mbot-fed-v1%3Atoken1',
    );
  });
});

describe('T168 workbenchLinkChip mbot:// parsing & extraction', () => {
  it('parses mbot://chat links and ignores mbot://avatar sentinels', () => {
    const parsedMsg = parseInternalWorkbenchLink('mbot://chat/conv-1?msg=m-2&thread=t-3');
    assert.deepEqual(parsedMsg, {
      href: 'mbot://chat/conv-1?msg=m-2&thread=t-3',
      convId: 'conv-1',
      msgId: 'm-2',
      threadId: 't-3',
      processMsgId: null,
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
      kindLabel: '消息',
    });

    const parsedComp = parseInternalWorkbenchLink('mbot://chat/conv-1?subagent=companion');
    assert.equal(parsedComp?.kindLabel, '伴生理解');
    assert.equal(parsedComp?.isCompanion, true);

    assert.equal(parseInternalWorkbenchLink('mbot://avatar/icon/bot-1'), null);
    assert.equal(parseInternalWorkbenchLink('mbot://settings/remote'), null);
    assert.equal(parseInternalWorkbenchLink('mbot://open'), null);

    const text = [
      '请查看 mbot://chat/conv-1?msg=m1，或者 [子会话](mbot://chat/conv-2?run=run-8)。',
      '头像 mbot://avatar/icon/bot-1 和 `mbot://chat/conv-ignored` 不应被提取。',
    ].join('\n');
    const links = extractInternalWorkbenchLinks(text);
    assert.deepEqual(links.map((l) => l.href), [
      'mbot://chat/conv-1?msg=m1',
      'mbot://chat/conv-2?run=run-8',
    ]);
    assert.equal(removeInternalWorkbenchLinkFromDraft('参考 mbot://chat/conv-1?msg=m1\n下一步', 'mbot://chat/conv-1?msg=m1'), '参考\n下一步');
  });
});

describe('T168 desktopBridge IPC helpers', () => {
  it('openExternalUrl, consumePendingDesktopDeepLink, and listenDesktopDeepLink enforce validation & Tauri runtime', async () => {
    const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let unlistenCalled = false;
    const emittedHandlers: Array<(event: { payload: string }) => void> = [];
    const tauriWin: DesktopWindowLike = {
      __TAURI__: {
        core: {
          invoke: async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
            invoked.push({ cmd, args });
            if (cmd === 'open_external_url') return true as T;
            if (cmd === 'consume_pending_deep_link') return '  mbot://settings/remote  ' as T;
            return null as T;
          },
        },
        event: {
          listen: async <T,>(_event: string, handler: (event: { payload: T }) => void) => {
            emittedHandlers.push(handler as unknown as (event: { payload: string }) => void);
            return () => { unlistenCalled = true; };
          },
        },
      },
    };
    const browserWin: DesktopWindowLike = { location: { protocol: 'https:', hostname: 'mbot.example.com' } };

    assert.equal(await openExternalUrl('https://mbot.example.com', browserWin), false);
    assert.equal(await openExternalUrl('javascript:alert(1)', tauriWin), false);
    assert.equal(await openExternalUrl('file:///etc/passwd', tauriWin), false);
    assert.equal(await openExternalUrl('http://127.0.0.1:4310/\n', tauriWin), false);
    assert.equal(await openExternalUrl('https://mbot.example.com/chat/c1', tauriWin), true);
    assert.deepEqual(invoked[0], { cmd: 'open_external_url', args: { url: 'https://mbot.example.com/chat/c1' } });

    assert.equal(await consumePendingDesktopDeepLink(browserWin), null);
    assert.equal(await consumePendingDesktopDeepLink(tauriWin), 'mbot://settings/remote');

    assert.equal(await listenDesktopDeepLink(() => {}, browserWin), null);
    const received: string[] = [];
    const unlisten = await listenDesktopDeepLink((url) => received.push(url), tauriWin);
    assert.ok(unlisten);
    emittedHandlers.forEach((fn) => fn({ payload: 'mbot://chat/c1' }));
    assert.deepEqual(received, ['mbot://chat/c1']);
    unlisten();
    assert.equal(unlistenCalled, true);
  });
});

describe('T168 OpenInDesktopBanner & DesktopDeepLinkHost helpers', () => {
  it('evaluates banner visibility, auto-wake gating, storage prefs, and triggerMbotProtocolWake', async () => {
    ensureTsxHooks();
    const {
      WEB_AUTO_WAKE_STORAGE_KEY,
      WEB_BANNER_DISMISSED_KEY,
      readWebAutoWakePreference,
      readWebBannerDismissed,
      shouldAutoWakeDesktopOnLocation,
      shouldShowOpenInDesktopBanner,
      triggerMbotProtocolWake,
      writeWebAutoWakePreference,
      writeWebBannerDismissed,
    } = await import('../src/features/desktop-handoff/OpenInDesktopBanner.tsx');

    assert.equal(shouldShowOpenInDesktopBanner({ isDesktopRuntime: false, viewportWidth: 1280, dismissed: false }), true);
    assert.equal(shouldShowOpenInDesktopBanner({ isDesktopRuntime: true, viewportWidth: 1280, dismissed: false }), false);
    assert.equal(shouldShowOpenInDesktopBanner({ isDesktopRuntime: false, viewportWidth: 768, dismissed: false }), false);
    assert.equal(shouldShowOpenInDesktopBanner({ isDesktopRuntime: false, viewportWidth: 1280, dismissed: true }), false);

    assert.equal(shouldAutoWakeDesktopOnLocation('/', '', true, false), false);
    assert.equal(shouldAutoWakeDesktopOnLocation('/chat/c1', '', false, false), false);
    assert.equal(shouldAutoWakeDesktopOnLocation('/chat/c1', '', true, true), false);
    assert.equal(shouldAutoWakeDesktopOnLocation('/chat/c1', '', true, false), true);
    assert.equal(shouldAutoWakeDesktopOnLocation('/', '?fedInvite=tok1', true, false), true);

    const local = createFakeStorage();
    const session = createFakeStorage();
    assert.equal(readWebAutoWakePreference(local), false);
    writeWebAutoWakePreference(true, local);
    assert.equal(local.getItem(WEB_AUTO_WAKE_STORAGE_KEY), '1');
    assert.equal(readWebAutoWakePreference(local), true);

    assert.equal(readWebBannerDismissed(session), false);
    writeWebBannerDismissed(true, session);
    assert.equal(session.getItem(WEB_BANNER_DISMISSED_KEY), '1');
    assert.equal(readWebBannerDismissed(session), true);

    let clickedHref = '';
    let removed = false;
    const fakeDoc = {
      body: { appendChild: () => {} },
      createElement: () => ({
        href: '',
        style: { display: '' },
        click() { clickedHref = this.href; },
        remove() { removed = true; },
      }),
    } as unknown as Document;
    assert.equal(triggerMbotProtocolWake('mbot://avatar/icon/bot-1', fakeDoc), false);
    assert.equal(triggerMbotProtocolWake('mbot://chat/c1?msg=m1', fakeDoc), true);
    assert.equal(clickedHref, 'mbot://chat/c1?msg=m1');
    assert.equal(removed, true);
  });

  it('routes mbot:// URLs, deduplicates within 300ms, and reads ?fedInvite=', async () => {
    ensureTsxHooks();
    const {
      createDeepLinkDeduplicator,
      readFedInviteFromSearch,
      routeMbotProtocolUrl,
    } = await import('../src/features/desktop-handoff/DesktopDeepLinkHost.tsx');

    const dedup = createDeepLinkDeduplicator(300);
    assert.equal(dedup('mbot://chat/c1', 1000), true);
    assert.equal(dedup('mbot://chat/c1', 1200), false);
    assert.equal(dedup('mbot://chat/c1', 1300), true);
    assert.equal(dedup('mbot://chat/c2', 1350), true);

    assert.equal(readFedInviteFromSearch('?fedInvite=mbot-fed-v1%3Aabc'), 'mbot-fed-v1:abc');
    assert.equal(readFedInviteFromSearch('?conv=c1'), null);

    let openedTab = '';
    let invitedToken = '';
    let chatConv = '';
    const deps = {
      openSettings: (tab: string) => { openedTab = tab; },
      openInviteDialog: (token: string) => { invitedToken = token; },
      navigateChat: (link: { convId: string }) => { chatConv = link.convId; },
    };
    assert.equal(routeMbotProtocolUrl('mbot://avatar/icon/bot-1', deps), 'ignored');
    assert.equal(routeMbotProtocolUrl('mbot://open', deps), 'open');
    assert.equal(routeMbotProtocolUrl('mbot://settings/remote', deps), 'settings');
    assert.equal(openedTab, 'remote');
    assert.equal(routeMbotProtocolUrl('mbot://invite/mbot-fed-v1%3A99', deps), 'invite');
    assert.equal(invitedToken, 'mbot-fed-v1:99');
    assert.equal(routeMbotProtocolUrl('mbot://chat/conv-9?msg=m1', deps), 'chat');
    assert.equal(chatConv, 'conv-9');
  });

  it('renders OpenInDesktopBanner, RemoteNetworkPanel, GeneralSettingsSection, FederationGroupSection, and JoinFederatedGroupDialog via SSR', async () => {
    ensureTsxHooks();
    const [
      { createElement },
      { renderToStaticMarkup },
      { OpenInDesktopBanner },
      { RemoteNetworkPanel },
      { GeneralSettingsSection },
      { FederationGroupSection },
      { JoinFederatedGroupDialog, resolveInviteJoinSource },
      { federationStore },
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/desktop-handoff/OpenInDesktopBanner.tsx'),
      import('../src/features/settings/remote/RemoteNetworkPanel.tsx'),
      import('../src/features/settings/GeneralSettingsSection.tsx'),
      import('../src/features/federation/FederationGroupSection.tsx'),
      import('../src/features/federation/JoinFederatedGroupDialog.tsx'),
      import('../src/features/federation/federationStore.ts'),
    ]);

    const bannerHtml = renderToStaticMarkup(createElement(OpenInDesktopBanner, { forceShow: true }));
    assert.match(bannerHtml, /data-testid="open-in-desktop-banner"/);
    assert.match(bannerHtml, /在 MBot 桌面客户端中打开/);
    assert.match(bannerHtml, /下次打开链接自动唤醒客户端/);
    assert.match(bannerHtml, /继续使用网页版/);

    const remoteBaseProps = {
      portInput: '4310', bindHost: '127.0.0.1' as const, allowedDomains: [], domainDraft: '',
      publicBaseUrl: 'https://mbot.example.com', copiedUrl: false, saving: false, restarting: false,
      networkError: null, networkFeedback: null,
      onPortChange: () => {}, onBindHostChange: () => {}, onDomainDraftChange: () => {},
      onAddDomain: () => {}, onRemoveDomain: () => {}, onPublicBaseUrlChange: () => {},
      onCopyRemoteUrl: () => {}, onSaveNetwork: () => {}, onSaveAndRestart: () => {},
    };
    const remoteBrowserHtml = renderToStaticMarkup(createElement(RemoteNetworkPanel, remoteBaseProps));
    assert.equal(remoteBrowserHtml.includes('data-testid="open-remote-web-ui-btn"'), false);

    const remoteDesktopHtml = renderToStaticMarkup(
      createElement(RemoteNetworkPanel, { ...remoteBaseProps, onOpenWebUrl: () => {} }),
    );
    assert.match(remoteDesktopHtml, /data-testid="open-remote-web-ui-btn"/);
    assert.match(remoteDesktopHtml, /打开网页版/);

    const generalDesktopHtml = renderToStaticMarkup(
      createElement(GeneralSettingsSection, { showDesktopWebLaunch: true, onOpenWebUrl: () => {} }),
    );
    assert.match(generalDesktopHtml, /data-testid="general-open-web-ui-btn"/);
    assert.match(generalDesktopHtml, /打开网页版/);

    const generalBrowserHtml = renderToStaticMarkup(
      createElement(GeneralSettingsSection, { showDesktopWebLaunch: false }),
    );
    assert.equal(generalBrowserHtml.includes('data-testid="general-open-web-ui-btn"'), false);

    assert.deepEqual(resolveInviteJoinSource('mbot://invite/mbot-fed-v1%3Aabc'), { inviteToken: 'mbot-fed-v1:abc' });
    assert.deepEqual(resolveInviteJoinSource('mbot://join?fedInvite=mbot-fed-v1%3Adef'), { inviteToken: 'mbot-fed-v1:def' });
    assert.deepEqual(resolveInviteJoinSource('https://host.example.com/?fedInvite=tok'), {
      inviteUrl: 'https://host.example.com/?fedInvite=tok',
    });

    const dialogHtml = renderToStaticMarkup(
      createElement(JoinFederatedGroupDialog, { open: true, initialInvite: 'mbot-fed-v1:prefill', onClose: () => {} }),
    );
    assert.match(dialogHtml, /data-testid="join-federated-token-input"/);

    federationStore.reset();
    const fedSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/federation/FederationGroupSection.tsx'), 'utf8');
    assert.match(fedSrc, /data-testid="copy-federation-token-btn"/);
    assert.match(fedSrc, /data-testid="copy-federation-url-btn"/);
    assert.match(fedSrc, /federation\.copyInviteUrl/);
    assert.equal(i18n.t('partners:federation.copyInviteUrl'), '复制 mbot:// 链接');
    assert.match(fedSrc, /buildMbotInviteProtocolUrl/);
    void FederationGroupSection;
  });

  it('verifies CSS tokens, zero backdrop-filter, protocol-first copy-links, and AST file/function/complexity budgets', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const handoffCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/desktop-handoff/desktopHandoff.css'), 'utf8');
    assert.equal(/backdrop-filter/i.test(handoffCss), false, 'desktopHandoff.css must not use backdrop-filter');
    for (const match of handoffCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
      assert.ok(definedVars.has(match[1]), `Undefined CSS variable in desktopHandoff.css: ${match[1]}`);
    }

    const copyLinkFiles: Array<{ rel: string; extraRel?: string; toastKey?: string }> = [
      { rel: 'packages/web-ui/src/features/chat/ConversationHeaderBar.tsx', extraRel: 'packages/web-ui/src/features/chat/conversationHeaderActions.ts', toastKey: 'chat:message.copiedMbotLink' },
      { rel: 'packages/web-ui/src/features/chat/MessageActionBar.tsx', toastKey: 'chat:message.copiedMbotLink' },
      { rel: 'packages/web-ui/src/features/sidebar/ConversationRowMenu.tsx', toastKey: 'sidebar:rowMenu.copyLinkSuccess' },
      { rel: 'packages/web-ui/src/features/subagent-columns/SubagentColumnPane.tsx', toastKey: 'workspace:subagent.copiedLinkToast' },
      { rel: 'packages/web-ui/src/features/subagent-columns/CompanionSubagentView.tsx', toastKey: 'workspace:subagent.copiedLinkToast' },
      { rel: 'packages/web-ui/src/features/subagent-columns/ManagedHarnessColumnView.tsx', toastKey: 'workspace:subagent.copiedLinkToast' },
    ];
    for (const item of copyLinkFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, item.rel), 'utf8')
        + (item.extraRel ? '\n' + fs.readFileSync(path.join(REPO_ROOT, item.extraRel), 'utf8') : '');
      assert.match(content, /buildMbotChatProtocolUrl/, `${item.rel} must use buildMbotChatProtocolUrl`);
      if (item.toastKey) {
        assert.ok(content.includes(item.toastKey), `${item.rel} must use i18n key ${item.toastKey}`);
        assert.equal(i18n.t(item.toastKey as never), '已复制 mbot:// 链接');
      } else {
        assert.match(content, /已复制 mbot:\/\/ 链接/, `${item.rel} must show mbot:// copy toast`);
      }
    }

    const rowMenuSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ConversationRowMenu.tsx'), 'utf8');
    assert.match(rowMenuSrc, /openConversationInNewTab/);

    const maxLinesBySuffix: Record<string, number> = {
      'desktopBridge.ts': 490,
      'ConversationHeaderBar.tsx': 493,
      'SubagentColumnPane.tsx': 495,
      'App.tsx': 450,
    };
    const ownedFiles = [
      'packages/web-ui/src/utils/mbotProtocol.ts',
      'packages/web-ui/src/utils/desktopBridge.ts',
      'packages/web-ui/src/utils/workbenchLinkChip.ts',
      'packages/web-ui/src/features/desktop-handoff/OpenInDesktopBanner.tsx',
      'packages/web-ui/src/features/desktop-handoff/DesktopDeepLinkHost.tsx',
      'packages/web-ui/src/features/desktop-handoff/index.ts',
      'packages/web-ui/src/features/chat/ConversationHeaderBar.tsx',
      'packages/web-ui/src/features/chat/MessageActionBar.tsx',
      'packages/web-ui/src/features/sidebar/ConversationRowMenu.tsx',
      'packages/web-ui/src/features/subagent-columns/SubagentColumnPane.tsx',
      'packages/web-ui/src/features/subagent-columns/CompanionSubagentView.tsx',
      'packages/web-ui/src/features/subagent-columns/ManagedHarnessColumnView.tsx',
      'packages/web-ui/src/features/settings/remote/RemoteNetworkPanel.tsx',
      'packages/web-ui/src/features/settings/remote/RemoteAccessSettingsSection.tsx',
      'packages/web-ui/src/features/settings/GeneralSettingsSection.tsx',
      'packages/web-ui/src/features/federation/FederationGroupSection.tsx',
      'packages/web-ui/src/features/federation/JoinFederatedGroupDialog.tsx',
      'packages/web-ui/src/App.tsx',
    ];

    for (const rel of ownedFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.equal(/\/Users\//.test(content), false, `${rel} contains forbidden D7 path`);
      const parts = content.split(/\r?\n/);
      const count = content.endsWith('\n') ? parts.length - 1 : parts.length;
      const base = path.basename(rel);
      const limit = maxLinesBySuffix[base] ?? 500;
      assert.ok(count <= limit, `${rel} exceeds ${limit}L (${count}L)`);

      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkAst = (node: ts.Node): void => {
        assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} must not use enum`);
        if (isFunctionLikeNode(node)) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = endLine - startLine + 1;
          const cc = computeCyclomaticComplexity(node);
          const isCallback = !ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node) && !ts.isVariableDeclaration(node.parent);
          if (!isCallback) {
            assert.ok(fnLines <= 50, `${rel} function exceeds 50L (${fnLines}L at line ${startLine + 1})`);
            assert.ok(cc <= 10, `${rel} function exceeds CC<=10 (CC=${cc} at line ${startLine + 1})`);
          }
        }
        ts.forEachChild(node, checkAst);
      };
      ts.forEachChild(sf, checkAst);
    }
  });
});
