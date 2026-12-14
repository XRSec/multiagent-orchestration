/**
 * Purpose: Chat-aligned route & column inspection view for Broker-managed child harness runs (Claude Code / AGY) with live trace, telemetry, steer, and abort.
 * Context: Rendered inside SubagentColumnPane when SubagentPaneEntry.managedRunId is present; reads reactive state from daemonStore.
 * Exports/Usage: Export ManagedHarnessColumnView and ManagedHarnessColumnViewProps from './ManagedHarnessColumnView.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SubagentConversationPrimitives.tsx.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, Link2, Send, ShieldCheck, Square, X } from 'lucide-react';
import { Badge, Button, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import type {
  HarnessId,
  ManagedHarnessModelSource,
  ManagedHarnessRunRecord,
  ManagedHarnessRunStatus,
  SubagentPaneEntry,
} from '../../types/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { ThinkingFold } from '../chat/ThinkingFold.tsx';
import { StepCallRow, getPartnerAvatarStyle, getPartnerInitials } from '../chat/TrajectoryTree.tsx';
import { describeStepCall, formatDurationMs } from '../chat/trajectoryModel.ts';
import {
  SubagentPartnerMetaRow,
  SubagentPromptMessage,
  SubagentStepsCollapsible,
} from './SubagentConversationPrimitives.tsx';
import { SubagentStatusBar } from './SubagentStatusBar.tsx';

export interface ManagedHarnessColumnViewProps {
  entry: SubagentPaneEntry;
  routeMode?: boolean;
  onClose: () => void;
}

const BROKER_TOOLTIP = '独立运行于 SessionRunnerBroker，关闭 MBot 后仍继续执行';

function formatHarnessName(harness: HarnessId): string {
  return harness === 'claude-code' ? 'Claude Code' : 'AGY';
}

function formatModelSourceLabel(source: ManagedHarnessModelSource): string {
  if (source === 'explicit') return '显式指定';
  if (source === 'partner-passive') return '伙伴默认';
  if (source === 'workbench-default') return '工作台默认';
  if (source === 'provider-slot') return '槽位默认';
  return 'Harness 默认';
}

function managedStatusTone(status: ManagedHarnessRunStatus): BadgeTone {
  if (status === 'running') return 'thinking';
  if (status === 'completed') return 'ok';
  if (status === 'aborted') return 'warn';
  return 'danger';
}

function managedStatusText(status: ManagedHarnessRunStatus): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'aborted') return '已终止';
  return '失败';
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}k`;
  return String(tokens);
}

function useManagedLiveElapsedMs(run: ManagedHarnessRunRecord | undefined): number | undefined {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const isRunning = run?.status === 'running';
  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  if (!run) return undefined;
  if (run.durationMs !== null && Number.isFinite(run.durationMs) && run.durationMs >= 0) return run.durationMs;
  const startMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startMs)) return undefined;
  const endMs = isRunning ? nowMs : Date.parse(run.completedAt ?? run.updatedAt);
  return Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;
}

function copyManagedSubagentLink(entry: SubagentPaneEntry): void {
  const link = buildMbotChatProtocolUrl({
    conversationId: entry.conversationId,
    threadId: entry.threadId,
    managedRunId: entry.managedRunId,
    subagentToolCallId: entry.rootToolCallId,
    kind: entry.kind ?? 'managed',
  });
  void copyTextToClipboard(link).then((ok) => {
    if (ok) showToast({ kind: 'success', title: '已复制 mbot:// 链接' });
  });
}

function ManagedPaneHeader({
  entry,
  run,
  onClose,
}: {
  entry: SubagentPaneEntry;
  run: ManagedHarnessRunRecord | undefined;
  onClose: () => void;
}) {
  const harness = run?.harness ?? entry.harness;
  const resolvedModel = run?.resolvedModel ?? entry.modelLabel;
  const status = run?.status ?? 'running';
  const roleLabel = run?.role || entry.roleLabel;
  return (
    <header className="mbot-subagent-pane__header">
      <div className="mbot-subagent-pane__title-wrap">
        <Badge tone="accent" size="xs" title={BROKER_TOOLTIP}><ShieldCheck size={10} aria-hidden="true" /><span>Broker 托管</span></Badge>
        {harness ? <Badge tone="info" size="xs">{formatHarnessName(harness)}</Badge> : null}
        <span className="mbot-subagent-pane__role" title={run?.title || roleLabel}>{roleLabel}</span>
        {resolvedModel ? <Badge tone="outline" size="xs" mono>{resolvedModel}</Badge> : null}
        <Badge tone={managedStatusTone(status)} size="xs">{managedStatusText(status)}</Badge>
      </div>
      <div className="mbot-subagent-pane__header-actions">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label="复制子会话链接"
          title="复制子会话链接"
          data-testid="subagent-col-copy-link"
          onClick={() => copyManagedSubagentLink(entry)}
        >
          <Link2 size={14} />
        </Button>
        <Button variant="ghost" size="sm" iconOnly aria-label="关闭托管子 Harness 分栏" onClick={onClose}><X size={15} /></Button>
      </div>
    </header>
  );
}

function ManagedToolCallsFold({
  toolCalls,
  conversationId,
}: {
  toolCalls: ManagedHarnessRunRecord['toolCalls'];
  conversationId: string;
}) {
  if (toolCalls.length === 0) return null;
  const hasActive = toolCalls.some((c) => c.status === 'running' || c.status === 'pending');
  const hasFailure = toolCalls.some((c) => c.status === 'failed');

  return (
    <SubagentStepsCollapsible totalSteps={toolCalls.length} hasActive={hasActive} hasFailure={hasFailure}>
      <div className="mbot-subagent-pane__tools">
        {toolCalls.map((call) => (
          <StepCallRow key={call.toolCallId} detail={describeStepCall(call)} tickets={[]} conversationId={conversationId} />
        ))}
      </div>
    </SubagentStepsCollapsible>
  );
}

function ManagedRunErrorAlert({ errorMessage }: { errorMessage?: string | null }) {
  if (!errorMessage) return null;
  return (
    <div className="mbot-managed-pane__error" role="alert" data-testid="managed-harness-error">
      <AlertCircle size={14} aria-hidden="true" /><span>{errorMessage}</span>
    </div>
  );
}

function ManagedRunBody({
  run,
  conversationId,
  elapsedMs,
}: {
  run: ManagedHarnessRunRecord;
  conversationId: string;
  elapsedMs: number | undefined;
}) {
  const output = run.finalOutput || run.textBuffer;
  const isStreamingThinking = run.status === 'running' && !output && run.toolCalls.length === 0;
  const roleLabel = run.role || formatHarnessName(run.harness);
  const elapsedText = elapsedMs !== undefined ? formatDurationMs(elapsedMs) : null;
  const tokenText = run.contextTokens > 0 ? `${formatTokensCompact(run.contextTokens)} tok` : null;

  return (
    <div className="mbot-subagent-pane__scroll">
      <div className="mbot-subagent-chat-col">
        <SubagentPromptMessage prompt={run.prompt} />
        <article className="mbot-msg-row mbot-msg-row--partner">
          <div className="mbot-avatar" style={getPartnerAvatarStyle(roleLabel)} aria-hidden="true">{getPartnerInitials(roleLabel)}</div>
          <div className="mbot-msg-body">
            <SubagentPartnerMetaRow
              roleLabel={roleLabel} status={run.status} statusLabel={managedStatusText(run.status)}
              metaItems={['Broker 托管', run.resolvedModel, formatModelSourceLabel(run.modelSource), elapsedText, tokenText]}
            />
            <div className="mbot-trajectory">
              <ThinkingFold
                thinkingBuffer={run.thinkingBuffer} isStreamingThinking={isStreamingThinking}
                startedAt={run.startedAt} updatedAt={run.completedAt ?? run.updatedAt}
                durationMs={run.durationMs ?? undefined} model={run.resolvedModel}
              />
              <ManagedToolCallsFold toolCalls={run.toolCalls} conversationId={conversationId} />
            </div>
            {output ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={output} /></div> : null}
            <ManagedRunErrorAlert errorMessage={run.errorMessage} />
          </div>
        </article>
      </div>
    </div>
  );
}

function resolveSteerFeedback(outcome: 'injected' | 'fallback_queued' | 'not_running', reason?: string): string {
  if (outcome === 'injected') return '已实时注入当前运行';
  if (outcome === 'fallback_queued') return '已加入续轮队列';
  return reason || '当前运行已结束';
}

function useManagedSteerActions(run: ManagedHarnessRunRecord) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const isRunning = run.status === 'running';

  useEffect(() => {
    setFeedback(null);
  }, [run.runId]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setFeedback(null);
    const req = isRunning
      ? daemonStore.steerManagedHarness(run.runId, trimmed).then((res) => {
          setText('');
          setFeedback(resolveSteerFeedback(res.outcome, res.reason));
        })
      : daemonStore.continueManagedHarness(run.runId, trimmed).then((res) => {
          setText('');
          setFeedback(res.outcome === 'steered' ? '已实时注入当前运行' : '已继续该子会话');
        });
    void req
      .catch((err) => setFeedback(err instanceof Error ? err.message : '追问发送失败'))
      .finally(() => setSending(false));
  };

  const handleAbort = (): void => {
    if (aborting) return;
    setAborting(true);
    void daemonStore.abortManagedHarness(run.runId).finally(() => setAborting(false));
  };

  return { text, setText, sending, aborting, feedback, handleSubmit, handleAbort };
}

function resolveManagedControlsCopy(isRunning: boolean, sending: boolean): {
  placeholder: string;
  ariaLabel: string;
  submitLabel: string;
  submitTestId: string;
} {
  if (isRunning) {
    return {
      placeholder: '追问 / Steer 运行中的子 Harness…',
      ariaLabel: '追问运行中的子 Harness',
      submitLabel: sending ? '发送中' : '追问',
      submitTestId: 'managed-harness-steer-submit',
    };
  }
  return {
    placeholder: '继续在该子会话中追问…',
    ariaLabel: '继续在该子会话中追问',
    submitLabel: sending ? '发送中' : '继续对话',
    submitTestId: 'managed-harness-continue-btn',
  };
}

function ManagedSteerControls({ run }: { run: ManagedHarnessRunRecord }) {
  const ctl = useManagedSteerActions(run);
  const isRunning = run.status === 'running';
  const hasActiveTools = run.toolCalls.some((c) => c.status === 'running' || c.status === 'pending');
  if (!isRunning && !hasActiveTools && !run.externalSessionId) return null;
  const copy = resolveManagedControlsCopy(isRunning, ctl.sending);

  return (
    <div className="mbot-managed-pane__controls" data-testid="managed-harness-controls">
      <form className="mbot-managed-pane__steer-form" onSubmit={ctl.handleSubmit}>
        <input
          type="text"
          className="mbot-managed-pane__steer-input"
          value={ctl.text}
          onChange={(e) => ctl.setText(e.target.value)}
          placeholder={copy.placeholder}
          aria-label={copy.ariaLabel}
          disabled={ctl.sending}
          data-testid="managed-harness-steer-input"
        />
        <Button type="submit" variant="primary" size="sm" disabled={!ctl.text.trim() || ctl.sending} data-testid={copy.submitTestId}>
          <Send size={12} aria-hidden="true" />
          <span>{copy.submitLabel}</span>
        </Button>
        {isRunning || hasActiveTools ? (
          <Button type="button" variant="danger" size="sm" disabled={ctl.aborting} onClick={ctl.handleAbort} data-testid="managed-harness-abort-btn">
            <Square size={11} aria-hidden="true" />
            <span>{ctl.aborting ? '停止中' : '停止'}</span>
          </Button>
        ) : null}
      </form>
      {ctl.feedback ? <div className="mbot-managed-pane__feedback">{ctl.feedback}</div> : null}
    </div>
  );
}

export function ManagedHarnessColumnView({ entry, routeMode = false, onClose }: ManagedHarnessColumnViewProps) {
  const runId = entry.managedRunId;
  const run = useDaemonStore((state) =>
    (state.managedHarnessesByConv[entry.conversationId] ?? []).find((r) => r.runId === runId),
  );
  const elapsedMs = useManagedLiveElapsedMs(run);

  useEffect(() => {
    if (!run && entry.conversationId) {
      void daemonStore.loadManagedHarnesses(entry.conversationId).catch(() => undefined);
    }
  }, [run, entry.conversationId]);

  return (
    <>
      {!routeMode ? <ManagedPaneHeader entry={entry} run={run} onClose={onClose} /> : null}
      {run ? (
        <ManagedRunBody run={run} conversationId={entry.conversationId} elapsedMs={elapsedMs} />
      ) : (
        <div className="mbot-subagent-pane__scroll">
          <div className="mbot-subagent-pane__empty">未找到托管子 Harness 记录（{runId}）</div>
        </div>
      )}
      {run ? <ManagedSteerControls run={run} /> : null}
      <SubagentStatusBar
        harnessLabel={run ? formatHarnessName(run.harness) : (entry.harness ? formatHarnessName(entry.harness) : 'Managed')}
        modelLabel={run?.resolvedModel || entry.modelLabel || 'default'}
        status={run?.status === 'aborted' ? 'failed' : (run?.status ?? 'running')}
        isLive={run?.status === 'running'}
        durationMs={elapsedMs}
        parentLabel="主对话"
        onReturnParent={onClose}
      />
    </>
  );
}
