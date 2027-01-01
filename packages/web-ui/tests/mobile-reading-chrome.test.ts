/** Purpose: Verify phone reading state, input protection, compact tasks and layout isolation.
 * Context: Pure Node state transitions, React SSR and stylesheet contracts.
 * Usage: node --test tests/mobile-reading-chrome.test.ts */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  computeReadingModeState, getMobileReadingState, resetMobileReadingScope, resolveMobileComposerClearance,
  setMobileComposerCollapsed, shouldCollapseMobileComposer, syncMobileReadingScroll, type MobileComposerCollapseInput,
} from '../src/features/chat/mobileReadingModeStore.ts';
import type { ActivePartnerTurn, ConversationRecord, PermissionTicketRecord } from '../src/types/index.ts';
import { ensureTsxHooks } from './registerTsxHooks.ts';

ensureTsxHooks();
const { daemonStore } = await import('../src/store/daemonStore.ts');
const { LiveRunningTasksHeaderTrigger } = await import('../src/features/chat/LiveRunningTasksIndicator.tsx');
const { i18n, initUiI18n } = await import('../src/i18n/index.ts');
initUiI18n();
const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const metrics = (distance: number, extent = 1000) => ({ scrollHeight: 600 + extent, scrollTop: extent - distance, clientHeight: 600 });

test('reading mode crosses only at 120 and 40 px, including fractional scroll positions and elastic overscroll', () => {
  let reading = false;
  for (const distance of [0, 40, 41, 80, 119, 119.99]) {
    reading = computeReadingModeState(reading, metrics(distance));
    assert.equal(reading, false);
  }
  for (const distance of [120, 700, 119, 80, 41, 40.01]) {
    reading = computeReadingModeState(reading, metrics(distance));
    assert.equal(reading, true);
  }
  for (const distance of [40, 0, -50]) assert.equal(computeReadingModeState(true, metrics(distance)), false);
});

test('short timelines cannot enter reading, and shrinking to 80 px of overflow clears it', () => {
  for (const extent of [-20, 0, 80, 120, 160]) assert.equal(computeReadingModeState(false, metrics(extent, extent)), false);
  assert.equal(computeReadingModeState(true, metrics(80, 80)), false);
  assert.equal(computeReadingModeState(true, metrics(81, 81)), true);
  assert.equal(computeReadingModeState(false, metrics(120, 161)), true);
});

test('each composer blocker independently keeps editing controls available while running turns still collapse', () => {
  const idle: MobileComposerCollapseInput = {
    isMobile: true, isReadingMode: true, isFocused: false, manuallyExpanded: false,
    hasDraft: false, hasAttachments: false, hasReplyQuote: false, hasEditTarget: false,
    hasDiffComments: false, hasPendingPermission: false, hasOpenPopover: false,
  };
  assert.equal(shouldCollapseMobileComposer(idle), true);
  assert.equal(shouldCollapseMobileComposer({ ...idle, hasRunningTurns: true }), true);
  for (const key of Object.keys(idle) as (keyof MobileComposerCollapseInput)[]) {
    assert.equal(shouldCollapseMobileComposer({ ...idle, [key]: !idle[key] }), false, key);
  }
});

test('resolveMobileComposerClearance adapts to queue/draft height and freezes while collapsed in reading mode', () => {
  assert.equal(resolveMobileComposerClearance(126, 0, false), 138);
  assert.equal(resolveMobileComposerClearance(172, 138, false), 184);
  assert.equal(resolveMobileComposerClearance(340, 184, false), 352);
  // Collapsing composer in reading mode must not shrink stream clearance (prevents scroll oscillation).
  assert.equal(resolveMobileComposerClearance(62, 184, true), 184);
  // Expanding queue tray even while collapsed still grows clearance so bottom text is never covered.
  assert.equal(resolveMobileComposerClearance(240, 184, true), 252);
  // Exiting collapse re-syncs to live expanded height.
  assert.equal(resolveMobileComposerClearance(126, 252, false), 138);
});

test('main scopes retain stable snapshots inside the dead band and never share collapse state', t => {
  const a = 'a::root', b = 'b::root';
  t.after(() => { resetMobileReadingScope(a, false); resetMobileReadingScope(b, false); });
  resetMobileReadingScope(a, true);
  setMobileComposerCollapsed(a, true);
  const before = getMobileReadingState(a);
  assert.deepEqual(before, { readingMode: true, composerCollapsed: true });
  syncMobileReadingScroll(a, metrics(80));
  assert.equal(getMobileReadingState(a), before);
  setMobileComposerCollapsed(b, true);
  assert.deepEqual(getMobileReadingState(b), { readingMode: false, composerCollapsed: false });
  syncMobileReadingScroll(b, metrics(120));
  assert.deepEqual(getMobileReadingState(b), { readingMode: true, composerCollapsed: false });
  syncMobileReadingScroll(a, metrics(40));
  assert.deepEqual(getMobileReadingState(a), { readingMode: false, composerCollapsed: false });
  assert.equal(getMobileReadingState(b).readingMode, true);
});

test('compact task trigger renders only the count plus icon while retaining title, accessible label and shortcut', t => {
  const ticket: PermissionTicketRecord = {
    requestId: 'pending-1', daemonSessionId: 'session', conversationId: 'main', threadId: null,
    partnerId: 'alice', toolName: 'read_file', summary: 'Review file', options: [], status: 'pending', createdAt: '2026-01-01T00:00:00Z',
  };
  const state = daemonStore.getState();
  const saved = state.permissionsByConv;
  t.after(() => { state.permissionsByConv = saved; });
  state.permissionsByConv = { main: [ticket, { ...ticket, requestId: 'pending-2' }] };
  const render = (compact: boolean) => renderToStaticMarkup(createElement(LiveRunningTasksHeaderTrigger, {
    conversationId: 'main', activeThreadId: null, compact,
  }));
  const compact = render(true);
  const full = render(false);
  assert.match(compact, /mbot-live-tasks-header-btn--compact/);
  assert.match(compact, /mbot-live-tasks-attn-icon/);
  assert.equal(compact.replace(/<[^>]+>/g, ''), '2');
  assert.ok(compact.includes(`aria-label="${i18n.t('chat:liveTasks.headerAria', { count: 2 })}"`));
  assert.equal(compact.match(/title="[^"]+"/)?.[0], full.match(/title="[^"]+"/)?.[0]);
  assert.ok(full.includes(i18n.t('chat:liveTasks.attentionOnly', { count: 2 })));
  assert.doesNotMatch(full, /header-btn--compact/);
});

test('running work gets a single inline counter on mobile and no inline trigger on desktop', async t => {
  const { ConversationHeaderBar } = await import('../src/features/chat/ConversationHeaderBar.tsx');
  const { MobileNavContext } = await import('../src/features/sidebar/mobileNavContext.ts');
  const state = daemonStore.getState();
  const saved = state.activeTurnsByScope;
  t.after(() => { state.activeTurnsByScope = saved; });
  const conversation: ConversationRecord = {
    id: 'main', kind: 'dm', title: 'Main', cwd: '.', keepAlive: true, replyMode: 'all', createdAt: 'now', updatedAt: 'now',
    members: [{ conversationId: 'main', partnerId: 'alice', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  };
  const running: ActivePartnerTurn = {
    conversationId: 'main', threadId: null, partnerId: 'alice', daemonSessionId: 'ds', turnId: 'turn',
    status: 'running', textBuffer: '', thinkingBuffer: '', startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:01Z',
    toolCallOrder: ['cmd'], toolCalls: { cmd: { toolCallId: 'cmd', canonicalName: 'run_command', kind: 'native',
      toolName: 'run_command', arguments: { Description: 'Read data' }, status: 'running' } },
  };
  state.activeTurnsByScope = { 'main::root': { alice: running } };
  const render = (isMobile: boolean) => renderToStaticMarkup(createElement(MobileNavContext.Provider, {
    value: { isMobile, mobileSidebarOpen: false, openMobileSidebar() {}, closeMobileSidebar() {}, toggleMobileSidebar() {} },
  }, createElement(ConversationHeaderBar, { conversation })));
  const mobile = render(true);
  assert.equal(mobile.match(/data-testid="live-tasks-header-trigger"/g)?.length, 1);
  assert.match(mobile, /mbot-conv-header__right[\s\S]*header-btn--compact[\s\S]*mbot-live-tasks-spin[\s\S]*header-btn__label">1</);
  assert.doesNotMatch(render(false), /live-tasks-header-trigger/);
});

test('only the mobile conversation header replaces the floating trigger', () => {
  const app = source('App.tsx');
  assert.match(app, /!isMobile \? <div className="mbot-live-tasks-header-dock" data-has-conv="true"/);
  assert.match(app, /data-has-conv="false" data-hub-maximized="false"/);
  assert.match(app, /data-has-conv="true" data-hub-maximized="true"/);
  assert.match(source('features/chat/ConversationHeaderBar.tsx'), /mbot-conv-header__right[\s\S]+h\.isMobile \? <LiveRunningTasksHeaderTrigger [^>]* compact \/>/);
  const css = source('features/chat/liveRunningTasks.css');
  assert.doesNotMatch(css, /margin-bottom:\s*44px/);
  assert.match(css, /\.mbot-live-tasks-header-btn--compact\s*\{[^}]*height: 28px;[^}]*tabular-nums/);
  assert.match(css, /\.mbot-live-tasks-popover--down\s*\{[^}]*safe-area-inset-top, 0px\) \+ 6px\)/);
});

test('the main composer floats over a constant scroll viewport and only controls move', () => {
  const css = source('styles/mobileReadingChrome.css');
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /\.mbot-shell__composer\s*\{[^}]*position: absolute;[^}]*bottom: 0;[^}]*pointer-events: none;/);
  assert.match(css, /\.mbot-shell__composer-inner\s*\{[^}]*pointer-events: auto;/);
  assert.match(css, /\.mbot-chat-stream:not\(\.mbot-chat-stream--compact\)\s*\{[^}]*padding-top: 10px;[^}]*padding-bottom: var\(--mbot-mobile-composer-clearance, calc\(134px \+ env\(safe-area-inset-bottom, 0px\)\)\)/);
  assert.equal(css.match(/padding-bottom:/g)?.length, 1);
  assert.match(css, /--mbot-composer-ease:\s*cubic-bezier\(0\.32, 0\.72, 0, 1\)/);
  assert.match(css, /\.mbot-composer-editor-slot\s*\{[^}]*display: grid;[^}]*grid-template-rows: 1fr;/);
  assert.match(css, /\.mbot-composer-box--mobile-collapsed\s*\{[^}]*padding: 7px 12px;[^}]*gap: 0;/);
  assert.match(css, /\.mbot-composer-box--mobile-collapsed \.mbot-composer-editor-slot\s*\{[^}]*grid-template-rows: 0fr;/);
  assert.match(css, /\.mbot-composer-box--mobile-collapsed \.mbot-composer-rich-editor\s*\{[^}]*opacity: 0;[^}]*transform: translateY\(-4px\);/);
  assert.match(css, /\.mbot-composer-box--mobile-collapsed \.mbot-composer-rich-editor \.ProseMirror p\.is-editor-empty:first-child::before\s*\{[^}]*opacity: 0;/);
  assert.doesNotMatch(css, /flex-direction:\s*row/);
  assert.doesNotMatch(css, /\.mbot-composer-footer\s*\{[^}]*max-width:\s*50%/);
  assert.match(css, /\.mbot-chat-scroll-bottom-btn[^{]*\{[^}]*position: absolute;[^}]*bottom: calc\(var\(--mbot-mobile-composer-live-h/);
  assert.doesNotMatch(css, /\.mbot-chat-scroll-bottom-btn[^{]*\{[^}]*transition:[^;]*\bbottom\b/);
  assert.match(css, /data-composer-collapsed='true'[^{}]*\.mbot-chat-scroll-bottom-btn[^{}]*\{[^}]*bottom: calc\(var\(--mbot-mobile-composer-live-h/);
  assert.match(css, /\.mbot-live-tasks-bottom-anchor\s*\{[^}]*bottom: calc\(100% \+ 10px\)/);
  assert.match(css, /data-reading-mode='true'[^{}]*:not\(:last-child\)[^{}]*:not\(:focus-within\)[^{}]*:not\(\.mbot-msg-actions--menu-open\)[^{]*\{[^}]*opacity: 0;[^}]*pointer-events: none/);
  assert.match(css, /\.mbot-virtual-row:last-child \.mbot-msg-actions,[^{}]*:focus-within[^{}]*\.mbot-msg-actions--menu-open\s*\{[^}]*opacity: 1;/);
  assert.doesNotMatch(css, /backdrop-filter\s*:[^;]*blur\(/i);
});

test('scope restoration and tap-to-focus stay limited to the root composer', () => {
  const scroll = source('features/chat/useStreamPaginationScroll.ts');
  assert.match(scroll, /readingScope = isThread \? null : scopeKey/);
  assert.match(scroll, /if \(!isThread\) resetMobileReadingScope\(scopeKey, !initial.stickToBottom\)/);
  const hook = source('features/composer/useMobileReadingComposer.ts');
  assert.match(hook, /phone && !props.compact && props.threadId === null/);
  assert.match(hook, /setExpanded\(true\)[\s\S]+requestComposerFocus\(scope\)/);
  assert.match(hook, /isInteractiveControlTarget/);
  assert.match(hook, /if \(!readingMode\) setExpanded\(false\)/);
  assert.match(hook, /hasDraft: state\.draft\.trim\(\)\.length > 0/);
  assert.match(hook, /isEditableFocusTarget/);
  assert.match(hook, /hasPendingPermission: Boolean\(state.activePendingPermission\)/);
  assert.match(source('features/composer/ComposerBar.tsx'), /data-mobile-collapsed=\{collapsed \? 'true' : undefined\}/);
  assert.match(source('features/composer/ComposerBar.tsx'), /className="mbot-composer-editor-slot"/);
  assert.doesNotMatch(source('features/composer/ComposerBar.tsx'), /mbot-reading-compose-trigger/);
});


const dm: ConversationRecord = {
  id: 'dm-header', kind: 'dm', title: 'Track T192: Long conversation title', cwd: '.',
  keepAlive: true, replyMode: 'all', createdAt: 'now', updatedAt: 'now',
  members: [{ conversationId: 'dm-header', partnerId: 'alice', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
};
const group: ConversationRecord = {
  ...dm, kind: 'group', members: [...dm.members, { ...dm.members[0], partnerId: 'bob', role: 'specialist', position: 1 }],
};
const { ConversationHeaderBar, MoreMenuDropdown } = await import('../src/features/chat/ConversationHeaderBar.tsx');
const { DmNotificationSheetPopover } = await import('../src/features/chat/DmNotificationButton.tsx');
const { MobileNavContext } = await import('../src/features/sidebar/mobileNavContext.ts');

function renderHeader(conversation: ConversationRecord, isMobile: boolean) {
  return renderToStaticMarkup(createElement(MobileNavContext.Provider, {
    value: { isMobile, mobileSidebarOpen: false, openMobileSidebar() {}, closeMobileSidebar() {}, toggleMobileSidebar() {} },
  }, createElement(ConversationHeaderBar, { conversation })));
}

function renderMore(conversation: ConversationRecord, mobile = true, child = false) {
  return renderToStaticMarkup(createElement(MoreMenuDropdown, {
    conversation, onClose() {}, onRename() {}, onTrash() {}, onPermanentDelete() {},
    onOpenDmNotifications: mobile ? () => {} : undefined,
    activeSubagentEntry: child ? {
      paneId: 'subagent:call', conversationId: conversation.id, threadId: null, rootToolCallId: 'call',
      pathToolCallIds: ['call'], depth: 1, roleLabel: 'worker', harness: 'agy', kind: 'subagent',
    } : null,
  }));
}

test('desktop retains its bell and mobile places only non-default signals on the overflow button', () => {
  const more = (html: string) => html.match(/<button[^>]*data-testid="conversation-more-menu-btn"[^>]*>.*?<\/button>/)?.[0] ?? '';
  assert.match(renderHeader(dm, false), /data-testid="dm-notification-btn"/);
  assert.doesNotMatch(renderHeader(dm, true), /dm-notification-btn|mbot-dm-notif-dot/);
  for (const meta of [{ muted: true }, { notifications: { level: 'muted' } },
    { notifications: { level: 'alerts_only' } }, { notifications: { level: 'all', outboundChannelIds: ['castor'] } }] satisfies ConversationRecord['meta'][]) {
    const mobile = renderHeader({ ...dm, meta }, true);
    assert.doesNotMatch(mobile, /dm-notification-btn/);
    assert.match(more(mobile), /mbot-dm-notif-dot/);
    assert.doesNotMatch(more(renderHeader({ ...dm, meta }, false)), /mbot-dm-notif-dot/);
    assert.doesNotMatch(renderHeader({ ...group, meta }, true), /dm-notification-btn|mbot-dm-notif-dot/);
  }
});

test('mobile DM notifications follow search and precede archive or restore, never leaking into group or child menus', () => {
  for (const conv of [dm, { ...dm, archivedAt: 'now' }, { ...dm, trashedAt: 'now' }]) {
    const html = renderMore(conv);
    const find = html.indexOf('more-menu-find-in-chat');
    const notifications = html.indexOf('more-menu-dm-notifications');
    const divider = html.indexOf('mbot-header-more-menu__divider');
    const archive = html.indexOf(conv.trashedAt ? 'more-menu-restore' : 'more-menu-archive');
    const remove = html.indexOf(conv.trashedAt ? 'more-menu-permanent-delete' : 'more-menu-trash');
    assert.ok(find > 0 && find < notifications && notifications < divider && divider < archive && archive < remove);
    assert.ok(html.includes(i18n.t('chat:header.dmNotifications')));
  }
  for (const html of [renderMore(dm, false), renderMore(group), renderMore(dm, true, true)]) {
    assert.doesNotMatch(html, /more-menu-dm-notifications/);
  }
});

test('menu shows muted, alerts or normalized binding count and the sheet exposes all levels and callbacks', t => {
  for (const [level, expected] of [['muted', 'levelMuted'], ['alerts_only', 'levelAlertsOnly']] as const) {
    const html = renderMore({ ...dm, meta: { notifications: { level } } });
    assert.ok(html.includes(i18n.t(`chat:notifications.${expected}`)));
  }
  const conversation: ConversationRecord = { ...dm, meta: { notifications: { level: 'all', outboundChannelIds: ['castor', 'feishu', 'castor'] } } };
  assert.match(renderMore(conversation), /mbot-dm-notif-status">2<\/span>/);
  const state = daemonStore.getState();
  const saved = state.settings;
  t.after(() => { state.settings = saved; });
  const render = () => renderToStaticMarkup(createElement(DmNotificationSheetPopover, { conversation, mobile: true, onClose() {} }));
  state.settings = { ...saved, callbacks: { ...saved.callbacks, castor: { ...saved.callbacks.castor, enabled: true }, channels: [
    { id: 'feishu', kind: 'feishu_webhook', name: 'Team', enabled: true, webhookUrl: 'https://example.invalid/feishu' },
    { id: 'web', kind: 'webhook', name: 'Hook', enabled: true, url: 'https://example.invalid/hook' },
  ] } };
  const sheet = render();
  assert.match(sheet, /role="dialog"[^>]+data-testid="dm-notification-popover"/);
  for (const level of ['levelAll', 'levelAlertsOnly', 'levelMuted'] as const) assert.ok(sheet.includes(i18n.t(`chat:notifications.${level}`)));
  for (const id of ['castor', 'feishu', 'web']) assert.ok(sheet.includes(`data-testid="conv-notif-channel-${id}"`));
  assert.equal(sheet.match(/data-testid="conv-notif-goto-callbacks"/g)?.length, 1);
  state.settings = { ...saved, callbacks: { ...saved.callbacks, castor: { ...saved.callbacks.castor, enabled: false }, channels: [] } };
  assert.equal(render().match(/data-testid="conv-notif-goto-callbacks"/g)?.length, 1);
});

test('phone title and notification sheet fit the viewport and the header stays below its A-159 budget', () => {
  const header = source('features/chat/ConversationHeaderBar.tsx');
  const base = source('features/chat/conversationHeader.css');
  const mobile = source('styles/mobileReadingChrome.css');
  const sheet = source('features/chat/conversationNotification.css');
  assert.ok(header.split('\n').length <= 493);
  assert.ok(base.split('\n').length <= 500);
  assert.match(header, /usePopoverDismiss\(open, wrapRef, closeMenu\)/);
  assert.match(mobile, /\.mbot-conv-header\s*\{[^}]*padding-left: max\(4px,[^}]*padding-right: max\(6px,[^}]*gap: 4px/);
  assert.match(mobile, /\.mbot-header-mobile-menu-btn\s*\{[^}]*min-width: 34px;[^}]*width: 34px;/);
  assert.match(mobile, /\.mbot-conv-header__right \.mbot-header-bare-btn\s*\{[^}]*width: 30px;[^}]*height: 32px;/);
  assert.match(mobile, /\.mbot-crumb-switcher-btn\s*\{[^}]*width: 24px/);
  assert.match(mobile, /\.mbot-crumb--conv\s*\{[^}]*padding: 4px 6px/);
  assert.match(sheet, /\.mbot-dm-notif-popover\[data-mobile='true'\]\s*\{[^}]*position: fixed;[^}]*left: 10px;[^}]*right: 10px;[^}]*safe-area-inset-top, 0px\) \+ 6px\)/);
  assert.doesNotMatch(base + mobile + sheet, /backdrop-filter\s*:[^;]*blur\(/i);
});
