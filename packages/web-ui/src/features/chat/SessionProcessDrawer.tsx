/**
 * Purpose: Slide-over SessionProcessDrawer displaying on-demand CLI session trajectories for settled partner turns.
 * Context: Opened from 1-line summary "看过程 ↗" in dedicated partner chats; fetches cached /api/messages/:id/trajectory or /api/sessions/trajectory.
 * Exports/Usage: Export SessionProcessDrawer and SessionProcessDrawerProps from './SessionProcessDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./TrajectoryTree.tsx, ./ThinkingFold.tsx.
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Terminal } from 'lucide-react';
import { Badge, Drawer } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import {
  extractHistoricalTrajectory,
  type ChatMessageRecord,
  type HistoricalTrajectoryData,
  type MessageTrajectoryMeta,
  type MessageTrajectoryRef,
  type SessionTrajectoryResponse,
  type SessionTrajectoryTurn,
} from '../../types/index.ts';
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

function extractTrajectoryRef(message: ChatMessageRecord | null): MessageTrajectoryRef | null {
  const raw = message?.meta?.trajectoryRef;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const harness = typeof rec.harness === 'string' ? rec.harness.trim() : '';
  const externalSessionId = typeof rec.externalSessionId === 'string' ? rec.externalSessionId.trim() : '';
  if (!harness || !externalSessionId) return null;
  return {
    harness,
    externalSessionId,
    ...(typeof rec.turnId === 'string' ? { turnId: rec.turnId } : {}),
    ...(typeof rec.epochNo === 'number' ? { epochNo: rec.epochNo } : {}),
    ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
  };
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

function useSessionProcessFetch(open: boolean, message: ChatMessageRecord | null) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrajectoryResponse | null>(null);
  const ref = useMemo(() => extractTrajectoryRef(message), [message]);

  useEffect(() => {
    if (!open || !message) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const load = async (): Promise<SessionTrajectoryResponse> => {
      try {
        const res = await daemonStore.fetchMessageTrajectory(message.id);
        if (res.available || !ref) return res;
        return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
      } catch (err) {
        if (!ref) throw err;
        return await daemonStore.fetchSessionTrajectory(ref.harness, ref.externalSessionId);
      }
    };
    void load()
      .then((res) => { if (!cancelled) setData(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : '加载执行过程失败。'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, message, ref]);

  return { loading, error, data, ref };
}

function ProcessMetaBar({
  harness,
  externalSessionId,
  model,
  durationMs,
}: {
  harness?: string;
  externalSessionId?: string;
  model?: string | null;
  durationMs?: number;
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

function TrajectoryStepsBody({
  trajectory,
  partnerName,
}: {
  trajectory: HistoricalTrajectoryData | MessageTrajectoryMeta;
  partnerName: string;
}) {
  const groups = useMemo(() => buildTrajectoryGroups(trajectory.toolCalls), [trajectory.toolCalls]);
  const durationMs = resolveTrajectoryDurationMs(trajectory);
  const thinking = trajectory.thinking ?? '';

  return (
    <div className="mbot-trajectory">
      <ThinkingFold
        thinkingBuffer={thinking}
        isStreamingThinking={false}
        startedAt={trajectory.startedAt}
        updatedAt={trajectory.completedAt}
        durationMs={durationMs}
        model={trajectory.model ?? undefined}
      />
      {groups.map((group) =>
        group.kind === 'steps' ? (
          <CollapsedStepGroup key={group.id} group={group} partnerName={partnerName} />
        ) : (
          <SubagentCluster
            key={group.id}
            group={group}
            startedAt={trajectory.startedAt}
            updatedAt={trajectory.completedAt}
            durationMs={durationMs}
            partnerName={partnerName}
          />
        ),
      )}
    </div>
  );
}

function SessionTurnsBody({
  turns,
  partnerName,
}: {
  turns: readonly SessionTrajectoryTurn[];
  partnerName: string;
}) {
  return (
    <div className="mbot-process-drawer__turns">
      {turns.map((turn, idx) => {
        const traj: HistoricalTrajectoryData = {
          thinking: turn.thinking ?? '',
          toolCalls: (turn.toolCalls ?? []) as HistoricalTrajectoryData['toolCalls'],
          ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
          ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
          ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
        };
        return (
          <section key={turn.turnId ?? `turn-${idx}`} className="mbot-process-drawer__turn">
            <div className="mbot-process-drawer__turn-head">
              <span>Turn {idx + 1}</span>
              {turn.durationMs ? <span>{formatDurationMs(turn.durationMs)}</span> : null}
            </div>
            {turn.userText ? <div className="mbot-process-drawer__prompt">{turn.userText}</div> : null}
            {hasTrajectoryContent(traj) ? <TrajectoryStepsBody trajectory={traj} partnerName={partnerName} /> : null}
            {turn.assistantText ? <div className="mbot-process-drawer__reply">{turn.assistantText}</div> : null}
          </section>
        );
      })}
    </div>
  );
}

export function SessionProcessDrawer({ open, message, partnerName, onClose }: SessionProcessDrawerProps) {
  const { loading, error, data, ref } = useSessionProcessFetch(open, message);
  const inlineTraj = useMemo(() => (message ? extractHistoricalTrajectory(message) : null), [message]);
  const fetchedTraj = useMemo(() => normalizeFetchedTrajectory(data?.trajectory), [data?.trajectory]);
  const resolvedTraj = fetchedTraj ?? inlineTraj;
  const turns = data?.turns ?? [];
  const unavailable = data !== null && !data.available;
  const harness = data?.harness ?? ref?.harness;
  const externalSessionId = data?.externalSessionId ?? ref?.externalSessionId;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={`${partnerName} · 执行过程`}
      subtitle={externalSessionId ? `会话 ${externalSessionId}` : '伙伴工具调用与推理轨迹'}
      width={620}
    >
      <div className="mbot-process-drawer" data-testid="session-process-drawer">
        <ProcessMetaBar
          harness={harness}
          externalSessionId={externalSessionId}
          model={resolvedTraj?.model}
          durationMs={resolvedTraj ? resolveTrajectoryDurationMs(resolvedTraj) : undefined}
        />
        {loading ? <div className="mbot-process-drawer__status">正在加载完整执行轨迹...</div> : null}
        {error ? (
          <div className="mbot-process-drawer__notice mbot-process-drawer__notice--error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
        {unavailable && !error ? (
          <div className="mbot-process-drawer__notice" role="status">
            <Terminal size={14} aria-hidden="true" />
            <span>
              {data.reason || '原始 CLI 会话轨迹文件已删除或不可用。'}
              {resolvedTraj ? '（以下显示已缓存的摘要轨迹）' : ''}
            </span>
          </div>
        ) : null}
        {turns.length > 0 ? <SessionTurnsBody turns={turns} partnerName={partnerName} /> : null}
        {turns.length === 0 && resolvedTraj && hasTrajectoryContent(resolvedTraj) ? (
          <TrajectoryStepsBody trajectory={resolvedTraj} partnerName={partnerName} />
        ) : null}
        {!loading && !error && !unavailable && turns.length === 0 && (!resolvedTraj || !hasTrajectoryContent(resolvedTraj)) ? (
          <div className="mbot-process-drawer__status">当前消息暂无可展示的详细工具轨迹。</div>
        ) : null}
      </div>
    </Drawer>
  );
}
