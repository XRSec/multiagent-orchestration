/**
 * Purpose: Compact project auto-icon provenance, rescan, restore-default, and GitHub candidate banner + preview hook.
 * Context: Rendered inside ProjectEditorDialog under the identity/picker area; mirrors Cindy project auto-icon UX rules.
 * Exports/Usage: Export ProjectAutoIconBanner, useProjectAutoIconPreview, formatAutoIconKindLabel, resolveEffectiveProjectIcon.
 * Prerequisites: React 19, lucide-react, ../../api/projectsClient.ts, ./ProjectAvatar.tsx, ./projects.css.
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getProjectAutoIcon, type ProjectAutoIconKind, type ProjectAutoIconMeta, type ProjectSummary } from '../../api/projectsClient.ts';
import { i18n } from '../../i18n/index.ts';
import { ProjectAvatar } from './ProjectAvatar.tsx';
import './projects.css';

export interface ProjectAutoIconBannerProps {
  readonly manualIcon: string | null;
  readonly meta: ProjectAutoIconMeta | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly canRefresh: boolean;
  readonly onRestoreDefault: () => void;
  readonly onAdoptCandidate: (candidateIcon: string) => void;
  readonly onRefresh: () => void;
}

export interface UseProjectAutoIconPreviewParams {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly rootPath: string;
  readonly project?: ProjectSummary | null;
  readonly baseUrl?: string;
}

export interface ProjectAutoIconPreviewState {
  readonly meta: ProjectAutoIconMeta | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly canRefresh: boolean;
  readonly refresh: () => void;
}

export function formatAutoIconKindLabel(kind: ProjectAutoIconKind): string {
  if (kind === 'local') return i18n.t('routines:projects.autoIcon.kind.local');
  if (kind === 'website') return i18n.t('routines:projects.autoIcon.kind.website');
  if (kind === 'github') return i18n.t('routines:projects.autoIcon.kind.github');
  return i18n.t('routines:projects.autoIcon.kind.none');
}

export function resolveEffectiveProjectIcon(project: Pick<ProjectSummary, 'icon' | 'autoIcon'> | null | undefined): string | null {
  return project?.icon ?? project?.autoIcon ?? null;
}

function buildSeededAutoIconMeta(project?: ProjectSummary | null): ProjectAutoIconMeta | null {
  if (!project) return null;
  if (project.autoIconMeta) return project.autoIconMeta;
  return project.autoIcon ? { icon: project.autoIcon, candidateIcon: null, source: '', kind: 'local', candidate: false, checkedAt: 0 } : null;
}

export function useProjectAutoIconPreview(params: UseProjectAutoIconPreviewParams): ProjectAutoIconPreviewState {
  const { open, mode, rootPath, project, baseUrl } = params;
  const trimmedRoot = rootPath.trim();
  const canFetch = open && Boolean(trimmedRoot);
  const [meta, setMeta] = useState<ProjectAutoIconMeta | null>(() => (canFetch && mode === 'edit' ? buildSeededAutoIconMeta(project) : null));
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    if (!open || !trimmedRoot) {
      setMeta(null); setLoading(false); setRefreshing(false);
      return () => { seqRef.current += 1; };
    }
    setMeta(mode === 'edit' ? buildSeededAutoIconMeta(project) : null);
    setLoading(true); setRefreshing(false);
    void getProjectAutoIcon(trimmedRoot, { baseUrl, preview: mode === 'create' })
      .then((next) => { if (seqRef.current === seq) setMeta(next); })
      .catch(() => undefined)
      .finally(() => { if (seqRef.current === seq) setLoading(false); });
    return () => { seqRef.current += 1; };
  }, [open, mode, trimmedRoot, project, baseUrl]);

  const refresh = () => {
    if (!canFetch || refreshing) return;
    const seq = ++seqRef.current;
    setRefreshing(true); setLoading(false);
    void getProjectAutoIcon(trimmedRoot, { baseUrl, refresh: true, preview: mode === 'create' })
      .then((next) => { if (seqRef.current === seq) setMeta(next); })
      .catch(() => undefined)
      .finally(() => { if (seqRef.current === seq) setRefreshing(false); });
  };
  return { meta, loading, refreshing, canRefresh: canFetch, refresh };
}

function RescanButton({ refreshing, onRefresh }: { readonly refreshing: boolean; readonly onRefresh: () => void }) {
  const { t } = useTranslation('routines');
  return (
    <button type="button" className="mbot-project-auto-icon__btn" data-testid="project-icon-rescan-btn" disabled={refreshing} onClick={onRefresh}>
      <RefreshCw size={11} className={refreshing ? 'mbot-project-auto-icon__spin' : undefined} aria-hidden="true" />
      <span>{refreshing ? t('projects.autoIcon.rescanning') : t('projects.autoIcon.rescan')}</span>
    </button>
  );
}

function AutoIconPrimaryRow({ manualIcon, meta, refreshing, canRefresh, onRestoreDefault, onRefresh }: ProjectAutoIconBannerProps) {
  const { t } = useTranslation('routines');
  if (manualIcon !== null) {
    const defaultSource = meta?.icon ? t('projects.autoIcon.defaultSourceSuffix', { source: meta.source || formatAutoIconKindLabel(meta.kind) }) : '';
    return (
      <div className="mbot-project-auto-icon__row">
        <span className="mbot-project-auto-icon__text">{t('projects.autoIcon.customIconActive')}{defaultSource}</span>
        <button type="button" className="mbot-project-auto-icon__btn" data-testid="project-icon-restore-default-btn" onClick={onRestoreDefault}>
          <RotateCcw size={11} aria-hidden="true" /><span>{t('projects.autoIcon.restoreDefault')}</span>
        </button>
      </div>
    );
  }
  if (meta?.icon) {
    const label = t('projects.autoIcon.autoDetected', { kind: formatAutoIconKindLabel(meta.kind), source: meta.source ? ` (${meta.source})` : '' });
    return (
      <div className="mbot-project-auto-icon__row">
        <span className="mbot-project-auto-icon__lead">
          <Sparkles size={12} aria-hidden="true" /><span className="mbot-project-auto-icon__text">{label}</span>
        </span>
        {canRefresh ? <RescanButton refreshing={refreshing} onRefresh={onRefresh} /> : null}
      </div>
    );
  }
  return (
    <div className="mbot-project-auto-icon__row">
      <span className="mbot-project-auto-icon__text">{t('projects.autoIcon.noneFound')}</span>
      {canRefresh ? <RescanButton refreshing={refreshing} onRefresh={onRefresh} /> : null}
    </div>
  );
}

function AutoIconCandidateChip(props: {
  readonly meta: ProjectAutoIconMeta; readonly showRescan: boolean; readonly refreshing: boolean;
  readonly onAdoptCandidate: (candidateIcon: string) => void; readonly onRefresh: () => void;
}) {
  const { t } = useTranslation('routines');
  const { meta, showRescan, refreshing, onAdoptCandidate, onRefresh } = props;
  return (
    <div className="mbot-project-auto-icon__candidate" data-testid="project-auto-icon-candidate">
      <span className="mbot-project-auto-icon__lead">
        <ProjectAvatar name="GitHub" icon={meta.candidateIcon} size="xs" />
        <span className="mbot-project-auto-icon__text">{t('projects.autoIcon.candidateFound', { source: meta.source ? ` (${meta.source})` : '' })}</span>
      </span>
      <span className="mbot-project-auto-icon__actions">
        <button type="button" className="mbot-project-auto-icon__btn mbot-project-auto-icon__btn--accent" data-testid="project-icon-adopt-candidate-btn" onClick={() => onAdoptCandidate(meta.candidateIcon!)}>{t('projects.autoIcon.adoptCandidate')}</button>
        {showRescan ? <RescanButton refreshing={refreshing} onRefresh={onRefresh} /> : null}
      </span>
    </div>
  );
}

export function ProjectAutoIconBanner(props: ProjectAutoIconBannerProps) {
  const { t } = useTranslation('routines');
  const { manualIcon, meta, loading, refreshing, canRefresh, onAdoptCandidate, onRefresh } = props;
  if (loading && !meta) {
    return (
      <div className="mbot-project-auto-icon" data-testid="project-auto-icon-banner"><div className="mbot-project-auto-icon__row">
        <span className="mbot-project-auto-icon__lead"><Loader2 size={12} className="mbot-project-auto-icon__spin" aria-hidden="true" /><span className="mbot-project-auto-icon__text">{t('projects.autoIcon.scanning')}</span></span>
      </div></div>
    );
  }
  const hasCandidate = Boolean(meta?.candidate && meta.candidateIcon && manualIcon !== meta.candidateIcon);
  const showPrimary = manualIcon !== null || Boolean(meta?.icon) || (!hasCandidate && !loading);
  return (
    <div className="mbot-project-auto-icon" data-testid="project-auto-icon-banner">
      {showPrimary ? <AutoIconPrimaryRow {...props} /> : null}
      {hasCandidate && meta ? <AutoIconCandidateChip meta={meta} showRescan={canRefresh && !showPrimary} refreshing={refreshing} onAdoptCandidate={onAdoptCandidate} onRefresh={onRefresh} /> : null}
    </div>
  );
}
