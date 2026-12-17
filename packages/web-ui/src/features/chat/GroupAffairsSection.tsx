/**
 * Purpose: Read-only Group Affairs Bus and Workflow Topology Preview sections for GroupBlackboardDrawer.
 * Context: Displays awaitingVerify/inProgress/todo/done group affairs with T35 verdict/receipt badges and workflow stages without any config editor.
 * Exports/Usage: Export GroupAffairsSection and GroupAffairsSectionProps for GroupBlackboardDrawer.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, ListTodo } from 'lucide-react';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName, type PartnerNameLike } from '../../utils/partnerDisplayName.ts';
import type {
  AffairVerdict,
  BlackboardAffairRecord,
  BlackboardAffairStatus,
  GroupAffairsSnapshot,
  GroupWorkflowDefinition,
  GroupWorkflowSnapshot,
} from '../../types/index.ts';

type AffairInput = Omit<BlackboardAffairRecord, 'revision' | 'verdict' | 'deliverables' | 'evidence'> &
  Partial<Pick<BlackboardAffairRecord, 'revision' | 'verdict' | 'deliverables' | 'evidence'>>;

export interface GroupAffairsSectionProps {
  affairs?:
    | GroupAffairsSnapshot
    | {
        readonly awaitingVerify?: readonly AffairInput[];
        readonly inProgress: readonly AffairInput[];
        readonly todo: readonly AffairInput[];
        readonly done: readonly AffairInput[];
        readonly dropped?: readonly AffairInput[];
      }
    | null;
  workflow?: GroupWorkflowSnapshot | null;
}

const STATUS_META: Record<BlackboardAffairStatus, { tone: BadgeTone; label: string }> = {
  in_progress: { tone: 'thinking', label: '进行中' },
  awaiting_verify: { tone: 'warn', label: '待验收' },
  done: { tone: 'ok', label: '已完成' },
  dropped: { tone: 'neutral', label: '已放弃' },
  todo: { tone: 'neutral', label: '待办' },
};

function resolveVerdictBadge(
  verdict: AffairVerdict,
  status: BlackboardAffairStatus,
  deliverablesCount: number,
): { modifier: AffairVerdict; label: string } | null {
  if (verdict === 'passed') return { modifier: 'passed', label: '已通过' };
  if (verdict === 'failed') return { modifier: 'failed', label: '未通过' };
  if (status === 'awaiting_verify' || status === 'in_progress' || deliverablesCount > 0) {
    return { modifier: 'pending', label: '待验收' };
  }
  return null;
}

function formatAffairActors(owner: string | null, assignee: string | null, partners: readonly PartnerNameLike[]): string {
  const parts: string[] = [];
  if (owner) parts.push(`负责 ${resolvePartnerDisplayName(owner, partners)}`);
  if (assignee && assignee !== owner) parts.push(`经办 ${resolvePartnerDisplayName(assignee, partners)}`);
  return parts.join(' · ');
}

function AffairCardHeader({
  affair,
  statusMeta,
  verdictBadge,
}: {
  affair: AffairInput;
  statusMeta: { tone: BadgeTone; label: string };
  verdictBadge: { modifier: AffairVerdict; label: string } | null;
}) {
  return (
    <div className="mbot-bb-affair-card__head">
      <div className="mbot-bb-affair-card__title-row">
        <Badge tone="outline" size="xs" mono>{affair.affairKey}</Badge>
        <span className="mbot-bb-affair-card__title">{affair.title}</span>
      </div>
      <div className="mbot-bb-digest-card__badges">
        {affair.stage ? <Badge tone="info" size="xs">{affair.stage}</Badge> : null}
        {verdictBadge ? (
          <span className={`mbot-affair-verdict-badge mbot-affair-verdict-badge--${verdictBadge.modifier}`}>
            {verdictBadge.label}
          </span>
        ) : null}
        <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
      </div>
    </div>
  );
}

function AffairMetaRow({
  actorText,
  deliverablesCount,
  evidenceCount,
}: {
  actorText: string;
  deliverablesCount: number;
  evidenceCount: number;
}) {
  if (!actorText && deliverablesCount === 0 && evidenceCount === 0) return null;
  return (
    <div className="mbot-bb-affair-card__meta">
      {actorText ? <span>{actorText}</span> : null}
      {deliverablesCount > 0 ? <span className="mbot-affair-receipt-count">回执 {deliverablesCount}</span> : null}
      {evidenceCount > 0 ? <span className="mbot-affair-receipt-count">核验 {evidenceCount}</span> : null}
    </div>
  );
}

function AffairFilesRow({ files }: { files: readonly string[] }) {
  if (files.length === 0) return null;
  return (
    <div className="mbot-bb-affair-card__files">
      {files.map((file) => (
        <span key={file} className="mbot-bb-file-chip" title={file}>{file}</span>
      ))}
    </div>
  );
}

function AffairCard({ affair, partners }: { affair: AffairInput; partners: readonly PartnerNameLike[] }) {
  const statusMeta = STATUS_META[affair.status] ?? STATUS_META.todo;
  const deliverablesCount = affair.deliverables ? affair.deliverables.length : 0;
  const evidenceCount = affair.evidence ? affair.evidence.length : 0;
  const verdictBadge = resolveVerdictBadge(affair.verdict ?? 'pending', affair.status, deliverablesCount);
  const actorText = formatAffairActors(affair.owner, affair.assignee, partners);

  return (
    <article className="mbot-bb-affair-card">
      <AffairCardHeader affair={affair} statusMeta={statusMeta} verdictBadge={verdictBadge} />
      <AffairMetaRow actorText={actorText} deliverablesCount={deliverablesCount} evidenceCount={evidenceCount} />
      {affair.outcome ? <div className="mbot-bb-affair-card__outcome">{affair.outcome}</div> : null}
      <AffairFilesRow files={affair.files} />
    </article>
  );
}

function AffairGroupList({
  label,
  items,
  defaultExpanded,
  partners,
}: {
  label: string;
  items: readonly AffairInput[];
  defaultExpanded: boolean;
  partners: readonly PartnerNameLike[];
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (items.length === 0) return null;

  return (
    <div className="mbot-bb-affair-group">
      <button
        type="button"
        className="mbot-bb-affair-group__toggle"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        <span>{label} ({items.length})</span>
      </button>
      {expanded ? (
        <div className="mbot-bb-affair-group__list">
          {items.map((affair) => <AffairCard key={affair.id || affair.affairKey} affair={affair} partners={partners} />)}
        </div>
      ) : null}
    </div>
  );
}

function WorkflowTopologyPreview({
  definition,
  hasActiveRun,
  partners,
}: {
  definition: GroupWorkflowDefinition;
  hasActiveRun: boolean;
  partners: readonly PartnerNameLike[];
}) {
  return (
    <section className="mbot-bb-section" aria-label="Workflow 拓扑预览（只读）" data-testid="workflow-topology-preview">
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">
          <GitBranch size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
          Workflow 拓扑预览
        </span>
        <div className="mbot-bb-digest-card__badges">
          {hasActiveRun ? <Badge tone="thinking" size="xs">运行中</Badge> : null}
          <Badge tone={definition.enabled ? 'ok' : 'outline'} size="xs">
            {definition.enabled ? '已启用' : '未启用'}
          </Badge>
        </div>
      </div>

      <div className="mbot-bb-wf-preview">
        <div className="mbot-bb-wf-preview__head">
          <span className="mbot-bb-wf-preview__name">{definition.name}</span>
          <span className="mbot-bb-wf-preview__hint">由 MBot 维护，直接对话修改</span>
        </div>
        {definition.description ? (
          <div className="mbot-bb-wf-preview__desc">{definition.description}</div>
        ) : null}
        <div className="mbot-bb-wf-preview__stages">
          {definition.stages.map((stage, idx) => (
            <span key={stage.id} className="mbot-bb-wf-preview__step">
              <span className="mbot-bb-wf-stage-pill" title={stage.description}>
                <span>{stage.label}</span>
                {stage.ownerPartnerId ? (
                  <span className="mbot-bb-wf-stage-pill__owner" title={stage.ownerPartnerId}>{resolvePartnerDisplayName(stage.ownerPartnerId, partners)}</span>
                ) : null}
                {stage.optional ? <Badge tone="outline" size="xs">可选</Badge> : null}
              </span>
              {idx < definition.stages.length - 1 ? (
                <span className="mbot-bb-wf-preview__arrow" aria-hidden="true">→</span>
              ) : null}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

function extractAffairsBuckets(affairs: GroupAffairsSectionProps['affairs']) {
  if (!affairs) {
    return { awaitingVerify: [], inProgress: [], todo: [], done: [], totalCount: 0 };
  }
  const awaitingVerify = affairs.awaitingVerify ?? [];
  const { inProgress, todo, done } = affairs;
  return {
    awaitingVerify,
    inProgress,
    todo,
    done,
    totalCount: awaitingVerify.length + inProgress.length + todo.length + done.length,
  };
}

function isWorkflowRunActive(workflow?: GroupWorkflowSnapshot | null): boolean {
  const status = workflow?.activeRun?.status;
  return status === 'running' || status === 'paused';
}

function AffairsSectionBadges({ awaitingCount, inProgressCount }: { awaitingCount: number; inProgressCount: number }) {
  return (
    <div className="mbot-bb-digest-card__badges">
      {awaitingCount > 0 ? <Badge tone="warn" size="xs">待验收 {awaitingCount}</Badge> : null}
      {inProgressCount > 0 ? <Badge tone="thinking" size="xs">进行中 {inProgressCount}</Badge> : null}
    </div>
  );
}

export function GroupAffairsSection({ affairs, workflow }: GroupAffairsSectionProps) {
  const partners = useDaemonStore((s) => s.partners);
  const { awaitingVerify, inProgress, todo, done, totalCount } = extractAffairsBuckets(affairs);
  const definition = workflow ? workflow.definition : null;
  const hasActiveRun = isWorkflowRunActive(workflow);

  return (
    <>
      <section className="mbot-bb-section" aria-label="群内事宜" data-testid="group-affairs-section">
        <div className="mbot-bb-section__head">
          <span className="mbot-bb-section__title">
            <ListTodo size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
            群内事宜 ({totalCount})
          </span>
          <AffairsSectionBadges awaitingCount={awaitingVerify.length} inProgressCount={inProgress.length} />
        </div>
        {totalCount === 0 ? (
          <div className="mbot-bb-empty-hint">暂无群内事宜记录。</div>
        ) : (
          <div className="mbot-bb-affairs-groups">
            <AffairGroupList label="待验收" items={awaitingVerify} defaultExpanded={true} partners={partners} />
            <AffairGroupList label="进行中" items={inProgress} defaultExpanded={true} partners={partners} />
            <AffairGroupList label="待办" items={todo} defaultExpanded={true} partners={partners} />
            <AffairGroupList label="已完成" items={done} defaultExpanded={false} partners={partners} />
          </div>
        )}
      </section>
      {definition ? <WorkflowTopologyPreview definition={definition} hasActiveRun={hasActiveRun} partners={partners} /> : null}
    </>
  );
}
