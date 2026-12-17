/**
 * Purpose: T3 Code-style read-only footer bar for Column 3 & Column 4+ Subagent panes.
 * Context: Displays harness badge, model slug, live running/duration status, and '↖ Back' parent navigation button.
 * Exports/Usage: Export SubagentStatusBar and SubagentStatusBarProps from './SubagentStatusBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./subagentColumns.css.
 */
import { useTranslation } from 'react-i18next';
import { ArrowUpLeft, Cpu } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { formatDurationMs } from '../chat/trajectoryModel.ts';
import { resolveSubagentStatusLabel } from '../chat/SubagentNestedTrace.tsx';
import './subagentColumns.css';

export interface SubagentStatusBarProps {
  harnessLabel: string;
  modelLabel: string;
  status: string;
  isLive: boolean;
  durationMs?: number;
  parentLabel: string;
  onReturnParent: () => void;
}

export function SubagentStatusBar({
  harnessLabel,
  modelLabel,
  status,
  isLive,
  durationMs,
  parentLabel,
  onReturnParent,
}: SubagentStatusBarProps) {
  const { t } = useTranslation('workspace');
  const statusLabel = isLive ? t('subagent.statusRunningEllipsis') : resolveSubagentStatusLabel(status);
  const durationLabel = durationMs !== undefined && durationMs > 0 ? formatDurationMs(durationMs) : '';

  return (
    <footer className="mbot-subagent-statusbar" data-testid="subagent-status-bar">
      <div className="mbot-subagent-statusbar__lead">
        <Badge tone="neutral" size="xs">
          <Cpu size={10} aria-hidden="true" />
          <span>{harnessLabel}</span>
        </Badge>
        <span className="mbot-subagent-statusbar__model" title={modelLabel}>
          {modelLabel}
        </span>
        <span className="mbot-subagent-statusbar__status" role="status">
          {isLive ? <span className="mbot-pulse-dot" aria-hidden="true" /> : null}
          <span>{statusLabel}</span>
          {durationLabel ? <span>· {durationLabel}</span> : null}
        </span>
      </div>
      <div className="mbot-subagent-statusbar__actions">
        <span className="mbot-subagent-statusbar__hint">{t('subagent.standaloneRun')}</span>
        <Button
          variant="ghost"
          size="xs"
          aria-label={t('subagent.returnToAria', { parent: parentLabel })}
          title={t('subagent.returnToTitle', { parent: parentLabel })}
          onClick={onReturnParent}
        >
          <ArrowUpLeft size={12} aria-hidden="true" />
          <span>{t('subagent.returnParent')}</span>
        </Button>
      </div>
    </footer>
  );
}
