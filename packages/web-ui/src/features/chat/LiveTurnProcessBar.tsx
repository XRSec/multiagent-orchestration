/**
 * Purpose: Single-line collapsible execution summary pill for active partner turns.
 * Context: Mirrors SettledExecutionSummary visual grammar so live turns stay default-collapsed until expanded.
 * Exports/Usage: Export LiveTurnProcessBar and LiveTurnProcessBarProps from './LiveTurnProcessBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./liveTurnProcessStore.ts, ./processDrawer.css.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ActivePartnerTurn } from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import {
  createLiveTurnTicker,
  formatLiveTurnProcessSummary,
  resolveLiveTurnRotationPlan,
  toggleLiveTurnProcessExpanded,
  type LiveTurnTicker,
} from './liveTurnProcessStore.ts';
import './processDrawer.css';

export interface LiveTurnProcessBarProps {
  readonly turn: ActivePartnerTurn;
  readonly expanded: boolean;
  readonly partnerName?: string;
  readonly onToggle?: () => void;
}

function hasTurnThinking(turn: ActivePartnerTurn): boolean {
  if (turn.thinkingBuffer.trim().length > 0) return true;
  return Boolean(turn.segments?.some((s) => s.kind === 'thinking' && s.text.trim().length > 0));
}

/** True when a turn has just started before its first thinking chunk or tool step arrives (Cindy #15169). */
export function isOptimisticTurnStart(turn: ActivePartnerTurn): boolean {
  if (turn.status !== 'running') return false;
  if (turn.toolCallOrder.length > 0 || hasTurnThinking(turn)) return false;
  return !turn.segments?.some((s) => s.kind === 'tools');
}

/** Formats live process bar label, surfacing partner nickname during optimistic turn-start. */
export function formatLiveTurnBarLabel(turn: ActivePartnerTurn, partnerName?: string): string {
  if (isOptimisticTurnStart(turn)) {
    const cleanName = partnerName?.trim() || turn.partnerId;
    return i18n.t('chat:liveTurn.partnerThinking', { name: cleanName });
  }
  return formatLiveTurnProcessSummary(turn);
}

function hasTurnToolFailure(turn: ActivePartnerTurn): boolean {
  if (turn.status === 'error') return true;
  for (const id of turn.toolCallOrder) {
    if (turn.toolCalls[id]?.status === 'failed') return true;
  }
  return false;
}

function renderLiveBarLeadIcon(isRunning: boolean, hasFailure: boolean) {
  if (hasFailure) return <AlertCircle size={13} aria-hidden="true" className="mbot-settled-summary__icon--failed" />;
  if (isRunning) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return <CheckCircle2 size={13} aria-hidden="true" className="mbot-settled-summary__icon--ok" />;
}

function buildLiveBarClasses(useShimmer: boolean, hasFailure: boolean) {
  return {
    toggleClass: `mbot-settled-summary__toggle mbot-live-process__toggle${hasFailure ? ' mbot-settled-summary__toggle--failed' : ''}`,
    labelClass: useShimmer
      ? 'mbot-settled-summary__label mbot-live-process__ticker mbot-shimmer-text-shine'
      : 'mbot-settled-summary__label',
  };
}

export function LiveTurnProcessBar({ turn, expanded, partnerName, onToggle }: LiveTurnProcessBarProps) {
  const { t } = useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const [, setTick] = useState(0);
  const tickerRef = useRef<LiveTurnTicker | null>(null);
  if (!tickerRef.current) {
    tickerRef.current = createLiveTurnTicker({ onTick: () => setTick((n) => (n + 1) % 1000000) });
  }
  const isRunning = turn.status === 'running';
  const hasFailure = hasTurnToolFailure(turn);
  const resolvedName = partnerName?.trim() || getPartnerDisplayName(turn.partnerId, partners);
  const staticLabel = formatLiveTurnBarLabel(turn, resolvedName);
  const plan = resolveLiveTurnRotationPlan(turn, expanded, resolvedName);
  const displayLabel = tickerRef.current.prepareRender(plan);
  const useShimmer = isRunning && !expanded;
  const { toggleClass, labelClass } = buildLiveBarClasses(useShimmer, hasFailure);

  useEffect(() => {
    const ticker = tickerRef.current;
    if (!ticker) return undefined;
    ticker.syncTimer(plan);
    return () => { ticker.dispose(); };
  }, [expanded, plan.isLive, plan.activeKey, plan.frames.length]);

  return (
    <div className="mbot-settled-summary__bar" data-testid="live-turn-process-bar">
      <button
        type="button"
        className={toggleClass}
        data-testid="live-turn-process-toggle"
        data-turn-phase={isOptimisticTurnStart(turn) ? 'starting' : turn.status}
        data-live-rotation-phase={plan.phase}
        aria-expanded={expanded}
        title={staticLabel}
        onClick={onToggle ?? (() => toggleLiveTurnProcessExpanded(turn.turnId))}
      >
        {renderLiveBarLeadIcon(isRunning, hasFailure)}
        <span key={useShimmer ? displayLabel : 'settled'} className={labelClass}>{displayLabel}</span>
        {expanded ? <span className="mbot-live-process__hint">{t('liveTurn.collapse')}</span> : null}
        {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
    </div>
  );
}
