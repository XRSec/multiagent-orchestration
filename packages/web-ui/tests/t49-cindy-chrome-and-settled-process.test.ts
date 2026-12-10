/**
 * Purpose: Verification suite for Track T49 Lanes 1-4 (Cindy overlay chrome, settled process collapse, minimal sidebar/chip quotes, and PartnerRosterRail).
 * Context: Runs deterministically under Node >= 22.18 type stripping with TSX registerHooks and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t49-cindy-chrome-and-settled-process.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { extractBasename } from '../src/features/chat/trajectoryModel.ts';
import {
  PARTNER_ROSTER_FILTER_OPTIONS,
  countPartnerCategories,
  filterPartnerRoster,
} from '../src/features/partners/partnerRosterModel.ts';
import { SIDEBAR_PEEK_LEAVE_MS, buildShellLayoutMeta } from '../src/features/sidebar/useSidebarPeek.ts';
import type { BackgroundTaskItem, BackgroundTasksSummary } from '../src/features/workspace-hub/backgroundTasksModel.ts';
import {
  reconcileResolvedBackgroundTasks,
  type ResolvedSubagentStatusEntry,
} from '../src/store/subagentResolvedStatusStore.ts';
import type {
  ChatMessageRecord,
  ConversationRecord,
  NormalizedToolCall,
  RegisteredPartnerRecord,
  TurnTrajectorySegment,
} from '../src/types/index.ts';
import { isTauriMacOsDesktop } from '../src/utils/desktopTitlebar.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');
const DESKTOP_CONF = path.resolve(TEST_DIR, '../../desktop/src-tauri/tauri.conf.json');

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

function makePartner(overrides: Partial<RegisteredPartnerRecord> & { partnerId: string; name: string }): RegisteredPartnerRecord {
  return {
    description: `${overrides.name} desc`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-08T01:00:00Z',
    ...overrides,
  };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: '架构讨论群',
    replyMode: 'mentioned',
    cwd: '/repo/app',
    keepAlive: true,
    members: [
      { conversationId: overrides.id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: overrides.id, partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
    ...overrides,
  };
}

function makeToolCall(id: string, toolName = 'read_file', status: NormalizedToolCall['status'] = 'completed'): NormalizedToolCall {
  return { toolCallId: id, canonicalName: toolName, kind: 'native', toolName, arguments: { path: `src/${id}.ts` }, status };
}

function makePartnerMessage(segments: TurnTrajectorySegment[], finalText: string): ChatMessageRecord {
  return {
    rowId: 10,
    id: 'msg-partner-1',
    streamSeq: 10,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: finalText,
    mentions: [],
    createdAt: '2026-12-08T02:00:00Z',
    meta: {
      trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-sess-1', turnId: 'turn-1' },
      trajectory: {
        thinking: 'Checking architecture contracts',
        toolCalls: [makeToolCall('c1', 'read_file')],
        segments,
        durationMs: 1450,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Lane 1 — Cindy Overlay Titlebar & Hover-Peek Sidebar
// ---------------------------------------------------------------------------

test('Suite 1.1: tauri.conf.json configures Overlay titlebar and desktopTitlebar detects Tauri+macOS accurately', () => {
  const conf = JSON.parse(fs.readFileSync(DESKTOP_CONF, 'utf8')) as {
    app?: { windows?: Array<{ titleBarStyle?: string; hiddenTitle?: boolean }> };
  };
  const win = conf.app?.windows?.[0];
  assert.equal(win?.titleBarStyle, 'Overlay');
  assert.equal(win?.hiddenTitle, true);

  assert.equal(isTauriMacOsDesktop({ __TAURI__: {} }, { platform: 'MacIntel', userAgent: 'Mozilla/5.0' }), true);
  assert.equal(isTauriMacOsDesktop({ __TAURI_INTERNALS__: {} }, { platform: '', userAgent: 'Macintosh; Intel Mac OS X' }), true);
  assert.equal(isTauriMacOsDesktop({ __TAURI__: {} }, { platform: 'Win32', userAgent: 'Windows NT 10.0' }), false);
  assert.equal(isTauriMacOsDesktop({}, { platform: 'MacIntel', userAgent: 'Macintosh' }), false);
  assert.equal(isTauriMacOsDesktop(null, { platform: 'MacIntel', userAgent: 'Macintosh' }), false);
});

test('Suite 1.2: useSidebarPeek, sidebarPeek.css, and shell components wire 180ms peek, 78px clearance, and drag regions', () => {
  assert.equal(SIDEBAR_PEEK_LEAVE_MS, 180);
  const collapsedMeta = buildShellLayoutMeta({
    effectiveCollapsed: true,
    isMobile: false,
    mobileSidebarOpen: false,
    isSettingsOpen: false,
    sidebarWidth: 268,
  });
  assert.match(collapsedMeta.shellClass, /\bmbot-shell--collapsed\b/);
  assert.equal((collapsedMeta.shellStyle as Record<string, string>)['--mbot-sidebar-w'], '0px');

  const peekCss = readSrc('features/sidebar/sidebarPeek.css');
  assert.match(peekCss, /padding-left:\s*78px/);
  assert.match(peekCss, /\.mbot-sidebar-peek-edge\s*\{[^}]*width:\s*10px/);
  assert.match(peekCss, /\.mbot-shell--collapsed/);

  const appSrc = readSrc('App.tsx');
  assert.match(appSrc, /data-testid="sidebar-peek-edge"/);
  for (const rel of [
    'features/sidebar/SidebarPane.tsx',
    'features/chat/ConversationHeaderBar.tsx',
    'features/settings/SettingsView.tsx',
  ]) {
    assert.match(readSrc(rel), /data-tauri-drag-region/, `${rel} must wire data-tauri-drag-region`);
  }
});

// ---------------------------------------------------------------------------
// Suite 2: Lane 2 — Settled Execution Collapse, Universal 看过程 ↗ & Subagent Terminal Status
// ---------------------------------------------------------------------------

test('Suite 2.1: partitionSettledSegments isolates intermediate narration/tools/thinking and keeps only trailing final prose', async () => {
  ensureTsxHooks();
  const { partitionSettledSegments } = await import('../src/features/chat/SettledExecutionSummary.tsx');

  const segments: TurnTrajectorySegment[] = [
    { kind: 'thinking', text: 'Analyze issue', startedAt: '2026-12-08T02:00:00Z', updatedAt: '2026-12-08T02:00:01Z' },
    { kind: 'text', text: 'Intermediate narration step', startedAt: '2026-12-08T02:00:02Z', updatedAt: '2026-12-08T02:00:03Z' },
    { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T02:00:04Z', updatedAt: '2026-12-08T02:00:05Z' },
    { kind: 'text', text: 'Final concise answer.', startedAt: '2026-12-08T02:00:06Z', updatedAt: '2026-12-08T02:00:07Z' },
  ];
  const res = partitionSettledSegments(segments, 'fallback');
  assert.equal(res.processSegments.length, 3);
  assert.deepEqual(res.processSegments.map((s) => s.kind), ['thinking', 'text', 'tools']);
  assert.equal(res.finalProse, 'Final concise answer.');

  const trailingOnly = partitionSettledSegments(
    [{ kind: 'text', text: 'Pure reply', startedAt: '2026-12-08T02:00:00Z', updatedAt: '2026-12-08T02:00:01Z' }],
    'fallback',
  );
  assert.equal(trailingOnly.processSegments.length, 0);
  assert.equal(trailingOnly.finalProse, 'Pure reply');

  const fallbackRes = partitionSettledSegments(
    [{ kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T02:00:00Z', updatedAt: '2026-12-08T02:00:01Z' }],
    'Fallback final text',
  );
  assert.equal(fallbackRes.processSegments.length, 1);
  assert.equal(fallbackRes.finalProse, 'Fallback final text');
});

function makeSampleSettledSegments(): TurnTrajectorySegment[] {
  return [
    { kind: 'text', text: 'IntermediateStepProse', startedAt: '2026-12-08T02:00:01Z', updatedAt: '2026-12-08T02:00:02Z' },
    { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T02:00:03Z', updatedAt: '2026-12-08T02:00:04Z' },
    { kind: 'text', text: 'FinalAnswerOnly', startedAt: '2026-12-08T02:00:05Z', updatedAt: '2026-12-08T02:00:06Z' },
  ];
}

test('Suite 2.2: SettledExecutionSummary and MessageBubble SSR expose 看过程 ↗ only for group chats and hide it for 1:1 DMs', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { SettledExecutionSummary }, { MessageBubble }, { shouldExposeInspectProcess }] = await Promise.all([
    import('react'), import('react-dom/server'),
    import('../src/features/chat/SettledExecutionSummary.tsx'),
    import('../src/features/chat/MessageBubble.tsx'),
    import('../src/features/chat/scopeStreamModel.ts'),
  ]);
  const groupConv = makeConv({ id: 'conv-group' });
  const dmConv = makeConv({
    id: 'conv-dm',
    kind: 'dm',
    members: [{ conversationId: 'conv-dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const dedicatedConv = makeConv({
    id: 'conv-dedicated',
    kind: 'group',
    dedicatedPartnerId: 'alpha',
    members: [{ conversationId: 'conv-dedicated', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const sourceSessionDm = makeConv({
    id: 'conv-source-dm',
    kind: 'dm',
    members: [{ conversationId: 'conv-source-dm', partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    meta: { hiddenInSidebar: true, sourceGroupId: 'conv-group', sourceGroupTitle: '架构讨论群', sourceSessionExternalId: 'ext-sess-1' },
  });
  assert.equal(shouldExposeInspectProcess(groupConv), true);
  assert.equal(shouldExposeInspectProcess(dmConv), false);
  assert.equal(shouldExposeInspectProcess(dedicatedConv), false);
  assert.equal(shouldExposeInspectProcess(sourceSessionDm), false);

  const segments = makeSampleSettledSegments();
  const msg = makePartnerMessage(segments, 'IntermediateStepProse\n\nFinalAnswerOnly');
  const summaryWithInspect = renderToStaticMarkup(createElement(SettledExecutionSummary, {
    message: msg, conversationId: 'conv-1', threadId: null, senderLabel: 'Alpha',
    trajectory: { thinking: 'Plan', toolCalls: [makeToolCall('c1')], durationMs: 1200 },
    trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-sess-1' },
    processSegments: segments.slice(0, 2), toolCallsById: { c1: makeToolCall('c1') }, onInspect: () => undefined,
  }));
  assert.ok(summaryWithInspect.includes('data-testid="settled-execution-summary"') && summaryWithInspect.includes('aria-expanded="false"'));
  assert.equal(summaryWithInspect.includes('data-testid="settled-summary-expanded-body"'), false);
  assert.ok(summaryWithInspect.includes('data-testid="msg-inspect-process-btn"') && summaryWithInspect.includes('看过程'));

  const summaryWithoutInspect = renderToStaticMarkup(createElement(SettledExecutionSummary, {
    message: msg, conversationId: 'conv-1', threadId: null, senderLabel: 'Alpha',
    trajectory: { thinking: 'Plan', toolCalls: [makeToolCall('c1')], durationMs: 1200 },
    trajectoryRef: { harness: 'claude-code', externalSessionId: 'ext-sess-1' },
    processSegments: segments.slice(0, 2), toolCallsById: { c1: makeToolCall('c1') },
  }));
  assert.ok(summaryWithoutInspect.includes('data-testid="settled-execution-summary"'));
  assert.equal(summaryWithoutInspect.includes('data-testid="msg-inspect-process-btn"'), false);

  const groupHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: msg, conversationId: 'conv-group', threadId: null, senderLabel: 'Alpha',
    isDedicatedPartnerChat: false, onInspectProcess: () => undefined,
  }));
  assert.ok(groupHtml.includes('data-testid="settled-execution-summary"') && groupHtml.includes('data-testid="msg-inspect-process-btn"'));
  assert.equal(groupHtml.includes('data-testid="settled-summary-expanded-body"'), false);
  const groupBubbleSlice = groupHtml.slice(groupHtml.indexOf('mbot-msg-bubble--partner'));
  assert.ok(groupBubbleSlice.includes('FinalAnswerOnly'));
  assert.equal(groupBubbleSlice.includes('IntermediateStepProse'), false);

  const dmHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: msg, conversationId: 'conv-dm', threadId: null, senderLabel: 'Alpha',
    isDedicatedPartnerChat: true, onInspectProcess: undefined,
  }));
  assert.ok(dmHtml.includes('data-testid="settled-execution-summary"'));
  assert.equal(dmHtml.includes('data-testid="msg-inspect-process-btn"'), false);
});

test('Suite 2.3a: SessionProcessDrawer renders 当前轮过程 / 原始会话完整记录 tabs', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { SessionProcessDrawer }] = await Promise.all([
    import('react'), import('react-dom/server'), import('../src/features/chat/SessionProcessDrawer.tsx'),
  ]);
  const drawerHtml = renderToStaticMarkup(
    createElement(SessionProcessDrawer, { open: true, message: makePartnerMessage([], 'Final reply'), partnerName: 'Alpha', onClose: () => undefined }),
  );
  assert.ok(drawerHtml.includes('data-testid="process-drawer-tab-turn"') && drawerHtml.includes('当前轮过程'));
  assert.ok(drawerHtml.includes('data-testid="process-drawer-tab-session"') && drawerHtml.includes('原始会话完整记录'));
});

test('Suite 2.3b: SubagentColumnPane and subagentResolvedStatusStore enforce terminal freeze', () => {
  const subagentPaneSrc = readSrc('features/subagent-columns/SubagentColumnPane.tsx');
  assert.match(subagentPaneSrc, /const isTerminalStatus = effectiveSubagent\?\.status === 'completed' \|\| effectiveSubagent\?\.status === 'failed'/);
  assert.match(subagentPaneSrc, /isLive:\s*isTerminalStatus\s*\?\s*false\s*:/);

  const runningItem: BackgroundTaskItem = {
    id: 'tc-agy-1', kind: 'subagent', title: 'AGY subagent task', status: 'running', role: 'lo-scout',
    startedAtMs: 1_700_000_000_000, depth: 1, source: 'live', liveAction: 'Reading files',
    subagentPaneEntry: {
      paneId: 'conv-1:turn-1:tc-agy-1', conversationId: 'conv-1', threadId: null,
      rootToolCallId: 'tc-agy-1', pathToolCallIds: ['tc-agy-1'], depth: 1, roleLabel: 'lo-scout',
    },
  };
  const initialSummary: BackgroundTasksSummary = { running: [runningItem], finished: [], totalCount: 1, runningCount: 1 };
  const resolvedMap = new Map<string, ResolvedSubagentStatusEntry>([[
    'tc-agy-1',
    { toolCallId: 'tc-agy-1', status: 'completed', isLikelyRunning: false, completedAt: '2026-12-08T02:05:00.000Z', durationMs: 4200, toolCallCount: 6 },
  ]]);
  const reconciled = reconcileResolvedBackgroundTasks(initialSummary, resolvedMap);
  assert.equal(reconciled.runningCount, 0);
  assert.equal(reconciled.running.length, 0);
  assert.equal(reconciled.finished.length, 1);
  assert.equal(reconciled.finished[0].status, 'completed');
  assert.equal(reconciled.finished[0].durationMs, 4200);
  assert.equal(reconciled.finished[0].toolCallCount, 6);
  assert.equal(reconciled.finished[0].liveAction, undefined);
});

// ---------------------------------------------------------------------------
// Suite 3: Lane 3 — Sidebar Anti-Select, Minimal Group Rows & File Chip Quote Cleanup
// ---------------------------------------------------------------------------

test('Suite 3.1: Sidebar stylesheets enforce user-select: none and strict hover/focus-visible action reveal', () => {
  for (const rel of [
    'features/sidebar/sidebar.css',
    'features/sidebar/sidebarRowsAndRail.css',
    'features/sidebar/sidebarGroupChats.css',
    'features/sidebar/sidebarProjectGroups.css',
  ]) {
    const css = readSrc(rel);
    assert.match(css, /user-select:\s*none;/, `${rel} must declare user-select: none`);
    assert.match(css, /-webkit-user-select:\s*none;/, `${rel} must declare -webkit-user-select: none`);
  }

  const sidebarCss = readSrc('features/sidebar/sidebar.css');
  assert.doesNotMatch(sidebarCss, /\.mbot-partner-row-wrap--selected\s+\.mbot-partner-row__config-btn\s*\{[^}]*(?:opacity:\s*1|pointer-events:\s*auto)/);
  assert.doesNotMatch(sidebarCss, /\.mbot-partner-row-wrap:focus-within\s+\.mbot-partner-row__config-btn/);

  const groupCss = readSrc('features/sidebar/sidebarGroupChats.css');
  assert.doesNotMatch(groupCss, /\.mbot-conv-row-wrap--selected\s+\.mbot-conv-actions/);
  assert.doesNotMatch(groupCss, /\.mbot-conv-row-wrap:focus-within\s+\.mbot-conv-actions/);
});

test('Suite 3.2: GroupChatsSection SSR omits archive and more buttons while retaining group-chat-settings-btn', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupChatsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/GroupChatsSection.tsx'),
  ]);

  const g1 = makeConv({ id: 'group-t49-1', title: '研发群' });
  const g2 = makeConv({ id: 'group-t49-2', title: '测试群' });
  const html = renderToStaticMarkup(
    createElement(GroupChatsSection, {
      groupChats: [g1, g2],
      collapsed: false,
      attention: { unreadCount: 0, runningCount: 0, awaitingCount: 0 },
      onToggleCollapsed: () => undefined,
      onCreateGroup: () => undefined,
      pinnedSet: new Set<string>(),
      searchQuery: '',
      partners: [
        makePartner({ partnerId: 'alpha', name: 'Alpha' }),
        makePartner({ partnerId: 'beta', name: 'Beta' }),
      ],
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeNav: 'chat',
      activeConversationId: g1.id,
      onSelect: () => undefined,
      onMarkRead: () => undefined,
      onRename: () => undefined,
    }),
  );

  assert.equal(html.includes('data-testid="conv-row-quick-archive-btn"'), false);
  assert.equal(html.includes('data-testid="conv-row-more-btn"'), false);
  assert.equal(html.includes('data-testid="group-chat-settings-btn-group-t49-1"'), true);
  assert.equal(html.includes('data-testid="group-chat-settings-btn-group-t49-2"'), true);
});

test('Suite 3.3: extractBasename strips leading and trailing single/double quotes from file chip targets', () => {
  assert.equal(extractBasename('"packages/foo/contracts-workflow.ts"'), 'contracts-workflow.ts');
  assert.equal(extractBasename('smartRoutes.css"'), 'smartRoutes.css');
  assert.equal(extractBasename("'src/styles/tokens.css'"), 'tokens.css');
});

// ---------------------------------------------------------------------------
// Suite 4: Lane 4 — Antigravity Color Polish & PartnerRosterRail 33+ Partners UX
// ---------------------------------------------------------------------------

test('Suite 4.1: agyAllocation.css and agyAccounts.css polish colors and avoid undefined --accent-primary', () => {
  const allocCss = readSrc('features/settings/agyAllocation.css');
  const accountsCss = readSrc('features/settings/agyAccounts.css');

  assert.equal(allocCss.includes('--accent-primary'), false);
  assert.equal(accountsCss.includes('--accent-primary'), false);
  assert.match(allocCss, /\.mbot-agy-alloc-cell__fill\s*\{[^}]*color-mix\(/);
  assert.match(allocCss, /\.mbot-agy-alloc-table thead th\s*\{[^}]*color-mix\(/);
  assert.match(allocCss, /\.mbot-agy-alloc-table tfoot td\s*\{[^}]*color-mix\(/);
  assert.match(allocCss, /\.mbot-agy-alloc-cell--disabled\s+\.mbot-agy-alloc__num\s*\{[^}]*dashed/);
});

test('Suite 4.2: partnerRosterModel classifies 33+ partners across 全部 / 核心 / 内置 / 自定义', () => {
  assert.deepEqual(
    PARTNER_ROSTER_FILTER_OPTIONS.map((o) => o.label),
    ['全部', '核心', '内置', '自定义'],
  );

  const partners: RegisteredPartnerRecord[] = [
    makePartner({ partnerId: 'default', name: '默认助手', builtIn: true }),
    makePartner({ partnerId: 'lead-orchestrator', name: 'Lead Orchestrator', mbotControlEnabled: true, builtIn: true }),
    makePartner({ partnerId: 'global-assistant', name: '全局助理', builtIn: true }),
    ...Array.from({ length: 20 }, (_, i) =>
      makePartner({ partnerId: `builtin-${i + 1}`, name: `内置专员 ${i + 1}`, builtIn: true, sourceOrigin: 'builtin' }),
    ),
    ...Array.from({ length: 12 }, (_, i) =>
      makePartner({ partnerId: `custom-${i + 1}`, name: `自定义伙伴 ${i + 1}`, sourceOrigin: 'workspace' }),
    ),
  ];
  assert.equal(partners.length, 35);

  const bundledIds = new Set(['default', 'lead-orchestrator', 'global-assistant']);
  const counts = countPartnerCategories(partners, bundledIds);
  assert.deepEqual(counts, { all: 35, core: 3, builtin: 23, custom: 12 });

  assert.equal(filterPartnerRoster(partners, { query: '', category: 'all', bundledIds }).length, 35);
  assert.deepEqual(
    filterPartnerRoster(partners, { query: '', category: 'core', bundledIds }).map((p) => p.partnerId),
    ['default', 'lead-orchestrator', 'global-assistant'],
  );
  assert.equal(filterPartnerRoster(partners, { query: '', category: 'builtin', bundledIds }).length, 23);
  assert.equal(filterPartnerRoster(partners, { query: '', category: 'custom', bundledIds }).length, 12);
  assert.equal(filterPartnerRoster(partners, { query: '专员 12', category: 'builtin', bundledIds }).length, 1);
});

test('Suite 4.3: PartnerRosterRail SSR and partnerRosterRail.css wire pastel avatars, filter pills, anti-select, and strict hover chat', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { PartnerRosterRail }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/partners/PartnerRosterRail.tsx'),
  ]);

  const partners = [
    makePartner({ partnerId: 'default', name: '默认助手', builtIn: true }),
    makePartner({ partnerId: 'research-auditor', name: '研究审计员', builtIn: true }),
    makePartner({ partnerId: 'custom-architect', name: '自定义架构师' }),
  ];

  const html = renderToStaticMarkup(
    createElement(PartnerRosterRail, {
      partners,
      totalCount: partners.length,
      selectedId: 'default',
      searchQuery: '',
      reloading: false,
      onSearchChange: () => undefined,
      onSelectPartner: () => undefined,
      onCreatePartner: () => undefined,
      onReload: () => undefined,
      onOpenDedicatedChat: () => undefined,
    }),
  );

  assert.ok(html.includes('data-testid="partner-filter-all"'));
  assert.ok(html.includes('data-testid="partner-filter-core"'));
  assert.ok(html.includes('data-testid="partner-filter-builtin"'));
  assert.ok(html.includes('data-testid="partner-filter-custom"'));
  assert.match(html, /class="mbot-partner-row__avatar" style="background-color:var\(--status-/);

  const railSrc = readSrc('features/partners/PartnerRosterRail.tsx');
  assert.match(railSrc, /getPartnerAvatarStyle\(/);

  const railCss = readSrc('features/partners/partnerRosterRail.css');
  assert.match(railCss, /user-select:\s*none;/);
  assert.match(railCss, /\.mbot-partners-rail \.mbot-partner-row__chat\s*\{[^}]*opacity:\s*0;\s*pointer-events:\s*none;/);
  assert.match(railCss, /\.mbot-partners-rail \.mbot-partner-row:hover \.mbot-partner-row__chat,\s*\.mbot-partners-rail \.mbot-partner-row__chat:focus-visible\s*\{[^}]*opacity:\s*1;\s*pointer-events:\s*auto;/);
});
