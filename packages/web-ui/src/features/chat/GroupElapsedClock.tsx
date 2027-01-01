/**
 * Purpose: SSR-safe 1s live elapsed timer badge for active tool/action groups.
 * Context: Mirrors AGY live step-group elapsed clock (`2m 8s`) using tabular numerals without touching window during SSR.
 * Exports/Usage: Export GroupElapsedClock, GroupElapsedClockProps, and formatElapsedClockDuration.
 * Prerequisites: React 19; erasableSyntaxOnly-compliant TypeScript.
 */
import { useEffect, useState } from 'react';

/** Props for {@link GroupElapsedClock}. */
export interface GroupElapsedClockProps {
  readonly startedAt?: string;
  readonly className?: string;
}

/** Formats non-negative elapsed milliseconds into compact `4s` / `2m 8s` / `1h 2m 5s` labels. */
export function formatElapsedClockDuration(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/** Renders a live 1-second updating elapsed clock from an ISO `startedAt` timestamp, or `null` if invalid. */
export function GroupElapsedClock({ startedAt, className }: GroupElapsedClockProps) {
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const isValid = Number.isFinite(startMs);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isValid) return undefined;
    setNowMs(Date.now());
    const timer = globalThis.setInterval(() => setNowMs(Date.now()), 1000);
    return () => globalThis.clearInterval(timer);
  }, [isValid, startMs]);

  if (!isValid) return null;
  const label = formatElapsedClockDuration(nowMs - startMs);
  const classes = className ? `mbot-group-elapsed ${className}` : 'mbot-group-elapsed';
  return (
    <span className={classes} data-testid="tool-group-elapsed" style={{ fontVariantNumeric: 'tabular-nums' }}>
      {label}
    </span>
  );
}
