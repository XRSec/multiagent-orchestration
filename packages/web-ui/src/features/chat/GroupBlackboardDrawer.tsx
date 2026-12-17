/**
 * Purpose: Slide-over Group Blackboard Drawer displaying G/S/U digest key-value cards, E-<seq> distilled stream, and Compact & Learn action.
 * Context: Triggered from ConversationHeaderBar right-side blackboard pill; consumes Phase 7 /api/conversations/:id/blackboard endpoints.
 * Exports/Usage: Export GroupBlackboardDrawer and GroupBlackboardDrawerProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./GroupBlackboardSections.tsx.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Drawer } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  createEmptyBlackboardSnapshot,
  type BlackboardDigestRecord,
  type BlackboardScopeType,
} from '../../types/index.ts';
import {
  BlackboardDigestsSection,
  BlackboardEntriesSection,
  BlackboardTopBar,
} from './GroupBlackboardSections.tsx';
import { GroupAffairsSection } from './GroupAffairsSection.tsx';
import './blackboard.css';

export interface GroupBlackboardBodyProps {
  conversationId: string;
  active?: boolean;
}

export interface GroupBlackboardDrawerProps {
  open: boolean;
  conversationId: string;
  onClose: () => void;
}

type FeedbackState = { kind: 'ok' | 'danger'; text: string } | null;

function useBlackboardMutations(conversationId: string, setFeedback: (fb: FeedbackState) => void) {
  const [busy, setBusy] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const runBusy = async (fn: () => Promise<void>, fallbackErr: string): Promise<boolean> => {
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : fallbackErr });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = (scopeType: BlackboardScopeType, keyId: string, content: string) =>
    runBusy(() => daemonStore.addBlackboardDigest(conversationId, { scopeType, keyId, content, op: 'ADD' }).then(() => undefined), i18n.t('chat:blackboard.errAddDigest'));

  const handleSupersede = (d: BlackboardDigestRecord, nextContent: string) =>
    runBusy(() => daemonStore.patchBlackboardDigest(conversationId, d.keyId, { op: 'SUPERSEDE', content: nextContent, scopeType: d.scopeType }).then(() => undefined), i18n.t('chat:blackboard.errUpdateDigest')).then(() => undefined);

  const handleRevoke = (d: BlackboardDigestRecord) =>
    runBusy(() => daemonStore.patchBlackboardDigest(conversationId, d.keyId, { op: 'REVOKE', scopeType: d.scopeType }).then(() => undefined), i18n.t('chat:blackboard.errRevokeDigest')).then(() => undefined);

  const handleCompact = async () => {
    setCompacting(true);
    setFeedback(null);
    try {
      const res = await daemonStore.compactBlackboard(conversationId);
      setFeedback({ kind: 'ok', text: i18n.t('chat:blackboard.compactSuccess', { count: res.archivedCount, epoch: res.leaseEpoch }) });
    } catch (err) {
      setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('chat:blackboard.errCompact') });
    } finally {
      setCompacting(false);
    }
  };

  return { busy, compacting, handleAdd, handleSupersede, handleRevoke, handleCompact };
}

async function fetchMoreEntries(
  conversationId: string,
  entries: ReadonlyArray<{ seq: number }>,
  includeArchived: boolean,
  setHasMore: (v: boolean) => void,
  setFeedback: (fb: FeedbackState) => void,
) {
  const minSeq = entries.reduce((acc, item) => Math.min(acc, item.seq), Infinity);
  try {
    const page = await daemonStore.loadMoreBlackboardEntries(conversationId, {
      ...(Number.isFinite(minSeq) ? { beforeSeq: minSeq } : {}),
      limit: 20,
      includeArchived,
    });
    setHasMore(page.hasMore);
  } catch (err) {
    setFeedback({ kind: 'danger', text: err instanceof Error ? err.message : i18n.t('chat:blackboard.errLoadMore') });
  }
}

export function GroupBlackboardBody({ conversationId, active = true }: GroupBlackboardBodyProps) {
  const storedSnapshot = useDaemonStore((s) => s.blackboardByConv[conversationId]);
  const workflowSnapshot = useDaemonStore((s) => s.workflowByConv[conversationId]);
  const snapshot = storedSnapshot ?? createEmptyBlackboardSnapshot(conversationId);
  const loading = useDaemonStore((s) => Boolean(s.blackboardLoadingByConv[conversationId]));
  const [includeArchived, setIncludeArchived] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const mutations = useBlackboardMutations(conversationId, setFeedback);

  useEffect(() => {
    if (!active) return;
    setFeedback(null);
    void daemonStore.loadConversationBlackboard(conversationId).catch(() => undefined);
    void daemonStore.loadConversationWorkflow(conversationId);
  }, [active, conversationId]);

  const visibleEntries = includeArchived ? snapshot.entries.slice(0, 40) : snapshot.entries.filter((e) => !e.archived).slice(0, 20);
  const loadMore = (archived = includeArchived) => void fetchMoreEntries(conversationId, snapshot.entries, archived, setHasMore, setFeedback);

  return (
    <div className="mbot-bb-shell" data-testid="group-blackboard-drawer">
      <BlackboardTopBar watermark={snapshot.watermark} compacting={mutations.compacting} onCompact={() => void mutations.handleCompact()} />
      {feedback ? (
        <div className={`mbot-bb-feedback${feedback.kind === 'danger' ? ' mbot-bb-feedback--danger' : ''}`} role="status">{feedback.text}</div>
      ) : null}
      <GroupAffairsSection affairs={snapshot.affairs} workflow={workflowSnapshot ?? snapshot.workflow} />
      <BlackboardDigestsSection digests={snapshot.digests} busy={mutations.busy} onAdd={mutations.handleAdd} onSupersede={mutations.handleSupersede} onRevoke={mutations.handleRevoke} />
      <BlackboardEntriesSection
        visibleEntries={visibleEntries}
        loading={loading}
        includeArchived={includeArchived}
        hasMore={hasMore}
        totalEntries={snapshot.entries.length}
        onToggleArchived={(next) => { setIncludeArchived(next); if (next) loadMore(true); }}
        onLoadMore={() => loadMore()}
      />
    </div>
  );
}

export function GroupBlackboardDrawer({ open, conversationId, onClose }: GroupBlackboardDrawerProps) {
  const { t } = useTranslation('chat');
  return (
    <Drawer open={open} onClose={onClose} title={t('blackboard.drawerTitle')} subtitle={t('blackboard.drawerSubtitle')} width={560}>
      <GroupBlackboardBody conversationId={conversationId} active={open} />
    </Drawer>
  );
}
