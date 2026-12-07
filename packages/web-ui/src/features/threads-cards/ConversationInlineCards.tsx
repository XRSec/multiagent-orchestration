/**
 * Purpose: Scoped inline cards region rendering active/recent TaskHandoffCards, optional PermissionTicketCards, and Handoff launcher.
 * Context: Mounts inside root timeline or ThreadDrawer to isolate delegation and permission approvals per scope.
 * Exports/Usage: Export ConversationInlineCards and ConversationInlineCardsProps from './ConversationInlineCards.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, sibling card modules.
 */
import { useEffect, useState } from 'react';
import { GitCommitHorizontal, ShieldAlert } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { PermissionTicketRecord, TaskHandoffRecord } from '../../types/index.ts';
import { HandoffCreateDialog } from './HandoffCreateDialog.tsx';
import { PermissionTicketCard } from './PermissionTicketCard.tsx';
import { TaskHandoffCard } from './TaskHandoffCard.tsx';
import {
  filterAndSortHandoffs,
  isTerminalHandoffStatus,
  type LocalPermissionResolution,
} from './threadsCardsModel.ts';
import './threadsCards.css';

export interface ConversationInlineCardsProps {
  conversationId: string;
  threadId?: string | null;
  showPermissions?: boolean;
}

const MAX_TERMINAL_VISIBLE = 3;

function InlineCardsToolbar({
  activeCount,
  pendingPermCount,
  onOpenDialog,
}: {
  activeCount: number;
  pendingPermCount: number;
  onOpenDialog: () => void;
}) {
  return (
    <div className="mbot-inline-cards__bar">
      <div className="mbot-inline-cards__meta">
        <GitCommitHorizontal size={14} aria-hidden="true" />
        <span>任务委派</span>
        {activeCount > 0 ? <Badge tone="thinking" size="xs">{activeCount} 进行中</Badge> : null}
        {pendingPermCount > 0 ? (
          <Badge tone="warn" size="xs">
            <ShieldAlert size={11} aria-hidden="true" />
            <span>{pendingPermCount} 待审批</span>
          </Badge>
        ) : null}
      </div>
      <Button size="xs" variant="secondary" onClick={onOpenDialog}>
        <span>发起委派 (Handoff)</span>
      </Button>
    </div>
  );
}

function HandoffCardsList(props: {
  visibleHandoffs: readonly TaskHandoffRecord[];
  totalTerminalCount: number;
  showAllTerminal: boolean;
  compact: boolean;
  onToggleExpand: () => void;
}) {
  if (props.visibleHandoffs.length === 0) return null;
  return (
    <div className="mbot-inline-cards__list">
      {props.visibleHandoffs.map((handoff) => (
        <TaskHandoffCard key={handoff.handoffId} handoff={handoff} compact={props.compact} />
      ))}
      {props.totalTerminalCount > MAX_TERMINAL_VISIBLE ? (
        <div>
          <Button size="xs" variant="ghost" onClick={props.onToggleExpand}>
            <span>{props.showAllTerminal ? '收起已完成委派' : `展开全部 ${props.totalTerminalCount} 条历史委派`}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function buildMergedPermissions(
  permissions: readonly PermissionTicketRecord[] | undefined,
  resolvedHistory: readonly PermissionTicketRecord[],
  normalizedThreadId: string | null,
  showPermissions: boolean,
): { pendingCount: number; merged: PermissionTicketRecord[] } {
  if (!showPermissions) return { pendingCount: 0, merged: [] };
  const pending = (permissions ?? []).filter((t) => (t.threadId ?? null) === normalizedThreadId);
  const pendingIds = new Set(pending.map((t) => t.requestId));
  return {
    pendingCount: pending.length,
    merged: [...pending, ...resolvedHistory.filter((t) => !pendingIds.has(t.requestId))],
  };
}

function useInlinePermissionHistory(conversationId: string, normalizedThreadId: string | null) {
  const [resolvedHistory, setResolvedHistory] = useState<PermissionTicketRecord[]>([]);
  const [showAllTerminal, setShowAllTerminal] = useState(false);

  useEffect(() => {
    setResolvedHistory([]);
    setShowAllTerminal(false);
  }, [conversationId, normalizedThreadId]);

  const recordResolved = (ticket: PermissionTicketRecord, resolution: LocalPermissionResolution): void => {
    const resolved: PermissionTicketRecord = {
      ...ticket,
      status: resolution.status,
      selectedOptionId: resolution.selectedOptionId,
      resolvedAt: new Date().toISOString(),
    };
    setResolvedHistory((prev) => [resolved, ...prev.filter((item) => item.requestId !== ticket.requestId)]);
  };

  return { resolvedHistory, showAllTerminal, setShowAllTerminal, recordResolved };
}

export function ConversationInlineCards({
  conversationId,
  threadId = null,
  showPermissions = false,
}: ConversationInlineCardsProps) {
  const normalizedThreadId = threadId ?? null;
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const permissions = useDaemonStore((s) => s.permissionsByConv[conversationId]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const history = useInlinePermissionHistory(conversationId, normalizedThreadId);

  const scoped = filterAndSortHandoffs(handoffs ?? [], normalizedThreadId);
  const active = scoped.filter((h) => !isTerminalHandoffStatus(h.status));
  const terminal = scoped.filter((h) => isTerminalHandoffStatus(h.status));
  const visible = [...active, ...(history.showAllTerminal ? terminal : terminal.slice(0, MAX_TERMINAL_VISIBLE))];
  const permState = buildMergedPermissions(permissions, history.resolvedHistory, normalizedThreadId, showPermissions);
  if (active.length === 0 && terminal.length === 0 && permState.merged.length === 0) return null;

  return (
    <section className="mbot-inline-cards" aria-label={normalizedThreadId ? '话题委派与审批' : '会话委派与审批'}>
      <InlineCardsToolbar activeCount={active.length} pendingPermCount={permState.pendingCount} onOpenDialog={() => setDialogOpen(true)} />
      {permState.merged.length > 0 ? (
        <div className="mbot-inline-cards__list">
          {permState.merged.map((ticket) => (
            <PermissionTicketCard key={ticket.requestId} ticket={ticket} compact={Boolean(normalizedThreadId)} onResolved={history.recordResolved} />
          ))}
        </div>
      ) : null}
      <HandoffCardsList
        visibleHandoffs={visible}
        totalTerminalCount={terminal.length}
        showAllTerminal={history.showAllTerminal}
        compact={Boolean(normalizedThreadId)}
        onToggleExpand={() => history.setShowAllTerminal((prev) => !prev)}
      />
      <HandoffCreateDialog open={dialogOpen} onClose={() => setDialogOpen(false)} conversationId={conversationId} threadId={normalizedThreadId} />
    </section>
  );
}
