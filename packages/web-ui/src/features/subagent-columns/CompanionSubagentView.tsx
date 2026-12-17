/**
 * Purpose: Chat-aligned 760px route & column view for inspecting the 1:1 Companion Distiller session, digests, and E-seq turns.
 * Context: Rendered inside SubagentColumnPane when entry.kind === "companion"; loads snapshot via GET /api/conversations/:id/companion.
 * Exports/Usage: Export CompanionSubagentView and CompanionSubagentViewProps from './CompanionSubagentView.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/companionClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/companionDisplayHelpers.ts.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { FileCode2, Link2, RefreshCw, Sparkles, X } from 'lucide-react';
import { formatLocaleTime, i18n } from '../../i18n/index.ts';
import {
  computeCompanionTokenProgress,
  DEFAULT_COMPANION_TOKEN_WATERMARK,
  fetchConversationCompanion,
  formatCompanionActorLabel,
  getCachedCompanionSnapshot,
  resolveCompanionDigestScopeTag,
} from '../../api/companionClient.ts';
import { Badge, Button, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import type {
  BlackboardDigestRecord,
  ConversationCompanionEntry,
  ConversationCompanionSnapshot,
  HarnessId,
} from '../../types/index.ts';
import {
  COMPANION_FILES_FOLD_LIMIT,
  resolveCompanionEntryDisplay,
  resolveIntentTagBadgeTone,
  type StructuredIntentTag,
} from '../workspace-hub/companionDisplayHelpers.ts';
import { SubagentStatusBar } from './SubagentStatusBar.tsx';

export interface CompanionSubagentViewProps {
  readonly conversationId: string;
  readonly routeMode?: boolean;
  readonly onClose: () => void;
}

const CARD_STYLE: CSSProperties = {
  borderRadius: '10px',
  border: '1px solid var(--border-subtle)',
  backgroundColor: 'var(--bg-elevated)',
  padding: '12px 14px',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
};

const MUTED_MONO_STYLE: CSSProperties = {
  fontFamily: 'var(--font-mono)',
  fontSize: '11px',
  color: 'var(--text-tertiary)',
  fontVariantNumeric: 'tabular-nums',
};

function formatHarnessLabel(harness: HarnessId | null | undefined): string {
  if (harness === 'claude-code') return 'Claude Code';
  if (harness === 'agy') return 'Antigravity';
  return 'Companion';
}

function digestScopeTone(tag: 'G' | 'W' | 'S' | 'U'): BadgeTone {
  if (tag === 'G') return 'accent';
  if (tag === 'W') return 'ok';
  if (tag === 'U') return 'thinking';
  return 'info';
}

function formatEntryTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return formatLocaleTime(ms, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) || iso;
}

function useCompanionSnapshotState(conversationId: string, baseUrl: string) {
  const [snapshot, setSnapshot] = useState<ConversationCompanionSnapshot | null>(() =>
    getCachedCompanionSnapshot(conversationId),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchConversationCompanion(conversationId, { baseUrl });
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('workspace:subagent.companionLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [conversationId, baseUrl]);

  useEffect(() => {
    setSnapshot(getCachedCompanionSnapshot(conversationId));
    void refresh();
  }, [conversationId, refresh]);

  return { snapshot, loading, error, refresh };
}

function copyCompanionSubagentLink(conversationId: string): void {
  const link = buildMbotChatProtocolUrl({ conversationId, isCompanion: true, kind: 'companion' });
  void copyTextToClipboard(link).then((ok) => {
    if (ok) showToast({ kind: 'success', title: i18n.t('workspace:subagent.copiedLinkToast') });
  });
}

function CompanionColumnHeader({
  conversationId,
  snapshot,
  loading,
  onRefresh,
  onClose,
}: {
  conversationId: string;
  snapshot: ConversationCompanionSnapshot | null;
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('workspace');
  const active = Boolean(snapshot?.active);
  return (
    <header className="mbot-subagent-pane__header">
      <div className="mbot-subagent-pane__title-wrap">
        <Badge tone="thinking" size="xs"><Sparkles size={10} aria-hidden="true" /><span>{t('subagent.companionTitle')}</span></Badge>
        <span className="mbot-subagent-pane__role">{t('subagent.companionRoleSubtitle')}</span>
        <Badge tone={active ? 'ok' : 'neutral'} size="xs">{active ? t('subagent.statusActive') : t('subagent.statusStandby')}</Badge>
      </div>
      <div className="mbot-subagent-pane__header-actions">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('subagent.copyLinkAria')}
          title={t('subagent.copyLinkAria')}
          data-testid="subagent-col-copy-link"
          onClick={() => copyCompanionSubagentLink(conversationId)}
        >
          <Link2 size={14} />
        </Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('subagent.refreshCompanion')} title={t('subagent.refreshCompanion')} onClick={onRefresh}>
          <RefreshCw size={14} className={loading ? 'mbot-subagent-pane__refresh-spin' : undefined} />
        </Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('subagent.closeCompanion')} onClick={onClose}>
          <X size={15} />
        </Button>
      </div>
    </header>
  );
}

function CompanionSummaryBadges({
  snapshot,
  loading,
  onRefresh,
}: {
  snapshot: ConversationCompanionSnapshot | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const { t } = useTranslation('workspace');
  const session = snapshot?.session;
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
        <Badge tone="thinking" size="xs"><Sparkles size={10} aria-hidden="true" /><span>{t('subagent.companionHeaderBadge')}</span></Badge>
        {session?.harness ? <Badge tone="info" size="xs">{formatHarnessLabel(session.harness)}</Badge> : null}
        {session?.model ? <Badge tone="outline" size="xs" mono>{session.model}</Badge> : null}
        <Badge tone={snapshot?.active ? 'ok' : 'neutral'} size="xs">{snapshot?.active ? t('subagent.statusActive') : t('subagent.statusWaiting')}</Badge>
      </div>
      <Button
        variant="ghost"
        size="xs"
        aria-label={t('subagent.refreshCompanion')}
        title={t('subagent.refreshCompanion')}
        disabled={loading}
        onClick={onRefresh}
        data-testid="companion-refresh-btn"
      >
        <RefreshCw size={12} className={loading ? 'mbot-subagent-pane__refresh-spin' : undefined} aria-hidden="true" />
        <span>{loading ? t('subagent.refreshing') : t('subagent.refresh')}</span>
      </Button>
    </div>
  );
}

function CompanionTokenMeterBar({ session }: { session?: ConversationCompanionSnapshot['session'] | null }) {
  const { t } = useTranslation('workspace');
  const meter = computeCompanionTokenProgress(
    session?.cumulativeTokens ?? 0,
    session?.tokenWatermark ?? DEFAULT_COMPANION_TOKEN_WATERMARK,
  );
  const fillColor = meter.isNearRollover ? 'var(--status-warn, #d97706)' : 'var(--accent-thinking, #8b5cf6)';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
        <span style={{ fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 500 }}>{t('subagent.companionWatermark')}</span>
        <span style={{ ...MUTED_MONO_STYLE, color: 'var(--text-primary)' }} data-testid="companion-token-label">
          {meter.label} ({meter.percent}%)
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={meter.percent}
        aria-valuemin={0}
        aria-valuemax={100}
        style={{ height: '6px', borderRadius: '999px', backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', overflow: 'hidden' }}
      >
        <div style={{ width: `${meter.percent}%`, height: '100%', backgroundColor: fillColor, transition: 'width 200ms ease' }} />
      </div>
      {session?.daemonSessionId || session?.updatedAt ? (
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', ...MUTED_MONO_STYLE }}>
          {session.daemonSessionId ? <span>{t('subagent.sessionIdShort', { id: session.daemonSessionId.slice(0, 12) })}</span> : null}
          {session.externalSessionId ? <span>{t('subagent.externalIdShort', { id: session.externalSessionId.slice(0, 12) })}</span> : null}
          {session.updatedAt ? <span>{t('subagent.updatedAtShort', { time: formatEntryTime(session.updatedAt) })}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

function CompanionTopSummaryCard({
  snapshot,
  loading,
  onRefresh,
}: {
  snapshot: ConversationCompanionSnapshot | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <section style={CARD_STYLE} data-testid="companion-token-meter">
      <CompanionSummaryBadges snapshot={snapshot} loading={loading} onRefresh={onRefresh} />
      <CompanionTokenMeterBar session={snapshot?.session ?? null} />
    </section>
  );
}

function CompanionDigestsSection({ digests }: { digests: readonly BlackboardDigestRecord[] }) {
  const { t } = useTranslation('workspace');
  return (
    <section style={CARD_STYLE} data-testid="companion-digests-section">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span className="mbot-subagent-pane__section-title">{t('subagent.activeDigestsTitle')}</span>
        <span style={MUTED_MONO_STYLE}>{digests.length}</span>
      </div>
      {digests.length === 0 ? (
        <div style={{ fontSize: '12px', color: 'var(--text-tertiary)' }}>{t('subagent.noActiveDigests')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
          {digests.map((digest) => {
            const tag = resolveCompanionDigestScopeTag(digest);
            return (
              <div
                key={`${digest.scopeType}:${digest.keyId}`}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '8px',
                  padding: '7px 9px',
                  borderRadius: '7px',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <Badge tone={digestScopeTone(tag)} size="xs" mono>{digest.keyId}</Badge>
                <span style={{ fontSize: '12.5px', lineHeight: 1.45, color: 'var(--text-primary)', wordBreak: 'break-word' }}>
                  {digest.content}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function CompanionIntentTagsRow({ tags }: { tags: readonly StructuredIntentTag[] }) {
  if (tags.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }} data-testid="companion-intent-tags">
      {tags.map((tag, idx) => (
        <div key={`${tag.label}-${idx}`} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap', fontSize: '12.5px', lineHeight: 1.5, color: 'var(--text-primary)' }}>
          <Badge tone={resolveIntentTagBadgeTone(tag.tone)} size="xs">{tag.label}</Badge>
          <span>{tag.text}</span>
        </div>
      ))}
    </div>
  );
}

function CompanionTouchedFilesFold({ files }: { files: readonly string[] }) {
  const { t } = useTranslation('workspace');
  const [expanded, setExpanded] = useState(false);
  if (files.length === 0) return null;
  const hiddenCount = Math.max(0, files.length - COMPANION_FILES_FOLD_LIMIT);
  const visible = expanded || hiddenCount === 0 ? files : files.slice(0, COMPANION_FILES_FOLD_LIMIT);
  return (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '5px' }} data-testid="companion-touched-files">
      {visible.map((file) => (
        <Badge key={file} tone="outline" size="xs" mono title={file}>
          <FileCode2 size={10} aria-hidden="true" />
          <span>{file}</span>
        </Badge>
      ))}
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-testid="companion-files-toggle"
          style={{
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-surface)',
            color: 'var(--text-secondary)',
            borderRadius: '999px',
            padding: '1px 8px',
            fontSize: '11px',
            fontFamily: 'var(--font-mono)',
            cursor: 'pointer',
          }}
        >
          {expanded ? t('subagent.collapse') : t('subagent.expandMore', { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  );
}

function CompanionTurnCard({ entry, cwd }: { entry: ConversationCompanionEntry; cwd: string | null }) {
  const { t } = useTranslation('workspace');
  const actorLabel = formatCompanionActorLabel(entry.actorId);
  const display = resolveCompanionEntryDisplay(entry, cwd);
  return (
    <article style={CARD_STYLE} data-testid={`companion-entry-${entry.entrySeq}`}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <Badge tone="neutral" size="xs" mono>E-{entry.entrySeq}</Badge>
          <Badge tone={entry.actorId === 'user' ? 'accent' : 'info'} size="xs">{actorLabel}</Badge>
          {entry.rawBytes > 0 ? <span style={MUTED_MONO_STYLE}>{entry.rawBytes} B</span> : null}
        </div>
        <span style={MUTED_MONO_STYLE}>{formatEntryTime(entry.createdAt)}</span>
      </div>
      {display.fact ? (
        <div style={{ fontSize: '12.5px', lineHeight: 1.5, color: 'var(--text-primary)' }}>
          <span style={{ fontWeight: 600, color: 'var(--text-secondary)', marginRight: '6px' }}>{t('subagent.factTag')}</span>
          <span>{display.fact}</span>
        </div>
      ) : null}
      <CompanionIntentTagsRow tags={display.intentTags} />
      {display.fallbackSummary ? (
        <div style={{ fontSize: '12px', lineHeight: 1.45, color: 'var(--text-secondary)', wordBreak: 'break-word' }}>
          {display.fallbackSummary}
        </div>
      ) : null}
      <CompanionTouchedFilesFold files={display.touchedFiles} />
    </article>
  );
}

function CompanionEntriesSection({
  entries,
  cwd,
}: {
  entries: readonly ConversationCompanionEntry[];
  cwd: string | null;
}) {
  const { t } = useTranslation('workspace');
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="companion-entries-section">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span className="mbot-subagent-pane__section-title">{t('subagent.companionEntriesTitle')}</span>
        <span style={MUTED_MONO_STYLE}>{t('subagent.entriesCount', { count: entries.length })}</span>
      </div>
      {entries.length === 0 ? (
        <div className="mbot-subagent-pane__empty">{t('subagent.noCompanionEntries')}</div>
      ) : (
        entries.map((entry) => <CompanionTurnCard key={entry.entrySeq} entry={entry} cwd={cwd} />)
      )}
    </section>
  );
}

export function CompanionSubagentView({ conversationId, routeMode = false, onClose }: CompanionSubagentViewProps) {
  const { t } = useTranslation('workspace');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const conversationCwd = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId)?.cwd ?? null);
  const { snapshot, loading, error, refresh } = useCompanionSnapshotState(conversationId, daemonBaseUrl);
  const session = snapshot?.session;

  return (
    <>
      {!routeMode ? (
        <CompanionColumnHeader
          conversationId={conversationId}
          snapshot={snapshot}
          loading={loading}
          onRefresh={() => void refresh()}
          onClose={onClose}
        />
      ) : null}
      <div className="mbot-subagent-pane__scroll">
        <div className="mbot-subagent-chat-col" data-testid="companion-subagent-view">
          <CompanionTopSummaryCard snapshot={snapshot} loading={loading} onRefresh={() => void refresh()} />
          {error ? (
            <div className="mbot-managed-pane__error" role="alert">{error}</div>
          ) : null}
          <CompanionDigestsSection digests={snapshot?.activeDigests ?? []} />
          <CompanionEntriesSection entries={snapshot?.entries ?? []} cwd={conversationCwd} />
        </div>
      </div>
      <SubagentStatusBar
        harnessLabel={formatHarnessLabel(session?.harness)}
        modelLabel={session?.model || 'auto'}
        status={snapshot?.active ? 'completed' : 'pending'}
        isLive={false}
        parentLabel={t('subagent.parentMain')}
        onReturnParent={onClose}
      />
    </>
  );
}
