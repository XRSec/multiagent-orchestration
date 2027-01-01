/**
 * Purpose: Minimalist Antigravity thinking fold ("Thinking... Xs" -> "Thought for Xs" / "Thought") with 1px gutter line.
 * Context: Displays live streaming thinking elapsed time and collapses cleanly into a 1px left-gutter prose block when completed.
 * Exports/Usage: Import ThinkingFold and ThinkingFoldProps from './ThinkingFold.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./trajectoryModel.ts, and ./trajectory.css.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { AgyShimmerText } from './AgyTextMotion.tsx';
import { formatDurationMs } from './trajectoryModel.ts';
import './trajectory.css';

export interface ThinkingFoldProps {
  thinkingBuffer: string;
  isStreamingThinking: boolean;
  startedAt?: string;
  updatedAt?: string;
  durationMs?: number;
  model?: string | null;
}

function resolveStaticDurationLabel(
  durationMs: number | undefined,
  startedAt: string | undefined,
  updatedAt: string | undefined,
): string | null {
  if (durationMs !== undefined && Number.isFinite(durationMs)) {
    return durationMs > 0 ? formatDurationMs(durationMs) : null;
  }
  if (startedAt && updatedAt) {
    const startMs = Date.parse(startedAt);
    const endMs = Date.parse(updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return formatDurationMs(endMs - startMs);
    }
  }
  return null;
}

function StreamingThinkingView({
  thinkingBuffer,
  liveDuration,
  expanded,
  onToggle,
}: {
  thinkingBuffer: string;
  liveDuration: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation('chat');
  const hasProse = thinkingBuffer.trim().length > 0;
  return (
    <div className="mbot-thinking-live">
      <button
        type="button"
        className="mbot-fold-trigger mbot-fold-trigger--active"
        onClick={onToggle}
        aria-expanded={expanded}
        role="status"
        aria-live="polite"
      >
        <span className="mbot-pulse-dot" aria-hidden="true" />
        <AgyShimmerText active>
          <span>{t('trajectory.thinkingElapsed', { duration: liveDuration })}</span>
        </AgyShimmerText>
        {hasProse ? (
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`}
          />
        ) : null}
      </button>
      {expanded && hasProse ? (
        <div className="mbot-gutter-tree mbot-gutter-tree--thinking">
          <div className="mbot-thinking-prose chat-content-text">{thinkingBuffer}</div>
        </div>
      ) : null}
    </div>
  );
}

function SettledThinkingView({
  thinkingBuffer,
  label,
  trimmedModel,
  expanded,
  onToggle,
}: {
  thinkingBuffer: string;
  label: string;
  trimmedModel?: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="mbot-thinking-fold">
      <button type="button" className="mbot-fold-trigger" title={trimmedModel || undefined} onClick={onToggle} aria-expanded={expanded}>
        <span>{label}</span>
        <ChevronRight size={14} aria-hidden="true" className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`} />
      </button>
      {expanded ? (
        <div className="mbot-gutter-tree mbot-gutter-tree--thinking">
          <div className="mbot-thinking-prose chat-content-text">{thinkingBuffer}</div>
        </div>
      ) : null}
    </div>
  );
}

function formatLiveWholeSeconds(startedAt: string, updatedAt: string, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  const endMs = Number.isFinite(nowMs) ? nowMs : Date.parse(updatedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '0s';
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  return `${Math.floor(totalSec / 60)}m ${Math.floor(totalSec % 60)}s`;
}

export function ThinkingFold(props: ThinkingFoldProps) {
  const { t } = useTranslation('chat');
  const { thinkingBuffer, isStreamingThinking, startedAt, updatedAt, durationMs, model } = props;
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isStreamingThinking) {
      setExpanded(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isStreamingThinking]);

  if (!thinkingBuffer.trim() && !isStreamingThinking) return null;
  if (isStreamingThinking) {
    return (
      <StreamingThinkingView
        thinkingBuffer={thinkingBuffer}
        liveDuration={formatLiveWholeSeconds(startedAt ?? '', updatedAt ?? '', nowMs)}
        expanded={expanded}
        onToggle={() => setExpanded((prev) => !prev)}
      />
    );
  }
  const staticDuration = resolveStaticDurationLabel(durationMs, startedAt, updatedAt);
  const label = staticDuration ? t('trajectory.thoughtFor', { duration: staticDuration }) : t('trajectory.thoughtStatic');
  return (
    <SettledThinkingView
      thinkingBuffer={thinkingBuffer}
      label={label}
      trimmedModel={model?.trim()}
      expanded={expanded}
      onToggle={() => setExpanded((prev) => !prev)}
    />
  );
}
