/**
 * Purpose: Unit & AST guardrail tests for Track T17 Pillar C (human caller headers, MCP origin/badge, companion UI dedup, structured intent tags, path folding, distill toggle).
 * Context: Tests daemonClient, expertRuntimeClient, sidebarViewGrouping, companionDisplayHelpers, TSX source wiring, and 500L/50L AST limits.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/companion-ui-and-mcp-origin.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:path, node:url, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DaemonApiError, HUMAN_CALLER_HEADERS, createDaemonClient } from '../src/api/daemonClient.ts';
import { setConversationDistillMode } from '../src/api/expertRuntimeClient.ts';
import {
  filterSortAndGroupConversations,
  isBackgroundConversation,
  resolveConversationMcpBadge,
} from '../src/features/sidebar/sidebarViewGrouping.ts';
import { createDefaultSidebarViewOptions } from '../src/features/sidebar/sidebarViewOptions.ts';
import { i18n } from '../src/i18n/index.ts';
import {
  COMPANION_FILES_FOLD_LIMIT,
  normalizeCompanionTouchedFiles,
  parseStructuredIntentTags,
  resolveCompanionDistillMode,
  resolveCompanionEntryDisplay,
  resolveIntentTagBadgeTone,
} from '../src/features/workspace-hub/companionDisplayHelpers.ts';
import type { ConversationRecord } from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: `Conv ${overrides.id}`,
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: overrides.id, partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-05T08:00:00Z',
    ...overrides,
  };
}

test('T17-C1: daemonClient attaches human caller headers on all mutation methods', async () => {
  const seen: Array<{ method: string; kind: string | null; id: string | null }> = [];
  const client = createDaemonClient('http://127.0.0.1:4310', {
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      const method = (init?.method ?? 'GET').toUpperCase();
      seen.push({
        method,
        kind: headers.get('X-MBot-Caller-Kind'),
        id: headers.get('X-MBot-Caller-Id'),
      });
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  assert.deepEqual(HUMAN_CALLER_HEADERS, { 'X-MBot-Caller-Kind': 'human', 'X-MBot-Caller-Id': 'user' });
  await client.listConversations();
  await client.createConversation({ kind: 'dm', title: 'Hi', cwd: '/repo', members: [{ partnerId: 'p1' }] });
  await client.setPartnerDefaultHarness('p1', 'claude-code');
  await client.updateSettings({ defaultHarness: 'claude-code' });
  await client.deleteRoutine('r1');

  assert.equal(seen[0]?.method, 'GET');
  assert.equal(seen[0]?.kind, null);
  for (const call of seen.slice(1)) {
    assert.equal(call.kind, 'human');
    assert.equal(call.id, 'user');
  }
});

test('T17-C2: setConversationDistillMode calls PATCH /api/conversations/:id/distill-mode with human headers', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedBody: unknown = null;
  let capturedHeaders: Headers | null = null;

  const result = await setConversationDistillMode('conv-mcp-1', 'off', true, {
    baseUrl: 'http://127.0.0.1:4310/',
    fetch: async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = String(init?.method ?? '');
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body ?? 'null'));
      return new Response(
        JSON.stringify({
          ok: true,
          data: { conversationId: 'conv-mcp-1', distillMode: 'off', distillModeManualOff: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.equal(capturedUrl, 'http://127.0.0.1:4310/api/conversations/conv-mcp-1/distill-mode');
  assert.equal(capturedMethod, 'PATCH');
  assert.equal(capturedHeaders!.get('X-MBot-Caller-Kind'), 'human');
  assert.equal(capturedHeaders!.get('X-MBot-Caller-Id'), 'user');
  assert.deepEqual(capturedBody, { distillMode: 'off', manual: true });
  assert.deepEqual(result, { conversationId: 'conv-mcp-1', distillMode: 'off', distillModeManualOff: true });

  await assert.rejects(
    () =>
      setConversationDistillMode('conv-missing', 'auto', true, {
        baseUrl: 'http://127.0.0.1:4310',
        fetch: async () =>
          new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing conv' } }), {
            status: 404,
          }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 404 && err.code === 'NOT_FOUND',
  );
});

test('T17-C3: isBackgroundConversation & resolveConversationMcpBadge handle api/mcp/routine/system origins', () => {
  const humanConv = makeConv({ id: 'c-human', meta: { origin: 'human', initiatorId: 'user' } });
  const apiConv = makeConv({ id: 'c-api', meta: { origin: 'api', initiatorId: 'api-client' } });
  const apiNoIdConv = makeConv({ id: 'c-api-anon', meta: { origin: 'api' } });
  const mcpConv = makeConv({ id: 'c-mcp', meta: { origin: 'mcp', initiatorId: 'claude-desktop' } });
  const mcpNoIdConv = makeConv({ id: 'c-mcp-anon', meta: { origin: 'mcp' } });
  const routineConv = makeConv({ id: 'c-routine', meta: { origin: 'routine' } });
  const systemConv = makeConv({ id: 'c-system', meta: { origin: 'system' } });

  assert.equal(isBackgroundConversation(humanConv), false);
  assert.equal(isBackgroundConversation(apiConv), true);
  assert.equal(isBackgroundConversation(mcpConv), true);
  assert.equal(isBackgroundConversation(routineConv), true);
  assert.equal(isBackgroundConversation(systemConv), true);

  assert.equal(resolveConversationMcpBadge(humanConv), null);
  assert.equal(resolveConversationMcpBadge(routineConv), null);
  assert.equal(resolveConversationMcpBadge(systemConv), null);
  assert.deepEqual(resolveConversationMcpBadge(apiConv), { label: 'API', title: 'API · api-client' });
  assert.deepEqual(resolveConversationMcpBadge(apiNoIdConv), { label: 'API', title: 'API' });
  assert.deepEqual(resolveConversationMcpBadge(mcpConv), { label: 'MCP', title: 'MCP · claude-desktop' });
  assert.deepEqual(resolveConversationMcpBadge(mcpNoIdConv), { label: 'MCP', title: 'MCP' });

  const baseInput = {
    conversations: [humanConv, apiConv, mcpConv, routineConv, systemConv],
    partners: [],
    messagesByScope: {},
    activeTurnsByScope: {},
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeConversationId: null,
  };
  const hiddenBg = filterSortAndGroupConversations({
    ...baseInput,
    options: { ...createDefaultSidebarViewOptions(), showBackgroundWorkspaces: false, groupBy: 'none' },
  });
  assert.deepEqual(hiddenBg[0]?.conversations.map((c) => c.id), ['c-human']);

  const shownBg = filterSortAndGroupConversations({
    ...baseInput,
    options: { ...createDefaultSidebarViewOptions(), showBackgroundWorkspaces: true, groupBy: 'none' },
  });
  assert.equal(shownBg[0]?.conversations.length, 5);
});

test('T17-C4: companionDisplayHelpers normalizes relative paths, deduplicates summary, and parses structured intent tags', () => {
  const deduped = normalizeCompanionTouchedFiles(
    [
      '/repo/mbot/packages/web-ui/src/App.tsx',
      'packages/web-ui/src/App.tsx',
      './packages/web-ui/src/App.tsx',
      '/repo/mbot/packages/web-ui/src/a.ts',
      'packages\\web-ui\\src\\b.ts',
      '/external/other/file.ts',
    ],
    '/repo/mbot/',
  );
  assert.deepEqual(deduped, [
    'packages/web-ui/src/App.tsx',
    'packages/web-ui/src/a.ts',
    'packages/web-ui/src/b.ts',
    '/external/other/file.ts',
  ]);
  assert.equal(COMPANION_FILES_FOLD_LIMIT, 6);

  const structured = parseStructuredIntentTags(
    '目标: 升级伴生 UI | 隐含偏好：严格 500L 门禁 | 遗留风险: 旧记录兼容 | 预测下步: 运行全仓验证',
  );
  assert.deepEqual(structured, [
    { label: '目标', text: '升级伴生 UI', tone: 'goal' },
    { label: '隐含偏好', text: '严格 500L 门禁', tone: 'pref' },
    { label: '遗留风险', text: '旧记录兼容', tone: 'risk' },
    { label: '预测下步', text: '运行全仓验证', tone: 'next' },
  ]);
  assert.equal(resolveIntentTagBadgeTone('goal'), 'accent');
  assert.equal(resolveIntentTagBadgeTone('pref'), 'thinking');
  assert.equal(resolveIntentTagBadgeTone('risk'), 'warn');
  assert.equal(resolveIntentTagBadgeTone('next'), 'ok');
  assert.equal(resolveIntentTagBadgeTone('default'), 'neutral');

  assert.deepEqual(parseStructuredIntentTags('Legacy plain intent string'), [
    { label: '推测意图', text: 'Legacy plain intent string', tone: 'default' },
  ]);
  assert.deepEqual(parseStructuredIntentTags('   '), []);

  const withFact = resolveCompanionEntryDisplay(
    {
      fact: '用户确认开启 MCP 伴生过滤',
      summary: '用户确认开启 MCP 伴生过滤 [raw:120B] [files:/repo/mbot/a.ts]',
      inferredIntent: '目标: 降低噪音 | 预测下步: 跑测试',
      touchedFiles: ['/repo/mbot/a.ts', 'a.ts'],
    },
    '/repo/mbot',
  );
  assert.equal(withFact.fact, '用户确认开启 MCP 伴生过滤');
  assert.equal(withFact.fallbackSummary, null);
  assert.deepEqual(withFact.touchedFiles, ['a.ts']);
  assert.equal(withFact.intentTags.length, 2);

  const withoutFact = resolveCompanionEntryDisplay(
    {
      fact: '   ',
      summary: 'Fallback summary only',
      inferredIntent: null,
      touchedFiles: [],
    },
    '/repo/mbot',
  );
  assert.equal(withoutFact.fact, null);
  assert.equal(withoutFact.fallbackSummary, 'Fallback summary only');

  assert.equal(
    resolveCompanionDistillMode({ conversation: { meta: { origin: 'api' } }, companionActive: false }),
    'off',
  );
  assert.equal(
    resolveCompanionDistillMode({ conversation: makeConv({ id: 'm1', meta: { origin: 'mcp' } }), companionActive: false }),
    'off',
  );
  assert.equal(
    resolveCompanionDistillMode({
      conversation: makeConv({ id: 'm2', meta: { origin: 'mcp', distillMode: 'auto' } }),
      companionActive: false,
    }),
    'auto',
  );
  assert.equal(resolveCompanionDistillMode({ explicitMode: 'off' }), 'off');
});

test('T17-C5: owned TSX components wire MCP badge, companion dedup/fold/switch and pass 500L/50L AST limits', () => {
  const rowSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ConversationRow.tsx'), 'utf8');
  assert.match(rowSrc, /resolveConversationMcpBadge/);
  assert.match(rowSrc, /data-testid="conv-mcp-badge"/);

  const expertSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/ExpertCompanionSection.tsx'), 'utf8');
  assert.match(expertSrc, /resolveCompanionEntryDisplay/);
  assert.match(expertSrc, /COMPANION_FILES_FOLD_LIMIT/);
  assert.match(expertSrc, /setConversationDistillMode/);
  assert.match(expertSrc, /subagent\.collapse/);
  assert.match(expertSrc, /subagent\.expandMore/);
  assert.equal(i18n.t('workspace:subagent.collapse'), '收起');
  assert.match(i18n.t('workspace:subagent.expandMore', { count: 2 }), /展开/);
  assert.equal(expertSrc.includes('entry.summary'), false);

  const subagentSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/subagent-columns/CompanionSubagentView.tsx'), 'utf8');
  assert.match(subagentSrc, /resolveCompanionEntryDisplay/);
  assert.match(subagentSrc, /COMPANION_FILES_FOLD_LIMIT/);
  assert.match(subagentSrc, /subagent\.collapse/);
  assert.match(subagentSrc, /subagent\.expandMore/);
  assert.equal(subagentSrc.includes('entry.summary'), false);

  const ownedSourceFiles = [
    'src/api/daemonClient.ts',
    'src/api/expertRuntimeClient.ts',
    'src/features/sidebar/sidebarViewGrouping.ts',
    'src/features/sidebar/ConversationRow.tsx',
    'src/features/workspace-hub/companionDisplayHelpers.ts',
    'src/features/workspace-hub/ExpertCompanionSection.tsx',
    'src/features/subagent-columns/CompanionSubagentView.tsx',
  ];

  for (const relPath of ownedSourceFiles) {
    const absPath = path.join(WEB_UI_ROOT, relPath);
    const content = fs.readFileSync(absPath, 'utf8');
    const totalLines = content.split('\n').length;
    assert.ok(totalLines <= 500, `${relPath} exceeded 500 lines (${totalLines})`);

    const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const visit = (node: ts.Node) => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        ts.isMethodDeclaration(node)
      ) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const span = end - start + 1;
        assert.ok(span <= 50, `${relPath} function at L${start}-L${end} exceeded 50 lines (${span})`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
