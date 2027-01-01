/**
 * Purpose: Session-level portal host rendering the GlobalFileViewerHost lightbox and watching agent file edits.
 * Context: Mounted once in App.tsx; survives message virtualization/unmounts and surfaces "File changed · Click to refresh".
 * Exports/Usage: Export GlobalFileViewerHost.
 * Prerequisites: React 19 (createPortal), daemonStore.ts, workspaceFilesClient.ts, fileViewerStore.ts, and fileViewer.css.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, Copy, FileCode2, FileText, Image as ImageIcon, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  isAmbiguousWorkspaceFileRead,
  readWorkspaceFile,
  type WorkspaceFileAmbiguousResult,
  type WorkspaceFileKind,
  type WorkspaceFileReadResponseData,
  type WorkspaceFileReadResult,
} from '../../api/workspaceFilesClient.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import type { ActivePartnerTurn } from '../../types/index.ts';
import { extractEditedPathsFromTurn, formatFileSize, splitCandidatePath } from './fileViewerModel.ts';
import {
  closeFileViewer,
  markFileChangedIfOpen,
  openFileViewer,
  refreshFileViewer,
  useFileViewerStore,
} from './fileViewerStore.ts';
import { FileViewerBody } from './FileViewerRenderers.tsx';
import { FileViewerOpenWithMenu } from './FileViewerOpenWithMenu.tsx';
import './fileViewer.css';
import './fileViewerPicker.css';
import './fileViewerOpenWith.css';

function useEscapeClose(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeFileViewer();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);
}

function collectTurnDeltaCalls(turn: ActivePartnerTurn, seen: Set<string>): string[] {
  const newlyCompleted: Record<string, ActivePartnerTurn['toolCalls'][string]> = {};
  const order: string[] = [];
  for (const call of Object.values(turn.toolCalls)) {
    const key = `${turn.turnId}:${call.toolCallId}`;
    if (call.status !== 'completed' || seen.has(key)) continue;
    seen.add(key);
    newlyCompleted[call.toolCallId] = call;
    order.push(call.toolCallId);
  }
  if (order.length === 0) return [];
  return extractEditedPathsFromTurn({ ...turn, toolCalls: newlyCompleted, toolCallOrder: order });
}

function iterActiveTurns(byScope: Record<string, Record<string, ActivePartnerTurn>>): ActivePartnerTurn[] {
  const result: ActivePartnerTurn[] = [];
  for (const byPartner of Object.values(byScope)) {
    for (const turn of Object.values(byPartner)) result.push(turn);
  }
  return result;
}

function readConvExtraDirs(extraDirs: readonly string[] | undefined): string[] {
  if (!Array.isArray(extraDirs)) return [];
  return extraDirs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function useAgentFileEditWatcher(open: boolean, resolvedFilePath: string | null): void {
  const seenCompletedRef = useRef(new Set<string>());
  const resolvedPathRef = useRef<string | null>(resolvedFilePath);
  resolvedPathRef.current = resolvedFilePath;
  useEffect(() => {
    if (!open) {
      seenCompletedRef.current.clear();
      return;
    }
    for (const turn of iterActiveTurns(daemonStore.getState().activeTurnsByScope)) {
      for (const call of Object.values(turn.toolCalls)) {
        if (call.status === 'completed') seenCompletedRef.current.add(`${turn.turnId}:${call.toolCallId}`);
      }
    }
    return daemonStore.subscribe(() => {
      const st = daemonStore.getState();
      for (const turn of iterActiveTurns(st.activeTurnsByScope)) {
        const edited = collectTurnDeltaCalls(turn, seenCompletedRef.current);
        if (edited.length === 0) continue;
        const conv = st.conversations.find((c) => c.id === turn.conversationId);
        markFileChangedIfOpen(edited, conv?.cwd, {
          resolvedPath: resolvedPathRef.current,
          extraDirs: readConvExtraDirs(conv?.meta?.extraDirs),
        });
      }
    });
  }, [open]);
}

function useFileViewerRead(
  daemonBaseUrl: string,
  open: boolean,
  filePath: string | null,
  cwd: string | null,
  conversationId: string | null,
  refreshNonce: number,
  retryCount: number,
) {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [response, setResponse] = useState<WorkspaceFileReadResponseData | null>(null);

  useEffect(() => {
    if (!open || !filePath) {
      setResponse(null);
      setErrorMessage(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setErrorMessage(null);
    setResponse(null);
    void readWorkspaceFile(daemonBaseUrl, filePath, cwd ?? undefined, controller.signal, conversationId ?? undefined)
      .then((data) => {
        if (!controller.signal.aborted) { setResponse(data); setLoading(false); }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setErrorMessage(err instanceof Error ? err.message : i18n.t('routines:fileViewer.header.readFailed'));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [daemonBaseUrl, open, filePath, cwd, conversationId, refreshNonce, retryCount]);

  const ambiguousResult = response && isAmbiguousWorkspaceFileRead(response) ? response : null;
  const fileResult = response && !isAmbiguousWorkspaceFileRead(response) ? response : null;
  return { loading, errorMessage, fileResult, ambiguousResult };
}

function renderKindIcon(kind?: WorkspaceFileKind) {
  if (kind === 'image') return <ImageIcon size={16} />;
  if (kind === 'code' || kind === 'json' || kind === 'html') return <FileCode2 size={16} />;
  return <FileText size={16} />;
}

function copyClipboardWithFeedback(value: string, setCopied: (v: boolean) => void): void {
  void copyTextToClipboard(value).then((ok) => {
    if (!ok) return;
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1400);
  });
}

type FileViewerHeaderSharedProps = {
  daemonBaseUrl: string;
  result: WorkspaceFileReadResult | null;
  cwd: string | null;
  conversationId: string | null;
  fileChangedNotice: boolean;
  loading: boolean;
  onOpenWithMenuOpenChange: (open: boolean) => void;
};

function FileViewerHeaderActions({
  daemonBaseUrl, result, cwd, conversationId, fileChangedNotice, loading, onOpenWithMenuOpenChange,
}: FileViewerHeaderSharedProps) {
  const { t } = useTranslation('routines');
  const [copiedContent, setCopiedContent] = useState(false);
  const content = result?.content;
  return (
    <div className="mbot-fv-actions">
      {fileChangedNotice && (
        <button type="button" className="mbot-fv-changed-btn" onClick={refreshFileViewer}>
          <AlertCircle size={13} />
          <span>{t('fileViewer.header.fileChangedRefresh')}</span>
        </button>
      )}
      <FileViewerOpenWithMenu
        daemonBaseUrl={daemonBaseUrl} result={result} cwd={cwd} conversationId={conversationId}
        loading={loading} onMenuOpenChange={onOpenWithMenuOpenChange}
      />
      <button type="button" className="mbot-fv-icon-btn" onClick={refreshFileViewer} disabled={loading} title={t('fileViewer.header.refreshFile')}>
        <RefreshCw size={14} />
      </button>
      {typeof content === 'string' && (
        <button type="button" className="mbot-fv-icon-btn" onClick={() => copyClipboardWithFeedback(content, setCopiedContent)} title={t('fileViewer.header.copyAll')}>
          {copiedContent ? <Check size={14} /> : <Copy size={14} />}
        </button>
      )}
      <button type="button" className="mbot-fv-icon-btn" onClick={closeFileViewer} aria-label={t('fileViewer.header.closePreviewAria')}>
        <X size={16} />
      </button>
    </div>
  );
}

function FileViewerHeader(props: FileViewerHeaderSharedProps & { filePath: string }) {
  const { filePath, result, ...actionProps } = props;
  const { t } = useTranslation('routines');
  const displayName = result?.name ?? (filePath.split(/[\\/]/).pop() || filePath);
  const displayPath = result?.path ?? filePath;
  const lineCount = useMemo(
    () => (typeof result?.content === 'string' ? result.content.split(/\r\n|\r|\n/).length : null),
    [result?.content],
  );

  return (
    <header className="mbot-fv-header">
      <div className="mbot-fv-title-group">
        <span className="mbot-fv-icon-badge" aria-hidden="true">{renderKindIcon(result?.kind)}</span>
        <div className="mbot-fv-title-meta">
          <div className="mbot-fv-title-row">
            <span className="mbot-fv-filename" title={displayPath}>{displayName}</span>
            {result && (
              <span className="mbot-fv-meta-text">
                {formatFileSize(result.sizeBytes)}
                {lineCount !== null ? t('fileViewer.header.lineCount', { count: lineCount }) : ''}
              </span>
            )}
          </div>
          {result?.relativePath && (
            <span className="mbot-fv-path-pill" title={displayPath}>{result.relativePath}</span>
          )}
        </div>
      </div>
      <FileViewerHeaderActions result={result} {...actionProps} />
    </header>
  );
}

function AmbiguousFilePicker({
  ambiguous,
  onSelectCandidate,
}: {
  ambiguous: WorkspaceFileAmbiguousResult;
  onSelectCandidate: (candidatePath: string) => void;
}) {
  const { t } = useTranslation('routines');
  const [prefix, suffix = ''] = t('fileViewer.ambiguous.subtitle', { path: '__CODE_SLOT__' }).split('__CODE_SLOT__');
  return (
    <div className="mbot-fv-ambiguous-wrap">
      <div className="mbot-fv-ambiguous-card">
        <div className="mbot-fv-ambiguous-header">
          <div className="mbot-fv-ambiguous-title">{t('fileViewer.ambiguous.title', { count: ambiguous.candidates.length })}</div>
          <div className="mbot-fv-ambiguous-subtitle">
            {prefix}<code className="mbot-fv-ambiguous-query">{ambiguous.requestedPath}</code>{suffix}
          </div>
        </div>
        <div className="mbot-fv-ambiguous-list" role="list">
          {ambiguous.candidates.map((item) => {
            const { name, dir } = splitCandidatePath(item.relativePath || item.path);
            return (
              <button
                key={item.path}
                type="button"
                role="listitem"
                className="mbot-fv-ambiguous-item"
                onClick={() => onSelectCandidate(item.path)}
                title={item.path}
              >
                <FileText size={15} className="mbot-fv-ambiguous-item-icon" aria-hidden="true" />
                <div className="mbot-fv-ambiguous-item-text">
                  <span className="mbot-fv-ambiguous-item-name">{name}</span>
                  {dir && <span className="mbot-fv-ambiguous-item-dir">{dir}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function useEffectiveFileViewerCwd(cwd: string | null, conversationId: string | null): string | null {
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const conversations = useDaemonStore((s) => s.conversations);
  return useMemo(() => {
    if (cwd) return cwd;
    const targetConvId = conversationId ?? activeConversationId;
    return targetConvId ? (conversations.find((c) => c.id === targetConvId)?.cwd ?? null) : null;
  }, [cwd, conversationId, activeConversationId, conversations]);
}

type FileViewerDialogPanelProps = {
  daemonBaseUrl: string;
  filePath: string;
  effectiveCwd: string | null;
  initialLine: number | null;
  conversationId: string | null;
  refreshNonce: number;
  fileChangedNotice: boolean;
  loading: boolean;
  errorMessage: string | null;
  fileResult: WorkspaceFileReadResult | null;
  ambiguousResult: WorkspaceFileAmbiguousResult | null;
  onRetry: () => void;
  onOpenWithMenuOpenChange: (open: boolean) => void;
};

function FileViewerDialogPanel(props: FileViewerDialogPanelProps) {
  const {
    daemonBaseUrl, filePath, effectiveCwd, initialLine, conversationId,
    refreshNonce, fileChangedNotice, loading, errorMessage, fileResult, ambiguousResult, onRetry, onOpenWithMenuOpenChange,
  } = props;
  const handleSelectCandidate = (candidatePath: string) => {
    openFileViewer({
      filePath: candidatePath,
      cwd: effectiveCwd ?? undefined,
      initialLine: initialLine ?? undefined,
      conversationId: conversationId ?? undefined,
    });
  };

  return (
    <div
      className="mbot-file-viewer-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={fileResult?.name ?? filePath}
      onClick={(e) => { if (e.target === e.currentTarget) closeFileViewer(); }}
    >
      <div className="mbot-fv-panel">
        <FileViewerHeader
          daemonBaseUrl={daemonBaseUrl}
          filePath={filePath}
          cwd={effectiveCwd}
          conversationId={conversationId}
          result={fileResult}
          fileChangedNotice={fileChangedNotice}
          loading={loading}
          onOpenWithMenuOpenChange={onOpenWithMenuOpenChange}
        />
        {!loading && ambiguousResult ? (
          <AmbiguousFilePicker ambiguous={ambiguousResult} onSelectCandidate={handleSelectCandidate} />
        ) : (
          <FileViewerBody
            daemonBaseUrl={daemonBaseUrl}
            filePath={filePath}
            cwd={effectiveCwd}
            conversationId={conversationId}
            initialLine={initialLine}
            refreshNonce={refreshNonce}
            loading={loading}
            errorMessage={errorMessage}
            result={fileResult}
            onRetry={onRetry}
          />
        )}
      </div>
    </div>
  );
}

export function GlobalFileViewerHost() {
  const viewerState = useFileViewerStore();
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const [retryCount, setRetryCount] = useState(0);
  const [openWithMenuOpen, setOpenWithMenuOpen] = useState(false);
  const effectiveConversationId = viewerState.conversationId ?? activeConversationId ?? null;
  const effectiveCwd = useEffectiveFileViewerCwd(viewerState.cwd, effectiveConversationId);

  useEffect(() => {
    if (!viewerState.open) setOpenWithMenuOpen(false);
  }, [viewerState.open]);

  useEscapeClose(viewerState.open && !openWithMenuOpen);
  const { loading, errorMessage, fileResult, ambiguousResult } = useFileViewerRead(
    daemonBaseUrl,
    viewerState.open,
    viewerState.filePath,
    effectiveCwd,
    effectiveConversationId,
    viewerState.refreshNonce,
    retryCount,
  );
  useAgentFileEditWatcher(viewerState.open, fileResult?.path ?? null);

  if (!viewerState.open || !viewerState.filePath || typeof document === 'undefined') return null;

  return createPortal(
    <FileViewerDialogPanel
      daemonBaseUrl={daemonBaseUrl}
      filePath={viewerState.filePath}
      effectiveCwd={effectiveCwd}
      initialLine={viewerState.initialLine}
      conversationId={effectiveConversationId}
      refreshNonce={viewerState.refreshNonce}
      fileChangedNotice={viewerState.fileChangedNotice}
      loading={loading}
      errorMessage={errorMessage}
      fileResult={fileResult}
      ambiguousResult={ambiguousResult}
      onRetry={() => setRetryCount((c) => c + 1)}
      onOpenWithMenuOpenChange={setOpenWithMenuOpen}
    />,
    document.body,
  );
}
