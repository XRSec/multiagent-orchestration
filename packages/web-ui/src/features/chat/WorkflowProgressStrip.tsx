/**
 * Purpose: Read-only single-row WorkflowProgressStrip rendered when a conversation workflow run is active.
 * Context: Returns null when inactive (zero DOM footprint); exposes runtime pause/resume/skip/abort controls only.
 * Exports/Usage: Export WorkflowProgressStrip and WorkflowProgressStripProps for ChatTimelinePane.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../store/workflowState.ts.
 */
import { useState } from 'react';
import { Check, Pause, Play, SkipForward, Square } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName, type PartnerNameLike } from '../../utils/partnerDisplayName.ts';
import { buildWorkflowStripViewModel, type WorkflowStripStageItem, type WorkflowStripViewModel } from '../../store/workflowState.ts';
import type { WorkflowControlAction } from '../../types/index.ts';
import './workflowStrip.css';

export interface WorkflowProgressStripProps {
  conversationId: string;
}

function StageStatusIcon({ status }: { status: WorkflowStripStageItem['status'] }) {
  if (status === 'completed') return <Check size={11} aria-hidden="true" />;
  if (status === 'running') return <span className="mbot-wf-stage__dot mbot-wf-stage__dot--running" aria-hidden="true" />;
  if (status === 'failed') return <span className="mbot-wf-stage__dot mbot-wf-stage__dot--failed" aria-hidden="true" />;
  if (status === 'skipped') return <SkipForward size={10} aria-hidden="true" />;
  return <span className="mbot-wf-stage__dot--pending" aria-hidden="true">○</span>;
}

function StageChainItem({ stage, showArrow, partners }: { stage: WorkflowStripStageItem; showArrow: boolean; partners: readonly PartnerNameLike[] }) {
  const tooltipParts = [
    stage.ownerPartnerId ? `负责人: ${resolvePartnerDisplayName(stage.ownerPartnerId, partners)}` : null,
    stage.description,
    stage.note,
  ].filter(Boolean);
  const titleText = tooltipParts.length > 0 ? tooltipParts.join(' · ') : undefined;

  return (
    <>
      <span className={`mbot-wf-stage mbot-wf-stage--${stage.status}`} title={titleText}>
        <StageStatusIcon status={stage.status} />
        <span>{stage.label}</span>
      </span>
      {showArrow ? <span className="mbot-wf-strip__arrow" aria-hidden="true">→</span> : null}
    </>
  );
}

function formatControlError(err: unknown): string {
  return err instanceof Error ? err.message : '流程控制操作失败';
}

function WorkflowStripActions({
  vm,
  busy,
  onAction,
}: {
  vm: WorkflowStripViewModel;
  busy: boolean;
  onAction: (action: WorkflowControlAction) => void;
}) {
  return (
    <div className="mbot-wf-strip__actions">
      {vm.canPause ? (
        <Button className="mbot-wf-strip__btn" variant="secondary" size="xs" disabled={busy} onClick={() => onAction('pause')}>
          <Pause size={11} /><span>暂停</span>
        </Button>
      ) : null}
      {vm.canResume ? (
        <Button className="mbot-wf-strip__btn" variant="cta" size="xs" disabled={busy} onClick={() => onAction('resume')}>
          <Play size={11} /><span>继续</span>
        </Button>
      ) : null}
      {vm.canSkip ? (
        <Button className="mbot-wf-strip__btn" variant="ghost" size="xs" disabled={busy} onClick={() => onAction('skip')}>
          <SkipForward size={11} /><span>跳过</span>
        </Button>
      ) : null}
      {vm.canAbort ? (
        <Button className="mbot-wf-strip__btn" variant="danger" size="xs" disabled={busy} onClick={() => onAction('abort')}>
          <Square size={10} /><span>退出流程</span>
        </Button>
      ) : null}
    </div>
  );
}

export function WorkflowProgressStrip({ conversationId }: WorkflowProgressStripProps) {
  const partners = useDaemonStore((s) => s.partners);
  const snapshot = useDaemonStore((s) => s.workflowByConv[conversationId]);
  const busy = useDaemonStore((s) => Boolean(s.workflowBusyByConv[conversationId]));
  const [errorText, setErrorText] = useState<string | null>(null);

  const vm = buildWorkflowStripViewModel(snapshot);
  if (!vm) return null;

  const triggerAction = (action: WorkflowControlAction) => {
    setErrorText(null);
    void daemonStore.controlConversationWorkflowRun(conversationId, vm.runId, action).catch((err) => {
      setErrorText(formatControlError(err));
    });
  };

  return (
    <div className="mbot-wf-strip" role="region" aria-label={`当前流程: ${vm.workflowName}`} data-testid="workflow-progress-strip">
      <div className="mbot-wf-strip__meta">
        <span className="mbot-wf-strip__name">{vm.workflowName}</span>
        <Badge tone={vm.status === 'running' ? 'thinking' : 'warn'} size="xs">
          {vm.status === 'running' ? '进行中' : '已暂停'}
        </Badge>
        {vm.affairId ? (
          <Badge tone="outline" size="xs" mono title={`关联事宜 ${vm.affairId}`}>{vm.affairId}</Badge>
        ) : null}
      </div>
      <div className="mbot-wf-strip__stages" aria-label="流程阶段进度">
        {vm.stages.map((stage, idx) => (
          <StageChainItem key={stage.id} stage={stage} showArrow={idx < vm.stages.length - 1} partners={partners} />
        ))}
      </div>
      {errorText ? <span className="mbot-wf-strip__error" role="alert">{errorText}</span> : null}
      <WorkflowStripActions vm={vm} busy={busy} onAction={triggerAction} />
    </div>
  );
}
