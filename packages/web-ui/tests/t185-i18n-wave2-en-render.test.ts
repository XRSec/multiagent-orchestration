/**
 * Purpose: Regression verification for Track T185 (i18n Wave 2) verifying English SSR rendering across Nav/Home/Sidebar, Chat, and Composer/ModelSelector while preserving Node zh-CN defaults.
 * Context: Runs deterministically under Node >= 22.18 with TSX registerHooks and React 19 react-dom/server.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/web-ui/tests/t185-i18n-wave2-en-render.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getEffectiveUiLocale, i18n, setUiLocale } from '../src/i18n/index.ts';
import {
  EFFORT_META,
  PERMISSION_MODE_META,
} from '../src/features/model-selector/modelSelectorModel.ts';
import { resolveActivePartnerName } from '../src/features/model-selector/modelSelectorPartner.ts';
import { buildStarterSuggestions } from '../src/features/home/homeModel.ts';

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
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

test('1. Wave 2 Nav, Home & Sidebar screens render clean English in en-US and restore zh-CN in system', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { SidebarTopNav },
    { SidebarFooterBar },
    { NewCollaborationHome },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/SidebarTopNav.tsx'),
    import('../src/features/sidebar/SidebarFooterBar.tsx'),
    import('../src/features/home/NewCollaborationHome.tsx'),
  ]);

  try {
    assert.equal(getEffectiveUiLocale(), 'zh-CN');
    const zhNav = renderToStaticMarkup(
      createElement(SidebarTopNav, {
        activeNav: 'chat',
        activeConversationId: null,
        unimportedCount: 0,
        onNewCollaboration: () => undefined,
        onOpenImportModal: () => undefined,
        onSelectNav: () => undefined,
      }),
    );
    assert.match(zhNav, /新建对话/);

    setUiLocale('en-US');
    assert.equal(i18n.language, 'en-US');

    const enNav = renderToStaticMarkup(
      createElement(SidebarTopNav, {
        activeNav: 'chat',
        activeConversationId: null,
        unimportedCount: 0,
        onNewCollaboration: () => undefined,
        onOpenImportModal: () => undefined,
        onSelectNav: () => undefined,
      }),
    );
    assert.match(enNav, /Primary workbench navigation/);
    assert.match(enNav, /New Chat/);
    assert.match(enNav, /Partners &amp; Capabilities/);
    assert.doesNotMatch(enNav, /新建对话|伙伴与能力/);

    const enFooter = renderToStaticMarkup(
      createElement(SidebarFooterBar, {
        settingsActive: false,
        connectionStatus: 'connected',
        health: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 },
        theme: 'light',
        onToggleSettings: () => undefined,
        onToggleTheme: () => undefined,
        onCollapseSidebar: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enFooter), false, `Unexpected CJK in en-US SidebarFooterBar: ${enFooter}`);
    assert.match(enFooter, /Settings/);

    const enHome = renderToStaticMarkup(createElement(NewCollaborationHome, {}));
    assert.equal(CJK_RE.test(enHome), false, `Unexpected CJK in en-US NewCollaborationHome: ${enHome}`);
    assert.ok(buildStarterSuggestions([]).every((item) => !CJK_RE.test(item.label)));
  } finally {
    setUiLocale('system');
  }

  assert.equal(getEffectiveUiLocale(), 'zh-CN');
  assert.equal(i18n.t('sidebar:topNav.newChat'), '新建对话');
});

test('2. Wave 2 Chat components render clean English in en-US without leaking CJK', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { MessageActionBar },
    { GroupAffairsSection },
    { InlinePermissionBar },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageActionBar.tsx'),
    import('../src/features/chat/GroupAffairsSection.tsx'),
    import('../src/features/chat/InlinePermissionBar.tsx'),
  ]);

  try {
    setUiLocale('en-US');

    const enActionBar = renderToStaticMarkup(
      createElement(MessageActionBar, {
        message: {
          rowId: 1,
          id: 'm1',
          streamSeq: 1,
          conversationId: 'c1',
          threadId: null,
          senderKind: 'user',
          senderId: 'user',
          content: 'Hello',
          mentions: [],
          createdAt: '2026-12-17T00:00:00Z',
        },
        copySource: 'Hello',
        conversationId: 'c1',
        threadId: null,
        hasThread: false,
        onStartEdit: () => undefined,
        onOpenRewind: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enActionBar), false, `Unexpected CJK in en-US MessageActionBar: ${enActionBar}`);
    assert.match(enActionBar, /Message actions/);
    assert.match(enActionBar, /Quote reply/);
    assert.match(enActionBar, /More actions/);

    const enAffairs = renderToStaticMarkup(
      createElement(GroupAffairsSection, {
        affairs: {
          todo: [{
            id: 'aff-1',
            conversationId: 'c1',
            affairKey: 'A-1',
            status: 'todo',
            revision: 1,
            verdict: 'pending',
            title: 'Audit wave',
            outcome: null,
            owner: null,
            assignee: null,
            workflowRunId: null,
            stage: null,
            dependsOn: [],
            fromEntries: [],
            files: [],
            deliverables: [],
            evidence: [],
            updatedAt: '2026-12-17T00:00:00Z',
            createdAt: '2026-12-17T00:00:00Z',
          }],
          inProgress: [],
          awaitingVerify: [],
          done: [],
          dropped: [],
        },
      }),
    );
    assert.equal(CJK_RE.test(enAffairs), false, `Unexpected CJK in en-US GroupAffairsSection: ${enAffairs}`);

    const enPerm = renderToStaticMarkup(
      createElement(InlinePermissionBar, {
        ticket: {
          requestId: 'perm-1',
          daemonSessionId: 'ds-1',
          conversationId: 'c1',
          threadId: null,
          partnerId: 'default',
          toolName: 'bash',
          summary: 'Run command',
          status: 'pending',
          createdAt: '2026-12-17T00:00:00Z',
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      }),
    );
    assert.equal(CJK_RE.test(enPerm), false, `Unexpected CJK in en-US InlinePermissionBar: ${enPerm}`);
  } finally {
    setUiLocale('system');
  }
});

test('3. Wave 2 Composer & ModelSelector components and dynamic metadata switch cleanly to en-US', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { ArchivedConversationBar },
    { ComposerMessageEditBanner },
    { ModelSelectorFooter },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/ArchivedConversationBar.tsx'),
    import('../src/features/composer/ComposerMessageEditBanner.tsx'),
    import('../src/features/model-selector/ModelSelectorFooter.tsx'),
  ]);

  try {
    assert.equal(resolveActivePartnerName(undefined), '伙伴');
    setUiLocale('en-US');

    assert.equal(CJK_RE.test(resolveActivePartnerName(undefined)), false);
    assert.equal(CJK_RE.test(EFFORT_META.high.short), false);
    assert.equal(CJK_RE.test(PERMISSION_MODE_META.default.label), false);

    const enArchived = renderToStaticMarkup(
      createElement(ArchivedConversationBar, { conversationId: 'c1' }),
    );
    assert.equal(CJK_RE.test(enArchived), false, `Unexpected CJK in en-US ArchivedConversationBar: ${enArchived}`);

    const enEditBanner = renderToStaticMarkup(
      createElement(ComposerMessageEditBanner, {
        target: {
          scopeKey: 'c1',
          conversationId: 'c1',
          threadId: null,
          messageId: 'm1',
          originalText: 'Hi',
          stashedDraft: '',
          submitting: false,
          sessionRunningConflict: false,
          error: null,
        },
        canSubmit: true,
        onCancel: () => undefined,
        onSubmit: () => undefined,
        onAbortAndResend: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enEditBanner), false, `Unexpected CJK in en-US ComposerMessageEditBanner: ${enEditBanner}`);

    const enFooter = renderToStaticMarkup(
      createElement(ModelSelectorFooter, {
        activeModel: undefined,
        activeEngine: 'agy',
        activeEffort: 'high',
        ultracode: false,
        onEffortChange: () => undefined,
        onToggleUltracode: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enFooter), false, `Unexpected CJK in en-US ModelSelectorFooter: ${enFooter}`);
  } finally {
    setUiLocale('system');
  }
});
