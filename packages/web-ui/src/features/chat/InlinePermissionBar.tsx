/**
 * Purpose: High-contrast in-stream permission approval bar tightly attached to pending tool steps.
 * Context: Calls daemonStore.respondPermission and restores cleanly from pendingPermissions on reload.
 * Exports/Usage: Import InlinePermissionBar and InlinePermissionBarProps from './InlinePermissionBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, and ./trajectory.css.
 */
import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { PermissionOption, PermissionRespondInput, PermissionTicketRecord } from '../../types/index.ts';
import { extractStructuredAskQuestionsFromTool, isAskQuestionTool, type StructuredAskQuestion } from './askQuestionTimeline.ts';
import { InteractiveAskQuestionCard } from './InteractiveAskQuestionCard.tsx';
import './trajectory.css';

export interface InlinePermissionBarProps {
  ticket: PermissionTicketRecord;
  partnerName?: string;
}

function isRejectOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase();
  return hay.includes('deny') || hay.includes('reject') || hay.includes('cancel') || hay.includes('拒绝');
}

function isAllowOption(option: PermissionOption): boolean {
  const hay = `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase();
  return hay.includes('allow') || hay.includes('approve') || hay.includes('once') || hay.includes('允许');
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

function StandardPermissionView({
  ticket, displayName, submittingId, errorMsg, onChoose,
}: {
  ticket: PermissionTicketRecord; displayName: string; submittingId: string | null;
  errorMsg: string | null; onChoose: (optionId?: string, cancelled?: boolean) => void;
}) {
  return (
    <div className="mbot-inline-perm" role="region" aria-label={`权限请求: ${ticket.toolName}`}>
      <div className="mbot-inline-perm__head">
        <div className="mbot-inline-perm__title">
          <ShieldAlert size={14} aria-hidden="true" style={{ color: 'var(--status-warn)' }} />
          <span>{displayName}</span>
          <Badge tone="warn" size="xs" mono>{ticket.toolName}</Badge>
        </div>
        <Badge tone="outline" size="xs">等待审批</Badge>
      </div>
      {ticket.summary ? <div className="mbot-inline-perm__summary">{ticket.summary}</div> : null}
      <PermissionActionButtons options={ticket.options} submittingId={submittingId} onChoose={onChoose} />
      {errorMsg ? <div className="mbot-inline-perm__err">{errorMsg}</div> : null}
    </div>
  );
}

export function InlinePermissionBar({ ticket, partnerName }: InlinePermissionBarProps) {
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
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '权限响应失败');
      setSubmittingId(null);
    }
  };

  if (isQuestionTicket) {
    return (
      <InteractiveAskQuestionCard
        questions={buildQuestionFallback(ticket)}
        mode="permission"
        variant="inline"
        partnerName={displayName}
        submitting={submittingId !== null}
        errorMsg={errorMsg}
        onSubmit={(res) => submitPermission('__allow__', { optionId: 'allow', answers: res.answers, ...(res.customText ? { customText: res.customText } : {}) })}
        onSkip={() => submitPermission('__deny__', { cancelled: true })}
      />
    );
  }

  return (
    <StandardPermissionView
      ticket={ticket}
      displayName={displayName}
      submittingId={submittingId}
      errorMsg={errorMsg}
      onChoose={(optionId, cancelled) => void submitPermission(cancelled ? '__deny__' : (optionId ?? '__allow__'), cancelled ? { cancelled: true } : { optionId })}
    />
  );
}
