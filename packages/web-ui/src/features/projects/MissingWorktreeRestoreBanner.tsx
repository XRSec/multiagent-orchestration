/**
 * Purpose: Non-intrusive top banner detecting missing managed worktree directories and offering 1-click Git worktree restore.
 * Context: Mounted in ChatTimelinePane below WorkflowProgressStrip; probes GET /api/conversations/:id/worktree-status only for worktree conversations.
 * Exports/Usage: Export MissingWorktreeRestoreBanner, buildMissingWorktreeBannerViewModel, MissingWorktreeRestoreBannerProps, MissingWorktreeBannerViewModel.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./projectOwnershipHelpers.ts.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import {
  getConversationWorktreeStatus,
  restoreConversationWorktree,
  type ConversationWorktreeStatusResult,
} from '../../api/projectsClient.ts';
import { Button, showToast } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { isPotentialWorktreeConversation } from './projectOwnershipHelpers.ts';
import { projectStore } from './projectStore.ts';
import './projects.css';

export interface MissingWorktreeRestoreBannerProps {
  readonly conversation: ConversationRecord;
  readonly statusOverride?: ConversationWorktreeStatusResult | null;
}

export interface MissingWorktreeBannerViewModel {
  readonly message: string;
  readonly branch: string | null;
  readonly worktreePath: string;
  readonly canRestore: boolean;
  readonly branchExists: boolean;
}

export function buildMissingWorktreeBannerViewModel(
  status: ConversationWorktreeStatusResult | null,
): MissingWorktreeBannerViewModel | null {
  if (!status || !status.isWorktreeConversation || status.exists) return null;
  const branchLabel = status.branch || '独立分支';
  let message = `该会话的独立 Worktree 目录已被清理，分支 ${branchLabel} 仍完好保留`;
  if (status.reason === 'missing_repo' || !status.projectRootPath) {
    message = '该会话的独立 Worktree 目录及原项目仓库路径不可用，无法自动恢复';
  } else if (!status.branchExists && !status.canRestore) {
    message = `该会话的独立 Worktree 目录已被清理，且分支 ${branchLabel} 已不存在，无法自动恢复`;
  } else if (!status.branchExists && status.canRestore) {
    message = `该会话的独立 Worktree 目录已被清理，将基于默认基准分支重建 (${branchLabel})`;
  }
  return {
    message,
    branch: status.branch,
    worktreePath: status.worktreePath,
    canRestore: status.canRestore,
    branchExists: status.branchExists,
  };
}

function useMissingWorktreeStatus(
  conversation: ConversationRecord,
  baseUrl: string,
  statusOverride?: ConversationWorktreeStatusResult | null,
) {
  const [fetchedStatus, setFetchedStatus] = useState<ConversationWorktreeStatusResult | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoredHidden, setRestoredHidden] = useState(false);
  const potential = isPotentialWorktreeConversation(conversation);

  useEffect(() => {
    setRestoredHidden(false);
    setRestoring(false);
    if (statusOverride !== undefined) return;
    if (!potential) { setFetchedStatus(null); return; }
    let cancelled = false;
    void getConversationWorktreeStatus(conversation.id, { baseUrl })
      .then((res) => { if (!cancelled) setFetchedStatus(res); })
      .catch(() => { if (!cancelled) setFetchedStatus(null); });
    return () => { cancelled = true; };
  }, [conversation.id, conversation.cwd, potential, baseUrl, statusOverride]);

  const effectiveStatus = restoredHidden ? null : (statusOverride !== undefined ? statusOverride : fetchedStatus);
  return { effectiveStatus, restoring, setRestoring, setRestoredHidden, setFetchedStatus };
}

async function performWorktreeRestore(
  conversationId: string,
  baseUrl: string,
  st: ReturnType<typeof useMissingWorktreeStatus>,
): Promise<void> {
  st.setRestoring(true);
  try {
    const restored = await restoreConversationWorktree(conversationId, { baseUrl });
    st.setFetchedStatus(null);
    st.setRestoredHidden(true);
    showToast({ kind: 'success', title: '已恢复 Worktree 目录', detail: restored.branch || restored.worktreePath });
    void projectStore.refreshProjects({ baseUrl });
  } catch (err) {
    showToast({ kind: 'error', title: '恢复 Worktree 目录失败', detail: err instanceof Error ? err.message : String(err) });
  } finally {
    st.setRestoring(false);
  }
}

export function MissingWorktreeRestoreBanner({ conversation, statusOverride }: MissingWorktreeRestoreBannerProps) {
  const baseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const st = useMissingWorktreeStatus(conversation, baseUrl, statusOverride);
  const vm = buildMissingWorktreeBannerViewModel(st.effectiveStatus);
  if (!vm) return null;

  return (
    <div
      className={`mbot-missing-wt-banner${vm.canRestore ? '' : ' mbot-missing-wt-banner--warn'}`}
      role="status" data-testid="missing-worktree-restore-banner"
    >
      <div className="mbot-missing-wt-banner__lead">
        <AlertTriangle size={14} className="mbot-missing-wt-banner__icon" aria-hidden="true" />
        <span className="mbot-missing-wt-banner__text" title={vm.worktreePath}>{vm.message}</span>
      </div>
      <Button
        variant="secondary" size="xs" disabled={st.restoring || !vm.canRestore}
        data-testid="missing-worktree-restore-btn"
        onClick={() => { if (!st.restoring && vm.canRestore) void performWorktreeRestore(conversation.id, baseUrl, st); }}
      >
        <RotateCcw size={12} aria-hidden="true" />
        <span>{st.restoring ? '正在恢复…' : '恢复 Worktree 目录'}</span>
      </Button>
    </div>
  );
}
