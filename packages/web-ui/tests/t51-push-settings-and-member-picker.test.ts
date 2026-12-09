/**
 * Purpose: Verification suite for Track T51 Lanes 1 & 2 (push-docked right inspector panes & closed-by-default GroupMemberPicker).
 * Context: Executes deterministically under Node >= 22.18 type stripping with TSX registerHooks, mock fetch/SSE, and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t51-push-settings-and-member-picker.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getPartnerDrawerId, openPartnerSettingsDrawer } from '../src/features/partners/partnerNavTarget.ts';
import {
  getRightInspectorTarget,
  openGroupSettingsPane,
  resetRightInspectorForTest,
} from '../src/features/workspace-hub/rightInspectorStore.ts';
import {
  getWorkspaceHubState,
  openRightSidebarTab,
  resetWorkspaceHubState,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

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

function createStoreMockFetch(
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
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/settings') return jsonOk({});
    if (pathname.endsWith('/messages')) return jsonOk({ messages: [], hasMore: false });
    if (pathname.endsWith('/queue')) return jsonOk({ items: [] });
    if (pathname.endsWith('/group-wake')) return jsonOk({ wakes: [] });
    if (pathname.endsWith('/managed-harnesses')) return jsonOk({ runs: [] });
    if (pathname.endsWith('/workflow')) return jsonOk({ workflow: null });
    if (pathname.endsWith('/threads') || pathname.endsWith('/handoffs')) return jsonOk([]);
    return jsonOk({});
  };
}

async function mountMockDaemonStore(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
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
  globalThis.fetch = createStoreMockFetch(convs, partners);
  (globalThis as { EventSource?: unknown }).EventSource = MockSseSource;
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
}

function makePartner(partnerId: string, name: string, description = `${name} desc`): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description,
    defaultHarness: 'claude-code',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-08T01:00:00Z',
  };
}

function makeGroupConv(id = 'conv-1'): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: 'T51 联调群',
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'mtcode', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
  };
}

test('Suite 1: rightInspectorStore toggles group/partner settings cleanly and stays mutually exclusive with WorkspaceHubPane', () => {
  resetRightInspectorForTest();
  resetWorkspaceHubState();

  try {
    openRightSidebarTab('blackboard');
    assert.equal(getWorkspaceHubState().open, true);

    openGroupSettingsPane('conv-1');
    assert.deepEqual(getRightInspectorTarget(), { kind: 'group-settings', conversationId: 'conv-1' });
    assert.equal(getWorkspaceHubState().open, false);

    openGroupSettingsPane('conv-1');
    assert.equal(getRightInspectorTarget(), null);

    openRightSidebarTab('tasks');
    assert.equal(getWorkspaceHubState().open, true);

    openPartnerSettingsDrawer('lead-orchestrator');
    assert.deepEqual(getRightInspectorTarget(), { kind: 'partner-settings', partnerId: 'lead-orchestrator' });
    assert.equal(getPartnerDrawerId(), 'lead-orchestrator');
    assert.equal(getWorkspaceHubState().open, false);

    openRightSidebarTab('blackboard');
    assert.equal(getWorkspaceHubState().open, true);
    assert.equal(getRightInspectorTarget(), null);

    openGroupSettingsPane('conv-1');
    assert.deepEqual(getRightInspectorTarget(), { kind: 'group-settings', conversationId: 'conv-1' });
    openRightSidebarTab('files');
    assert.equal(getRightInspectorTarget(), null);
  } finally {
    resetRightInspectorForTest();
    resetWorkspaceHubState();
  }
});

test('Suite 2A: App.tsx mounts RightInspectorPaneHost inside both ChatWorkspace branches and rightInspector.css enforces desktop push + mobile sheet', () => {
  const appSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'App.tsx'), 'utf8');
  const workspaceFn = appSrc.match(/function ChatWorkspace\([\s\S]*?\n\}\n/)?.[0] ?? '';
  assert.ok(workspaceFn.length > 0, 'Expected ChatWorkspace in App.tsx');

  const hostMounts = workspaceFn.match(/<RightInspectorPaneHost\s*\/>/g) ?? [];
  assert.equal(hostMounts.length, 2, 'Expected <RightInspectorPaneHost /> in both Home and active conversation branches');
  assert.doesNotMatch(appSrc, /<PartnerSettingsDrawer/);

  const cssSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/workspace-hub/rightInspector.css'), 'utf8');
  assert.match(cssSrc, /\.mbot-right-inspector-pane\s*\{[^}]*flex-shrink:\s*0;/);
  assert.match(cssSrc, /\.mbot-right-inspector-pane\s*\{[^}]*border-left:\s*1px solid var\(--border-subtle\);/);
  assert.match(cssSrc, /\.mbot-right-inspector-pane\s*\{[^}]*background-color:\s*var\(--bg-surface\);/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*768px\)/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*640px\)/);
});

test('Suite 2B: RightInspectorPaneHost SSR renders docked group-settings and partner-settings panes with zero overlay scrim', async (t) => {
  ensureTsxHooks();
  resetRightInspectorForTest();
  resetWorkspaceHubState();
  t.after(() => {
    resetRightInspectorForTest();
    resetWorkspaceHubState();
  });

  const partners = [
    makePartner('lead-orchestrator', '全局助理', 'Orchestration lead'),
    makePartner('mtcode', '研发工程师', 'Core engineer'),
    makePartner('qa', '测试专家', 'Verification specialist'),
  ];
  await mountMockDaemonStore([makeGroupConv('conv-1')], partners, (fn) => t.after(fn));

  const [{ createElement }, { renderToStaticMarkup }, { RightInspectorPaneHost }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightInspectorPaneHost.tsx'),
  ]);

  openGroupSettingsPane('conv-1');
  const groupHtml = renderToStaticMarkup(createElement(RightInspectorPaneHost));
  assert.equal(groupHtml.includes('data-testid="right-inspector-pane-host"'), true);
  assert.equal(groupHtml.includes('data-inspector-kind="group-settings"'), true);
  assert.equal(groupHtml.includes('data-testid="group-settings-drawer"'), true);
  assert.equal(groupHtml.includes('mbot-gs-docked'), true);
  assert.equal(groupHtml.includes('mbot-drawer-scrim'), false);

  openPartnerSettingsDrawer('lead-orchestrator');
  const partnerHtml = renderToStaticMarkup(createElement(RightInspectorPaneHost));
  assert.equal(partnerHtml.includes('data-testid="right-inspector-pane-host"'), true);
  assert.equal(partnerHtml.includes('data-inspector-kind="partner-settings"'), true);
  assert.equal(partnerHtml.includes('data-testid="partner-settings-drawer"'), true);
  assert.equal(partnerHtml.includes('mbot-drawer-scrim'), false);
});

test('Suite 3: GroupMemberPicker hides unselected partners behind + 添加伙伴 trigger by default and filterAddablePartners filters by name/@id/description', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupMemberPicker, filterAddablePartners }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupMemberPicker.tsx'),
  ]);

  const partners29 = Array.from({ length: 29 }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    return makePartner(`partner-${num}`, `协作伙伴 ${num}`, `Role ${num}`);
  });

  const html = renderToStaticMarkup(
    createElement(GroupMemberPicker, {
      addable: partners29,
      allPartners: partners29,
      busy: false,
      onAdd: () => undefined,
    }),
  );

  assert.equal(html.includes('data-testid="group-add-partner-trigger"'), true);
  assert.equal(html.includes('+ 添加伙伴'), true);
  assert.equal(html.includes('>29<'), true);
  assert.equal(html.includes('data-testid="group-add-partner-popover"'), false);
  assert.equal(html.includes('add-member-'), false);

  const samplePartners = [
    makePartner('lead-orchestrator', '全局助理', 'Pure-thinking orchestrator'),
    makePartner('mtcode', '研发工程师', 'TypeScript backend builder'),
    makePartner('security-auditor', '安全审计官', 'Static security audit and threat model'),
  ];

  assert.equal(filterAddablePartners(samplePartners, '   ', samplePartners).length, 3);
  assert.deepEqual(
    filterAddablePartners(samplePartners, '研发', samplePartners).map((p) => p.partnerId),
    ['mtcode'],
  );
  assert.deepEqual(
    filterAddablePartners(samplePartners, '@MTCODE', samplePartners).map((p) => p.partnerId),
    ['mtcode'],
  );
  assert.deepEqual(
    filterAddablePartners(samplePartners, 'lead-orchestrator', samplePartners).map((p) => p.partnerId),
    ['lead-orchestrator'],
  );
  assert.deepEqual(
    filterAddablePartners(samplePartners, 'THREAT MODEL', samplePartners).map((p) => p.partnerId),
    ['security-auditor'],
  );
  assert.deepEqual(filterAddablePartners(samplePartners, 'nonexistent-partner-xyz', samplePartners), []);
});
