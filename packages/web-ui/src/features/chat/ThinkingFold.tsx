/**
 * Purpose: Minimalist Antigravity thinking fold ("Thinking... Xs" -> "Thought for Xs" / "Thought") with 1px gutter line.
 * Context: Displays live streaming thinking elapsed time and collapses cleanly into a 1px left-gutter prose block when completed.
 * Exports/Usage: Import ThinkingFold and ThinkingFoldProps from './ThinkingFold.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./trajectoryModel.ts, and ./trajectory.css.
 */
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { formatDurationMs, formatThoughtDuration } from './trajectoryModel.ts';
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
        <span>Thinking... {liveDuration}</span>
        {hasProse ? (expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />) : null}
      </button>
      {expanded && hasProse ? (
        <div className="mbot-gutter-tree mbot-gutter-tree--thinking">
          <div className="mbot-thinking-prose chat-content-text">{thinkingBuffer}</div>
        </div>
      ) : null}
    </div>
  );
}

export function ThinkingFold(props: ThinkingFoldProps) {
  const { thinkingBuffer, isStreamingThinking, startedAt, updatedAt, durationMs, model } = props;
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isStreamingThinking) {
      setExpanded(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [isStreamingThinking]);

  if (!thinkingBuffer.trim() && !isStreamingThinking) return null;
  if (isStreamingThinking) {
    return (
      <StreamingThinkingView
        thinkingBuffer={thinkingBuffer}
        liveDuration={formatThoughtDuration(startedAt ?? '', updatedAt ?? '', nowMs)}
        expanded={expanded}
        onToggle={() => setExpanded((prev) => !prev)}
      />
    );
  }

  const staticDuration = resolveStaticDurationLabel(durationMs, startedAt, updatedAt);
  const trimmedModel = model?.trim();
  return (
    <div className="mbot-thinking-fold">
      <button type="button" className="mbot-fold-trigger" onClick={() => setExpanded((prev) => !prev)} aria-expanded={expanded}>
        {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <span>{staticDuration ? `Thought for ${staticDuration}` : 'Thought'}</span>
        {trimmedModel ? <Badge tone="neutral" size="xs" mono>{trimmedModel}</Badge> : null}
      </button>
      {expanded ? (
        <div className="mbot-gutter-tree mbot-gutter-tree--thinking">
          <div className="mbot-thinking-prose chat-content-text">{thinkingBuffer}</div>
        </div>
      ) : null}
    </div>
  );
}
