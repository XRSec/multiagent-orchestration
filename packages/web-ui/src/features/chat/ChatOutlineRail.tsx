/**
 * Purpose: 24-tick ChatOutlineRail scrubbing component and deterministic tick downsampler (Paseo #12895).
 * Context: Mounted inside ChatTimelinePane for long conversations (>=4 user turns) to jump directly to turns or epoch rollovers.
 * Exports/Usage: Export ChatOutlineRail, buildOutlineTicks, countUserTurns, resolveTickIndexFromPointer, and OutlineTick types.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../utils/deepLinks.ts, ./chatOutlineRail.css.
 */
import { useCallback, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey, type ChatMessageRecord } from '../../types/index.ts';
import { setPendingDeepLinkTarget } from '../../utils/deepLinks.ts';
import './chatOutlineRail.css';

export const DEFAULT_MAX_OUTLINE_TICKS = 24;
export const MIN_OUTLINE_USER_TURNS = 4;
const MAX_LABEL_CHARS = 40;
const EMPTY_MESSAGES: ChatMessageRecord[] = [];

export interface OutlineSourceItem {
  readonly id: string;
  readonly kind?: 'user' | 'epoch' | 'other';
  readonly label?: string;
  readonly senderKind?: 'user' | 'partner' | 'system';
  readonly content?: string;
  readonly meta?: Record<string, unknown>;
}
export interface OutlineTick {
  readonly id: string;
  readonly messageId: string;
  readonly kind: 'user' | 'epoch';
  readonly index: number;
  readonly turnNumber: number;
  readonly label: string;
  readonly ratio: number;
}
export interface ChatOutlineRailProps {
  conversationId: string;
  threadId?: string | null;
  messages?: readonly OutlineSourceItem[];
  onJumpToMessage?: (messageId: string) => void;
}

function classifyOutlineItem(item: OutlineSourceItem): 'user' | 'epoch' | null {
  if (item.kind === 'epoch' || (item.senderKind === 'system' && item.meta?.kind === 'epoch_rollover')) return 'epoch';
  if (item.kind === 'user' || item.senderKind === 'user') return 'user';
  return item.kind === undefined && item.senderKind === undefined ? 'user' : null;
}

function formatOutlineLabel(item: OutlineSourceItem, kind: 'user' | 'epoch', turnNumber: number): string {
  const raw = (item.label ?? item.content ?? '').replace(/\s+/g, ' ').trim();
  const base = raw || (kind === 'epoch' ? i18n.t('chat:outline.epochLabel') : i18n.t('chat:outline.turnLabel', { turn: turnNumber }));
  return base.length <= MAX_LABEL_CHARS ? base : `${base.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…`;
}

export function countUserTurns(items: readonly OutlineSourceItem[]): number {
  let count = 0;
  for (const item of items) if (classifyOutlineItem(item) === 'user') count += 1;
  return count;
}

function collectMandatoryIndices(candidates: readonly { kind: 'user' | 'epoch' }[], cap: number): number[] {
  const last = candidates.length - 1;
  const epochs: number[] = [];
  for (let i = 1; i < last; i += 1) if (candidates[i].kind === 'epoch') epochs.push(i);
  if (epochs.length + 2 <= cap) return [0, ...epochs, last];
  const interior = Math.max(0, cap - 2);
  if (interior === 0) return [0, last];
  const kept = Array.from({ length: interior }, (_, k) => epochs[Math.floor((k * epochs.length) / interior)]);
  return [0, ...kept, last];
}

function distributeGapSlots(mandatory: readonly number[], budget: number): number[] {
  const interiors = Array.from({ length: mandatory.length - 1 }, (_, g) => Math.max(0, mandatory[g + 1] - mandatory[g] - 1));
  const total = interiors.reduce((sum, n) => sum + n, 0);
  if (total <= 0 || budget <= 0) return interiors.map(() => 0);
  const alloc = interiors.map((n) => Math.min(n, Math.floor((budget * n) / total)));
  let remaining = budget - alloc.reduce((sum, n) => sum + n, 0);
  while (remaining > 0) {
    let bestGap = -1;
    let bestRoom = 0;
    for (let g = 0; g < interiors.length; g += 1) {
      const room = interiors[g] - alloc[g];
      if (room > bestRoom) { bestRoom = room; bestGap = g; }
    }
    if (bestGap === -1) break;
    alloc[bestGap] += 1;
    remaining -= 1;
  }
  return alloc;
}

function sampleIndicesEvenly(candidates: readonly { kind: 'user' | 'epoch' }[], cap: number): number[] {
  if (candidates.length <= cap) return candidates.map((_, idx) => idx);
  if (cap === 1) return [0];
  const mandatory = collectMandatoryIndices(candidates, cap);
  const alloc = distributeGapSlots(mandatory, Math.max(0, cap - mandatory.length));
  const selected = new Set<number>(mandatory);
  for (let g = 0; g < alloc.length; g += 1) {
    const a = mandatory[g];
    const b = mandatory[g + 1];
    for (let j = 0; j < alloc[g]; j += 1) selected.add(a + Math.round(((j + 1) * (b - a)) / (alloc[g] + 1)));
  }
  return [...selected].sort((x, y) => x - y);
}

export function buildOutlineTicks(items: readonly OutlineSourceItem[], maxTicks = DEFAULT_MAX_OUTLINE_TICKS): OutlineTick[] {
  const cap = Math.max(0, Math.floor(maxTicks));
  if (cap === 0 || items.length === 0) return [];
  const candidates: Array<{ id: string; kind: 'user' | 'epoch'; turnNumber: number; label: string }> = [];
  let userTurn = 0;
  for (const item of items) {
    const kind = classifyOutlineItem(item);
    if (!kind) continue;
    if (kind === 'user') userTurn += 1;
    candidates.push({ id: item.id, kind, turnNumber: userTurn, label: formatOutlineLabel(item, kind, userTurn) });
  }
  if (candidates.length === 0) return [];
  const denom = Math.max(1, candidates.length - 1);
  return sampleIndicesEvenly(candidates, cap).map((idx) => ({
    id: candidates[idx].id, messageId: candidates[idx].id, kind: candidates[idx].kind,
    index: idx, turnNumber: candidates[idx].turnNumber, label: candidates[idx].label,
    ratio: candidates.length <= 1 ? 0 : idx / denom,
  }));
}

export function resolveTickIndexFromPointer(clientY: number, rectTop: number, rectHeight: number, tickCount: number): number {
  if (tickCount <= 1 || rectHeight <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, (clientY - rectTop) / rectHeight));
  return Math.min(tickCount - 1, Math.max(0, Math.round(ratio * (tickCount - 1))));
}

function useOutlineScrubber(
  ticks: readonly OutlineTick[],
  conversationId: string,
  threadId: string | null,
  onJumpToMessage?: (messageId: string) => void,
) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);
  const lastJumpedIdRef = useRef<string | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const jumpToTick = useCallback((tick: OutlineTick, idx: number): void => {
    setActiveIndex(idx);
    if (lastJumpedIdRef.current === tick.messageId) return;
    lastJumpedIdRef.current = tick.messageId;
    if (onJumpToMessage) { onJumpToMessage(tick.messageId); return; }
    setPendingDeepLinkTarget({ convId: conversationId, msgId: tick.messageId, threadId, subagentToolCallId: null, managedRunId: null, isCompanion: false });
  }, [conversationId, onJumpToMessage, threadId]);

  const scrubAtY = useCallback((clientY: number): void => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect || ticks.length === 0) return;
    const idx = resolveTickIndexFromPointer(clientY, rect.top, rect.height, ticks.length);
    jumpToTick(ticks[idx], idx);
  }, [jumpToTick, ticks]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    scrubbingRef.current = true; lastJumpedIdRef.current = null;
    e.currentTarget.setPointerCapture?.(e.pointerId); scrubAtY(e.clientY);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => { if (scrubbingRef.current) scrubAtY(e.clientY); };
  const stopScrub = (): void => { scrubbingRef.current = false; };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number): void => {
    const next = e.key === 'ArrowDown' ? Math.min(ticks.length - 1, idx + 1)
      : e.key === 'ArrowUp' ? Math.max(0, idx - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? ticks.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault(); lastJumpedIdRef.current = null; jumpToTick(ticks[next], next);
  };
  return { railRef, scrubbingRef, lastJumpedIdRef, activeIndex, setActiveIndex, jumpToTick, onPointerDown, onPointerMove, stopScrub, onKeyDown };
}

export function ChatOutlineRail({ conversationId, threadId = null, messages, onJumpToMessage }: ChatOutlineRailProps) {
  const { t } = useTranslation('chat');
  const scopeKey = toScopeKey(conversationId, threadId);
  const storeMessages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const sourceItems = messages ?? storeMessages;
  const userTurnCount = useMemo(() => countUserTurns(sourceItems), [sourceItems]);
  const ticks = useMemo(() => (userTurnCount >= MIN_OUTLINE_USER_TURNS ? buildOutlineTicks(sourceItems, DEFAULT_MAX_OUTLINE_TICKS) : []), [sourceItems, userTurnCount]);
  const s = useOutlineScrubber(ticks, conversationId, threadId, onJumpToMessage);
  if (ticks.length === 0) return null;
  const activeTick = s.activeIndex !== null ? ticks[s.activeIndex] ?? null : null;
  const tooltipTop = s.activeIndex !== null ? (ticks.length <= 1 ? 50 : (s.activeIndex / (ticks.length - 1)) * 100) : 0;

  return (
    <nav
      ref={s.railRef} className="mbot-outline-rail" aria-label={t('outline.navAria')} data-testid="chat-outline-rail"
      onPointerDown={s.onPointerDown} onPointerMove={s.onPointerMove} onPointerUp={s.stopScrub} onPointerCancel={s.stopScrub}
      onMouseLeave={() => { if (!s.scrubbingRef.current) s.setActiveIndex(null); }}
    >
      {activeTick ? <div className="mbot-outline-rail__tooltip" role="tooltip" data-testid="chat-outline-tooltip" style={{ top: `${tooltipTop}%` }}>{activeTick.label}</div> : null}
      {ticks.map((tick, idx) => (
        <button
          key={tick.id} type="button"
          className={`mbot-outline-rail__tick${tick.kind === 'epoch' ? ' mbot-outline-rail__tick--epoch' : ''}${s.activeIndex === idx ? ' mbot-outline-rail__tick--active' : ''}`}
          aria-label={tick.label} title={tick.label} data-testid="chat-outline-tick" data-tick-kind={tick.kind} data-message-id={tick.messageId}
          onMouseEnter={() => s.setActiveIndex(idx)}
          onClick={() => { s.lastJumpedIdRef.current = null; s.jumpToTick(tick, idx); }}
          onKeyDown={(e) => s.onKeyDown(e, idx)}
        >
          <span className="mbot-outline-rail__bar" aria-hidden="true" />
        </button>
      ))}
    </nav>
  );
}
