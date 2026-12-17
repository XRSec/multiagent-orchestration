/**
 * Purpose: Slide-over SessionProcessDrawer displaying current-turn process and full original CLI session records.
 * Context: Opened from SettledExecutionSummary "看过程 ↗" or MessageActionBar across all chats; fetches /api/messages/:id/trajectory and /api/sessions/trajectory.
 * Exports/Usage: Export SessionProcessDrawer and SessionProcessDrawerProps from './SessionProcessDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./InterleavedTurnSegments.tsx, ./SettledExecutionSummary.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Terminal } from 'lucide-react';
import { Badge, Drawer } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  extractHistoricalTrajectory,
  extractTrajectorySegments,
  normalizeHistoricalToolCall,
  type ChatMessageRecord,
  type HistoricalToolCall,
  type HistoricalTrajectoryData,
  type MessageTrajectoryMeta,
  type MessageTrajectoryRef,
  type NormalizedToolCall,
  type SessionTrajectoryResponse,
  type SessionTrajectoryTurn,
  type TurnTrajectorySegment,
} from '../../types/index.ts';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { extractTrajectoryRef } from './SettledExecutionSummary.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { CollapsedStepGroup, SubagentCluster } from './TrajectoryTree.tsx';
import {
  buildTrajectoryGroups,
  formatDurationMs,
  hasTrajectoryContent,
  parseMessageTrajectoryMeta,
  resolveTrajectoryDurationMs,
} from './trajectoryModel.ts';
import './chat.css';
import './processDrawer.css';

export interface SessionProcessDrawerProps {
  open: boolean;
  message: ChatMessageRecord | null;
  partnerName: string;
  onClose: () => void;
}

type DrawerTabId = 'turn' | 'session';

interface RawTurnWithNested extends SessionTrajectoryTurn {
  content?: string;
  createdAt?: string;
  trajectory?: MessageTrajectoryMeta | HistoricalTrajectoryData;
}

function formatHarnessLabel(harness?: string): string | null {
  const norm = (harness ?? '').trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'claude-code' || norm === 'claude') return 'Claude Code';
  if (norm === 'agy' || norm === 'antigravity' || norm === 'antigravity-cli') return 'Antigravity';
  return harness?.trim() ?? null;
}

function normalizeFetchedTrajectory(
  raw: SessionTrajectoryResponse['trajectory'],
): HistoricalTrajectoryData | MessageTrajectoryMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw.toolCalls) && (raw.toolCalls.length > 0 || (raw.thinking ?? '').trim().length > 0)) {
    return raw;
  }
  return parseMessageTrajectoryMeta({ trajectory: raw });
}

function indexCallsById(calls: readonly NormalizedToolCall[] | undefined): Record<string, NormalizedToolCall> {
  if (!calls || calls.length === 0) return {};
  const map: Record<string, NormalizedToolCall> = {};
  for (const call of calls) map[call.toolCallId] = call;
  return map;
}

function resolveTurnDuration(turn: RawTurnWithNested, nested?: MessageTrajectoryMeta | HistoricalTrajectoryData): number | undefined {
  if (turn.durationMs !== undefined) return turn.durationMs;
  if (nested?.durationMs !== undefined) return nested.durationMs;
  return nested ? resolveTrajectoryDurationMs(nested) : undefined;
}

function normalizeTurnCalls(rawCalls: readonly unknown[]): HistoricalToolCall[] {
  return rawCalls
    .map((item, idx) => normalizeHistoricalToolCall(item, idx))
    .filter((item): item is HistoricalToolCall => item !== null);
}

function pickAssistantTurnText(turn: RawTurnWithNested): string | undefined {
  if (turn.assistantText !== undefined) return turn.assistantText;
  return typeof turn.content === 'string' ? turn.content : undefined;
}

function attachTurnMetadata(
  out: HistoricalTrajectoryData,
  startedAt: string | undefined,
  completedAt: string | undefined,
  durationMs: number | undefined,
  model: string | null | undefined,
): HistoricalTrajectoryData {
  if (startedAt) out.startedAt = startedAt;
  if (completedAt) out.completedAt = completedAt;
  if (durationMs !== undefined) out.durationMs = durationMs;
  if (model) out.model = model;
  return out;
}

function buildNormalizedTurnTrajectory(
  turn: RawTurnWithNested,
  nested?: MessageTrajectoryMeta | HistoricalTrajectoryData,
  durationMs?: number,
): HistoricalTrajectoryData {
  const toolCalls = normalizeTurnCalls(turn.toolCalls ?? nested?.toolCalls ?? []);
  const startedAt = turn.startedAt ?? nested?.startedAt ?? turn.createdAt;
  const completedAt = turn.completedAt ?? nested?.completedAt;
  const out: HistoricalTrajectoryData = { thinking: turn.thinking ?? nested?.thinking ?? '', toolCalls };
  return attachTurnMetadata(out, startedAt, completedAt, durationMs, nested?.model);
}

function normalizeSessionTurn(rawTurn: SessionTrajectoryTurn) {
  const turn = rawTurn as RawTurnWithNested;
  const nested = turn.trajectory;
  const durationMs = resolveTurnDuration(turn, nested);
  return {
    turnId: turn.turnId,
    userText: turn.userText,
    assistantText: pickAssistantTurnText(turn),
    durationMs,
    trajectory: buildNormalizedTurnTrajectory(turn, nested, durationMs),
  };
}

async function fetchTurnOrSessionFallback(
  messageId: string,
  ref: MessageTrajectoryRef | null,
): Promise<SessionTrajectoryResponse> {
  try {
    const res = await daemonStore.fetchMessageTrajectory(messageId);
    if (res.available || !ref) return res;
    return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
  } catch (err) {
    if (!ref) throw err;
    return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
  }
}

function useTurnProcessFetch(open: boolean, message: ChatMessageRecord | null, ref: MessageTrajectoryRef | null) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrajectoryResponse | null>(null);

  useEffect(() => {
    if (!open || !message) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    void fetchTurnOrSessionFallback(message.id, ref)
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : i18n.t('chat:processDrawer.loadTurnFailed')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, message, ref]);

  return { loading, error, data };
}

function isReusableSessionResponse(turnData: SessionTrajectoryResponse | null): boolean {
  return Boolean(turnData && (turnData as { source?: string }).source === 'raw_session');
}

function shouldFetchFullSession(open: boolean, activeTab: DrawerTabId, ref: MessageTrajectoryRef | null, data: SessionTrajectoryResponse | null): boolean {
  return Boolean(open && activeTab === 'session' && ref && data === null);
}

function useFullSessionFetch(
  open: boolean,
  activeTab: DrawerTabId,
  ref: MessageTrajectoryRef | null,
  turnData: SessionTrajectoryResponse | null,
) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrajectoryResponse | null>(null);
  const refKey = ref ? `${ref.harness}:${ref.externalSessionId}` : '';

  useEffect(() => { setData(null); setError(null); }, [refKey]);

  useEffect(() => {
    if (!shouldFetchFullSession(open, activeTab, ref, data) || !ref) return;
    if (isReusableSessionResponse(turnData)) { setData(turnData); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId)
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : i18n.t('chat:processDrawer.loadSessionFailed')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, activeTab, ref, data, turnData]);

  return { loading, error, data };
}

function ProcessMetaBar({
  harness, externalSessionId, model, durationMs,
}: {
  harness?: string; externalSessionId?: string; model?: string | null; durationMs?: number;
}) {
  const harnessLabel = formatHarnessLabel(harness);
  if (!harnessLabel && !externalSessionId && !model && !durationMs) return null;
  return (
    <div className="mbot-process-drawer__meta" data-testid="process-drawer-meta">
      {harnessLabel ? <Badge tone="info" size="xs">{harnessLabel}</Badge> : null}
      {externalSessionId ? <Badge tone="neutral" size="xs" mono>{externalSessionId}</Badge> : null}
      {model ? <Badge tone="outline" size="xs" mono>{model}</Badge> : null}
      {durationMs !== undefined && durationMs > 0 ? <Badge tone="neutral" size="xs">{formatDurationMs(durationMs)}</Badge> : null}
    </div>
  );
}

function ProcessDrawerTabs({ activeTab, onSelect }: { activeTab: DrawerTabId; onSelect: (tab: DrawerTabId) => void }) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-process-drawer__tabs" role="tablist" aria-label={t('processDrawer.tabsAria')}>
      <button
        type="button" role="tab" aria-selected={activeTab === 'turn'} data-testid="process-drawer-tab-turn"
        className={`mbot-process-drawer__tab${activeTab === 'turn' ? ' mbot-process-drawer__tab--active' : ''}`}
        onClick={() => onSelect('turn')}
      >{t('processDrawer.tabTurn')}</button>
      <button
        type="button" role="tab" aria-selected={activeTab === 'session'} data-testid="process-drawer-tab-session"
        className={`mbot-process-drawer__tab${activeTab === 'session' ? ' mbot-process-drawer__tab--active' : ''}`}
        onClick={() => onSelect('session')}
      >{t('processDrawer.tabSession')}</button>
    </div>
  );
}

function TrajectoryStepsBody({
  trajectory, partnerName,
}: {
  trajectory: HistoricalTrajectoryData | MessageTrajectoryMeta; partnerName: string;
}) {
  const groups = useMemo(() => buildTrajectoryGroups(trajectory.toolCalls), [trajectory.toolCalls]);
  const durationMs = resolveTrajectoryDurationMs(trajectory);
  return (
    <div className="mbot-trajectory">
      <ThinkingFold
        thinkingBuffer={trajectory.thinking ?? ''} isStreamingThinking={false}
        startedAt={trajectory.startedAt} updatedAt={trajectory.completedAt}
        durationMs={durationMs} model={trajectory.model ?? undefined}
      />
      {groups.map((group) =>
        group.kind === 'steps' ? (
          <CollapsedStepGroup key={group.id} group={group} partnerName={partnerName} />
        ) : (
          <SubagentCluster
            key={group.id} group={group} startedAt={trajectory.startedAt}
            updatedAt={trajectory.completedAt} durationMs={durationMs} partnerName={partnerName}
          />
        ),
      )}
    </div>
  );
}

function SessionTurnsBody({ turns, partnerName }: { turns: readonly SessionTrajectoryTurn[]; partnerName: string }) {
  return (
    <div className="mbot-process-drawer__turns" data-testid="process-drawer-session-turns">
      {turns.map((rawTurn, idx) => {
        const norm = normalizeSessionTurn(rawTurn);
        const replyText = norm.assistantText?.trim();
        const showReply = Boolean(replyText && replyText !== 'NO_REPLY');
        return (
          <section key={norm.turnId ?? `turn-${idx}`} className="mbot-process-drawer__turn">
            <div className="mbot-process-drawer__turn-head">
              <span>Turn {idx + 1}</span>
              {norm.durationMs ? <span>{formatDurationMs(norm.durationMs)}</span> : null}
            </div>
            {norm.userText ? <div className="mbot-process-drawer__prompt">{norm.userText}</div> : null}
            {hasTrajectoryContent(norm.trajectory) ? <TrajectoryStepsBody trajectory={norm.trajectory} partnerName={partnerName} /> : null}
            {showReply ? <div className="mbot-process-drawer__reply">{norm.assistantText}</div> : null}
          </section>
        );
      })}
    </div>
  );
}

function DrawerErrorAndNotice({
  error, unavailable, reason, hasFallback,
}: {
  error: string | null; unavailable: boolean; reason?: string; hasFallback: boolean;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      {error ? (
        <div className="mbot-process-drawer__notice mbot-process-drawer__notice--error" role="alert">
          <AlertCircle size={14} aria-hidden="true" /><span>{error}</span>
        </div>
      ) : null}
      {unavailable && !error ? (
        <div className="mbot-process-drawer__notice" role="status">
          <Terminal size={14} aria-hidden="true" />
          <span>{reason || t('processDrawer.unavailableFallback')}{hasFallback ? t('processDrawer.cachedFallbackSuffix') : ''}</span>
        </div>
      ) : null}
    </>
  );
}

function CurrentTurnContent(props: {
  message: ChatMessageRecord | null;
  partnerName: string;
  segments: readonly TurnTrajectorySegment[];
  resolvedTraj: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  toolCallsById: Record<string, NormalizedToolCall>;
  emptyVisible: boolean;
}) {
  const { t } = useTranslation('chat');
  const { message, partnerName, segments, resolvedTraj, toolCallsById, emptyVisible } = props;
  if (segments.length > 0) {
    return (
      <InterleavedTurnSegments
        segments={segments} toolCallsById={toolCallsById} isRunning={false} partnerName={partnerName}
        conversationId={message?.conversationId} threadId={message?.threadId ?? null} messageId={message?.id}
      />
    );
  }
  if (resolvedTraj && hasTrajectoryContent(resolvedTraj)) {
    return <TrajectoryStepsBody trajectory={resolvedTraj} partnerName={partnerName} />;
  }
  return emptyVisible ? <div className="mbot-process-drawer__status">{t('processDrawer.emptyTurn')}</div> : null;
}

function CurrentTurnTabBody(props: {
  message: ChatMessageRecord | null;
  partnerName: string;
  segments: readonly TurnTrajectorySegment[];
  resolvedTraj: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
  reason?: string;
}) {
  const { t } = useTranslation('chat');
  const { message, partnerName, segments, resolvedTraj, loading, error, unavailable, reason } = props;
  const toolCallsById = useMemo(() => indexCallsById(resolvedTraj?.toolCalls), [resolvedTraj]);
  const hasAny = segments.length > 0 || Boolean(resolvedTraj && hasTrajectoryContent(resolvedTraj));
  const emptyVisible = !loading && !error && !unavailable && !hasAny;

  return (
    <>
      {loading ? <div className="mbot-process-drawer__status">{t('processDrawer.loadingTurn')}</div> : null}
      <DrawerErrorAndNotice error={error} unavailable={unavailable} reason={reason} hasFallback={hasAny} />
      <CurrentTurnContent
        message={message} partnerName={partnerName} segments={segments}
        resolvedTraj={resolvedTraj} toolCallsById={toolCallsById} emptyVisible={emptyVisible}
      />
    </>
  );
}

function FullSessionTabBody({
  partnerName, loading, error, data,
}: {
  partnerName: string; loading: boolean; error: string | null; data: SessionTrajectoryResponse | null;
}) {
  const { t } = useTranslation('chat');
  const turns = data?.turns ?? [];
  const unavailable = data !== null && !data.available;
  return (
    <>
      {loading ? <div className="mbot-process-drawer__status">{t('processDrawer.loadingSession')}</div> : null}
      <DrawerErrorAndNotice error={error} unavailable={unavailable} reason={data?.reason} hasFallback={turns.length > 0} />
      {turns.length > 0 ? <SessionTurnsBody turns={turns} partnerName={partnerName} /> : null}
      {!loading && !error && !unavailable && turns.length === 0 ? (
        <div className="mbot-process-drawer__status">{t('processDrawer.emptySession')}</div>
      ) : null}
    </>
  );
}

function useProcessDrawerViewModel(
  open: boolean,
  message: ChatMessageRecord | null,
  ref: MessageTrajectoryRef | null,
  activeTab: DrawerTabId,
) {
  const turnFetch = useTurnProcessFetch(open, message, ref);
  const sessionFetch = useFullSessionFetch(open, activeTab, ref, turnFetch.data);
  const inlineTraj = useMemo(() => (message ? extractHistoricalTrajectory(message) : null), [message]);
  const fetchedTraj = useMemo(() => normalizeFetchedTrajectory(turnFetch.data?.trajectory), [turnFetch.data?.trajectory]);
  const resolvedTraj = fetchedTraj ?? inlineTraj;
  const segments = useMemo(() => (message ? extractTrajectorySegments(message.meta?.trajectory) : []), [message]);
  const unavailable = Boolean(turnFetch.data && !turnFetch.data.available);
  return { turnFetch, sessionFetch, resolvedTraj, segments, unavailable };
}

function ProcessDrawerBody(props: {
  open: boolean; message: ChatMessageRecord | null; partnerName: string;
  ref: MessageTrajectoryRef | null; activeTab: DrawerTabId; onSelectTab: (tab: DrawerTabId) => void;
}) {
  const { open, message, partnerName, ref, activeTab, onSelectTab } = props;
  const vm = useProcessDrawerViewModel(open, message, ref, activeTab);
  const durationMs = vm.resolvedTraj ? resolveTrajectoryDurationMs(vm.resolvedTraj) : undefined;

  return (
    <div className="mbot-process-drawer" data-testid="session-process-drawer">
      <ProcessMetaBar
        harness={vm.turnFetch.data?.harness ?? ref?.harness}
        externalSessionId={vm.turnFetch.data?.externalSessionId ?? ref?.externalSessionId}
        model={vm.resolvedTraj?.model}
        durationMs={durationMs}
      />
      {ref ? <ProcessDrawerTabs activeTab={activeTab} onSelect={onSelectTab} /> : null}
      {activeTab === 'session' && ref ? (
        <FullSessionTabBody partnerName={partnerName} loading={vm.sessionFetch.loading} error={vm.sessionFetch.error} data={vm.sessionFetch.data} />
      ) : (
        <CurrentTurnTabBody
          message={message} partnerName={partnerName} segments={vm.segments} resolvedTraj={vm.resolvedTraj}
          loading={vm.turnFetch.loading} error={vm.turnFetch.error}
          unavailable={vm.unavailable} reason={vm.turnFetch.data?.reason}
        />
      )}
    </div>
  );
}

export function SessionProcessDrawer({ open, message, partnerName, onClose }: SessionProcessDrawerProps) {
  const { t } = useTranslation('chat');
  const ref = useMemo(() => extractTrajectoryRef(message?.meta), [message]);
  const [activeTab, setActiveTab] = useState<DrawerTabId>('turn');
  useEffect(() => {
    if (open) setActiveTab('turn');
  }, [open, message?.id]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t('processDrawer.title', { partner: partnerName })}
      subtitle={ref?.externalSessionId ? t('processDrawer.subtitleSession', { sessionId: ref.externalSessionId }) : t('processDrawer.subtitleDefault')}
      width={620}
    >
      <ProcessDrawerBody open={open} message={message} partnerName={partnerName} ref={ref} activeTab={activeTab} onSelectTab={setActiveTab} />
    </Drawer>
  );
}
