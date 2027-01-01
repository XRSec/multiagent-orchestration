/**
 * Purpose: Regression and DOM verification tests for A-158 (display-name-only chat sender headers without ID chips or raw-ID fallbacks).
 * Context: Executes deterministically under Node >= 22.18 type stripping with TSX registerHooks and react-dom/server SSR.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a158-sender-badge.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import type { ActivePartnerTurn, ChatMessageRecord, NormalizedToolCall } from '../src/types/index.ts';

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

function makePartnerMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1,
    id: 'msg-a158-1',
    streamSeq: 1,
    conversationId: 'conv-a158',
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-code',
    content: 'Verified fix.',
    mentions: [],
    createdAt: '2026-12-19T10:00:00.000Z',
    ...overrides,
  };
}

function makeActiveTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  const call: NormalizedToolCall = {
    toolCallId: 'tc-a158-1',
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: { path: 'src/app.ts' },
    status: 'completed',
  };
  return {
    turnId: 'turn-a158-1',
    conversationId: 'conv-a158',
    threadId: null,
    partnerId: 'lead-code',
    daemonSessionId: 'ds-a158-1',
    status: 'running',
    textBuffer: 'Checking files...',
    thinkingBuffer: '',
    toolCalls: { [call.toolCallId]: call },
    toolCallOrder: [call.toolCallId],
    startedAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:02.000Z',
    ...overrides,
  };
}

function extractHeaderMetaHtml(html: string): string {
  const start = html.indexOf('<div class="mbot-msg-meta">');
  assert.ok(start >= 0, 'Expected .mbot-msg-meta header element in rendered markup');
  let depth = 0;
  let pos = start;
  while (pos < html.length) {
    const nextOpen = html.indexOf('<div', pos);
    const nextClose = html.indexOf('</div>', pos);
    assert.ok(nextClose >= 0, 'Unclosed .mbot-msg-meta element');
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      pos = nextOpen + 4;
    } else {
      depth -= 1;
      pos = nextClose + 6;
      if (depth === 0) return html.slice(start, pos);
    }
  }
  throw new Error('Failed to slice .mbot-msg-meta element');
}

function extractSenderText(metaHtml: string): string {
  const match = /<span class="mbot-msg-sender">([^<]*)<\/span>/.exec(metaHtml);
  assert.ok(match, `Expected .mbot-msg-sender span in header: ${metaHtml}`);
  return match[1];
}

function countMonoNeutralBadges(metaHtml: string): number {
  return (metaHtml.match(/mbot-badge--neutral|mbot-badge--mono/g) ?? []).length;
}

function assertNoIdInTooltipOrAria(metaHtml: string, rawId: string): void {
  const attrMatches = [...metaHtml.matchAll(/(?:title|aria-label)="([^"]*)"/g)].map((m) => m[1]);
  for (const val of attrMatches) {
    assert.equal(val.includes(rawId), false, `Header tooltip/aria-label unexpectedly leaked ID "${rawId}": ${val}`);
  }
}

test('senderBadgeVisibility helpers enforce display-name-only headers and localized missing-name fallbacks', async (t) => {
  initUiI18n();
  const prevLang = i18n.language;
  t.after(async () => {
    await i18n.changeLanguage(prevLang);
  });

  const {
    shouldShowSenderIdBadge,
    resolveGenericSenderLabel,
    resolveChatSenderDisplayName,
  } = await import('../src/features/chat/senderBadgeVisibility.ts');

  assert.equal(shouldShowSenderIdBadge('Lead Code', 'lead-code'), false);
  assert.equal(shouldShowSenderIdBadge('lead-code', 'lead-code'), false);
  assert.equal(shouldShowSenderIdBadge('', 'default-agy'), false);

  await i18n.changeLanguage('en-US');
  assert.equal(resolveGenericSenderLabel('partner'), 'Partner');
  assert.equal(resolveGenericSenderLabel('user'), 'You');
  assert.equal(resolveGenericSenderLabel('system'), 'System');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: 'Lead Code' }), 'Lead Code');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: 'lead-code' }), 'lead-code');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: '' }), 'Partner');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: '   ' }), 'Partner');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: null }), 'Partner');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'user', displayName: '' }), 'You');

  await i18n.changeLanguage('zh-CN');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: '' }), '伙伴');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'partner', displayName: 'architect' }), 'architect');
  assert.equal(resolveChatSenderDisplayName({ senderKind: 'user', displayName: '  ' }), '你');
});

test('MessageBubble header DOM removes ID chip, keeps equal display names, uses localized fallback for missing names, and preserves metadata', async (t) => {
  ensureTsxHooks();
  initUiI18n();
  const prevLang = i18n.language;
  t.after(async () => {
    await i18n.changeLanguage(prevLang);
  });

  const [{ createElement }, { renderToStaticMarkup }, { MessageBubble }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageBubble.tsx'),
  ]);

  await i18n.changeLanguage('en-US');

  // 1. Distinct name + agentSlug + desktop & compact/mobile variants
  const distinctMsg = makePartnerMessage({
    id: 'msg-distinct',
    senderId: 'lead-code',
    meta: {
      trajectory: {
        agentSlug: 'custom-slug',
        thinking: 'Inspecting code',
        toolCalls: [
          { toolCallId: 'tc-1', toolName: 'read_file', kind: 'read', status: 'completed', rawInput: { path: 'a.ts' } },
        ],
      },
    },
  });
  for (const compact of [false, true]) {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: distinctMsg,
      conversationId: 'conv-a158',
      threadId: null,
      senderLabel: 'Lead Code',
      compact,
    }));
    const meta = extractHeaderMetaHtml(html);
    assert.equal(extractSenderText(meta), 'Lead Code');
    assert.equal(countMonoNeutralBadges(meta), 0, `ID chip must be removed (compact=${compact})`);
    assert.equal(meta.includes('lead-code'), false, 'Raw senderId must not appear in header DOM');
    assert.equal(meta.includes('custom-slug'), false, 'agentSlug must not appear as ID chip in header DOM');
    assertNoIdInTooltipOrAria(meta, 'lead-code');
    assertNoIdInTooltipOrAria(meta, 'custom-slug');
    assert.ok(html.includes('data-message-id="msg-distinct"'), 'Internal data-message-id must be preserved');
    assert.ok(html.includes('mbot-entity-avatar'), 'Avatar must be preserved');
    assert.ok(meta.includes('mbot-avatar--inline'), 'Mobile inline avatar must be preserved');
    assert.ok(meta.includes('mbot-msg-time'), 'Timestamp must be preserved');
    assert.ok(html.includes('data-testid="settled-execution-summary"'), 'Tool trajectory summary must be preserved');
  }

  // 2. Real display name equal to ID must be kept without ID chip or tooltip leak
  const equalMsg = makePartnerMessage({ id: 'msg-equal', senderId: 'architect' });
  const equalHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: equalMsg,
    conversationId: 'conv-a158',
    threadId: null,
    senderLabel: 'architect',
  }));
  const equalMeta = extractHeaderMetaHtml(equalHtml);
  assert.equal(extractSenderText(equalMeta), 'architect');
  assert.equal(countMonoNeutralBadges(equalMeta), 0);
  assertNoIdInTooltipOrAria(equalMeta, 'architect');

  // 3. Missing / blank name uses localized generic label, never raw ID (en-US & zh-CN)
  const missingMsg = makePartnerMessage({ id: 'msg-missing', senderId: 'zxq-raw-id' });
  const missingEnHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: missingMsg,
    conversationId: 'conv-a158',
    threadId: null,
    senderLabel: '   ',
  }));
  const missingEnMeta = extractHeaderMetaHtml(missingEnHtml);
  assert.equal(extractSenderText(missingEnMeta), 'Partner');
  assert.equal(missingEnMeta.includes('zxq-raw-id'), false);
  assert.ok(missingEnMeta.includes('>P<'), 'Avatar initial should derive from generic fallback label, not raw ID');
  assertNoIdInTooltipOrAria(missingEnMeta, 'zxq-raw-id');

  await i18n.changeLanguage('zh-CN');
  const missingZhHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: missingMsg,
    conversationId: 'conv-a158',
    threadId: null,
    senderLabel: '',
  }));
  const missingZhMeta = extractHeaderMetaHtml(missingZhHtml);
  assert.equal(extractSenderText(missingZhMeta), '伙伴');
  assert.equal(missingZhMeta.includes('zxq-raw-id'), false);
  assertNoIdInTooltipOrAria(missingZhMeta, 'zxq-raw-id');

  // 4. User message with missing label uses localized generic user label
  const userMissingMsg = makePartnerMessage({ id: 'msg-u-missing', senderKind: 'user', senderId: 'user-raw-99' });
  const userZhHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: userMissingMsg,
    conversationId: 'conv-a158',
    threadId: null,
    senderLabel: '',
  }));
  const userZhMeta = extractHeaderMetaHtml(userZhHtml);
  assert.equal(extractSenderText(userZhMeta), '你');
  assert.equal(userZhMeta.includes('user-raw-99'), false);
});

test('ActiveTurnTrajectory and PartnerTurnHeader show display name only for equal, distinct, and missing names', async (t) => {
  ensureTsxHooks();
  initUiI18n();
  const prevLang = i18n.language;
  t.after(async () => {
    await i18n.changeLanguage(prevLang);
  });

  const [{ createElement }, { renderToStaticMarkup }, { PartnerTurnHeader, PartnerTurnTrajectory }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ActiveTurnTrajectory.tsx'),
  ]);

  await i18n.changeLanguage('en-US');

  // Distinct name on active header
  const distinctHtml = renderToStaticMarkup(createElement(PartnerTurnHeader, {
    partnerId: 'lead-code',
    partnerName: 'Lead Code',
    isRunning: true,
  }));
  const distinctMeta = extractHeaderMetaHtml(distinctHtml);
  assert.equal(extractSenderText(distinctMeta), 'Lead Code');
  assert.equal(distinctMeta.includes('lead-code'), false);
  assert.equal(countMonoNeutralBadges(distinctMeta), 0);
  assertNoIdInTooltipOrAria(distinctMeta, 'lead-code');
  assert.ok(distinctMeta.includes('mbot-avatar--inline'));
  assert.ok(distinctMeta.includes('Running'), 'Running status badge must be preserved');

  // Equal name on active trajectory (desktop & compact/mobile)
  for (const compact of [false, true]) {
    const turn = makeActiveTurn({ partnerId: 'architect' });
    const turnHtml = renderToStaticMarkup(createElement(PartnerTurnTrajectory, {
      turn,
      partnerName: 'architect',
      tickets: [],
      compact,
      collapsibleProcess: true,
      processExpanded: true,
    }));
    const meta = extractHeaderMetaHtml(turnHtml);
    assert.equal(extractSenderText(meta), 'architect');
    assert.equal(countMonoNeutralBadges(meta), 0);
    assertNoIdInTooltipOrAria(meta, 'architect');
    assert.ok(turnHtml.includes('mbot-entity-avatar'), 'Active turn avatar must be preserved');
    assert.ok(turnHtml.includes('data-testid="live-turn-process-bar"'), 'Active turn process bar must be preserved');
    assert.ok(
      turnHtml.includes('data-testid="action-group-fold-trigger"') || turnHtml.includes('read_file') || turnHtml.includes('app.ts'),
      'Active turn tool details must be preserved',
    );
  }

  // Missing name on active turn uses localized fallback, never raw partnerId
  const missingTurn = makeActiveTurn({ partnerId: 'qzw-secret-partner' });
  const missingEnTurnHtml = renderToStaticMarkup(createElement(PartnerTurnTrajectory, {
    turn: missingTurn,
    partnerName: '  ',
    tickets: [],
  }));
  const missingEnMeta = extractHeaderMetaHtml(missingEnTurnHtml);
  assert.equal(extractSenderText(missingEnMeta), 'Partner');
  assert.equal(missingEnMeta.includes('qzw-secret-partner'), false);
  assert.ok(missingEnMeta.includes('>P<'));
  assertNoIdInTooltipOrAria(missingEnMeta, 'qzw-secret-partner');

  await i18n.changeLanguage('zh-CN');
  const missingZhHeaderHtml = renderToStaticMarkup(createElement(PartnerTurnHeader, {
    partnerId: 'qzw-secret-partner',
    partnerName: '',
    isRunning: false,
  }));
  const missingZhMeta = extractHeaderMetaHtml(missingZhHeaderHtml);
  assert.equal(extractSenderText(missingZhMeta), '伙伴');
  assert.equal(missingZhMeta.includes('qzw-secret-partner'), false);
  assertNoIdInTooltipOrAria(missingZhMeta, 'qzw-secret-partner');
});

test('Owned source files satisfy line, function length, cyclomatic complexity, erasableSyntaxOnly, and D7 hygiene budgets', () => {
  const targets: ReadonlyArray<{ rel: string; maxLines: number; checkAllFns: boolean; fns?: Set<string> }> = [
    { rel: 'features/chat/senderBadgeVisibility.ts', maxLines: 500, checkAllFns: true },
    {
      rel: 'features/chat/MessageBubble.tsx',
      maxLines: 490,
      checkAllFns: false,
      fns: new Set(['MessageHeaderRow', 'MessageBubble']),
    },
    {
      rel: 'features/chat/ActiveTurnTrajectory.tsx',
      maxLines: 500,
      checkAllFns: false,
      fns: new Set(['PartnerTurnAvatar', 'PartnerTurnHeader', 'PartnerTurnTrajectory']),
    },
  ];

  const isFnNode = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const readFnName = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    return null;
  };
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (n: ts.Node): void => {
      if (n !== fnNode && isFnNode(n)) return;
      if (
        ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
        ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) ||
        ts.isCaseClause(n) || ts.isConditionalExpression(n) || ts.isCatchClause(n)
      ) cc += 1;
      else if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) cc += 1;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };

  for (const target of targets) {
    const src = fs.readFileSync(path.join(WEB_UI_SRC, target.rel), 'utf8');
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= target.maxLines, `${target.rel} exceeds ${target.maxLines}L (${lines}L)`);
    assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${target.rel} contains machine-specific path`);

    const sf = ts.createSourceFile(
      target.rel,
      src,
      ts.ScriptTarget.ES2022,
      true,
      target.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const check = (node: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(node), false, `${target.rel} uses forbidden TypeScript enum`);
      if (isFnNode(node)) {
        const name = readFnName(node);
        if (target.checkAllFns || (name !== null && target.fns?.has(name))) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const fnLen = end - start + 1;
          const cc = countCc(node);
          assert.ok(fnLen <= 50, `${target.rel}:${start} (${name ?? 'anon'}) exceeds 50L (${fnLen}L)`);
          assert.ok(cc <= 10, `${target.rel}:${start} (${name ?? 'anon'}) exceeds CC<=10 (CC=${cc})`);
        }
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
