/**
 * Purpose: Read-only Group Affairs Bus and Workflow Topology Preview sections for GroupBlackboardDrawer.
 * Context: Displays awaitingVerify/inProgress/todo/done group affairs with T35 verdict/receipt badges and workflow stages without any config editor.
 * Exports/Usage: Export GroupAffairsSection and GroupAffairsSectionProps for GroupBlackboardDrawer.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, GitBranch, ListTodo } from 'lucide-react';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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

function resolveAffairStatusMeta(status: BlackboardAffairStatus): { tone: BadgeTone; label: string } {
  switch (status) {
    case 'in_progress': return { tone: 'thinking', label: i18n.t('chat:affairs.statusInProgress') };
    case 'awaiting_verify': return { tone: 'warn', label: i18n.t('chat:affairs.statusAwaitingVerify') };
    case 'done': return { tone: 'ok', label: i18n.t('chat:affairs.statusDone') };
    case 'dropped': return { tone: 'neutral', label: i18n.t('chat:affairs.statusDropped') };
    case 'todo':
    default: return { tone: 'neutral', label: i18n.t('chat:affairs.statusTodo') };
  }
}

function resolveVerdictBadge(
  verdict: AffairVerdict,
  status: BlackboardAffairStatus,
  deliverablesCount: number,
): { modifier: AffairVerdict; label: string } | null {
  if (verdict === 'passed') return { modifier: 'passed', label: i18n.t('chat:affairs.verdictPassed') };
  if (verdict === 'failed') return { modifier: 'failed', label: i18n.t('chat:affairs.verdictFailed') };
  if (status === 'awaiting_verify' || status === 'in_progress' || deliverablesCount > 0) {
    return { modifier: 'pending', label: i18n.t('chat:affairs.verdictPending') };
  }
  return null;
}

function formatAffairActors(owner: string | null, assignee: string | null, partners: readonly PartnerNameLike[]): string {
  const parts: string[] = [];
  if (owner) parts.push(i18n.t('chat:affairs.actorOwner', { name: resolvePartnerDisplayName(owner, partners) }));
  if (assignee && assignee !== owner) parts.push(i18n.t('chat:affairs.actorAssignee', { name: resolvePartnerDisplayName(assignee, partners) }));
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
  const { t } = useTranslation('chat');
  if (!actorText && deliverablesCount === 0 && evidenceCount === 0) return null;
  return (
    <div className="mbot-bb-affair-card__meta">
      {actorText ? <span>{actorText}</span> : null}
      {deliverablesCount > 0 ? <span className="mbot-affair-receipt-count">{t('affairs.deliverables', { count: deliverablesCount })}</span> : null}
      {evidenceCount > 0 ? <span className="mbot-affair-receipt-count">{t('affairs.evidence', { count: evidenceCount })}</span> : null}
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
  const statusMeta = resolveAffairStatusMeta(affair.status);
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
  const { t } = useTranslation(['chat', 'common']);
  return (
    <section className="mbot-bb-section" aria-label={t('chat:affairs.workflowPreviewAria')} data-testid="workflow-topology-preview">
      <div className="mbot-bb-section__head">
        <span className="mbot-bb-section__title">
          <GitBranch size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
          {t('chat:affairs.workflowPreviewTitle')}
        </span>
        <div className="mbot-bb-digest-card__badges">
          {hasActiveRun ? <Badge tone="thinking" size="xs">{t('chat:affairs.workflowRunning')}</Badge> : null}
          <Badge tone={definition.enabled ? 'ok' : 'outline'} size="xs">
            {definition.enabled ? t('common:enabled') : t('common:disabled')}
          </Badge>
        </div>
      </div>

      <div className="mbot-bb-wf-preview">
        <div className="mbot-bb-wf-preview__head">
          <span className="mbot-bb-wf-preview__name">{definition.name}</span>
          <span className="mbot-bb-wf-preview__hint">{t('chat:affairs.workflowHint')}</span>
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
                {stage.optional ? <Badge tone="outline" size="xs">{t('chat:affairs.optional')}</Badge> : null}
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
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-bb-digest-card__badges">
      {awaitingCount > 0 ? <Badge tone="warn" size="xs">{t('affairs.badgeAwaiting', { count: awaitingCount })}</Badge> : null}
      {inProgressCount > 0 ? <Badge tone="thinking" size="xs">{t('affairs.badgeInProgress', { count: inProgressCount })}</Badge> : null}
    </div>
  );
}

export function GroupAffairsSection({ affairs, workflow }: GroupAffairsSectionProps) {
  const { t } = useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const { awaitingVerify, inProgress, todo, done, totalCount } = extractAffairsBuckets(affairs);
  const definition = workflow ? workflow.definition : null;
  const hasActiveRun = isWorkflowRunActive(workflow);

  return (
    <>
      <section className="mbot-bb-section" aria-label={t('affairs.sectionAria')} data-testid="group-affairs-section">
        <div className="mbot-bb-section__head">
          <span className="mbot-bb-section__title">
            <ListTodo size={13} style={{ marginRight: 5, verticalAlign: '-2px' }} />
            {t('affairs.sectionTitle', { count: totalCount })}
          </span>
          <AffairsSectionBadges awaitingCount={awaitingVerify.length} inProgressCount={inProgress.length} />
        </div>
        {totalCount === 0 ? (
          <div className="mbot-bb-empty-hint">{t('affairs.empty')}</div>
        ) : (
          <div className="mbot-bb-affairs-groups">
            <AffairGroupList label={t('affairs.statusAwaitingVerify')} items={awaitingVerify} defaultExpanded={true} partners={partners} />
            <AffairGroupList label={t('affairs.statusInProgress')} items={inProgress} defaultExpanded={true} partners={partners} />
            <AffairGroupList label={t('affairs.statusTodo')} items={todo} defaultExpanded={true} partners={partners} />
            <AffairGroupList label={t('affairs.statusDone')} items={done} defaultExpanded={false} partners={partners} />
          </div>
        )}
      </section>
      {definition ? <WorkflowTopologyPreview definition={definition} hasActiveRun={hasActiveRun} partners={partners} /> : null}
    </>
  );
}
