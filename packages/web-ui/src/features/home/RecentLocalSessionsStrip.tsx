/**
 * Purpose: Quick-relay local sessions strip ("快捷接力：最近本机会话") beneath HeroComposer.
 * Context: Lazily scans local AGY/CLI/Claude transcripts once if needed and offers 1-click relay or full modal open.
 * Exports/Usage: Export RecentLocalSessionsStrip.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./homeModel.ts.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, History, Layers } from 'lucide-react';
import '../../i18n/index.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ImportSessionCandidate } from '../../types/index.ts';
import {
  extractFolderBasename,
  formatCandidateLaunchBadges,
  pickQuickRelayCandidates,
  type CandidateLaunchBadges,
} from './homeModel.ts';
import './home.css';

function RelayCardMetaRow({
  badges,
  folder,
}: {
  badges: CandidateLaunchBadges;
  folder: string;
}) {
  return (
    <div className="mbot-relay-card__meta">
      <Badge tone={badges.sourceBadge === 'Claude Code' ? 'thinking' : 'accent'} size="xs">
        {badges.sourceBadge}
      </Badge>
      <Badge tone="info" size="xs" mono>
        {badges.identityLabel}
      </Badge>
      {badges.modelLabel ? <Badge tone="neutral" size="xs" mono>{badges.modelLabel}</Badge> : null}
      <span className="mbot-relay-card__stat">{badges.stepLabel}</span>
      {folder ? <span className="mbot-relay-card__folder">{folder}</span> : null}
    </div>
  );
}

function RelaySessionMicroCard({
  candidate,
  busyKey,
  onRelay,
}: {
  candidate: ImportSessionCandidate;
  busyKey: string | null;
  onRelay: (c: ImportSessionCandidate) => void;
}) {
  const { t } = useTranslation('home');
  const badges = formatCandidateLaunchBadges(candidate);
  const isBusy = busyKey === candidate.key;
  const isImported = Boolean(candidate.alreadyImported && candidate.importedConversationId);
  const folder = candidate.groupName || extractFolderBasename(candidate.cwd);

  return (
    <div className="mbot-relay-card" data-testid={`relay-card-${badges.shortId}`}>
      <div className="mbot-relay-card__top">
        <span className="mbot-relay-card__title" title={candidate.title}>
          {candidate.title || `Session ${badges.shortId}`}
        </span>
        <Badge tone="outline" size="xs" mono>#{badges.shortId}</Badge>
      </div>
      <RelayCardMetaRow badges={badges} folder={folder} />
      <div className="mbot-relay-card__foot">
        {isImported ? <Badge tone="ok" size="xs">{t('relay.imported')}</Badge> : <span className="mbot-relay-card__ready">{t('relay.ready')}</span>}
        <Button
          variant="secondary"
          size="xs"
          loading={isBusy}
          disabled={busyKey !== null && !isBusy}
          onClick={() => onRelay(candidate)}
        >
          <span>{t(isImported ? 'relay.openSession' : 'relay.oneClickRelay')}</span>
          {!isBusy ? <ArrowRight size={11} aria-hidden="true" /> : null}
        </Button>
      </div>
    </div>
  );
}

function EmptyRelayBanner() {
  const { t } = useTranslation('home');
  return (
    <section className="mbot-relay-strip mbot-relay-strip--compact" aria-label={t('relay.emptyBannerAria')}>
      <div className="mbot-relay-strip__bar">
        <span className="mbot-relay-strip__label">
          <History size={13} aria-hidden="true" />
          <span>{t('relay.emptyBannerPrompt')}</span>
        </span>
        <Button variant="ghost" size="xs" onClick={() => daemonStore.setImportModalOpen(true)}>
          <Layers size={12} aria-hidden="true" />
          <span>{t('relay.browseLocalSessions')}</span>
        </Button>
      </div>
    </section>
  );
}

function useInitialImportScan(importScan: unknown, importScanning: boolean): void {
  const requestedScanRef = useRef(false);
  useEffect(() => {
    if (requestedScanRef.current) return;
    requestedScanRef.current = true;
    if (importScan === null && !importScanning) void daemonStore.refreshImportScan();
  }, [importScan, importScanning]);
}

export function RecentLocalSessionsStrip() {
  const { t } = useTranslation('home');
  const importScan = useDaemonStore((s) => s.importScan);
  const importScanning = useDaemonStore((s) => s.importScanning);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  useInitialImportScan(importScan, importScanning);

  const topCandidates = useMemo(() => pickQuickRelayCandidates(importScan, 4), [importScan]);
  const totalCount = importScan?.candidates.length ?? 0;

  const handleRelay = async (candidate: ImportSessionCandidate) => {
    if (candidate.alreadyImported && candidate.importedConversationId) {
      await daemonStore.selectConversation(candidate.importedConversationId);
      return;
    }
    setBusyKey(candidate.key);
    try {
      await daemonStore.importSessions([candidate], { openFirst: true });
    } finally {
      setBusyKey(null);
    }
  };

  if (!importScanning && topCandidates.length === 0) return <EmptyRelayBanner />;

  return (
    <section className="mbot-relay-strip" aria-label={t('relay.stripAria')}>
      <div className="mbot-relay-strip__head">
        <div className="mbot-relay-strip__heading">
          <History size={14} aria-hidden="true" />
          <span>{t('relay.stripHeading')}</span>
        </div>
        <Button variant="ghost" size="xs" onClick={() => daemonStore.setImportModalOpen(true)}>
          <span>{totalCount > 0 ? t('relay.allSessionsCount', { count: totalCount }) : t('relay.allSessions')}</span>
          <ArrowRight size={12} aria-hidden="true" />
        </Button>
      </div>
      {importScanning && topCandidates.length === 0 ? (
        <div className="mbot-relay-strip__loading">{t('relay.scanning')}</div>
      ) : (
        <div className="mbot-relay-grid">
          {topCandidates.map((c) => (
            <RelaySessionMicroCard key={c.key} candidate={c} busyKey={busyKey} onRelay={(item) => void handleRelay(item)} />
          ))}
        </div>
      )}
    </section>
  );
}
