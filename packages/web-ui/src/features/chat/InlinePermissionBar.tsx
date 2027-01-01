/**
 * Purpose: High-contrast in-stream permission approval bar tightly attached to pending tool steps.
 * Context: Calls daemonStore.respondPermission and restores cleanly from pendingPermissions on reload.
 * Exports/Usage: Import InlinePermissionBar and InlinePermissionBarProps from './InlinePermissionBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, and ./trajectory.css.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe, ShieldAlert } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { PermissionOption, PermissionRespondInput, PermissionTicketRecord } from '../../types/index.ts';
import { extractCrossNodePermissionTrigger } from '../federation/federatedMentionHelpers.ts';
import { extractStructuredAskQuestionsFromTool, isAskQuestionTool, type StructuredAskQuestion } from './askQuestionTimeline.ts';
import { InteractiveAskQuestionCard } from './InteractiveAskQuestionCard.tsx';
import { formatPermissionToolLabel } from './permissionDisplayFormat.ts';
import { recordAskTicketResponse } from './resolvedAskRegistry.ts';
import '../federation/federation.css';
import './trajectory.css';

export interface InlinePermissionBarProps {
  ticket: PermissionTicketRecord;
  partnerName?: string;
}

function isRejectOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase();
  return hay.includes('deny') || hay.includes('reject') || hay.includes('cancel') || hay.includes('拒绝'); // i18n-ignore
}

function isAllowOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase();
  return hay.includes('allow') || hay.includes('approve') || hay.includes('once') || hay.includes('允许'); // i18n-ignore
}

interface PermissionActionButtonsProps {
  options: readonly PermissionOption[];
  submittingId: string | null;
  onChoose: (optionId?: string, cancelled?: boolean) => void;
}

function PermissionActionButtons({ options, submittingId, onChoose }: PermissionActionButtonsProps) {
  const hasExplicitReject = options.some(isRejectOption);
  return (
    <div className="mbot-inline-perm__actions">
      {options.length > 0 ? (
        options.map((opt, idx) => {
          const reject = isRejectOption(opt);
          const variant = reject ? 'danger' : isAllowOption(opt) || idx === 0 ? 'cta' : 'secondary';
          return (
            <Button key={opt.optionId} size="xs" variant={variant} loading={submittingId === opt.optionId} disabled={submittingId !== null} onClick={() => onChoose(opt.optionId, false)}>
              {opt.name}
            </Button>
          );
        })
      ) : (
        <Button size="xs" variant="cta" loading={submittingId === '__allow__'} disabled={submittingId !== null} onClick={() => onChoose('allow', false)}>
          Allow
        </Button>
      )}
      {!hasExplicitReject ? (
        <Button size="xs" variant="danger" loading={submittingId === '__deny__'} disabled={submittingId !== null} onClick={() => onChoose(undefined, true)}>
          Deny
        </Button>
      ) : null}
    </div>
  );
}

function buildQuestionFallback(ticket: PermissionTicketRecord): StructuredAskQuestion[] {
  const parsed = ticket.questions?.length
    ? extractStructuredAskQuestionsFromTool({ toolName: 'ask_question', input: { questions: ticket.questions } })
    : null;
  return parsed ?? [{ question: ticket.summary || ticket.toolName, options: [] }];
}

function CrossNodeTriggerBadge({ ticket }: { ticket: PermissionTicketRecord }) {
  const { t } = useTranslation('chat');
  const trigger = extractCrossNodePermissionTrigger(ticket);
  if (!trigger) return null;
  return (
    <Badge tone="danger" size="xs" data-testid="cross-node-permission-badge">
      <Globe size={11} aria-hidden="true" />
      <span>{t('permission.crossNodeTrigger', { caller: trigger.callerDisplayName })}</span>
    </Badge>
  );
}

function StandardPermissionView({
  ticket, displayName, submittingId, errorMsg, onChoose,
}: {
  ticket: PermissionTicketRecord; displayName: string; submittingId: string | null;
  errorMsg: string | null; onChoose: (optionId?: string, cancelled?: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  const crossNode = extractCrossNodePermissionTrigger(ticket);
  const rawSummary = crossNode ? crossNode.cleanedSummary : ticket.summary;
  const toolLabel = formatPermissionToolLabel(ticket.toolName);
  const summaryText = rawSummary || (toolLabel !== ticket.toolName.trim() ? ticket.toolName : '');
  return (
    <div className="mbot-inline-perm" role="region" aria-label={t('permission.regionAria', { toolName: toolLabel || ticket.toolName })}>
      <div className="mbot-inline-perm__head">
        <div className="mbot-inline-perm__title">
          <ShieldAlert size={14} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />
          <span className="mbot-inline-perm__partner" title={displayName}>{displayName}</span>
          <Badge tone="warn" size="xs" mono className="mbot-inline-perm__tool" title={ticket.toolName}>
            <span className="mbot-inline-perm__tool-text">{toolLabel || ticket.toolName}</span>
          </Badge>
          <CrossNodeTriggerBadge ticket={ticket} />
        </div>
        <Badge tone="outline" size="xs" className="mbot-inline-perm__status">{t('permission.pendingBadge')}</Badge>
      </div>
      {summaryText ? <div className="mbot-inline-perm__summary">{summaryText}</div> : null}
      <PermissionActionButtons options={ticket.options} submittingId={submittingId} onChoose={onChoose} />
      {errorMsg ? <div className="mbot-inline-perm__err">{errorMsg}</div> : null}
    </div>
  );
}

function QuestionPermissionView({
  ticket, displayName, submitting, errorMsg, onSubmitPermission,
}: {
  ticket: PermissionTicketRecord; displayName: string; submitting: boolean;
  errorMsg: string | null; onSubmitPermission: (key: string, payload: PermissionRespondInput) => Promise<void>;
}) {
  return (
    <div className="mbot-fed-stack">
      <CrossNodeTriggerBadge ticket={ticket} />
      <InteractiveAskQuestionCard
        questions={buildQuestionFallback(ticket)} mode="permission" variant="inline" partnerName={displayName}
        submitting={submitting} errorMsg={errorMsg}
        onSubmit={(res) => onSubmitPermission('__allow__', { optionId: 'allow', answers: res.answers, ...(res.customText ? { customText: res.customText } : {}) })}
        onSkip={() => onSubmitPermission('__deny__', { cancelled: true })}
      />
    </div>
  );
}

export function InlinePermissionBar({ ticket, partnerName }: InlinePermissionBarProps) {
  const { t } = useTranslation('chat');
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  if (ticket.status !== 'pending') return null;

  const displayName = partnerName ?? ticket.partnerId;
  const isQuestionTicket = isAskQuestionTool({ toolName: ticket.toolName }) || Boolean(ticket.questions?.length);
  const submitPermission = async (key: string, payload: PermissionRespondInput) => {
    setSubmittingId(key);
    setErrorMsg(null);
    try {
      await daemonStore.respondPermission(ticket.requestId, payload);
      if (isQuestionTicket) recordAskTicketResponse(ticket, payload);
    } catch (err) { setErrorMsg(err instanceof Error ? err.message : t('permission.respondFailed')); setSubmittingId(null); }
  };

  if (isQuestionTicket) {
    return <QuestionPermissionView ticket={ticket} displayName={displayName} submitting={submittingId !== null} errorMsg={errorMsg} onSubmitPermission={submitPermission} />;
  }
  const handleChoose = (optionId?: string, cancelled?: boolean) =>
    void submitPermission(cancelled ? '__deny__' : (optionId ?? '__allow__'), cancelled ? { cancelled: true } : { optionId });
  return <StandardPermissionView ticket={ticket} displayName={displayName} submittingId={submittingId} errorMsg={errorMsg} onChoose={handleChoose} />;
}
