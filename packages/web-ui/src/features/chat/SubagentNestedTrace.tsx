/**
 * Purpose: Nested subagent execution trace panel sharing ThinkingFold and phased ActionGroupFold/StepCallRow rendering.
 * Context: Extracted from TrajectoryTree.tsx to keep every module <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Import SubagentNestedTrace, resolveSubagentStatusLabel, and statusToBadgeTone from './SubagentNestedTrace.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/subagentPaneSelectors.ts, ./ThinkingFold.tsx, ./trajectoryFold.tsx.
 */
import { useTranslation } from 'react-i18next';
import { type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { childToolCallToNormalized } from '../../store/subagentPaneSelectors.ts';
import type { SubagentTrajectory } from '../../types/index.ts';
import { StepChecklistCard } from './StepChecklistCard.tsx';
import { extractLatestStepChecklist } from './stepChecklistModel.ts';
import { ThinkingFold } from './ThinkingFold.tsx';
import { FlatTrajectoryGroups } from './trajectoryFold.tsx';
import { buildTrajectoryGroups } from './trajectoryModel.ts';
import './subagentTrace.css';

export function resolveSubagentStatusLabel(status: string): string {
  if (status === 'completed') return i18n.t('chat:trajectory.statusCompleted');
  if (status === 'failed') return i18n.t('chat:trajectory.statusFailed');
  if (status === 'running') return i18n.t('chat:trajectory.statusRunning');
  if (status === 'pending') return i18n.t('chat:trajectory.statusPending');
  return status;
}

export function statusToBadgeTone(status: string): BadgeTone {
  if (status === 'failed' || status === 'cancelled') return 'danger';
  if (status === 'completed') return 'ok';
  if (status === 'running' || status === 'pending' || status === 'steered') return 'thinking';
  return 'neutral';
}

export interface SubagentNestedTraceProps {
  subagent?: SubagentTrajectory;
  objectiveFallback?: string;
  outputFallback?: string;
  conversationId?: string;
  threadId?: string | null;
}

export function SubagentNestedTrace({
  subagent,
  objectiveFallback,
  outputFallback,
  conversationId,
  threadId = null,
}: SubagentNestedTraceProps) {
  const { t } = useTranslation('chat');
  const objective = subagent?.description || objectiveFallback || '';
  const thinking = subagent?.thinking || '';
  const toolCalls = subagent?.toolCalls ?? [];
  const finalOutput = subagent?.finalOutput || outputFallback || '';
  const isRunning = subagent?.status === 'running' || subagent?.status === 'pending';
  const normalizedCalls = toolCalls.map(childToolCallToNormalized);
  const groups = buildTrajectoryGroups(normalizedCalls);
  const checklistItems = isRunning ? extractLatestStepChecklist(normalizedCalls) : [];

  return (
    <div className="mbot-traj-subagent-panel">
      {objective ? (
        <div className="mbot-traj-subagent-section">
          <span className="mbot-traj-subagent-section__title">{t('trajectory.objectiveTitle')}</span>
          <div className="mbot-traj-subagent-objective">{objective}</div>
        </div>
      ) : null}
      {thinking ? (
        <div className="mbot-traj-subagent-section">
          <ThinkingFold
            thinkingBuffer={thinking}
            isStreamingThinking={isRunning && toolCalls.length === 0 && !finalOutput}
            startedAt={subagent?.startedAt}
            updatedAt={subagent?.completedAt}
            durationMs={subagent?.durationMs}
            model={subagent?.model}
          />
        </div>
      ) : null}
      {groups.length > 0 ? (
        <div className="mbot-traj-subagent-section">
          <FlatTrajectoryGroups
            groups={groups}
            conversationId={conversationId}
            threadId={threadId}
            startedAt={subagent?.startedAt}
            updatedAt={subagent?.completedAt}
            durationMs={subagent?.durationMs}
            grouped
          />
        </div>
      ) : null}
      {checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
      {finalOutput ? (
        <div className="mbot-traj-subagent-section">
          <span className="mbot-traj-subagent-section__title">{t('trajectory.outputSummary')}</span>
          <div className="mbot-traj-subagent-output">{finalOutput}</div>
        </div>
      ) : null}
    </div>
  );
}
