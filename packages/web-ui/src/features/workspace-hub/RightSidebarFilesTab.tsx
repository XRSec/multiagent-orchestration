/**
 * Purpose: Files tab panel for unified Right Sidebar with cwd copy bar, auto-focused search input, and workspace file opener.
 * Context: Extracted from WorkspaceHubPane.tsx to keep every module <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export RightSidebarFilesTab and HubSearchInput from './RightSidebarFilesTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/workspaceFilesClient.ts, ../file-viewer/index.ts.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, Copy, FileCode2, FileSearch, FolderOpen, Loader2, Search, X } from 'lucide-react';
import { searchWorkspaceFiles, type WorkspaceFileSearchItem } from '../../api/workspaceFilesClient.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { formatFileSize, openFileViewer } from '../file-viewer/index.ts';
import { setWorkspaceHubSearchQuery } from './workspaceHubStore.ts';

export interface RightSidebarFilesTabProps {
  active: boolean;
  baseUrl: string;
  cwd: string;
  conversationId: string | null;
  query: string;
}

interface FileSearchState {
  loading: boolean;
  error: string | null;
  files: WorkspaceFileSearchItem[];
  resolvedCwd: string;
}

function useWorkspaceFileSearch(params: {
  enabled: boolean;
  baseUrl: string;
  cwd: string;
  conversationId: string | null;
  query: string;
}): FileSearchState {
  const { enabled, baseUrl, cwd, conversationId, query } = params;
  const [state, setState] = useState<FileSearchState>({ loading: false, error: null, files: [], resolvedCwd: cwd });

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true, error: null }));
    const timer = window.setTimeout(() => {
      const trimmed = query.trim();
      void searchWorkspaceFiles(
        baseUrl,
        {
          ...(cwd ? { cwd } : {}),
          ...(conversationId ? { conversationId } : {}),
          ...(trimmed ? { q: trimmed } : {}),
          limit: 20,
        },
        controller.signal,
      )
        .then((res) => {
          if (!controller.signal.aborted) setState({ loading: false, error: null, files: res.files, resolvedCwd: res.cwd || cwd });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          const msg = err instanceof Error ? err.message : '搜索工作区文件失败';
          setState({ loading: false, error: msg, files: [], resolvedCwd: cwd });
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, baseUrl, cwd, conversationId, query]);

  return state;
}

function FilesCwdBar({ cwd }: { cwd: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (): void => {
    if (!cwd) return;
    void copyTextToClipboard(cwd).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="mbot-rs-cwd-bar" data-testid="files-cwd-bar">
      <div className="mbot-rs-cwd-bar__main" title={cwd || '未绑定工作目录'}>
        <FolderOpen size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span className="mbot-rs-cwd-bar__path">{cwd || '未绑定工作目录'}</span>
      </div>
      {cwd ? (
        <button
          type="button"
          className={`mbot-rs-cwd-bar__copy${copied ? ' mbot-rs-cwd-bar__copy--done' : ''}`}
          aria-label={`复制工作目录 ${cwd}`}
          data-testid="files-cwd-copy-btn"
          onClick={handleCopy}
        >
          {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      ) : null}
    </div>
  );
}

export function HubSearchInput({
  inputRef,
  query,
  placeholder,
  ariaLabel,
  onChange,
  onClear,
}: {
  inputRef?: RefObject<HTMLInputElement | null>;
  query: string;
  placeholder: string;
  ariaLabel: string;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="mbot-hub-search">
      <Search size={13} className="mbot-hub-search__icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="mbot-hub-search__input"
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={query}
        onChange={(e) => onChange(e.target.value)}
      />
      {query ? (
        <button type="button" className="mbot-hub-search__clear" aria-label="清空搜索" onClick={onClear}>
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function WorkspaceFileResultRow({
  item,
  effectiveCwd,
  conversationId,
}: {
  item: WorkspaceFileSearchItem;
  effectiveCwd: string;
  conversationId: string | null;
}) {
  return (
    <button
      type="button"
      className="mbot-hub-file-row"
      data-testid="hub-file-result-row"
      onClick={() => openFileViewer({
        filePath: item.path,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(conversationId ? { conversationId } : {}),
      })}
    >
      <FileCode2 size={13} className="mbot-hub-file-row__icon" aria-hidden="true" />
      <span className="mbot-hub-file-row__body">
        <span className="mbot-hub-file-row__name">{item.name}</span>
        <span className="mbot-hub-file-row__path" title={item.relativePath}>{item.relativePath}</span>
      </span>
      <span className="mbot-hub-file-row__size">{formatFileSize(item.sizeBytes)}</span>
    </button>
  );
}

function FilesResultList({
  query,
  searchState,
  effectiveCwd,
  conversationId,
}: {
  query: string;
  searchState: FileSearchState;
  effectiveCwd: string;
  conversationId: string | null;
}) {
  const title = query.trim() ? `工作区文件 (${searchState.files.length})` : '最近工作区文件';
  return (
    <section className="mbot-hub-section" aria-label="工作区文件列表">
      <header className="mbot-hub-section__header">
        <span className="mbot-hub-section__title">
          <FileSearch size={13} aria-hidden="true" />
          <span>{title}</span>
        </span>
        {searchState.loading ? <Loader2 size={12} className="mbot-hub-spin" aria-hidden="true" /> : null}
      </header>
      {searchState.error ? <div className="mbot-hub-error">{searchState.error}</div> : null}
      {!searchState.loading && !searchState.error && searchState.files.length === 0 ? (
        <div className="mbot-hub-empty">{query.trim() ? '未找到匹配的工作区文件' : '当前工作区暂无可展示文件'}</div>
      ) : null}
      <div className="mbot-hub-files__list">
        {searchState.files.map((item) => (
          <WorkspaceFileResultRow key={item.path} item={item} effectiveCwd={effectiveCwd} conversationId={conversationId} />
        ))}
      </div>
    </section>
  );
}

export function RightSidebarFilesTab({
  active,
  baseUrl,
  cwd,
  conversationId,
  query,
}: RightSidebarFilesTabProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fileSearch = useWorkspaceFileSearch({ enabled: active, baseUrl, cwd, conversationId, query });
  const effectiveCwd = fileSearch.resolvedCwd || cwd;

  useEffect(() => {
    if (active) inputRef.current?.focus();
  }, [active]);

  return (
    <div className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-files">
      <FilesCwdBar cwd={effectiveCwd} />
      <HubSearchInput
        inputRef={inputRef}
        query={query}
        placeholder="搜索工作区文件…"
        ariaLabel="搜索工作区文件"
        onChange={setWorkspaceHubSearchQuery}
        onClear={() => { setWorkspaceHubSearchQuery(''); inputRef.current?.focus(); }}
      />
      <FilesResultList query={query} searchState={fileSearch} effectiveCwd={effectiveCwd} conversationId={conversationId} />
    </div>
  );
}
