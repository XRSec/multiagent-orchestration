/**
 * Purpose: Unified server-side directory browser modal for Web and Desktop Remote modes.
 * Context: Queries GET /api/workspace/directories via workspaceDirClient to browse directories, navigate parent/home/recent paths, and confirm selection.
 * Exports/Usage: Export DirectoryPickerModal and DirectoryPickerModalProps from './DirectoryPickerModal.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../api/workspaceDirClient.ts, ../../store/daemonStore.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, ChevronRight, Folder, Home } from 'lucide-react';
import { listWorkspaceDirectories, type WorkspaceDirectoriesResult } from '../../api/workspaceDirClient.ts';
import { Button, Dialog, Input } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import './directoryPicker.css';

export interface DirectoryPickerModalProps {
  readonly open: boolean;
  readonly title?: string;
  readonly initialPath?: string;
  readonly baseUrl?: string;
  readonly initialData?: WorkspaceDirectoriesResult | null;
  readonly onClose: () => void;
  readonly onSelect: (selectedPath: string) => void;
}

interface DirectoryFetchDeps {
  readonly baseUrl: string;
  readonly targetPath?: string;
  readonly seqRef: { current: number };
  readonly abortRef: { current: AbortController | null };
  readonly setLoading: (loading: boolean) => void;
  readonly setError: (error: string | null) => void;
  readonly onLoaded: (next: WorkspaceDirectoriesResult) => void;
}

async function runDirectoryFetch(deps: DirectoryFetchDeps): Promise<void> {
  deps.abortRef.current?.abort();
  const controller = new AbortController();
  deps.abortRef.current = controller;
  const seq = ++deps.seqRef.current;
  deps.setLoading(true);
  deps.setError(null);
  try {
    const next = await listWorkspaceDirectories(deps.baseUrl, {
      path: deps.targetPath,
      signal: controller.signal,
    });
    if (seq === deps.seqRef.current) deps.onLoaded(next);
  } catch (err) {
    if (!controller.signal.aborted && seq === deps.seqRef.current) {
      deps.setError(err instanceof Error ? err.message : String(err));
    }
  } finally {
    if (seq === deps.seqRef.current) deps.setLoading(false);
  }
}

function useDirectoryPickerState(
  open: boolean,
  resolvedBaseUrl: string,
  initialPath?: string,
  initialData?: WorkspaceDirectoriesResult | null,
) {
  const [data, setData] = useState<WorkspaceDirectoriesResult | null>(initialData ?? null);
  const [pathInput, setPathInput] = useState(initialData?.path ?? initialPath ?? '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadDirectory = useCallback((targetPath?: string) => runDirectoryFetch({
    baseUrl: resolvedBaseUrl,
    targetPath,
    seqRef,
    abortRef,
    setLoading,
    setError,
    onLoaded: (next) => { setData(next); setPathInput(next.path); },
  }), [resolvedBaseUrl]);

  useEffect(() => {
    if (!open) { abortRef.current?.abort(); return; }
    if (initialData) {
      setData(initialData);
      setPathInput(initialData.path);
      setError(null);
      setLoading(false);
      return;
    }
    void loadDirectory(initialPath);
    return () => { abortRef.current?.abort(); };
  }, [open, initialData, initialPath, loadDirectory]);

  return { data, pathInput, setPathInput, loading, error, loadDirectory };
}

function DirPickerNavBar(props: {
  readonly pathInput: string;
  readonly loading: boolean;
  readonly parentPath: string | null;
  readonly homePath: string | undefined;
  readonly onPathInputChange: (next: string) => void;
  readonly onNavigate: (targetPath?: string) => void;
}) {
  const trimmedInput = props.pathInput.trim();
  return (
    <div className="mbot-dir-picker__nav">
      <Input
        size="sm"
        value={props.pathInput}
        placeholder="输入目录路径，如 /path/to/repo"
        data-testid="dir-picker-path-input"
        onChange={(e) => props.onPathInputChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && trimmedInput && !props.loading) props.onNavigate(trimmedInput); }}
      />
      <Button variant="secondary" size="sm" disabled={props.loading || !trimmedInput} onClick={() => props.onNavigate(trimmedInput)}>前往</Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={props.loading || !props.parentPath}
        data-testid="dir-picker-parent-btn"
        onClick={() => { if (props.parentPath) props.onNavigate(props.parentPath); }}
      >
        <ArrowUp size={13} aria-hidden="true" />
        <span>返回上级</span>
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={props.loading}
        data-testid="dir-picker-home-btn"
        onClick={() => props.onNavigate(props.homePath)}
      >
        <Home size={13} aria-hidden="true" />
        <span>主目录</span>
      </Button>
    </div>
  );
}

function DirPickerRecentChips(props: {
  readonly recentDirs: readonly string[];
  readonly loading: boolean;
  readonly onSelectDir: (dir: string) => void;
}) {
  if (props.recentDirs.length === 0) return null;
  return (
    <div className="mbot-dir-picker__recent" data-testid="dir-picker-recent-dirs">
      <span className="mbot-dir-picker__section-label">常用目录</span>
      <div className="mbot-dir-picker__chips">
        {props.recentDirs.map((dir) => (
          <button
            key={dir}
            type="button"
            className="mbot-dir-picker__chip"
            title={dir}
            disabled={props.loading}
            onClick={() => props.onSelectDir(dir)}
          >
            {dir}
          </button>
        ))}
      </div>
    </div>
  );
}

function DirPickerEntriesList(props: {
  readonly data: WorkspaceDirectoriesResult | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onOpenDir: (dirPath: string) => void;
}) {
  const entries = props.data?.directories ?? [];
  return (
    <div className="mbot-dir-picker__list" data-testid="dir-picker-list">
      {props.loading ? (
        <div className="mbot-dir-picker__state">正在读取目录…</div>
      ) : props.error ? (
        <div className="mbot-dir-picker__error" role="alert">{props.error}</div>
      ) : entries.length === 0 ? (
        <div className="mbot-dir-picker__state">当前目录下没有子目录</div>
      ) : (
        entries.map((entry) => (
          <button
            key={entry.path}
            type="button"
            className="mbot-dir-picker__entry"
            data-testid="dir-picker-entry"
            title={entry.path}
            onClick={() => props.onOpenDir(entry.path)}
          >
            <span className="mbot-dir-picker__entry-main">
              <Folder size={14} aria-hidden="true" className="mbot-dir-picker__entry-icon" />
              <span className="mbot-dir-picker__entry-name">{entry.name}</span>
            </span>
            <ChevronRight size={14} aria-hidden="true" className="mbot-dir-picker__entry-caret" />
          </button>
        ))
      )}
    </div>
  );
}

function DirPickerBody(props: {
  readonly state: ReturnType<typeof useDirectoryPickerState>;
  readonly currentPath: string;
}) {
  const { state, currentPath } = props;
  return (
    <div className="mbot-dir-picker">
      <DirPickerNavBar
        pathInput={state.pathInput}
        loading={state.loading}
        parentPath={state.data?.parentPath ?? null}
        homePath={state.data?.homePath}
        onPathInputChange={state.setPathInput}
        onNavigate={(target) => void state.loadDirectory(target)}
      />
      <div className="mbot-dir-picker__current" data-testid="dir-picker-current-path" title={currentPath}>
        <span className="mbot-dir-picker__current-label">当前路径</span>
        <span className="mbot-dir-picker__current-value">{currentPath || '未加载'}</span>
      </div>
      <DirPickerRecentChips
        recentDirs={state.data?.recentDirs ?? []}
        loading={state.loading}
        onSelectDir={(dir) => void state.loadDirectory(dir)}
      />
      <DirPickerEntriesList
        data={state.data}
        loading={state.loading}
        error={state.error}
        onOpenDir={(dir) => void state.loadDirectory(dir)}
      />
      {state.data?.truncated ? (
        <p className="mbot-dir-picker__hint">目录项较多，已截断显示；可在上方输入完整路径直达。</p>
      ) : null}
    </div>
  );
}

export function DirectoryPickerModal({
  open,
  title = '选择目录',
  initialPath,
  baseUrl,
  initialData,
  onClose,
  onSelect,
}: DirectoryPickerModalProps) {
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const resolvedBaseUrl = baseUrl !== undefined ? baseUrl : storeBaseUrl;
  const state = useDirectoryPickerState(open, resolvedBaseUrl, initialPath, initialData);
  const currentPath = state.data?.path ?? '';

  const footer = (
    <>
      <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
      <Button
        variant="cta"
        size="sm"
        disabled={!currentPath || state.loading}
        data-testid="dir-picker-confirm-btn"
        onClick={() => { if (currentPath) onSelect(currentPath); }}
      >
        选择当前目录
      </Button>
    </>
  );

  return (
    <Dialog open={open} onClose={onClose} title={title} maxWidth="lg" footer={footer}>
      <DirPickerBody state={state} currentPath={currentPath} />
    </Dialog>
  );
}
