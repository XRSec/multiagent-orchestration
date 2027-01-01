/**
 * Purpose: Lightweight external store for live active-turn process expand/collapse state and Chinese summary formatting.
 * Context: Keeps live partner turns default-collapsed (showing only prose + 1-line summary pill) until explicitly expanded by the user.
 * Exports/Usage: Export live-turn expand store hooks/actions, hasLiveTurnProcessContent, and formatLiveTurnProcessSummary.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./trajectoryModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ActivePartnerTurn, NormalizedToolCall } from '../../types/index.ts';
import { resolveLiveActionTitles } from './liveActionTitle.ts';
import { extractLatestFocusText } from './stepChecklistModel.ts';
import { describeStepCall, isSubagentToolCall } from './trajectoryModel.ts';

const MAX_TRACKED_TURN_IDS = 128;
let expandedTurnIds: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function subscribeLiveTurnProcess(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getExpandedLiveTurnIdsSnapshot(): ReadonlySet<string> {
  return expandedTurnIds;
}

export function isLiveTurnProcessExpanded(turnId: string): boolean {
  return expandedTurnIds.has(turnId);
}

export function setLiveTurnProcessExpanded(turnId: string, expanded: boolean): void {
  if (!turnId || expandedTurnIds.has(turnId) === expanded) return;
  const next = new Set(expandedTurnIds);
  if (expanded) {
    next.add(turnId);
    while (next.size > MAX_TRACKED_TURN_IDS) {
      const oldest = next.values().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
  } else {
    next.delete(turnId);
  }
  expandedTurnIds = next;
  notifyListeners();
}

export function toggleLiveTurnProcessExpanded(turnId: string): void {
  setLiveTurnProcessExpanded(turnId, !expandedTurnIds.has(turnId));
}

export function clearLiveTurnProcessExpanded(): void {
  if (expandedTurnIds.size === 0) return;
  expandedTurnIds = new Set();
  notifyListeners();
}

export function hasLiveTurnProcessContent(turn: ActivePartnerTurn): boolean {
  if (turn.toolCallOrder.length > 0) return true;
  if (turn.thinkingBuffer.trim().length > 0) return true;
  return Boolean(turn.segments?.some((s) => s.kind === 'tools' || (s.kind === 'thinking' && s.text.trim().length > 0)));
}

function collectOrderedTurnCalls(turn: ActivePartnerTurn): NormalizedToolCall[] {
  return turn.toolCallOrder
    .map((id) => turn.toolCalls[id])
    .filter((c): c is NormalizedToolCall => Boolean(c));
}

interface LiveCallCounts {
  filesRead: number;
  editedFiles: number;
  commandsRun: number;
  subagents: number;
  failed: number;
  total: number;
}

function tallyLiveTurnCalls(calls: readonly NormalizedToolCall[]): LiveCallCounts {
  const counts: LiveCallCounts = { filesRead: 0, editedFiles: 0, commandsRun: 0, subagents: 0, failed: 0, total: calls.length };
  for (const call of calls) {
    if (call.status === 'failed') counts.failed += 1;
    if (isSubagentToolCall(call)) { counts.subagents += 1; continue; }
    const detail = describeStepCall(call);
    if (detail.category === 'read') counts.filesRead += 1;
    else if (detail.category === 'edit') counts.editedFiles += 1;
    else if (detail.category === 'command') counts.commandsRun += 1;
  }
  return counts;
}

function appendCallCountParts(parts: string[], counts: LiveCallCounts): void {
  if (counts.filesRead > 0) parts.push(i18n.t('chat:liveTurn.filesRead', { count: counts.filesRead }));
  if (counts.editedFiles > 0) parts.push(i18n.t('chat:liveTurn.editedFiles', { count: counts.editedFiles }));
  if (counts.commandsRun > 0) parts.push(i18n.t('chat:liveTurn.commandsRun', { count: counts.commandsRun }));
  if (counts.subagents > 0) parts.push(i18n.t('chat:liveTurn.subagents', { count: counts.subagents }));
  if (counts.failed > 0) parts.push(i18n.t('chat:liveTurn.failed', { count: counts.failed }));
  if (parts.length === 1 && counts.total > 0) parts.push(i18n.t('chat:liveTurn.toolSteps', { count: counts.total }));
}

export function formatLiveTurnProcessSummary(turn: ActivePartnerTurn): string {
  const calls = collectOrderedTurnCalls(turn);
  const isRunning = turn.status === 'running';
  const parts: string[] = [isRunning ? i18n.t('chat:liveTurn.running') : i18n.t('chat:liveTurn.process')];
  if (calls.length > 0) {
    appendCallCountParts(parts, tallyLiveTurnCalls(calls));
    return parts.join(' · ');
  }
  const hasThinking = turn.thinkingBuffer.trim().length > 0 || Boolean(turn.segments?.some((s) => s.kind === 'thinking' && s.text.trim().length > 0));
  if (hasThinking) parts.push(isRunning ? i18n.t('chat:liveTurn.thinking') : i18n.t('chat:liveTurn.thought'));
  return parts.join(' · ');
}

export const LIVE_ROTATION_INTERVAL_MS = 3100;

export type LiveTurnRotationPhase = 'starting' | 'tool' | 'thinking' | 'settled';

export interface LiveTurnRotationPlan {
  readonly frames: readonly string[];
  readonly activeKey: string;
  readonly summary: string;
  readonly isLive: boolean;
  readonly phase: LiveTurnRotationPhase;
}

export interface LiveTurnTickerOptions {
  readonly intervalMs?: number;
  readonly scheduleInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (handle: unknown) => void;
  readonly onTick?: () => void;
}

export interface LiveTurnTicker {
  prepareRender(plan: LiveTurnRotationPlan): string;
  syncTimer(plan: LiveTurnRotationPlan): void;
  getIndex(): number;
  dispose(): void;
}

function hasTurnThinkingOrTools(turn: ActivePartnerTurn): boolean {
  if (turn.toolCallOrder.length > 0 || turn.thinkingBuffer.trim().length > 0) return true;
  return Boolean(turn.segments?.some((s) => s.kind === 'tools' || (s.kind === 'thinking' && s.text.trim().length > 0)));
}

/** Resolves collapsed mergeLiveLoneStep rotation frames for an active or settled turn. */
export function resolveLiveTurnRotationPlan(
  turn: ActivePartnerTurn,
  expanded: boolean,
  partnerName?: string,
): LiveTurnRotationPlan {
  const summary = formatLiveTurnProcessSummary(turn);
  if (expanded || turn.status !== 'running') {
    return { frames: [summary], activeKey: '', summary, isLive: false, phase: 'settled' };
  }
  if (!hasTurnThinkingOrTools(turn)) {
    const cleanName = partnerName?.trim() || turn.partnerId;
    const startingLabel = i18n.t('chat:liveTurn.partnerThinking', { name: cleanName });
    return { frames: [startingLabel], activeKey: `starting:${cleanName}`, summary: startingLabel, isLive: true, phase: 'starting' };
  }
  const calls = collectOrderedTurnCalls(turn);
  const activeTitles = resolveLiveActionTitles(calls);
  if (activeTitles.length > 0) {
    const activeIds = calls.filter((c) => c.status === 'running' || c.status === 'pending').map((c) => c.toolCallId).join(',');
    const frames = activeTitles.includes(summary) ? activeTitles : [...activeTitles, summary];
    return { frames, activeKey: `tool:${activeIds}:${activeTitles[0]}`, summary, isLive: true, phase: 'tool' };
  }
  const focusText = extractLatestFocusText(calls);
  if (focusText) {
    const frames = summary === focusText ? [focusText] : [focusText, summary];
    return { frames, activeKey: `focus:${calls.length}:${focusText}`, summary, isLive: true, phase: 'thinking' };
  }
  const thinkingLabel = i18n.t('chat:liveTurn.thinkingNext');
  const frames = summary === thinkingLabel ? [thinkingLabel] : [thinkingLabel, summary];
  return { frames, activeKey: `thinking:${calls.length}`, summary, isLive: true, phase: 'thinking' };
}

export function createLiveTurnTicker(options?: LiveTurnTickerOptions): LiveTurnTicker {
  const intervalMs = options?.intervalMs ?? LIVE_ROTATION_INTERVAL_MS;
  const schedule = options?.scheduleInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const cancel = options?.clearIntervalFn ?? ((handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
  let index = 0;
  let frameCount = 1;
  let lastRenderKey = '';
  let lastTimerKey = '';
  let timer: unknown = null;

  const dispose = (): void => {
    if (timer !== null) { cancel(timer); timer = null; }
  };
  const tick = (): void => {
    index = (index + 1) % frameCount;
    options?.onTick?.();
  };
  const prepareRender = (plan: LiveTurnRotationPlan): string => {
    frameCount = Math.max(1, plan.frames.length);
    if (!plan.isLive || frameCount <= 1) {
      index = 0;
      lastRenderKey = plan.activeKey;
      return plan.frames[0] ?? plan.summary;
    }
    if (plan.activeKey !== lastRenderKey) { index = 0; lastRenderKey = plan.activeKey; }
    return plan.frames[index % frameCount] ?? plan.summary;
  };
  const syncTimer = (plan: LiveTurnRotationPlan): void => {
    frameCount = Math.max(1, plan.frames.length);
    if (!plan.isLive || frameCount <= 1) {
      dispose();
      index = 0;
      lastRenderKey = plan.activeKey;
      lastTimerKey = plan.activeKey;
      return;
    }
    if (timer !== null && plan.activeKey === lastTimerKey) return;
    dispose();
    if (plan.activeKey !== lastTimerKey) index = 0;
    lastTimerKey = plan.activeKey;
    lastRenderKey = plan.activeKey;
    timer = schedule(tick, intervalMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
  };
  return { prepareRender, syncTimer, getIndex: () => index, dispose };
}
