/**
 * Purpose: Regression & unit tests for Track T135 (compact live step spacing, mobile sidebar de-clutter & long-press, composer skipped-badge removal).
 * Context: Verifies CSS rhythm, mobile sidebar specificity/compatibility, ConversationRow touch long-press, and composer dispatch filtering.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/t135-live-spacing-mobile-sidebar-and-composer-badges.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { filterVisibleComposerDispatches as filterDirect } from '../src/features/composer/composerDispatchFilter.ts';
import {
  filterVisibleComposerDispatches as filterFromModel,
  formatDispatchBadgeLabel,
} from '../src/features/composer/composerModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ActivePartnerTurn, ConversationRecord, MessageDispatchResult, RegisteredPartnerRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8');
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))) return;
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      cc += 1;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

describe('T135 Pillar 3: Composer skipped-badge removal & woken suppression', () => {
  it('filters skipped and woken receipts regardless of runningTurns activity, and preserves queued/steered', async () => {
    ensureTsxHooks();
    const { filterVisibleComposerDispatches: filterFromIndex } = await import('../src/features/composer/index.ts');
    assert.equal(filterDirect, filterFromModel);
    assert.equal(filterDirect, filterFromIndex);

    const dispatches: MessageDispatchResult[] = [
      { partnerId: 'tunnelflow', action: 'skipped', reason: 'not_mentioned' },
      { partnerId: 'alpha', action: 'woken' },
      { partnerId: 'beta', action: 'woken' },
      { partnerId: 'gamma', action: 'queued', receipt: { recipientId: 'gamma', wakeKind: 'queued', queueDepth: 2, otherQueuedPreviews: [] } },
      { partnerId: 'delta', action: 'steered' },
    ];
    const runningTurns: Array<Pick<ActivePartnerTurn, 'partnerId' | 'status'>> = [
      { partnerId: 'alpha', status: 'running' },
      { partnerId: 'beta', status: 'completed' },
      { partnerId: 'gamma', status: 'running' },
    ];

    const visible = filterDirect(dispatches, runningTurns);
    assert.deepEqual(
      visible.map((d) => `${d.partnerId}:${d.action}`),
      ['gamma:queued', 'delta:steered'],
    );
    assert.equal(visible.some((d) => d.action === 'skipped'), false);
    assert.equal(visible.some((d) => d.action === 'woken'), false);
    assert.equal(filterDirect(dispatches).map((d) => d.action).includes('skipped'), false);
    assert.equal(filterDirect(dispatches).map((d) => d.action).includes('woken'), false);
    assert.equal(formatDispatchBadgeLabel({ partnerId: 'tunnelflow', action: 'skipped' }), 'tunnelflow · 已跳过');
    assert.equal(formatDispatchBadgeLabel(dispatches[3]), 'gamma · 排队中 (2)');
  });

  it('wires filterVisibleComposerDispatches in ComposerBar and omits 已跳过 and woken badges in ComposerBar SSR', async (t) => {
    const composerSrc = readSrc('features/composer/ComposerBar.tsx');
    assert.match(composerSrc, /filterVisibleComposerDispatches\(state\.lastDispatches,\s*state\.runningTurns\)/);

    ensureTsxHooks();
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');
    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });

    const conv: ConversationRecord = {
      id: 'conv-t135-1', kind: 'group', title: 'T135 Group', replyMode: 'mentioned', cwd: '/repo', keepAlive: true,
      members: [
        { conversationId: 'conv-t135-1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv-t135-1', partnerId: 'tunnelflow', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:00Z',
    };
    const partners: RegisteredPartnerRecord[] = [
      { partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha1', updatedAt: '2026-12-12T10:00:00Z' },
      { partnerId: 'tunnelflow', name: 'TunnelFlow', description: 'TF', defaultHarness: 'agy', modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha2', updatedAt: '2026-12-12T10:00:00Z' },
    ];
    const activeTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-t135', turnId: 'turn-t135', partnerId: 'alpha', conversationId: 'conv-t135-1', threadId: null,
      status: 'running', textBuffer: '', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [], startedAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:01Z',
    };
    globalThis.fetch = async (input, init) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok(partners);
      if (p === '/api/conversations') return ok([conv]);
      if (p === '/api/conversations/conv-t135-1') return ok({ ...conv, pendingPermissions: [], activeTurns: [activeTurn] });
      if (p === '/api/conversations/conv-t135-1/messages' && init?.method === 'POST') {
        return ok({
          userMessage: { id: 'm-1', conversationId: 'conv-t135-1', threadId: null, seq: 1, senderKind: 'user', senderId: 'user', content: '@alpha hi', createdAt: '2026-12-12T10:00:02Z' },
          dispatches: [{ partnerId: 'alpha', action: 'woken' }, { partnerId: 'tunnelflow', action: 'skipped', reason: 'not_mentioned' }],
        });
      }
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: 1, partnerCount: 2 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class { addEventListener(): void {} close(): void {} };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4311');
    await daemonStore.selectConversation('conv-t135-1');
    await daemonStore.sendMessage({ conversationId: 'conv-t135-1', content: '@alpha hi' });

    const html = renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-t135-1', threadId: null }));
    assert.equal(html.includes('data-testid="running-control-bar"'), false);
    assert.equal(html.includes('mbot-composer-running-bar'), false);
    assert.match(html, /mbot-composer-send-btn--stop/);
    assert.equal(html.includes('已跳过'), false);
    assert.equal(html.includes('已唤醒'), false);
    assert.equal(html.includes('Woken'), false);
  });
});

describe('T135 Pillar 2: Mobile sidebar de-clutter & ConversationRow touch long-press', () => {
  it('removes blanket unselected row action reveal and uses transparent 30x30 mobile actions', () => {
    const mobileCss = readSrc('features/sidebar/sidebarMobile.css');
    const groupCss = readSrc('features/sidebar/sidebarGroupChats.css');

    assert.doesNotMatch(mobileCss, /padding-right:\s*84px/);
    assert.doesNotMatch(mobileCss, /@media\s*\(hover:\s*none\)\s*and\s*\(max-width:\s*640px\)\s*\{[^}]*\.mbot-conv-actions\s*\{\s*opacity:\s*1/s);
    assert.doesNotMatch(groupCss, /@media\s*\(hover:\s*none\)\s*\{[^}]*\.mbot-group-chats-section\s+\.mbot-conv-actions\s*\{\s*opacity:\s*1/s);
    assert.doesNotMatch(mobileCss, /\.mbot-partner-row__config-btn\s*\{[^}]*opacity:\s*0\.9/s);

    assert.match(mobileCss, /\.mbot-conv-row-wrap:has\(\.mbot-conv-row--selected\)\s+\.mbot-conv-actions/);
    assert.match(mobileCss, /\.mbot-conv-row-wrap--menu-open\s+\.mbot-conv-actions/);
    assert.match(mobileCss, /\.mbot-conv-row-wrap:has\(\.mbot-conv-row--selected\)\s+\.mbot-conv-row[\s\S]*?padding-right:\s*38px/);
    assert.match(mobileCss, /\.mbot-conv-action-btn:not\(\.mbot-conv-action-btn--group-settings\)\s*\{\s*display:\s*none;/);
    assert.match(mobileCss, /\.mbot-conv-more-btn\s*\{[\s\S]*?width:\s*30px;[\s\S]*?height:\s*30px;[\s\S]*?background:\s*transparent;/);
    assert.match(mobileCss, /\.mbot-view-opts-btn\s*\{[\s\S]*?background:\s*transparent;/);

    // Compatibility guardrails for t41, t49, and t103
    assert.match(mobileCss, /\.mbot-sidebar-header\s*\{[\s\S]*?height:\s*40px/);
    assert.match(mobileCss, /\.mbot-sidebar-header\s+\.mbot-drag-spacer\s*\{[\s\S]*?display:\s*none/);
    assert.doesNotMatch(groupCss, /\.mbot-conv-row-wrap--selected\s+\.mbot-conv-actions/);
    assert.doesNotMatch(groupCss, /\.mbot-conv-row-wrap:focus-within\s+\.mbot-conv-actions/);
  });

  it('wires touch long-press handlers in ConversationRow and renders SSR cleanly', async () => {
    const rowSrc = readSrc('features/sidebar/ConversationRow.tsx');
    assert.match(rowSrc, /LONG_PRESS_DELAY_MS\s*=\s*420/);
    assert.match(rowSrc, /LONG_PRESS_MOVE_THRESHOLD_PX\s*=\s*10/);
    assert.match(rowSrc, /onTouchStart/);
    assert.match(rowSrc, /onTouchMove/);
    assert.match(rowSrc, /onTouchEnd/);
    assert.match(rowSrc, /onTouchCancel/);
    assert.match(rowSrc, /consumeLongPress/);

    ensureTsxHooks();
    const { ConversationRow } = await import('../src/features/sidebar/ConversationRow.tsx');
    const conv: ConversationRecord = {
      id: 'conv-row-t135', kind: 'dm', title: 'Row Long Press', replyMode: 'all', cwd: '/repo', keepAlive: false,
      members: [{ conversationId: 'conv-row-t135', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:00Z',
    };
    const html = renderToStaticMarkup(createElement(ConversationRow, {
      conversation: conv,
      partners: [],
      preview: { text: 'hello', timestamp: '2026-12-12T10:00:00Z' },
      runningSummary: null,
      attention: { unreadCount: 0, pendingPermissionCount: 0, isThinking: false },
      selected: false,
      pinned: false,
      onSelect: () => undefined,
      onTogglePin: () => undefined,
      onMarkRead: () => undefined,
    }));
    assert.match(html, /Row Long Press/);
    assert.match(html, /mbot-conv-row/);
  });
});

describe('T135 Pillar 1 & Quality Budgets: Compact live step spacing, tokens, and AST limits', () => {
  it('enforces compact <= 4px live intra-turn CSS, zero backdrop-filter, and 100% defined tokens', () => {
    const interleavedCss = readSrc('features/chat/interleavedSegments.css');
    const trajectoryCss = readSrc('features/chat/trajectory.css');
    const processDrawerCss = readSrc('features/chat/processDrawer.css');
    const chatMobileCss = readSrc('features/chat/chatMobile.css');

    assert.match(interleavedCss, /\.mbot-interleaved-segments\s*\{[^}]*gap:\s*4px;/);
    assert.match(interleavedCss, /\.mbot-virtual-row\.mbot-virtual-row--intra-turn\s*\{\s*padding-top:\s*2px;/);
    assert.match(interleavedCss, /\.mbot-chat-stream--compact\s+\.mbot-virtual-row\.mbot-virtual-row--intra-turn\s*\{\s*padding-top:\s*2px;/);
    assert.match(interleavedCss, /\.mbot-msg-row--continuation\s+\.mbot-msg-body\s*\{\s*gap:\s*3px;/);
    assert.match(trajectoryCss, /\.mbot-trajectory--embedded,\s*\.mbot-trajectory--flat\s*\{\s*padding:\s*0;\s*gap:\s*2px;/);
    assert.match(processDrawerCss, /\.mbot-trajectory--embedded,\s*\.mbot-trajectory--flat\s*\{\s*padding:\s*0;\s*gap:\s*2px;/);
    assert.match(trajectoryCss, /\.mbot-gutter-tree\s*\{[^}]*margin:\s*1px\s+0\s+2px\s+5px;[^}]*gap:\s*3px;/);
    assert.match(chatMobileCss, /\.mbot-msg-row--continuation\s+\.mbot-avatar--spacer\s*\{[^}]*display:\s*none;/);

    const tokensCss = readSrc('styles/tokens.css');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const cssFiles = [
      'features/chat/interleavedSegments.css',
      'features/chat/trajectory.css',
      'features/chat/processDrawer.css',
      'features/chat/chatMobile.css',
      'features/sidebar/sidebarMobile.css',
      'features/sidebar/sidebarGroupChats.css',
    ];
    for (const rel of cssFiles) {
      const css = readSrc(rel);
      assert.doesNotMatch(css, /backdrop-filter/i, `Unexpected backdrop-filter in ${rel}`);
      for (const match of css.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
        assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in ${rel}`);
      }
    }
  });

  it('enforces line caps, <= 50L functions, CC <= 10, erasableSyntaxOnly, and D7 clean paths', () => {
    const fileCaps: ReadonlyArray<readonly [string, number]> = [
      ['features/chat/interleavedSegments.css', 500],
      ['features/chat/trajectory.css', 490],
      ['features/chat/processDrawer.css', 500],
      ['features/chat/chatMobile.css', 500],
      ['features/sidebar/sidebarMobile.css', 500],
      ['features/sidebar/sidebarGroupChats.css', 500],
      ['features/sidebar/ConversationRow.tsx', 490],
      ['features/composer/composerDispatchFilter.ts', 45],
      ['features/composer/composerModel.ts', 500],
      ['features/composer/ComposerBar.tsx', 480],
      ['features/composer/index.ts', 100],
    ];
    for (const [rel, cap] of fileCaps) {
      const text = readSrc(rel);
      const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= cap, `${rel} exceeded ${cap}L (${lines})`);
      assert.equal(/\/Users\//.test(text), false, `D7 leak in ${rel}`);
    }

    const ccExemptFiles = new Set(['features/composer/composerModel.ts']);
    const tsFiles = [
      'features/sidebar/ConversationRow.tsx',
      'features/composer/composerDispatchFilter.ts',
      'features/composer/composerModel.ts',
      'features/composer/ComposerBar.tsx',
      'features/composer/index.ts',
    ];
    for (const rel of tsFiles) {
      const text = readSrc(rel);
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (n: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(n), false, `Disallowed enum in ${rel}`);
        if (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `Function > 50L in ${rel}:${start + 1}`);
          if (!ccExemptFiles.has(rel)) {
            const cc = calcCyclomaticComplexity(n);
            assert.ok(cc <= 10, `CC ${cc} > 10 in ${rel}:${start + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
