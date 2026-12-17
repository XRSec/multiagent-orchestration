/**
 * Purpose: Unit & contract tests for Track T13 minimal single-line Partner Roster UI and Right Sidebar Expert Mode tab.
 * Context: Verifies prompt collapsing, workspaceHubStore 'expert' tab, expertRuntimeClient HTTP envelope handling, and UI source invariants.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/partner-roster-and-expert-tab.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:path, node:url.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { getConversationExpertRuntime } from '../src/api/expertRuntimeClient.ts';
import { getPartnerDisplayName, getPartnerInitial } from '../src/features/sidebar/sidebarSelectors.ts';
import {
  collapseDisplayCommandPrompt,
  formatExpertDurationMs,
  formatLaunchCommandPreview,
  resolveExpertSessionStateMeta,
  resolveManagedRunStatusMeta,
} from '../src/features/workspace-hub/expertCommandFormat.ts';
import {
  closeRightSidebarTab,
  getWorkspaceHubState,
  openRightSidebarTab,
  resetWorkspaceHubState,
  setActiveRightSidebarTab,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import type {
  ConversationExpertRuntimeSnapshot,
  HarnessLaunchCommand,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makePartner(partnerId: string, overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId === 'default-agy' ? 'MBot' : partnerId,
    description: 'Should never appear as a noisy roster subtitle',
    defaultHarness: 'claude-code',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-05T10:00:00.000Z',
    agentSlug: 'hidden-slug',
    useDefaultAgent: false,
    ...overrides,
  };
}

test('formatLaunchCommandPreview collapses long --system-prompt by default while preserving full copy command', () => {
  const longPrompt = 'You are a meticulous engineering partner. '.repeat(6);
  const launch: HarnessLaunchCommand = {
    command: 'claude',
    args: ['--print', '--system-prompt', longPrompt, '--tools', ''],
    displayCommand: `claude --print --system-prompt '${longPrompt}' --tools ''`,
    cwd: '/repo/mbot',
    pid: 4242,
    envKeys: ['ANTHROPIC_BASE_URL=http://127.0.0.1:4000', 'ANTHROPIC_API_KEY'],
    capturedAt: '2026-12-05T12:00:00.000Z',
  };

  const collapsed = formatLaunchCommandPreview(launch, false);
  assert.equal(collapsed.hasCollapsiblePrompt, true);
  assert.equal(collapsed.promptCharCount, longPrompt.length);
  assert.equal(collapsed.fullCommand, launch.displayCommand);
  assert.match(collapsed.renderedCommand, /--system-prompt '\.\.\.<已折叠 \d+ 字符>'/);
  assert.equal(collapsed.renderedCommand.includes(longPrompt), false);

  const expanded = formatLaunchCommandPreview(launch, true);
  assert.equal(expanded.renderedCommand, launch.displayCommand);
  assert.equal(expanded.fullCommand, launch.displayCommand);

  const shortOnly = collapseDisplayCommandPrompt("claude --print --system-prompt 'short prompt' -p", false);
  assert.equal(shortOnly.hasCollapsiblePrompt, false);
  assert.equal(shortOnly.renderedCommand, "claude --print --system-prompt 'short prompt' -p");

  assert.equal(formatExpertDurationMs(420), '420ms');
  assert.equal(formatExpertDurationMs(3500), '3.5s');
  assert.equal(resolveExpertSessionStateMeta('not_started').label, '尚未启动');
  assert.equal(resolveManagedRunStatusMeta('completed').label, '已完成');
});

test('workspaceHubStore supports opening, switching, and closing expert tab', () => {
  resetWorkspaceHubState();
  openRightSidebarTab('files');
  openRightSidebarTab('expert');
  assert.equal(getWorkspaceHubState().open, true);
  assert.deepEqual(getWorkspaceHubState().openTabs, ['files', 'expert']);
  assert.equal(getWorkspaceHubState().activeTab, 'expert');

  setActiveRightSidebarTab('files');
  assert.equal(getWorkspaceHubState().activeTab, 'files');

  setActiveRightSidebarTab('expert');
  assert.equal(getWorkspaceHubState().activeTab, 'expert');

  closeRightSidebarTab('expert');
  assert.deepEqual(getWorkspaceHubState().openTabs, ['files']);
  assert.equal(getWorkspaceHubState().activeTab, 'files');
  resetWorkspaceHubState();
});

test('getConversationExpertRuntime calls GET /api/conversations/:id/expert-runtime and handles envelopes/errors', async () => {
  const sampleSnapshot: ConversationExpertRuntimeSnapshot = {
    conversationId: 'conv-42',
    capturedAt: '2026-12-05T12:00:00.000Z',
    primarySessions: [
      {
        scopeKey: 'conv-42::root',
        partnerId: 'mtcode',
        partnerName: 'mtcode',
        harness: 'claude-code',
        daemonSessionId: 'ds-1',
        externalSessionId: 'ext-1',
        state: 'idle',
        resolvedModel: 'claude-sonnet-4-5',
        contextTokens: 2048,
        launchCommand: {
          command: 'claude',
          args: ['--print', '-p'],
          displayCommand: 'claude --print -p',
          cwd: '/repo',
          pid: 1001,
          envKeys: ['ANTHROPIC_API_KEY'],
          capturedAt: '2026-12-05T11:59:00.000Z',
        },
        updatedAt: '2026-12-05T11:59:30.000Z',
      },
    ],
    companion: {
      conversationId: 'conv-42',
      active: true,
      session: {
        daemonSessionId: 'ds-comp',
        externalSessionId: 'ext-comp',
        harness: 'claude-code',
        model: 'claude-haiku-4-5',
        cumulativeTokens: 16_000,
        tokenWatermark: 80_000,
        updatedAt: '2026-12-05T11:59:45.000Z',
      },
      entries: [],
      activeDigests: [],
      launchCommand: null,
    },
    managedHarnesses: [],
  };

  let requestedUrl = '';
  const data = await getConversationExpertRuntime('conv-42', {
    baseUrl: 'http://127.0.0.1:4310/',
    fetch: async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ ok: true, data: sampleSnapshot }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(requestedUrl, 'http://127.0.0.1:4310/api/conversations/conv-42/expert-runtime');
  assert.equal(data.primarySessions[0]?.partnerId, 'mtcode');

  await assert.rejects(
    () =>
      getConversationExpertRuntime('conv-42', {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () =>
          new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing conv' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 404 && err.code === 'NOT_FOUND',
  );
});

test('PartnersRosterSection renders minimal single-line rows without --agent, duplicate MBot, or description subtitles', () => {
  const defaultPartner = makePartner('default-agy');
  const mtcode = makePartner('mtcode', { name: 'mtcode', description: 'Code architect subtitle' });
  assert.equal(getPartnerDisplayName(defaultPartner.partnerId, [defaultPartner]), 'MBot');
  assert.equal(getPartnerInitial(getPartnerDisplayName(mtcode.partnerId, [mtcode])), 'M');

  const rosterSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/PartnersRosterSection.tsx'), 'utf8');
  const sidebarCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/sidebar.css'), 'utf8');

  assert.equal(rosterSrc.includes('resolvePartnerLaunchHint'), false);
  assert.equal(rosterSrc.includes('agentHint'), false);
  assert.equal(rosterSrc.includes('--agent'), false);
  assert.equal(rosterSrc.includes('partner.description'), false);
  assert.equal(rosterSrc.includes('mbot-partner-row__hint'), false);
  assert.equal(rosterSrc.includes('mbot-partner-row__bottom'), false);
  assert.match(rosterSrc, /className="mbot-partner-row__name">\{displayName\}/);
  assert.match(sidebarCss, /\.mbot-partner-row-wrap\s*\{[^}]*display:\s*flex;/s);
  assert.doesNotMatch(sidebarCss, /\.mbot-partner-row__config-btn\s*\{[^}]*position:\s*absolute/s);
  assert.match(sidebarCss, /\.mbot-partner-row__avatar\s*\{[^}]*width:\s*26px;\s*height:\s*26px;/s);
});

test('Expert tab registration, simplified header, 3-section wiring, and <= 500L file limits hold', () => {
  const tabBarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarTabBar.tsx'), 'utf8');
  const emptyStateSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarEmptyState.tsx'), 'utf8');
  const headerSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ConversationHeaderBar.tsx'), 'utf8');
  const hubPaneSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/WorkspaceHubPane.tsx'), 'utf8');
  const expertTabSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/RightSidebarExpertTab.tsx'), 'utf8');
  const companionSecSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/ExpertCompanionSection.tsx'), 'utf8');

  assert.match(tabBarSrc, /id:\s*'expert',\s*labelKey:\s*'hub\.tabExpertMenu',\s*menuLabelKey:\s*'hub\.tabExpertMenu'/);
  assert.equal(i18n.t('workspace:hub.tabExpertMenu'), '专家模式');
  assert.equal(tabBarSrc.includes('启动命令与伴生'), false);
  assert.match(emptyStateSrc, /id:\s*'expert',\s*labelKey:\s*'hub\.tabExpertMenu'/);
  assert.match(emptyStateSrc, /subtitle\s*\?\s*<span className="mbot-rs-empty__row-sub">\{subtitle\}<\/span>\s*:\s*null/);
  assert.equal(headerSrc.includes('expert-mode-toggle-btn'), false);
  assert.equal(headerSrc.includes('ExpertModeHeaderToggle'), false);
  assert.match(hubPaneSrc, /<RightSidebarExpertTab/);
  assert.equal(expertTabSrc.includes("<span>{t('expert.title')}</span>"), true);
  assert.equal(i18n.t('workspace:expert.title'), '专家模式');
  assert.equal(expertTabSrc.includes('真实进程与伴生追踪'), false);
  assert.match(expertTabSrc, /expert\.primarySessionsTitle/);
  assert.equal(i18n.t('workspace:expert.primarySessionsTitle'), '主会话 Harness 启动命令');
  assert.match(expertTabSrc, /expert\.managedSectionTitle/);
  assert.equal(i18n.t('workspace:expert.managedSectionTitle'), 'Broker 受管子 Harness');
  assert.match(companionSecSrc, /expert\.companionSectionTitle/);
  assert.equal(i18n.t('workspace:expert.companionSectionTitle'), '1:1 伴生理解（Companion Distiller）');

  const ownedFiles = [
    'src/features/sidebar/PartnersRosterSection.tsx',
    'src/features/sidebar/sidebar.css',
    'src/types/expertRuntime.ts',
    'src/types/index.ts',
    'src/api/expertRuntimeClient.ts',
    'src/features/workspace-hub/workspaceHubStore.ts',
    'src/features/workspace-hub/RightSidebarTabBar.tsx',
    'src/features/workspace-hub/RightSidebarEmptyState.tsx',
    'src/features/workspace-hub/RightSidebarExpertTab.tsx',
    'src/features/workspace-hub/rightSidebarExpert.css',
    'src/features/workspace-hub/ExpertLaunchCommandCard.tsx',
    'src/features/workspace-hub/ExpertCompanionSection.tsx',
    'src/features/workspace-hub/expertCommandFormat.ts',
    'src/features/workspace-hub/WorkspaceHubPane.tsx',
    'src/features/workspace-hub/index.ts',
    'src/features/chat/ConversationHeaderBar.tsx',
  ];
  for (const rel of ownedFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} has ${lineCount} lines (> 500)`);
  }
});
