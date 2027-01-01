/**
 * Purpose: Regression tests for Track A-218 permission UI overflow, oversized toolName sanitization, and mobile banner clamping.
 * Context: Verifies formatPermissionToolLabel, PermissionFeedbackBanner quick actions, InlinePermissionBar, PermissionTicketCard, and CSS budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t218-permission-ui-overflow-and-mobile-clamp.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  PERMISSION_TOOL_LABEL_MAX_LEN,
  formatPermissionToolLabel,
} from '../src/features/chat/permissionDisplayFormat.ts';
import { setUiLocale } from '../src/i18n/index.ts';
import type { PermissionTicketRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');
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

function makeHeredocTicket(overrides?: Partial<PermissionTicketRecord>): PermissionTicketRecord {
  const rawBody = Array.from({ length: 61 }, (_, idx) => `echo "step-${idx + 1} payload segment with extra args"`).join('\n');
  const rawCommand = `bash -lc "cat <<'EOF'\n${rawBody}\nEOF"`;
  return {
    requestId: 'req-a218-heredoc',
    daemonSessionId: 'sess-a218',
    conversationId: 'conv-a218',
    threadId: null,
    partnerId: 'lead-code',
    toolName: overrides?.toolName ?? rawCommand,
    summary: overrides?.summary ?? rawCommand,
    options: overrides?.options ?? [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
    status: overrides?.status ?? 'pending',
    createdAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

test('formatPermissionToolLabel collapses whitespace/newlines and bounds oversized commands', () => {
  assert.equal(formatPermissionToolLabel('bash'), 'bash');
  assert.equal(formatPermissionToolLabel('  run_command \n\t '), 'run_command');
  assert.equal(formatPermissionToolLabel('   \n\t  '), '');

  const heredoc = makeHeredocTicket().toolName;
  assert.ok(heredoc.length > 2000);
  const formatted = formatPermissionToolLabel(heredoc);
  assert.ok(formatted.length <= PERMISSION_TOOL_LABEL_MAX_LEN);
  assert.equal(formatted.includes('\n'), false);
  assert.equal(formatted.endsWith('…'), true);
  assert.ok(formatted.startsWith('bash -lc "cat'));
});

function escapeHtmlForMatch(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

test('PermissionFeedbackBanner clamps oversized toolName, exposes inline Allow/Deny for standard tickets, and hides buttons for ask_question', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { PermissionFeedbackBanner, pickBannerPermissionOptions }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/PermissionFeedbackBanner.tsx'),
  ]);

  const picked = pickBannerPermissionOptions(
    makeHeredocTicket({
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    }),
  );
  assert.equal(picked.allowOpt?.optionId, 'allow_once');
  assert.equal(picked.rejectOpt?.optionId, 'reject_once');
  assert.deepEqual(pickBannerPermissionOptions(makeHeredocTicket({ options: [] })), { allowOpt: null, rejectOpt: null });

  const ticket = makeHeredocTicket();
  const expectedTool = escapeHtmlForMatch(formatPermissionToolLabel(ticket.toolName));

  const zhHtml = renderToStaticMarkup(
    createElement(PermissionFeedbackBanner, {
      ticket,
      partnerName: 'Lead Code',
      declineOnSend: true,
      onToggleDeclineOnSend: () => undefined,
    }),
  );
  assert.match(zhHtml, /data-testid="permission-feedback-banner"/);
  assert.match(zhHtml, /data-testid="permission-feedback-toggle"/);
  assert.match(zhHtml, /data-testid="permission-feedback-hint"/);
  assert.match(zhHtml, /data-testid="permission-feedback-allow"/);
  assert.match(zhHtml, /data-testid="permission-feedback-deny"/);
  assert.ok(zhHtml.includes(expectedTool));
  assert.equal(zhHtml.includes('step-61 payload segment'), true, 'title attribute preserves full raw command');
  assert.equal(zhHtml.includes(`请求 ${expectedTool}<`), true, 'visible label uses sanitized single-line tool label');

  const askTicket = makeHeredocTicket({
    requestId: 'req-ask-1',
    toolName: 'ask_question',
    summary: 'Pick target',
    questions: [{ question: 'Pick target', options: [{ label: 'A' }] }],
  });
  const askHtml = renderToStaticMarkup(
    createElement(PermissionFeedbackBanner, {
      ticket: askTicket,
      partnerName: 'Lead Code',
      declineOnSend: true,
      onToggleDeclineOnSend: () => undefined,
    }),
  );
  assert.equal(askHtml.includes('data-testid="permission-feedback-allow"'), false);
  assert.equal(askHtml.includes('data-testid="permission-feedback-deny"'), false);

  try {
    setUiLocale('en-US');
    const enHtml = renderToStaticMarkup(
      createElement(PermissionFeedbackBanner, {
        ticket,
        partnerName: 'Lead Code',
        declineOnSend: false,
        onToggleDeclineOnSend: () => undefined,
      }),
    );
    assert.equal(CJK_RE.test(enHtml), false, `Unexpected CJK in en-US PermissionFeedbackBanner: ${enHtml}`);
    assert.match(enHtml, /Pending approval: Lead Code requested/);
  } finally {
    setUiLocale('system');
  }
});

test('InlinePermissionBar and PermissionTicketCard sanitize badge toolName while keeping full summary scrollable', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { InlinePermissionBar }, { PermissionTicketCard }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/InlinePermissionBar.tsx'),
    import('../src/features/threads-cards/PermissionTicketCard.tsx'),
  ]);

  const ticketWithEmptySummary = makeHeredocTicket({ summary: '' });
  const expectedBadge = escapeHtmlForMatch(formatPermissionToolLabel(ticketWithEmptySummary.toolName));

  try {
    setUiLocale('en-US');
    const inlineHtml = renderToStaticMarkup(
      createElement(InlinePermissionBar, { ticket: ticketWithEmptySummary, partnerName: 'Lead Code' }),
    );
    assert.equal(CJK_RE.test(inlineHtml), false, `Unexpected CJK in en-US InlinePermissionBar: ${inlineHtml}`);
    assert.match(inlineHtml, /class="mbot-inline-perm__partner"[^>]*>Lead Code</);
    assert.match(inlineHtml, /class="mbot-inline-perm__tool-text">/);
    assert.ok(inlineHtml.includes(`>${expectedBadge}<`));
    assert.match(inlineHtml, /class="mbot-inline-perm__summary"[^>]*>[\s\S]*step-61 payload segment/);

    const cardHtml = renderToStaticMarkup(
      createElement(PermissionTicketCard, { ticket: ticketWithEmptySummary, partnerName: 'Lead Code' }),
    );
    assert.equal(CJK_RE.test(cardHtml), false, `Unexpected CJK in en-US PermissionTicketCard: ${cardHtml}`);
    assert.match(cardHtml, /class="mbot-card-title__name"[^>]*>Lead Code</);
    assert.match(cardHtml, /class="mbot-card-title__tool-text">/);
    assert.ok(cardHtml.includes(`>${expectedBadge}<`));
    assert.match(cardHtml, /class="mbot-ticket-card__operation chat-content-text"[^>]*>[\s\S]*step-61 payload segment/);
  } finally {
    setUiLocale('system');
  }
});

test('CSS mobile clamp, header truncation, scroll containment, and structural budgets hold across all A-218 files', () => {
  const readRel = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  const composerQueueCss = readRel('packages/web-ui/src/features/composer/composerQueue.css');
  const trajectoryCss = readRel('packages/web-ui/src/features/chat/trajectory.css');
  const threadsCardsCss = readRel('packages/web-ui/src/features/threads-cards/threadsCards.css');
  const tokensCss = readRel('packages/web-ui/src/styles/tokens.css');

  // composerQueue.css: bounded height + 2-line mobile clamp + overscroll containment + zero -webkit-overflow-scrolling
  assert.match(composerQueueCss, /\.mbot-message-edit-banner\s*\{[^}]*max-height:\s*120px;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
  assert.match(composerQueueCss, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.mbot-message-edit-banner\s*\{[^}]*max-height:\s*min\(26dvh,\s*116px\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
  assert.match(composerQueueCss, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.mbot-message-edit-banner__label\s*\{[^}]*-webkit-line-clamp:\s*2;[^}]*-webkit-box-orient:\s*vertical;[^}]*overflow:\s*hidden;[^}]*overflow-wrap:\s*anywhere;/);

  // trajectory.css: header non-squeeze + tool ellipsis + bounded scrollable summary
  assert.match(trajectoryCss, /\.mbot-inline-perm__title\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);
  assert.match(trajectoryCss, /\.mbot-inline-perm__partner\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/);
  assert.match(trajectoryCss, /\.mbot-inline-perm__tool\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);
  assert.match(trajectoryCss, /\.mbot-inline-perm__tool-text\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/);
  assert.match(trajectoryCss, /\.mbot-inline-perm__summary\s*\{[^}]*max-height:\s*180px;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*overflow-wrap:\s*anywhere;/);
  assert.match(trajectoryCss, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.mbot-inline-perm__summary\s*\{\s*max-height:\s*min\(32dvh,\s*160px\);/);

  // threadsCards.css: header non-squeeze + tool ellipsis + bounded scrollable operation
  assert.match(threadsCardsCss, /\.mbot-card-title\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);
  assert.match(threadsCardsCss, /\.mbot-card-title__name\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/);
  assert.match(threadsCardsCss, /\.mbot-card-title__tool\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);
  assert.match(threadsCardsCss, /\.mbot-card-title__tool-text\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/);
  assert.match(threadsCardsCss, /\.mbot-ticket-card__operation\s*\{[^}]*max-height:\s*180px;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*overflow-wrap:\s*anywhere;/);
  assert.match(threadsCardsCss, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.mbot-ticket-card__operation\s*\{\s*max-height:\s*min\(32dvh,\s*160px\);/);

  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  for (const css of [composerQueueCss, trajectoryCss, threadsCardsCss]) {
    assert.equal(/-webkit-overflow-scrolling/i.test(css), false);
    assert.equal(/backdrop-filter\s*:/i.test(css), false);
    for (const match of css.matchAll(/var\((--[a-zA-Z0-9-]+)(?:\s*,[^)]+)?\)/g)) {
      assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]}`);
    }
  }

  const budgets: Array<[string, number]> = [
    ['packages/web-ui/src/features/chat/permissionDisplayFormat.ts', 500],
    ['packages/web-ui/src/features/chat/InlinePermissionBar.tsx', 500],
    ['packages/web-ui/src/features/chat/trajectory.css', 490],
    ['packages/web-ui/src/features/composer/PermissionFeedbackBanner.tsx', 500],
    ['packages/web-ui/src/features/composer/composerQueue.css', 500],
    ['packages/web-ui/src/features/threads-cards/PermissionTicketCard.tsx', 500],
    ['packages/web-ui/src/features/threads-cards/threadsCards.css', 500],
  ];

  for (const [rel, maxLines] of budgets) {
    const content = readRel(rel);
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
    assert.equal(/\/Users\//.test(content), false, `D7 leak in ${rel}`);
    if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
      assert.equal(/\benum\s+[A-Za-z0-9_]+/.test(content), false, `Non-erasable enum in ${rel}`);
      const abs = path.join(REPO_ROOT, rel);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkFn = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeded 50 lines (${end - start + 1})`);
        }
        ts.forEachChild(node, checkFn);
      };
      checkFn(sf);
    }
  }
});
