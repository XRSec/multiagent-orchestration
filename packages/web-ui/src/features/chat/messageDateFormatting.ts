/**
 * Purpose: Pure local-calendar date/time formatting helpers for cross-day chat message timestamps and date dividers.
 * Context: Consumed by timelineMerge, MessageBubble, and ChatVirtualRowView with zero React/DOM dependencies.
 * Exports/Usage: Export getLocalCalendarDayKey, formatMessageTime, formatMessageFullTimestamp, formatChatDateDividerLabel.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true) and ../../i18n/index.ts.
 */
import { formatLocaleTime, getEffectiveUiLocale, i18n } from '../../i18n/index.ts';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function resolveRefDate(nowMs?: number): Date {
  const ms = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ms);
}

function isSameLocalCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isYesterdayLocalCalendarDay(target: Date, now: Date): boolean {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return isSameLocalCalendarDay(target, yesterday);
}

function formatMonthDay(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatHourMinute24(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function getLocalCalendarDayKey(iso: string): string | null {
  const ms = parseTimestampMs(iso);
  if (ms === null) return null;
  const date = new Date(ms);
  return `${date.getFullYear()}-${formatMonthDay(date)}`;
}

export function formatMessageTime(iso: string, nowMs?: number): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return '';
  const target = new Date(ms);
  const now = resolveRefDate(nowMs);
  if (isSameLocalCalendarDay(target, now)) {
    return formatLocaleTime(ms, { hour: '2-digit', minute: '2-digit' });
  }
  const timePart = formatHourMinute24(target);
  if (target.getFullYear() === now.getFullYear()) {
    return `${formatMonthDay(target)} ${timePart}`;
  }
  return `${target.getFullYear()}-${formatMonthDay(target)} ${timePart}`;
}

export function formatMessageFullTimestamp(iso: string): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${formatMonthDay(d)} ${formatHourMinute24(d)}:${pad2(d.getSeconds())}`;
}

export function formatChatDateDividerLabel(iso: string, nowMs?: number): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return '';
  const target = new Date(ms);
  const now = resolveRefDate(nowMs);
  if (isSameLocalCalendarDay(target, now)) {
    return i18n.t('chat:dateDivider.today', { date: formatMonthDay(target) });
  }
  if (isYesterdayLocalCalendarDay(target, now)) {
    return i18n.t('chat:dateDivider.yesterday', { date: formatMonthDay(target) });
  }
  const locale = getEffectiveUiLocale();
  if (target.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(target);
  }
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(target);
}
