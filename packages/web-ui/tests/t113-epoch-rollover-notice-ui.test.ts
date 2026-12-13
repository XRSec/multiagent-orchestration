/**
 * Purpose: Unit, SSR, and CSS token audit tests for Track T113 Pillar 4 EpochRolloverNotice timeline divider.
 * Context: Verifies isEpochRolloverMessage, formatEpochRolloverFallbackCopy, EpochRolloverNotice, MessageBubble routing, and CSS hygiene.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t113-epoch-rollover-notice-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ChatMessageRecord } from '../src/types/index.ts';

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

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1,
    id: 'msg-rollover-1',
    streamSeq: 12,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'system',
    senderId: 'system',
    content: '',
    mentions: [],
    createdAt: '2026-12-12T09:00:00.000Z',
    ...overrides,
  };
}

function extractDeclaredCssTokens(tokensCss: string): Set<string> {
  const tokens = new Set<string>();
  const re = /(--[a-z0-9-]+)\s*:/gi;
  let match: RegExpExecArray | null = re.exec(tokensCss);
  while (match) {
    if (match[1]) tokens.add(match[1]);
    match = re.exec(tokensCss);
  }
  return tokens;
}

describe('T113 Pillar 4: EpochRolloverNotice & MessageBubble integration', () => {
  it('detects only system messages with meta.kind === epoch_rollover', async () => {
    ensureTsxHooks();
    const { isEpochRolloverMessage } = await import('../src/features/chat/EpochRolloverNotice.tsx');

    assert.equal(
      isEpochRolloverMessage(
        makeMessage({
          senderKind: 'system',
          meta: { kind: 'epoch_rollover', partnerId: 'lead-code', epochNo: 3, reason: 'token_watermark', previousTokens: 162_000, handoffLoaded: true },
        }),
      ),
      true,
    );
    assert.equal(isEpochRolloverMessage(makeMessage({ senderKind: 'system', content: '普通系统提示' })), false);
    assert.equal(isEpochRolloverMessage(makeMessage({ senderKind: 'system', meta: { kind: 'turn_error' } })), false);
    assert.equal(
      isEpochRolloverMessage(makeMessage({ senderKind: 'partner', senderId: 'lead-code', meta: { kind: 'epoch_rollover' } })),
      false,
    );
    assert.equal(isEpochRolloverMessage(makeMessage({ senderKind: 'user', senderId: 'user', meta: { kind: 'epoch_rollover' } })), false);
  });

  it('renders centered divider pill with provided content or zh-CN fallback for token_watermark and idle_expired', async () => {
    ensureTsxHooks();
    const { EpochRolloverNotice, formatEpochRolloverFallbackCopy } = await import(
      '../src/features/chat/EpochRolloverNotice.tsx'
    );

    const tokenWatermarkFallback = makeMessage({
      id: 'msg-wm-1',
      content: '   ',
      meta: {
        kind: 'epoch_rollover',
        partnerId: 'lead-code',
        epochNo: 4,
        reason: 'token_watermark',
        previousTokens: 162_400,
        handoffLoaded: true,
      },
    });
    assert.equal(
      formatEpochRolloverFallbackCopy(tokenWatermarkFallback),
      '上下文已达 162K · 已为 @lead-code 自动开启新会话（Epoch #4）并载入黑板记忆',
    );
    const wmHtml = renderToStaticMarkup(
      React.createElement(EpochRolloverNotice, { message: tokenWatermarkFallback, highlighted: true }),
    );
    assert.match(wmHtml, /class="mbot-epoch-rollover-divider mbot-msg-row--deep-link-highlight"/);
    assert.match(wmHtml, /role="separator"/);
    assert.match(wmHtml, /data-testid="epoch-rollover-notice"/);
    assert.match(wmHtml, /data-message-id="msg-wm-1"/);
    assert.match(wmHtml, /data-rollover-reason="token_watermark"/);
    assert.match(wmHtml, /class="mbot-epoch-rollover-divider__line"/);
    assert.match(wmHtml, /class="mbot-epoch-rollover-divider__pill"/);
    assert.match(wmHtml, /class="mbot-epoch-rollover-divider__text"/);
    assert.match(wmHtml, /上下文已达 162K · 已为 @lead-code 自动开启新会话（Epoch #4）并载入黑板记忆/);

    const idleExpiredFallback = makeMessage({
      id: 'msg-idle-1',
      content: '',
      meta: {
        kind: 'epoch_rollover',
        partnerId: 'researcher',
        epochNo: 2,
        reason: 'idle_expired',
        previousTokens: 48_000,
        handoffLoaded: true,
      },
    });
    assert.equal(
      formatEpochRolloverFallbackCopy(idleExpiredFallback),
      '缓存空闲超时 · 已为 @researcher 自动开启新会话（Epoch #2）并载入黑板记忆',
    );
    const idleHtml = renderToStaticMarkup(React.createElement(EpochRolloverNotice, { message: idleExpiredFallback }));
    assert.match(idleHtml, /data-rollover-reason="idle_expired"/);
    assert.match(idleHtml, /缓存空闲超时 · 已为 @researcher 自动开启新会话（Epoch #2）并载入黑板记忆/);

    const customContentMsg = makeMessage({
      id: 'msg-custom-1',
      content: '自定义滚动提示文本',
      meta: { kind: 'epoch_rollover', partnerId: 'lead-code', epochNo: 5, reason: 'token_watermark' },
    });
    const customHtml = renderToStaticMarkup(React.createElement(EpochRolloverNotice, { message: customContentMsg }));
    assert.match(customHtml, /自定义滚动提示文本/);
  });

  it('routes epoch_rollover system messages inside MessageBubble to EpochRolloverNotice while preserving standard system pills', async () => {
    ensureTsxHooks();
    const { MessageBubble } = await import('../src/features/chat/MessageBubble.tsx');

    const rolloverHtml = renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: makeMessage({
          id: 'msg-bubble-rollover',
          content: '上下文已达 160K · 已为 @lead-code 自动开启新会话（Epoch #2）并载入黑板记忆',
          meta: {
            kind: 'epoch_rollover',
            partnerId: 'lead-code',
            epochNo: 2,
            reason: 'token_watermark',
            previousTokens: 160_000,
            handoffLoaded: true,
          },
        }),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: '系统',
        highlighted: true,
      }),
    );
    assert.match(rolloverHtml, /data-testid="epoch-rollover-notice"/);
    assert.match(rolloverHtml, /mbot-epoch-rollover-divider/);
    assert.match(rolloverHtml, /mbot-msg-row--deep-link-highlight/);
    assert.doesNotMatch(rolloverHtml, /mbot-msg-system-pill/);

    const normalSystemHtml = renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: makeMessage({
          id: 'msg-bubble-sys',
          content: '成员已加入群聊',
        }),
        conversationId: 'conv-1',
        threadId: null,
        senderLabel: '系统',
      }),
    );
    assert.match(normalSystemHtml, /mbot-msg-system-pill/);
    assert.doesNotMatch(normalSystemHtml, /epoch-rollover-notice/);
  });

  it('audits CSS tokens.css definitions, zero backdrop-filter blur, line budgets, and D7 cleanliness', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const declaredTokens = extractDeclaredCssTokens(tokensCss);
    const segmentsCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/interleavedSegments.css'), 'utf8');

    assert.equal(/(?:-webkit-)?backdrop-filter\s*:\s*blur/i.test(segmentsCss), false, 'interleavedSegments.css must not use backdrop-filter blur');

    const dividerSectionIdx = segmentsCss.indexOf('.mbot-epoch-rollover-divider');
    assert.ok(dividerSectionIdx >= 0, 'interleavedSegments.css must define .mbot-epoch-rollover-divider');
    const dividerCss = segmentsCss.slice(dividerSectionIdx);
    const varMatches = [...dividerCss.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,[^)]*)?\)/gi)];
    assert.ok(varMatches.length > 0, 'divider styles must reference tokens.css CSS variables');
    for (const m of varMatches) {
      const tokenName = m[1];
      assert.ok(tokenName && declaredTokens.has(tokenName), `CSS token ${tokenName} is not defined in tokens.css`);
    }

    const budgetChecks = [
      ['features/chat/EpochRolloverNotice.tsx', 120],
      ['features/chat/MessageBubble.tsx', 490],
      ['features/chat/interleavedSegments.css', 500],
    ] as const;
    for (const [rel, maxLines] of budgetChecks) {
      const content = fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8');
      const lineCount = content.split('\n').length;
      assert.ok(lineCount <= maxLines, `${rel} (${lineCount}L) exceeds ${maxLines}L budget`);
      assert.equal(/\/Users\//.test(content), false, `${rel} must remain D7 clean`);
    }
  });
});
