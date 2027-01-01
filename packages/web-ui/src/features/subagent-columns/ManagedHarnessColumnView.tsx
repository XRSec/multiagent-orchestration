/**
 * Purpose: Chat-aligned route & column inspection view for Broker-managed child harness runs (Claude Code / AGY) with live trace, telemetry, steer, and abort.
 * Context: Rendered inside SubagentColumnPane when SubagentPaneEntry.managedRunId is present; reads reactive state from daemonStore.
 * Exports/Usage: Export ManagedHarnessColumnView and ManagedHarnessColumnViewProps from './ManagedHarnessColumnView.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SubagentConversationPrimitives.tsx.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Link2, Lock, ShieldCheck, X } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import type {
  EffortLevel,
  HarnessId,
  ImageAttachment,
  ManagedHarnessModelSource,
  ManagedHarnessRunRecord,
  ManagedHarnessRunStatus,
  SubagentPaneEntry,
} from '../../types/index.ts';
import { ChatComposerShell } from '../composer/ChatComposerShell.tsx';
import { useImageAttachments } from '../composer/useImageAttachments.ts';
import { UnifiedModelSelector } from '../model-selector/index.ts';
import { InterleavedTurnSegments } from '../chat/InterleavedTurnSegments.tsx';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { partitionSettledSegments } from '../chat/SettledExecutionSummary.tsx';
import { ThinkingFold } from '../chat/ThinkingFold.tsx';
import { PhaseStepsFoldList } from '../chat/trajectoryFold.tsx';
import { getPartnerAvatarStyle, getPartnerInitials } from '../chat/TrajectoryTree.tsx';
import { describeStepCall, formatDurationMs } from '../chat/trajectoryModel.ts';
import { hasActiveTrailingThinkingSegment } from '../chat/turnSegmentCoalescer.ts';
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

function formatHarnessName(harness: HarnessId): string {
  return harness === 'claude-code' ? 'Claude Code' : 'AGY';
}

function formatModelSourceLabel(source: ManagedHarnessModelSource): string {
  if (source === 'explicit') return i18n.t('workspace:subagent.modelSourceExplicit');
  if (source === 'partner-passive') return i18n.t('workspace:subagent.modelSourcePartner');
  if (source === 'workbench-default') return i18n.t('workspace:subagent.modelSourceWorkbench');
  if (source === 'provider-slot') return i18n.t('workspace:subagent.modelSourceSlot');
  return i18n.t('workspace:subagent.modelSourceHarness');
}

function managedStatusTone(status: ManagedHarnessRunStatus): BadgeTone {
  if (status === 'running') return 'thinking';
  if (status === 'completed') return 'ok';
  if (status === 'aborted') return 'warn';
  return 'danger';
}

function managedStatusText(status: ManagedHarnessRunStatus): string {
  if (status === 'running') return i18n.t('workspace:subagent.statusRunning');
  if (status === 'completed') return i18n.t('workspace:subagent.statusCompleted');
  if (status === 'aborted') return i18n.t('workspace:subagent.statusAborted');
  return i18n.t('workspace:subagent.statusFailed');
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
    if (ok) showToast({ kind: 'success', title: i18n.t('workspace:subagent.copiedLinkToast') });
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
  const { t } = useTranslation('workspace');
  const harness = run?.harness ?? entry.harness;
  const resolvedModel = run?.resolvedModel ?? entry.modelLabel;
  const status = run?.status ?? 'running';
  const roleLabel = run?.role || entry.roleLabel;
  return (
    <header className="mbot-subagent-pane__header">
      <div className="mbot-subagent-pane__title-wrap">
        <Badge tone="accent" size="xs" title={t('subagent.brokerTooltip')}><ShieldCheck size={10} aria-hidden="true" /><span>{t('subagent.brokerManagedBadge')}</span></Badge>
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
          aria-label={t('subagent.copyLinkAria')}
          title={t('subagent.copyLinkAria')}
          data-testid="subagent-col-copy-link"
          onClick={() => copyManagedSubagentLink(entry)}
        >
          <Link2 size={14} />
        </Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('subagent.closeManagedPane')} onClick={onClose}><X size={15} /></Button>
      </div>
    </header>
  );
}

function indexRunToolCalls(run: ManagedHarnessRunRecord): Record<string, ManagedHarnessRunRecord['toolCalls'][number]> {
  const byId: Record<string, ManagedHarnessRunRecord['toolCalls'][number]> = {};
  for (const call of run.toolCalls) byId[call.toolCallId] = call;
  return byId;
}

function ManagedUnsegmentedTrajectory({
  run,
  conversationId,
  isStreamingThinking,
}: {
  run: ManagedHarnessRunRecord;
  conversationId: string;
  isStreamingThinking: boolean;
}) {
  const isRunning = run.status === 'running';
  const hasThinking = run.thinkingBuffer.trim().length > 0;
  const hasFailure = run.status === 'failed' || run.toolCalls.some((c) => c.status === 'failed');
  const thinkingNode = hasThinking ? (
    <ThinkingFold
      thinkingBuffer={run.thinkingBuffer} isStreamingThinking={isStreamingThinking}
      startedAt={run.startedAt} updatedAt={run.completedAt ?? run.updatedAt}
      durationMs={run.durationMs ?? undefined} model={run.resolvedModel}
    />
  ) : null;

  return (
    <SubagentStepsCollapsible
      calls={run.toolCalls} isRunning={isRunning} hasThinking={hasThinking}
      suppressWorkingIndicator={isStreamingThinking && hasThinking}
      durationMs={run.durationMs ?? undefined} startedAt={run.startedAt} hasFailure={hasFailure} thinkingNode={thinkingNode}
    >
      <PhaseStepsFoldList
        details={run.toolCalls.map(describeStepCall)}
        conversationId={conversationId}
        startedAt={run.startedAt}
        listClassName="mbot-subagent-pane__tools"
      />
    </SubagentStepsCollapsible>
  );
}

function ManagedSegmentedTrajectory(props: {
  run: ManagedHarnessRunRecord;
  conversationId: string;
  roleLabel: string;
  output: string;
}) {
  const { run, conversationId, roleLabel, output } = props;
  const segments = run.segments ?? [];
  const toolCallsById = indexRunToolCalls(run);
  const hasThinking = run.thinkingBuffer.trim().length > 0 || segments.some((s) => s.kind === 'thinking' && s.text.trim().length > 0);
  const hasFailure = run.status === 'failed' || run.toolCalls.some((c) => c.status === 'failed');

  if (run.status === 'running') {
    const suppressWorking = hasActiveTrailingThinkingSegment(segments, toolCallsById);
    return (
      <div className="mbot-trajectory">
        <SubagentStepsCollapsible calls={run.toolCalls} isRunning hasThinking={hasThinking} suppressWorkingIndicator={suppressWorking} startedAt={run.startedAt} hasFailure={hasFailure}>
          <InterleavedTurnSegments segments={segments} toolCallsById={toolCallsById} isRunning partnerName={roleLabel} conversationId={conversationId} flatTools />
        </SubagentStepsCollapsible>
      </div>
    );
  }
  const { processSegments, finalProse } = partitionSettledSegments(segments, output);
  const hasProcess = processSegments.length > 0 || run.toolCalls.length > 0 || hasThinking;
  return (
    <>
      {hasProcess ? (
        <div className="mbot-trajectory">
          <SubagentStepsCollapsible calls={run.toolCalls} isRunning={false} hasThinking={hasThinking} durationMs={run.durationMs ?? undefined} hasFailure={hasFailure}>
            <InterleavedTurnSegments segments={processSegments} toolCallsById={toolCallsById} isRunning={false} partnerName={roleLabel} conversationId={conversationId} flatTools />
          </SubagentStepsCollapsible>
        </div>
      ) : null}
      {finalProse.trim() ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={finalProse} /></div> : null}
    </>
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

export function ManagedRunBody({
  run,
  conversationId,
  elapsedMs,
}: {
  run: ManagedHarnessRunRecord;
  conversationId: string;
  elapsedMs: number | undefined;
}) {
  const { t } = useTranslation('workspace');
  const output = run.finalOutput || run.textBuffer;
  const isStreamingThinking = run.status === 'running' && !output && run.toolCalls.length === 0;
  const roleLabel = run.role || formatHarnessName(run.harness);
  const elapsedText = elapsedMs !== undefined ? formatDurationMs(elapsedMs) : null;
  const tokenText = run.contextTokens > 0 ? `${formatTokensCompact(run.contextTokens)} tok` : null;
  const hasSegments = Boolean(run.segments && run.segments.length > 0);

  return (
    <div className="mbot-subagent-pane__scroll">
      <div className="mbot-subagent-chat-col">
        <SubagentPromptMessage prompt={run.prompt} />
        <article className="mbot-msg-row mbot-msg-row--partner">
          <div className="mbot-avatar" style={getPartnerAvatarStyle(roleLabel)} aria-hidden="true">{getPartnerInitials(roleLabel)}</div>
          <div className="mbot-msg-body">
            <SubagentPartnerMetaRow
              roleLabel={roleLabel} status={run.status} statusLabel={managedStatusText(run.status)}
              metaItems={[t('subagent.brokerManagedBadge'), run.resolvedModel, formatModelSourceLabel(run.modelSource), elapsedText, tokenText]}
            />
            {hasSegments ? (
              <ManagedSegmentedTrajectory run={run} conversationId={conversationId} roleLabel={roleLabel} output={output} />
            ) : (
              <>
                <div className="mbot-trajectory">
                  <ManagedUnsegmentedTrajectory run={run} conversationId={conversationId} isStreamingThinking={isStreamingThinking} />
                </div>
                {output ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={output} /></div> : null}
              </>
            )}
            <ManagedRunErrorAlert errorMessage={run.errorMessage} />
          </div>
        </article>
      </div>
    </div>
  );
}

function resolveSteerFeedback(outcome: 'injected' | 'fallback_queued' | 'not_running', reason?: string): string {
  if (outcome === 'injected') return i18n.t('workspace:subagent.steerInjected');
  if (outcome === 'fallback_queued') return i18n.t('workspace:subagent.steerQueued');
  return reason || i18n.t('workspace:subagent.steerNotRunning');
}

function useManagedSteerActions(run: ManagedHarnessRunRecord, clearAttachments: () => void) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [selectedHarness, setSelectedHarness] = useState<HarnessId>(run.harness);
  const [selectedModel, setSelectedModel] = useState<string | null>(run.requestedModel ?? run.resolvedModel ?? null);
  const [selectedEffort, setSelectedEffort] = useState<EffortLevel>(run.effortLevel);
  const isRunning = run.status === 'running';

  useEffect(() => {
    setFeedback(null);
    setSelectedHarness(run.harness);
    setSelectedModel(run.requestedModel ?? run.resolvedModel ?? null);
    setSelectedEffort(run.effortLevel);
  }, [run.runId, run.harness, run.requestedModel, run.resolvedModel, run.effortLevel]);

  const handleSubmit = (attachments: readonly ImageAttachment[]): void => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || sending) return;
    const effectiveText = trimmed || i18n.t('workspace:subagent.imageFallbackPrompt');
    setSending(true);
    setFeedback(null);
    const req = isRunning
      ? daemonStore.steerManagedHarness(run.runId, effectiveText, attachments.length > 0 ? { attachments } : undefined).then((res) => {
          setText(''); clearAttachments(); setFeedback(resolveSteerFeedback(res.outcome, res.reason));
        })
      : daemonStore.continueManagedHarness(run.runId, effectiveText, {
          model: selectedModel, effort: selectedEffort, harness: selectedHarness,
          ...(attachments.length > 0 ? { attachments } : {}),
        }).then((res) => {
          setText(''); clearAttachments();
          setFeedback(res.outcome === 'steered' ? i18n.t('workspace:subagent.steerInjected') : i18n.t('workspace:subagent.continuedSubsession'));
        });
    void req.catch((err) => setFeedback(err instanceof Error ? err.message : i18n.t('workspace:subagent.steerSendFailed'))).finally(() => setSending(false));
  };

  const handleAbort = (): void => {
    if (aborting) return;
    setAborting(true);
    void daemonStore.abortManagedHarness(run.runId).finally(() => setAborting(false));
  };

  return {
    text, setText, sending, aborting, feedback,
    selectedHarness, setSelectedHarness, selectedModel, setSelectedModel, selectedEffort, setSelectedEffort,
    handleSubmit, handleAbort,
  };
}

function resolveManagedControlsCopy(isRunning: boolean, sending: boolean): {
  placeholder: string; ariaLabel: string; submitLabel: string; submitTestId: string;
} {
  if (isRunning) {
    return {
      placeholder: i18n.t('workspace:subagent.steerPlaceholder'), ariaLabel: i18n.t('workspace:subagent.steerAria'),
      submitLabel: sending ? i18n.t('workspace:subagent.sending') : i18n.t('workspace:subagent.steerBtn'), submitTestId: 'managed-harness-steer-submit',
    };
  }
  return {
    placeholder: i18n.t('workspace:subagent.continuePlaceholder'), ariaLabel: i18n.t('workspace:subagent.continueAria'),
    submitLabel: sending ? i18n.t('workspace:subagent.sending') : i18n.t('workspace:subagent.continueBtn'), submitTestId: 'managed-harness-continue-btn',
  };
}

function ManagedModelSlot(props: {
  readonly run: ManagedHarnessRunRecord;
  readonly isRunning: boolean;
  readonly disabled: boolean;
  readonly selectedHarness: HarnessId;
  readonly selectedModel: string | null;
  readonly selectedEffort: EffortLevel;
  readonly onChange: (patch: { engine?: HarnessId; modelId?: string | null; effortLevel?: EffortLevel | null }) => void;
}) {
  const { t } = useTranslation('workspace');
  if (props.isRunning) {
    return (
      <span className="mbot-chat-shell__locked-model" title={t('subagent.modelLockedHint')} data-testid="managed-harness-model-locked">
        <Lock size={10} aria-hidden="true" /><span>{props.run.resolvedModel}</span>
      </span>
    );
  }
  return (
    <div data-testid="managed-harness-model-select">
      <UnifiedModelSelector
        compact allowNull={false} placement="top" align="right"
        engine={props.selectedHarness} engineFilter="all"
        modelId={props.selectedModel} effortLevel={props.selectedEffort}
        disabled={props.disabled} onChange={props.onChange}
      />
    </div>
  );
}

function ManagedSteerControls({ run }: { run: ManagedHarnessRunRecord }) {
  const { t } = useTranslation('workspace');
  const img = useImageAttachments(`managed:${run.runId}`);
  const ctl = useManagedSteerActions(run, img.clearAttachments);
  const isRunning = run.status === 'running';
  const hasActiveTools = run.toolCalls.some((c) => c.status === 'running' || c.status === 'pending');
  if (!isRunning && !hasActiveTools && !run.externalSessionId) return null;
  const copy = resolveManagedControlsCopy(isRunning, ctl.sending);
  const canSubmit = (ctl.text.trim().length > 0 || img.attachments.length > 0) && !ctl.sending;

  return (
    <div className="mbot-managed-pane__controls" data-testid="managed-harness-controls">
      <ChatComposerShell
        editorTestId="managed-harness-steer-input"
        value={ctl.text}
        placeholder={copy.placeholder}
        ariaLabel={copy.ariaLabel}
        disabled={ctl.sending}
        loading={ctl.sending}
        canSubmit={canSubmit}
        enableAttachments
        imageAttachments={img}
        rightToolbarSlot={
          <ManagedModelSlot
            run={run} isRunning={isRunning || hasActiveTools} disabled={ctl.sending}
            selectedHarness={ctl.selectedHarness} selectedModel={ctl.selectedModel} selectedEffort={ctl.selectedEffort}
            onChange={(patch) => {
              if (patch.engine) ctl.setSelectedHarness(patch.engine);
              if (patch.modelId !== undefined) ctl.setSelectedModel(patch.modelId);
              if (patch.effortLevel) ctl.setSelectedEffort(patch.effortLevel);
            }}
          />
        }
        submitLabel={copy.submitLabel}
        submitTestId={copy.submitTestId}
        showStopButton={isRunning || hasActiveTools}
        stopDisabled={ctl.aborting}
        stopLabel={ctl.aborting ? t('subagent.stopping') : t('subagent.stop')}
        stopTestId="managed-harness-abort-btn"
        bottomNoticeSlot={ctl.feedback ? <div className="mbot-managed-pane__feedback">{ctl.feedback}</div> : null}
        onChange={ctl.setText}
        onSubmit={() => ctl.handleSubmit(img.attachments)}
        onStop={ctl.handleAbort}
      />
    </div>
  );
}

function useManagedRunHydration(runId: string | undefined, conversationId: string, run: ManagedHarnessRunRecord | undefined): void {
  const prevStatusRef = useRef<ManagedHarnessRunStatus | undefined>(undefined);
  useEffect(() => {
    if (!runId) return;
    if (!run) {
      void daemonStore.hydrateManagedHarnessRun(runId).catch(() => {
        if (conversationId) void daemonStore.loadManagedHarnesses(conversationId).catch(() => undefined);
      });
      return;
    }
    if (run.detailsOmitted) {
      void daemonStore.hydrateManagedHarnessRun(runId).catch(() => undefined);
    }
  }, [runId, conversationId, run?.detailsOmitted, Boolean(run)]);

  useEffect(() => {
    if (!runId || !run) return;
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = run.status;
    if (prevStatus === 'running' && run.status !== 'running') {
      void daemonStore.hydrateManagedHarnessRun(runId).catch(() => undefined);
      return;
    }
    if (run.status !== 'running') return;
    const timer = window.setTimeout(() => {
      void daemonStore.hydrateManagedHarnessRun(runId).catch(() => undefined);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [runId, run?.status, run?.updatedAt, run?.toolCallCount]);
}

export function ManagedHarnessColumnView({ entry, routeMode = false, onClose }: ManagedHarnessColumnViewProps) {
  const { t } = useTranslation('workspace');
  const runId = entry.managedRunId;
  const run = useDaemonStore((state) =>
    (state.managedHarnessesByConv[entry.conversationId] ?? []).find((r) => r.runId === runId),
  );
  const elapsedMs = useManagedLiveElapsedMs(run);
  useManagedRunHydration(runId, entry.conversationId, run);

  return (
    <>
      {!routeMode ? <ManagedPaneHeader entry={entry} run={run} onClose={onClose} /> : null}
      {run ? (
        <ManagedRunBody run={run} conversationId={entry.conversationId} elapsedMs={elapsedMs} />
      ) : (
        <div className="mbot-subagent-pane__scroll">
          <div className="mbot-subagent-pane__empty">{t('subagent.managedNotFound', { runId })}</div>
        </div>
      )}
      {run ? <ManagedSteerControls run={run} /> : null}
      <SubagentStatusBar
        harnessLabel={run ? formatHarnessName(run.harness) : (entry.harness ? formatHarnessName(entry.harness) : 'Managed')}
        modelLabel={run?.resolvedModel || entry.modelLabel || 'default'}
        status={run?.status === 'aborted' ? 'failed' : (run?.status ?? 'running')}
        isLive={run?.status === 'running'}
        durationMs={elapsedMs}
        parentLabel={t('subagent.parentMain')}
        onReturnParent={onClose}
      />
    </>
  );
}
