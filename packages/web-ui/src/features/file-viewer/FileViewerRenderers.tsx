/**
 * Purpose: Multi-format body renderers and view-mode sub-toolbar for GlobalFileViewerHost.
 * Context: Supports Markdown, Code, JSON, CSV, HTML sandbox, Image, PDF, and Binary files with Cindy-style UX.
 * Exports/Usage: Export FileViewerBody.
 * Prerequisites: React 19, lucide-react, MarkdownContent.tsx, FileViewerCodeView.tsx, and workspaceFilesClient.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, ChevronDown, ChevronUp, ExternalLink, File as FileIcon,
  ListOrdered, Loader2, RefreshCw, Search, WrapText, X,
} from 'lucide-react';
import { buildWorkspaceFileRawUrl, type WorkspaceFileKind, type WorkspaceFileReadResult } from '../../api/workspaceFilesClient.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { findLineMatches, formatFileSize, parseCsvRows } from './fileViewerModel.ts';
import { FileViewerCodeView } from './FileViewerCodeView.tsx';

type ViewMode = 'preview' | 'source';
type ImageZoom = 'fit' | 'actual';

export interface FileViewerBodyProps {
  daemonBaseUrl: string;
  filePath: string;
  cwd: string | null;
  conversationId?: string | null;
  initialLine: number | null;
  refreshNonce: number;
  loading: boolean;
  errorMessage: string | null;
  result: WorkspaceFileReadResult | null;
  onRetry: () => void;
}

interface SubbarProps {
  result: WorkspaceFileReadResult;
  viewMode: ViewMode;
  imageZoom: ImageZoom;
  lineNumbers: boolean;
  wordWrap: boolean;
  searchQuery: string;
  matchCount: number;
  activeMatchIdx: number;
  showCodeControls: boolean;
  onViewModeChange: (m: ViewMode) => void;
  onImageZoomChange: (z: ImageZoom) => void;
  onToggleLineNumbers: () => void;
  onToggleWordWrap: () => void;
  onSearchChange: (q: string) => void;
  onSearchStep: (d: -1 | 1) => void;
}

function getDefaultViewMode(kind: WorkspaceFileKind, initialLine: number | null): ViewMode {
  if (kind === 'code' || kind === 'binary' || kind === 'image' || kind === 'pdf') return 'source';
  if (initialLine !== null && kind !== 'json') return 'source';
  return 'preview';
}

function resolveModeLabels(kind: WorkspaceFileKind): [string, string] | null {
  if (kind === 'markdown') return ['渲染预览', '源码'];
  if (kind === 'html') return ['沙箱预览', '源码'];
  if (kind === 'csv') return ['表格视图', '源码'];
  if (kind === 'json') return ['格式化预览', '原始文本'];
  return null;
}

function formatJsonPreview(raw: string): { text: string; parseError: string | null } {
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), parseError: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'JSON 解析失败';
    return { text: raw, parseError: `JSON 语法无效，已回退显示原始文本：${msg}` };
  }
}

function SearchControls({
  query,
  matchCount,
  activeIdx,
  onQueryChange,
  onStep,
  onClear,
}: {
  query: string;
  matchCount: number;
  activeIdx: number;
  onQueryChange: (val: string) => void;
  onStep: (delta: -1 | 1) => void;
  onClear: () => void;
}) {
  return (
    <div className="mbot-fv-search">
      <Search size={13} aria-hidden="true" />
      <input
        type="text"
        className="mbot-fv-search-input"
        placeholder="文档内搜索..."
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {query && (
        <>
          <span className="mbot-fv-search-count">{matchCount > 0 ? `${activeIdx + 1}/${matchCount}` : '0/0'}</span>
          <button type="button" className="mbot-fv-icon-btn" onClick={() => onStep(-1)} disabled={matchCount === 0} title="上一个匹配">
            <ChevronUp size={13} />
          </button>
          <button type="button" className="mbot-fv-icon-btn" onClick={() => onStep(1)} disabled={matchCount === 0} title="下一个匹配">
            <ChevronDown size={13} />
          </button>
          <button type="button" className="mbot-fv-icon-btn" onClick={onClear} title="清空搜索">
            <X size={13} />
          </button>
        </>
      )}
    </div>
  );
}

function CsvTablePreview({ content }: { content: string }) {
  const rows = useMemo(() => parseCsvRows(content, 500), [content]);
  if (rows.length === 0) return <div className="mbot-fv-center-state">CSV 文件为空</div>;
  const [header, ...bodyRows] = rows;
  return (
    <div className="mbot-fv-scroll">
      <table className="mbot-fv-csv-table">
        <thead>
          <tr>
            <th className="mbot-fv-csv-row-num">#</th>
            {header.map((cell, idx) => <th key={idx}>{cell}</th>)}
          </tr>
        </thead>
        <tbody>
          {bodyRows.map((row, rIdx) => (
            <tr key={rIdx}>
              <td className="mbot-fv-csv-row-num">{rIdx + 2}</td>
              {header.map((_, cIdx) => <td key={cIdx}>{row[cIdx] ?? ''}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ImagePreview({ rawUrl, name, zoom }: { rawUrl: string; name: string; zoom: ImageZoom }) {
  const [imgError, setImgError] = useState(false);
  useEffect(() => setImgError(false), [rawUrl]);
  if (imgError) {
    return (
      <div className="mbot-fv-center-state">
        <AlertCircle size={24} />
        <div className="mbot-fv-center-title">图片加载失败</div>
      </div>
    );
  }
  return (
    <div className="mbot-fv-image-stage">
      <img
        src={rawUrl}
        alt={name}
        className={zoom === 'fit' ? 'mbot-fv-image--fit' : 'mbot-fv-image--actual'}
        onError={() => setImgError(true)}
      />
    </div>
  );
}

function BinaryPreview({ result, rawUrl }: { result: WorkspaceFileReadResult; rawUrl: string }) {
  return (
    <div className="mbot-fv-center-state">
      <FileIcon size={30} />
      <div className="mbot-fv-center-title">{result.name}</div>
      <div className="mbot-fv-center-desc">
        此文件为二进制格式（{result.mimeType || 'application/octet-stream'}，{formatFileSize(result.sizeBytes)}），暂不支持直接文本预览。
      </div>
      <a className="mbot-fv-icon-btn mbot-fv-icon-btn--active" href={rawUrl} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={13} />
        <span>在新标签页打开原始文件</span>
      </a>
    </div>
  );
}

function ModeSegmentedToggle({
  labels,
  isPreview,
  onSelect,
}: {
  labels: [string, string];
  isPreview: boolean;
  onSelect: (preview: boolean) => void;
}) {
  return (
    <div className="mbot-fv-segmented">
      <button type="button" className={`mbot-fv-seg-btn ${isPreview ? 'mbot-fv-seg-btn--active' : ''}`} onClick={() => onSelect(true)}>
        {labels[0]}
      </button>
      <button type="button" className={`mbot-fv-seg-btn ${!isPreview ? 'mbot-fv-seg-btn--active' : ''}`} onClick={() => onSelect(false)}>
        {labels[1]}
      </button>
    </div>
  );
}

function FileViewerSubbar(props: SubbarProps) {
  const modeLabels = resolveModeLabels(props.result.kind);
  if (!modeLabels && props.result.kind !== 'image' && !props.showCodeControls) return null;
  return (
    <div className="mbot-fv-subbar">
      <div className="mbot-fv-subbar__left">
        {modeLabels && (
          <ModeSegmentedToggle
            labels={modeLabels}
            isPreview={props.viewMode === 'preview'}
            onSelect={(p) => props.onViewModeChange(p ? 'preview' : 'source')}
          />
        )}
        {props.result.kind === 'image' && (
          <ModeSegmentedToggle
            labels={['适应窗口', '100%']}
            isPreview={props.imageZoom === 'fit'}
            onSelect={(fit) => props.onImageZoomChange(fit ? 'fit' : 'actual')}
          />
        )}
      </div>
      {props.showCodeControls && (
        <div className="mbot-fv-subbar__right">
          <SearchControls
            query={props.searchQuery}
            matchCount={props.matchCount}
            activeIdx={props.activeMatchIdx}
            onQueryChange={props.onSearchChange}
            onStep={props.onSearchStep}
            onClear={() => props.onSearchChange('')}
          />
          <button type="button" className={`mbot-fv-icon-btn ${props.lineNumbers ? 'mbot-fv-icon-btn--active' : ''}`} onClick={props.onToggleLineNumbers} title="切换行号">
            <ListOrdered size={13} />
            <span>行号</span>
          </button>
          <button type="button" className={`mbot-fv-icon-btn ${props.wordWrap ? 'mbot-fv-icon-btn--active' : ''}`} onClick={props.onToggleWordWrap} title="切换自动换行">
            <WrapText size={13} />
            <span>换行</span>
          </button>
        </div>
      )}
    </div>
  );
}

function ViewerStatusFallback({ loading, errorMessage, onRetry }: { loading: boolean; errorMessage: string | null; onRetry: () => void }) {
  if (loading) {
    return (
      <div className="mbot-fv-center-state">
        <Loader2 size={24} className="mbot-spin" />
        <div className="mbot-fv-center-title">正在读取文件...</div>
      </div>
    );
  }
  return (
    <div className="mbot-fv-center-state">
      <AlertCircle size={26} />
      <div className="mbot-fv-center-title">无法打开文件</div>
      <div className="mbot-fv-center-desc">{errorMessage}</div>
      <button type="button" className="mbot-fv-icon-btn mbot-fv-icon-btn--active" onClick={onRetry}>
        <RefreshCw size={13} />
        <span>重试</span>
      </button>
    </div>
  );
}

interface ViewerContentAreaProps {
  result: WorkspaceFileReadResult;
  viewMode: ViewMode;
  imageZoom: ImageZoom;
  rawUrl: string;
  rawContent: string;
  showCodeView: boolean;
  displayedCodeText: string;
  initialLine: number | null;
  lineNumbers: boolean;
  wordWrap: boolean;
  searchQuery: string;
  activeMatchLine: number | null;
  matchLines: readonly number[];
}

function renderSpecialPreview(p: ViewerContentAreaProps) {
  const { result, viewMode } = p;
  if (viewMode === 'preview') {
    if (result.kind === 'markdown') {
      return (
        <div className="mbot-fv-scroll">
          <div className="mbot-fv-markdown-wrap"><MarkdownContent content={p.rawContent} /></div>
        </div>
      );
    }
    if (result.kind === 'html') {
      return <iframe className="mbot-fv-iframe" sandbox="allow-scripts" srcDoc={p.rawContent} title={result.name} />;
    }
    if (result.kind === 'csv') return <CsvTablePreview content={p.rawContent} />;
  }
  if (result.kind === 'image') return <ImagePreview rawUrl={p.rawUrl} name={result.name} zoom={p.imageZoom} />;
  if (result.kind === 'pdf') return <iframe className="mbot-fv-iframe" src={p.rawUrl} title={result.name} />;
  if (result.kind === 'binary') return <BinaryPreview result={result} rawUrl={p.rawUrl} />;
  return null;
}

function ViewerContentArea(p: ViewerContentAreaProps) {
  const special = renderSpecialPreview(p);
  if (special) return special;
  if (!p.showCodeView) return null;
  return (
    <FileViewerCodeView
      content={p.displayedCodeText}
      language={p.result.kind === 'json' ? 'json' : p.result.language}
      initialLine={p.initialLine}
      lineNumbers={p.lineNumbers}
      wordWrap={p.wordWrap}
      searchQuery={p.searchQuery}
      activeMatchLine={p.activeMatchLine}
      matchLines={p.matchLines}
    />
  );
}

function useViewerBodyState(result: WorkspaceFileReadResult | null, initialLine: number | null) {
  const [viewMode, setViewMode] = useState<ViewMode>('preview');
  const [imageZoom, setImageZoom] = useState<ImageZoom>('fit');
  const [lineNumbers, setLineNumbers] = useState(true);
  const [wordWrap, setWordWrap] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  useEffect(() => {
    if (!result) return;
    setViewMode(getDefaultViewMode(result.kind, initialLine));
    setImageZoom('fit');
    setSearchQuery('');
    setActiveMatchIdx(0);
  }, [result?.path, result?.kind, initialLine]);

  const rawContent = result?.content ?? '';
  const jsonState = useMemo(
    () => (result?.kind === 'json' && viewMode === 'preview' ? formatJsonPreview(rawContent) : null),
    [result?.kind, viewMode, rawContent],
  );
  const displayedCodeText = jsonState ? jsonState.text : rawContent;
  const showCodeView = Boolean(
    result && (result.kind === 'code' || result.kind === 'json' || ((result.kind === 'markdown' || result.kind === 'html' || result.kind === 'csv') && viewMode === 'source')),
  );
  const matchLines = useMemo(
    () => (showCodeView ? findLineMatches(displayedCodeText.split(/\r\n|\r|\n/), searchQuery) : []),
    [showCodeView, displayedCodeText, searchQuery],
  );

  return {
    viewMode, setViewMode, imageZoom, setImageZoom, lineNumbers, setLineNumbers,
    wordWrap, setWordWrap, searchQuery, setSearchQuery, activeMatchIdx, setActiveMatchIdx,
    rawContent, jsonState, displayedCodeText, showCodeView, matchLines,
  };
}

function resolveActiveMatchLine(matchLines: readonly number[], activeMatchIdx: number): number | null {
  return matchLines.length > 0 ? matchLines[activeMatchIdx % matchLines.length] : null;
}

export function FileViewerBody({
  daemonBaseUrl, filePath, cwd, conversationId, initialLine, refreshNonce, loading, errorMessage, result, onRetry,
}: FileViewerBodyProps) {
  const s = useViewerBodyState(result, initialLine);
  if (!result) {
    return loading || errorMessage ? <ViewerStatusFallback loading={loading} errorMessage={errorMessage} onRetry={onRetry} /> : null;
  }

  const activeMatchLine = resolveActiveMatchLine(s.matchLines, s.activeMatchIdx);
  const rawUrl = buildWorkspaceFileRawUrl(daemonBaseUrl, result.path || filePath, cwd ?? undefined, refreshNonce, conversationId ?? undefined);
  const stepSearch = (delta: number) => {
    if (s.matchLines.length > 0) s.setActiveMatchIdx((i) => (i + delta + s.matchLines.length) % s.matchLines.length);
  };
  return (
    <div className="mbot-fv-body">
      <FileViewerSubbar
        result={result} viewMode={s.viewMode} imageZoom={s.imageZoom} lineNumbers={s.lineNumbers} wordWrap={s.wordWrap}
        searchQuery={s.searchQuery} matchCount={s.matchLines.length} activeMatchIdx={s.activeMatchIdx} showCodeControls={s.showCodeView}
        onViewModeChange={s.setViewMode} onImageZoomChange={s.setImageZoom}
        onToggleLineNumbers={() => s.setLineNumbers((v) => !v)} onToggleWordWrap={() => s.setWordWrap((v) => !v)}
        onSearchChange={(q) => { s.setSearchQuery(q); s.setActiveMatchIdx(0); }} onSearchStep={stepSearch}
      />
      {result.truncated && <div className="mbot-fv-banner">文件内容较大，已按后端上限截断显示前段内容。</div>}
      {s.jsonState?.parseError && <div className="mbot-fv-banner">{s.jsonState.parseError}</div>}
      <ViewerContentArea
        result={result} viewMode={s.viewMode} imageZoom={s.imageZoom} rawUrl={rawUrl} rawContent={s.rawContent}
        showCodeView={s.showCodeView} displayedCodeText={s.displayedCodeText} initialLine={initialLine}
        lineNumbers={s.lineNumbers} wordWrap={s.wordWrap} searchQuery={s.searchQuery}
        activeMatchLine={activeMatchLine} matchLines={s.matchLines}
      />
    </div>
  );
}
