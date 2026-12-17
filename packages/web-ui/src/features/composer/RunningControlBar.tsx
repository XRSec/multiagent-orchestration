/**
 * Purpose: Dynamic running control bar showing active partner pills and per-session abort controls.
 * Context: Rendered inside ComposerBar whenever any partner turn in the current scope has status === 'running'.
 * Exports/Usage: Export RunningControlBar and RunningControlBarProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./composer.css.
 */
import { useTranslation } from 'react-i18next';
import { Square } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import type { ActivePartnerTurn, MessageDeliveryMode } from '../../types/index.ts';
import {
  canOptimisticallySteer,
  resolveRunningTurnId,
  resolveSteerBlockedReason,
} from './steerCapabilityGate.ts';
import './composer.css';

export interface RunningControlBarProps {
  runningTurns: readonly ActivePartnerTurn[];
  abortingSessionIds: readonly string[];
  onAbortSession: (daemonSessionId: string) => void;
  draftText?: string;
  supportsSteer?: boolean;
  deliveryMode?: MessageDeliveryMode;
}

export function RunningControlBar({
  runningTurns,
  abortingSessionIds,
  onAbortSession,
  draftText = '',
  supportsSteer,
  deliveryMode = 'queue',
}: RunningControlBarProps) {
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
  if (runningTurns.length === 0) return null;
  const activeTurnId = resolveRunningTurnId(runningTurns);
  const gateInput = { draftText, isRunning: true, supportsSteer, activeTurnId };
  const steerAllowed = canOptimisticallySteer(gateInput);
  const blockedReason = resolveSteerBlockedReason(gateInput);
  const showGateBadge = Boolean(blockedReason && (draftText.trim().length > 0 || deliveryMode === 'steer' || supportsSteer === false));

  return (
    <div className="mbot-composer-running-bar" data-testid="running-control-bar">
      <div className="mbot-composer-running-pills">
        {runningTurns.map((turn) => {
          const isAborting = abortingSessionIds.includes(turn.daemonSessionId);
          const partnerLabel = resolvePartnerDisplayName(turn.partnerId, partners);
          return (
            <span key={turn.daemonSessionId} className="mbot-composer-active-pill">
              <span className="mbot-checklist-dot mbot-checklist-dot--running" aria-hidden="true" />
              <span className="mbot-composer-active-pill__name" title={turn.partnerId}>{partnerLabel}</span>
              <Button
                variant="danger"
                size="xs"
                loading={isAborting}
                aria-label={t('runningBar.stopPartnerAria', { partner: partnerLabel })}
                onClick={() => onAbortSession(turn.daemonSessionId)}
              >
                {!isAborting ? <Square size={9} fill="currentColor" aria-hidden="true" /> : null}
                <span>{t('runningBar.stopLabel')}</span>
              </Button>
            </span>
          );
        })}
      </div>
      {showGateBadge ? (
        <Badge tone="neutral" size="xs" data-testid="steer-gate-badge" data-steer-allowed={steerAllowed ? 'true' : 'false'}>
          {blockedReason}
        </Badge>
      ) : null}
    </div>
  );
}
