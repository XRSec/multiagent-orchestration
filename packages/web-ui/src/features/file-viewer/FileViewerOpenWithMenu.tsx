/**
 * Purpose: Header dropdown menu ("Open With") for GlobalFileViewerHost supporting local apps, reveal, copy path, new tab, and download.
 * Context: Rendered inside FileViewerHeaderActions; shows local actions only when daemon reports localOpenAvailable on loopback.
 * Exports/Usage: Export FileViewerOpenWithMenu from './FileViewerOpenWithMenu.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, workspaceFilesClient.ts, fileViewerOpenWithModel.ts, fileViewerOpenWith.css.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  AlertCircle, AppWindow, Check, ChevronDown, Code2, Copy, Download, ExternalLink, Eye, FileText, FolderOpen, Globe,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  buildWorkspaceFileRawUrl, fetchWorkspaceOpenApps, openWorkspaceFileExternally,
  type OpenWithAppCategory, type WorkspaceFileReadResult, type WorkspaceOpenAppsResult, type WorkspaceOpenFileMode,
} from '../../api/workspaceFilesClient.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  focusSiblingMenuItem, getRevealLabelKey, loadLastUsedOpenAppId, orderOpenWithApps, saveLastUsedOpenAppId,
  triggerBrowserDownload, type OrderedOpenWithApp,
} from './fileViewerOpenWithModel.ts';

interface FileViewerOpenWithMenuProps {
  readonly daemonBaseUrl: string;
  readonly result: WorkspaceFileReadResult | null;
  readonly cwd: string | null;
  readonly conversationId: string | null;
  readonly loading: boolean;
  readonly onMenuOpenChange?: (open: boolean) => void;
}

type FeedbackState = 'idle' | 'opened' | 'copied';

const EMPTY_OPEN_APPS: WorkspaceOpenAppsResult = { localOpenAvailable: false, platform: 'unknown', apps: [] };

function renderCategoryIcon(category: OpenWithAppCategory) {
  if (category === 'markdown') return <FileText size={14} />;
  if (category === 'editor') return <Code2 size={14} />;
  if (category === 'browser') return <Globe size={14} />;
  return <Eye size={14} />;
}

function useWorkspaceOpenApps(
  daemonBaseUrl: string, targetPath: string | null, cwd: string | null, conversationId: string | null,
) {
  const [appsResult, setAppsResult] = useState<WorkspaceOpenAppsResult>(EMPTY_OPEN_APPS);
  const [appsLoading, setAppsLoading] = useState(false);

  useEffect(() => {
    if (!targetPath) { setAppsResult(EMPTY_OPEN_APPS); setAppsLoading(false); return; }
    const controller = new AbortController();
    setAppsLoading(true);
    void fetchWorkspaceOpenApps(
      daemonBaseUrl,
      { path: targetPath, cwd: cwd ?? undefined, conversationId: conversationId ?? undefined },
      controller.signal,
    )
      .then((data) => { if (!controller.signal.aborted) { setAppsResult(data); setAppsLoading(false); } })
      .catch(() => { if (!controller.signal.aborted) { setAppsResult(EMPTY_OPEN_APPS); setAppsLoading(false); } });
    return () => controller.abort();
  }, [daemonBaseUrl, targetPath, cwd, conversationId]);

  return { appsResult, appsLoading };
}

function useMenuDismiss(
  menuOpen: boolean,
  wrapRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen, wrapRef, triggerRef, onClose]);
}

function OpenWithAppsSection({
  orderedApps, appsLoading, launching, onSelectApp,
}: {
  readonly orderedApps: readonly OrderedOpenWithApp[];
  readonly appsLoading: boolean;
  readonly launching: boolean;
  readonly onSelectApp: (appId: string) => void;
}) {
  const { t } = useTranslation('routines');
  if (!appsLoading && orderedApps.length === 0) return null;
  return (
    <>
      <div className="mbot-fv-open-with-divider" role="separator" />
      <div className="mbot-fv-open-with-section-title">{t('fileViewer.openWith.openInApp')}</div>
      {appsLoading && orderedApps.length === 0 && (
        <div className="mbot-fv-open-with-status">{t('fileViewer.openWith.loadingApps')}</div>
      )}
      {orderedApps.map((app) => (
        <button key={app.id} type="button" role="menuitem" className="mbot-fv-open-with-item" disabled={launching} onClick={() => onSelectApp(app.id)}>
          <span className="mbot-fv-open-with-item-icon" aria-hidden="true">{renderCategoryIcon(app.category)}</span>
          <span className="mbot-fv-open-with-item-label">{app.name}</span>
          {app.isLastUsed ? (
            <span className="mbot-fv-open-with-badge mbot-fv-open-with-badge--recent">{t('fileViewer.openWith.recentBadge')}</span>
          ) : app.recommended ? (
            <span className="mbot-fv-open-with-badge">{t('fileViewer.openWith.recommendedBadge')}</span>
          ) : null}
        </button>
      ))}
    </>
  );
}

function MenuItemButton({
  icon, label, disabled, onClick,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button type="button" role="menuitem" className="mbot-fv-open-with-item" disabled={disabled} onClick={onClick}>
      <span className="mbot-fv-open-with-item-icon" aria-hidden="true">{icon}</span>
      <span className="mbot-fv-open-with-item-label">{label}</span>
    </button>
  );
}

export function FileViewerOpenWithMenu({
  daemonBaseUrl, result, cwd, conversationId, loading, onMenuOpenChange,
}: FileViewerOpenWithMenuProps) {
  const { t } = useTranslation('routines');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState>('idle');
  const [lastUsedAppId, setLastUsedAppId] = useState<string | null>(() => loadLastUsedOpenAppId());

  const disabled = loading || !result;
  const targetPath = result?.path ?? null;
  const { appsResult, appsLoading } = useWorkspaceOpenApps(daemonBaseUrl, targetPath, cwd, conversationId);

  useEffect(() => { onMenuOpenChange?.(menuOpen); }, [menuOpen, onMenuOpenChange]);
  useEffect(() => () => {
    onMenuOpenChange?.(false);
    if (feedbackTimerRef.current !== null) globalThis.clearTimeout(feedbackTimerRef.current);
  }, [onMenuOpenChange]);
  useEffect(() => { if (disabled && menuOpen) setMenuOpen(false); }, [disabled, menuOpen]);
  useEffect(() => { setOpenError(null); }, [targetPath]);
  useMenuDismiss(menuOpen, wrapRef, triggerRef, () => setMenuOpen(false));

  const orderedApps = useMemo(() => orderOpenWithApps(appsResult.apps, lastUsedAppId), [appsResult.apps, lastUsedAppId]);
  const showFeedback = (next: FeedbackState) => {
    if (feedbackTimerRef.current !== null) globalThis.clearTimeout(feedbackTimerRef.current);
    setFeedback(next);
    feedbackTimerRef.current = globalThis.setTimeout(() => setFeedback('idle'), 1500);
  };

  const handleOpenExternal = async (mode: WorkspaceOpenFileMode, appId?: string) => {
    if (!result || launching) return;
    setLaunching(true);
    setOpenError(null);
    try {
      await openWorkspaceFileExternally(daemonBaseUrl, {
        path: result.path, cwd: cwd ?? undefined, conversationId: conversationId ?? undefined, mode, appId,
      });
      if (mode === 'app' && appId) { saveLastUsedOpenAppId(appId); setLastUsedAppId(appId); }
      setMenuOpen(false);
      showFeedback('opened');
    } catch (err) {
      setOpenError(err instanceof Error && err.message.trim() ? err.message : t('fileViewer.openWith.openFailed'));
    } finally {
      setLaunching(false);
    }
  };

  const handleCopyPath = async () => {
    if (!result || !(await copyTextToClipboard(result.path))) return;
    setMenuOpen(false);
    showFeedback('copied');
  };

  const handleRawAction = (download: boolean) => {
    if (!result) return;
    const url = buildWorkspaceFileRawUrl({
      baseUrl: daemonBaseUrl, filePath: result.path, cwd: cwd ?? undefined, conversationId: conversationId ?? undefined, download,
    });
    if (download) triggerBrowserDownload(url, result.name);
    else window.open(url, '_blank', 'noopener,noreferrer');
    setMenuOpen(false);
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusSiblingMenuItem(popoverRef.current, event.key);
    }
  };

  const revealKey = getRevealLabelKey(appsResult.platform);
  const buttonLabel = feedback === 'opened'
    ? t('fileViewer.openWith.opened')
    : feedback === 'copied' ? t('fileViewer.openWith.copied') : t('fileViewer.openWith.button');

  return (
    <div className="mbot-fv-open-with-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`mbot-fv-open-with-btn${menuOpen ? ' mbot-fv-open-with-btn--open' : ''}${feedback !== 'idle' ? ' mbot-fv-open-with-btn--success' : ''}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t('fileViewer.openWith.buttonAria')}
        title={t('fileViewer.openWith.buttonAria')}
        onClick={() => { setOpenError(null); setMenuOpen((prev) => !prev); }}
      >
        {feedback !== 'idle' ? <Check size={13} /> : <AppWindow size={13} />}
        <span className="mbot-fv-open-with-label">{buttonLabel}</span>
        <ChevronDown size={12} className="mbot-fv-open-with-chevron" aria-hidden="true" />
      </button>

      {menuOpen && result && (
        <div ref={popoverRef} role="menu" className="mbot-fv-open-with-popover" aria-label={t('fileViewer.openWith.button')} onKeyDown={handleMenuKeyDown}>
          {openError && (
            <div className="mbot-fv-open-with-error" role="alert">
              <AlertCircle size={14} className="mbot-fv-open-with-error-icon" aria-hidden="true" />
              <span>{openError}</span>
            </div>
          )}
          {appsResult.localOpenAvailable && (
            <>
              <MenuItemButton icon={<AppWindow size={14} />} label={t('fileViewer.openWith.openDefault')} disabled={launching} onClick={() => void handleOpenExternal('default')} />
              <MenuItemButton icon={<FolderOpen size={14} />} label={t(`fileViewer.openWith.${revealKey}`)} disabled={launching} onClick={() => void handleOpenExternal('reveal')} />
              <OpenWithAppsSection orderedApps={orderedApps} appsLoading={appsLoading} launching={launching} onSelectApp={(appId) => void handleOpenExternal('app', appId)} />
              <div className="mbot-fv-open-with-divider" role="separator" />
            </>
          )}
          <MenuItemButton icon={<Copy size={14} />} label={t('fileViewer.openWith.copyPath')} onClick={() => void handleCopyPath()} />
          <MenuItemButton icon={<ExternalLink size={14} />} label={t('fileViewer.openWith.openInNewTab')} onClick={() => handleRawAction(false)} />
          <MenuItemButton icon={<Download size={14} />} label={t('fileViewer.openWith.downloadFile')} onClick={() => handleRawAction(true)} />
        </div>
      )}
    </div>
  );
}
