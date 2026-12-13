/**
 * Purpose: Presentational Q&A cards, live streaming Markdown pending card, failed retry/restore card, and quick-ask empty state for RightSidebarBtwTab.
 * Context: Consumed by RightSidebarBtwTab.tsx; uses MarkdownContent with streaming={true} and Wave 1/2 design tokens.
 * Exports/Usage: Export BTW_QUICK_ASK_CHIPS, BtwEmptyNotice, BtwQuestionCard, BtwPendingCard, BtwFailedCard, and BtwQuickChip.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../chat/MarkdownContent.tsx.
 */
import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  CornerDownLeft,
  Loader2,
  MessageCircleQuestion,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { Badge, showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { toScopeKey, type SideQuestionResult } from '../../types/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';

export interface BtwQuickChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export const BTW_QUICK_ASK_CHIPS: readonly BtwQuickChip[] = [
  { id: 'summary', label: '总结当前进展', prompt: '请简要总结当前对话的核心进展与已达成结论。' },
  { id: 'todos', label: '梳理未完成待办与风险', prompt: '请梳理目前尚未完成的待办事项、阻塞点或潜在风险。' },
  { id: 'changes', label: '解释刚才的关键改动', prompt: '请解释最近几轮讨论或改动中最关键的技术变化与原因。' },
];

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

function BtwQuestionBubble({ question }: { readonly question: string }) {
  const { quote, body } = splitQuestionQuote(question);
  return (
    <div className="mbot-btw-card__question">
      {quote ? <blockquote className="mbot-btw-card__quote">{quote}</blockquote> : null}
      <div className="mbot-btw-card__qtext">{body}</div>
    </div>
  );
}

function copyBtwAnswer(answer: string, onDone: () => void): void {
  if (!answer) return;
  void copyTextToClipboard(answer).then((ok) => {
    if (!ok) return;
    onDone();
    showToast({ kind: 'success', title: '已复制追问回答' });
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
  showToast({ kind: 'success', title: '已填入主输入框' });
}

function BtwCardFooter(props: {
  readonly item: SideQuestionResult;
  readonly copied: boolean;
  readonly busy: boolean;
  readonly onCopy: () => void;
  readonly onFill: () => void;
  readonly onRegenerate: () => void;
  readonly onDelete: () => void;
}) {
  const { item, copied, busy, onCopy, onFill, onRegenerate, onDelete } = props;
  return (
    <div className="mbot-btw-card__footer">
      <div className="mbot-btw-card__meta">
        {item.model ? <Badge tone="outline" size="xs" mono>{item.model}</Badge> : null}
        <span className="mbot-btw-card__duration">{formatBtwDurationMs(item.durationMs)}</span>
      </div>
      <div className="mbot-btw-card__actions">
        <button type="button" className={`mbot-btw-action-btn${copied ? ' mbot-btw-action-btn--done' : ''}`} onClick={onCopy} data-testid={`btw-copy-${item.id}`}>
          {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
        <button type="button" className="mbot-btw-action-btn" onClick={onFill} data-testid={`btw-fill-${item.id}`}>
          <CornerDownLeft size={11} aria-hidden="true" />
          <span>填入主输入框</span>
        </button>
        <button type="button" className="mbot-btw-action-btn" disabled={busy} onClick={onRegenerate} title="重新生成" data-testid={`btw-regen-${item.id}`}>
          <RotateCcw size={11} aria-hidden="true" />
          <span>重新生成</span>
        </button>
        <button type="button" className="mbot-btw-action-btn mbot-btw-action-btn--danger" onClick={onDelete} aria-label="删除此追问" title="删除" data-testid={`btw-delete-${item.id}`}>
          <Trash2 size={11} aria-hidden="true" />
        </button>
      </div>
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
  const handleCopy = () => {
    copyBtwAnswer(props.item.answer, () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };
  return (
    <article className="mbot-btw-card" data-testid={`btw-card-${props.item.id}`}>
      <BtwQuestionBubble question={props.item.question} />
      <div className="mbot-btw-card__answer"><MarkdownContent content={props.item.answer} /></div>
      <BtwCardFooter
        item={props.item}
        copied={copied}
        busy={props.busy}
        onCopy={handleCopy}
        onFill={() => fillAnswerIntoMainComposer(props.conversationId, props.item.answer)}
        onRegenerate={props.onRegenerate}
        onDelete={props.onDelete}
      />
    </article>
  );
}

export function BtwEmptyNotice({ onSelectChip }: { readonly onSelectChip: (prompt: string) => void }) {
  return (
    <div className="mbot-btw-empty" data-testid="btw-empty-notice">
      <div className="mbot-btw-empty__icon" aria-hidden="true">
        <MessageCircleQuestion size={18} />
      </div>
      <div className="mbot-btw-empty__title">随时顺便问一句</div>
      <div className="mbot-btw-empty__desc">只读零工具侧边追问，不进入主对话历史，也不中断伙伴运行。</div>
      <div className="mbot-btw-chips" data-testid="btw-quick-chips">
        {BTW_QUICK_ASK_CHIPS.map((chip) => (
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
    const id = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => window.clearInterval(id);
  }, [startedAtMs]);
  const elapsed = startedAtMs === null ? 0 : Math.max(0, (nowMs - startedAtMs) / 1000);
  return `${elapsed.toFixed(1)}s`;
}

export function BtwPendingCard(props: {
  readonly question: string;
  readonly streamingAnswer: string;
  readonly streamingModel: string | null;
  readonly startedAtMs: number | null;
}) {
  const elapsed = useElapsedSeconds(props.startedAtMs);
  const phaseLabel = props.streamingAnswer.length > 0 ? '生成中' : '思考中';
  return (
    <div className="mbot-btw-pending" data-testid="btw-pending-card">
      <BtwQuestionBubble question={props.question} />
      <div className="mbot-btw-pending__status">
        <span className="mbot-btw-pending__status-left">
          <Loader2 size={13} className="mbot-btw-pending__spin" aria-hidden="true" />
          <span data-testid="btw-pending-phase">{`${phaseLabel} · ${elapsed}`}</span>
        </span>
        {props.streamingModel ? <Badge tone="outline" size="xs" mono>{props.streamingModel}</Badge> : null}
      </div>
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
  return (
    <article className="mbot-btw-failed" role="alert" data-testid="btw-failed-card">
      <div className="mbot-btw-failed__head">
        <span className="mbot-btw-failed__badge">
          <AlertCircle size={13} aria-hidden="true" />
          <span>追问未完成</span>
        </span>
        <button type="button" className="mbot-btw-error__close" aria-label="关闭失败卡片" onClick={props.onDismiss}>
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <BtwQuestionBubble question={props.question} />
      <div className="mbot-btw-failed__reason" data-testid="btw-failed-reason">{props.error}</div>
      <div className="mbot-btw-failed__actions">
        <button type="button" className="mbot-btw-action-btn mbot-btw-action-btn--primary" onClick={props.onRetry} data-testid="btw-retry-btn">
          <RotateCcw size={11} aria-hidden="true" />
          <span>重试</span>
        </button>
        <button type="button" className="mbot-btw-action-btn" onClick={props.onRestore} data-testid="btw-restore-btn">
          <CornerDownLeft size={11} aria-hidden="true" />
          <span>回填编辑</span>
        </button>
      </div>
    </article>
  );
}
