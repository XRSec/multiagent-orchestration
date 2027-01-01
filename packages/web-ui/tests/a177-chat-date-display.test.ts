/**
 * Purpose: Verification suite for A-177 cross-day message timestamps, full timestamp hover tooltips, and localized chat date dividers.
 * Context: Tests messageDateFormatting, timelineMerge, chatVirtualRows, ChatVirtualRowView, and MessageBubble SSR output.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/a177-chat-date-display.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildChatVirtualRows, findVirtualRowIndexByMessageId } from '../src/features/chat/chatVirtualRows.ts';
import {
  formatChatDateDividerLabel,
  formatMessageFullTimestamp,
  formatMessageTime,
  getLocalCalendarDayKey,
} from '../src/features/chat/messageDateFormatting.ts';
import { formatQueuedTimeTooltip } from '../src/features/chat/timelineMerge.ts';
import { setUiLocale } from '../src/i18n/index.ts';
import type { ActivePartnerTurn, ChatMessageRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(HERE, '../src');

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

function localIso(year: number, month: number, day: number, hour: number, minute: number, second = 0): string {
  return new Date(year, month - 1, day, hour, minute, second).toISOString();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function makeMessage(id: string, createdAt: string, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    id,
    rowId: 1,
    streamSeq: 1,
    conversationId: 'conv-a177',
    threadId: null,
    senderKind: 'user',
    senderId: 'user',
    content: `Message ${id}`,
    mentions: [],
    meta,
    createdAt,
  };
}

describe('A-177.1 Cross-day message timestamp formatting & full hover tooltip', () => {
  it('formats same-day as compact time, same-year different day as MM-DD HH:mm, and prior-year as YYYY-MM-DD HH:mm', () => {
    const nowMs = new Date(2026, 11, 21, 15, 30, 0).getTime();
    const todayIso = localIso(2026, 12, 21, 9, 5, 12);
    const yesterdayIso = localIso(2026, 12, 20, 23, 58, 9);
    const earlierSameYearIso = localIso(2026, 3, 4, 8, 7, 6);
    const priorYearIso = localIso(2025, 12, 31, 23, 59, 45);

    const todayLabel = formatMessageTime(todayIso, nowMs);
    assert.ok(!todayLabel.includes('12-21'), `Same-day time should stay compact without date: ${todayLabel}`);
    assert.match(todayLabel, /09:05/);

    assert.equal(formatMessageTime(yesterdayIso, nowMs), '12-20 23:58');
    assert.equal(formatMessageTime(earlierSameYearIso, nowMs), '03-04 08:07');
    assert.equal(formatMessageTime(priorYearIso, nowMs), '2025-12-31 23:59');
    assert.equal(formatMessageTime('not-a-date', nowMs), '');

    // Backwards-compatible single-argument call works without nowMs
    const now = new Date();
    const currentIso = localIso(now.getFullYear(), now.getMonth() + 1, now.getDate(), 11, 22, 33);
    assert.match(formatMessageTime(currentIso), /11:22/);

    // Full timestamp helper always includes local YYYY-MM-DD HH:mm:ss
    assert.equal(formatMessageFullTimestamp(yesterdayIso), '2026-12-20 23:58:09');
    assert.equal(formatMessageFullTimestamp(priorYearIso), '2025-12-31 23:59:45');
    assert.equal(formatMessageFullTimestamp('invalid'), '');
  });

  it('renders full date-time title fallback in MessageBubble and preserves queued tooltip when present', async () => {
    ensureTsxHooks();
    const { MessageBubble } = await import('../src/features/chat/MessageBubble.tsx');
    const createdAt = localIso(2025, 11, 9, 14, 5, 33);
    const normalHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        message: makeMessage('m-normal', createdAt),
        conversationId: 'conv-a177',
        threadId: null,
        senderLabel: 'You',
      }),
    );
    assert.match(normalHtml, /class="mbot-msg-time" title="2025-11-09 14:05:33"/);

    const queuedAt = localIso(2025, 11, 9, 14, 1, 10);
    const queuedMsg = makeMessage('m-queued', createdAt, { queuedAt });
    const queuedTooltip = formatQueuedTimeTooltip(queuedMsg);
    assert.ok(queuedTooltip, 'Expected queued tooltip for distinct queuedAt');
    const queuedHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        message: queuedMsg,
        conversationId: 'conv-a177',
        threadId: null,
        senderLabel: 'You',
      }),
    );
    assert.ok(queuedHtml.includes(`title="${queuedTooltip}"`), 'Queued tooltip must take precedence over fallback title');
  });
});

describe('A-177.2 Localized chat date divider label formatting', () => {
  it('formats today, yesterday, earlier same year, and prior year in both zh-CN and en-US', () => {
    const nowMs = new Date(2026, 11, 21, 15, 30, 0).getTime();
    const todayIso = localIso(2026, 12, 21, 8, 0, 0);
    const yesterdayIso = localIso(2026, 12, 20, 22, 15, 0);
    const earlierSameYearIso = localIso(2026, 12, 19, 10, 0, 0);
    const priorYearIso = localIso(2025, 12, 19, 10, 0, 0);

    try {
      setUiLocale('zh-CN');
      assert.equal(formatChatDateDividerLabel(todayIso, nowMs), '今天 · 12-21');
      assert.equal(formatChatDateDividerLabel(yesterdayIso, nowMs), '昨天 · 12-20');
      assert.equal(formatChatDateDividerLabel(earlierSameYearIso, nowMs), '12月19日');
      assert.equal(formatChatDateDividerLabel(priorYearIso, nowMs), '2025年12月19日');

      setUiLocale('en-US');
      assert.equal(formatChatDateDividerLabel(todayIso, nowMs), 'Today · 12-21');
      assert.equal(formatChatDateDividerLabel(yesterdayIso, nowMs), 'Yesterday · 12-20');
      assert.equal(formatChatDateDividerLabel(earlierSameYearIso, nowMs), 'Dec 19');
      assert.equal(formatChatDateDividerLabel(priorYearIso, nowMs), 'Dec 19, 2025');
      assert.equal(formatChatDateDividerLabel('bad-iso', nowMs), '');
    } finally {
      setUiLocale('system');
    }

    assert.equal(getLocalCalendarDayKey(todayIso), '2026-12-21');
    assert.equal(getLocalCalendarDayKey('invalid'), null);
  });
});

describe('A-177.3 Virtual row date_divider insertion, ordering, and SSR rendering', () => {
  it('emits 1 date_divider per local calendar day, splits across midnight, orders date_divider before unread_divider, and preserves message lookup', () => {
    const day1Msg1 = makeMessage('m1', localIso(2026, 12, 19, 23, 50, 0));
    const day1Msg2 = makeMessage('m2', localIso(2026, 12, 19, 23, 59, 0));
    const day2Msg1 = makeMessage('m3', localIso(2026, 12, 20, 0, 2, 0));
    const day2Msg2 = makeMessage('m4', localIso(2026, 12, 20, 9, 30, 0));
    const turn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-1',
      partnerId: 'lead-code',
      conversationId: 'conv-a177',
      threadId: null,
      status: 'running',
      startedAt: localIso(2026, 12, 20, 0, 3, 0),
      updatedAt: localIso(2026, 12, 20, 0, 3, 5),
      thinkingBuffer: '',
      textBuffer: 'Working...',
      toolCalls: {},
      toolCallOrder: [],
    };

    const rows = buildChatVirtualRows({
      conversationId: 'conv-a177',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [
        { kind: 'message', key: 'msg-m1', timestamp: day1Msg1.createdAt, message: day1Msg1, isMidTurnSteer: false },
        { kind: 'message', key: 'msg-m2', timestamp: day1Msg2.createdAt, message: day1Msg2, isMidTurnSteer: false },
        { kind: 'message', key: 'msg-m3', timestamp: day2Msg1.createdAt, message: day2Msg1, isMidTurnSteer: false },
        { kind: 'active_turn_slice', key: 'turn-1-slice-0', timestamp: turn.startedAt, turn, segments: [], sliceIndex: 0, isFirstSlice: true, isLastSlice: true, fallbackUnsegmented: true },
        { kind: 'message', key: 'msg-m4', timestamp: day2Msg2.createdAt, message: day2Msg2, isMidTurnSteer: false },
      ],
      threadByRootId: new Map(),
      threadReplyCounts: {},
      unreadDividerMsgId: 'm3',
      hasHandoffs: false,
      fallbackPermissions: [],
      hasExtraFooter: false,
    });

    assert.deepEqual(
      rows.map((r) => r.kind),
      ['date_divider', 'message', 'message', 'date_divider', 'unread_divider', 'message', 'active_turn_slice', 'message'],
    );
    const dividers = rows.filter((r): r is Extract<typeof r, { kind: 'date_divider' }> => r.kind === 'date_divider');
    assert.deepEqual(dividers.map((d) => [d.dayKey, d.estimateHeight]), [['2026-12-19', 34], ['2026-12-20', 34]]);
    assert.equal(findVirtualRowIndexByMessageId(rows, 'm1'), 1);
    assert.equal(findVirtualRowIndexByMessageId(rows, 'm3'), 5);
    assert.equal(findVirtualRowIndexByMessageId(rows, 'm4'), 7);
  });

  it('renders ChatVirtualRowView date_divider with separator semantics and CSS tokens without backdrop-filter or hex colors', async () => {
    ensureTsxHooks();
    const { ChatVirtualRowView } = await import('../src/features/chat/ChatVirtualRowView.tsx');
    const now = new Date();
    const todayIso = localIso(now.getFullYear(), now.getMonth() + 1, now.getDate(), 12, 0, 0);
    const expectedMmDd = `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

    try {
      setUiLocale('en-US');
      const enHtml = renderToStaticMarkup(
        createElement(ChatVirtualRowView, {
          row: {
            kind: 'date_divider',
            key: `date-divider-${now.getFullYear()}-${expectedMmDd}`,
            dayKey: `${now.getFullYear()}-${expectedMmDd}`,
            timestamp: todayIso,
            estimateHeight: 34,
          },
          conversationId: 'conv-a177',
          normalizedThreadId: null,
          compact: false,
          emptyText: '',
          isDedicatedPartner: false,
          highlightedMsgId: null,
          partnerNames: {},
          scopePermissions: [],
          scopeHandoffs: [],
        }),
      );
      assert.match(enHtml, /role="separator"/);
      assert.match(enHtml, /data-testid="chat-date-divider"/);
      assert.match(enHtml, new RegExp(`aria-label="Message date: Today · ${expectedMmDd}"`));
      assert.ok(enHtml.includes(`Today · ${expectedMmDd}`));
    } finally {
      setUiLocale('system');
    }

    const chatCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/chat.css'), 'utf8');
    const dateCssSection = chatCss.match(/\.mbot-date-divider\s*\{[\s\S]*?(?=\.mbot-unread-divider__pill\s*\{)/)?.[0] ?? '';
    assert.ok(dateCssSection.includes('var(--border-subtle)'));
    assert.ok(dateCssSection.includes('var(--bg-chip)'));
    assert.ok(dateCssSection.includes('var(--text-tertiary)'));
    assert.equal(/backdrop-filter|#[0-9a-fA-F]{3,8}/.test(dateCssSection), false);
  });
});
