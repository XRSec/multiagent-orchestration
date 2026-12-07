/**
 * Purpose: Dynamic running control bar showing active partner pills and per-session abort controls.
 * Context: Rendered inside ComposerBar whenever any partner turn in the current scope has status === 'running'.
 * Exports/Usage: Export RunningControlBar and RunningControlBarProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./composer.css.
 */
import { Square } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import type { ActivePartnerTurn } from '../../types/index.ts';
import './composer.css';

export interface RunningControlBarProps {
  runningTurns: readonly ActivePartnerTurn[];
  abortingSessionIds: readonly string[];
  onAbortSession: (daemonSessionId: string) => void;
}

export function RunningControlBar({
  runningTurns,
  abortingSessionIds,
  onAbortSession,
}: RunningControlBarProps) {
  if (runningTurns.length === 0) return null;

  return (
    <div className="mbot-composer-running-bar" data-testid="running-control-bar">
      <div className="mbot-composer-running-pills">
        {runningTurns.map((turn) => {
          const isAborting = abortingSessionIds.includes(turn.daemonSessionId);
          return (
            <span key={turn.daemonSessionId} className="mbot-composer-active-pill">
              <span className="mbot-checklist-dot mbot-checklist-dot--running" aria-hidden="true" />
              <span className="mbot-composer-active-pill__name">@{turn.partnerId}</span>
              <Button
                variant="danger"
                size="xs"
                loading={isAborting}
                aria-label={`停止 ${turn.partnerId}`}
                onClick={() => onAbortSession(turn.daemonSessionId)}
              >
                {!isAborting ? <Square size={9} fill="currentColor" aria-hidden="true" /> : null}
                <span>停止</span>
              </Button>
            </span>
          );
        })}
      </div>
    </div>
  );
}
