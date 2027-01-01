/**
 * Purpose: Presentational Q&A cards, attachments, live tool step chips, streaming pending card, failed card, and ephemeral promote actions for RightSidebarBtwTab.
 * Context: Consumed by RightSidebarBtwTab.tsx; uses MarkdownContent with streaming={true} and T182 meta.ephemeral=true promotion.
 * Exports/Usage: Export getBtwQuickAskChips, BtwEmptyNotice, BtwQuestionCard, BtwPendingCard, BtwFailedCard, buildBtwPromoteToEphemeralPayload, promoteBtwToEphemeralChat, and helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../chat/MarkdownContent.tsx.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import {
  AlertCircle,
  Check,
  Copy,
  CornerDownLeft,
  Image as ImageIcon,
  Loader2,
  MessageCircleQuestion,
  MessageSquarePlus,
  RotateCcw,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { Badge, showToast } from '../../components/ui/index.ts';
import type { DaemonState } from '../../store/daemonState.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { CreateAndSendInput } from '../../store/daemonStorePhase4.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  toScopeKey,
  type CreateConversationMemberInput,
  type ImageAttachment,
  type SideQuestionAttachmentMeta,
  type SideQuestionResult,
  type SideQuestionToolStep,
} from '../../types/index.ts';
import { isSelectablePartner } from '../partners/partnerVisibility.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';

export interface BtwQuickChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export function getBtwQuickAskChips(): readonly BtwQuickChip[] {
  return [
    { id: 'summary', label: i18n.t('workspace:btw.chipSummaryLabel'), prompt: i18n.t('workspace:btw.chipSummaryPrompt') },
    { id: 'todos', label: i18n.t('workspace:btw.chipTodosLabel'), prompt: i18n.t('workspace:btw.chipTodosPrompt') },
    { id: 'changes', label: i18n.t('workspace:btw.chipChangesLabel'), prompt: i18n.t('workspace:btw.chipChangesPrompt') },
  ];
}

export function formatBtwDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0ms';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function splitQuestionQuote(raw: string): { readonly quote: string | null; readonly body: string } {
  const lines = raw.split(/\r?\n/);
  const quoteLines: string[] = [];
  let idx = 0;
  while (idx < lines.length && lines[idx]!.startsWith('>')) {
    quoteLines.push(lines[idx]!.replace(/^>\s?/, ''));
    idx += 1;
  }
  if (quoteLines.length === 0) return { quote: null, body: raw };
  const body = lines.slice(idx).join('\n').trim();
  return { quote: quoteLines.join('\n').trim(), body: body || raw };
}

function derivePromoteTitle(question: string): string {
  const { body } = splitQuestionQuote(question);
  const firstLine = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  if (!firstLine) return i18n.t('workspace:btw.promoteTitleFallback');
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
}

function buildEphemeralPromoteMeta(sourceMeta?: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = { ephemeral: true };
  const rawDirs = sourceMeta?.extraDirs;
  if (Array.isArray(rawDirs)) {
    const extraDirs = rawDirs.map((d) => (typeof d === 'string' ? d.trim() : '')).filter(Boolean);
    if (extraDirs.length > 0) meta.extraDirs = extraDirs;
  }
  if (typeof sourceMeta?.projectDir === 'string' && sourceMeta.projectDir.trim()) {
    meta.projectDir = sourceMeta.projectDir.trim();
  }
  return meta;
}
export function buildBtwPromoteToEphemeralPayload(
  conversationId: string,
  item: SideQuestionResult,
  state: DaemonState,
): CreateAndSendInput {
  const sourceConv = state.conversations.find((c) => c.id === conversationId);
  const cwd = sourceConv?.cwd?.trim() || state.settings.defaultCwd?.trim() || '.';
  const leadMember = sourceConv?.members.find((m) => m.role === 'lead') ?? sourceConv?.members[0];
  const fallbackPartner = state.partners.find(isSelectablePartner);
  const member: CreateConversationMemberInput = leadMember
    ? { partnerId: leadMember.partnerId, harness: leadMember.harness, role: 'lead' }
    : {
        partnerId: fallbackPartner?.partnerId ?? 'default',
        harness: fallbackPartner?.defaultHarness ?? state.settings.defaultHarness ?? 'agy',
        role: 'lead',
      };
  const liveAttachments = (item.attachments ?? []).filter(
    (att): att is ImageAttachment => typeof att.dataBase64 === 'string' && att.dataBase64.length > 0,
  );
  const content = i18n.t('workspace:btw.promotePromptContent', { question: item.question.trim(), answer: item.answer.trim() });
  return {
    kind: 'dm',
    title: derivePromoteTitle(item.question),
    cwd,
    members: [member],
    content,
    defaultHarness: member.harness,
    harness: member.harness,
    meta: buildEphemeralPromoteMeta(sourceConv?.meta),
    ...(liveAttachments.length > 0 ? { attachments: liveAttachments } : {}),
  };
}

export async function promoteBtwToEphemeralChat(
  conversationId: string,
  item: SideQuestionResult,
): Promise<boolean> {
  try {
    const payload = buildBtwPromoteToEphemeralPayload(conversationId, item, daemonStore.getState());
    await daemonStore.createAndSend(payload);
    showToast({ kind: 'success', title: i18n.t('workspace:btw.promotedToast') });
    return true;
  } catch (err) {
    showToast({
      kind: 'error',
      title: i18n.t('workspace:btw.promoteFailedToast'),
      detail: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function BtwQuestionBubble({ question }: { readonly question: string }) {
  const { quote, body } = splitQuestionQuote(question);
  return (
    <div className="mbot-btw-card__question">
      {quote ? <blockquote className="mbot-btw-card__quote">{quote}</blockquote> : null}
      <div className="mbot-btw-card__qtext">{body}</div>
    </div>
  );
}

function BtwAttachmentList({ attachments }: { readonly attachments?: readonly SideQuestionAttachmentMeta[] }) {
  const { t } = useTranslation('workspace');
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className="mbot-btw-card__attachments" data-testid="btw-card-attachments">
      {attachments.map((att) =>
        att.dataBase64 ? (
          <div key={att.id} className="mbot-btw-att-thumb" title={att.name ?? t('btw.attachmentAlt')}>
            <img src={`data:${att.mimeType};base64,${att.dataBase64}`} alt={att.name ?? t('btw.attachmentAlt')} />
          </div>
        ) : (
          <span key={att.id} className="mbot-btw-att-chip" data-testid="btw-att-chip" title={att.name ?? att.mimeType}>
            <ImageIcon size={11} aria-hidden="true" />
            <span>{att.name || att.mimeType.replace('image/', '').toUpperCase()}</span>
          </span>
        ),
      )}
    </div>
  );
}

function stepToneClass(status: string): string {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'pending') return 'mbot-btw-tool-chip--running';
  if (s === 'failed' || s === 'error') return 'mbot-btw-tool-chip--error';
  return 'mbot-btw-tool-chip--done';
}

function StepStatusIcon({ status }: { readonly status: string }) {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'pending') return <Loader2 size={10} className="mbot-btw-pending__spin" aria-hidden="true" />;
  if (s === 'failed' || s === 'error') return <AlertCircle size={10} aria-hidden="true" />;
  return <Wrench size={10} aria-hidden="true" />;
}

function BtwToolStepChips({ steps }: { readonly steps?: readonly SideQuestionToolStep[] }) {
  if (!steps || steps.length === 0) return null;
  return (
    <div className="mbot-btw-tool-steps" data-testid="btw-tool-steps">
      {steps.map((step, idx) => (
        <span
          key={`${step.toolName}-${idx}`}
          className={`mbot-btw-tool-chip ${stepToneClass(step.status)}`}
          title={step.summary ? `${step.toolName}: ${step.summary}` : step.toolName}
          data-testid="btw-tool-step-chip"
        >
          <StepStatusIcon status={step.status} />
          <span className="mbot-btw-tool-chip__name">{step.toolName}</span>
          {step.summary ? <span className="mbot-btw-tool-chip__summary">{step.summary}</span> : null}
        </span>
      ))}
    </div>
  );
}

function copyBtwAnswer(answer: string, onDone: () => void): void {
  if (!answer) return;
  void copyTextToClipboard(answer).then((ok) => {
    if (!ok) return;
    onDone();
    showToast({ kind: 'success', title: i18n.t('workspace:btw.copiedToast') });
  });
}

function fillAnswerIntoMainComposer(conversationId: string, answer: string): void {
  const trimmed = answer.trim();
  if (!trimmed) return;
  const st = daemonStore.getState();
  const scopeKey = toScopeKey(conversationId, st.activeThreadId);
  const existingDraft = st.draftsByScope[scopeKey] ?? '';
  const nextDraft = existingDraft.trim().length > 0 ? `${existingDraft.trimEnd()}\n\n${trimmed}` : trimmed;
  daemonStore.setDraft(conversationId, st.activeThreadId, nextDraft);
  showToast({ kind: 'success', title: i18n.t('workspace:btw.filledComposerToast') });
}

function BtwCardActions(props: {
  readonly itemId: string;
  readonly copied: boolean;
  readonly promoting: boolean;
  readonly busy: boolean;
  readonly onCopy: () => void;
  readonly onFill: () => void;
  readonly onPromote: () => void;
  readonly onRegenerate: () => void;
  readonly onDelete: () => void;
}) {
  const { t } = useTranslation(['workspace', 'common']);
  const { itemId, copied, promoting, busy, onCopy, onFill, onPromote, onRegenerate, onDelete } = props;
  return (
    <div className="mbot-btw-card__actions">
      <button type="button" className={`mbot-btw-action-btn${copied ? ' mbot-btw-action-btn--done' : ''}`} onClick={onCopy} data-testid={`btw-copy-${itemId}`}>
        {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
        <span>{copied ? t('common:copied') : t('common:copy')}</span>
      </button>
      <button type="button" className="mbot-btw-action-btn" onClick={onFill} data-testid={`btw-fill-${itemId}`}>
        <CornerDownLeft size={11} aria-hidden="true" />
        <span>{t('workspace:btw.fillComposer')}</span>
      </button>
      <button
        type="button" className="mbot-btw-action-btn" disabled={promoting} onClick={onPromote}
        title={t('workspace:btw.promoteTooltip')} aria-label={t('workspace:btw.promoteBtn')} data-testid="btw-promote-ephemeral-btn"
      >
        <MessageSquarePlus size={11} aria-hidden="true" />
        <span>{promoting ? t('workspace:btw.promotingBtn') : t('workspace:btw.promoteBtn')}</span>
      </button>
      <button type="button" className="mbot-btw-action-btn" disabled={busy} onClick={onRegenerate} title={t('workspace:btw.regenerate')} data-testid={`btw-regen-${itemId}`}>
        <RotateCcw size={11} aria-hidden="true" />
        <span>{t('workspace:btw.regenerate')}</span>
      </button>
      <button type="button" className="mbot-btw-action-btn mbot-btw-action-btn--danger" onClick={onDelete} aria-label={t('workspace:btw.deleteAria')} title={t('common:delete')} data-testid={`btw-delete-${itemId}`}>
        <Trash2 size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function BtwCardFooter(props: {
  readonly item: SideQuestionResult;
  readonly copied: boolean;
  readonly promoting: boolean;
  readonly busy: boolean;
  readonly onCopy: () => void;
  readonly onFill: () => void;
  readonly onPromote: () => void;
  readonly onRegenerate: () => void;
  readonly onDelete: () => void;
}) {
  const { t } = useTranslation('workspace');
  const { item, copied, promoting, busy, onCopy, onFill, onPromote, onRegenerate, onDelete } = props;
  return (
    <div className="mbot-btw-card__footer">
      <div className="mbot-btw-card__meta">
        {item.model ? <Badge tone="outline" size="xs" mono>{item.model}</Badge> : null}
        {item.readOnlyToolsEnabled ? <Badge tone="info" size="xs">{t('btw.readOnlyToolsBadge')}</Badge> : null}
        <span className="mbot-btw-card__duration">{formatBtwDurationMs(item.durationMs)}</span>
      </div>
      <BtwCardActions
        itemId={item.id} copied={copied} promoting={promoting} busy={busy}
        onCopy={onCopy} onFill={onFill} onPromote={onPromote} onRegenerate={onRegenerate} onDelete={onDelete}
      />
    </div>
  );
}

export function BtwQuestionCard(props: {
  readonly item: SideQuestionResult;
  readonly conversationId: string;
  readonly busy: boolean;
  readonly onRegenerate: () => void;
  readonly onDelete: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const handleCopy = () => {
    copyBtwAnswer(props.item.answer, () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };
  const handlePromote = () => {
    if (promoting) return;
    setPromoting(true);
    void promoteBtwToEphemeralChat(props.conversationId, props.item).finally(() => setPromoting(false));
  };
  return (
    <article className="mbot-btw-card" data-testid={`btw-card-${props.item.id}`}>
      <BtwQuestionBubble question={props.item.question} />
      <BtwAttachmentList attachments={props.item.attachments} />
      <BtwToolStepChips steps={props.item.toolSteps} />
      <div className="mbot-btw-card__answer"><MarkdownContent content={props.item.answer} /></div>
      <BtwCardFooter
        item={props.item}
        copied={copied}
        promoting={promoting}
        busy={props.busy}
        onCopy={handleCopy}
        onFill={() => fillAnswerIntoMainComposer(props.conversationId, props.item.answer)}
        onPromote={handlePromote}
        onRegenerate={props.onRegenerate}
        onDelete={props.onDelete}
      />
    </article>
  );
}

export function BtwEmptyNotice({ onSelectChip }: { readonly onSelectChip: (prompt: string) => void }) {
  const { t } = useTranslation('workspace');
  const chips = getBtwQuickAskChips();
  return (
    <div className="mbot-btw-empty" data-testid="btw-empty-notice">
      <div className="mbot-btw-empty__icon" aria-hidden="true">
        <MessageCircleQuestion size={18} />
      </div>
      <div className="mbot-btw-empty__title">{t('btw.emptyTitle')}</div>
      <div className="mbot-btw-empty__desc">{t('btw.emptyDesc')}</div>
      <div className="mbot-btw-chips" data-testid="btw-quick-chips">
        {chips.map((chip) => (
          <button
            key={chip.id}
            type="button"
            className="mbot-btw-chip"
            data-testid={`btw-quick-chip-${chip.id}`}
            onClick={() => onSelectChip(chip.prompt)}
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>{chip.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function useElapsedSeconds(startedAtMs: number | null): string {
  const [nowMs, setNowMs] = useState(() => (startedAtMs ?? Date.now()));
  useEffect(() => {
    if (startedAtMs === null) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [startedAtMs]);
  const elapsed = startedAtMs === null ? 0 : Math.max(0, (nowMs - startedAtMs) / 1000);
  return `${elapsed.toFixed(1)}s`;
}

export function BtwPendingCard(props: {
  readonly question: string;
  readonly attachments?: readonly SideQuestionAttachmentMeta[];
  readonly toolSteps?: readonly SideQuestionToolStep[];
  readonly readOnlyToolsEnabled?: boolean;
  readonly streamingAnswer: string;
  readonly streamingModel: string | null;
  readonly startedAtMs: number | null;
}) {
  const { t } = useTranslation('workspace');
  const elapsed = useElapsedSeconds(props.startedAtMs);
  const phaseLabel = props.streamingAnswer.length > 0 ? t('btw.phaseGenerating') : t('btw.phaseThinking');
  return (
    <div className="mbot-btw-pending" data-testid="btw-pending-card">
      <BtwQuestionBubble question={props.question} />
      <BtwAttachmentList attachments={props.attachments} />
      <div className="mbot-btw-pending__status">
        <span className="mbot-btw-pending__status-left">
          <Loader2 size={13} className="mbot-btw-pending__spin" aria-hidden="true" />
          <span data-testid="btw-pending-phase">{`${phaseLabel} · ${elapsed}`}</span>
          {props.readOnlyToolsEnabled ? <Badge tone="info" size="xs">{t('btw.readOnlyToolsBadge')}</Badge> : null}
        </span>
        {props.streamingModel ? <Badge tone="outline" size="xs" mono>{props.streamingModel}</Badge> : null}
      </div>
      <BtwToolStepChips steps={props.toolSteps} />
      {props.streamingAnswer.length > 0 ? (
        <div className="mbot-btw-card__answer mbot-btw-pending__stream" data-testid="btw-streaming-answer">
          <MarkdownContent content={props.streamingAnswer} streaming={true} />
        </div>
      ) : null}
    </div>
  );
}

export function BtwFailedCard(props: {
  readonly question: string;
  readonly error: string;
  readonly onRetry: () => void;
  readonly onRestore: () => void;
  readonly onDismiss: () => void;
}) {
  const { t } = useTranslation(['workspace', 'common']);
  return (
    <article className="mbot-btw-failed" role="alert" data-testid="btw-failed-card">
      <div className="mbot-btw-failed__head">
        <span className="mbot-btw-failed__badge">
          <AlertCircle size={13} aria-hidden="true" />
          <span>{t('workspace:btw.failedTitle')}</span>
        </span>
        <button type="button" className="mbot-btw-error__close" aria-label={t('workspace:btw.closeFailedAria')} onClick={props.onDismiss}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <BtwQuestionBubble question={props.question} />
      <div className="mbot-btw-failed__reason" data-testid="btw-failed-reason">{props.error}</div>
      <div className="mbot-btw-failed__actions">
        <button type="button" className="mbot-btw-action-btn mbot-btw-action-btn--primary" onClick={props.onRetry} data-testid="btw-retry-btn">
          <RotateCcw size={11} aria-hidden="true" />
          <span>{t('common:retry')}</span>
        </button>
        <button type="button" className="mbot-btw-action-btn" onClick={props.onRestore} data-testid="btw-restore-btn">
          <CornerDownLeft size={11} aria-hidden="true" />
          <span>{t('workspace:btw.restoreToEdit')}</span>
        </button>
      </div>
    </article>
  );
}
