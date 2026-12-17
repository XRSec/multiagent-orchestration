/**
 * Purpose: Right Sidebar Expert Mode tab showing primary session launch commands, 1:1 companion launch + briefs, and managed harnesses.
 * Context: Fetches GET /api/conversations/:id/expert-runtime when active and stays keep-alive inside WorkspaceHubPane.
 * Exports/Usage: Export RightSidebarExpertTab and RightSidebarExpertTabProps from './RightSidebarExpertTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/expertRuntimeClient.ts, ../../store/daemonStore.ts, ./ExpertCompanionSection.tsx.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Cpu, RefreshCw, Terminal } from 'lucide-react';
import { getEffectiveUiLocale, i18n } from '../../i18n/index.ts';
import { getConversationExpertRuntime } from '../../api/expertRuntimeClient.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ConversationExpertRuntimeSnapshot,
  ExpertManagedHarnessItem,
  ExpertSessionCommandItem,
} from '../../types/index.ts';
import { ExpertCompanionSection } from './ExpertCompanionSection.tsx';
import { ExpertLaunchCommandCard } from './ExpertLaunchCommandCard.tsx';
import {
  formatExpertDurationMs,
  formatExpertHarnessLabel,
  resolveExpertSessionStateMeta,
  resolveManagedRunStatusMeta,
} from './expertCommandFormat.ts';
import './rightSidebarExpert.css';

export interface RightSidebarExpertTabProps {
  readonly active: boolean;
  readonly conversationId: string | null;
  readonly baseUrl: string;
}

function useLiveExpertRefreshSignature(conversationId: string | null): string {
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const managedRuns = useDaemonStore((s) => (conversationId ? s.managedHarnessesByConv[conversationId] : undefined));
  const bbEntriesCount = useDaemonStore((s) =>
    conversationId ? (s.blackboardByConv[conversationId]?.entries.length ?? 0) : 0,
  );

  return useMemo(() => {
    if (!conversationId) return 'none';
    let runningTurns = 0;
    for (const scopeTurns of Object.values(activeTurnsByScope)) {
      for (const turn of Object.values(scopeTurns)) {
        if (turn.conversationId === conversationId && turn.status === 'running') runningTurns += 1;
      }
    }
    const runsSig = (managedRuns ?? []).map((r) => `${r.runId}:${r.status}`).join(',');
    return `${runningTurns}|${bbEntriesCount}|${runsSig}`;
  }, [conversationId, activeTurnsByScope, managedRuns, bbEntriesCount]);
}

function useExpertRuntimeState(conversationId: string | null, baseUrl: string, active: boolean) {
  const [snapshot, setSnapshot] = useState<ConversationExpertRuntimeSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const liveSignature = useLiveExpertRefreshSignature(conversationId);

  const refresh = useCallback(async () => {
    if (!conversationId) {
      setSnapshot(null);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await getConversationExpertRuntime(conversationId, { baseUrl, signal: controller.signal });
      if (!controller.signal.aborted) setSnapshot(next);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : i18n.t('workspace:expert.loadRuntimeFailed'));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [conversationId, baseUrl]);

  useEffect(() => {
    setSnapshot(null);
    setError(null);
  }, [conversationId]);

  useEffect(() => {
    if (!active || !conversationId) return;
    void refresh();
    return () => {
      abortRef.current?.abort();
    };
  }, [active, conversationId, liveSignature, refresh]);

  return { snapshot, loading, error, refresh };
}

function PrimarySessionCard({ item }: { readonly item: ExpertSessionCommandItem }) {
  const stateMeta = resolveExpertSessionStateMeta(item.state);
  return (
    <article className="mbot-expert-card" data-testid={`expert-primary-${item.partnerId}`}>
      <div className="mbot-expert-card__head">
        <div className="mbot-expert-card__title-row">
          <span className="mbot-expert-card__name">{item.partnerName || item.partnerId}</span>
          <Badge tone={stateMeta.tone} size="xs">{stateMeta.label}</Badge>
        </div>
        <div className="mbot-expert-badges">
          <Badge tone="info" size="xs">{formatExpertHarnessLabel(item.harness)}</Badge>
          {item.resolvedModel ? <Badge tone="outline" size="xs" mono>{item.resolvedModel}</Badge> : null}
        </div>
      </div>
      {item.externalSessionId || item.contextTokens > 0 ? (
        <div className="mbot-expert-kv">
          {item.externalSessionId ? <span>Session: {item.externalSessionId}</span> : null}
          {item.contextTokens > 0 ? <span>Tokens: {item.contextTokens.toLocaleString(getEffectiveUiLocale())}</span> : null}
        </div>
      ) : null}
      <ExpertLaunchCommandCard launchCommand={item.launchCommand} testId={`expert-primary-cmd-${item.partnerId}`} />
    </article>
  );
}

function PrimarySessionsSection({ sessions }: { readonly sessions: readonly ExpertSessionCommandItem[] }) {
  const { t } = useTranslation('workspace');
  return (
    <section className="mbot-hub-section" data-testid="expert-primary-section">
      <div className="mbot-hub-section__header">
        <span className="mbot-hub-section__title">
          <Terminal size={13} aria-hidden="true" />
          <span>{t('expert.primarySessionsTitle')}</span>
        </span>
        <span className="mbot-expert-mono">{sessions.length}</span>
      </div>
      {sessions.length === 0 ? (
        <div className="mbot-hub-empty">{t('expert.emptyLaunchCommand')}</div>
      ) : (
        <div className="mbot-expert-list">
          {sessions.map((item) => (
            <PrimarySessionCard key={`${item.scopeKey}:${item.partnerId}`} item={item} />
          ))}
        </div>
      )}
    </section>
  );
}

function ManagedHarnessCard({ item }: { readonly item: ExpertManagedHarnessItem }) {
  const { t } = useTranslation('workspace');
  const statusMeta = resolveManagedRunStatusMeta(item.status);
  return (
    <article className="mbot-expert-card" data-testid={`expert-managed-${item.runId}`}>
      <div className="mbot-expert-card__head">
        <div className="mbot-expert-card__title-row">
          <span className="mbot-expert-card__name">{item.role}</span>
          <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
        </div>
        <div className="mbot-expert-badges">
          <Badge tone="info" size="xs">{formatExpertHarnessLabel(item.harness)}</Badge>
          <Badge tone="outline" size="xs" mono>{item.resolvedModel}</Badge>
          <Badge tone="neutral" size="xs">{item.modelSource}</Badge>
          {item.durationMs !== null ? (
            <span className="mbot-expert-mono">{formatExpertDurationMs(item.durationMs)}</span>
          ) : null}
        </div>
      </div>
      {item.title ? <div className="mbot-expert-card__subtitle">{item.title}</div> : null}
      <ExpertLaunchCommandCard
        launchCommand={item.launchCommand}
        emptyText={t('expert.managedCardEmptyCmd')}
        testId={`expert-managed-cmd-${item.runId}`}
      />
    </article>
  );
}

function ManagedHarnessesSection({ runs }: { readonly runs: readonly ExpertManagedHarnessItem[] }) {
  const { t } = useTranslation('workspace');
  return (
    <section className="mbot-hub-section" data-testid="expert-managed-section">
      <div className="mbot-hub-section__header">
        <span className="mbot-hub-section__title">
          <Bot size={13} aria-hidden="true" />
          <span>{t('expert.managedSectionTitle')}</span>
        </span>
        <span className="mbot-expert-mono">{runs.length}</span>
      </div>
      {runs.length === 0 ? (
        <div className="mbot-hub-empty">{t('expert.managedEmptyList')}</div>
      ) : (
        <div className="mbot-expert-list">
          {runs.map((item) => <ManagedHarnessCard key={item.runId} item={item} />)}
        </div>
      )}
    </section>
  );
}

export function RightSidebarExpertTab({ active, conversationId, baseUrl }: RightSidebarExpertTabProps) {
  const { t } = useTranslation('workspace');
  const { snapshot, loading, error, refresh } = useExpertRuntimeState(conversationId, baseUrl, active);

  return (
    <div
      className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll"
      style={{ display: active ? 'flex' : 'none' }}
      data-testid="right-sidebar-panel-expert"
    >
      {!conversationId ? (
        <div className="mbot-hub-empty">{t('expert.selectConvHint')}</div>
      ) : (
        <>
          <div className="mbot-expert-topbar">
            <span className="mbot-expert-topbar__lead">
              <Cpu size={13} aria-hidden="true" />
              <span>{t('expert.title')}</span>
            </span>
            <Button
              variant="ghost"
              size="xs"
              disabled={loading}
              onClick={() => void refresh()}
              aria-label={t('expert.refreshExpertAria')}
              data-testid="expert-tab-refresh-btn"
            >
              <RefreshCw size={11} className={loading ? 'mbot-subagent-pane__refresh-spin' : undefined} aria-hidden="true" />
              <span>{loading ? t('subagent.refreshing') : t('subagent.refresh')}</span>
            </Button>
          </div>
          {error ? <div className="mbot-hub-error" role="alert">{error}</div> : null}
          {snapshot ? (
            <>
              <PrimarySessionsSection sessions={snapshot.primarySessions} />
              <ExpertCompanionSection
                companion={snapshot.companion}
                loading={loading}
                onRefresh={() => void refresh()}
              />
              <ManagedHarnessesSection runs={snapshot.managedHarnesses} />
            </>
          ) : loading ? (
            <div className="mbot-hub-empty">{t('expert.loadingSnapshot')}</div>
          ) : null}
        </>
      )}
    </div>
  );
}
