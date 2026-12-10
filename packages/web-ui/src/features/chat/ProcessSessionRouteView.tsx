/**
 * Purpose: Full-page conversation-style process route ("看过程") rendering current-turn interleaved trajectory and full CLI session turns.
 * Context: Mounted inside SubagentColumnPane when entry.kind === 'process'; supports L2 subagent drill-down (depth 2) and process deep-links.
 * Exports/Usage: Export ProcessSessionRouteView and ProcessSessionRouteViewProps from './ProcessSessionRouteView.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../api/subagentSessionClient.ts, ./processRoute.css.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertCircle, ArrowLeft, ArrowRight, Check, Link2, Terminal } from 'lucide-react';
import { cacheHydratedSubagentLineage } from '../../api/subagentSessionClient.ts';
import { Badge, Button, showToast } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractHistoricalTrajectory, extractTrajectorySegments, normalizeHistoricalToolCall, toScopeKey,
  type ChatMessageRecord, type HistoricalToolCall, type HistoricalTrajectoryData, type MessageTrajectoryMeta,
  type MessageTrajectoryRef, type NormalizedToolCall, type RegisteredPartnerRecord, type SessionTrajectoryResponse,
  type SessionTrajectoryTurn, type SubagentChildToolCall, type SubagentPaneEntry, type TurnTrajectorySegment,
} from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildProcessDeepLink } from '../../utils/deepLinks.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { extractTrajectoryRef, partitionSettledSegments } from './SettledExecutionSummary.tsx';
import { resolveSubagentStatusLabel, statusToBadgeTone } from './SubagentNestedTrace.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { CollapsedStepGroup, getPartnerAvatarStyle, getPartnerInitials } from './TrajectoryTree.tsx';
import {
  buildTrajectoryGroups, describeSubagentCall, formatDurationMs, formatTrajectoryUnavailableReason,
  hasTrajectoryContent, parseMessageTrajectoryMeta, resolveTrajectoryDurationMs,
} from './trajectoryModel.ts';
import './chat.css';
import './interleavedSegments.css';
import './subagentAnchor.css';
import './processRoute.css';

export interface ProcessSessionRouteViewProps { readonly entry: SubagentPaneEntry; readonly onClose: () => void; }
type RouteTabId = 'turn' | 'session';
interface RawSessionTurn extends SessionTrajectoryTurn { content?: string; createdAt?: string; trajectory?: MessageTrajectoryMeta | HistoricalTrajectoryData; }
const EMPTY_MESSAGES: ChatMessageRecord[] = [];
function formatHarnessLabel(harness?: string): string | null {
  const norm = (harness ?? '').trim().toLowerCase();
  if (norm === 'claude-code' || norm === 'claude') return 'Claude Code';
  if (norm === 'agy' || norm === 'antigravity' || norm === 'antigravity-cli') return 'Antigravity';
  return norm || null;
}
function findTriggeringUserMessage(messages: readonly ChatMessageRecord[], target: ChatMessageRecord | null): ChatMessageRecord | null {
  if (!target) return null;
  for (let i = messages.findIndex((m) => m.id === target.id) - 1; i >= 0; i -= 1) {
    if (messages[i].senderKind === 'user') return messages[i];
  }
  return null;
}
function normalizeFetchedTrajectory(raw: SessionTrajectoryResponse['trajectory']): HistoricalTrajectoryData | MessageTrajectoryMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw.toolCalls) && (raw.toolCalls.length > 0 || (raw.thinking ?? '').trim().length > 0)) return raw;
  return parseMessageTrajectoryMeta({ trajectory: raw });
}
function pickStr(...vals: Array<string | undefined>): string | undefined {
  for (const v of vals) { if (typeof v === 'string' && v.length > 0) return v; }
  return undefined;
}
function buildNormalizedTurnTraj(turn: RawSessionTurn, nested?: MessageTrajectoryMeta | HistoricalTrajectoryData, durationMs?: number): HistoricalTrajectoryData {
  const toolCalls = (turn.toolCalls ?? nested?.toolCalls ?? []).map((item, idx) => normalizeHistoricalToolCall(item, idx)).filter((item): item is HistoricalToolCall => item !== null);
  const out: HistoricalTrajectoryData = { thinking: pickStr(turn.thinking, nested?.thinking) ?? '', toolCalls };
  const startedAt = pickStr(turn.startedAt, nested?.startedAt, turn.createdAt);
  const completedAt = pickStr(turn.completedAt, nested?.completedAt);
  if (startedAt) out.startedAt = startedAt;
  if (completedAt) out.completedAt = completedAt;
  if (durationMs !== undefined) out.durationMs = durationMs;
  if (nested?.model) out.model = nested.model;
  return out;
}
function normalizeSessionTurn(rawTurn: SessionTrajectoryTurn) {
  const turn = rawTurn as RawSessionTurn;
  const nested = turn.trajectory;
  const durationMs = turn.durationMs ?? nested?.durationMs ?? (nested ? resolveTrajectoryDurationMs(nested) : undefined);
  return { turnId: turn.turnId, userText: turn.userText, assistantText: turn.assistantText ?? (typeof turn.content === 'string' ? turn.content : undefined), durationMs, trajectory: buildNormalizedTurnTraj(turn, nested, durationMs) };
}
function cacheTurnSubagents(entry: SubagentPaneEntry, calls: readonly NormalizedToolCall[] | undefined): void {
  if (!calls || calls.length === 0) return;
  const childCalls: SubagentChildToolCall[] = calls.map((c) => ({
    toolCallId: c.toolCallId, canonicalName: c.canonicalName, kind: c.kind, toolName: c.toolName, arguments: c.arguments, status: c.status,
    ...(c.serverName ? { serverName: c.serverName } : {}), ...(typeof c.output === 'string' ? { output: c.output } : {}), ...(c.subagent ? { subagent: c.subagent } : {}),
  }));
  cacheHydratedSubagentLineage({ ...entry, pathToolCallIds: [] }, { toolCalls: childCalls });
}
async function fetchTurnProcess(messageId: string, ref: MessageTrajectoryRef | null): Promise<SessionTrajectoryResponse> {
  try {
    const res = await daemonStore.fetchMessageTrajectory(messageId);
    if (res.available || !ref) return res;
    return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
  } catch (err) {
    if (!ref) throw err;
    return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
  }
}

function useTurnTrajectoryFetch(messageId: string, needsFetch: boolean, ref: MessageTrajectoryRef | null) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrajectoryResponse | null>(null);
  useEffect(() => {
    setData(null); setError(null);
    if (!messageId || !needsFetch) return;
    let cancelled = false;
    setLoading(true);
    void fetchTurnProcess(messageId, ref)
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : '加载执行过程失败。'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [messageId, needsFetch, ref]);
  return { loading, error, data };
}

function useFullSessionFetch(activeTab: RouteTabId, ref: MessageTrajectoryRef | null, turnData: SessionTrajectoryResponse | null) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrajectoryResponse | null>(null);
  const refKey = ref ? `${ref.harness}:${ref.externalSessionId}` : '';
  useEffect(() => { setData(null); setError(null); }, [refKey]);
  useEffect(() => {
    if (activeTab !== 'session' || !ref || data !== null) return;
    if ((turnData as { source?: string } | null)?.source === 'raw_session') { setData(turnData); return; }
    let cancelled = false;
    setLoading(true); setError(null);
    void daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId)
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : '加载原始会话失败。'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, ref, data, turnData]);
  return { loading, error, data };
}

function openL2Subagent(entry: SubagentPaneEntry, call: NormalizedToolCall, messageId?: string, turnId?: string): void {
  const summary = describeSubagentCall(call);
  daemonStore.openSubagentPane({
    paneId: `${entry.paneId}:${call.toolCallId}`, conversationId: entry.conversationId, threadId: entry.threadId,
    ...(messageId ? { messageId } : {}), ...(turnId ? { turnId } : {}),
    rootToolCallId: call.toolCallId, pathToolCallIds: [call.toolCallId], depth: entry.depth + 1,
    roleLabel: summary.isDefine ? `define · ${summary.roleLabel}` : summary.roleLabel,
    ...(summary.modelLabel ? { modelLabel: summary.modelLabel } : {}),
  });
}
function ProcessSubagentCard({ call, entry, messageId, turnId, fallbackDuration }: {
  call: NormalizedToolCall; entry: SubagentPaneEntry; messageId?: string; turnId?: string; fallbackDuration?: string;
}) {
  const summary = describeSubagentCall(call);
  const dur = summary.durationMs !== undefined ? formatDurationMs(summary.durationMs) : fallbackDuration ?? '';
  return (
    <div className="mbot-subagent-anchor" data-testid="process-subagent-card">
      <button type="button" className="mbot-subagent-anchor__btn" onClick={() => openL2Subagent(entry, call, messageId, turnId)}>
        <div className="mbot-subagent-anchor__head">
          <span className="mbot-subagent-anchor__left">
            <Badge tone={summary.isDefine ? 'neutral' : 'info'} size="xs">{summary.isDefine ? `define · ${summary.roleLabel}` : summary.roleLabel}</Badge>
            {summary.modelLabel ? <Badge tone="outline" size="xs" mono>{summary.modelLabel}</Badge> : null}
            {summary.childToolCount > 0 ? <Badge tone="neutral" size="xs">{summary.childToolCount} 步工具</Badge> : null}
            {dur ? <span className="mbot-step-row__duration">{dur}</span> : null}
          </span>
          <span className="mbot-subagent-anchor__right">
            <Badge tone={statusToBadgeTone(summary.status)} size="xs">{resolveSubagentStatusLabel(summary.status)}</Badge>
            <span className="mbot-subagent-anchor__cta"><span>进入 L{entry.depth + 1}</span><ArrowRight size={11} aria-hidden="true" /></span>
          </span>
        </div>
        {summary.promptPreview ? <div className="mbot-subagent-anchor__preview">{summary.promptPreview}</div> : null}
      </button>
    </div>
  );
}
function ProcessTrajectoryGroups({ calls, entry, partnerName, messageId, turnId, durationMs }: {
  calls: readonly NormalizedToolCall[]; entry: SubagentPaneEntry; partnerName: string; messageId?: string; turnId?: string; durationMs?: number;
}) {
  const groups = useMemo(() => buildTrajectoryGroups(calls), [calls]);
  const durLabel = durationMs !== undefined && durationMs > 0 ? formatDurationMs(durationMs) : '';
  return (
    <div className="mbot-trajectory">
      {groups.map((g) => g.kind === 'steps'
        ? <CollapsedStepGroup key={g.id} group={g} partnerName={partnerName} conversationId={entry.conversationId} />
        : <div key={g.id} className="mbot-process-route__subagent-list">{g.calls.map((c) => <ProcessSubagentCard key={c.toolCallId} call={c} entry={entry} messageId={messageId} turnId={turnId} fallbackDuration={durLabel} />)}</div>)}
    </div>
  );
}
function renderSegmentNode(seg: TurnTrajectorySegment, idx: number, segments: readonly TurnTrajectorySegment[], ctx: {
  toolCallsById: Record<string, NormalizedToolCall>; entry: SubagentPaneEntry; partnerName: string; messageId?: string;
}): ReactNode {
  if (seg.kind === 'thinking') {
    return seg.text.trim() ? <div key={`p-think-${idx}`} className="mbot-trajectory"><ThinkingFold thinkingBuffer={seg.text} isStreamingThinking={false} startedAt={seg.startedAt} updatedAt={seg.updatedAt} /></div> : null;
  }
  if (seg.kind === 'tools') {
    const calls = seg.callIds.map((id) => ctx.toolCallsById[id]).filter((c): c is NormalizedToolCall => Boolean(c));
    return calls.length > 0 ? <ProcessTrajectoryGroups key={`p-tools-${idx}`} calls={calls} entry={ctx.entry} partnerName={ctx.partnerName} messageId={ctx.messageId} /> : null;
  }
  const trimmed = seg.text.trim();
  if (!trimmed || trimmed === 'NO_REPLY') return null;
  const isProgress = segments.slice(idx + 1).some((later) => later.kind === 'tools');
  return <div key={`p-text-${idx}`} className={`mbot-msg-bubble mbot-msg-bubble--partner${isProgress ? ' mbot-msg-bubble--progress' : ''}`}><MarkdownContent content={seg.text} /></div>;
}
function ProcessInterleavedBody({ segments, toolCallsById, entry, partnerName, messageId, finalFallback }: {
  segments: readonly TurnTrajectorySegment[]; toolCallsById: Record<string, NormalizedToolCall>;
  entry: SubagentPaneEntry; partnerName: string; messageId?: string; finalFallback: string;
}) {
  const { finalProse } = partitionSettledSegments(segments, finalFallback);
  const showTrailing = segments.length > 0 && segments[segments.length - 1].kind !== 'text' && Boolean(finalProse.trim()) && finalProse.trim() !== 'NO_REPLY';
  return (
    <div className="mbot-interleaved-segments">
      {segments.map((seg, idx) => renderSegmentNode(seg, idx, segments, { toolCallsById, entry, partnerName, messageId }))}
      {showTrailing ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={finalProse} /></div> : null}
    </div>
  );
}
function ProcessConversationPair({ userText, partnerId, partnerName, metaTag, model, durationMs, body, finalReply }: {
  userText?: string; partnerId: string; partnerName: string; metaTag?: string; model?: string | null; durationMs?: number; body?: ReactNode; finalReply?: string;
}) {
  const replyTrimmed = finalReply?.trim() ?? '';
  const showReply = Boolean(replyTrimmed && replyTrimmed !== 'NO_REPLY');
  return (
    <div className="mbot-process-route__turn-group">
      {userText?.trim() ? (
        <article className="mbot-msg-row mbot-msg-row--user" data-testid="process-user-bubble">
          <div className="mbot-msg-body"><div className="mbot-msg-bubble mbot-msg-bubble--user"><MarkdownContent content={userText} /></div></div>
          <div className="mbot-avatar mbot-avatar--user" aria-hidden="true">你</div>
        </article>
      ) : null}
      <article className="mbot-msg-row mbot-msg-row--partner" data-testid="process-partner-row">
        <div className="mbot-avatar" style={getPartnerAvatarStyle(partnerId)} aria-hidden="true">{getPartnerInitials(partnerName)}</div>
        <div className="mbot-msg-body">
          <div className="mbot-msg-meta">
            <span className="mbot-msg-sender">{partnerName}</span>
            {metaTag ? <Badge tone="neutral" size="xs">{metaTag}</Badge> : null}
            {model ? <Badge tone="outline" size="xs" mono>{model}</Badge> : null}
            {durationMs && durationMs > 0 ? <span className="mbot-msg-time">{formatDurationMs(durationMs)}</span> : null}
          </div>
          {body}
          {showReply ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={finalReply!} /></div> : null}
        </div>
      </article>
    </div>
  );
}

function ProcessNotice({ error, unavailable, reason }: { error: string | null; unavailable: boolean; reason?: string }) {
  if (error) return <div className="mbot-process-route__notice mbot-process-route__notice--error" role="alert"><AlertCircle size={14} aria-hidden="true" /><span>{error}</span></div>;
  if (unavailable) return <div className="mbot-process-route__notice" role="status"><Terminal size={14} aria-hidden="true" /><span>{formatTrajectoryUnavailableReason(reason)}</span></div>;
  return null;
}
function ProcessRouteTabs({ activeTab, hasSessionRef, onSelect }: { activeTab: RouteTabId; hasSessionRef: boolean; onSelect: (tab: RouteTabId) => void }) {
  return (
    <div className="mbot-process-route__tabs" role="tablist" aria-label="过程视图切换">
      <button type="button" role="tab" aria-selected={activeTab === 'turn'} data-testid="process-route-tab-turn" className={`mbot-process-route__tab${activeTab === 'turn' ? ' mbot-process-route__tab--active' : ''}`} onClick={() => onSelect('turn')}>当前轮执行过程</button>
      {hasSessionRef ? <button type="button" role="tab" aria-selected={activeTab === 'session'} data-testid="process-route-tab-session" className={`mbot-process-route__tab${activeTab === 'session' ? ' mbot-process-route__tab--active' : ''}`} onClick={() => onSelect('session')}>原始会话完整对话</button> : null}
    </div>
  );
}
function ProcessRouteHeader({ entry, messageId, activeTab, hasSessionRef, harness, model, durationMs, onSelectTab, onClose }: {
  entry: SubagentPaneEntry; messageId: string; activeTab: RouteTabId; hasSessionRef: boolean;
  harness?: string; model?: string | null; durationMs?: number; onSelectTab: (tab: RouteTabId) => void; onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const harnessLabel = formatHarnessLabel(harness);
  const handleCopy = () => {
    void copyTextToClipboard(buildProcessDeepLink({ conversationId: entry.conversationId, messageId, threadId: entry.threadId })).then((ok) => {
      if (!ok) return;
      setCopied(true);
      showToast({ kind: 'success', title: '已复制执行过程链接' });
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <header className="mbot-process-route__header">
      <div className="mbot-process-route__header-inner">
        <ProcessRouteTabs activeTab={activeTab} hasSessionRef={hasSessionRef} onSelect={onSelectTab} />
        <div className="mbot-process-route__header-right">
          <div className="mbot-process-route__meta">
            {harnessLabel ? <Badge tone="info" size="xs">{harnessLabel}</Badge> : null}
            {model ? <Badge tone="outline" size="xs" mono>{model}</Badge> : null}
            {durationMs && durationMs > 0 ? <Badge tone="neutral" size="xs">{formatDurationMs(durationMs)}</Badge> : null}
          </div>
          <div className="mbot-process-route__actions">
            {messageId ? <Button variant="ghost" size="xs" data-testid="process-route-copy-link" onClick={handleCopy}>{copied ? <Check size={12} aria-hidden="true" /> : <Link2 size={12} aria-hidden="true" />}<span>{copied ? '已复制' : '复制链接'}</span></Button> : null}
            <Button variant="ghost" size="xs" data-testid="process-route-back-btn" onClick={onClose}><ArrowLeft size={12} aria-hidden="true" /><span>返回会话</span></Button>
          </div>
        </div>
      </div>
    </header>
  );
}
function TurnTrajectoryBlock({ traj, entry, partnerName, messageId, turnId, durationMs }: {
  traj: HistoricalTrajectoryData | MessageTrajectoryMeta | null; entry: SubagentPaneEntry; partnerName: string; messageId?: string; turnId?: string; durationMs?: number;
}) {
  if (!traj || !hasTrajectoryContent(traj)) return null;
  return (
    <div className="mbot-trajectory">
      <ThinkingFold thinkingBuffer={traj.thinking ?? ''} isStreamingThinking={false} startedAt={traj.startedAt} updatedAt={traj.completedAt} durationMs={durationMs} model={traj.model ?? undefined} />
      <ProcessTrajectoryGroups calls={traj.toolCalls} entry={entry} partnerName={partnerName} messageId={messageId} turnId={turnId} durationMs={durationMs} />
    </div>
  );
}
function CurrentTurnRouteBody({ entry, message, triggeringUser, partnerName, segments, resolvedTraj, loading, error, unavailable, reason }: {
  entry: SubagentPaneEntry; message: ChatMessageRecord | null; triggeringUser: ChatMessageRecord | null; partnerName: string;
  segments: readonly TurnTrajectorySegment[]; resolvedTraj: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  loading: boolean; error: string | null; unavailable: boolean; reason?: string;
}) {
  const toolCallsById = useMemo(() => Object.fromEntries((resolvedTraj?.toolCalls ?? []).map((c) => [c.toolCallId, c])), [resolvedTraj]);
  const durationMs = resolvedTraj ? resolveTrajectoryDurationMs(resolvedTraj) : undefined;
  const body = segments.length > 0
    ? <ProcessInterleavedBody segments={segments} toolCallsById={toolCallsById} entry={entry} partnerName={partnerName} messageId={message?.id} finalFallback={message?.content ?? ''} />
    : <TurnTrajectoryBlock traj={resolvedTraj} entry={entry} partnerName={partnerName} messageId={message?.id} turnId={message?.turnId} durationMs={durationMs} />;
  return (
    <>
      {loading ? <div className="mbot-process-route__status">正在加载当前轮执行轨迹...</div> : null}
      <ProcessNotice error={error} unavailable={unavailable} reason={reason} />
      <ProcessConversationPair userText={triggeringUser?.content} partnerId={message?.senderId ?? partnerName} partnerName={partnerName} model={resolvedTraj?.model} durationMs={durationMs} body={body} finalReply={segments.length > 0 ? undefined : message?.content} />
    </>
  );
}
function FullSessionRouteBody({ entry, partnerId, partnerName, loading, error, data }: {
  entry: SubagentPaneEntry; partnerId: string; partnerName: string; loading: boolean; error: string | null; data: SessionTrajectoryResponse | null;
}) {
  const turns = data?.turns ?? [];
  const unavailable = data !== null && !data.available;
  return (
    <>
      {loading ? <div className="mbot-process-route__status">正在加载原始会话完整对话...</div> : null}
      <ProcessNotice error={error} unavailable={unavailable} reason={data?.reason} />
      {turns.map((rawTurn, idx) => {
        const norm = normalizeSessionTurn(rawTurn);
        return (
          <div key={norm.turnId ?? `turn-${idx}`} data-testid="process-session-turn">
            <div className="mbot-process-route__turn-divider">Turn {idx + 1}</div>
            <ProcessConversationPair userText={norm.userText} partnerId={partnerId} partnerName={partnerName} metaTag={`Turn ${idx + 1}`} model={norm.trajectory.model} durationMs={norm.durationMs} body={<TurnTrajectoryBlock traj={norm.trajectory} entry={entry} partnerName={partnerName} turnId={norm.turnId} durationMs={norm.durationMs} />} finalReply={norm.assistantText} />
          </div>
        );
      })}
      {!loading && !error && !unavailable && turns.length === 0 ? <div className="mbot-process-route__status">原始会话暂无可展示的轮次记录。</div> : null}
    </>
  );
}

function needsTurnFetch(messageId: string, inlineTraj: HistoricalTrajectoryData | null, segments: readonly TurnTrajectorySegment[]): boolean {
  if (!messageId || segments.length > 0) return false;
  if (!inlineTraj) return true;
  return inlineTraj.toolCalls.length === 0 && !inlineTraj.thinking.trim();
}

function resolvePartnerLabel(message: ChatMessageRecord | null, partners: readonly RegisteredPartnerRecord[], roleLabel: string): string {
  if (message) return getPartnerDisplayName(message.senderId, partners);
  return roleLabel.split(' · ')[0] || '伙伴';
}

function useProcessRouteViewModel(entry: SubagentPaneEntry) {
  const messageId = pickStr(entry.processMessageId, entry.messageId) ?? '';
  const scopeKey = toScopeKey(entry.conversationId, entry.threadId ?? null);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const partners = useDaemonStore((s) => s.partners);
  const message = useMemo(() => messages.find((m) => m.id === messageId) ?? null, [messages, messageId]);
  const triggeringUser = useMemo(() => findTriggeringUserMessage(messages, message), [messages, message]);
  const partnerName = resolvePartnerLabel(message, partners, entry.roleLabel);
  const ref = useMemo(() => extractTrajectoryRef(message?.meta), [message]);
  const [activeTab, setActiveTab] = useState<RouteTabId>('turn');
  useEffect(() => { setActiveTab('turn'); }, [messageId]);
  const inlineTraj = useMemo(() => (message ? extractHistoricalTrajectory(message) : null), [message]);
  const segments = useMemo(() => (message ? extractTrajectorySegments(message.meta?.trajectory) : []), [message]);
  const turnFetch = useTurnTrajectoryFetch(messageId, needsTurnFetch(messageId, inlineTraj, segments), ref);
  const sessionFetch = useFullSessionFetch(activeTab, ref, turnFetch.data);
  const resolvedTraj = useMemo(() => normalizeFetchedTrajectory(turnFetch.data?.trajectory) ?? inlineTraj, [turnFetch.data?.trajectory, inlineTraj]);
  useEffect(() => { cacheTurnSubagents(entry, resolvedTraj?.toolCalls); }, [entry, resolvedTraj]);
  useEffect(() => { for (const t of sessionFetch.data?.turns ?? []) cacheTurnSubagents(entry, normalizeSessionTurn(t).trajectory.toolCalls); }, [entry, sessionFetch.data]);
  return { messageId, message, triggeringUser, partnerName, ref, activeTab, setActiveTab, segments, resolvedTraj, turnFetch, sessionFetch };
}

export function ProcessSessionRouteView({ entry, onClose }: ProcessSessionRouteViewProps) {
  const vm = useProcessRouteViewModel(entry);
  const durationMs = vm.resolvedTraj ? resolveTrajectoryDurationMs(vm.resolvedTraj) : undefined;
  const senderId = vm.message?.senderId ?? vm.partnerName;
  const harness = vm.turnFetch.data?.harness ?? vm.ref?.harness;
  return (
    <div className="mbot-process-route" data-testid="process-session-route-view">
      <ProcessRouteHeader entry={entry} messageId={vm.messageId} activeTab={vm.activeTab} hasSessionRef={vm.ref !== null} harness={harness} model={vm.resolvedTraj?.model} durationMs={durationMs} onSelectTab={vm.setActiveTab} onClose={onClose} />
      <div className="mbot-subagent-pane__scroll">
        <div className="mbot-subagent-chat-col">
          {vm.activeTab === 'session' && vm.ref ? (
            <FullSessionRouteBody entry={entry} partnerId={senderId} partnerName={vm.partnerName} loading={vm.sessionFetch.loading} error={vm.sessionFetch.error} data={vm.sessionFetch.data} />
          ) : (
            <CurrentTurnRouteBody entry={entry} message={vm.message} triggeringUser={vm.triggeringUser} partnerName={vm.partnerName} segments={vm.segments} resolvedTraj={vm.resolvedTraj} loading={vm.turnFetch.loading} error={vm.turnFetch.error} unavailable={Boolean(vm.turnFetch.data && !vm.turnFetch.data.available)} reason={vm.turnFetch.data?.reason} />
          )}
        </div>
      </div>
    </div>
  );
}
