/**
 * Purpose: Verification suite for Track T52 Lanes 1 & 2 (on-demand RightSidebarTabBar & centered maximized layout, compact GeneralSettingsSection controls, Tooltip align="start", and Chinese broker health).
 * Context: Executes deterministically under Node >= 22.18 native type stripping with TSX registerHooks and mock fetch/SSE.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t52-right-sidebar-general-and-tooltip.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { daemonStore } from '../src/store/daemonStore.ts';
import {
  resolveBrokerHealth,
  type ConversationRecord,
  type DaemonHealthSnapshot,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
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

function createMockFetch(
  settingsPayload: Record<string, unknown>,
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
): typeof globalThis.fetch {
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  return async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length });
    if (pathname === '/api/partners') return jsonOk(partners);
    if (pathname === '/api/conversations') return jsonOk(convs);
    if (pathname === '/api/settings') return jsonOk(settingsPayload);
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/claude/providers') return jsonOk({ providers: [{ id: 'cp-1', name: 'Claude Main', enabled: true }], activeProviderId: 'cp-1' });
    return jsonOk({});
  };
}

async function mountMockStore(
  settingsPayload: Record<string, unknown>,
  cleanup: (fn: () => void) => void,
): Promise<void> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  globalThis.fetch = createMockFetch(settingsPayload, [], []);
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
}

function renderTooltipWithVisibleState(
  reactMod: typeof import('react'),
  renderStatic: (node: import('react').ReactNode) => string,
  tooltipFn: (props: import('../src/components/ui/Tooltip.tsx').TooltipProps) => import('react').ReactNode,
  props: import('../src/components/ui/Tooltip.tsx').TooltipProps,
): string {
  const internals = (reactMod as unknown as Record<string, { H?: unknown } | undefined>)[
    '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE'
  ];
  assert.ok(internals, 'Expected React 19 shared internals dispatcher');
  const prevDispatcher = internals.H;
  internals.H = {
    useState: () => [true, () => undefined],
    useId: () => 't52-tooltip-id',
  };
  try {
    return renderStatic(tooltipFn(props));
  } finally {
    internals.H = prevDispatcher;
  }
}

interface ElementLike {
  type?: unknown;
  props?: Record<string, unknown>;
}

function collectElementsByClassPrefix(node: unknown, prefix: string, out: ElementLike[] = []): ElementLike[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElementsByClassPrefix(item, prefix, out);
    return out;
  }
  const el = node as ElementLike;
  const className = typeof el.props?.className === 'string' ? el.props.className : '';
  if (className.split(/\s+/).some((cls) => cls.startsWith(prefix))) out.push(el);
  if (el.props?.children !== undefined) collectElementsByClassPrefix(el.props.children, prefix, out);
  return out;
}

function collectMatchingComponents(node: unknown, targetType: unknown, out: ElementLike[] = []): ElementLike[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectMatchingComponents(item, targetType, out);
    return out;
  }
  const el = node as ElementLike;
  if (el.type === targetType) out.push(el);
  if (el.props?.children !== undefined) collectMatchingComponents(el.props.children, targetType, out);
  return out;
}

// ---------------------------------------------------------------------------
// Suite 1: Right Sidebar On-Demand Tabs & Maximized Layout (Lane 1)
// ---------------------------------------------------------------------------

test('Suite 1.1: RightSidebarTabBar renders only openTabs with per-tab close button and + add button', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarTabBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
  ]);

  const html = renderToStaticMarkup(
    createElement(RightSidebarTabBar, {
      openTabs: ['files'],
      activeTab: 'files',
      maximized: false,
      isGroupChat: true,
      runningTaskCount: 0,
      blackboardActiveCount: 0,
      onSelectTab: () => undefined,
      onCloseTab: () => undefined,
      onAddTab: () => undefined,
      onToggleMaximize: () => undefined,
      onClosePanel: () => undefined,
    }),
  );

  assert.ok(html.includes('data-testid="right-sidebar-tab-files"'));
  assert.ok(html.includes('aria-label="文件浏览器"'));
  assert.ok(html.includes('data-testid="right-sidebar-tab-close-files"'));
  assert.ok(html.includes('aria-label="关闭文件"'));
  assert.ok(html.includes('data-testid="right-sidebar-add-tab-btn"'));
  assert.ok(html.includes('aria-label="添加面板"'));
  for (const unopened of ['tasks', 'blackboard', 'thread', 'expert', 'btw']) {
    assert.equal(html.includes(`data-testid="right-sidebar-tab-${unopened}"`), false, `Unexpected flat tab ${unopened}`);
  }
});

test('Suite 1.2: RightSidebarTabBar handles empty openTabs, full 6-tab bar, and maximized restore controls', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarTabBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
  ]);

  const emptyHtml = renderToStaticMarkup(
    createElement(RightSidebarTabBar, {
      openTabs: [],
      activeTab: null,
      maximized: false,
      isGroupChat: true,
      runningTaskCount: 0,
      blackboardActiveCount: 0,
      onSelectTab: () => undefined,
      onCloseTab: () => undefined,
      onAddTab: () => undefined,
      onToggleMaximize: () => undefined,
      onClosePanel: () => undefined,
    }),
  );
  assert.equal(emptyHtml.includes('data-testid="right-sidebar-tab-'), false);
  assert.ok(emptyHtml.includes('data-testid="right-sidebar-add-tab-btn"'));

  const allSixHtml = renderToStaticMarkup(
    createElement(RightSidebarTabBar, {
      openTabs: ['files', 'diff', 'tasks', 'blackboard', 'thread', 'expert', 'btw', 'terminal'],
      activeTab: 'files',
      maximized: true,
      isGroupChat: true,
      runningTaskCount: 1,
      blackboardActiveCount: 2,
      onSelectTab: () => undefined,
      onCloseTab: () => undefined,
      onAddTab: () => undefined,
      onToggleMaximize: () => undefined,
      onClosePanel: () => undefined,
    }),
  );
  for (const tabId of ['files', 'diff', 'tasks', 'blackboard', 'thread', 'expert', 'btw', 'terminal']) {
    assert.ok(allSixHtml.includes(`data-testid="right-sidebar-tab-${tabId}"`), `Missing open tab ${tabId}`);
  }
  assert.equal(allSixHtml.includes('data-testid="right-sidebar-add-tab-btn"'), false);
  assert.match(allSixHtml, /aria-label="退出最大化"[^>]*title="退出最大化 \/ 还原"[^>]*data-testid="right-sidebar-maximize-btn"/);
  assert.match(allSixHtml, />还原</);
});

test('Suite 1.3: rightSidebarFlat.css applies centered reading max-width under .mbot-hub-pane--maximized', () => {
  const flatCss = readSrc('features/workspace-hub/rightSidebarFlat.css');
  assert.match(
    flatCss,
    /\.mbot-hub-pane--maximized\s+\.mbot-rs-tabpanel--scroll\s*>\s*\*\s*\{[^}]*max-width:\s*var\(--mbot-reading-max-w[^}]*margin-left:\s*auto;\s*margin-right:\s*auto;/s,
  );
  assert.match(
    flatCss,
    /\.mbot-hub-pane--maximized\s+\.mbot-rs-thread-list-wrap\s*\{[^}]*max-width:\s*var\(--mbot-reading-max-w[^}]*margin-left:\s*auto;\s*margin-right:\s*auto;/s,
  );
});

// ---------------------------------------------------------------------------
// Suite 2: Compact Click-to-Select General Settings (Lane 2)
// ---------------------------------------------------------------------------

test('Suite 2.1: GeneralSettingsSection renders compact radiogroup/radio pill controls and 1-line hints without choice cards or select', async (t) => {
  ensureTsxHooks();
  await mountMockStore(
    {
      defaultHarness: 'claude-code',
      defaultTaskPermissionMode: 'accept-edits',
      defaultPartnerPermissionMode: 'auto',
    },
    (fn) => t.after(fn),
  );

  const [{ createElement }, { renderToStaticMarkup }, { GeneralSettingsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/settings/GeneralSettingsSection.tsx'),
  ]);

  const html = renderToStaticMarkup(createElement(GeneralSettingsSection, {}));
  for (const label of ['默认执行引擎', '新任务默认权限', '新伙伴默认权限']) {
    assert.match(html, new RegExp(`role="radiogroup"[^>]*aria-label="${label}"`), `Missing radiogroup for ${label}`);
  }

  const radioMatches = html.match(/role="radio"/g) ?? [];
  assert.ok(radioMatches.length >= 9, `Expected >= 9 radio pills across engine and dual permissions, got ${radioMatches.length}`);
  assert.ok(html.includes('mbot-option-pill--active'));
  assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?<span>Claude Code<\/span>/);
  assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?<span>允许编辑<\/span>/);
  assert.match(html, /role="radio"[^>]*aria-checked="true"[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?<span>自动审批<\/span>/);

  const compactCards = html.match(/<section class="mbot-settings-card mbot-settings-card--compact"[\s\S]*?<\/section>/g) ?? [];
  assert.equal(compactCards.length, 3, 'Expected 3 compact click-to-select cards');
  for (const cardHtml of compactCards) {
    assert.equal(cardHtml.includes('<select'), false, 'Compact card must not use native <select>');
    assert.equal(cardHtml.includes('mbot-choice-card'), false, 'Compact card must not use tall choice cards');
  }

  const hintMatches = html.match(/class="mbot-option-active-hint"/g) ?? [];
  assert.equal(hintMatches.length, 3, 'Expected exactly 3 single-line active option descriptions');
  assert.ok(html.includes('文件编辑直接允许，其他操作按需由你审批。'));
  assert.ok(html.includes('操作由 AI 模型审批，可能需要额外等待；必要时由你确认。'));
  assert.ok(html.includes('调用本机 Claude Code CLI 工具链执行仓库级检索与补丁编写。'));
  assert.equal(html.includes('mbot-choice-card'), false);

  const generalSrc = readSrc('features/settings/GeneralSettingsSection.tsx');
  assert.equal(generalSrc.includes('mbot-choice-card'), false);
  assert.equal(generalSrc.includes('<select'), false);

  const settingsCss = readSrc('features/settings/settings.css');
  assert.match(settingsCss, /\.mbot-settings-card--compact\b/);
  assert.match(settingsCss, /\.mbot-option-bar\b/);
  assert.match(settingsCss, /\.mbot-option-pill\b/);
  assert.match(settingsCss, /\.mbot-option-active-hint\b/);
});

// ---------------------------------------------------------------------------
// Suite 3: Tooltip align="start" & Chinese Footer Broker Health (Lane 2)
// ---------------------------------------------------------------------------

test('Suite 3.1: Tooltip applies align="start" class and global.css defines left:0 transform:none within <= 500 lines', async () => {
  ensureTsxHooks();
  const [reactMod, { renderToStaticMarkup }, { Tooltip }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/components/ui/Tooltip.tsx'),
  ]);

  const defaultClosedHtml = renderToStaticMarkup(
    reactMod.createElement(Tooltip, {
      content: '测试提示',
      side: 'top',
      align: 'start',
      children: reactMod.createElement('button', { type: 'button' }, '触发'),
    }),
  );
  assert.ok(defaultClosedHtml.includes('class="mbot-tooltip-anchor"'));

  const visibleStartHtml = renderTooltipWithVisibleState(reactMod, renderToStaticMarkup, Tooltip, {
    content: '测试提示',
    side: 'top',
    align: 'start',
    children: reactMod.createElement('button', { type: 'button' }, '触发'),
  });
  assert.match(visibleStartHtml, /role="tooltip"[^>]*class="mbot-tooltip-bubble mbot-tooltip-bubble--top mbot-tooltip-bubble--top-start"/);
  assert.ok(visibleStartHtml.includes('>测试提示<'));

  const visibleCenterHtml = renderTooltipWithVisibleState(reactMod, renderToStaticMarkup, Tooltip, {
    content: '居中提示',
    side: 'top',
    children: reactMod.createElement('button', { type: 'button' }, '触发'),
  });
  assert.equal(visibleCenterHtml.includes('mbot-tooltip-bubble--top-center'), false);

  const globalCss = readSrc('styles/global.css');
  const lineCount = globalCss.split(/\r?\n/).length;
  assert.ok(lineCount <= 500, `Expected styles/global.css <= 500 lines, got ${lineCount}`);
  assert.match(globalCss, /\.mbot-tooltip-bubble--top-start[\s\S]*?\{[^}]*left:\s*0;\s*transform:\s*none;\s*\}/);
});

test('Suite 3.2: resolveBrokerHealth emits Chinese copy and zero English In-process bus active across all states', () => {
  const baseHealth: DaemonHealthSnapshot = { ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: 12, partnerCount: 3 };
  const cases: Array<{ label: string; input: DaemonHealthSnapshot | null; expectedLabel: string; expectedHealthy: boolean }> = [
    { label: 'in-process', input: baseHealth, expectedLabel: '本地内置总线运行中', expectedHealthy: true },
    {
      label: 'connected',
      input: { ...baseHealth, broker: { enabled: true, healthy: true, status: 'healthy', url: 'http://127.0.0.1:4311', connectedPeers: 2 } },
      expectedLabel: 'Broker 已连接',
      expectedHealthy: true,
    },
    {
      label: 'degraded',
      input: { ...baseHealth, broker: { enabled: true, healthy: false, status: 'degraded' } },
      expectedLabel: 'Broker 降级',
      expectedHealthy: false,
    },
    {
      label: 'disconnected',
      input: { ...baseHealth, broker: { enabled: true, healthy: false, status: 'offline' } },
      expectedLabel: 'Broker 不可达',
      expectedHealthy: false,
    },
    {
      label: 'disabled',
      input: { ...baseHealth, broker: { enabled: false, status: 'disabled' } },
      expectedLabel: 'Broker 已禁用',
      expectedHealthy: true,
    },
    { label: 'null', input: null, expectedLabel: 'Daemon 已离线', expectedHealthy: false },
  ];

  for (const item of cases) {
    const resolved = resolveBrokerHealth(item.input);
    assert.equal(resolved.label, item.expectedLabel, `Mismatch for ${item.label}`);
    assert.equal(resolved.healthy, item.expectedHealthy, `Healthy mismatch for ${item.label}`);
    assert.equal(JSON.stringify(resolved).includes('In-process bus active'), false);
  }

  const trajectorySrc = readSrc('types/trajectory.ts');
  assert.equal(trajectorySrc.includes('In-process bus active'), false);
});

test('Suite 3.3: SidebarFooterBar uses align="start" on bottom-left buttons and emits Chinese copy with zero English fallback', async () => {
  ensureTsxHooks();
  const [reactMod, { renderToStaticMarkup }, { Tooltip }, { SidebarFooterBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/components/ui/Tooltip.tsx'),
    import('../src/features/sidebar/SidebarFooterBar.tsx'),
  ]);

  const inProcessHealth: DaemonHealthSnapshot = { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 };
  const connectedHealth: DaemonHealthSnapshot = {
    ...inProcessHealth,
    broker: { enabled: true, healthy: true, status: 'healthy', url: 'http://127.0.0.1:4311', connectedPeers: 2 },
  };
  const degradedHealth: DaemonHealthSnapshot = {
    ...inProcessHealth,
    broker: { enabled: true, healthy: false, status: 'degraded' },
  };

  for (const [status, health, expectedTip] of [
    ['connected', inProcessHealth, '服务正常 · 本地内置总线 · 点击查看诊断'],
    ['connected', connectedHealth, '独立 Broker 运行中 · 点击查看诊断'],
    ['connected', degradedHealth, 'Broker 降级 · 点击排查'],
    ['offline', null, '连接已断开 · 点击排查'],
  ] as const) {
    const html = renderToStaticMarkup(
      reactMod.createElement(SidebarFooterBar, {
        settingsActive: false,
        connectionStatus: status,
        health,
        theme: 'light',
        onToggleSettings: () => undefined,
        onToggleTheme: () => undefined,
        onCollapseSidebar: () => undefined,
      }),
    );
    assert.equal(html.includes('In-process bus active'), false);
    assert.ok(html.includes(expectedTip), `Expected Chinese footer tip "${expectedTip}"`);
  }

  const footerTree = SidebarFooterBar({
    settingsActive: false,
    connectionStatus: 'connected',
    health: inProcessHealth,
    theme: 'light',
    onToggleSettings: () => undefined,
    onToggleTheme: () => undefined,
    onCollapseSidebar: () => undefined,
  });
  const leftContainers = collectElementsByClassPrefix(footerTree, 'mbot-sidebar-footer__left');
  assert.equal(leftContainers.length, 1);

  const leftTooltips = collectMatchingComponents(leftContainers[0], Tooltip);
  assert.equal(leftTooltips.length, 2, 'Expected 2 Tooltip wrappers inside .mbot-sidebar-footer__left');
  for (const tipEl of leftTooltips) {
    const tipProps = tipEl.props as unknown as import('../src/components/ui/Tooltip.tsx').TooltipProps;
    assert.equal(tipProps.side, 'top');
    assert.equal(tipProps.align, 'start');
    const renderedTip = renderTooltipWithVisibleState(reactMod, renderToStaticMarkup, Tooltip, tipProps);
    assert.ok(renderedTip.includes('mbot-tooltip-bubble--top-start'));
    assert.equal(renderedTip.includes('In-process bus active'), false);
  }
});
